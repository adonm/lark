#include "display.h"
#include "display_logic.h"
#include "anim_logic.h"
#ifdef LARK_BLOOD_FW
#include "lark_fw_blood.h"
#endif
#include "audio.h"

#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#include "bsp/display.h"
#include "bsp/touch.h"
#include "esp_check.h"
#include "esp_heap_caps.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "frame.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "gfx.h"
#include "media.h"
#include "telemetry.h"
#include "touch_gesture.h"
#include "wifi.h"
#include "net_client.h"
#include "proto.h"

enum {
    STRIP_ROWS = DISPLAY_STRIP_ROWS,
    STRIP_BYTES = STRIP_ROWS * FRAME_WIDTH * sizeof(uint16_t),
    BRIGHT = DISPLAY_LEVEL_BRIGHT,
    DIM = DISPLAY_LEVEL_DIM,
};
_Static_assert(BSP_LCD_H_RES == FRAME_WIDTH && BSP_LCD_V_RES == FRAME_HEIGHT && BSP_LCD_BIGENDIAN,
               "Framebuffer must match the LCD geometry and byte order");
static const char *TAG = "display";
static esp_lcd_panel_handle_t panel;
static esp_lcd_touch_handle_t touch;
static SemaphoreHandle_t drawn, fb_lock;
static TaskHandle_t painter;
static _Atomic(TaskHandle_t) touch_handle;
static atomic_uint inject_tap;
typedef struct {
    int64_t rx_us;
    size_t len;
    uint32_t link_gen;
    uint16_t w;
    uint16_t h;
    uint16_t rev_lo;
    uint8_t data[];
} frame_pkt_t;

static uint16_t *fb, *strip[2];
static display_pkt_queue_t pkt_queue;
static display_state_t disp_state;
static struct {
    bool active;
    lark_ticker_t cfg;
    uint16_t *strip_px;
    size_t strip_cap;
    uint16_t *scratch_px;
    size_t scratch_cap;
    int64_t started_us;
    int last_scroll_px;
} ticker_state;
static struct {
    lark_vu_t cfg;
    uint8_t last_bars[ANIM_VU_BARS];
    bool dirty;
} vu_state;
#ifdef LARK_BLOOD_FW
enum { NATIVE_UI_JSON_CAP = 4096 };
static struct {
    bool active;
    bool dirty;
    uint8_t anim_kind;
    uint8_t vu_mode;
    uint8_t json[NATIVE_UI_JSON_CAP];
    size_t json_len;
    uint16_t caption_off;
    uint16_t caption_len;
    uint16_t ticker_speed_px_s;
    uint16_t ticker_hold_ms;
    uint64_t ticker_elapsed_ms;
    int64_t rx_us;
    int64_t next_full_us;
    int32_t pressed_idx;
    int64_t pressed_until_us;
} native_ui;
#endif
static int64_t work_rx_us;
static bool first_frame;
static atomic_int brightness = BRIGHT;
static atomic_uint last_activity;
static atomic_uint shown_rev;
static atomic_bool ps_dirty = true;
static atomic_bool touch_irq_ok;

static uint32_t now_ms(void) { return (uint32_t)(esp_timer_get_time() / 1000); }

static bool color_done(esp_lcd_panel_io_handle_t io, esp_lcd_panel_io_event_data_t *event, void *ctx)
{
    BaseType_t awaken = pdFALSE;
    xSemaphoreGiveFromISR(ctx, &awaken);
    return awaken == pdTRUE;
}

static esp_err_t copy_strip(uint16_t *dst, frame_bounds_t area, int y, int rows)
{
    xSemaphoreTake(fb_lock, portMAX_DELAY);
    bool ok = frame_copy_strip(dst, fb, area, y, rows);
    xSemaphoreGive(fb_lock);
    return ok ? ESP_OK : ESP_ERR_INVALID_ARG;
}

static esp_err_t blit(frame_bounds_t area)
{
    if (area.x0 >= area.x1 || area.y0 >= area.y1) return ESP_OK;
    int64_t started = esp_timer_get_time();
    int cur = 0;
    bool in_flight = false;
    esp_err_t err = ESP_OK;
    for (int y = area.y0; y < area.y1; ) {
        int rows = display_strip_rows(area, y, STRIP_ROWS);
        if (!rows) break;
        // Copy the next strip into strip[cur] while strip[cur ^ 1] transfers over SPI DMA.
        if ((err = copy_strip(strip[cur], area, y, rows)) != ESP_OK) break;
        if (in_flight) {
            xSemaphoreTake(drawn, portMAX_DELAY);
            in_flight = false;
        }
        err = esp_lcd_panel_draw_bitmap(panel, area.x0, y, area.x1, y + rows, strip[cur]);
        if (err != ESP_OK) {
            ESP_LOGE(TAG, "Queue LCD strip: %s", esp_err_to_name(err));
            break;
        }
        in_flight = true;
        cur ^= 1;
        y += rows;
    }
    if (in_flight) {
        xSemaphoreTake(drawn, portMAX_DELAY);
    }
    atomic_store_explicit(&telemetry_io.display_flush_ms, (esp_timer_get_time() - started) / 1000, memory_order_relaxed);
    return err;
}

static void sync_wifi_ps(bool *low_latency, bool want)
{
    if (!atomic_exchange(&ps_dirty, false) && *low_latency == want) return;
    if (wifi_set_low_latency(want)) *low_latency = want;
    else atomic_store(&ps_dirty, true);
}

static void paint_task(void *arg)
{
    (void)arg;
    int applied = BRIGHT;
    bool panel_on = true;
    bool low_latency = false;
    for (;;) {
        xSemaphoreTake(fb_lock, portMAX_DELAY);
        bool has_queued = disp_state.linked && pkt_queue.count > 0;
        bool has_anim = disp_state.linked &&
                        (ticker_state.active || vu_state.cfg.mode != LARK_VU_OFF);
#ifdef LARK_BLOOD_FW
        bool ui_dirty_now = native_ui.active && native_ui.dirty;
        bool ui_anim_now = native_ui.active && disp_state.linked && native_ui.anim_kind != 0;
        bool ui_active_now = native_ui.active;
#else
        bool ui_dirty_now = false;
        bool ui_anim_now = false;
        bool ui_active_now = false;
#endif
        xSemaphoreGive(fb_lock);
#ifdef LARK_BLOOD_FW
        uint32_t wait_ms = lark_fw_display_paint_wait_ms(
            has_queued || ui_dirty_now, has_anim || ui_anim_now, ui_active_now);
        ulTaskNotifyTake(pdTRUE, wait_ms ? pdMS_TO_TICKS(wait_ms) : 0);
#else
        if (has_queued || ui_dirty_now) {
            ulTaskNotifyTake(pdTRUE, 0);
        } else if (has_anim || ui_anim_now) {
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(ANIM_FRAME_INTERVAL_MS));
        } else if (ui_active_now) {
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(250));
        } else {
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(500));
        }
#endif
        for (size_t drained = 0; drained < DISPLAY_PKT_QUEUE_CAP; ++drained) {
            xSemaphoreTake(fb_lock, portMAX_DELAY);
            frame_pkt_t *pkt = disp_state.linked ? (frame_pkt_t *)display_pkt_queue_pop(&pkt_queue) : NULL;
            xSemaphoreGive(fb_lock);
            if (!pkt) break;
            frame_decoded_t decoded;
            if (frame_decode(pkt->data, pkt->len, &decoded)) {
                taskYIELD();
                xSemaphoreTake(fb_lock, portMAX_DELAY);
                if (display_state_note_frame(&disp_state, pkt->link_gen, decoded.rect.rev_lo)) {
                    frame_commit(fb, &decoded);
                    frame_union(&disp_state.dirty_bounds, decoded.rect);
                    // Ensure active hardware overlays re-composite on top of any overlapping host frame.
                    if (ticker_state.active) {
                        frame_rect_t tr = { ticker_state.cfg.x, ticker_state.cfg.y,
                                            ticker_state.cfg.view_w, ticker_state.cfg.h, 0 };
                        if (anim_bounds_intersect(disp_state.dirty_bounds, tr)) {
                            ticker_state.last_scroll_px = -1;
                        }
                    }
                    if (vu_state.cfg.mode != LARK_VU_OFF) {
                        frame_rect_t vr = { vu_state.cfg.x, vu_state.cfg.y,
                                            vu_state.cfg.w, vu_state.cfg.h, 0 };
                        if (anim_bounds_intersect(disp_state.dirty_bounds, vr)) {
                            vu_state.dirty = true;
                        }
                    }
                    work_rx_us = pkt->rx_us;
                    atomic_store_explicit(&telemetry_io.last_frame_rev, decoded.rect.rev_lo, memory_order_relaxed);
                    if (first_frame) {
                        first_frame = false;
                        ESP_LOGI(TAG, "Applied edge frame %ux%u (codec %u)", decoded.rect.w, decoded.rect.h, pkt->data[10]);
                    }
                }
                xSemaphoreGive(fb_lock);
            } else {
                ESP_LOGD(TAG, "Ignored invalid display frame");
            }
            free(pkt);
            taskYIELD();
        }
        xSemaphoreTake(fb_lock, portMAX_DELAY);
        if (!display_level_is_sleeping(atomic_load(&brightness)) &&
            display_idle_dimmed(BOARD_HAS_BATTERY, disp_state.linked, media_is_busy(),
                                now_ms(), atomic_load(&last_activity), DISPLAY_IDLE_DIM_MS)) {
            atomic_store(&brightness, DIM);
        }
        int level = atomic_load(&brightness);
        if (BOARD_HAS_BATTERY && display_level_is_sleeping(level)) {
            xSemaphoreGive(fb_lock);
            if (applied != 0 && bsp_display_backlight_off() == ESP_OK) applied = 0;
            if (panel_on && esp_lcd_panel_disp_on_off(panel, false) == ESP_OK) {
                panel_on = false;
            }
            sync_wifi_ps(&low_latency, false);
            continue;
        }
        if (disp_state.linked) {
            if (ticker_state.active && ticker_state.strip_px) {
                int64_t dt_us = esp_timer_get_time() - ticker_state.started_us;
                uint64_t elapsed_ms = dt_us > 0 ? (uint64_t)(dt_us / 1000LL) : 0ULL;
#ifdef LARK_BLOOD_FW
                uint16_t scroll_px = lark_fw_anim_ticker_scroll_px(
                    elapsed_ms, ticker_state.cfg.strip_w, ticker_state.cfg.view_w,
                    ticker_state.cfg.speed_px_s, ticker_state.cfg.hold_ms, ticker_state.cfg.gap_px);
                if ((int)scroll_px != ticker_state.last_scroll_px) {
                    size_t strip_pixels = (size_t)ticker_state.cfg.strip_w * (size_t)ticker_state.cfg.h;
                    if (lark_fw_anim_ticker_render(
                            fb, (size_t)FRAME_WIDTH * FRAME_HEIGHT,
                            ticker_state.strip_px, strip_pixels,
                            ticker_state.cfg.x, ticker_state.cfg.y,
                            ticker_state.cfg.view_w, ticker_state.cfg.h,
                            ticker_state.cfg.strip_w, ticker_state.cfg.gap_px,
                            ticker_state.cfg.bg_rgb565, scroll_px)) {
                        ticker_state.last_scroll_px = (int)scroll_px;
                        frame_union(&disp_state.dirty_bounds, (frame_rect_t){
                            .x = ticker_state.cfg.x, .y = ticker_state.cfg.y,
                            .w = ticker_state.cfg.view_w, .h = ticker_state.cfg.h,
                        });
                    }
                }
#else
                uint16_t scroll_px = anim_ticker_scroll_px(elapsed_ms, &ticker_state.cfg);
                if ((int)scroll_px != ticker_state.last_scroll_px) {
                    if (anim_ticker_render(fb, &ticker_state.cfg, ticker_state.strip_px, scroll_px)) {
                        ticker_state.last_scroll_px = (int)scroll_px;
                        frame_union(&disp_state.dirty_bounds, (frame_rect_t){
                            .x = ticker_state.cfg.x, .y = ticker_state.cfg.y,
                            .w = ticker_state.cfg.view_w, .h = ticker_state.cfg.h,
                        });
                    }
                }
#endif
            }
            if (vu_state.cfg.mode != LARK_VU_OFF) {
                uint8_t cur_bars[ANIM_VU_BARS];
                audio_vu_get(vu_state.cfg.mode, cur_bars);
                if (vu_state.dirty || memcmp(cur_bars, vu_state.last_bars, sizeof(cur_bars)) != 0) {
#ifdef LARK_BLOOD_FW
                    bool rendered = lark_fw_anim_vu_render(
                        fb, (size_t)FRAME_WIDTH * FRAME_HEIGHT,
                        cur_bars, ANIM_VU_BARS,
                        vu_state.cfg.x, vu_state.cfg.y,
                        vu_state.cfg.w, vu_state.cfg.h,
                        vu_state.cfg.mode, vu_state.cfg.bg_rgb565,
                        vu_state.cfg.dim_rgb565, vu_state.cfg.active_rgb565,
                        vu_state.cfg.peak_rgb565);
#else
                    bool rendered = anim_vu_render(fb, &vu_state.cfg, cur_bars);
#endif
                    if (rendered) {
                        memcpy(vu_state.last_bars, cur_bars, sizeof(cur_bars));
                        vu_state.dirty = false;
                        frame_union(&disp_state.dirty_bounds, (frame_rect_t){
                            .x = vu_state.cfg.x, .y = vu_state.cfg.y,
                            .w = vu_state.cfg.w, .h = vu_state.cfg.h,
                        });
                    }
                }
            }
        }
#ifdef LARK_BLOOD_FW
        if (native_ui.active) {
            int64_t now_us = esp_timer_get_time();
            if (native_ui.pressed_idx >= 0 && now_us >= native_ui.pressed_until_us) {
                native_ui.pressed_idx = -1;
                native_ui.dirty = true;
            }
            bool clock_due = native_ui.next_full_us > 0 && now_us >= native_ui.next_full_us;
            bool want_full = native_ui.dirty || clock_due;
            bool want_anim = !want_full && disp_state.linked && native_ui.anim_kind != 0;
            if (want_full || want_anim) {
                int64_t dt_us = now_us - native_ui.rx_us;
                uint64_t elapsed_ms = dt_us > 0 ? (uint64_t)(dt_us / 1000LL) : 0ULL;
                uint8_t cur_bars[ANIM_VU_BARS] = { 0 };
                if (disp_state.linked && native_ui.vu_mode != LARK_VU_OFF) {
                    audio_vu_get(native_ui.vu_mode, cur_bars);
                }
                if (want_full) {
                    uint16_t meta[12] = { 0 };
                    if (lark_fw_ui_render(
                            native_ui.json_len ? native_ui.json : NULL, native_ui.json_len,
                            elapsed_ms, disp_state.linked,
                            cur_bars, ANIM_VU_BARS,
                            native_ui.pressed_idx, true,
                            fb, (size_t)FRAME_WIDTH * FRAME_HEIGHT,
                            meta, 12)) {
                        native_ui.dirty = false;
                        native_ui.anim_kind = (uint8_t)meta[4];
                        native_ui.vu_mode = (uint8_t)meta[5];
                        native_ui.next_full_us = meta[7] ? (now_us + (int64_t)meta[7] * 1000LL) : 0;
                        native_ui.caption_off = meta[8];
                        native_ui.caption_len = meta[9];
                        native_ui.ticker_speed_px_s = meta[10];
                        native_ui.ticker_hold_ms = meta[11];
                        uint64_t base_t = 0;
                        if (native_ui.json_len >= 19) {
                            memcpy(&base_t, native_ui.json + 11, sizeof(base_t));
                        }
                        native_ui.ticker_elapsed_ms = base_t;
                        if (disp_state.linked) {
                            atomic_store(&shown_rev, meta[6]);
                            atomic_store_explicit(&telemetry_io.last_frame_rev, meta[6], memory_order_relaxed);
                        }
                        if (meta[0] < meta[2] && meta[1] < meta[3]) {
                            frame_union(&disp_state.dirty_bounds, (frame_rect_t){
                                .x = meta[0], .y = meta[1],
                                .w = (uint16_t)(meta[2] - meta[0]),
                                .h = (uint16_t)(meta[3] - meta[1]),
                            });
                        }
                    }
                } else {
                    const uint8_t *cap_ptr = NULL;
                    size_t cap_len = 0;
                    if (native_ui.caption_len > 0 &&
                        (size_t)native_ui.caption_off + (size_t)native_ui.caption_len <= native_ui.json_len) {
                        cap_ptr = native_ui.json + native_ui.caption_off;
                        cap_len = native_ui.caption_len;
                    }
                    uint16_t dirty_box[4] = { 0 };
                    if (lark_fw_ui_anim_tick(
                            native_ui.anim_kind,
                            cap_ptr, cap_len,
                            native_ui.ticker_elapsed_ms,
                            native_ui.ticker_speed_px_s,
                            native_ui.ticker_hold_ms,
                            elapsed_ms,
                            cur_bars, ANIM_VU_BARS,
                            fb, (size_t)FRAME_WIDTH * FRAME_HEIGHT,
                            dirty_box, 4)) {
                        frame_union(&disp_state.dirty_bounds, (frame_rect_t){
                            .x = dirty_box[0], .y = dirty_box[1],
                            .w = (uint16_t)(dirty_box[2] - dirty_box[0]),
                            .h = (uint16_t)(dirty_box[3] - dirty_box[1]),
                        });
                    }
                }
            }
        }
#endif
        display_blit_plan_t plan = display_state_take_blit(&disp_state);
        int64_t flush_rx_us = work_rx_us;
        if (plan.area.x0 < plan.area.x1) work_rx_us = 0;
        xSemaphoreGive(fb_lock);
        if (plan.area.x0 < plan.area.x1 && blit(plan.area) == ESP_OK) {
            if (flush_rx_us) {
                atomic_store_explicit(&telemetry_io.frame_flush_us,
                                      (unsigned)(esp_timer_get_time() - flush_rx_us), memory_order_relaxed);
            }
            xSemaphoreTake(fb_lock, portMAX_DELAY);
            uint16_t published_rev = 0;
            if (display_state_finish_blit(&disp_state, plan, &published_rev)) {
                atomic_store(&shown_rev, published_rev);
            }
            xSemaphoreGive(fb_lock);
        }
        if (!panel_on && esp_lcd_panel_disp_on_off(panel, true) == ESP_OK) {
            panel_on = true;
        }
        sync_wifi_ps(&low_latency, true);
        if (panel_on && level != applied && bsp_display_brightness_set(level) == ESP_OK) applied = level;
    }
}

void display_set_link(bool connected)
{
    xSemaphoreTake(fb_lock, portMAX_DELAY);
    display_state_set_link(&disp_state, connected);
    first_frame = connected;
    display_pkt_queue_clear(&pkt_queue, free);
    ticker_state.active = false;
    ticker_state.last_scroll_px = -1;
    vu_state.cfg.mode = LARK_VU_OFF;
    vu_state.dirty = false;
    memset(vu_state.last_bars, 0, sizeof(vu_state.last_bars));
    work_rx_us = 0;
    atomic_store(&shown_rev, 0);
    atomic_store(&last_activity, now_ms());
#ifdef LARK_BLOOD_FW
    native_ui.dirty = true;
    native_ui.pressed_idx = -1;
    if (!connected) {
        native_ui.anim_kind = 0;
        native_ui.vu_mode = LARK_VU_OFF;
        if (!native_ui.active) {
            gfx_offline(fb);
        }
    }
#else
    if (!connected) {
        gfx_offline(fb);
    }
#endif
    xSemaphoreGive(fb_lock);
    if (!connected) xTaskNotifyGive(painter);
}

#ifndef LARK_BLOOD_FW
static uint16_t frame_le16(const uint8_t *p)
{
    return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}
#endif

static frame_pkt_t *alloc_frame_pkt(const uint8_t *data, size_t len, uint16_t w, uint16_t h,
                                    uint16_t rev_lo, int64_t rx_us)
{
    frame_pkt_t *pkt = heap_caps_malloc(sizeof(*pkt) + len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!pkt) {
        pkt = heap_caps_malloc(sizeof(*pkt) + len, MALLOC_CAP_8BIT);
    }
    if (!pkt) return NULL;
    pkt->rx_us = rx_us;
    pkt->len = len;
    pkt->link_gen = 0;
    pkt->w = w;
    pkt->h = h;
    pkt->rev_lo = rev_lo;
    memcpy(pkt->data, data, len);
    return pkt;
}

bool display_apply_frame(const uint8_t *data, size_t len)
{
#ifdef LARK_BLOOD_FW
    uint16_t hdr[6] = { 0 };
    if (!data || !lark_fw_display_validate_frame_hdr(data, len, FRAME_PACKET_CAP, hdr, 6)) {
        return false;
    }
    uint16_t w = hdr[2], h = hdr[3], rev_lo = hdr[4];
    bool full_screen = hdr[5] != 0;
#else
    if (!data || len < FRAME_HEADER_SIZE || len > FRAME_PACKET_CAP ||
        (data[10] != LARK_CODEC_RAW && data[10] != LARK_CODEC_LZ4)) {
        return false;
    }
    uint16_t x = frame_le16(data + 0);
    uint16_t y = frame_le16(data + 2);
    uint16_t w = frame_le16(data + 4);
    uint16_t h = frame_le16(data + 6);
    uint16_t rev_lo = frame_le16(data + 8);
    if (!w || !h || (uint32_t)x + w > FRAME_WIDTH || (uint32_t)y + h > FRAME_HEIGHT) {
        return false;
    }
    bool full_screen = (w == FRAME_WIDTH && h == FRAME_HEIGHT);
#endif
    frame_pkt_t *pkt = alloc_frame_pkt(data, len, w, h, rev_lo, esp_timer_get_time());
    if (!pkt) return false;

    xSemaphoreTake(fb_lock, portMAX_DELAY);
    bool applied = false;
    if (disp_state.linked) {
        pkt->link_gen = disp_state.link_gen;
        applied = display_pkt_queue_push(&pkt_queue, pkt, full_screen, free);
    } else {
        free(pkt);
    }
    xSemaphoreGive(fb_lock);
    if (applied) {
        atomic_store(&last_activity, now_ms());
        if (display_is_sleeping()) atomic_store(&brightness, BRIGHT);
        xTaskNotifyGive(painter);
    }
    return applied;
}

bool display_apply_ticker(const uint8_t *data, size_t len)
{
    lark_ticker_t cfg;
    if (!lark_decode_ticker(data, len, &cfg)) return false;
    if (!cfg.strip_w || !cfg.h || !cfg.view_w) {
        xSemaphoreTake(fb_lock, portMAX_DELAY);
        ticker_state.active = false;
        ticker_state.last_scroll_px = -1;
        xSemaphoreGive(fb_lock);
        return true;
    }
    if (!anim_ticker_cfg_valid(&cfg)) return false;

    const uint8_t *payload = data + sizeof(cfg);
    size_t payload_len = len - sizeof(cfg);
    size_t expected_bytes = (size_t)cfg.strip_w * (size_t)cfg.h * sizeof(uint16_t);

    // Reuse a persistent PSRAM scratch buffer (swapped atomically with strip_px under fb_lock)
    // so repeated ticker updates cause zero steady-state PSRAM heap fragmentation.
    if (expected_bytes > ticker_state.scratch_cap) {
        size_t alloc_bytes = expected_bytes < 65536 ? 65536 : expected_bytes;
        uint16_t *grown = heap_caps_malloc(alloc_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!grown) grown = heap_caps_malloc(alloc_bytes, MALLOC_CAP_8BIT);
        if (!grown) return false;
        free(ticker_state.scratch_px);
        ticker_state.scratch_px = grown;
        ticker_state.scratch_cap = alloc_bytes;
    }
    uint16_t *buf = ticker_state.scratch_px;

    bool ok = false;
    if (cfg.codec == LARK_CODEC_RAW) {
        if (payload_len == expected_bytes) {
            memcpy(buf, payload, expected_bytes);
            ok = true;
        }
    } else if (cfg.codec == LARK_CODEC_LZ4) {
        ok = frame_lz4_decompress(payload, payload_len, (uint8_t *)buf, expected_bytes);
    }
    if (!ok) return false;

    xSemaphoreTake(fb_lock, portMAX_DELAY);
    bool applied = false;
    if (disp_state.linked) {
        uint16_t *old_px = ticker_state.strip_px;
        size_t old_cap = ticker_state.strip_cap;
        ticker_state.strip_px = ticker_state.scratch_px;
        ticker_state.strip_cap = ticker_state.scratch_cap;
        ticker_state.scratch_px = old_px;
        ticker_state.scratch_cap = old_cap;
        ticker_state.cfg = cfg;
        ticker_state.active = true;
        ticker_state.started_us = esp_timer_get_time();
        ticker_state.last_scroll_px = -1;
        applied = true;
    }
    xSemaphoreGive(fb_lock);
    if (applied) {
        atomic_store(&last_activity, now_ms());
        if (display_is_sleeping()) atomic_store(&brightness, BRIGHT);
        if (painter) xTaskNotifyGive(painter);
    }
    return applied;
}

bool display_apply_vu(const uint8_t *data, size_t len)
{
    lark_vu_t cfg;
    if (!lark_decode_vu(data, len, &cfg) || !anim_vu_cfg_valid(&cfg)) return false;
    xSemaphoreTake(fb_lock, portMAX_DELAY);
    bool wake = false;
    if (cfg.mode == LARK_VU_OFF || !disp_state.linked) {
        vu_state.cfg.mode = LARK_VU_OFF;
        vu_state.dirty = false;
        memset(vu_state.last_bars, 0, sizeof(vu_state.last_bars));
    } else {
        vu_state.cfg = cfg;
        vu_state.dirty = true;
        memset(vu_state.last_bars, 0, sizeof(vu_state.last_bars));
        wake = true;
    }
    xSemaphoreGive(fb_lock);
    if (wake) {
        atomic_store(&last_activity, now_ms());
        if (painter) xTaskNotifyGive(painter);
    }
    return true;
}

bool display_apply_ui_state(const uint8_t *data, size_t len)
{
#ifdef LARK_BLOOD_FW
    if (!data || !len || len > NATIVE_UI_JSON_CAP) return false;
    int64_t rx_us = esp_timer_get_time();
    xSemaphoreTake(fb_lock, portMAX_DELAY);
    bool applied = false;
    if (disp_state.linked) {
        memcpy(native_ui.json, data, len);
        native_ui.json_len = len;
        native_ui.rx_us = rx_us;
        native_ui.active = true;
        native_ui.dirty = true;
        native_ui.pressed_idx = -1;
        ticker_state.active = false;
        vu_state.cfg.mode = LARK_VU_OFF;
        work_rx_us = rx_us;
        if (first_frame) {
            first_frame = false;
            ESP_LOGI(TAG, "Applied native Blood UI state (%u B)", (unsigned)len);
        }
        applied = true;
    }
    xSemaphoreGive(fb_lock);
    if (applied) {
        atomic_store(&last_activity, now_ms());
        if (display_is_sleeping()) atomic_store(&brightness, BRIGHT);
        if (painter) xTaskNotifyGive(painter);
    }
    return applied;
#else
    (void)data;
    (void)len;
    return false;
#endif
}

void display_set_brightness(int level)
{
    // The edge raises the pairing screen to 100%; DIM/BRIGHT stay the normal
    // UI range that idle sleep and touch wake restore.
    if (level < 0 || level > 100) return;
    if (!display_level_is_sleeping(level)) {
        atomic_store(&last_activity, now_ms());
    }
    atomic_store(&brightness, level);
    if (painter) xTaskNotifyGive(painter);
}

void display_sync_power_save(void)
{
    atomic_store(&ps_dirty, true);
    if (painter) xTaskNotifyGive(painter);
}

void display_wake(void)
{
    atomic_store(&last_activity, now_ms());
    if (display_is_sleeping()) display_set_brightness(BRIGHT);
}

bool display_is_sleeping(void)
{
    return display_level_is_sleeping(atomic_load(&brightness));
}

bool display_inject_tap(uint16_t x, uint16_t y)
{
    TaskHandle_t h = atomic_load_explicit(&touch_handle, memory_order_acquire);
    if (x >= FRAME_WIDTH || y >= FRAME_HEIGHT || !h) return false;
    uint32_t packed = (1u << 31) | ((uint32_t)x << 16) | (uint32_t)y;
    atomic_store_explicit(&inject_tap, packed, memory_order_release);
    xTaskNotifyGive(h);
    return true;
}

void display_copy_fb_chunk(uint16_t *dst, size_t px_off, size_t px_count)
{
    if (!dst || !fb || px_off >= FRAME_PIXELS) return;
    if (px_off + px_count > FRAME_PIXELS) px_count = FRAME_PIXELS - px_off;
    xSemaphoreTake(fb_lock, portMAX_DELAY);
    memcpy(dst, fb + px_off, px_count * sizeof(*dst));
    xSemaphoreGive(fb_lock);
}

static void touch_interrupt(esp_lcd_touch_handle_t controller)
{
    (void)controller;
    TaskHandle_t h = atomic_load_explicit(&touch_handle, memory_order_acquire);
    if (!h) return;
    BaseType_t awaken = pdFALSE;
    vTaskNotifyGiveFromISR(h, &awaken);
    if (awaken) portYIELD_FROM_ISR();
}

static void dispatch_touch(touch_event_t ev, uint16_t *press_rev)
{
    switch (ev.kind) {
    case TOUCH_PRESS:
        *press_rev = atomic_load(&shown_rev);
        display_wake();
#ifdef LARK_BLOOD_FW
        {
            int64_t now_us = esp_timer_get_time();
            bool notify = false;
            xSemaphoreTake(fb_lock, portMAX_DELAY);
            if (native_ui.active) {
                int64_t dt_us = now_us - native_ui.rx_us;
                uint64_t elapsed_ms = dt_us > 0 ? (uint64_t)(dt_us / 1000LL) : 0ULL;
                int32_t hit = lark_fw_ui_hit_test(
                    native_ui.json_len ? native_ui.json : NULL,
                    native_ui.json_len, elapsed_ms, disp_state.linked, ev.x, ev.y);
                if (hit >= 0) {
                    native_ui.pressed_idx = hit;
                    native_ui.pressed_until_us = esp_timer_get_time() + 150000LL;
                    native_ui.dirty = true;
                    notify = true;
                }
            }
            xSemaphoreGive(fb_lock);
            if (notify && painter) xTaskNotifyGive(painter);
        }
#endif
        break;
    case TOUCH_TAP: net_client_tap(ev.x, ev.y, *press_rev); break;
    case TOUCH_NONE: break;
    }
}

static void touch_task(void *arg)
{
    atomic_store_explicit(&touch_handle, xTaskGetCurrentTaskHandle(), memory_order_release);
    touch_gesture_t gesture = { 0 };
    uint16_t press_rev = 0;
    for (;;) {
        if (atomic_load_explicit(&touch_irq_ok, memory_order_acquire)) {
            ulTaskNotifyTake(pdTRUE, gesture.down ? pdMS_TO_TICKS(12) : portMAX_DELAY);
        } else {
            vTaskDelay(pdMS_TO_TICKS(gesture.down ? 12 : 30));
        }
        uint32_t inj = atomic_exchange_explicit(&inject_tap, 0, memory_order_acq_rel);
        if (inj & (1u << 31)) {
            dispatch_touch(touch_gesture_update(&gesture, true, (uint16_t)((inj >> 16) & 0x7fff),
                                                (uint16_t)(inj & 0xffff)), &press_rev);
            vTaskDelay(pdMS_TO_TICKS(30));
            for (int r = 0; r < 2; ++r) {
                dispatch_touch(touch_gesture_update(&gesture, false, 0, 0), &press_rev);
            }
            continue;
        }
        esp_lcd_touch_point_data_t p = { 0 };
        uint8_t count = 0;
        if (esp_lcd_touch_read_data(touch) != ESP_OK ||
            esp_lcd_touch_get_data(touch, &p, &count, 1) != ESP_OK) continue;
        bool pressed = count && p.x < FRAME_WIDTH && p.y < FRAME_HEIGHT;
        dispatch_touch(touch_gesture_update(&gesture, pressed, p.x, p.y), &press_rev);
    }
}

esp_err_t display_init(void)
{
    fb = heap_caps_malloc(FRAME_PIXELS * sizeof(*fb), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    strip[0] = heap_caps_malloc(STRIP_BYTES, MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA);
    strip[1] = heap_caps_malloc(STRIP_BYTES, MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA);
    drawn = xSemaphoreCreateBinary();
    fb_lock = xSemaphoreCreateMutex();
    ESP_RETURN_ON_FALSE(fb && strip[0] && strip[1] && drawn && fb_lock, ESP_ERR_NO_MEM, TAG, "Display buffers");
    bsp_display_config_t config = { .max_transfer_sz = STRIP_BYTES };
    esp_lcd_panel_io_handle_t io;
    ESP_RETURN_ON_ERROR(bsp_display_new(&config, &panel, &io), TAG, "Init LCD");
    const esp_lcd_panel_io_callbacks_t callbacks = { .on_color_trans_done = color_done };
    ESP_RETURN_ON_ERROR(esp_lcd_panel_io_register_event_callbacks(io, &callbacks, drawn), TAG, "LCD DMA callback");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_disp_on_off(panel, true), TAG, "Enable LCD");
    ESP_RETURN_ON_ERROR(bsp_touch_new(NULL, &touch), TAG, "Init " BOARD_TOUCH);
    native_ui.pressed_idx = -1;
    gfx_offline(fb);
    ESP_RETURN_ON_ERROR(blit((frame_bounds_t){ 0, 0, FRAME_WIDTH, FRAME_HEIGHT }), TAG, "First frame");
    ESP_RETURN_ON_ERROR(bsp_display_backlight_on(), TAG, "Enable backlight");
    ESP_RETURN_ON_ERROR(bsp_display_brightness_set(BRIGHT), TAG, "Set initial brightness");
    atomic_store(&last_activity, now_ms());
    if (esp_lcd_touch_register_interrupt_callback(touch, touch_interrupt) == ESP_OK) {
        atomic_store_explicit(&touch_irq_ok, true, memory_order_release);
    } else {
        ESP_LOGW(TAG, "Touch interrupt unavailable; using poll wake");
    }
    TaskHandle_t touch_reader = NULL;
    ESP_RETURN_ON_FALSE(xTaskCreate(paint_task, "painter", 12288, NULL, 2, &painter) == pdPASS &&
                        xTaskCreate(touch_task, "touch", 8192, NULL, 4, &touch_reader) == pdPASS,
                        ESP_ERR_NO_MEM, TAG, "Display tasks");
    atomic_store_explicit(&touch_handle, touch_reader, memory_order_release);
    if (atomic_load_explicit(&touch_irq_ok, memory_order_acquire)) {
        xTaskNotifyGive(touch_reader);
    }
    ESP_LOGI(TAG, BOARD_LCD " %dx%d LCD and " BOARD_TOUCH " touch initialized", FRAME_WIDTH, FRAME_HEIGHT);
    return ESP_OK;
}
