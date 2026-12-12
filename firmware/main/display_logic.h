#pragma once

#include "frame.h"

#include <stdbool.h>

// Strip planning and sleep policy for the LCD blitter. STRIP_ROWS rows are
// copied into a DMA buffer and sent, so the last strip of a dirty area may be
// shorter.
enum {
    DISPLAY_STRIP_ROWS = 24,
    DISPLAY_IDLE_DIM_MS = 120000,
    DISPLAY_LEVEL_DIM = 12,
    DISPLAY_LEVEL_BRIGHT = 85,
};

// Rows for the strip starting at y, clamped to the half-open dirty y range.
int display_strip_rows(frame_bounds_t area, int y, int strip_rows);

// Iterates the strips of a dirty area. Returns false when y reaches area.y1.
bool display_strip_next(frame_bounds_t area, int *y, int *rows, int strip_rows);

// Both edge sleep (level 0) and local idle dim (<= DISPLAY_LEVEL_DIM) count as
// sleeping so panel power, Wi-Fi modem sleep, and telemetry stay aligned.
bool display_level_is_sleeping(int level);

// Battery-powered boards sleep after idle_ms of inactivity even while linked
// (when not recording or speaking); wall-powered boards only fall back to local
// dimming while offline.
bool display_idle_dimmed(bool has_battery, bool linked, bool busy,
                         uint32_t now_ms, uint32_t last_activity_ms, uint32_t idle_ms);
