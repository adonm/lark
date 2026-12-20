// Host property-based and fuzz tests for pure C firmware logic under ASan/UBSan.
#include "audio_logic.h"
#include "debug_parse.h"
#include "display_logic.h"
#include "frame.h"
#include "net_logic.h"
#include "peripherals_logic.h"
#include "proto.h"
#include "telemetry_logic.h"
#include "touch_gesture.h"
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

static void pbt_audio_tts_id_matches(void)
{
    static const uint32_t edge_ids[] = {
        0u, 1u, 2u, 3u, 0xffu, 0x100u, 0xffffu, 0x10000u,
        0x7ffffffeu, 0x7fffffffu, 0x80000000u, 0x80000001u, 0x80000002u,
        0xfffffffeu, 0xffffffffu,
    };
    const size_t n_edge = sizeof(edge_ids) / sizeof(edge_ids[0]);
    for (size_t i = 0; i < n_edge; ++i) {
        for (size_t j = 0; j < n_edge; ++j) {
            uint32_t active = edge_ids[i];
            uint32_t incoming = edge_ids[j];
            assert(!audio_tts_id_matches(false, active, incoming));
            bool want = (incoming == 0u || incoming == active);
            assert(audio_tts_id_matches(true, active, incoming) == want);
        }
    }

    for (int trial = 0; trial < 10000; ++trial) {
        uint32_t active = rng_u32();
        uint32_t incoming = rng_u32();

        // Closed stream always rejects, even wildcard 0 and exact active_id.
        assert(!audio_tts_id_matches(false, active, 0u));
        assert(!audio_tts_id_matches(false, active, active));
        assert(!audio_tts_id_matches(false, active, incoming));

        // Open stream always accepts wildcard 0 and exact active_id.
        assert(audio_tts_id_matches(true, active, 0u));
        assert(audio_tts_id_matches(true, active, active));
        assert(audio_tts_id_matches(true, active, incoming) == (incoming == 0u || incoming == active));

        // High-bit toggle, neighbor IDs, and single-bit flips must be rejected whenever non-zero != active.
        uint32_t probes[4] = {
            active ^ 0x80000000u,
            active + 1u,
            active - 1u,
            active ^ (1u << (rng_u32() & 31u)),
        };
        for (size_t k = 0; k < 4; ++k) {
            uint32_t p = probes[k];
            bool expect = (p == 0u || p == active);
            assert(audio_tts_id_matches(true, active, p) == expect);
            assert(!audio_tts_id_matches(false, active, p));
        }
    }
}

static void pbt_net_logic(void)
{
    for (int trial = 0; trial < 1000; ++trial) {
        net_backoff_t b;
        net_backoff_init(&b);
        net_ack_t ack = { 0 }, out = { 0 };

        for (int step = 0; step < 60; ++step) {
            switch (rng_u32() % 5) {
            case 0:
            case 1:
                net_backoff_failed(&b);
                break;
            case 2:
                net_backoff_init(&b);
                assert(net_backoff_delay_ms(&b) == NET_BACKOFF_MIN_MS);
                break;
            case 3: {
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
            case 4:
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

    // Ordered SPSC rec_tx_ring: FIFO ordering, 1-slot REC_END reservation, and UINT_MAX wraparound.
    for (int trial = 0; trial < 1500; ++trial) {
        net_rec_slot_t slots[NET_REC_RING_CAP];
        net_rec_slot_t ref[NET_REC_RING_CAP];
        net_rec_ring_t ring;
        assert(net_rec_ring_init(&ring, slots, NET_REC_RING_CAP));
        if (trial % 4 == 0) {
            // Start near UINT_MAX to exercise 32-bit unsigned index wraparound.
            unsigned start = UINT_MAX - (rng_u32() % 16u);
            atomic_store(&ring.head, start);
            atomic_store(&ring.tail, start);
        }
        uint32_t ref_head = 0, ref_tail = 0;
        uint8_t pcm[LARK_REC_PCM_BYTES];

        for (int step = 0; step < 100; ++step) {
            uint32_t used = ref_head - ref_tail;
            assert(net_rec_ring_used(&ring) == used);
            unsigned op = rng_u32() % 10;
            if (op < 5) {
                // Push REC_PCM
                uint32_t sess = 1u + (rng_u32() % 4u);
                uint16_t rec_sess = (uint16_t)rng_u32();
                size_t bytes = (rng_u32() % 4 == 0) ? LARK_REC_PCM_BYTES : (rng_u32() % (LARK_REC_PCM_BYTES + 1));
                for (size_t i = 0; i < bytes; ++i) pcm[i] = (uint8_t)rng_u32();
                bool ok = net_rec_ring_push_pcm(&ring, sess, rec_sess, pcm, bytes);
                assert(ok == (used < NET_REC_RING_CAP - 1u));
                if (ok) {
                    net_rec_slot_t *r = &ref[ref_head & (NET_REC_RING_CAP - 1u)];
                    r->kind = NET_REC_SLOT_PCM;
                    r->cancelled = 0;
                    r->rec_session = rec_sess;
                    r->pcm_bytes = (uint16_t)bytes;
                    r->session = sess;
                    if (bytes) memcpy(r->pcm, pcm, bytes);
                    ++ref_head;
                }
            } else if (op < 7) {
                // Push REC_END
                uint32_t sess = 1u + (rng_u32() % 4u);
                uint16_t rec_sess = (uint16_t)rng_u32();
                bool cancelled = (rng_u32() & 1u) != 0;
                bool ok = net_rec_ring_push_end(&ring, sess, rec_sess, cancelled);
                assert(ok == (used < NET_REC_RING_CAP));
                if (ok) {
                    net_rec_slot_t *r = &ref[ref_head & (NET_REC_RING_CAP - 1u)];
                    r->kind = NET_REC_SLOT_END;
                    r->cancelled = cancelled ? 1u : 0u;
                    r->rec_session = rec_sess;
                    r->pcm_bytes = 0;
                    r->session = sess;
                    ++ref_head;
                }
            } else {
                // Pop or peek+consume
                net_rec_slot_t got;
                if (rng_u32() & 1u) {
                    const net_rec_slot_t *p = net_rec_ring_peek(&ring);
                    assert((p != NULL) == (used > 0));
                    if (p) {
                        got = *p;
                        net_rec_ring_consume(&ring);
                    } else {
                        continue;
                    }
                } else {
                    bool ok = net_rec_ring_pop(&ring, &got);
                    assert(ok == (used > 0));
                    if (!ok) continue;
                }
                const net_rec_slot_t *want = &ref[ref_tail & (NET_REC_RING_CAP - 1u)];
                assert(got.kind == want->kind && got.cancelled == want->cancelled &&
                       got.rec_session == want->rec_session && got.pcm_bytes == want->pcm_bytes &&
                       got.session == want->session);
                if (want->kind == NET_REC_SLOT_PCM && want->pcm_bytes > 0) {
                    assert(memcmp(got.pcm, want->pcm, want->pcm_bytes) == 0);
                }
                ++ref_tail;
            }
        }
        // Drain remaining items and verify strict FIFO match.
        while (ref_tail != ref_head) {
            net_rec_slot_t got;
            assert(net_rec_ring_pop(&ring, &got));
            const net_rec_slot_t *want = &ref[ref_tail & (NET_REC_RING_CAP - 1u)];
            assert(got.kind == want->kind && got.cancelled == want->cancelled &&
                   got.rec_session == want->rec_session && got.pcm_bytes == want->pcm_bytes &&
                   got.session == want->session);
            if (want->kind == NET_REC_SLOT_PCM && want->pcm_bytes > 0) {
                assert(memcmp(got.pcm, want->pcm, want->pcm_bytes) == 0);
            }
            ++ref_tail;
        }
        assert(net_rec_ring_used(&ring) == 0 && net_rec_ring_peek(&ring) == NULL);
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
            pkt[10] = (uint8_t)(rng_u32() % 4);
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
    put_le16(hdr + 0, r.x);
    put_le16(hdr + 2, r.y);
    put_le16(hdr + 4, r.w);
    put_le16(hdr + 6, r.h);
    put_le16(hdr + 8, r.rev_lo);
    hdr[10] = codec;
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

static void pbt_frame_raw_lz4_roundtrip_and_truncation(void)
{
    size_t max_bytes = (size_t)FRAME_PIXELS * 2;
    uint8_t *expected = malloc(max_bytes);
    uint8_t *pkt_buf = malloc(FRAME_HEADER_SIZE + max_bytes + 4096);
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

        size_t byte_len = (size_t)r.w * r.h * 2;
        uint16_t seed = (uint16_t)rng_u32();

        // 1) RAW valid roundtrip + truncation/corruption checks.
        write_frame_hdr(pkt_buf, r, LARK_CODEC_RAW);
        for (size_t i = 0; i < byte_len; ++i) {
            uint8_t b = (uint8_t)rng_u32();
            expected[i] = b;
            pkt_buf[FRAME_HEADER_SIZE + i] = b;
        }
        size_t pkt_len = FRAME_HEADER_SIZE + byte_len;

        uint8_t *exact = alloc_exact_copy(pkt_buf, pkt_len);
        fill_sentinel_fb(pbt_fb, seed);
        frame_decoded_t dec = { 0 };
        assert(frame_decode(exact, pkt_len, &dec));
        assert(dec.rect.x == r.x && dec.rect.y == r.y && dec.rect.w == r.w &&
               dec.rect.h == r.h && dec.rect.rev_lo == r.rev_lo);
        frame_commit(pbt_fb, &dec);
        assert_rect_committed_and_sentinels_intact(pbt_fb, r, expected, seed);
        free(exact);

        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len - 1);
        assert_bad_packet_rejected_no_fb_change(pkt_buf, FRAME_HEADER_SIZE);
        assert_bad_packet_rejected_no_fb_change(pkt_buf, rng_u32() % FRAME_HEADER_SIZE);
        pkt_buf[pkt_len] = (uint8_t)rng_u32();
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len + 1);
        // Any codec other than 0 (RAW) or 1 (LZ4) must be rejected.
        pkt_buf[10] = (uint8_t)(2 + (rng_u32() % 254));
        assert_bad_packet_rejected_no_fb_change(pkt_buf, pkt_len);
        pkt_buf[10] = LARK_CODEC_RAW;

        // 2) LZ4 valid roundtrip + corruption checks.
        bool has_match = false;
        size_t match_off_pos = 0, match_dst_pos = 0;
        write_frame_hdr(pkt_buf, r, LARK_CODEC_LZ4);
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
        // Truncated LZ4 length extension.
        {
            uint8_t bad_ext[FRAME_HEADER_SIZE + 2];
            write_frame_hdr(bad_ext, r, LARK_CODEC_LZ4);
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

    // 2) Structured encode/decode roundtrips with truncation, tiny caps, NULL strings.
    for (int trial = 0; trial < 400; ++trial) {
        // HELLO
        size_t id_l, board_l, fw_l, tok_l;
        char *id = make_rand_cstr(270, true, &id_l);
        char *board = make_rand_cstr(270, true, &board_l);
        char *fw = make_rand_cstr(270, true, &fw_l);
        char *tok = make_rand_cstr(270, true, &tok_l);
        lark_hello_t h = {
            .proto_version = (uint8_t)rng_u32(),
            .flags = (uint8_t)rng_u32(),
            .width = (uint16_t)rng_u32(),
            .height = (uint16_t)rng_u32(),
            .shape = (uint8_t)rng_u32(),
        };
        size_t clamped_id = id_l > 255 ? 255 : id_l;
        size_t clamped_board = board_l > 255 ? 255 : board_l;
        size_t clamped_fw = fw_l > 255 ? 255 : fw_l;
        size_t clamped_tok = tok_l > 255 ? 255 : tok_l;
        size_t need = sizeof(h) + clamped_id + clamped_board + clamped_fw + clamped_tok;

        // Undersized cap must fail cleanly.
        size_t short_cap = rng_u32() % need;
        uint8_t *short_buf = short_cap ? malloc(short_cap) : NULL;
        assert(lark_encode_hello(short_buf, short_cap, &h, id, board, fw, tok) == 0);
        free(short_buf);

        uint8_t *wire = malloc(need);
        assert(wire != NULL);
        assert(lark_encode_hello(wire, need, &h, id, board, fw, tok) == need);

        lark_hello_t hout = { 0 };
        memcpy(&hout, wire, sizeof(hout));
        assert(hout.proto_version == h.proto_version && hout.flags == h.flags &&
               hout.width == h.width && hout.height == h.height && hout.shape == h.shape &&
               hout.id_len == clamped_id && hout.board_len == clamped_board &&
               hout.fw_len == clamped_fw && hout.tok_len == clamped_tok);
        size_t off = sizeof(hout);
        if (clamped_id) assert(memcmp(wire + off, id, clamped_id) == 0);
        off += clamped_id;
        if (clamped_board) assert(memcmp(wire + off, board, clamped_board) == 0);
        off += clamped_board;
        if (clamped_fw) assert(memcmp(wire + off, fw, clamped_fw) == 0);
        off += clamped_fw;
        if (clamped_tok) assert(memcmp(wire + off, tok, clamped_tok) == 0);
        free(wire);
        free(id); free(board); free(fw); free(tok);

        // REC_PCM (TX)
        size_t pcm_l = rng_u32() % (LARK_REC_PCM_BYTES + 1);
        uint8_t *pcm = pcm_l ? malloc(pcm_l) : NULL;
        for (size_t i = 0; i < pcm_l; ++i) pcm[i] = (uint8_t)rng_u32();
        uint16_t rec_sess = (uint16_t)rng_u32();
        size_t pneed = sizeof(lark_rec_pcm_hdr_t) + pcm_l;
        uint8_t *pwire = malloc(pneed);
        assert(pwire != NULL);
        assert(lark_encode_rec_pcm(pwire, pneed - 1, rec_sess, pcm, pcm_l) == 0);
        assert(lark_encode_rec_pcm(pwire, pneed, rec_sess, pcm, pcm_l) == pneed);
        lark_rec_pcm_hdr_t phdr = { 0 };
        memcpy(&phdr, pwire, sizeof(phdr));
        assert(phdr.session == rec_sess);
        if (pcm_l) assert(memcmp(pwire + sizeof(phdr), pcm, pcm_l) == 0);
        free(pwire); free(pcm);

        // WELCOME (RX)
        lark_welcome_t wel = { .proto_version = (uint8_t)rng_u32() };
        uint8_t wwire[2] = { wel.proto_version, 0xFF };
        lark_welcome_t wout = { 0 };
        assert(lark_decode_welcome(wwire, sizeof(wel), &wout));
        assert(wout.proto_version == wel.proto_version);
        assert(!lark_decode_welcome(wwire, 0, &wout));
        assert(!lark_decode_welcome(wwire, 2, &wout));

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
        lark_rec_ctrl_t rc = { .op = (uint8_t)rng_u32(), .session = (uint16_t)rng_u32() };
        uint8_t rcwire[sizeof(rc) + 1];
        memcpy(rcwire, &rc, sizeof(rc));
        rcwire[sizeof(rc)] = 0xAA;
        lark_rec_ctrl_t rcout = { 0 };
        assert(lark_decode_rec_ctrl(rcwire, sizeof(rc), &rcout));
        assert(rcout.op == rc.op && rcout.session == rc.session);
        assert(!lark_decode_rec_ctrl(rcwire, sizeof(rc) + 1, &rcout));
        for (size_t rl = 0; rl < sizeof(rc); ++rl) {
            uint8_t *rct = alloc_exact_copy(rcwire, rl);
            assert(!lark_decode_rec_ctrl(rct, rl, &rcout));
            free(rct);
        }

        // TTS_CTRL (RX)
        lark_tts_ctrl_t tc = { .op = (uint8_t)rng_u32(), .audio_id = rng_u32() };
        uint8_t tcwire[sizeof(tc) + 1];
        memcpy(tcwire, &tc, sizeof(tc));
        tcwire[sizeof(tc)] = 0xBB;
        lark_tts_ctrl_t tcout = { 0 };
        assert(lark_decode_tts_ctrl(tcwire, sizeof(tc), &tcout));
        assert(tcout.op == tc.op && tcout.audio_id == tc.audio_id);
        assert(!lark_decode_tts_ctrl(tcwire, sizeof(tc) + 1, &tcout));
        for (size_t tl = 0; tl < sizeof(tc); ++tl) {
            uint8_t *tct = alloc_exact_copy(tcwire, tl);
            assert(!lark_decode_tts_ctrl(tct, tl, &tcout));
            free(tct);
        }

        // LED (RX)
        lark_led_t ld = {
            .mode = (uint8_t)rng_u32(),
            .r = (uint8_t)rng_u32(),
            .g = (uint8_t)rng_u32(),
            .b = (uint8_t)rng_u32(),
            .period_ms = (uint16_t)rng_u32(),
        };
        uint8_t ldwire[sizeof(ld) + 1];
        memcpy(ldwire, &ld, sizeof(ld));
        ldwire[sizeof(ld)] = 0xCC;
        lark_led_t ldout = { 0 };
        assert(lark_decode_led(ldwire, sizeof(ld), &ldout));
        assert(ldout.mode == ld.mode && ldout.r == ld.r && ldout.g == ld.g &&
               ldout.b == ld.b && ldout.period_ms == ld.period_ms);
        assert(!lark_decode_led(ldwire, sizeof(ld) + 1, &ldout));
        for (size_t ll = 0; ll < sizeof(ld); ++ll) {
            uint8_t *ldt = alloc_exact_copy(ldwire, ll);
            assert(!lark_decode_led(ldt, ll, &ldout));
            free(ldt);
        }
    }

    // 3) Arbitrary raw byte fuzzing across lengths 0..300 with exact-sized buffers.
    for (int trial = 0; trial < 2500; ++trial) {
        size_t len = rng_u32() % 301;
        uint8_t *raw = len ? malloc(len) : NULL;
        for (size_t i = 0; i < len; ++i) raw[i] = (uint8_t)rng_u32();

        if (len >= sizeof(lark_reject_t) && (rng_u32() & 3u) == 0 && len - sizeof(lark_reject_t) <= 255) {
            raw[1] = (uint8_t)(len - sizeof(lark_reject_t));
        }

        size_t c1;
        char *b1 = alloc_prefilled_strbuf(pick_small_or_large_cap(), true, &c1);

        lark_welcome_t w = { 0 };
        assert(lark_decode_welcome(raw, len, &w) == (raw != NULL && len == sizeof(w)));

        lark_reject_t rj = { 0 };
        if (lark_decode_reject(raw, len, &rj, b1, c1)) {
            if (b1 && c1) assert(memchr(b1, '\0', c1) != NULL);
        }

        lark_rec_ctrl_t rc = { 0 };
        assert(lark_decode_rec_ctrl(raw, len, &rc) == (raw != NULL && len == sizeof(rc)));

        lark_tts_ctrl_t tc = { 0 };
        assert(lark_decode_tts_ctrl(raw, len, &tc) == (raw != NULL && len == sizeof(tc)));

        lark_led_t ld = { 0 };
        assert(lark_decode_led(raw, len, &ld) == (raw != NULL && len == sizeof(ld)));

        free(b1);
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

    // 3) touch_gesture_update over random (pressed, x, y) sequences: tap-only with 10 px movement filter.
    for (int trial = 0; trial < 1000; ++trial) {
        touch_gesture_t g = { 0 };

        bool in_press = false;
        bool moved_far = false;
        unsigned unpressed_streak = 0;
        uint16_t start_x = 0, start_y = 0;

        for (int step = 0; step < 120; ++step) {
            bool pressed = (rng_u32() % 3 != 0);
            uint16_t x = (uint16_t)(rng_u32() % FRAME_WIDTH);
            uint16_t y = (uint16_t)(rng_u32() % FRAME_HEIGHT);
            if (in_press && (rng_u32() % 4 == 0)) {
                // Keep movement small on some steps to exercise the 10 px filter.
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

            touch_event_t ev = touch_gesture_update(&g, pressed, x, y);

            if (!in_press) {
                assert(ev.kind == TOUCH_NONE || ev.kind == TOUCH_PRESS);
                if (pressed) {
                    assert(ev.kind == TOUCH_PRESS && ev.x == x && ev.y == y);
                    in_press = true;
                    moved_far = false;
                    unpressed_streak = 0;
                    start_x = x;
                    start_y = y;
                } else {
                    assert(ev.kind == TOUCH_NONE);
                }
            } else if (!pressed) {
                ++unpressed_streak;
                if (unpressed_streak == 1) {
                    assert(ev.kind == TOUCH_NONE);
                } else {
                    assert(unpressed_streak == 2);
                    if (moved_far) {
                        assert(ev.kind == TOUCH_NONE);
                    } else {
                        assert(ev.kind == TOUCH_TAP && ev.x == start_x && ev.y == start_y);
                    }
                    in_press = false;
                    unpressed_streak = 0;
                }
            } else {
                unpressed_streak = 0;
                if (abs((int)x - (int)start_x) + abs((int)y - (int)start_y) >= 10) {
                    moved_far = true;
                }
                assert(ev.kind == TOUCH_NONE);
            }
        }
    }
}

static void pbt_telemetry_logic(void)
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

typedef struct {
    uint32_t seq;
    frame_rect_t rect;
    bool full_screen;
} pbt_disp_pkt_t;

static size_t pbt_disp_pkt_live = 0;
static size_t pbt_disp_pkt_freed_in_op = 0;

static void pbt_disp_pkt_free(void *ptr)
{
    assert(ptr != NULL);
    assert(pbt_disp_pkt_live > 0);
    --pbt_disp_pkt_live;
    ++pbt_disp_pkt_freed_in_op;
    free(ptr);
}

static pbt_disp_pkt_t *pbt_disp_pkt_alloc(uint32_t seq, bool full_screen)
{
    pbt_disp_pkt_t *p = malloc(sizeof(*p));
    assert(p != NULL);
    p->seq = seq;
    p->full_screen = full_screen;
    if (full_screen) {
        p->rect = (frame_rect_t){ 0, 0, FRAME_WIDTH, FRAME_HEIGHT, (uint16_t)seq };
    } else {
        uint16_t w = (uint16_t)(1u + (rng_u32() % (FRAME_WIDTH - 1u)));
        uint16_t h = (uint16_t)(1u + (rng_u32() % (FRAME_HEIGHT - 1u)));
        uint16_t x = (uint16_t)(rng_u32() % (FRAME_WIDTH - w + 1u));
        uint16_t y = (uint16_t)(rng_u32() % (FRAME_HEIGHT - h + 1u));
        p->rect = (frame_rect_t){ x, y, w, h, (uint16_t)seq };
    }
    ++pbt_disp_pkt_live;
    return p;
}

static void pbt_display_pkt_queue(void)
{
    pbt_disp_pkt_live = 0;
    pbt_disp_pkt_freed_in_op = 0;

    // NULL-safety checks.
    display_pkt_queue_clear(NULL, pbt_disp_pkt_free);
    assert(display_pkt_queue_pop(NULL) == NULL);
    {
        display_pkt_queue_t q0 = { 0 };
        pbt_disp_pkt_t *dummy = pbt_disp_pkt_alloc(1u, false);
        assert(!display_pkt_queue_push(NULL, dummy, false, pbt_disp_pkt_free));
        assert(!display_pkt_queue_push(&q0, NULL, false, pbt_disp_pkt_free));
        assert(!display_pkt_queue_push(&q0, NULL, true, pbt_disp_pkt_free));
        pbt_disp_pkt_free(dummy);
        assert(pbt_disp_pkt_live == 0);
    }

    for (int trial = 0; trial < 800; ++trial) {
        display_pkt_queue_t q = { 0 };
        uint32_t ref_seq[DISPLAY_PKT_QUEUE_CAP] = { 0 };
        bool ref_full[DISPLAY_PKT_QUEUE_CAP] = { false };
        size_t ref_count = 0;
        uint32_t next_seq = 0;

        for (int step = 0; step < 80; ++step) {
            unsigned op = rng_u32() % 10u;
            if (op < 4u) {
                // Push partial dirty rect.
                pbt_disp_pkt_t *pkt = pbt_disp_pkt_alloc(++next_seq, false);
                bool is_full = (pkt->rect.x == 0 && pkt->rect.y == 0 &&
                                pkt->rect.w == FRAME_WIDTH && pkt->rect.h == FRAME_HEIGHT);
                assert(!is_full);
                pbt_disp_pkt_freed_in_op = 0;
                bool ok = display_pkt_queue_push(&q, pkt, is_full, pbt_disp_pkt_free);
                assert(ok == (ref_count < DISPLAY_PKT_QUEUE_CAP));
                if (ok) {
                    assert(pbt_disp_pkt_freed_in_op == 0);
                    ref_seq[ref_count] = next_seq;
                    ref_full[ref_count] = false;
                    ++ref_count;
                } else {
                    // Overflow must free the rejected partial without disturbing queued deltas.
                    assert(pbt_disp_pkt_freed_in_op == 1);
                }
            } else if (op < 6u) {
                // Push full-screen frame (FRAME_WIDTH x FRAME_HEIGHT): supersedes entire queue.
                pbt_disp_pkt_t *pkt = pbt_disp_pkt_alloc(++next_seq, true);
                bool is_full = (pkt->rect.x == 0 && pkt->rect.y == 0 &&
                                pkt->rect.w == FRAME_WIDTH && pkt->rect.h == FRAME_HEIGHT);
                assert(is_full);
                size_t prev_count = ref_count;
                pbt_disp_pkt_freed_in_op = 0;
                assert(display_pkt_queue_push(&q, pkt, is_full, pbt_disp_pkt_free));
                assert(pbt_disp_pkt_freed_in_op == prev_count);
                assert(q.count == 1);
                ref_seq[0] = next_seq;
                ref_full[0] = true;
                ref_count = 1;
            } else if (op < 9u) {
                // Pop next FIFO packet.
                pbt_disp_pkt_t *got = (pbt_disp_pkt_t *)display_pkt_queue_pop(&q);
                if (ref_count == 0) {
                    assert(got == NULL);
                } else {
                    assert(got != NULL);
                    assert(got->seq == ref_seq[0] && got->full_screen == ref_full[0]);
                    if (got->full_screen) {
                        assert(got->rect.w == FRAME_WIDTH && got->rect.h == FRAME_HEIGHT);
                    }
                    for (size_t i = 1; i < ref_count; ++i) {
                        ref_seq[i - 1] = ref_seq[i];
                        ref_full[i - 1] = ref_full[i];
                    }
                    --ref_count;
                    pbt_disp_pkt_free(got);
                }
            } else {
                // Clear all queued packets.
                size_t prev_count = ref_count;
                pbt_disp_pkt_freed_in_op = 0;
                display_pkt_queue_clear(&q, pbt_disp_pkt_free);
                assert(pbt_disp_pkt_freed_in_op == prev_count);
                assert(q.count == 0 && q.head == 0);
                ref_count = 0;
            }

            // Per-step structural, FIFO, and zero-leak conservation invariants.
            assert(q.count <= DISPLAY_PKT_QUEUE_CAP);
            assert(q.count == ref_count);
            assert(pbt_disp_pkt_live == ref_count);
            for (size_t i = 0; i < q.count; ++i) {
                pbt_disp_pkt_t *slot = (pbt_disp_pkt_t *)q.slots[(q.head + i) % DISPLAY_PKT_QUEUE_CAP];
                assert(slot != NULL && slot->seq == ref_seq[i] && slot->full_screen == ref_full[i]);
            }
        }

        // End of trial: alternate between FIFO drain and clear, always ending with 0 live allocations.
        if (trial & 1) {
            while (ref_count > 0) {
                pbt_disp_pkt_t *got = (pbt_disp_pkt_t *)display_pkt_queue_pop(&q);
                assert(got != NULL && got->seq == ref_seq[0] && got->full_screen == ref_full[0]);
                for (size_t i = 1; i < ref_count; ++i) {
                    ref_seq[i - 1] = ref_seq[i];
                    ref_full[i - 1] = ref_full[i];
                }
                --ref_count;
                pbt_disp_pkt_free(got);
            }
            assert(display_pkt_queue_pop(&q) == NULL);
        } else {
            pbt_disp_pkt_freed_in_op = 0;
            display_pkt_queue_clear(&q, pbt_disp_pkt_free);
            assert(pbt_disp_pkt_freed_in_op == ref_count);
            ref_count = 0;
        }
        assert(q.count == 0 && pbt_disp_pkt_live == 0);
    }
}

static bool rev_in_list(const uint16_t *list, size_t n, uint16_t rev)
{
    for (size_t i = 0; i < n; ++i) {
        if (list[i] == rev) return true;
    }
    return false;
}

static void pbt_display_state_reconnect_race(void)
{
    // NULL-safety checks.
    {
        uint16_t shown = 99u;
        display_state_set_link(NULL, true);
        assert(!display_state_note_frame(NULL, 1u, 1u));
        display_blit_plan_t np = display_state_take_blit(NULL);
        assert(!np.has_rev && np.area.x0 == 0 && np.area.x1 == 0);
        assert(!display_state_finish_blit(NULL, np, &shown));
        assert(shown == 99u);
    }

    for (int trial = 0; trial < 800; ++trial) {
        display_state_t st = { 0 };
        uint32_t ref_gen = 0;
        if (trial % 5 == 0) {
            // Exercise uint32_t link_gen wraparound near UINT32_MAX.
            st.link_gen = UINT32_MAX - (rng_u32() % 4u);
            ref_gen = st.link_gen;
        }
        bool ref_linked = false;
        bool ref_dirty_has_rev = false;
        uint16_t ref_dirty_rev = 0;
        bool ref_dirty_nonempty = false;

        uint16_t cur_session_revs[128];
        size_t cur_session_rev_count = 0;

        uint32_t stale_gens[32];
        size_t stale_gen_count = 0;

        display_blit_plan_t inflight[16];
        size_t inflight_count = 0;

        uint16_t shown_rev = 0;
        uint16_t rev_seq = 0;

        for (int step = 0; step < 80; ++step) {
            unsigned op = rng_u32() % 10u;
            if (op < 2u) {
                // Link disconnect / reconnect transition: bumps link_gen and invalidates prior revs.
                if (stale_gen_count < sizeof(stale_gens) / sizeof(stale_gens[0])) {
                    stale_gens[stale_gen_count++] = st.link_gen;
                } else {
                    stale_gens[rng_u32() % stale_gen_count] = st.link_gen;
                }
                bool connected = (rng_u32() & 1u) != 0;
                display_state_set_link(&st, connected);
                ++ref_gen;
                ref_linked = connected;
                ref_dirty_has_rev = false;
                ref_dirty_rev = 0;
                if (!connected) ref_dirty_nonempty = true;
                cur_session_rev_count = 0;

                assert(st.link_gen == ref_gen);
                assert(st.linked == ref_linked);
                assert(!st.dirty_has_rev && st.dirty_rev == 0);
                if (!connected) {
                    assert(st.dirty_bounds.x0 == 0 && st.dirty_bounds.y0 == 0 &&
                           st.dirty_bounds.x1 == FRAME_WIDTH && st.dirty_bounds.y1 == FRAME_HEIGHT);
                }
            } else if (op < 5u) {
                // Frame note arriving from current link_gen vs stale pre-reconnect or bogus link_gen.
                uint32_t pkt_gen = st.link_gen;
                unsigned pick = rng_u32() % 4u;
                if (pick == 1u && stale_gen_count > 0) {
                    pkt_gen = stale_gens[rng_u32() % stale_gen_count];
                } else if (pick == 2u) {
                    pkt_gen = st.link_gen - 1u;
                } else if (pick == 3u) {
                    pkt_gen = st.link_gen + 1u;
                }
                uint16_t rev = ++rev_seq; // unique within trial so stale revs never collide with current revs
                bool ok = display_state_note_frame(&st, pkt_gen, rev);
                bool want_ok = ref_linked && (pkt_gen == ref_gen);
                assert(ok == want_ok);
                if (ok) {
                    uint16_t w = (uint16_t)(1u + (rng_u32() % FRAME_WIDTH));
                    uint16_t h = (uint16_t)(1u + (rng_u32() % FRAME_HEIGHT));
                    uint16_t x = (uint16_t)(rng_u32() % (FRAME_WIDTH - w + 1u));
                    uint16_t y = (uint16_t)(rng_u32() % (FRAME_HEIGHT - h + 1u));
                    frame_union(&st.dirty_bounds, (frame_rect_t){ x, y, w, h, rev });
                    ref_dirty_has_rev = true;
                    ref_dirty_rev = rev;
                    ref_dirty_nonempty = true;
                    assert(cur_session_rev_count < sizeof(cur_session_revs) / sizeof(cur_session_revs[0]));
                    cur_session_revs[cur_session_rev_count++] = rev;
                }
            } else if (op < 7u) {
                // Take a paint flush plan; either finish it immediately or defer it as in-flight.
                display_blit_plan_t plan = display_state_take_blit(&st);
                assert(plan.has_rev == ref_dirty_has_rev);
                assert(plan.rev == ref_dirty_rev);
                assert(plan.link_gen == ref_gen);
                assert(st.dirty_bounds.x0 == 0 && st.dirty_bounds.x1 == 0 &&
                       st.dirty_bounds.y0 == 0 && st.dirty_bounds.y1 == 0);
                ref_dirty_nonempty = false;

                if (rng_u32() & 1u) {
                    uint16_t prev_shown = shown_rev;
                    bool want_pub = ref_linked && ref_dirty_has_rev && plan.has_rev &&
                                    (ref_gen == plan.link_gen) && !ref_dirty_nonempty;
                    bool pub = display_state_finish_blit(&st, plan, &shown_rev);
                    assert(pub == want_pub);
                    if (pub) {
                        ref_dirty_has_rev = false;
                        assert(shown_rev == plan.rev);
                        assert(rev_in_list(cur_session_revs, cur_session_rev_count, shown_rev));
                    } else {
                        assert(shown_rev == prev_shown);
                    }
                } else if (inflight_count < sizeof(inflight) / sizeof(inflight[0])) {
                    inflight[inflight_count++] = plan;
                } else {
                    inflight[rng_u32() % inflight_count] = plan;
                }
            } else if (op < 9u && inflight_count > 0) {
                // Finish a previously deferred in-flight blit plan (may pre-date a reconnect!).
                size_t idx = rng_u32() % inflight_count;
                display_blit_plan_t plan = inflight[idx];
                inflight[idx] = inflight[--inflight_count];

                uint16_t prev_shown = shown_rev;
                bool want_pub = ref_linked && ref_dirty_has_rev && plan.has_rev &&
                                (ref_gen == plan.link_gen) && !ref_dirty_nonempty;
                bool pub = display_state_finish_blit(&st, plan, &shown_rev);
                assert(pub == want_pub);
                if (pub) {
                    ref_dirty_has_rev = false;
                    assert(plan.link_gen == st.link_gen);
                    assert(shown_rev == plan.rev);
                    assert(rev_in_list(cur_session_revs, cur_session_rev_count, shown_rev));
                } else {
                    assert(shown_rev == prev_shown);
                }
            } else {
                // Local dirty region (e.g. offline screen / status overlay) without a frame rev.
                uint16_t w = (uint16_t)(1u + (rng_u32() % FRAME_WIDTH));
                uint16_t h = (uint16_t)(1u + (rng_u32() % FRAME_HEIGHT));
                uint16_t x = (uint16_t)(rng_u32() % (FRAME_WIDTH - w + 1u));
                uint16_t y = (uint16_t)(rng_u32() % (FRAME_HEIGHT - h + 1u));
                frame_union(&st.dirty_bounds, (frame_rect_t){ x, y, w, h, 0 });
                ref_dirty_nonempty = true;
            }

            assert(st.link_gen == ref_gen);
            assert(st.linked == ref_linked);
            assert(st.dirty_has_rev == ref_dirty_has_rev);
            assert(st.dirty_rev == ref_dirty_rev);
            assert((st.dirty_bounds.x0 != st.dirty_bounds.x1) == ref_dirty_nonempty);
        }
    }
}

static void pbt_peripherals_logic(void)
{
    // 1) IMU shake cooldown and flip alternation invariants.
    for (int trial = 0; trial < 500; ++trial) {
        peripherals_imu_state_t st = { 0 };
        uint32_t now = (trial % 4 == 0) ? (UINT32_MAX - 500u) : (rng_u32() % 5000u);
        bool had_shake = false;
        uint32_t last_shake = 0;
        bool had_flip = false;
        uint8_t last_flip = 0;

        for (int step = 0; step < 120; ++step) {
            now += 10u + (rng_u32() % 400u);
            float ax = 0.0f, ay = 0.0f, az = 1.0f;
            switch (rng_u32() % 5u) {
            case 0: // rest face-up
                ax = ((int)(rng_u32() % 41u) - 20) * 0.01f;
                ay = ((int)(rng_u32() % 41u) - 20) * 0.01f;
                az = 0.80f + (rng_u32() % 30u) * 0.01f;
                break;
            case 1: // rest face-down
                ax = ((int)(rng_u32() % 41u) - 20) * 0.01f;
                ay = ((int)(rng_u32() % 41u) - 20) * 0.01f;
                az = -0.80f - (rng_u32() % 30u) * 0.01f;
                break;
            case 2: // deadband tilt
                ax = ((int)(rng_u32() % 101u) - 50) * 0.01f;
                ay = ((int)(rng_u32() % 101u) - 50) * 0.01f;
                az = ((int)(rng_u32() % 141u) - 70) * 0.01f;
                break;
            case 3: // vigorous shake
                ax = ((int)(rng_u32() % 1601u) - 800) * 0.01f;
                ay = ((int)(rng_u32() % 1601u) - 800) * 0.01f;
                az = ((int)(rng_u32() % 1601u) - 800) * 0.01f;
                break;
            default: { // extreme finite floats
                float big = (rng_u32() & 1u) ? 1e20f : -1e20f;
                ax = big; ay = big; az = big;
                break;
            }
            }

            lark_input_t ev = { 0 };
            if (peripherals_imu_update(&st, ax, ay, az, now, &ev)) {
                assert(ev.id == 0);
                if (ev.kind == LARK_INPUT_IMU_SHAKE) {
                    assert(ev.value >= 1 && ev.value <= 255);
                    if (had_shake) {
                        assert((uint32_t)(now - last_shake) >= PERIPHERALS_IMU_SHAKE_COOLDOWN_MS);
                    }
                    had_shake = true;
                    last_shake = now;
                } else {
                    assert(ev.kind == LARK_INPUT_IMU_FLIP);
                    assert(ev.value == 0 || ev.value == 1);
                    assert(st.flip_settled && st.face_down == ev.value);
                    if (had_flip) {
                        assert(ev.value != last_flip);
                    }
                    had_flip = true;
                    last_flip = ev.value;
                }
            }
        }
    }

    // 2) Sensor packing range, sentinel, and flag invariants.
    for (int trial = 0; trial < 2000; ++trial) {
        bool has_env = (rng_u32() & 1u) != 0;
        bool muted = (rng_u32() & 1u) != 0;
        bool has_imu = (rng_u32() & 1u) != 0;
        uint16_t mv = (uint16_t)rng_u32();
        float temp_c = ((int32_t)(rng_u32() % 60001u) - 20000) * 0.01f;   // -200 .. +400 C
        float hum_pct = ((int32_t)(rng_u32() % 40001u) - 10000) * 0.01f;  // -100 .. +300 %

        lark_sensors_t s = peripherals_pack_sensors(has_env, temp_c, hum_pct, mv, muted, has_imu);
        assert(s.battery_mv == mv);
        assert(s.reserved == 0);
        assert(((s.flags & LARK_SENSOR_MUTED) != 0) == muted);
        assert(((s.flags & LARK_SENSOR_IMU_VALID) != 0) == has_imu);
        assert(((s.flags & LARK_SENSOR_ENV_VALID) != 0) == has_env);
        if (has_env) {
            assert(s.temp_c_x100 >= -4000 && s.temp_c_x100 <= 12500);
            assert(s.humidity_x100 <= 10000u);
        } else {
            assert(s.temp_c_x100 == LARK_SENSOR_TEMP_ABSENT);
            assert(s.humidity_x100 == LARK_SENSOR_HUMIDITY_ABSENT);
        }
    }

    // 3) LED normalization bounds, RGB preservation, and idempotency.
    for (int trial = 0; trial < 2000; ++trial) {
        lark_led_t in = {
            .mode = (uint8_t)rng_u32(),
            .r = (uint8_t)rng_u32(),
            .g = (uint8_t)rng_u32(),
            .b = (uint8_t)rng_u32(),
            .period_ms = (trial % 4 == 0) ? 0u : (uint16_t)rng_u32(),
        };
        lark_led_t out = { 0 };
        peripherals_led_normalize(&in, &out);
        assert(out.mode <= LARK_LED_PULSE);
        if (in.mode > LARK_LED_PULSE) assert(out.mode == LARK_LED_OFF);
        else assert(out.mode == in.mode);
        assert(out.r == in.r && out.g == in.g && out.b == in.b);
        if (in.period_ms == 0) {
            if (out.mode == LARK_LED_BLINK_SLOW) assert(out.period_ms == 1000u);
            else if (out.mode == LARK_LED_BLINK_FAST) assert(out.period_ms == 500u);
            else if (out.mode == LARK_LED_PULSE) assert(out.period_ms == 1200u);
            else assert(out.period_ms == 0u);
        } else {
            assert(out.period_ms >= 100u && out.period_ms <= 10000u);
        }
        lark_led_t again = { 0 };
        peripherals_led_normalize(&out, &again);
        assert(memcmp(&out, &again, sizeof(out)) == 0);
    }
}

int main(void)
{
    pbt_audio_tts_feed();
    pbt_audio_mix_sample();
    pbt_audio_tts_id_matches();
    pbt_net_logic();
    pbt_frame_fuzz();
    pbt_frame_raw_lz4_roundtrip_and_truncation();
    pbt_frame_union_and_strips();
    pbt_proto_codecs();
    pbt_parse_edge_url();
    pbt_display_and_touch_logic();
    pbt_display_pkt_queue();
    pbt_display_state_reconnect_race();
    pbt_telemetry_logic();
    pbt_debug_parse_and_wake_gate();
    pbt_peripherals_logic();
    puts("PASS firmware PBT (audio/id, net/rec_tx_ring, frame raw/lz4/strips, proto v2, url, display/queue/rev/touch, telemetry, debug/wake, peripherals)");
    return 0;
}
