// Host property-based and fuzz tests for pure C firmware logic under ASan/UBSan.
#include "audio_logic.h"
#include "frame.h"
#include "net_logic.h"
#include "vad.h"

#include <assert.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint64_t rng_state = 0x9e3779b97f4a7c15ULL;

static uint32_t rng_u32(void)
{
    uint64_t x = rng_state;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    rng_state = x;
    return (uint32_t)((x * 0x2545f4914f6cdd1dULL) >> 32);
}

typedef struct {
    uint8_t *buf;
    size_t cap;
    size_t len;
    unsigned reject_at;
    unsigned calls;
} sink_capture_t;

static bool pbt_sink(const void *data, size_t len, void *ctx)
{
    sink_capture_t *c = ctx;
    // Sink must always receive non-empty, even-length (whole s16le sample) slices.
    assert(len > 0 && (len & 1u) == 0);
    ++c->calls;
    if (c->reject_at && c->calls >= c->reject_at) return false;
    assert(c->len + len <= c->cap);
    memcpy(c->buf + c->len, data, len);
    c->len += len;
    return true;
}

static void pbt_audio_tts_feed(void)
{
    uint8_t src[512];
    uint8_t dst[512];
    for (int trial = 0; trial < 2000; ++trial) {
        size_t total = rng_u32() % (sizeof(src) + 1);
        for (size_t i = 0; i < total; ++i) src[i] = (uint8_t)rng_u32();

        audio_tts_splitter_t split = { 0 };
        sink_capture_t cap = { .buf = dst, .cap = sizeof(dst), .len = 0, .reject_at = 0, .calls = 0 };
        size_t pos = 0;
        while (pos < total) {
            size_t step = rng_u32() % 33; // includes 0, odd, and even lengths
            if (pos + step > total) step = total - pos;
            assert(audio_tts_feed(&split, src + pos, step, pbt_sink, &cap));
            pos += step;
        }
        assert(cap.len == (total & ~(size_t)1));
        assert(split.odd == ((total & 1u) != 0));
        if (split.odd) assert(split.carry == src[total - 1]);
        if (cap.len > 0) assert(memcmp(dst, src, cap.len) == 0);
    }
}

static void pbt_audio_mix_sample(void)
{
    for (int trial = 0; trial < 10000; ++trial) {
        int32_t sample = (int32_t)(rng_u32() % 131072u) - 65536;
        uint32_t played = rng_u32() % (AUDIO_FADE_SAMPLES * 3);
        bool chime = (rng_u32() & 1u) != 0;
        int16_t chime_s = (int16_t)(rng_u32() & 0xffffu);
        int16_t out = audio_mix_sample(sample, played, chime, chime_s);
        if (!chime && played == 0) assert(out == 0);
        if (!chime && played >= AUDIO_FADE_SAMPLES) {
            if (sample > INT16_MAX) assert(out == INT16_MAX);
            else if (sample < INT16_MIN) assert(out == INT16_MIN);
            else assert(out == (int16_t)sample);
        }
    }
}

static void pbt_net_logic(void)
{
    for (int trial = 0; trial < 1000; ++trial) {
        net_backoff_t b;
        net_backoff_init(&b);
        net_upload_t u;
        net_upload_init(&u);
        net_ack_t ack = { 0 }, out = { 0 };
        unsigned consec_fail = 0;

        for (int step = 0; step < 60; ++step) {
            switch (rng_u32() % 6) {
            case 0:
                net_backoff_failed(&b);
                break;
            case 1:
                net_backoff_rejected(&b);
                break;
            case 2:
                net_backoff_connected(&b);
                assert(net_backoff_delay_ms(&b) == NET_BACKOFF_MIN_MS);
                break;
            case 3: {
                bool sent = (rng_u32() & 3u) == 0;
                net_upload_action_t act = net_upload_result(&u, sent, NET_UPLOAD_FAIL_LIMIT);
                if (sent) {
                    consec_fail = 0;
                    assert(act == NET_UPLOAD_SENT);
                } else {
                    ++consec_fail;
                    assert(act == (consec_fail >= NET_UPLOAD_FAIL_LIMIT ? NET_UPLOAD_CANCELLED : NET_UPLOAD_DROPPED));
                }
                break;
            }
            case 4: {
                uint32_t sess = 1 + (rng_u32() % 3);
                uint32_t aid = 1 + (rng_u32() % 5);
                bool aborted = (rng_u32() & 1u) != 0;
                bool had = net_ack_take(&ack, &out);
                bool preserve_completed = had && !out.aborted && out.session == sess && out.audio_id == aid && aborted;
                net_ack_submit(&ack, sess, aid, aborted);
                net_ack_t after = { 0 };
                assert(net_ack_take(&ack, &after));
                if (preserve_completed) {
                    assert(!after.aborted);
                }
                break;
            }
            case 5:
                if (net_ack_take(&ack, &out)) {
                    net_ack_sent(&ack, &out);
                    assert(!net_ack_take(&ack, &out));
                }
                break;
            }
            int d = net_backoff_delay_ms(&b);
            assert(d >= NET_BACKOFF_MIN_MS && d <= NET_BACKOFF_MAX_MS);
        }
    }
}

static void pbt_vad_termination(void)
{
    for (int trial = 0; trial < 400; ++trial) {
        vad_t v = { 0 };
        vad_t w = { 0 };
        int mode = trial % 3; // 0=silence, 1=speech+silence, 2=random
        bool v_done = false, w_done = false;
        for (int f = 0; f < 6200; ++f) {
            uint32_t energy = 0;
            if (mode == 0) {
                energy = rng_u32() % 100;
            } else if (mode == 1) {
                energy = f < 100 ? (200000u + (rng_u32() % 200000u)) : (rng_u32() % 100u);
            } else {
                energy = (rng_u32() & 1u) ? (rng_u32() % 500000u) : (rng_u32() % 50u);
            }
            if (!v_done && vad_update(&v, energy) != VAD_CONTINUE) v_done = true;
            if (!w_done && vad_edge_watchdog(&w, energy)) w_done = true;
        }
        assert(w_done); // Edge watchdog must always terminate by 60 s cap (6000 frames).
        if (mode == 0 || mode == 1) assert(v_done);
    }
}

static uint16_t pbt_fb[FRAME_PIXELS];

static void pbt_frame_fuzz(void)
{
    // Exact-sized heap allocations so ASan detects even 1-byte overreads.
    for (int trial = 0; trial < 1500; ++trial) {
        size_t len = rng_u32() % 512;
        uint8_t *pkt = len ? malloc(len) : NULL;
        for (size_t i = 0; i < len; ++i) pkt[i] = (uint8_t)rng_u32();
        if (len >= FRAME_HEADER_SIZE && (rng_u32() & 1u)) {
            pkt[0] = FRAME_TAG;
            pkt[9] = (uint8_t)(rng_u32() % 5);
        }
        frame_rect_t dirty = { 0 };
        if (frame_apply(pbt_fb, pkt, len, &dirty)) {
            assert(dirty.w > 0 && dirty.h > 0);
            assert((unsigned)dirty.x + (unsigned)dirty.w <= FRAME_WIDTH);
            assert((unsigned)dirty.y + (unsigned)dirty.h <= FRAME_HEIGHT);
        }
        free(pkt);
    }
}

int main(void)
{
    pbt_audio_tts_feed();
    pbt_audio_mix_sample();
    pbt_net_logic();
    pbt_vad_termination();
    pbt_frame_fuzz();
    puts("PASS firmware PBT (audio_tts_feed, audio_mix_sample, net_logic, vad, frame fuzz)");
    return 0;
}
