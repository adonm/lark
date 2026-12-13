// Host property-based and fuzz tests for pure C firmware logic under ASan/UBSan.
#include "audio_logic.h"
#include "debug_parse.h"
#include "display_logic.h"
#include "frame.h"
#include "net_logic.h"
#include "proto.h"
#include "telemetry_logic.h"
#include "touch_gesture.h"
#include "vad.h"
#include "wake_gate.h"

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

static uint64_t rng_u64(void)
{
    return ((uint64_t)rng_u32() << 32) | (uint64_t)rng_u32();
}

static void put_le16(uint8_t *p, uint16_t v)
{
    p[0] = (uint8_t)(v & 0xffu);
    p[1] = (uint8_t)(v >> 8);
}

static uint8_t *alloc_exact_copy(const uint8_t *src, size_t len)
{
    uint8_t *buf = len ? malloc(len) : NULL;
    if (len) {
        assert(buf != NULL);
        memcpy(buf, src, len);
    }
    return buf;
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
            case 1:
                net_backoff_failed(&b);
                break;
            case 2:
                net_backoff_init(&b);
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

    // net_rx_timeout_ms / net_rx_timed_out boundary and monotonicity invariants.
    assert(net_rx_timeout_ms(false, false) == NET_HANDSHAKE_TIMEOUT_MS);
    assert(net_rx_timeout_ms(false, true) == NET_HANDSHAKE_TIMEOUT_MS);
    assert(net_rx_timeout_ms(true, false) == NET_RX_TIMEOUT_AWAKE_MS);
    assert(net_rx_timeout_ms(true, true) == NET_RX_TIMEOUT_SLEEPING_MS);
    assert(net_rx_timeout_ms(false, false) < net_rx_timeout_ms(true, false));
    assert(net_rx_timeout_ms(true, false) < net_rx_timeout_ms(true, true));

    for (int trial = 0; trial < 2000; ++trial) {
        bool welcomed = (rng_u32() & 1u) != 0;
        bool sleeping = (rng_u32() & 1u) != 0;
        int64_t budget_ms = net_rx_timeout_ms(welcomed, sleeping);
        int64_t budget_us = budget_ms * 1000LL;
        int64_t base_us = (int64_t)(rng_u64() % 1000000000000ULL); // 0 .. 1e12 us

        assert(!net_rx_timed_out(base_us, base_us, welcomed, sleeping));
        assert(!net_rx_timed_out(base_us - 1, base_us, welcomed, sleeping));
        assert(!net_rx_timed_out(base_us - budget_us, base_us, welcomed, sleeping));
        assert(!net_rx_timed_out(base_us + budget_us - 1, base_us, welcomed, sleeping));
        assert(!net_rx_timed_out(base_us + budget_us, base_us, welcomed, sleeping));
        assert(net_rx_timed_out(base_us + budget_us + 1, base_us, welcomed, sleeping));

        int64_t dt1 = (int64_t)(rng_u64() % (uint64_t)(budget_us * 2));
        int64_t dt2 = dt1 + (int64_t)(rng_u64() % (uint64_t)(budget_us + 1));
        bool t1 = net_rx_timed_out(base_us + dt1, base_us, welcomed, sleeping);
        bool t2 = net_rx_timed_out(base_us + dt2, base_us, welcomed, sleeping);
        assert(t1 == (dt1 > budget_us));
        assert(t2 == (dt2 > budget_us));
        if (t1) assert(t2);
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
static uint16_t pbt_fb_ref[FRAME_PIXELS];

static bool frame_apply(uint16_t *fb, const uint8_t *data, size_t len, frame_rect_t *dirty)
{
    if (!fb || !dirty) return false;
    frame_decoded_t decoded;
    if (!frame_decode(data, len, &decoded)) return false;
    frame_commit(fb, &decoded);
    *dirty = decoded.rect;
    return true;
}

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

static uint16_t sentinel_pixel(uint16_t x, uint16_t y, uint16_t seed)
{
    return (uint16_t)(seed ^ (uint16_t)(y * 257u + x * 13u + 0x5a3cu));
}

static void fill_sentinel_fb(uint16_t *fb, uint16_t seed)
{
    for (uint16_t y = 0; y < FRAME_HEIGHT; ++y) {
        for (uint16_t x = 0; x < FRAME_WIDTH; ++x) {
            fb[(size_t)y * FRAME_WIDTH + x] = sentinel_pixel(x, y, seed);
        }
    }
}

static void assert_rect_committed_and_sentinels_intact(const uint16_t *fb, frame_rect_t r,
                                                       const uint8_t *expected_bytes, uint16_t seed)
{
    for (uint16_t y = 0; y < FRAME_HEIGHT; ++y) {
        bool in_y = (y >= r.y && y < r.y + r.h);
        for (uint16_t x = 0; x < FRAME_WIDTH; ++x) {
            uint16_t got = fb[(size_t)y * FRAME_WIDTH + x];
            if (in_y && x >= r.x && x < r.x + r.w) {
                size_t idx = ((size_t)(y - r.y) * r.w + (size_t)(x - r.x)) * 2;
                uint16_t want = 0;
                memcpy(&want, expected_bytes + idx, 2);
                assert(got == want);
            } else {
                assert(got == sentinel_pixel(x, y, seed));
            }
        }
    }
}

static void assert_bad_packet_rejected_no_fb_change(const uint8_t *pkt, size_t len)
{
    uint8_t *exact = alloc_exact_copy(pkt, len);
    frame_decoded_t dec = { 0 };
    assert(!frame_decode(exact, len, &dec));
    memcpy(pbt_fb_ref, pbt_fb, sizeof(pbt_fb));
    frame_rect_t dirty = { .x = 7, .y = 8, .w = 9, .h = 10, .rev_lo = 11 };
    assert(!frame_apply(pbt_fb, exact, len, &dirty));
    assert(dirty.x == 7 && dirty.y == 8 && dirty.w == 9 && dirty.h == 10 && dirty.rev_lo == 11);
    assert(memcmp(pbt_fb, pbt_fb_ref, sizeof(pbt_fb)) == 0);
    free(exact);
}

static void write_frame_hdr(uint8_t *hdr, frame_rect_t r, uint8_t codec)
{
    hdr[0] = FRAME_TAG;
    put_le16(hdr + 1, r.x);
    put_le16(hdr + 3, r.y);
    put_le16(hdr + 5, r.w);
    put_le16(hdr + 7, r.h);
    hdr[9] = codec;
    put_le16(hdr + 10, r.rev_lo);
}

static size_t encode_random_rle565(uint8_t *out, uint8_t *expected_bytes, size_t pixels,
                                   size_t *last_tag_off, size_t *last_run_out)
{
    size_t olen = 0;
    size_t done = 0;
    *last_tag_off = 0;
    *last_run_out = 0;
    while (done < pixels) {
        size_t rem = pixels - done;
        size_t run;
        switch (rng_u32() % 5) {
        case 0: run = 1; break;
        case 1: run = 128; break;
        case 2: run = 2 + (rng_u32() % 7); break;
        default: run = 1 + (rng_u32() % 128); break;
        }
        if (run > rem) run = rem;
        *last_tag_off = olen;
        *last_run_out = run;
        bool repeat = (rng_u32() & 1u) != 0;
        if (repeat) {
            out[olen++] = (uint8_t)(0x80u | (run - 1));
            uint8_t lo = (uint8_t)rng_u32();
            uint8_t hi = (uint8_t)rng_u32();
            out[olen++] = lo;
            out[olen++] = hi;
            for (size_t i = 0; i < run; ++i) {
                expected_bytes[(done + i) * 2] = lo;
                expected_bytes[(done + i) * 2 + 1] = hi;
            }
        } else {
            out[olen++] = (uint8_t)(run - 1);
            for (size_t i = 0; i < run; ++i) {
                uint8_t lo = (uint8_t)rng_u32();
                uint8_t hi = (uint8_t)rng_u32();
                out[olen++] = lo;
                out[olen++] = hi;
                expected_bytes[(done + i) * 2] = lo;
                expected_bytes[(done + i) * 2 + 1] = hi;
            }
        }
        done += run;
    }
    return olen;
}

static size_t encode_random_lz4(uint8_t *out, uint8_t *expected_bytes, size_t total_bytes,
                                bool *has_match_out, size_t *match_off_pos, size_t *match_dst_pos)
{
    size_t olen = 0;
    size_t dst_pos = 0;
    *has_match_out = false;
    *match_off_pos = 0;
    *match_dst_pos = 0;

    while (dst_pos < total_bytes) {
        size_t rem = total_bytes - dst_pos;
        size_t lit_len;
        switch (rng_u32() % 5) {
        case 0: lit_len = (dst_pos == 0) ? 1 : 0; break;
        case 1: lit_len = 1 + (rng_u32() % 14); break;
        case 2: lit_len = 15 + (rng_u32() % 30); break;
        case 3: lit_len = 260 + (rng_u32() % 40); break;
        default: lit_len = 1 + (rng_u32() % 64); break;
        }
        if (lit_len > rem) lit_len = rem;

        size_t after_lit_pos = dst_pos + lit_len;
        size_t rem_after_lit = total_bytes - after_lit_pos;
        bool do_match = (rem_after_lit >= 4 && after_lit_pos >= 1 && (rng_u32() % 5 != 0));
        if (!do_match) {
            lit_len = rem;
            after_lit_pos = total_bytes;
            rem_after_lit = 0;
        }

        size_t match_len = 0;
        uint16_t offset = 0;
        if (do_match) {
            switch (rng_u32() % 5) {
            case 0: match_len = 4; break;
            case 1: match_len = 4 + (rng_u32() % 15); break;
            case 2: match_len = 19 + (rng_u32() % 30); break;
            case 3: match_len = 270 + (rng_u32() % 40); break;
            default: match_len = 4 + (rng_u32() % 64); break;
            }
            if (match_len > rem_after_lit) match_len = rem_after_lit;

            size_t max_off = after_lit_pos < 65535 ? after_lit_pos : 65535;
            switch (rng_u32() % 4) {
            case 0: offset = 1; break; // overlapping RLE match
            case 1: offset = (uint16_t)(1 + (rng_u32() % (max_off < 8 ? max_off : 8))); break;
            case 2: offset = (uint16_t)max_off; break;
            default: offset = (uint16_t)(1 + (rng_u32() % max_off)); break;
            }
        }

        uint8_t lit_nib = lit_len >= 15 ? 15u : (uint8_t)lit_len;
        uint8_t match_nib = do_match ? ((match_len - 4) >= 15 ? 15u : (uint8_t)(match_len - 4)) : 0u;
        out[olen++] = (uint8_t)((lit_nib << 4) | match_nib);
        if (lit_len >= 15) {
            size_t extra = lit_len - 15;
            while (extra >= 255) {
                out[olen++] = 255;
                extra -= 255;
            }
            out[olen++] = (uint8_t)extra;
        }
        for (size_t i = 0; i < lit_len; ++i) {
            uint8_t b = (uint8_t)rng_u32();
            out[olen++] = b;
            expected_bytes[dst_pos++] = b;
        }
        if (do_match) {
            if (!*has_match_out) {
                *has_match_out = true;
                *match_off_pos = olen;
                *match_dst_pos = dst_pos;
            }
            put_le16(out + olen, offset);
            olen += 2;
            if (match_len - 4 >= 15) {
                size_t extra = (match_len - 4) - 15;
                while (extra >= 255) {
                    out[olen++] = 255;
                    extra -= 255;
                }
                out[olen++] = (uint8_t)extra;
            }
            for (size_t i = 0; i < match_len; ++i) {
                expected_bytes[dst_pos] = expected_bytes[dst_pos - offset];
                ++dst_pos;
            }
        }
    }
    assert(dst_pos == total_bytes);
    return olen;
}

static void pbt_frame_rle_lz4_roundtrip_and_truncation(void)
{
    size_t max_bytes = (size_t)FRAME_PIXELS * 2;
    uint8_t *expected = malloc(max_bytes);
    // Worst-case RLE565 payload is 3 bytes/pixel (every pixel a 1-pixel literal).
    uint8_t *pkt_buf = malloc(FRAME_HEADER_SIZE + (size_t)FRAME_PIXELS * 3 + 128);
    assert(expected != NULL && pkt_buf != NULL);

    for (int trial = 0; trial < 240; ++trial) {
        frame_rect_t r = { 0 };
        if (trial == 0) {
            r = (frame_rect_t){ 0, 0, FRAME_WIDTH, FRAME_HEIGHT, 1 };
        } else if (trial == 1) {
            r = (frame_rect_t){ FRAME_WIDTH - 1, FRAME_HEIGHT - 1, 1, 1, 2 };
        } else if (trial % 7 == 0) {
            // Exercise full-width fast path in frame_commit.
            uint16_t h = (uint16_t)(1 + (rng_u32() % 24));
            uint16_t y = (uint16_t)(rng_u32() % (FRAME_HEIGHT - h + 1));
            r = (frame_rect_t){ 0, y, FRAME_WIDTH, h, (uint16_t)rng_u32() };
        } else {
            uint16_t max_w = (trial % 15 == 0) ? FRAME_WIDTH : 80;
            uint16_t max_h = (trial % 15 == 0) ? FRAME_HEIGHT : 80;
            uint16_t w = (uint16_t)(1 + (rng_u32() % max_w));
            uint16_t h = (uint16_t)(1 + (rng_u32() % max_h));
            uint16_t x = (uint16_t)(rng_u32() % (FRAME_WIDTH - w + 1));
            uint16_t y = (uint16_t)(rng_u32() % (FRAME_HEIGHT - h + 1));
            r = (frame_rect_t){ x, y, w, h, (uint16_t)rng_u32() };
        }

        size_t pixels = (size_t)r.w * r.h;
        size_t byte_len = pixels * 2;
        uint16_t seed = (uint16_t)rng_u32();

        // 1) RLE565 valid roundtrip + corruption checks.
        size_t last_tag_off = 0, last_run = 0;
        write_frame_hdr(pkt_buf, r, FRAME_CODEC_RLE565);
        size_t rle_len = encode_random_rle565(pkt_buf + FRAME_HEADER_SIZE, expected, pixels,
                                              &last_tag_off, &last_run);
        size_t pkt_len = FRAME_HEADER_SIZE + rle_len;

        uint8_t *exact = alloc_exact_copy(pkt_buf, pkt_len);
        fill_sentinel_fb(pbt_fb, seed);
        frame_decoded_t dec = { 0 };
        assert(frame_decode(exact, pkt_len, &dec));
        assert(dec.rect.x == r.x && dec.rect.y == r.y && dec.rect.w == r.w &&
               dec.rect.h == r.h && dec.rect.rev_lo == r.rev_lo);
        frame_commit(pbt_fb, &dec);
        assert_rect_committed_and_sentinels_intact(pbt_fb, r, expected, seed);
        free(exact);

        // Truncated RLE565 (1 byte short, random shorter length, header-only).
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len - 1);
        assert_bad_packet_rejected_no_fb_change(pkt_buf, FRAME_HEADER_SIZE);
        if (rle_len > 2) {
            size_t cut = FRAME_HEADER_SIZE + 1 + (rng_u32() % (rle_len - 1));
            assert_bad_packet_rejected_no_fb_change(pkt_buf, cut);
        }
        // Trailing garbage byte.
        pkt_buf[pkt_len] = (uint8_t)rng_u32();
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len + 1);
        // Corrupt magic tag.
        pkt_buf[0] ^= 0x55u;
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len);
        pkt_buf[0] = FRAME_TAG;
        // Corrupt codec byte.
        pkt_buf[9] = (uint8_t)(4 + (rng_u32() % 252));
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len);
        pkt_buf[9] = FRAME_CODEC_RLE565;
        // Corrupt final RLE tag so run count overflows or underflows remaining pixels.
        {
            uint8_t orig_tag = pkt_buf[FRAME_HEADER_SIZE + last_tag_off];
            if (last_run < 128) {
                pkt_buf[FRAME_HEADER_SIZE + last_tag_off] = (uint8_t)(orig_tag + 1u);
            } else {
                pkt_buf[FRAME_HEADER_SIZE + last_tag_off] = (uint8_t)(orig_tag - 1u);
            }
            assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len);
            pkt_buf[FRAME_HEADER_SIZE + last_tag_off] = orig_tag;
        }

        // 2) LZ4 valid roundtrip + corruption checks.
        bool has_match = false;
        size_t match_off_pos = 0, match_dst_pos = 0;
        write_frame_hdr(pkt_buf, r, FRAME_CODEC_LZ4);
        size_t lz4_len = encode_random_lz4(pkt_buf + FRAME_HEADER_SIZE, expected, byte_len,
                                           &has_match, &match_off_pos, &match_dst_pos);
        pkt_len = FRAME_HEADER_SIZE + lz4_len;

        seed = (uint16_t)rng_u32();
        exact = alloc_exact_copy(pkt_buf, pkt_len);
        fill_sentinel_fb(pbt_fb, seed);
        dec = (frame_decoded_t){ 0 };
        assert(frame_decode(exact, pkt_len, &dec));
        assert(dec.rect.x == r.x && dec.rect.y == r.y && dec.rect.w == r.w &&
               dec.rect.h == r.h && dec.rect.rev_lo == r.rev_lo);
        frame_commit(pbt_fb, &dec);
        assert_rect_committed_and_sentinels_intact(pbt_fb, r, expected, seed);
        free(exact);

        // Truncated LZ4.
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len - 1);
        assert_bad_packet_rejected_no_fb_change(pkt_buf, FRAME_HEADER_SIZE);
        if (lz4_len > 2) {
            size_t cut = FRAME_HEADER_SIZE + 1 + (rng_u32() % (lz4_len - 1));
            assert_bad_packet_rejected_no_fb_change(pkt_buf, cut);
        }
        // Trailing non-empty literal token (1-byte truncated token and 2-byte output overflow).
        pkt_buf[pkt_len] = 0x10;
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len + 1);
        pkt_buf[pkt_len + 1] = 0xAA;
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len + 2);
        // Trailing token with zero literals and non-zero match nibble (0x01..0x0F) must be rejected.
        pkt_buf[pkt_len] = (uint8_t)(1u + (rng_u32() % 15u));
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len + 1);
        pkt_buf[pkt_len] = 0x01;
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len + 1);
        pkt_buf[pkt_len] = 0x0f;
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len + 1);
        // Corrupt tag.
        pkt_buf[0] = 0x00;
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len);
        pkt_buf[0] = FRAME_TAG;
        // Truncated LZ4 length extension.
        {
            uint8_t bad_ext[FRAME_HEADER_SIZE + 2];
            write_frame_hdr(bad_ext, r, FRAME_CODEC_LZ4);
            bad_ext[FRAME_HEADER_SIZE] = 0xF0;
            bad_ext[FRAME_HEADER_SIZE + 1] = 0xFF;
            assert_bad_packet_rejected_no_fb_change(bad_ext, sizeof(bad_ext));
        }
        // Bad LZ4 back-reference offsets: offset == 0 and offset > dst_pos.
        if (has_match) {
            uint8_t saved0 = pkt_buf[FRAME_HEADER_SIZE + match_off_pos];
            uint8_t saved1 = pkt_buf[FRAME_HEADER_SIZE + match_off_pos + 1];
            put_le16(pkt_buf + FRAME_HEADER_SIZE + match_off_pos, 0);
            assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len);
            if (match_dst_pos < 65535) {
                put_le16(pkt_buf + FRAME_HEADER_SIZE + match_off_pos, (uint16_t)(match_dst_pos + 1));
                assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len);
                put_le16(pkt_buf + FRAME_HEADER_SIZE + match_off_pos, 0xffffu);
                assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len);
            }
            pkt_buf[FRAME_HEADER_SIZE + match_off_pos] = saved0;
            pkt_buf[FRAME_HEADER_SIZE + match_off_pos + 1] = saved1;
        }
    }

    free(expected);
    free(pkt_buf);
}

static void pbt_frame_union_and_strips(void)
{
    for (int y = 0; y < FRAME_HEIGHT; ++y) {
        for (int x = 0; x < FRAME_WIDTH; ++x) {
            pbt_fb[(size_t)y * FRAME_WIDTH + x] = (uint16_t)(((y * 521u) ^ (x * 37u)) & 0xffffu);
        }
    }

    for (int trial = 0; trial < 600; ++trial) {
        frame_bounds_t dirty = { 0 };
        frame_rect_t valids[16];
        size_t n_valid = 0;
        int want_x0 = INT_MAX, want_y0 = INT_MAX, want_x1 = 0, want_y1 = 0;

        int n_ops = 1 + (int)(rng_u32() % 16);
        for (int i = 0; i < n_ops; ++i) {
            frame_rect_t r = { 0 };
            bool make_invalid = (rng_u32() % 4 == 0);
            if (make_invalid) {
                switch (rng_u32() % 4) {
                case 0: r = (frame_rect_t){ 0, 0, 0, 10, 0 }; break;
                case 1: r = (frame_rect_t){ 0, 0, 10, 0, 0 }; break;
                case 2: r = (frame_rect_t){ FRAME_WIDTH - 2, 0, 5, 5, 0 }; break;
                default: r = (frame_rect_t){ 0, FRAME_HEIGHT - 1, 5, 2, 0 }; break;
                }
            } else {
                uint16_t w = (uint16_t)(1 + (rng_u32() % FRAME_WIDTH));
                uint16_t h = (uint16_t)(1 + (rng_u32() % FRAME_HEIGHT));
                uint16_t x = (uint16_t)(rng_u32() % (FRAME_WIDTH - w + 1));
                uint16_t y = (uint16_t)(rng_u32() % (FRAME_HEIGHT - h + 1));
                r = (frame_rect_t){ x, y, w, h, 0 };
                valids[n_valid++] = r;
                int ex0 = r.x & ~1;
                int ex1 = (r.x + r.w + 1) & ~1;
                if (ex0 < want_x0) want_x0 = ex0;
                if (ex1 > want_x1) want_x1 = ex1;
                if ((int)r.y < want_y0) want_y0 = (int)r.y;
                if ((int)(r.y + r.h) > want_y1) want_y1 = (int)(r.y + r.h);
            }
            frame_union(&dirty, r);
        }

        if (n_valid == 0) {
            assert(dirty.x0 == 0 && dirty.x1 == 0 && dirty.y0 == 0 && dirty.y1 == 0);
            assert(display_strip_rows(dirty, 0, DISPLAY_STRIP_ROWS) == 0);
            uint16_t dummy = 0;
            assert(!frame_copy_strip(&dummy, pbt_fb, dirty, 0, 1));
            continue;
        }

        assert(dirty.x0 >= 0 && dirty.x0 < dirty.x1 && dirty.x1 <= FRAME_WIDTH);
        assert((dirty.x0 & 1) == 0 && (dirty.x1 & 1) == 0);
        assert(dirty.y0 >= 0 && dirty.y0 < dirty.y1 && dirty.y1 <= FRAME_HEIGHT);
        assert(dirty.x0 == want_x0 && dirty.x1 == want_x1 && dirty.y0 == want_y0 && dirty.y1 == want_y1);

        for (size_t i = 0; i < n_valid; ++i) {
            assert(dirty.x0 <= valids[i].x && valids[i].x + valids[i].w <= dirty.x1);
            assert(dirty.y0 <= valids[i].y && valids[i].y + valids[i].h <= dirty.y1);
        }

        int strip_rows;
        switch (trial % 4) {
        case 0: strip_rows = DISPLAY_STRIP_ROWS; break;
        case 1: strip_rows = 1; break;
        case 2: strip_rows = FRAME_HEIGHT; break;
        default: strip_rows = 1 + (int)(rng_u32() % (FRAME_HEIGHT + 16)); break;
        }

        int y = dirty.y0;
        int covered = 0;
        size_t width = (size_t)(dirty.x1 - dirty.x0);
        while (y < dirty.y1) {
            int rows = display_strip_rows(dirty, y, strip_rows);
            assert(rows > 0 && rows <= strip_rows && y + rows <= dirty.y1);

            // Exact-sized destination buffer so ASan detects any OOB write.
            uint16_t *strip = malloc((size_t)rows * width * sizeof(*strip));
            assert(strip != NULL);
            assert(frame_copy_strip(strip, pbt_fb, dirty, y, rows));
            for (int r = 0; r < rows; ++r) {
                for (size_t c = 0; c < width; ++c) {
                    assert(strip[(size_t)r * width + c] ==
                           pbt_fb[(size_t)(y + r) * FRAME_WIDTH + (size_t)dirty.x0 + c]);
                }
            }
            free(strip);
            y += rows;
            covered += rows;
        }
        assert(y == dirty.y1 && covered == dirty.y1 - dirty.y0);
        assert(display_strip_rows(dirty, dirty.y1, strip_rows) == 0);
        assert(display_strip_rows(dirty, dirty.y0 - 1, strip_rows) == 0);
        assert(display_strip_rows(dirty, dirty.y0, 0) == 0);

        uint16_t one = 0;
        assert(!frame_copy_strip(&one, pbt_fb, dirty, dirty.y0, 0));
        assert(!frame_copy_strip(&one, pbt_fb, dirty, dirty.y0 - 1, 1));
        assert(!frame_copy_strip(&one, pbt_fb, dirty, dirty.y1, 1));
        assert(!frame_copy_strip(NULL, pbt_fb, dirty, dirty.y0, 1));
        assert(!frame_copy_strip(&one, NULL, dirty, dirty.y0, 1));
    }
}

static char *make_rand_cstr(size_t max_len, bool allow_null, size_t *out_len)
{
    if (allow_null && (rng_u32() % 5 == 0)) {
        *out_len = 0;
        return NULL;
    }
    size_t len = rng_u32() % (max_len + 1);
    char *s = malloc(len + 1);
    assert(s != NULL);
    for (size_t i = 0; i < len; ++i) {
        s[i] = (char)(1 + (rng_u32() % 126)); // non-NUL ASCII
    }
    s[len] = '\0';
    *out_len = len;
    return s;
}

static char *alloc_prefilled_strbuf(size_t cap, bool allow_null, size_t *out_cap)
{
    if (allow_null && (rng_u32() % 4 == 0)) {
        *out_cap = (rng_u32() & 1u) ? 0 : cap;
        return NULL;
    }
    *out_cap = cap;
    if (cap == 0) return NULL;
    char *buf = malloc(cap);
    assert(buf != NULL);
    memset(buf, 0xAA, cap);
    return buf;
}

static void assert_strbuf_terminated(const char *buf, size_t cap, const char *expected, size_t expected_len)
{
    if (!buf || !cap) return;
    assert(memchr(buf, '\0', cap) != NULL);
    size_t want_n = expected_len < cap - 1 ? expected_len : cap - 1;
    assert(strlen(buf) == want_n);
    if (want_n > 0) {
        assert(memcmp(buf, expected, want_n) == 0);
    }
}

static size_t pick_small_or_large_cap(void)
{
    static const size_t caps[] = { 0, 1, 2, 3, 5, 16, 64, 255, 256, 300 };
    return caps[rng_u32() % (sizeof(caps) / sizeof(caps[0]))];
}

static void pbt_proto_codecs(void)
{
    // 1) Header pack/unpack fuzz.
    for (int trial = 0; trial < 2000; ++trial) {
        uint8_t type = (uint8_t)rng_u32();
        uint16_t seq = (uint16_t)rng_u32();
        uint32_t length = (trial % 3 == 0)
                              ? (LARK_PROTO_MAX_PAYLOAD + 1u + (rng_u32() % 1000000u))
                              : (rng_u32() % (LARK_PROTO_MAX_PAYLOAD + 1u));
        uint8_t *hdr_buf = malloc(LARK_PROTO_HDR_SIZE);
        assert(hdr_buf != NULL);
        lark_pack_hdr(hdr_buf, type, seq, length);
        lark_hdr_t out = { 0 };
        bool ok = lark_unpack_hdr(hdr_buf, &out);
        if (length <= LARK_PROTO_MAX_PAYLOAD) {
            assert(ok);
            assert(out.magic == LARK_PROTO_MAGIC && out.type == type &&
                   out.seq == seq && out.length == length);
        } else {
            assert(!ok);
        }
        // Corrupt magic must always fail.
        hdr_buf[0] = (uint8_t)(LARK_PROTO_MAGIC ^ (1u + (rng_u32() % 255u)));
        assert(!lark_unpack_hdr(hdr_buf, &out));
        free(hdr_buf);
    }
    assert(!lark_unpack_hdr(NULL, NULL));

    // 2) Structured encode/decode roundtrips with truncation, tiny caps, NULL strings, reserved0 == 0.
    for (int trial = 0; trial < 400; ++trial) {
        // HELLO
        size_t id_l, comp_l, board_l, fw_l, tok_l;
        char *id = make_rand_cstr(270, true, &id_l);
        char *comp = make_rand_cstr(270, true, &comp_l);
        char *board = make_rand_cstr(270, true, &board_l);
        char *fw = make_rand_cstr(270, true, &fw_l);
        char *tok = make_rand_cstr(270, true, &tok_l);
        lark_hello_t h = {
            .proto_version = (uint8_t)rng_u32(),
            .kind = (uint8_t)rng_u32(),
            .caps_mask = rng_u32(),
            .display_formats = (uint8_t)rng_u32(),
            .frame_codecs = (uint8_t)rng_u32(),
            .width = (uint16_t)rng_u32(),
            .height = (uint16_t)rng_u32(),
            .shape = (uint8_t)rng_u32(),
            .flags = (uint8_t)rng_u32(),
            .udp_port = (uint16_t)rng_u32(),
        };
        size_t clamped_id = id_l > 255 ? 255 : id_l;
        size_t clamped_comp = comp_l > 255 ? 255 : comp_l;
        size_t clamped_board = board_l > 255 ? 255 : board_l;
        size_t clamped_fw = fw_l > 255 ? 255 : fw_l;
        size_t clamped_tok = tok_l > 255 ? 255 : tok_l;
        size_t need = sizeof(h) + clamped_id + clamped_comp + clamped_board + clamped_fw + clamped_tok;

        // Undersized cap must fail cleanly.
        size_t short_cap = rng_u32() % need;
        uint8_t *short_buf = short_cap ? malloc(short_cap) : NULL;
        assert(lark_encode_hello(short_buf, short_cap, &h, id, comp, board, fw, tok) == 0);
        free(short_buf);

        uint8_t *wire = malloc(need);
        assert(wire != NULL);
        assert(lark_encode_hello(wire, need, &h, id, comp, board, fw, tok) == need);

        lark_hello_t hout = { 0 };
        memcpy(&hout, wire, sizeof(hout));
        assert(hout.caps_mask == h.caps_mask && hout.udp_port == h.udp_port &&
               hout.id_len == clamped_id && hout.comp_len == clamped_comp &&
               hout.board_len == clamped_board && hout.fw_len == clamped_fw &&
               hout.tok_len == clamped_tok);
        size_t off = sizeof(hout);
        if (clamped_id) assert(memcmp(wire + off, id, clamped_id) == 0);
        off += clamped_id;
        if (clamped_comp) assert(memcmp(wire + off, comp, clamped_comp) == 0);
        off += clamped_comp;
        if (clamped_board) assert(memcmp(wire + off, board, clamped_board) == 0);
        off += clamped_board;
        if (clamped_fw) assert(memcmp(wire + off, fw, clamped_fw) == 0);
        off += clamped_fw;
        if (clamped_tok) assert(memcmp(wire + off, tok, clamped_tok) == 0);
        free(wire);
        free(id); free(comp); free(board); free(fw); free(tok);

        // RESUME (TX: verify reserved0 is zeroed on wire!)
        size_t rid_l;
        char *rid = make_rand_cstr(270, true, &rid_l);
        size_t clamped_rid = rid_l > 255 ? 255 : rid_l;
        lark_resume_t res = {
            .proto_version = (uint8_t)rng_u32(),
            .reserved0 = rng_u32() | 1u, // intentionally non-zero
        };
        for (size_t i = 0; i < LARK_RESUME_TOKEN_LEN; ++i) res.resume_token[i] = (uint8_t)rng_u32();
        size_t rneed = sizeof(res) + clamped_rid;
        uint8_t *rwire = malloc(rneed);
        assert(rwire != NULL);
        assert(lark_encode_resume(rwire, rneed - 1, &res, rid) == 0);
        assert(lark_encode_resume(rwire, rneed, &res, rid) == rneed);

        lark_resume_t rout = { .reserved0 = 0xdeadbeefu };
        memcpy(&rout, rwire, sizeof(rout));
        assert(rout.reserved0 == 0 && rout.id_len == clamped_rid);
        assert(memcmp(rout.resume_token, res.resume_token, LARK_RESUME_TOKEN_LEN) == 0);
        if (clamped_rid) assert(memcmp(rwire + sizeof(rout), rid, clamped_rid) == 0);
        free(rwire); free(rid);

        // WELCOME (RX)
        size_t wid_l, wcomp_l;
        char *wid = make_rand_cstr(270, true, &wid_l);
        char *wcomp = make_rand_cstr(270, true, &wcomp_l);
        size_t c_wid = wid_l > 255 ? 255 : wid_l;
        size_t c_wcomp = wcomp_l > 255 ? 255 : wcomp_l;
        lark_welcome_t wel = {
            .proto_version = (uint8_t)rng_u32(),
            .flags = (uint8_t)rng_u32(),
            .udp_port = (uint16_t)rng_u32(),
            .ssrc = rng_u32(),
            .max_msg_bytes = rng_u32(),
            .resume_window_ms = rng_u32(),
            .reserved0 = 0,
            .id_len = (uint8_t)c_wid,
            .comp_len = (uint8_t)c_wcomp,
        };
        for (size_t i = 0; i < LARK_RESUME_TOKEN_LEN; ++i) wel.resume_token[i] = (uint8_t)rng_u32();
        size_t wneed = sizeof(wel) + c_wid + c_wcomp;
        uint8_t *wwire = malloc(wneed);
        assert(wwire != NULL);
        memcpy(wwire, &wel, sizeof(wel));
        if (c_wid) memcpy(wwire + sizeof(wel), wid, c_wid);
        if (c_wcomp) memcpy(wwire + sizeof(wel) + c_wid, wcomp, c_wcomp);
        size_t wc1, wc2;
        char *wo1 = alloc_prefilled_strbuf(pick_small_or_large_cap(), true, &wc1);
        char *wo2 = alloc_prefilled_strbuf(pick_small_or_large_cap(), true, &wc2);
        lark_welcome_t wout = { 0 };
        assert(lark_decode_welcome(wwire, wneed, &wout, wo1, wc1, wo2, wc2));
        assert(wout.reserved0 == 0 && wout.ssrc == wel.ssrc && wout.udp_port == wel.udp_port);
        assert_strbuf_terminated(wo1, wc1, wid, c_wid);
        assert_strbuf_terminated(wo2, wc2, wcomp, c_wcomp);
        uint8_t *wtbuf = alloc_exact_copy(wwire, rng_u32() % wneed);
        assert(!lark_decode_welcome(wtbuf, 0, &wout, wo1, wc1, wo2, wc2));
        free(wtbuf);
        wtbuf = alloc_exact_copy(wwire, wneed - 1);
        assert(!lark_decode_welcome(wtbuf, wneed - 1, &wout, wo1, wc1, wo2, wc2));
        free(wtbuf); free(wo1); free(wo2); free(wwire); free(wid); free(wcomp);

        // REJECT (RX)
        size_t msg_l;
        char *msg = make_rand_cstr(270, true, &msg_l);
        size_t c_msg = msg_l > 255 ? 255 : msg_l;
        lark_reject_t rej = { .reason = (uint8_t)rng_u32(), .msg_len = (uint8_t)c_msg };
        size_t jneed = sizeof(rej) + c_msg;
        uint8_t *jwire = malloc(jneed);
        assert(jwire != NULL);
        memcpy(jwire, &rej, sizeof(rej));
        if (c_msg) memcpy(jwire + sizeof(rej), msg, c_msg);
        size_t jc1;
        char *jo1 = alloc_prefilled_strbuf(pick_small_or_large_cap(), true, &jc1);
        lark_reject_t jout = { 0 };
        assert(lark_decode_reject(jwire, jneed, &jout, jo1, jc1));
        assert(jout.reason == rej.reason);
        assert_strbuf_terminated(jo1, jc1, msg, c_msg);
        uint8_t *jtbuf = alloc_exact_copy(jwire, jneed - 1);
        assert(!lark_decode_reject(jtbuf, jneed - 1, &jout, jo1, jc1));
        free(jtbuf); free(jo1); free(jwire); free(msg);

        // REC_CTRL (RX)
        size_t tgt_l;
        char *tgt = make_rand_cstr(270, true, &tgt_l);
        size_t c_tgt = tgt_l > 255 ? 255 : tgt_l;
        lark_rec_ctrl_t rc = {
            .op = (uint8_t)rng_u32(),
            .flags = (uint8_t)rng_u32(),
            .session = (uint16_t)rng_u32(),
            .target_len = (uint8_t)c_tgt,
        };
        size_t rcneed = sizeof(rc) + c_tgt;
        uint8_t *rcwire = malloc(rcneed);
        assert(rcwire != NULL);
        memcpy(rcwire, &rc, sizeof(rc));
        if (c_tgt) memcpy(rcwire + sizeof(rc), tgt, c_tgt);
        size_t rcc1;
        char *rco1 = alloc_prefilled_strbuf(pick_small_or_large_cap(), true, &rcc1);
        lark_rec_ctrl_t rcout = { 0 };
        assert(lark_decode_rec_ctrl(rcwire, rcneed, &rcout, rco1, rcc1));
        assert(rcout.op == rc.op && rcout.flags == rc.flags && rcout.session == rc.session);
        assert_strbuf_terminated(rco1, rcc1, tgt, c_tgt);
        uint8_t *rctbuf = alloc_exact_copy(rcwire, rcneed - 1);
        assert(!lark_decode_rec_ctrl(rctbuf, rcneed - 1, &rcout, rco1, rcc1));
        free(rctbuf); free(rco1); free(rcwire); free(tgt);

        // TTS_CTRL (RX)
        lark_tts_ctrl_t tc = { .op = (uint8_t)rng_u32(), .audio_id = rng_u64() };
        uint8_t *tcwire = malloc(sizeof(tc));
        assert(tcwire != NULL);
        memcpy(tcwire, &tc, sizeof(tc));
        lark_tts_ctrl_t tcout = { 0 };
        assert(lark_decode_tts_ctrl(tcwire, sizeof(tc), &tcout));
        assert(tcout.op == tc.op && tcout.audio_id == tc.audio_id);
        for (size_t tl = 0; tl < sizeof(tc); ++tl) {
            uint8_t *tct = alloc_exact_copy(tcwire, tl);
            assert(!lark_decode_tts_ctrl(tct, tl, &tcout));
            free(tct);
        }
        free(tcwire);
    }

    // 3) Arbitrary raw byte fuzzing across lengths 0..300 with exact-sized buffers.
    for (int trial = 0; trial < 2500; ++trial) {
        size_t len = rng_u32() % 301;
        uint8_t *raw = len ? malloc(len) : NULL;
        for (size_t i = 0; i < len; ++i) raw[i] = (uint8_t)rng_u32();

        // Occasionally craft matching length fields to reach string-copy paths on random payloads.
        if (len >= sizeof(lark_welcome_t) && (rng_u32() & 3u) == 0) {
            size_t rem = len - sizeof(lark_welcome_t);
            size_t a = rem ? (rng_u32() % (rem + 1)) : 0;
            size_t b = rem - a;
            if (a <= 255 && b <= 255) {
                raw[sizeof(lark_welcome_t) - 2] = (uint8_t)a;
                raw[sizeof(lark_welcome_t) - 1] = (uint8_t)b;
            }
        }
        if (len >= sizeof(lark_reject_t) && (rng_u32() & 3u) == 0 && len - sizeof(lark_reject_t) <= 255) {
            raw[1] = (uint8_t)(len - sizeof(lark_reject_t));
        }
        if (len >= sizeof(lark_rec_ctrl_t) && (rng_u32() & 3u) == 0 && len - sizeof(lark_rec_ctrl_t) <= 255) {
            raw[4] = (uint8_t)(len - sizeof(lark_rec_ctrl_t));
        }

        size_t c1, c2;
        char *b1 = alloc_prefilled_strbuf(pick_small_or_large_cap(), true, &c1);
        char *b2 = alloc_prefilled_strbuf(pick_small_or_large_cap(), true, &c2);

        lark_welcome_t w = { 0 };
        if (lark_decode_welcome(raw, len, &w, b1, c1, b2, c2)) {
            if (b1 && c1) assert(memchr(b1, '\0', c1) != NULL);
            if (b2 && c2) assert(memchr(b2, '\0', c2) != NULL);
        }
        if (b1 && c1) memset(b1, 0xAA, c1);
        lark_reject_t rj = { 0 };
        if (lark_decode_reject(raw, len, &rj, b1, c1)) {
            if (b1 && c1) assert(memchr(b1, '\0', c1) != NULL);
        }
        if (b1 && c1) memset(b1, 0xAA, c1);
        lark_rec_ctrl_t rc = { 0 };
        if (lark_decode_rec_ctrl(raw, len, &rc, b1, c1)) {
            if (b1 && c1) assert(memchr(b1, '\0', c1) != NULL);
        }
        lark_tts_ctrl_t tc = { 0 };
        bool tc_ok = lark_decode_tts_ctrl(raw, len, &tc);
        assert(tc_ok == (raw != NULL && len >= sizeof(tc)));

        free(b1);
        free(b2);
        free(raw);
    }
}

static void pbt_parse_edge_url(void)
{
    static const char *const valid_schemes[] = { "http://", "lark://", "" };
    static const char *const bad_schemes[] = { "https://", "ws://", "wss://", "ftp://", "ssh://", "foo://" };
    static const char *const suffixes[] = { "", "/", "/ws", "/a/b?x=1", "?k=v", "#frag", "/p?q=1#f" };

    // 1) Valid structured URLs across schemes, IPv4, hostnames, [IPv6], ports, paths, and tiny host_cap.
    for (int trial = 0; trial < 2000; ++trial) {
        int scheme_i = (int)(rng_u32() % 3);
        const char *scheme = valid_schemes[scheme_i];
        char host_expected[64];
        bool is_ipv6 = false;
        switch (rng_u32() % 3) {
        case 0: // IPv4
            snprintf(host_expected, sizeof(host_expected), "%u.%u.%u.%u",
                     rng_u32() % 256u, rng_u32() % 256u, rng_u32() % 256u, rng_u32() % 256u);
            break;
        case 1: { // hostname
            size_t hlen = 1 + (rng_u32() % 24);
            for (size_t i = 0; i < hlen; ++i) {
                static const char alnum[] = "abcdefghijklmnopqrstuvwxyz0123456789-.";
                host_expected[i] = alnum[rng_u32() % (sizeof(alnum) - 1)];
            }
            host_expected[hlen] = '\0';
            break;
        }
        default: // IPv6
            is_ipv6 = true;
            if (rng_u32() & 1u) {
                snprintf(host_expected, sizeof(host_expected), "::1");
            } else {
                snprintf(host_expected, sizeof(host_expected), "fe80::%x:%x",
                         rng_u32() & 0xffffu, rng_u32() & 0xffffu);
            }
            break;
        }

        bool has_port = (rng_u32() & 1u) != 0;
        uint16_t given_port = (uint16_t)(1u + (rng_u32() % 65535u));
        const char *suffix = suffixes[rng_u32() % (sizeof(suffixes) / sizeof(suffixes[0]))];
        char url[192];
        if (is_ipv6 && has_port) {
            snprintf(url, sizeof(url), "%s[%s]:%u%s", scheme, host_expected, given_port, suffix);
        } else if (is_ipv6) {
            snprintf(url, sizeof(url), "%s[%s]%s", scheme, host_expected, suffix);
        } else if (has_port) {
            snprintf(url, sizeof(url), "%s%s:%u%s", scheme, host_expected, given_port, suffix);
        } else {
            snprintf(url, sizeof(url), "%s%s%s", scheme, host_expected, suffix);
        }

        size_t hlen = strlen(host_expected);
        // Exact-sized buffer: cap == hlen + 1 must succeed.
        char *ok_buf = malloc(hlen + 1);
        assert(ok_buf != NULL);
        memset(ok_buf, 0xCC, hlen + 1);
        uint16_t port = 0;
        assert(lark_parse_edge_url(url, ok_buf, hlen + 1, &port));
        assert(memchr(ok_buf, '\0', hlen + 1) != NULL);
        assert(strcmp(ok_buf, host_expected) == 0);
        if (scheme_i == 0) {
            assert(port == LARK_DEFAULT_DEVICE_PORT); // http:// always maps to 8766
        } else {
            assert(port == (has_port ? given_port : LARK_DEFAULT_DEVICE_PORT));
        }
        free(ok_buf);

        // Undersized buffer (cap <= hlen) must return false without OOB.
        size_t tiny_cap = rng_u32() % (hlen + 1);
        char *tiny_buf = tiny_cap ? malloc(tiny_cap) : NULL;
        assert(!lark_parse_edge_url(url, tiny_buf, tiny_cap, &port));
        free(tiny_buf);
    }

    // 2) Structured invalid inputs must always return false.
    char host[64];
    uint16_t port = 0;
    assert(!lark_parse_edge_url(NULL, host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://host", NULL, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://host", host, 0, &port));
    assert(!lark_parse_edge_url("lark://host", host, sizeof(host), NULL));
    assert(!lark_parse_edge_url("", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("http://", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark:///path", host, sizeof(host), &port));
    assert(!lark_parse_edge_url(":8766", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://host:", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("http://host:0", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://host:0", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://host:65536", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://host:999999999999999999999", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://host:abc", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://host:80a", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://host:-1", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://host:+8766", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://host: 8766", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://host:\t8766", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("http://host:+80", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("http://host: 80", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://[::1]:", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://[::1]:+7777", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://[::1]: 7777", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://[::1]:0", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://[::1]:70000", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://[::1]extra", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://[::1", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://[]", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://a:b:c", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://user@host:8766", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("user:pass@host", host, sizeof(host), &port));
    for (size_t i = 0; i < sizeof(bad_schemes) / sizeof(bad_schemes[0]); ++i) {
        char bad[64];
        snprintf(bad, sizeof(bad), "%s10.0.0.1:8766", bad_schemes[i]);
        assert(!lark_parse_edge_url(bad, host, sizeof(host), &port));
    }

    // 3) Random byte/token URL fuzzing with exact-sized buffers.
    static const char alphabet[] = "ab019:/.?#@[]-_x!%";
    for (int trial = 0; trial < 3000; ++trial) {
        size_t ulen = rng_u32() % 64;
        char *url = malloc(ulen + 1);
        assert(url != NULL);
        size_t pos = 0;
        if ((rng_u32() % 3) == 0 && ulen >= 7) {
            const char *pfx = (rng_u32() & 1u) ? "http://" : "lark://";
            memcpy(url, pfx, 7);
            pos = 7;
        }
        for (; pos < ulen; ++pos) {
            url[pos] = alphabet[rng_u32() % (sizeof(alphabet) - 1)];
        }
        url[ulen] = '\0';

        size_t cap = rng_u32() % 48;
        char *out = cap ? malloc(cap) : NULL;
        if (out) memset(out, 0xEE, cap);
        uint16_t out_port = 0;
        if (lark_parse_edge_url(url, out, cap, &out_port)) {
            assert(cap > 0 && out != NULL);
            assert(memchr(out, '\0', cap) != NULL);
            assert(out[0] != '\0');
            assert(strchr(out, '@') == NULL);
            assert(out_port >= 1);
            if (strncmp(url, "http://", 7) == 0) {
                assert(out_port == LARK_DEFAULT_DEVICE_PORT);
            }
        }
        free(out);
        free(url);
    }
}

static void pbt_display_and_touch_logic(void)
{
    // 1) display_level_is_sleeping exhaustive boundary check.
    for (int level = -100; level <= 200; ++level) {
        assert(display_level_is_sleeping(level) == (level <= DISPLAY_LEVEL_DIM));
    }

    // 2) display_idle_dimmed over random flags + uint32_t wraparound.
    for (int trial = 0; trial < 5000; ++trial) {
        bool has_battery = (rng_u32() & 1u) != 0;
        bool linked = (rng_u32() & 1u) != 0;
        bool busy = (rng_u32() & 1u) != 0;
        uint32_t last_ms, now_ms, idle_ms;
        if (trial % 3 == 0) {
            // Exercise uint32_t wraparound around UINT32_MAX.
            uint32_t before_wrap = rng_u32() % 200000u;
            uint32_t after_wrap = rng_u32() % 200000u;
            last_ms = UINT32_MAX - before_wrap;
            now_ms = after_wrap;
            idle_ms = (trial & 1) ? DISPLAY_IDLE_DIM_MS : (rng_u32() % 400000u);
        } else {
            last_ms = rng_u32();
            uint32_t delta = rng_u32() % 300000u;
            now_ms = last_ms + delta;
            idle_ms = (trial % 5 == 0) ? delta : (rng_u32() % 300000u);
        }
        bool dimmed = display_idle_dimmed(has_battery, linked, busy, now_ms, last_ms, idle_ms);
        if (busy) assert(!dimmed);
        if (!has_battery && linked) assert(!dimmed);
        if (!busy && (has_battery || !linked)) {
            assert(dimmed == ((uint32_t)(now_ms - last_ms) >= idle_ms));
        }
    }

    // 3) touch_gesture_update over random (pressed, x, y, dt_ms) sequences with boot (<60ms) and uint32_t wraparound.
    for (int trial = 0; trial < 1000; ++trial) {
        touch_gesture_t g = { 0 };
        uint32_t now_ms = (trial % 3 == 0) ? (UINT32_MAX - (rng_u32() % 400u))
                        : (trial % 3 == 1) ? (rng_u32() % 60u)
                                           : (1000u + (rng_u32() % 100000u));

        bool in_press = false;
        bool crossed_drag = false;
        unsigned unpressed_streak = 0;
        uint16_t start_x = 0, start_y = 0, last_x = 0, last_y = 0, sent_x = 0, sent_y = 0;
        bool had_drag_event = false;
        uint32_t prev_drag_ms = 0;

        for (int step = 0; step < 120; ++step) {
            uint32_t dt = rng_u32() % 90u; // covers < 60 ms, == 60 ms, and > 60 ms
            now_ms += dt;
            bool pressed = (rng_u32() % 3 != 0);
            uint16_t x = (uint16_t)(rng_u32() % FRAME_WIDTH);
            uint16_t y = (uint16_t)(rng_u32() % FRAME_HEIGHT);
            if (in_press && (rng_u32() % 4 == 0)) {
                // Keep movement small on some steps to exercise tap vs drag threshold.
                int dx = (int)(rng_u32() % 7) - 3;
                int dy = (int)(rng_u32() % 7) - 3;
                int nx = (int)start_x + dx;
                int ny = (int)start_y + dy;
                if (nx < 0) nx = 0;
                if (nx >= FRAME_WIDTH) nx = FRAME_WIDTH - 1;
                if (ny < 0) ny = 0;
                if (ny >= FRAME_HEIGHT) ny = FRAME_HEIGHT - 1;
                x = (uint16_t)nx;
                y = (uint16_t)ny;
            }

            touch_event_t ev = touch_gesture_update(&g, pressed, x, y, now_ms);

            if (!in_press) {
                // Never TAP, UP, or DRAG without a prior PRESS.
                assert(ev.kind == TOUCH_NONE || ev.kind == TOUCH_PRESS);
                if (pressed) {
                    assert(ev.kind == TOUCH_PRESS && ev.x == x && ev.y == y);
                    in_press = true;
                    crossed_drag = false;
                    unpressed_streak = 0;
                    start_x = last_x = sent_x = x;
                    start_y = last_y = sent_y = y;
                    had_drag_event = false;
                } else {
                    assert(ev.kind == TOUCH_NONE);
                }
            } else if (!pressed) {
                ++unpressed_streak;
                if (unpressed_streak == 1) {
                    // Single-poll debounce must suppress immediate release.
                    assert(ev.kind == TOUCH_NONE);
                } else {
                    // Exactly one terminal event (TAP or UP), never both.
                    assert(unpressed_streak == 2);
                    if (crossed_drag) {
                        assert(ev.kind == TOUCH_UP && ev.x == last_x && ev.y == last_y);
                    } else {
                        assert(ev.kind == TOUCH_TAP && ev.x == start_x && ev.y == start_y);
                    }
                    in_press = false;
                    unpressed_streak = 0;
                }
            } else {
                // Still pressed: single missing poll resets cleanly.
                unpressed_streak = 0;
                last_x = x;
                last_y = y;
                if (abs((int)x - (int)start_x) + abs((int)y - (int)start_y) >= 10) {
                    crossed_drag = true;
                }
                assert(ev.kind == TOUCH_NONE || ev.kind == TOUCH_DRAG);
                bool moved = (x != sent_x || y != sent_y);
                bool can_drag = crossed_drag && moved && (!had_drag_event || (uint32_t)(now_ms - prev_drag_ms) >= 60u);
                assert((ev.kind == TOUCH_DRAG) == can_drag);
                if (ev.kind == TOUCH_DRAG) {
                    assert(ev.x == x && ev.y == y);
                    had_drag_event = true;
                    prev_drag_ms = now_ms;
                    sent_x = x;
                    sent_y = y;
                }
            }
        }
    }
}

static void pbt_telemetry_and_vad(void)
{
    // 1) telemetry_cpu_pct range [0, 100] and monotonicity in idle_us.
    assert(telemetry_cpu_pct(0, 0) == 0);
    assert(telemetry_cpu_pct(0, 12345) == 0);
    for (int trial = 0; trial < 3000; ++trial) {
        uint64_t cap = 1 + (rng_u64() % 1000000000000ULL);
        uint64_t idle1 = rng_u64() % (cap + cap / 4 + 1);
        uint64_t idle2 = rng_u64() % (cap + cap / 4 + 1);
        if (idle1 > idle2) {
            uint64_t tmp = idle1;
            idle1 = idle2;
            idle2 = tmp;
        }
        unsigned p1 = telemetry_cpu_pct(cap, idle1);
        unsigned p2 = telemetry_cpu_pct(cap, idle2);
        assert(p1 <= 100 && p2 <= 100);
        assert(p1 >= p2); // monotonic non-increasing in idle_us
        assert(telemetry_cpu_pct(cap, 0) == 100);
        assert(telemetry_cpu_pct(cap, cap) == 0);
        assert(telemetry_cpu_pct(cap, cap + 1) == 0);
    }

    // 2) Exhaustive telemetry_reset_reason(-100..200) non-NULL check.
    for (int r = -100; r <= 200; ++r) {
        const char *name = telemetry_reset_reason(r);
        assert(name != NULL && name[0] != '\0');
        bool known = (r == 1 || (r >= 3 && r <= 12));
        if (known) assert(strcmp(name, "other") != 0);
        else assert(strcmp(name, "other") == 0);
    }
    assert(telemetry_status_interval_ms(false) < telemetry_status_interval_ms(true));

    // 3) telemetry_gap_update / close exact accumulation.
    telemetry_gap_update(NULL, 1000, true);
    telemetry_gap_close(NULL, 2000);
    for (int trial = 0; trial < 1000; ++trial) {
        telemetry_gap_t gap = { 0 };
        int64_t now_us = 1 + (int64_t)(rng_u32() % 100000u);
        int64_t ref_start = 0;
        uint32_t ref_total_ms = 0;

        for (int step = 0; step < 50; ++step) {
            now_us += (int64_t)(rng_u32() % 50000u);
            int op = (int)(rng_u32() % 3);
            if (op == 0) {
                telemetry_gap_update(&gap, now_us, true);
                if (!ref_start) ref_start = now_us;
            } else if (op == 1) {
                telemetry_gap_update(&gap, now_us, false);
                if (ref_start) {
                    if (now_us > ref_start) ref_total_ms += (uint32_t)((now_us - ref_start) / 1000);
                    ref_start = 0;
                }
            } else {
                telemetry_gap_close(&gap, now_us);
                if (ref_start) {
                    if (now_us > ref_start) ref_total_ms += (uint32_t)((now_us - ref_start) / 1000);
                    ref_start = 0;
                }
            }
            assert(gap.gap_start_us == ref_start);
            assert(gap.total_ms == ref_total_ms);
        }
        now_us += 10000;
        telemetry_gap_close(&gap, now_us);
        if (ref_start) {
            ref_total_ms += (uint32_t)((now_us - ref_start) / 1000);
            ref_start = 0;
        }
        assert(gap.gap_start_us == 0 && gap.total_ms == ref_total_ms);
    }

    // 4) power_low_battery_update strike/reset invariants.
    assert(!power_low_battery_update(NULL, 0, 3000, false));
    for (int trial = 0; trial < 1000; ++trial) {
        unsigned strikes = 0;
        unsigned ref_strikes = 0;
        for (int step = 0; step < 40; ++step) {
            int pct = (int)(rng_u32() % 120u) - 10; // includes negative unavailable gauge
            unsigned mv = 3200u + (rng_u32() % 1000u);
            bool charging = (rng_u32() % 4 == 0);

            bool trig = power_low_battery_update(&strikes, pct, mv, charging);
            bool crit = (pct >= 0 && !charging) &&
                        (mv < POWER_LOW_MV_THRESHOLD ||
                         (pct <= POWER_LOW_PCT_THRESHOLD && mv < POWER_LOW_PCT_MV_CEILING));
            if (!crit) {
                ref_strikes = 0;
            } else if (ref_strikes < POWER_LOW_STRIKES_REQUIRED) {
                ++ref_strikes;
            }
            assert(strikes == ref_strikes);
            assert(strikes <= POWER_LOW_STRIKES_REQUIRED);
            assert(trig == (ref_strikes >= POWER_LOW_STRIKES_REQUIRED));
            if (charging || pct < 0) assert(!trig && strikes == 0);
        }
    }

    // 5) VAD: 5,000 random energy streams (0..UINT32_MAX).
    enum { VAD_MIN_THRESH = 320u * 320u, VAD_MAX_THRESH = 2400u * 2400u };
    for (int trial = 0; trial < 5000; ++trial) {
        vad_t v = { 0 };
        vad_t w = { 0 };
        int profile = trial % 6;
        bool v_done = false;
        bool w_done = false;
        unsigned w_consec_silent = 0;

        for (int f = 0; f < 6000; ++f) {
            uint32_t energy;
            switch (profile) {
            case 0: energy = rng_u32(); break; // full 0..UINT32_MAX
            case 1: energy = (rng_u32() & 1u) ? UINT32_MAX : 0u; break;
            case 2: energy = rng_u32() % (VAD_MAX_THRESH * 2u); break;
            case 3: energy = (f < 25) ? rng_u32() : (rng_u32() % VAD_MIN_THRESH); break;
            case 4: energy = (f < 500) ? (VAD_MAX_THRESH + (rng_u32() % 1000000u)) : 0u; break;
            default: energy = (rng_u32() % 8 == 0) ? rng_u32() : (rng_u32() % 50000u); break;
            }

            if (!v_done) {
                vad_result_t res = vad_update(&v, energy);
                assert(res == VAD_CONTINUE || res == VAD_SEND);
                if (f == 19) {
                    assert(v.threshold >= VAD_MIN_THRESH && v.threshold <= VAD_MAX_THRESH);
                }
                if (res == VAD_SEND) v_done = true;
            }
            if (!w_done) {
                bool fired = vad_edge_watchdog(&w, energy);
                if (f == 19) {
                    assert(w.threshold >= VAD_MIN_THRESH && w.threshold <= VAD_MAX_THRESH);
                }
                if (f >= 20) {
                    if (energy < w.threshold) ++w_consec_silent;
                    else w_consec_silent = 0;
                    if (w_consec_silent >= 800) assert(fired);
                }
                if (fired) w_done = true;
            }
            if (v_done && w_done) break;
        }
        assert(w_done); // Always terminates by frame 6000 or 800 consecutive silent post-cal frames.
    }
}

typedef struct {
    wake_gate_t *gate;
    int datagrams;
    int recv_calls;
    bool allow_mid_race;
    bool allow_late_race;
    bool late_race_sent;
    unsigned wakes_sent;
    unsigned wakes_drained;
} pbt_wake_sock_t;

static int pbt_wake_recv(void *ctx, void *buf, size_t len)
{
    pbt_wake_sock_t *s = ctx;
    assert(buf != NULL && len >= 1);
    ++s->recv_calls;
    // wake_gate_drain must clear pending before calling recv.
    assert(!atomic_load_explicit(&s->gate->pending, memory_order_acquire));

    if (s->allow_mid_race && (rng_u32() % 4 == 0)) {
        // Producer races during recv pass.
        if (wake_gate_request(s->gate)) {
            if (rng_u32() % 5 == 0) {
                wake_gate_clear(s->gate); // simulated send failure
            } else {
                ++s->datagrams;
                ++s->wakes_sent;
            }
        }
    }

    if (s->datagrams <= 0) {
        if (s->allow_late_race && (rng_u32() % 3 == 0)) {
            // Producer races after empty recv, before select().
            bool sent = wake_gate_request(s->gate);
            assert(sent); // pending was cleared before recv, so late racer MUST send!
            ++s->datagrams;
            ++s->wakes_sent;
            s->late_race_sent = true;
        }
        return -1;
    }

    int take = s->datagrams < (int)len ? s->datagrams : (int)len;
    if (take > 1 && (rng_u32() & 1u)) take = 1;
    s->datagrams -= take;
    s->wakes_drained += (unsigned)take;
    memset(buf, 1, (size_t)take);
    return take;
}

static void pbt_debug_parse_and_wake_gate(void)
{
    // 1) debug_parse_level and debug_parse_tap structured boundary & whitespace/key-order tests.
    static const char *const ws_opts[] = { "", " ", "\t", "\r\n", " \t\n " };
    int lvl = -1;
    uint16_t tx = 0, ty = 0;

    for (int trial = 0; trial < 1000; ++trial) {
        const char *w0 = ws_opts[rng_u32() % 5];
        const char *w1 = ws_opts[rng_u32() % 5];
        const char *w2 = ws_opts[rng_u32() % 5];
        const char *w3 = ws_opts[rng_u32() % 5];
        const char *w4 = ws_opts[rng_u32() % 5];
        char buf[128];

        int want_lvl = (trial == 0) ? 0 : (trial == 1) ? 100 : (int)(rng_u32() % 101u);
        snprintf(buf, sizeof(buf), "%s{%s\"level\"%s:%s%d%s}%s", w0, w1, w2, w3, want_lvl, w4, w0);
        assert(debug_parse_level(buf, &lvl) && lvl == want_lvl);

        // Out-of-range level must fail.
        int bad_lvl = 101 + (int)(rng_u32() % 500u);
        snprintf(buf, sizeof(buf), "%s{%s\"level\"%s:%s%d%s}%s", w0, w1, w2, w3, bad_lvl, w4, w0);
        assert(!debug_parse_level(buf, &lvl));

        // Valid tap in both key orders.
        uint16_t want_x = (trial == 0) ? 0 : (trial == 1) ? (FRAME_WIDTH - 1) : (uint16_t)(rng_u32() % FRAME_WIDTH);
        uint16_t want_y = (trial == 0) ? 0 : (trial == 1) ? (FRAME_HEIGHT - 1) : (uint16_t)(rng_u32() % FRAME_HEIGHT);
        if (trial & 1) {
            snprintf(buf, sizeof(buf), "%s{%s\"x\"%s:%s%u%s,%s\"y\"%s:%s%u%s}%s",
                     w0, w1, w2, w3, want_x, w4, w1, w2, w3, want_y, w4, w0);
        } else {
            snprintf(buf, sizeof(buf), "%s{%s\"y\"%s:%s%u%s,%s\"x\"%s:%s%u%s}%s",
                     w0, w1, w2, w3, want_y, w4, w1, w2, w3, want_x, w4, w0);
        }
        assert(debug_parse_tap(buf, FRAME_WIDTH, FRAME_HEIGHT, &tx, &ty) && tx == want_x && ty == want_y);
    }

    // Boundary rejections.
    assert(!debug_parse_level(NULL, &lvl));
    assert(!debug_parse_level("{\"level\":0}", NULL));
    assert(!debug_parse_level("{\"level\":101}", &lvl));
    assert(!debug_parse_level("{\"level\":99999999999999999999999}", &lvl));
    assert(!debug_parse_tap(NULL, FRAME_WIDTH, FRAME_HEIGHT, &tx, &ty));
    assert(!debug_parse_tap("{\"x\":0,\"y\":0}", FRAME_WIDTH, FRAME_HEIGHT, NULL, &ty));
    assert(!debug_parse_tap("{\"x\":0,\"y\":0}", 0, FRAME_HEIGHT, &tx, &ty));
    assert(!debug_parse_tap("{\"x\":0,\"y\":0}", FRAME_WIDTH, 0, &tx, &ty));
    {
        char bbuf[96];
        snprintf(bbuf, sizeof(bbuf), "{\"x\":%u,\"y\":0}", (unsigned)FRAME_WIDTH);
        assert(!debug_parse_tap(bbuf, FRAME_WIDTH, FRAME_HEIGHT, &tx, &ty));
        snprintf(bbuf, sizeof(bbuf), "{\"x\":0,\"y\":%u}", (unsigned)FRAME_HEIGHT);
        assert(!debug_parse_tap(bbuf, FRAME_WIDTH, FRAME_HEIGHT, &tx, &ty));
        snprintf(bbuf, sizeof(bbuf), "{\"x\":%u,\"y\":%u}", (unsigned)FRAME_WIDTH, (unsigned)FRAME_HEIGHT);
        assert(!debug_parse_tap(bbuf, FRAME_WIDTH, FRAME_HEIGHT, &tx, &ty));
        assert(!debug_parse_tap("{\"x\":999999999999999999999,\"y\":0}", FRAME_WIDTH, FRAME_HEIGHT, &tx, &ty));
        assert(!debug_parse_tap("{\"x\":0,\"y\":65536}", FRAME_WIDTH, FRAME_HEIGHT, &tx, &ty));
    }

    // Random ASCII/binary fuzz with exact-sized heap allocations.
    for (int trial = 0; trial < 3000; ++trial) {
        size_t len = rng_u32() % 64;
        char *s = malloc(len + 1);
        assert(s != NULL);
        for (size_t i = 0; i < len; ++i) {
            if (trial & 1) {
                static const char tok[] = "{}:\"',xy level0123456789-\t\r\n";
                s[i] = tok[rng_u32() % (sizeof(tok) - 1)];
            } else {
                s[i] = (char)(1 + (rng_u32() % 255));
            }
        }
        s[len] = '\0';
        if (debug_parse_level(s, &lvl)) {
            assert(lvl >= 0 && lvl <= 100);
        }
        if (debug_parse_tap(s, FRAME_WIDTH, FRAME_HEIGHT, &tx, &ty)) {
            assert(tx < FRAME_WIDTH && ty < FRAME_HEIGHT);
        }
        free(s);
    }

    // 2) debug_mic_* state machine fuzz (including uint32_t generation wraparound).
    {
        debug_mic_state_t wrap = { .len = 640, .pos = 10, .gen = UINT32_MAX };
        uint32_t g1 = debug_mic_invalidate(&wrap);
        assert(g1 == 1 && wrap.gen == 1 && wrap.len == 0 && wrap.pos == 0);
        wrap.gen = UINT32_MAX;
        debug_mic_abort(&wrap, UINT32_MAX);
        assert(wrap.gen == 1 && wrap.len == 0 && wrap.pos == 0);
    }
    for (int trial = 0; trial < 1000; ++trial) {
        const size_t max_bytes = 4096;
        size_t test_len = rng_u32() % (max_bytes + 64);
        assert(debug_mic_len_valid(test_len, max_bytes) ==
               (test_len > 0 && test_len <= max_bytes && (test_len % 2) == 0));

        debug_mic_state_t s = { 0 };
        uint32_t cur_gen = 0;
        uint32_t stale_gen = 0;
        size_t committed_len = 0;

        for (int step = 0; step < 50; ++step) {
            switch (rng_u32() % 4) {
            case 0: {
                stale_gen = cur_gen;
                cur_gen = debug_mic_invalidate(&s);
                assert(cur_gen != 0 && cur_gen != stale_gen);
                committed_len = 0;
                assert(s.len == 0 && s.pos == 0 && s.gen == cur_gen);
                break;
            }
            case 1: {
                bool use_stale = (rng_u32() % 3 == 0);
                uint32_t g = use_stale ? stale_gen : cur_gen;
                size_t total = (rng_u32() % 5 == 0) ? (max_bytes + 2) : (rng_u32() % (max_bytes + 1));
                size_t offset = (rng_u32() % 3 == 0) ? 0 : (rng_u32() % (total + 16));
                size_t len = rng_u32() % 512;
                bool commit = (rng_u32() & 1u) != 0;

                bool expect_ok = (g == cur_gen) && (total <= max_bytes) && ((total % 2) == 0) &&
                                 (offset <= total) && (len <= total - offset);
                bool ok = debug_mic_load_ok(&s, g, offset, len, total, max_bytes, commit);
                assert(ok == expect_ok);
                if (ok) {
                    if (offset == 0) committed_len = 0;
                    if (commit) committed_len = total;
                }
                assert(s.len == committed_len);
                break;
            }
            case 2: {
                bool use_stale = (rng_u32() & 1u) != 0;
                uint32_t g = use_stale ? stale_gen : cur_gen;
                debug_mic_abort(&s, g);
                if (g == cur_gen) {
                    stale_gen = cur_gen;
                    cur_gen = s.gen;
                    assert(cur_gen != 0 && cur_gen != stale_gen);
                    committed_len = 0;
                }
                assert(s.len == committed_len && s.gen == cur_gen);
                break;
            }
            default:
                assert(!debug_mic_load_ok(NULL, cur_gen, 0, 0, 0, max_bytes, false));
                debug_mic_abort(NULL, cur_gen);
                break;
            }
        }
    }

    // 3) wake_gate request / clear / drain / send-failure race fuzzing.
    for (int trial = 0; trial < 1000; ++trial) {
        wake_gate_t gate = { 0 };
        pbt_wake_sock_t sock = { .gate = &gate };

        for (int step = 0; step < 60; ++step) {
            switch (rng_u32() % 4) {
            case 0: // Producer wake request (with occasional send failure + clear).
                if (wake_gate_request(&gate)) {
                    if (rng_u32() % 4 == 0) {
                        // Send failed: clearing must allow immediate retry.
                        wake_gate_clear(&gate);
                        assert(wake_gate_request(&gate));
                    }
                    ++sock.datagrams;
                    ++sock.wakes_sent;
                } else {
                    // Coalesced only while pending is true.
                    assert(atomic_load(&gate.pending));
                }
                break;
            case 1: // Drain with mid-drain races only (no late race).
                sock.allow_mid_race = true;
                sock.allow_late_race = false;
                sock.late_race_sent = false;
                wake_gate_drain(&gate, pbt_wake_recv, &sock);
                // Must never strand pending==true with an empty socket.
                assert(sock.datagrams == 0);
                assert(!atomic_load(&gate.pending));
                break;
            case 2: // Drain with both mid-drain and late races.
                sock.allow_mid_race = true;
                sock.allow_late_race = true;
                sock.late_race_sent = false;
                wake_gate_drain(&gate, pbt_wake_recv, &sock);
                if (sock.late_race_sent) {
                    // Late racer queued a fresh datagram that wakes select().
                    assert(sock.datagrams > 0 && atomic_load(&gate.pending));
                } else {
                    assert(sock.datagrams == 0 && !atomic_load(&gate.pending));
                }
                break;
            default: // Clean drain.
                sock.allow_mid_race = false;
                sock.allow_late_race = false;
                sock.late_race_sent = false;
                wake_gate_drain(&gate, pbt_wake_recv, &sock);
                assert(sock.datagrams == 0 && !atomic_load(&gate.pending));
                break;
            }
        }
        // Final clean drain must reconcile every sent datagram.
        sock.allow_mid_race = false;
        sock.allow_late_race = false;
        wake_gate_drain(&gate, pbt_wake_recv, &sock);
        assert(sock.datagrams == 0 && !atomic_load(&gate.pending));
        assert(sock.wakes_sent == sock.wakes_drained);
    }
}

int main(void)
{
    pbt_audio_tts_feed();
    pbt_audio_mix_sample();
    pbt_net_logic();
    pbt_vad_termination();
    pbt_frame_fuzz();
    pbt_frame_rle_lz4_roundtrip_and_truncation();
    pbt_frame_union_and_strips();
    pbt_proto_codecs();
    pbt_parse_edge_url();
    pbt_display_and_touch_logic();
    pbt_telemetry_and_vad();
    pbt_debug_parse_and_wake_gate();
    puts("PASS firmware PBT (audio, net, vad, frame rle/lz4/strips, proto, url, display/touch, telemetry, debug/wake)");
    return 0;
}
