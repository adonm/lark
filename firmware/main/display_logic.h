#pragma once

#include "frame.h"

#include <stdbool.h>

// Strip planning, packet queue, dirty-rev tracking, and sleep policy for the LCD blitter.
enum {
    DISPLAY_STRIP_ROWS = 24,
    DISPLAY_IDLE_DIM_MS = 120000,
    DISPLAY_LEVEL_DIM = 12,
    DISPLAY_LEVEL_BRIGHT = 85,
    DISPLAY_PKT_QUEUE_CAP = 4,
};

// Bounded 4-slot FIFO queue of frame packets. A full-screen frame supersedes
// all queued older packets; partial dirty rects drop on overflow without
// disturbing already queued deltas.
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

// Tracks the dirty LCD bounds and the revision of frames committed during the
// active link session so offline blits and reconnects never publish a stale rev.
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
    ++st->link_gen;
    st->linked = connected;
    st->dirty_has_rev = false;
    st->dirty_rev = 0;
    if (!connected) {
        st->dirty_bounds = (frame_bounds_t){ 0, 0, FRAME_WIDTH, FRAME_HEIGHT };
    }
}

static inline bool display_state_note_frame(display_state_t *st, uint32_t pkt_gen, uint16_t rev_lo)
{
    if (!st || !st->linked || pkt_gen != st->link_gen) return false;
    st->dirty_rev = rev_lo;
    st->dirty_has_rev = true;
    return true;
}

static inline display_blit_plan_t display_state_take_blit(display_state_t *st)
{
    if (!st) return (display_blit_plan_t){ 0 };
    display_blit_plan_t plan = {
        .area = st->dirty_bounds,
        .rev = st->dirty_rev,
        .has_rev = st->dirty_has_rev,
        .link_gen = st->link_gen,
    };
    st->dirty_bounds = (frame_bounds_t){ 0 };
    return plan;
}

static inline bool display_state_finish_blit(display_state_t *st, display_blit_plan_t plan,
                                             uint16_t *out_shown_rev)
{
    if (!st || !st->linked || !st->dirty_has_rev || !plan.has_rev ||
        st->link_gen != plan.link_gen || st->dirty_bounds.x0 != st->dirty_bounds.x1) {
        return false;
    }
    st->dirty_has_rev = false;
    if (out_shown_rev) *out_shown_rev = plan.rev;
    return true;
}

// Rows for the strip starting at y, clamped to the half-open dirty y range.
static inline int display_strip_rows(frame_bounds_t area, int y, int strip_rows)
{
    if (strip_rows <= 0 || y < area.y0 || y >= area.y1) return 0;
    int left = area.y1 - y;
    return left < strip_rows ? left : strip_rows;
}

// Both edge sleep (level 0) and local idle dim (<= DISPLAY_LEVEL_DIM) count as
// sleeping so panel power, Wi-Fi modem sleep, and telemetry stay aligned.
static inline bool display_level_is_sleeping(int level)
{
    return level <= DISPLAY_LEVEL_DIM;
}

// Battery-powered boards sleep after idle_ms of inactivity even while linked
// (when not recording or speaking); wall-powered boards only fall back to local
// dimming while offline.
static inline bool display_idle_dimmed(bool has_battery, bool linked, bool busy,
                                       uint32_t now_ms, uint32_t last_activity_ms, uint32_t idle_ms)
{
    if (busy || (!has_battery && linked)) return false;
    return (uint32_t)(now_ms - last_activity_ms) >= idle_ms;
}
