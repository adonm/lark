#pragma once

#include "board.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { FRAME_PIXELS = FRAME_WIDTH * FRAME_HEIGHT };

typedef struct {
    uint16_t x, y, w, h, rev_lo;
} frame_rect_t;

typedef struct {
    int x0, y0, x1, y1; // Half-open LCD bounds. Zero initialized means empty.
} frame_bounds_t;

void frame_union(frame_bounds_t *dirty, frame_rect_t rect);

// Packs rows [y, y+rows) of the dirty area into a strip for SPI DMA.
bool frame_copy_strip(uint16_t *dst, const uint16_t *fb, frame_bounds_t area, int y, int rows);
