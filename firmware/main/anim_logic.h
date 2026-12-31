#pragma once

#include "frame.h"
#include "lark_fw_blood.h"
#include "proto.h"

#include <stdbool.h>
#include <stdint.h>

enum { ANIM_VU_BARS = 12 };

static inline bool anim_ticker_cfg_valid(const lark_ticker_t *c)
{
    return c && lark_fw_anim_ticker_cfg_valid(c->x, c->y, c->view_w, c->h, c->strip_w, c->codec);
}

static inline bool anim_vu_cfg_valid(const lark_vu_t *c)
{
    return c && lark_fw_anim_vu_cfg_valid(c->mode, c->x, c->y, c->w, c->h);
}

static inline bool anim_bounds_intersect(frame_bounds_t a, frame_rect_t b)
{
    return lark_fw_anim_bounds_intersect(a.x0, a.y0, a.x1, a.y1, b.x, b.y, b.w, b.h);
}
