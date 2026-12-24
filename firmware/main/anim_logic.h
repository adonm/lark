// Pure host-testable 60 FPS local ticker strip and audio-synced VU sparkline bindings (Blood-backed).
#pragma once

#include "frame.h"
#include "lark_fw_blood.h"
#include "proto.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum {
    ANIM_VU_BARS = 12,
    ANIM_VU_GAP_PX = 3,
    ANIM_TICKER_MAX_STRIP_W = 4096,
    ANIM_TICKER_MAX_H = 36,
    ANIM_TICKER_MAX_PIXELS = 131072,
    ANIM_FRAME_INTERVAL_MS = 16,
};

static inline bool anim_ticker_cfg_valid(const lark_ticker_t *cfg)
{
    if (!cfg) return false;
    return lark_fw_anim_ticker_cfg_valid(cfg->x, cfg->y, cfg->view_w, cfg->h, cfg->strip_w, cfg->codec);
}

static inline bool anim_vu_cfg_valid(const lark_vu_t *cfg)
{
    if (!cfg) return false;
    return lark_fw_anim_vu_cfg_valid(cfg->mode, cfg->x, cfg->y, cfg->w, cfg->h);
}

static inline uint16_t anim_ticker_scroll_px(uint64_t elapsed_ms, const lark_ticker_t *cfg)
{
    if (!cfg) return 0;
    return lark_fw_anim_ticker_scroll_px(elapsed_ms, cfg->strip_w, cfg->view_w, cfg->speed_px_s, cfg->hold_ms, cfg->gap_px);
}

static inline bool anim_ticker_render(uint16_t *fb, const lark_ticker_t *cfg,
                                      const uint16_t *strip_px, uint16_t scroll_px)
{
    if (!fb || !strip_px || !anim_ticker_cfg_valid(cfg)) return false;
    return lark_fw_anim_ticker_render(
        fb, (size_t)FRAME_WIDTH * FRAME_HEIGHT,
        strip_px, (size_t)cfg->strip_w * (size_t)cfg->h,
        cfg->x, cfg->y, cfg->view_w, cfg->h, cfg->strip_w, cfg->gap_px, cfg->bg_rgb565, scroll_px);
}

static inline void anim_vu_update_from_pcm(const int16_t *pcm, size_t samples, uint8_t smoothed[ANIM_VU_BARS])
{
    if (!smoothed) return;
    lark_fw_anim_vu_update(pcm, pcm ? samples : 0, smoothed, ANIM_VU_BARS);
}

static inline bool anim_vu_render(uint16_t *fb, const lark_vu_t *cfg, const uint8_t bars[ANIM_VU_BARS])
{
    if (!fb || !bars || !anim_vu_cfg_valid(cfg) || cfg->mode == LARK_VU_OFF) return false;
    return lark_fw_anim_vu_render(
        fb, (size_t)FRAME_WIDTH * FRAME_HEIGHT,
        bars, ANIM_VU_BARS,
        cfg->x, cfg->y, cfg->w, cfg->h, cfg->mode,
        cfg->bg_rgb565, cfg->dim_rgb565, cfg->active_rgb565, cfg->peak_rgb565);
}

static inline bool anim_bounds_intersect(frame_bounds_t a, frame_rect_t b)
{
    return lark_fw_anim_bounds_intersect(a.x0, a.y0, a.x1, a.y1, b.x, b.y, b.w, b.h);
}
