// Pure host-testable 60 FPS local ticker strip and audio-synced VU sparkline logic.
#pragma once

#include "frame.h"
#include "proto.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#ifdef LARK_BLOOD_FW
#include "lark_fw_blood.h"
#endif

enum {
    ANIM_VU_BARS = 12,
    ANIM_VU_GAP_PX = 3,
    ANIM_TICKER_MAX_STRIP_W = 4096,
    ANIM_TICKER_MAX_H = 36,
    ANIM_TICKER_MAX_PIXELS = 131072,
    ANIM_FRAME_INTERVAL_MS = 16,
};

static inline uint16_t anim_rgb565_to_fb(uint16_t rgb565)
{
    const uint8_t bytes[2] = { (uint8_t)(rgb565 >> 8), (uint8_t)(rgb565 & 0xff) };
    uint16_t px;
    memcpy(&px, bytes, sizeof(px));
    return px;
}

static inline uint32_t anim_isqrt32(uint32_t x)
{
    uint32_t res = 0;
    uint32_t bit = 1u << 30;
    while (bit > x) bit >>= 2;
    while (bit != 0) {
        if (x >= res + bit) {
            x -= res + bit;
            res = (res >> 1) + bit;
        } else {
            res >>= 1;
        }
        bit >>= 2;
    }
    return res;
}

static inline bool anim_ticker_cfg_valid(const lark_ticker_t *cfg)
{
    if (!cfg) return false;
#ifdef LARK_BLOOD_FW
    return lark_fw_anim_ticker_cfg_valid(cfg->x, cfg->y, cfg->view_w, cfg->h, cfg->strip_w, cfg->codec);
#else
    if (!cfg->view_w || !cfg->h || !cfg->strip_w) return false;
    if ((uint32_t)cfg->x + cfg->view_w > FRAME_WIDTH || (uint32_t)cfg->y + cfg->h > FRAME_HEIGHT) return false;
    if (cfg->strip_w > ANIM_TICKER_MAX_STRIP_W || cfg->h > ANIM_TICKER_MAX_H) return false;
    if ((uint32_t)cfg->strip_w * (uint32_t)cfg->h > ANIM_TICKER_MAX_PIXELS) return false;
    return cfg->codec == LARK_CODEC_RAW || cfg->codec == LARK_CODEC_LZ4;
#endif
}

static inline bool anim_vu_cfg_valid(const lark_vu_t *cfg)
{
    if (!cfg) return false;
#ifdef LARK_BLOOD_FW
    return lark_fw_anim_vu_cfg_valid(cfg->mode, cfg->x, cfg->y, cfg->w, cfg->h);
#else
    if (cfg->mode > LARK_VU_SPEAKER) return false;
    if (cfg->mode == LARK_VU_OFF) return true;
    if (cfg->w < ANIM_VU_BARS * 2 + (ANIM_VU_BARS - 1) * ANIM_VU_GAP_PX || cfg->h < 4) return false;
    return (uint32_t)cfg->x + cfg->w <= FRAME_WIDTH && (uint32_t)cfg->y + cfg->h <= FRAME_HEIGHT;
#endif
}

static inline uint16_t anim_ticker_scroll_px(uint64_t elapsed_ms, const lark_ticker_t *cfg)
{
    if (!cfg) return 0;
#ifdef LARK_BLOOD_FW
    return lark_fw_anim_ticker_scroll_px(elapsed_ms, cfg->strip_w, cfg->view_w, cfg->speed_px_s, cfg->hold_ms, cfg->gap_px);
#else
    if (cfg->strip_w <= cfg->view_w || cfg->speed_px_s == 0) return 0;
    if (elapsed_ms <= cfg->hold_ms) return 0;
    uint32_t period = (uint32_t)cfg->strip_w + (uint32_t)cfg->gap_px;
    if (period == 0) return 0;
    uint64_t dist = ((elapsed_ms - cfg->hold_ms) * (uint64_t)cfg->speed_px_s) / 1000ULL;
    return (uint16_t)(dist % period);
#endif
}

static inline void anim_fill_px(uint16_t *dst, size_t count, uint16_t px)
{
    for (size_t i = 0; i < count; ++i) dst[i] = px;
}

static inline bool anim_ticker_render(uint16_t *fb, const lark_ticker_t *cfg,
                                      const uint16_t *strip_px, uint16_t scroll_px)
{
    if (!fb || !strip_px || !anim_ticker_cfg_valid(cfg)) return false;
#ifdef LARK_BLOOD_FW
    return lark_fw_anim_ticker_render(
        fb, (size_t)FRAME_WIDTH * FRAME_HEIGHT,
        strip_px, (size_t)cfg->strip_w * (size_t)cfg->h,
        cfg->x, cfg->y, cfg->view_w, cfg->h, cfg->strip_w, cfg->gap_px, cfg->bg_rgb565, scroll_px);
#else
    uint16_t bg_px = anim_rgb565_to_fb(cfg->bg_rgb565);
    uint16_t vw = cfg->view_w;
    uint16_t sw = cfg->strip_w;

    if (sw <= vw) {
        size_t pad_l = (size_t)(vw - sw) / 2;
        size_t pad_r = (size_t)vw - pad_l - sw;
        for (size_t row = 0; row < cfg->h; ++row) {
            uint16_t *dst = fb + ((size_t)cfg->y + row) * FRAME_WIDTH + cfg->x;
            const uint16_t *src = strip_px + row * sw;
            if (pad_l) anim_fill_px(dst, pad_l, bg_px);
            memcpy(dst + pad_l, src, (size_t)sw * sizeof(uint16_t));
            if (pad_r) anim_fill_px(dst + pad_l + sw, pad_r, bg_px);
        }
        return true;
    }

    uint32_t period = (uint32_t)sw + (uint32_t)cfg->gap_px;
    uint32_t pos = period ? ((uint32_t)scroll_px % period) : 0;
    for (size_t row = 0; row < cfg->h; ++row) {
        uint16_t *dst = fb + ((size_t)cfg->y + row) * FRAME_WIDTH + cfg->x;
        const uint16_t *src = strip_px + row * sw;
        size_t drawn = 0;
        uint32_t cur = pos;
        while (drawn < vw) {
            size_t rem = (size_t)vw - drawn;
            if (cur < sw) {
                size_t avail = (size_t)sw - cur;
                size_t n = rem < avail ? rem : avail;
                memcpy(dst + drawn, src + cur, n * sizeof(uint16_t));
                drawn += n;
                cur += (uint32_t)n;
            } else {
                size_t avail = (size_t)(period - cur);
                size_t n = rem < avail ? rem : avail;
                anim_fill_px(dst + drawn, n, bg_px);
                drawn += n;
                cur += (uint32_t)n;
            }
            if (cur >= period) cur -= period;
        }
    }
    return true;
#endif
}

// Perceptual 12-bar sparkline level estimator from mono s16le PCM frames (zero heap, zero float).
static inline void anim_vu_update_from_pcm(const int16_t *pcm, size_t samples, uint8_t smoothed[ANIM_VU_BARS])
{
    if (!smoothed) return;
#ifdef LARK_BLOOD_FW
    lark_fw_anim_vu_update(pcm, pcm ? samples : 0, smoothed, ANIM_VU_BARS);
#else
    static const uint8_t curve[ANIM_VU_BARS] = { 66, 76, 84, 92, 97, 100, 100, 97, 92, 84, 76, 66 };
    if (!pcm || samples == 0) {
        for (size_t i = 0; i < ANIM_VU_BARS; ++i) {
            smoothed[i] = smoothed[i] > 8 ? (uint8_t)(smoothed[i] - 8) : 0;
        }
        return;
    }
    uint64_t total_abs = 0;
    for (size_t i = 0; i < samples; ++i) {
        int32_t s = pcm[i];
        total_abs += (uint32_t)(s < 0 ? -s : s);
    }
    uint32_t global_avg = (uint32_t)(total_abs / samples);
    for (size_t b = 0; b < ANIM_VU_BARS; ++b) {
        size_t s0 = (b * samples) / ANIM_VU_BARS;
        size_t s1 = ((b + 1) * samples) / ANIM_VU_BARS;
        if (s1 <= s0) s1 = s0 + 1 <= samples ? s0 + 1 : samples;
        uint64_t sub_abs = 0;
        for (size_t i = s0; i < s1; ++i) {
            int32_t s = pcm[i];
            sub_abs += (uint32_t)(s < 0 ? -s : s);
        }
        uint32_t sub_avg = (uint32_t)(sub_abs / (s1 - s0));
        // Blend local sub-window energy with global chunk energy for lively organic bars.
        uint32_t blend = (sub_avg * 3u + global_avg * 2u) / 5u;
        // Perceptual sqrt curve mapped to 0..100 (noise floor ~120 -> 0, loud speech ~7500 -> 100).
        uint32_t norm = blend > 120u ? (blend - 120u) : 0u;
        uint32_t target = (anim_isqrt32(norm * 16u) * curve[b]) / 345u;
        if (target > 100u) target = 100u;
        uint8_t prev = smoothed[b];
        if (target >= prev) {
            smoothed[b] = (uint8_t)((prev + target * 2u + 1u) / 3u);
        } else {
            smoothed[b] = (uint8_t)((prev * 2u + target) / 3u);
        }
    }
#endif
}

static inline bool anim_vu_render(uint16_t *fb, const lark_vu_t *cfg, const uint8_t bars[ANIM_VU_BARS])
{
    if (!fb || !bars || !anim_vu_cfg_valid(cfg) || cfg->mode == LARK_VU_OFF) return false;
#ifdef LARK_BLOOD_FW
    return lark_fw_anim_vu_render(
        fb, (size_t)FRAME_WIDTH * FRAME_HEIGHT,
        bars, ANIM_VU_BARS,
        cfg->x, cfg->y, cfg->w, cfg->h, cfg->mode,
        cfg->bg_rgb565, cfg->dim_rgb565, cfg->active_rgb565, cfg->peak_rgb565);
#else
    uint16_t bg_px = anim_rgb565_to_fb(cfg->bg_rgb565);
    uint16_t dim_px = anim_rgb565_to_fb(cfg->dim_rgb565);
    uint16_t act_px = anim_rgb565_to_fb(cfg->active_rgb565);
    uint16_t peak_px = anim_rgb565_to_fb(cfg->peak_rgb565);

    for (size_t row = 0; row < cfg->h; ++row) {
        anim_fill_px(fb + ((size_t)cfg->y + row) * FRAME_WIDTH + cfg->x, cfg->w, bg_px);
    }

    uint32_t total_gap = (ANIM_VU_BARS - 1) * ANIM_VU_GAP_PX;
    uint32_t avail = (uint32_t)cfg->w - total_gap;
    uint32_t min_bar = cfg->h >= 18 ? 3u : 2u;
    uint32_t span = cfg->h > min_bar ? (uint32_t)cfg->h - min_bar : 0u;

    for (uint32_t i = 0; i < ANIM_VU_BARS; ++i) {
        uint8_t lvl = bars[i] > 100 ? 100 : bars[i];
        uint32_t x0 = cfg->x + (i * avail) / ANIM_VU_BARS + i * ANIM_VU_GAP_PX;
        uint32_t x1 = cfg->x + ((i + 1) * avail) / ANIM_VU_BARS + i * ANIM_VU_GAP_PX;
        if (x1 <= x0) x1 = x0 + 1;
        uint32_t bh = min_bar + ((uint32_t)lvl * span + 50u) / 100u;
        if (bh > cfg->h) bh = cfg->h;
        uint32_t y0 = (uint32_t)cfg->y + (uint32_t)cfg->h - bh;
        uint16_t px = lvl >= 86 ? peak_px : (lvl >= 10 ? act_px : dim_px);
        for (uint32_t y = y0; y < (uint32_t)cfg->y + cfg->h; ++y) {
            anim_fill_px(fb + (size_t)y * FRAME_WIDTH + x0, (size_t)(x1 - x0), px);
        }
    }
    return true;
#endif
}

static inline bool anim_bounds_intersect(frame_bounds_t a, frame_rect_t b)
{
#ifdef LARK_BLOOD_FW
    return lark_fw_anim_bounds_intersect(a.x0, a.y0, a.x1, a.y1, b.x, b.y, b.w, b.h);
#else
    if (a.x0 >= a.x1 || a.y0 >= a.y1 || !b.w || !b.h) return false;
    return a.x0 < (int)(b.x + b.w) && a.x1 > (int)b.x &&
           a.y0 < (int)(b.y + b.h) && a.y1 > (int)b.y;
#endif
}
