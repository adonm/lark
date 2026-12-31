#include "audio.h"
#include "audio_logic.h"
#include "anim_logic.h"
#include "lark_fw_blood.h"
#include "board.h"

#include <stdatomic.h>
#include <string.h>

#include "driver/gpio.h"
#include "peripherals.h"
#include "esp_check.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "media.h"
#include "nvs.h"

enum {
    CHANNELS = 2, FRAMES = AUDIO_10MS,
    DSP_STATE_LEN = 136,
    FADE = AUDIO_FADE_SAMPLES, DMA_TAIL = AUDIO_DMA_TAIL_FRAMES, CHIME_FRAMES = AUDIO_RATE / 10,
    PA_SETTLE_MS = 10,
};

static const char *TAG = "audio";
static esp_codec_dev_handle_t mic;
static esp_codec_dev_handle_t speaker;
static atomic_bool stop_playback;
static atomic_bool barge_in_detected;
static atomic_bool chime_requested;
static float dsp_state[DSP_STATE_LEN];
static atomic_int volume = 78;
static int saved_volume = -1;
static SemaphoreHandle_t volume_lock;
static bool speaker_active;
static size_t played_samples;
static int chime_pos;
static int16_t last_sample;
static atomic_uint_least8_t mic_vu_bars[ANIM_VU_BARS];
static atomic_uint_least8_t spk_vu_bars[ANIM_VU_BARS];
static atomic_int_fast64_t mic_vu_ts_us;
static atomic_int_fast64_t spk_vu_ts_us;
static uint8_t mic_vu_smooth[ANIM_VU_BARS];
static uint8_t spk_vu_smooth[ANIM_VU_BARS];

static void vu_publish(atomic_uint_least8_t dst[ANIM_VU_BARS], atomic_int_fast64_t *ts,
                       const uint8_t src[ANIM_VU_BARS])
{
    for (size_t i = 0; i < ANIM_VU_BARS; ++i) {
        atomic_store_explicit(&dst[i], src[i], memory_order_relaxed);
    }
    atomic_store_explicit(ts, esp_timer_get_time(), memory_order_release);
}

static void vu_clear(atomic_uint_least8_t dst[ANIM_VU_BARS], atomic_int_fast64_t *ts,
                     uint8_t smooth[ANIM_VU_BARS])
{
    memset(smooth, 0, ANIM_VU_BARS);
    for (size_t i = 0; i < ANIM_VU_BARS; ++i) {
        atomic_store_explicit(&dst[i], 0, memory_order_relaxed);
    }
    atomic_store_explicit(ts, 0, memory_order_release);
}

void audio_vu_get(uint8_t mode, uint8_t out_bars[12])
{
    if (!out_bars) return;
    atomic_uint_least8_t *src = NULL;
    atomic_int_fast64_t *ts = NULL;
    if (mode == LARK_VU_MIC) {
        src = mic_vu_bars;
        ts = &mic_vu_ts_us;
    } else if (mode == LARK_VU_SPEAKER) {
        src = spk_vu_bars;
        ts = &spk_vu_ts_us;
    } else {
        memset(out_bars, 0, ANIM_VU_BARS);
        return;
    }
    int64_t updated = atomic_load_explicit(ts, memory_order_acquire);
    if (!updated || esp_timer_get_time() - updated > 140000LL) {
        memset(out_bars, 0, ANIM_VU_BARS);
        return;
    }
    for (size_t i = 0; i < ANIM_VU_BARS; ++i) {
        out_bars[i] = atomic_load_explicit(&src[i], memory_order_relaxed);
    }
}

static void speaker_set_active(bool active)
{
    if (!speaker || active == speaker_active) return;
    if (active) {
        gpio_set_level(BSP_POWER_AMP_IO, 1);
        vTaskDelay(pdMS_TO_TICKS(PA_SETTLE_MS));
        if (volume_lock) xSemaphoreTake(volume_lock, portMAX_DELAY);
        esp_codec_dev_set_out_mute(speaker, false);
        if (volume_lock) xSemaphoreGive(volume_lock);
    } else {
        if (volume_lock) xSemaphoreTake(volume_lock, portMAX_DELAY);
        esp_codec_dev_set_out_mute(speaker, true);
        if (volume_lock) xSemaphoreGive(volume_lock);
        gpio_set_level(BSP_POWER_AMP_IO, 0);
    }
    speaker_active = active;
}

int audio_get_volume(void)
{
    return atomic_load(&volume);
}

esp_err_t audio_set_volume(int level, bool persist)
{
    if (level < 0 || level > 100 || !volume_lock) return ESP_ERR_INVALID_ARG;
    xSemaphoreTake(volume_lock, portMAX_DELAY);
    esp_err_t err = ESP_OK;
    if (persist && level != saved_volume) {
        nvs_handle_t nvs;
        err = nvs_open("lark", NVS_READWRITE, &nvs);
        if (err == ESP_OK) {
            err = nvs_set_u8(nvs, "volume", level);
            if (err == ESP_OK) err = nvs_commit(nvs);
            nvs_close(nvs);
        }
        if (err == ESP_OK) saved_volume = level;
    }
    if (err == ESP_OK && level != audio_get_volume()) {
        err = esp_codec_dev_set_out_vol(speaker, level);
        if (err == ESP_OK) atomic_store(&volume, level);
    }
    xSemaphoreGive(volume_lock);
    return err;
}

static esp_err_t write_speaker(const int16_t *mono, size_t frames)
{
    int16_t stereo[FRAMES * CHANNELS];
    size_t pos = 0;
    while (pos < frames) {
        size_t chunk = frames - pos < FRAMES ? frames - pos : FRAMES;
        for (size_t i = 0; i < chunk; ++i) {
            int16_t s = mono[pos + i];
            stereo[i * 2] = s;
            stereo[i * 2 + 1] = s;
        }
        esp_err_t err = esp_codec_dev_write(speaker, stereo, chunk * CHANNELS * sizeof(int16_t));
        if (err != ESP_OK) return err;
        pos += chunk;
    }
    return ESP_OK;
}

esp_err_t audio_init(void)
{
    const i2s_std_config_t i2s = {
        .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(AUDIO_RATE),
        .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
        .gpio_cfg = {
            .mclk = BSP_I2S_MCLK, .bclk = BSP_I2S_SCLK, .ws = BSP_I2S_LCLK,
            .dout = BSP_I2S_DOUT, .din = BSP_I2S_DSIN,
        },
    };
    ESP_RETURN_ON_ERROR(bsp_i2c_init(), TAG, "Init codec I2C");
    ESP_RETURN_ON_ERROR(bsp_audio_init(&i2s), TAG, "Init duplex I2S");
    mic = bsp_audio_codec_microphone_init();
    speaker = bsp_audio_codec_speaker_init();
    esp_err_t ret;
    ESP_GOTO_ON_FALSE(mic && speaker, ESP_FAIL, fail, TAG, "Init mic and speaker");

    esp_codec_dev_sample_info_t format = {
        .sample_rate = AUDIO_RATE, .channel = CHANNELS, .bits_per_sample = 16,
    };
    volume_lock = xSemaphoreCreateMutex();
    ESP_GOTO_ON_FALSE(volume_lock, ESP_ERR_NO_MEM, fail, TAG, "Create volume lock");
    nvs_handle_t nvs;
    if (nvs_open("lark", NVS_READONLY, &nvs) == ESP_OK) {
        uint8_t saved;
        if (nvs_get_u8(nvs, "volume", &saved) == ESP_OK && saved <= 100) {
            saved_volume = saved;
            atomic_store(&volume, saved);
        }
        nvs_close(nvs);
    }
    ESP_GOTO_ON_ERROR(esp_codec_dev_set_out_vol(speaker, audio_get_volume()), fail, TAG, "Set speaker volume");
    ESP_GOTO_ON_ERROR(esp_codec_dev_open(speaker, &format), fail, TAG, "Open ES8311");
    ESP_GOTO_ON_ERROR(esp_codec_dev_open(mic, &format), fail, TAG, "Open ES7210");
    ESP_GOTO_ON_ERROR(esp_codec_dev_set_in_gain(mic, BOARD_MIC_GAIN_DB), fail, TAG, "Set mic gain");
    int16_t probe[FRAMES * CHANNELS];
    ESP_GOTO_ON_ERROR(esp_codec_dev_read(mic, probe, sizeof(probe)), fail, TAG, "Read initial I2S frames");
    lark_fw_audio_dsp_reset(dsp_state, DSP_STATE_LEN);
    speaker_active = true;
    speaker_set_active(false);

    ESP_LOGI(TAG, "ES8311 speaker and dual-mic ES7210 initialized (%d Hz stereo Philips I2S, mic gain %.1f dB)",
             AUDIO_RATE, (double)BOARD_MIC_GAIN_DB);
    return ESP_OK;

fail:
    esp_codec_dev_delete(mic);
    esp_codec_dev_delete(speaker);
    mic = speaker = NULL;
    if (volume_lock) {
        vSemaphoreDelete(volume_lock);
        volume_lock = NULL;
    }
    return ret;
}

void audio_tone(audio_tone_t tone, bool (*stop_requested)(const void *), const void *ctx)
{
    if (stop_requested && stop_requested(ctx)) return;
    int length = (int)lark_fw_audio_tone_length((uint8_t)tone);
    int16_t samples[FRAMES];

    speaker_set_active(true);
    // The BSP queues up to 6 × 240 frames (90 ms); send silence to play the tone
    // out before starting capture or waiting on the edge.
    for (int offset = 0; offset < length + DMA_TAIL; offset += FRAMES) {
        if (stop_requested && stop_requested(ctx)) break;
        lark_fw_audio_tone_render((uint8_t)tone, (uint32_t)offset, samples, FRAMES);
        if (write_speaker(samples, FRAMES) != ESP_OK) {
            ESP_LOGW(TAG, "Could not play confirmation tone");
            break;
        }
    }
    speaker_set_active(false);
}

esp_err_t audio_record_stream(int16_t *chunk_buf, bool (*stop_requested)(void), audio_capture_sink_t sink, void *ctx)
{
    _Static_assert(AUDIO_RECORD_CHUNK_SAMPLES % FRAMES == 0, "Chunk must contain whole 10 ms frames");
    ESP_RETURN_ON_FALSE(chunk_buf, ESP_ERR_INVALID_ARG, TAG, "No record buffer");

    // Drain only already-buffered stale RX DMA frames (< 3 ms); keep the first fresh stereo frame.
    int16_t stereo_rx[FRAMES * CHANNELS];
    static const int16_t zero_ref[FRAMES] = { 0 };
    bool have_first = false;
    if (!media_debug_mic_active()) {
        for (int i = 0; i < AUDIO_STALE_READ_TRIES; ++i) {
            int64_t t0 = esp_timer_get_time();
            ESP_RETURN_ON_ERROR(esp_codec_dev_read(mic, stereo_rx, sizeof(stereo_rx)), TAG, "Prepare recording");
            if (audio_read_waited_for_data(esp_timer_get_time() - t0)) {
                have_first = true;
                break;
            }
        }
    }

    size_t samples = 0, pending = 0;
    size_t max_frames = audio_record_frame_limit();
    while (samples < max_frames && !stop_requested()) {
        int16_t *dst = chunk_buf + pending;
        if (have_first) {
            have_first = false;
            lark_fw_audio_dual_mic_process(stereo_rx, FRAMES * CHANNELS, zero_ref, FRAMES,
                                           dst, FRAMES, dsp_state, DSP_STATE_LEN, false);
        } else if (media_debug_mic_read_10ms(dst)) {
            vTaskDelay(pdMS_TO_TICKS(10));
        } else {
            ESP_RETURN_ON_ERROR(esp_codec_dev_read(mic, stereo_rx, sizeof(stereo_rx)), TAG, "Read mic");
            lark_fw_audio_dual_mic_process(stereo_rx, FRAMES * CHANNELS, zero_ref, FRAMES,
                                           dst, FRAMES, dsp_state, DSP_STATE_LEN, false);
        }
        if (peripherals_is_muted()) memset(dst, 0, FRAMES * sizeof(int16_t));
        lark_fw_anim_vu_update(dst, FRAMES, mic_vu_smooth, ANIM_VU_BARS);
        vu_publish(mic_vu_bars, &mic_vu_ts_us, mic_vu_smooth);
        pending += FRAMES;
        samples += FRAMES;
        if (pending == AUDIO_RECORD_CHUNK_SAMPLES) {
            esp_err_t err = sink(chunk_buf, pending, ctx);
            if (err != ESP_OK) {
                vu_clear(mic_vu_bars, &mic_vu_ts_us, mic_vu_smooth);
                return err;
            }
            pending = 0;
        }
    }
    vu_clear(mic_vu_bars, &mic_vu_ts_us, mic_vu_smooth);
    if (!samples) return ESP_ERR_NOT_FOUND;
    return pending ? sink(chunk_buf, pending, ctx) : ESP_OK;
}

void audio_stream_begin(void)
{
    atomic_store(&stop_playback, false);
    atomic_store(&barge_in_detected, false);
    atomic_store(&chime_requested, false);
    lark_fw_audio_barge_in_reset(dsp_state, DSP_STATE_LEN);
    played_samples = 0;
    chime_pos = CHIME_FRAMES;
    last_sample = 0;
    vu_clear(spk_vu_bars, &spk_vu_ts_us, spk_vu_smooth);
}

void audio_stop_playback(void)
{
    atomic_store(&stop_playback, true);
    atomic_store_explicit(&spk_vu_ts_us, 0, memory_order_release);
}

bool audio_take_barge_in(void)
{
    return atomic_exchange(&barge_in_detected, false);
}

void audio_request_chime(void)
{
    atomic_store(&chime_requested, true);
}

static void check_echo_cancelled_barge_in(const int16_t *spk_ref, size_t count)
{
    if (!mic || count != FRAMES || media_debug_mic_active()) return;
    int16_t stereo_rx[FRAMES * CHANNELS];
    if (esp_codec_dev_read(mic, stereo_rx, sizeof(stereo_rx)) != ESP_OK) return;
    if (lark_fw_audio_barge_in_step(stereo_rx, FRAMES * CHANNELS, spk_ref, FRAMES,
                                    dsp_state, DSP_STATE_LEN)) {
        ESP_LOGI(TAG, "Echo-cancelled voice barge-in detected; stopping playback");
        atomic_store(&barge_in_detected, true);
        atomic_store(&stop_playback, true);
    }
}

esp_err_t audio_stream_write(const int16_t *pcm, size_t num_samples)
{
    ESP_RETURN_ON_FALSE(speaker && pcm && num_samples, ESP_ERR_INVALID_ARG, TAG, "No speech PCM");
    if (!atomic_load(&stop_playback)) speaker_set_active(true);
    int16_t mono[FRAMES];
    size_t pos = 0;
    while (pos < num_samples && !atomic_load(&stop_playback)) {
        if (atomic_exchange(&chime_requested, false)) chime_pos = 0;
        size_t count = num_samples - pos < FRAMES ? num_samples - pos : FRAMES;
        if (played_samples >= FADE && chime_pos >= CHIME_FRAMES) {
            last_sample = pcm[pos + count - 1];
            lark_fw_anim_vu_update(pcm + pos, count, spk_vu_smooth, ANIM_VU_BARS);
            vu_publish(spk_vu_bars, &spk_vu_ts_us, spk_vu_smooth);
            ESP_RETURN_ON_ERROR(write_speaker(pcm + pos, count), TAG, "Write speech PCM");
            check_echo_cancelled_barge_in(pcm + pos, count);
            pos += count;
            played_samples += count;
            continue;
        }
        uint32_t mix_st[2] = { (uint32_t)played_samples, (uint32_t)chime_pos };
        last_sample = lark_fw_audio_mix_chunk(pcm + pos, count, mono, count, mix_st, 2, CHIME_FRAMES);
        played_samples = mix_st[0];
        chime_pos = (int)mix_st[1];
        pos += count;
        lark_fw_anim_vu_update(mono, count, spk_vu_smooth, ANIM_VU_BARS);
        vu_publish(spk_vu_bars, &spk_vu_ts_us, spk_vu_smooth);
        ESP_RETURN_ON_ERROR(write_speaker(mono, count), TAG, "Write speech PCM");
        check_echo_cancelled_barge_in(mono, count);
    }
    return pos == num_samples ? ESP_OK : ESP_ERR_INVALID_STATE;
}

static esp_err_t fade_out(int16_t last, bool stopped)
{
    audio_fade_plan_t plan = audio_fade_plan(stopped, last);
    int16_t mono[FRAMES] = { 0 };
    if (plan.fade) {
        lark_fw_audio_fade_out_frame(last, mono, FRAMES);
        ESP_RETURN_ON_ERROR(write_speaker(mono, FRAMES), TAG, "Fade playback");
        memset(mono, 0, sizeof(mono));
    }
    // The BSP queues up to 90 ms of TX. An abort skips the fade but must still
    // write over that queue, otherwise the next tone or reply starts behind
    // stale speech; this bounded tail is what makes stop prompt.
    for (size_t i = 0; i < plan.tail_frames; i += FRAMES) {
        ESP_RETURN_ON_ERROR(write_speaker(mono, FRAMES), TAG, "Drain playback");
    }
    return ESP_OK;
}

esp_err_t audio_stream_end(void)
{
    vu_clear(spk_vu_bars, &spk_vu_ts_us, spk_vu_smooth);
    esp_err_t err = played_samples ? fade_out(last_sample, atomic_load(&stop_playback)) : ESP_OK;
    speaker_set_active(false);
    return err;
}
