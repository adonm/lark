#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "lark_fw_blood.h"

enum {
    AUDIO_SAMPLE_RATE = 16000,
    AUDIO_RECORD_MAX_SECONDS = 60,
    AUDIO_FADE_SAMPLES = 80,         // 5 ms at 16 kHz
    AUDIO_DMA_TAIL_FRAMES = 6 * 240, // BSP TX queue, in samples
    AUDIO_STALE_READ_US = 3000,
    AUDIO_STALE_READ_TRIES = 12,
};

typedef struct {
    bool fade;          // write one fade-in/fade-out frame first
    size_t tail_frames; // zero/silence frames written after it
} audio_fade_plan_t;

static inline bool audio_read_waited_for_data(int64_t elapsed_us)
{
    return lark_fw_audio_read_waited(elapsed_us);
}

static inline size_t audio_record_frame_limit(void)
{
    return (size_t)lark_fw_audio_record_limit();
}

static inline audio_fade_plan_t audio_fade_plan(bool stopped, int16_t last)
{
    uint64_t plan[2] = { 0, 0 };
    lark_fw_audio_fade_plan(stopped, last, plan, 2);
    return (audio_fade_plan_t){ .fade = plan[0] != 0, .tail_frames = (size_t)plan[1] };
}

static inline int16_t audio_mix_sample(int32_t sample, uint32_t played_samples, bool chime, int16_t chime_sample)
{
    return lark_fw_audio_mix_sample(sample, played_samples, chime, chime_sample);
}

static inline bool audio_tts_id_matches(bool stream_open, uint32_t active_audio_id, uint32_t ctrl_audio_id)
{
    return lark_fw_audio_tts_id_matches(stream_open, active_audio_id, ctrl_audio_id);
}

typedef struct {
    uint8_t carry;
    bool odd;
} audio_tts_splitter_t;

typedef bool (*audio_tts_sink_t)(const void *data, size_t len, void *ctx);

static inline bool audio_tts_feed(audio_tts_splitter_t *split, const uint8_t *data, size_t len,
                                  audio_tts_sink_t sink, void *ctx)
{
    if (!split || !sink || (len && !data)) return false;
    if (!len) return true;
    if (split->odd) {
        uint8_t sample[2] = { split->carry, data[0] };
        if (!sink(sample, sizeof(sample), ctx)) return false;
        ++data;
        --len;
        split->odd = false;
    }
    size_t even = len & ~(size_t)1;
    if (even && !sink(data, even, ctx)) return false;
    if (len != even) {
        split->carry = data[even];
        split->odd = true;
    }
    return true;
}
