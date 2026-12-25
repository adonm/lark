#include "media.h"

#include <stdatomic.h>
#include <string.h>

#include "display.h"
#include "debug_parse.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/stream_buffer.h"
#include "freertos/task.h"
#include "lark_fw_blood.h"
#include "proto.h"
#include "telemetry.h"
#include "net_client.h"

#include "audio_logic.h"
#include "telemetry_logic.h"

enum {
    // The server keeps terminal_turn.maxAudioLead at 8 s and may prefill up to
    // it; the ring must absorb that plus scheduling jitter without aborting.
    TTS_LEAD_MS = 8000,
    TTS_BUFFER_MS = 12000,
    TTS_BYTES = AUDIO_RATE * (TTS_BUFFER_MS / 1000) * (int)sizeof(int16_t),
    TTS_BLOCK = 1280,
    // Buffer 100 ms (3,200 B at 16 kHz s16le) before opening I2S DMA so initial TCP
    // chunk jitter and sentence-1 -> sentence-2 handoffs do not cause micro-underruns.
    TTS_PREFILL_BYTES = AUDIO_RATE / 10 * (int)sizeof(int16_t),
    TTS_PREFILL_WAIT_MS = 160,
    TTS_SEND_WAIT_MS = 500,
};
_Static_assert(TTS_BUFFER_MS * 2 >= TTS_LEAD_MS * 3, "TTS ring must hold at least 1.5x the server audio lead");

typedef enum { RECORD, STREAM, CHIME } job_kind_t;
typedef struct {
    job_kind_t kind;
    uint32_t session;
    unsigned chime_epoch;
    uint16_t rec_session;
    audio_tone_t tone;
} job_t;

static QueueHandle_t jobs;
static SemaphoreHandle_t lock, player_done;
static TaskHandle_t media_task;
static StreamBufferHandle_t tts;
static StaticStreamBuffer_t tts_control;
// A queued STREAM job is a wakeup for the latest generation, not a second buffer owner.
static struct {
    atomic_uint serial;
    atomic_bool open, ended, playing;
    uint32_t session, audio_id;
    bool queued;
} stream;
static atomic_bool recording, stop_recording, cancel_recording;
static atomic_uint chime_epoch;
static atomic_bool tts_await_first;
static atomic_uint_fast64_t tts_first_byte_us;
static SemaphoreHandle_t debug_mic_mu;
static uint8_t *debug_mic_buf;
static debug_mic_state_t debug_mic;
static int16_t rec_chunk_buf[AUDIO_RECORD_CHUNK_SAMPLES];

bool media_audio_ready(void)
{
    return media_task != NULL;
}

static bool submit(const job_t *job)
{
    // Chimes must not displace recording, streaming or a call handover.
    if (job->kind == CHIME && uxQueueSpacesAvailable(jobs) <= 3) return false;
    return xQueueSend(jobs, job, 0) == pdPASS;
}

static void interrupt_locked(void)
{
    atomic_fetch_add_explicit(&chime_epoch, 1, memory_order_release);
    if (atomic_load_explicit(&stream.open, memory_order_acquire)) {
        audio_stop_playback();
        atomic_store_explicit(&stream.open, false, memory_order_release);
        xTaskNotifyGive(media_task);
        net_client_tts_ack(stream.session, stream.audio_id, true);
    }
}

bool media_tts_stop(uint32_t audio_id)
{
    if (!lock) return false;
    bool matched = false;
    xSemaphoreTake(lock, portMAX_DELAY);
    bool open = atomic_load_explicit(&stream.open, memory_order_acquire);
    if (audio_tts_id_matches(open, stream.audio_id, audio_id)) {
        interrupt_locked();
        matched = true;
    } else if (!open && audio_id == 0) {
        interrupt_locked();
        matched = true;
    }
    xSemaphoreGive(lock);
    return matched;
}

void media_interrupt(void)
{
    if (!lock) return;
    xSemaphoreTake(lock, portMAX_DELAY);
    interrupt_locked();
    xSemaphoreGive(lock);
}

void media_link_lost(void)
{
    atomic_store(&cancel_recording, true);
    media_interrupt();
}

bool media_record_start(uint16_t rec_session)
{
    if (!jobs) return false;
    job_t job = {
        .kind = RECORD,
        .session = net_client_session(),
        .rec_session = rec_session,
    };
    xSemaphoreTake(lock, portMAX_DELAY);
    bool accepted = !recording && submit(&job);
    if (accepted) {
        recording = true;
        atomic_store(&cancel_recording, false);
        atomic_store(&stop_recording, false);
        interrupt_locked();
    }
    xSemaphoreGive(lock);
    if (accepted) display_wake();
    return accepted;
}

void media_record_stop(bool cancelled)
{
    if (cancelled) atomic_store(&cancel_recording, true);
    atomic_store(&stop_recording, true);
}

bool media_is_recording(void)
{
    return atomic_load(&recording);
}

bool media_is_busy(void)
{
    return atomic_load(&recording) ||
           atomic_load_explicit(&stream.open, memory_order_acquire) ||
           atomic_load_explicit(&stream.playing, memory_order_acquire);
}

bool media_tts_start(uint32_t audio_id)
{
    if (!jobs) return false;
    xSemaphoreTake(lock, portMAX_DELAY);
    bool busy = recording || atomic_load_explicit(&stream.open, memory_order_acquire);
    xSemaphoreGive(lock);
    if (busy) return false;

    // A player that was interrupted may still be unwinding; resetting the ring
    // underneath it would race the receive it is about to leave.
    while (atomic_load_explicit(&stream.playing, memory_order_acquire)) {
        if (xSemaphoreTake(player_done, pdMS_TO_TICKS(500)) != pdPASS) return false;
    }

    xSemaphoreTake(lock, portMAX_DELAY);
    uint32_t session = net_client_session();
    bool accepted = session && !recording && !atomic_load_explicit(&stream.open, memory_order_acquire) &&
                    xStreamBufferReset(tts) == pdPASS &&
                    (stream.queued || submit(&(job_t){ .kind = STREAM }));
    if (accepted) {
        atomic_fetch_add_explicit(&chime_epoch, 1, memory_order_release);
        atomic_fetch_add_explicit(&stream.serial, 1, memory_order_release);
        stream.session = session;
        stream.audio_id = audio_id;
        stream.queued = true;
        atomic_store_explicit(&stream.ended, false, memory_order_release);
        atomic_store_explicit(&stream.open, true, memory_order_release);
        atomic_store_explicit(&tts_await_first, true, memory_order_relaxed);
        atomic_store_explicit(&telemetry_io.tts_samples, 0, memory_order_relaxed);
        atomic_store_explicit(&telemetry_io.tts_gap_ms, 0, memory_order_relaxed);
        atomic_store_explicit(&telemetry_io.tts_rms, 0, memory_order_relaxed);
        atomic_store_explicit(&telemetry_io.tts_first_us, 0, memory_order_relaxed);
    }
    xSemaphoreGive(lock);
    return accepted;
}

bool media_tts_end(uint32_t audio_id)
{
    if (!lock) return false;
    bool matched = false;
    xSemaphoreTake(lock, portMAX_DELAY);
    bool open = atomic_load_explicit(&stream.open, memory_order_acquire);
    if (audio_tts_id_matches(open, stream.audio_id, audio_id)) {
        atomic_store_explicit(&stream.ended, true, memory_order_release);
        xTaskNotifyGive(media_task);
        matched = true;
    }
    xSemaphoreGive(lock);
    return matched;
}

bool media_tts_pcm(const void *data, size_t bytes)
{
    if (!atomic_load_explicit(&stream.open, memory_order_acquire) ||
        atomic_load_explicit(&stream.ended, memory_order_acquire)) {
        return false;
    }
    // Single-producer/single-consumer StreamBuffer: lock-free between net_service and media.
    // Backpressure: hold the TCP read until the player drains room, but keep
    // reading control messages when a stuck player outlives the wait.
    // Use real wall time and at least 1 RTOS tick: at CONFIG_FREERTOS_HZ=100,
    // pdMS_TO_TICKS(5) is 0 and would spin-drop without waiting for playback.
    int64_t deadline_us = esp_timer_get_time() + (int64_t)TTS_SEND_WAIT_MS * 1000LL;
    while (xStreamBufferSpacesAvailable(tts) < bytes) {
        if (!atomic_load_explicit(&stream.open, memory_order_acquire) ||
            atomic_load_explicit(&stream.ended, memory_order_acquire)) {
            return false;
        }
        if (esp_timer_get_time() >= deadline_us) {
            // Drop this whole packet rather than aborting an audible reply.
            atomic_fetch_add_explicit(&telemetry_io.audio_drops, 1, memory_order_relaxed);
            return true;
        }
        vTaskDelay(1);
    }
    if (xStreamBufferSend(tts, data, bytes, 0) != bytes) {
        atomic_fetch_add_explicit(&telemetry_io.audio_drops, 1, memory_order_relaxed);
        return true;
    }
    if (atomic_exchange_explicit(&tts_await_first, false, memory_order_relaxed)) {
        atomic_store_explicit(&tts_first_byte_us, (uint64_t)esp_timer_get_time(), memory_order_relaxed);
    }
    xTaskNotifyGive(media_task);
    return true;
}

void media_chime(audio_tone_t tone)
{
    if (!jobs) return;
    xSemaphoreTake(lock, portMAX_DELAY);
    if (!recording) {
        if (atomic_load_explicit(&stream.open, memory_order_acquire) && tone == AUDIO_HAPPY_TONE) {
            audio_request_chime();
        } else {
            submit(&(job_t){
                .kind = CHIME,
                .tone = tone,
                .chime_epoch = atomic_load_explicit(&chime_epoch, memory_order_acquire),
            });
        }
    }
    xSemaphoreGive(lock);
}

static bool stop_capture(void)
{
    return atomic_load(&stop_recording) || atomic_load(&cancel_recording);
}

static esp_err_t upload_pcm(const int16_t *pcm, size_t samples, void *ctx)
{
    job_t *job = ctx;
    if (atomic_load(&cancel_recording)) return ESP_FAIL;
    return net_client_rec_pcm(job->session, job->rec_session, pcm, samples) ? ESP_OK : ESP_FAIL;
}

static void record(job_t *job)
{
    bool cancelled = true;
    if (!atomic_load(&cancel_recording)) {
        esp_err_t err = audio_record_stream(rec_chunk_buf, stop_capture, upload_pcm, job);
        cancelled = err != ESP_OK || atomic_load(&cancel_recording);
    }
    xSemaphoreTake(lock, portMAX_DELAY);
    recording = false;
    xSemaphoreGive(lock);
    display_wake();
    net_client_rec_end(job->session, job->rec_session, cancelled);
}

static bool owns_stream(uint32_t serial)
{
    return atomic_load_explicit(&stream.open, memory_order_acquire) &&
           atomic_load_explicit(&stream.serial, memory_order_relaxed) == serial;
}

static bool chime_interrupted(const void *ctx)
{
    uint32_t epoch = *(const uint32_t *)ctx;
    return epoch != atomic_load_explicit(&chime_epoch, memory_order_acquire);
}

uint8_t lark_esp_hal_media_next_job(uint32_t *meta, size_t len)
{
    if (!meta || len < 4) return 0;
    job_t job;
    if (xQueueReceive(jobs, &job, portMAX_DELAY) != pdPASS) return 0;
    // The producer publishes cancellation and ownership before the worker uses the job.
    xSemaphoreTake(lock, portMAX_DELAY);
    xSemaphoreGive(lock);
    meta[0] = job.session;
    meta[1] = job.rec_session;
    meta[2] = (uint32_t)job.tone;
    meta[3] = job.chime_epoch;
    if (job.kind == RECORD) return 1;
    if (job.kind == CHIME) return 2;
    return 3;
}

void lark_esp_hal_media_run_record(uint32_t session, uint16_t rec_session)
{
    job_t job = { .kind = RECORD, .session = session, .rec_session = rec_session };
    record(&job);
}

void lark_esp_hal_media_run_chime(uint8_t tone, uint32_t epoch)
{
    audio_tone((audio_tone_t)tone, chime_interrupted, &epoch);
}

bool lark_esp_hal_media_play_begin(uint32_t *serial_out, size_t len)
{
    if (!serial_out || len < 1) return false;
    xSemaphoreTake(lock, portMAX_DELAY);
    stream.queued = false;
    bool open = atomic_load_explicit(&stream.open, memory_order_acquire);
    uint32_t serial = atomic_load_explicit(&stream.serial, memory_order_relaxed);
    if (open) {
        atomic_store_explicit(&stream.playing, true, memory_order_release);
        audio_stream_begin();
    }
    xSemaphoreGive(lock);
    if (!open) return false;
    display_wake();
    serial_out[0] = serial;
    return true;
}

bool lark_esp_hal_media_play_prefill_wait(uint32_t serial, uint32_t rem_ms)
{
    if (!owns_stream(serial) ||
        atomic_load_explicit(&stream.ended, memory_order_acquire) ||
        xStreamBufferBytesAvailable(tts) >= TTS_PREFILL_BYTES) {
        return false;
    }
    TickType_t wait_ticks = pdMS_TO_TICKS(rem_ms);
    if (wait_ticks == 0) wait_ticks = 1;
    ulTaskNotifyTake(pdTRUE, wait_ticks);
    return true;
}

int32_t lark_esp_hal_media_play_step_chunk(uint32_t serial, bool first_chunk, uint64_t *stats, size_t len)
{
    if (!stats || len < 2) return -1;
    if (!owns_stream(serial)) return 0;
    int16_t chunk[TTS_BLOCK / sizeof(int16_t)];
    size_t bytes = xStreamBufferReceive(tts, chunk, sizeof(chunk), 0);
    if (!bytes && atomic_load_explicit(&stream.ended, memory_order_acquire)) {
        // Re-check once after observing ended so a final chunk pushed just
        // before stream.ended was published is never dropped.
        bytes = xStreamBufferReceive(tts, chunk, sizeof(chunk), 0);
        if (!bytes) return 0;
    }
    if (!bytes) return 2;
    if (bytes % sizeof(*chunk)) return -1;
    size_t n = bytes / sizeof(*chunk);
    int64_t now = esp_timer_get_time();
    if (audio_stream_write(chunk, n) != ESP_OK) {
        if (audio_take_barge_in()) {
            net_client_input(LARK_INPUT_VOICE_BARGE_IN, 0, 1);
            media_interrupt();
        }
        return -1;
    }
    if (first_chunk) {
        uint64_t dt = (uint64_t)now - atomic_load_explicit(&tts_first_byte_us, memory_order_relaxed);
        atomic_store_explicit(&telemetry_io.tts_first_us, (unsigned)dt, memory_order_relaxed);
    }
    uint64_t sum_sq = 0;
    for (size_t i = 0; i < n; ++i) {
        int64_t s = chunk[i];
        sum_sq += (uint64_t)(s * s);
    }
    stats[0] = (uint64_t)n;
    stats[1] = sum_sq;
    return 1;
}

void lark_esp_hal_media_play_note_underrun(uint32_t gap_ms)
{
    atomic_fetch_add_explicit(&telemetry_io.audio_underruns, 1, memory_order_relaxed);
    atomic_store_explicit(&telemetry_io.tts_gap_ms, gap_ms, memory_order_relaxed);
}

void lark_esp_hal_media_play_update_progress(uint32_t total_samples, uint32_t gap_ms)
{
    atomic_store_explicit(&telemetry_io.tts_samples, total_samples, memory_order_relaxed);
    atomic_store_explicit(&telemetry_io.tts_gap_ms, gap_ms, memory_order_relaxed);
}

void lark_esp_hal_media_play_wait_data(void)
{
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
}

void lark_esp_hal_media_play_finish(uint32_t serial, bool had_err, uint32_t total_samples, uint32_t rms, uint32_t gap_ms)
{
    atomic_store_explicit(&telemetry_io.tts_gap_ms, gap_ms, memory_order_relaxed);
    if (total_samples > 0) {
        atomic_store_explicit(&telemetry_io.tts_rms, rms, memory_order_relaxed);
    }
    esp_err_t end = audio_stream_end();
    xSemaphoreTake(lock, portMAX_DELAY);
    if (owns_stream(serial)) {
        atomic_store_explicit(&stream.open, false, memory_order_release);
        net_client_tts_ack(stream.session, stream.audio_id, had_err || end != ESP_OK);
    }
    atomic_store_explicit(&stream.playing, false, memory_order_release);
    xSemaphoreGive(player_done);
    xSemaphoreGive(lock);
    display_wake();
}

static void worker(void *arg)
{
    (void)arg;
    lark_fw_media_task_loop();
}

uint32_t media_debug_mic_begin(void)
{
    if (!debug_mic_mu) return 0;
    xSemaphoreTake(debug_mic_mu, portMAX_DELAY);
    uint32_t gen = debug_mic_invalidate(&debug_mic);
    xSemaphoreGive(debug_mic_mu);
    return gen;
}

bool media_debug_mic_load(uint32_t gen, size_t offset, const uint8_t *data, size_t len, size_t total_len, bool commit)
{
    if (!debug_mic_mu || (len && !data)) return false;
    xSemaphoreTake(debug_mic_mu, portMAX_DELAY);
    bool ok = false;
    if (!debug_mic_buf) {
        debug_mic_buf = heap_caps_malloc(DEBUG_MIC_MAX_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    }
    // A superseded upload (gen mismatch), a truncated body or an odd byte count
    // never becomes readable as committed PCM.
    if (debug_mic_buf && debug_mic_load_ok(&debug_mic, gen, offset, len, total_len, DEBUG_MIC_MAX_BYTES, commit)) {
        if (len) memcpy(debug_mic_buf + offset, data, len);
        ok = true;
    }
    xSemaphoreGive(debug_mic_mu);
    return ok;
}

void media_debug_mic_abort(uint32_t gen)
{
    if (!debug_mic_mu) return;
    xSemaphoreTake(debug_mic_mu, portMAX_DELAY);
    debug_mic_abort(&debug_mic, gen);
    xSemaphoreGive(debug_mic_mu);
}

bool media_debug_mic_active(void)
{
    if (!debug_mic_mu) return false;
    xSemaphoreTake(debug_mic_mu, portMAX_DELAY);
    bool active = debug_mic.pos < debug_mic.len;
    xSemaphoreGive(debug_mic_mu);
    return active;
}

bool media_debug_mic_read_10ms(int16_t *dst)
{
    if (!debug_mic_mu || !debug_mic_buf || !dst) return false;
    const size_t frame_bytes = AUDIO_10MS * sizeof(int16_t);
    xSemaphoreTake(debug_mic_mu, portMAX_DELAY);
    if (debug_mic.pos >= debug_mic.len) {
        xSemaphoreGive(debug_mic_mu);
        return false;
    }
    size_t avail = debug_mic.len - debug_mic.pos;
    size_t copy = avail < frame_bytes ? avail : frame_bytes;
    memcpy(dst, debug_mic_buf + debug_mic.pos, copy);
    if (copy < frame_bytes) {
        memset((uint8_t *)dst + copy, 0, frame_bytes - copy);
    }
    debug_mic.pos += copy;
    xSemaphoreGive(debug_mic_mu);
    return true;
}

esp_err_t media_init(bool audio_ready)
{
    if (!audio_ready) return ESP_OK;
    uint8_t *storage = heap_caps_malloc(TTS_BYTES + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    debug_mic_mu = xSemaphoreCreateMutex();
    if (!storage || !debug_mic_mu) return ESP_ERR_NO_MEM;
    tts = xStreamBufferCreateStatic(TTS_BYTES + 1, sizeof(int16_t), storage, &tts_control);
    lock = xSemaphoreCreateMutex();
    player_done = xSemaphoreCreateBinary();
    jobs = xQueueCreate(6, sizeof(job_t));
    return tts && lock && jobs && player_done &&
                   xTaskCreatePinnedToCore(worker, "media", 7168, NULL, 6, &media_task, 1) == pdPASS
           ? ESP_OK : ESP_ERR_NO_MEM;
}
