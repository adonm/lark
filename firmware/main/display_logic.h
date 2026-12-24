#pragma once

#include "frame.h"
#include "lark_fw_blood.h"

#include <stdbool.h>

enum {
    DISPLAY_STRIP_ROWS = 24,
    DISPLAY_IDLE_DIM_MS = 120000,
    DISPLAY_LEVEL_DIM = 12,
    DISPLAY_LEVEL_BRIGHT = 85,
    DISPLAY_PKT_QUEUE_CAP = 4,
};

typedef struct {
    void *slots[DISPLAY_PKT_QUEUE_CAP];
    size_t head;
    size_t count;
} display_pkt_queue_t;

typedef void (*display_pkt_free_fn)(void *pkt);

static inline void display_pkt_queue_clear(display_pkt_queue_t *q, display_pkt_free_fn free_fn)
{
    if (!q) return;
    while (q->count > 0) {
        void *pkt = q->slots[q->head];
        q->slots[q->head] = NULL;
        q->head = (q->head + 1) % DISPLAY_PKT_QUEUE_CAP;
        --q->count;
        if (free_fn && pkt) free_fn(pkt);
    }
    q->head = 0;
}

static inline bool display_pkt_queue_push(display_pkt_queue_t *q, void *pkt, bool full_screen,
                                          display_pkt_free_fn free_fn)
{
    if (!q || !pkt) return false;
    if (full_screen) {
        display_pkt_queue_clear(q, free_fn);
        q->slots[0] = pkt;
        q->head = 0;
        q->count = 1;
        return true;
    }
    if (q->count >= DISPLAY_PKT_QUEUE_CAP) {
        if (free_fn) free_fn(pkt);
        return false;
    }
    q->slots[(q->head + q->count) % DISPLAY_PKT_QUEUE_CAP] = pkt;
    ++q->count;
    return true;
}

static inline void *display_pkt_queue_pop(display_pkt_queue_t *q)
{
    if (!q || q->count == 0) return NULL;
    void *pkt = q->slots[q->head];
    q->slots[q->head] = NULL;
    q->head = (q->head + 1) % DISPLAY_PKT_QUEUE_CAP;
    --q->count;
    return pkt;
}

typedef struct {
    frame_bounds_t dirty_bounds;
    uint16_t dirty_rev;
    bool dirty_has_rev;
    uint32_t link_gen;
    bool linked;
} display_state_t;

typedef struct {
    frame_bounds_t area;
    uint16_t rev;
    bool has_rev;
    uint32_t link_gen;
} display_blit_plan_t;

static inline void display_state_set_link(display_state_t *st, bool connected)
{
    if (!st) return;
    int32_t s[8] = {
        st->dirty_bounds.x0, st->dirty_bounds.y0, st->dirty_bounds.x1, st->dirty_bounds.y1,
        (int32_t)st->dirty_rev, st->dirty_has_rev ? 1 : 0, (int32_t)st->link_gen, st->linked ? 1 : 0,
    };
    lark_fw_display_state_set_link(s, 8, connected);
    st->dirty_bounds = (frame_bounds_t){ s[0], s[1], s[2], s[3] };
    st->dirty_rev = (uint16_t)s[4];
    st->dirty_has_rev = s[5] != 0;
    st->link_gen = (uint32_t)s[6];
    st->linked = s[7] != 0;
}

static inline bool display_state_note_frame(display_state_t *st, uint32_t pkt_gen, uint16_t rev_lo)
{
    if (!st) return false;
    int32_t s[8] = {
        st->dirty_bounds.x0, st->dirty_bounds.y0, st->dirty_bounds.x1, st->dirty_bounds.y1,
        (int32_t)st->dirty_rev, st->dirty_has_rev ? 1 : 0, (int32_t)st->link_gen, st->linked ? 1 : 0,
    };
    bool ok = lark_fw_display_state_note_frame(s, 8, pkt_gen, rev_lo);
    st->dirty_rev = (uint16_t)s[4];
    st->dirty_has_rev = s[5] != 0;
    return ok;
}

static inline display_blit_plan_t display_state_take_blit(display_state_t *st)
{
    if (!st) return (display_blit_plan_t){ 0 };
    int32_t s[8] = {
        st->dirty_bounds.x0, st->dirty_bounds.y0, st->dirty_bounds.x1, st->dirty_bounds.y1,
        (int32_t)st->dirty_rev, st->dirty_has_rev ? 1 : 0, (int32_t)st->link_gen, st->linked ? 1 : 0,
    };
    int32_t p[7] = { 0 };
    lark_fw_display_state_take_blit(s, 8, p, 7);
    st->dirty_bounds = (frame_bounds_t){ s[0], s[1], s[2], s[3] };
    return (display_blit_plan_t){
        .area = { p[0], p[1], p[2], p[3] },
        .rev = (uint16_t)p[4],
        .has_rev = p[5] != 0,
        .link_gen = (uint32_t)p[6],
    };
}

static inline bool display_state_finish_blit(display_state_t *st, display_blit_plan_t plan,
                                             uint16_t *out_shown_rev)
{
    if (!st) return false;
    int32_t s[8] = {
        st->dirty_bounds.x0, st->dirty_bounds.y0, st->dirty_bounds.x1, st->dirty_bounds.y1,
        (int32_t)st->dirty_rev, st->dirty_has_rev ? 1 : 0, (int32_t)st->link_gen, st->linked ? 1 : 0,
    };
    int32_t p[7] = {
        plan.area.x0, plan.area.y0, plan.area.x1, plan.area.y1,
        (int32_t)plan.rev, plan.has_rev ? 1 : 0, (int32_t)plan.link_gen,
    };
    uint16_t rev = 0;
    bool ok = lark_fw_display_state_finish_blit(s, 8, p, 7, &rev, 1);
    st->dirty_has_rev = s[5] != 0;
    if (ok && out_shown_rev) *out_shown_rev = rev;
    return ok;
}

static inline int display_strip_rows(frame_bounds_t area, int y, int strip_rows)
{
    return (int)lark_fw_display_strip_rows(area.y0, area.y1, y, strip_rows);
}

static inline bool display_level_is_sleeping(int level)
{
    return lark_fw_display_level_is_sleeping(level);
}

static inline bool display_idle_dimmed(bool has_battery, bool linked, bool busy,
                                       uint32_t now_ms, uint32_t last_activity_ms, uint32_t idle_ms)
{
    return lark_fw_display_idle_dimmed(has_battery, linked, busy, now_ms, last_activity_ms, idle_ms);
}
