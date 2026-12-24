#include "frame.h"

#include <limits.h>

#include "lark_fw_blood.h"

#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
#endif

enum { FRAME_SCRATCH_CAP = FRAME_PIXELS * 2 };

void frame_union(frame_bounds_t *dirty, frame_rect_t r)
{
    if (!dirty) return;
    int32_t b[4] = { dirty->x0, dirty->y0, dirty->x1, dirty->y1 };
    lark_fw_frame_union(b, 4, r.x, r.y, r.w, r.h);
    dirty->x0 = b[0];
    dirty->y0 = b[1];
    dirty->x1 = b[2];
    dirty->y1 = b[3];
}

bool frame_copy_strip(uint16_t *dst, const uint16_t *fb, frame_bounds_t area, int y, int rows)
{
    if (!dst || !fb || rows <= 0 || area.x0 < 0 || area.x0 >= area.x1 || area.x1 > FRAME_WIDTH ||
        area.y0 < 0 || y < area.y0 || y >= area.y1 || rows > area.y1 - y || area.y1 > FRAME_HEIGHT) {
        return false;
    }
    size_t width = (size_t)(area.x1 - area.x0);
    return lark_fw_frame_copy_strip(dst, (size_t)rows * width, fb, FRAME_PIXELS,
                                    area.x0, area.y0, area.x1, area.y1, y, rows);
}

static uint8_t *frame_scratch(size_t needed)
{
    if (needed > FRAME_SCRATCH_CAP) return NULL;
#ifdef ESP_PLATFORM
    static uint8_t *scratch;
    if (!scratch) {
        scratch = heap_caps_aligned_alloc(16, FRAME_SCRATCH_CAP, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!scratch) {
            scratch = heap_caps_aligned_alloc(16, FRAME_SCRATCH_CAP, MALLOC_CAP_8BIT);
        }
    }
    return scratch;
#else
    static _Alignas(16) uint8_t scratch[FRAME_SCRATCH_CAP];
    return scratch;
#endif
}

bool frame_lz4_decompress(const uint8_t *src, size_t src_len, uint8_t *dst, size_t expected)
{
    if (!src || !dst || src_len > (size_t)INT_MAX || expected > (size_t)INT_MAX) return false;
    return lark_fw_lz4_decompress(src, src_len, dst, expected, (uint64_t)expected);
}

bool frame_decode(const uint8_t *data, size_t len, frame_decoded_t *out)
{
    if (!data || !out || len < FRAME_HEADER_SIZE) return false;
    uint16_t hdr[6] = { 0 };
    if (!lark_fw_display_validate_frame_hdr(data, len, (uint64_t)len, hdr, 6)) return false;
    frame_rect_t r = { .x = hdr[0], .y = hdr[1], .w = hdr[2], .h = hdr[3], .rev_lo = hdr[4] };
    const uint8_t *payload = data + FRAME_HEADER_SIZE;
    len -= FRAME_HEADER_SIZE;
    size_t expected = (size_t)r.w * r.h * 2;
    const uint8_t *decoded = NULL;
    if (data[10] == LARK_CODEC_RAW) {
        if (len != expected) return false;
        decoded = payload;
    } else if (data[10] == LARK_CODEC_LZ4) {
        uint8_t *dst = frame_scratch(expected);
        if (!dst || !frame_lz4_decompress(payload, len, dst, expected)) return false;
        decoded = dst;
    } else {
        return false;
    }
    out->rect = r;
    out->pixels = decoded;
    return true;
}

void frame_commit(uint16_t *fb, const frame_decoded_t *decoded)
{
    if (!fb || !decoded || !decoded->pixels) return;
    frame_rect_t r = decoded->rect;
    (void)lark_fw_frame_commit(fb, FRAME_PIXELS, decoded->pixels, (size_t)r.w * (size_t)r.h * 2u,
                               r.x, r.y, r.w, r.h);
}
