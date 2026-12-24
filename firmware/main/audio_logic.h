#pragma once

#include <limits.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef LARK_BLOOD_FW
#include "lark_fw_blood.h"
#endif

// Pure recording/playback arithmetic, host-tested without the ESP-IDF codec.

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

// A DMA read that returned promptly (< 3 ms) was a buffered stale frame.
static inline bool audio_read_waited_for_data(int64_t elapsed_us)
{
#ifdef LARK_BLOOD_FW
    return lark_fw_audio_read_waited(elapsed_us);
#else
    return elapsed_us >= AUDIO_STALE_READ_US;
#endif
}

static inline size_t audio_record_frame_limit(void)
{
#ifdef LARK_BLOOD_FW
    return (size_t)lark_fw_audio_record_limit();
#else
    return (size_t)AUDIO_SAMPLE_RATE * (size_t)AUDIO_RECORD_MAX_SECONDS;
#endif
}

// An abort skips the fade but must still flush the queued DMA tail.
static inline audio_fade_plan_t audio_fade_plan(bool stopped, int16_t last)
{
#ifdef LARK_BLOOD_FW
    uint64_t plan[2] = { 0, 0 };
    lark_fw_audio_fade_plan(stopped, last, plan, 2);
    return (audio_fade_plan_t){ .fade = plan[0] != 0, .tail_frames = (size_t)plan[1] };
#else
    return (audio_fade_plan_t){ .fade = last != 0 && !stopped, .tail_frames = AUDIO_DMA_TAIL_FRAMES };
#endif
}

// Fade in a chunk of speech and optionally overlay one chime sample.
static inline int16_t audio_mix_sample(int32_t sample, uint32_t played_samples, bool chime, int16_t chime_sample)
{
#ifdef LARK_BLOOD_FW
    return lark_fw_audio_mix_sample(sample, played_samples, chime, chime_sample);
#else
    if (played_samples < AUDIO_FADE_SAMPLES) {
        sample = sample * (int32_t)played_samples / AUDIO_FADE_SAMPLES;
    }
    if (chime) sample += chime_sample;
    if (sample > INT16_MAX) sample = INT16_MAX;
    if (sample < INT16_MIN) sample = INT16_MIN;
    return (int16_t)sample;
#endif
}

// A remote TTS END/STOP with a nonzero audio_id applies only to that open
// stream; audio_id == 0 matches any open stream.
static inline bool audio_tts_id_matches(bool stream_open, uint32_t active_audio_id, uint32_t ctrl_audio_id)
{
#ifdef LARK_BLOOD_FW
    return lark_fw_audio_tts_id_matches(stream_open, active_audio_id, ctrl_audio_id);
#else
    if (!stream_open) return false;
    return ctrl_audio_id == 0 || active_audio_id == ctrl_audio_id;
#endif
}

// Reassembles 16-bit TTS PCM across arbitrary TCP chunk boundaries and hands
// whole even chunks to the sink.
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
