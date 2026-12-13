#pragma once

#include "frame.h"

#include <stdbool.h>

// Strip planning and sleep policy for the LCD blitter.
enum {
    DISPLAY_STRIP_ROWS = 24,
    DISPLAY_IDLE_DIM_MS = 120000,
    DISPLAY_LEVEL_DIM = 12,
    DISPLAY_LEVEL_BRIGHT = 85,
};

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
