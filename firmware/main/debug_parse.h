#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "lark_fw_blood.h"

static inline bool debug_parse_tap(const char *s, uint16_t width, uint16_t height, uint16_t *out_x, uint16_t *out_y)
{
    if (!s || !out_x || !out_y) return false;
    uint16_t xy[2] = { 0, 0 };
    if (!lark_fw_debug_parse_tap((const uint8_t *)s, strlen(s), width, height, xy, 2)) return false;
    *out_x = xy[0];
    *out_y = xy[1];
    return true;
}

static inline bool debug_parse_level(const char *s, int *out)
{
    if (!s || !out) return false;
    int32_t lvl = 0;
    if (!lark_fw_debug_parse_level((const uint8_t *)s, strlen(s), &lvl, 1)) return false;
    *out = (int)lvl;
    return true;
}

static inline bool debug_mic_len_valid(size_t len, size_t max_bytes)
{
    return lark_fw_debug_mic_len_valid((uint64_t)len, (uint64_t)max_bytes);
}

typedef struct {
    size_t len, pos;
    uint32_t gen;
} debug_mic_state_t;

static inline uint32_t debug_mic_invalidate(debug_mic_state_t *s)
{
    if (!s) return 0;
    uint64_t st[3] = { (uint64_t)s->len, (uint64_t)s->pos, (uint64_t)s->gen };
    uint32_t g = lark_fw_debug_mic_invalidate(st, 3);
    s->len = (size_t)st[0];
    s->pos = (size_t)st[1];
    s->gen = (uint32_t)st[2];
    return g;
}

static inline bool debug_mic_load_ok(debug_mic_state_t *s, uint32_t gen, size_t offset, size_t len,
                                     size_t total, size_t max_bytes, bool commit)
{
    if (!s) return false;
    uint64_t st[3] = { (uint64_t)s->len, (uint64_t)s->pos, (uint64_t)s->gen };
    bool ok = lark_fw_debug_mic_load_ok(st, 3, gen, (uint64_t)offset, (uint64_t)len,
                                        (uint64_t)total, (uint64_t)max_bytes, commit);
    s->len = (size_t)st[0];
    s->pos = (size_t)st[1];
    s->gen = (uint32_t)st[2];
    return ok;
}

static inline void debug_mic_abort(debug_mic_state_t *s, uint32_t gen)
{
    if (!s) return;
    uint64_t st[3] = { (uint64_t)s->len, (uint64_t)s->pos, (uint64_t)s->gen };
    lark_fw_debug_mic_abort(st, 3, gen);
    s->len = (size_t)st[0];
    s->pos = (size_t)st[1];
    s->gen = (uint32_t)st[2];
}
