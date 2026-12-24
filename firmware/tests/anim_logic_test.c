#include "anim_logic.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void test_ticker_scroll_and_wrap(void)
{
    lark_ticker_t cfg = {
        .x = 64,
        .y = 212,
        .view_w = 20,
        .h = 4,
        .strip_w = 30,
        .speed_px_s = 100,
        .hold_ms = 350,
        .gap_px = 10,
        .bg_rgb565 = 0x1923,
        .codec = LARK_CODEC_RAW,
    };
    assert(anim_ticker_cfg_valid(&cfg));
    // Hold period keeps offset at 0.
    assert(anim_ticker_scroll_px(0, &cfg) == 0);
    assert(anim_ticker_scroll_px(350, &cfg) == 0);
    // 100 ms past hold at 100 px/s -> 10 px.
    assert(anim_ticker_scroll_px(450, &cfg) == 10);
    // Period = 30 + 10 = 40 px; 450 ms past hold -> 45 % 40 = 5 px.
    assert(anim_ticker_scroll_px(800, &cfg) == 5);

    uint16_t *fb = calloc(FRAME_PIXELS, sizeof(uint16_t));
    uint16_t strip[30 * 4];
    for (size_t r = 0; r < 4; ++r) {
        for (size_t c = 0; c < 30; ++c) {
            strip[r * 30 + c] = (uint16_t)(0x1000 + r * 0x100 + c);
        }
    }
    assert(anim_ticker_render(fb, &cfg, strip, 25));
    // At scroll=25: [0..5) from strip[25..30), [5..15) bg_px (gap=10), [15..20) from strip[0..5).
    uint16_t bg_px = anim_rgb565_to_fb(cfg.bg_rgb565);
    for (size_t r = 0; r < 4; ++r) {
        const uint16_t *row = fb + (cfg.y + r) * FRAME_WIDTH + cfg.x;
        for (size_t c = 0; c < 5; ++c) assert(row[c] == strip[r * 30 + 25 + c]);
        for (size_t c = 5; c < 15; ++c) assert(row[c] == bg_px);
        for (size_t c = 15; c < 20; ++c) assert(row[c] == strip[r * 30 + (c - 15)]);
    }

    // Short strip (strip_w <= view_w) centers statically and never scrolls.
    lark_ticker_t short_cfg = cfg;
    short_cfg.strip_w = 10;
    assert(anim_ticker_scroll_px(5000, &short_cfg) == 0);
    assert(anim_ticker_render(fb, &short_cfg, strip, 0));
    const uint16_t *row0 = fb + short_cfg.y * FRAME_WIDTH + short_cfg.x;
    for (size_t c = 0; c < 5; ++c) assert(row0[c] == bg_px);
    for (size_t c = 5; c < 15; ++c) assert(row0[c] == strip[c - 5]);
    for (size_t c = 15; c < 20; ++c) assert(row0[c] == bg_px);

    // Reject out-of-bounds configs.
    lark_ticker_t bad = cfg;
    bad.x = FRAME_WIDTH - 4;
    assert(!anim_ticker_cfg_valid(&bad));
    free(fb);
}

static void test_vu_pcm_and_render(void)
{
    uint8_t bars[ANIM_VU_BARS] = { 0 };
    int16_t silent[160] = { 0 };
    anim_vu_update_from_pcm(silent, 160, bars);
    for (size_t i = 0; i < ANIM_VU_BARS; ++i) assert(bars[i] == 0);

    int16_t loud[160];
    for (size_t i = 0; i < 160; ++i) loud[i] = (i & 1) ? 14000 : -14000;
    for (int step = 0; step < 5; ++step) anim_vu_update_from_pcm(loud, 160, bars);
    assert(bars[5] >= 80 && bars[6] >= 80);
    assert(bars[5] > bars[0]);

    // Decays smoothly back toward zero on silence.
    uint8_t peak = bars[5];
    anim_vu_update_from_pcm(silent, 160, bars);
    assert(bars[5] < peak);

    lark_vu_t cfg = {
        .mode = LARK_VU_SPEAKER,
        .x = 88,
        .y = 188,
        .w = 200,
        .h = 12,
        .bg_rgb565 = 0x1102,
        .dim_rgb565 = 0x3a47,
        .active_rgb565 = 0x5614,
        .peak_rgb565 = 0xf77b,
    };
    assert(anim_vu_cfg_valid(&cfg));
    uint16_t *fb = calloc(FRAME_PIXELS, sizeof(uint16_t));
    uint8_t test_bars[ANIM_VU_BARS] = { 0, 5, 20, 50, 75, 95, 95, 75, 50, 20, 5, 0 };
    assert(anim_vu_render(fb, &cfg, test_bars));

    // Top row of bar 0 (level=0) is bg, bottom row is dim.
    uint16_t bg_px = anim_rgb565_to_fb(cfg.bg_rgb565);
    uint16_t dim_px = anim_rgb565_to_fb(cfg.dim_rgb565);
    uint16_t peak_px = anim_rgb565_to_fb(cfg.peak_rgb565);
    assert(fb[cfg.y * FRAME_WIDTH + cfg.x] == bg_px);
    assert(fb[(cfg.y + cfg.h - 1) * FRAME_WIDTH + cfg.x] == dim_px);
    // Center bar 5 (level=95) reaches the top row with peak color.
    uint32_t avail = cfg.w - (ANIM_VU_BARS - 1) * ANIM_VU_GAP_PX;
    uint32_t x5 = cfg.x + (5 * avail) / ANIM_VU_BARS + 5 * ANIM_VU_GAP_PX;
    assert(fb[(cfg.y + 1) * FRAME_WIDTH + x5] == peak_px);

    free(fb);
}

int main(void)
{
    test_ticker_scroll_and_wrap();
    test_vu_pcm_and_render();
    printf("PASS host anim_logic tests\n");
    return 0;
}
