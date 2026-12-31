#pragma once

enum { ANIM_VU_BARS = 12 };

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"
#include "audio_logic.h"

enum { AUDIO_RATE = AUDIO_SAMPLE_RATE,
       AUDIO_RECORD_CHUNK_SAMPLES = 320, AUDIO_10MS = AUDIO_RATE / 100 };
typedef enum { AUDIO_START_TONE, AUDIO_THINK_TONE, AUDIO_QUIET_TONE, AUDIO_HAPPY_TONE, AUDIO_RING_TONE } audio_tone_t;
typedef esp_err_t (*audio_capture_sink_t)(const int16_t *pcm, size_t samples, void *ctx);

esp_err_t audio_init(void);
void audio_tone(audio_tone_t tone, bool (*stop_requested)(const void *), const void *ctx);
esp_err_t audio_record_stream(int16_t *chunk_buf, bool (*stop_requested)(void), audio_capture_sink_t sink, void *ctx);
int audio_get_volume(void);
esp_err_t audio_set_volume(int level, bool persist);
void audio_stream_begin(void);
esp_err_t audio_stream_write(const int16_t *pcm, size_t samples);
esp_err_t audio_stream_end(void);
void audio_stop_playback(void);
bool audio_take_barge_in(void);
void audio_request_chime(void);
void audio_vu_get(uint8_t mode, uint8_t out_bars[12]);
