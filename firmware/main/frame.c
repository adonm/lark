#include "frame.h"

#include <limits.h>
#include <string.h>

#ifdef LARK_BLOOD_FW
#include "lark_fw_blood.h"
#endif

#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
#ifndef LARK_BLOOD_FW
#include "lz4.h"
#endif
#endif

enum { FRAME_SCRATCH_CAP = FRAME_PIXELS * 2 };

void frame_union(frame_bounds_t *dirty, frame_rect_t r)
{
    if (!dirty) return;
#ifdef LARK_BLOOD_FW
    int32_t b[4] = { dirty->x0, dirty->y0, dirty->x1, dirty->y1 };
    lark_fw_frame_union(b, 4, r.x, r.y, r.w, r.h);
    dirty->x0 = b[0];
    dirty->y0 = b[1];
    dirty->x1 = b[2];
    dirty->y1 = b[3];
    return;
#else
    if (!r.w || !r.h || r.x + r.w > FRAME_WIDTH || r.y + r.h > FRAME_HEIGHT) return;
    // Neither panel requires even coordinates, but an even RGB565 width keeps
    // all SPI DMA strips word-sized, including the final single-row strip.
    _Static_assert(FRAME_WIDTH % 2 == 0, "LCD width must fit aligned RGB565 strips");
    int x0 = r.x & ~1, x1 = (r.x + r.w + 1) & ~1;
    int y0 = r.y, y1 = r.y + r.h;
    bool empty = dirty->x0 == dirty->x1;
    if (empty || x0 < dirty->x0) dirty->x0 = x0;
    if (empty || y0 < dirty->y0) dirty->y0 = y0;
    if (empty || x1 > dirty->x1) dirty->x1 = x1;
    if (empty || y1 > dirty->y1) dirty->y1 = y1;
#endif
}

bool frame_copy_strip(uint16_t *dst, const uint16_t *fb, frame_bounds_t area, int y, int rows)
{
    if (!dst || !fb || rows <= 0 || area.x0 < 0 || area.x0 >= area.x1 || area.x1 > FRAME_WIDTH ||
        area.y0 < 0 || y < area.y0 || y >= area.y1 || rows > area.y1 - y || area.y1 > FRAME_HEIGHT) {
        return false;
    }
    size_t width = (size_t)(area.x1 - area.x0);
#ifdef LARK_BLOOD_FW
    return lark_fw_frame_copy_strip(dst, (size_t)rows * width, fb, FRAME_PIXELS,
                                    area.x0, area.y0, area.x1, area.y1, y, rows);
#else
    if (area.x0 == 0 && area.x1 == FRAME_WIDTH) {
        memcpy(dst, fb + (size_t)y * FRAME_WIDTH, (size_t)rows * FRAME_WIDTH * sizeof(*dst));
        return true;
    }
    for (int row = 0; row < rows; ++row) {
        memcpy(dst + (size_t)row * width, fb + ((size_t)y + row) * FRAME_WIDTH + area.x0, width * sizeof(*dst));
    }
    return true;
#endif
}

static uint16_t le16(const uint8_t *p)
{
    return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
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

#if !defined(ESP_PLATFORM) && !defined(LARK_BLOOD_FW)
// Host-only test double for espressif/lz4 used on device; see frame.h.
static int lz4_block_decode(const uint8_t *src, size_t src_len, uint8_t *dst, size_t dst_cap)
{
    const uint8_t *ip = src, *iend = src + src_len;
    uint8_t *op = dst, *oend = dst + dst_cap;
    while (ip < iend) {
        uint8_t token = *ip++;
        size_t lit_len = token >> 4;
        if (lit_len == 15) {
            uint8_t s;
            do {
                if (ip >= iend) return -1;
                s = *ip++;
                if (lit_len > SIZE_MAX - s) return -1;
                lit_len += s;
            } while (s == 255);
        }
        if (lit_len > (size_t)(iend - ip) || lit_len > (size_t)(oend - op)) return -1;
        if (lit_len) memcpy(op, ip, lit_len);
        ip += lit_len;
        op += lit_len;
        if (ip == iend) return (token & 0x0f) == 0 ? (int)(op - dst) : -1;
        if ((size_t)(iend - ip) < 2) return -1;
        uint16_t offset = le16(ip);
        ip += 2;
        if (offset == 0 || offset > (size_t)(op - dst)) return -1;
        size_t match_len = (token & 0x0f) + 4;
        if ((token & 0x0f) == 15) {
            uint8_t s;
            do {
                if (ip >= iend) return -1;
                s = *ip++;
                if (match_len > SIZE_MAX - s) return -1;
                match_len += s;
            } while (s == 255);
        }
        if (match_len > (size_t)(oend - op)) return -1;
        const uint8_t *match = op - offset;
        for (size_t i = 0; i < match_len; ++i) *op++ = match[i];
    }
    return (int)(op - dst);
}
#endif

bool frame_lz4_decompress(const uint8_t *src, size_t src_len, uint8_t *dst, size_t expected)
{
    if (!src || !dst || src_len > (size_t)INT_MAX || expected > (size_t)INT_MAX) return false;
#ifdef LARK_BLOOD_FW
    return lark_fw_lz4_decompress(src, src_len, dst, expected, (uint64_t)expected);
#elif defined(ESP_PLATFORM)
    int dec = LZ4_decompress_safe((const char *)src, (char *)dst, (int)src_len, (int)expected);
    return dec == (int)expected;
#else
    int dec = lz4_block_decode(src, src_len, dst, expected);
    return dec == (int)expected;
#endif
}

static const uint8_t *decode_lz4(const uint8_t *payload, size_t len, frame_rect_t r)
{
    size_t expected = (size_t)r.w * r.h * 2;
    uint8_t *dst = frame_scratch(expected);
    if (!dst) return NULL;
    return frame_lz4_decompress(payload, len, dst, expected) ? dst : NULL;
}

bool frame_decode(const uint8_t *data, size_t len, frame_decoded_t *out)
{
    if (!data || !out || len < FRAME_HEADER_SIZE) return false;
    frame_rect_t r = {
        .x = le16(data + 0), .y = le16(data + 2), .w = le16(data + 4),
        .h = le16(data + 6), .rev_lo = le16(data + 8),
    };
    if (!r.w || !r.h || r.x + r.w > FRAME_WIDTH || r.y + r.h > FRAME_HEIGHT) return false;
    const uint8_t *payload = data + FRAME_HEADER_SIZE;
    len -= FRAME_HEADER_SIZE;
    size_t pixels = (size_t)r.w * r.h;
    const uint8_t *decoded = NULL;
    switch (data[10]) {
    case LARK_CODEC_RAW:
        if (len != pixels * 2) return false;
        decoded = payload;
        break;
    case LARK_CODEC_LZ4:
        decoded = decode_lz4(payload, len, r);
        if (!decoded) return false;
        break;
    default:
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
#ifdef LARK_BLOOD_FW
    (void)lark_fw_frame_commit(fb, FRAME_PIXELS, decoded->pixels, (size_t)r.w * (size_t)r.h * 2u,
                               r.x, r.y, r.w, r.h);
    return;
#else
    size_t row_bytes = (size_t)r.w * 2;
    if (r.x == 0 && r.w == FRAME_WIDTH) {
        memcpy(fb + (size_t)r.y * FRAME_WIDTH, decoded->pixels, (size_t)r.h * row_bytes);
    } else {
        for (size_t row = 0; row < r.h; ++row) {
            memcpy(fb + (r.y + row) * FRAME_WIDTH + r.x, decoded->pixels + row * row_bytes, row_bytes);
        }
    }
#endif
}
