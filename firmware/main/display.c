#include "display.h"
#include "display_logic.h"
#include "lark_fw_blood.h"
#include "audio.h"

#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#include "board.h"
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
#include "power.h"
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
static uint16_t *fb, *strip[2];
static display_state_t disp_state;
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

void lark_esp_hal_display_poll_flags(uint8_t *out, size_t len)
{
    if (!out || len < 3) return;
    xSemaphoreTake(fb_lock, portMAX_DELAY);
    bool ui_dirty_now = native_ui.active && native_ui.dirty;
    bool ui_anim_now = native_ui.active && disp_state.linked && native_ui.anim_kind != 0;
    bool ui_active_now = native_ui.active;
    xSemaphoreGive(fb_lock);
    out[0] = ui_dirty_now ? 1 : 0;
    out[1] = ui_anim_now ? 1 : 0;
    out[2] = ui_active_now ? 1 : 0;
}

void lark_esp_hal_display_wait_notify(uint32_t wait_ms)
{
    ulTaskNotifyTake(pdTRUE, wait_ms ? pdMS_TO_TICKS(wait_ms) : 0);
}

bool lark_esp_hal_display_drain_pkt(void)
{
    return false;
}

void lark_esp_hal_display_step_frame(int32_t *state, size_t len)
{
    if (!state || len < 3) return;
    int applied = (int)state[0];
    bool panel_on = state[1] != 0;
    bool low_latency = state[2] != 0;

    xSemaphoreTake(fb_lock, portMAX_DELAY);
    battery_status_t bat = battery_status();
    bool on_battery = BOARD_HAS_BATTERY && bat.pct >= 0 && !bat.charging;
    if (!display_level_is_sleeping(atomic_load(&brightness)) &&
        display_idle_dimmed(on_battery, disp_state.linked, media_is_busy(),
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
        state[0] = applied;
        state[1] = panel_on ? 1 : 0;
        state[2] = low_latency ? 1 : 0;
        return;
    }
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
    state[0] = applied;
    state[1] = panel_on ? 1 : 0;
    state[2] = low_latency ? 1 : 0;
}

static void paint_task(void *arg)
{
    (void)arg;
    lark_fw_display_paint_loop();
}

void display_set_link(bool connected)
{
    xSemaphoreTake(fb_lock, portMAX_DELAY);
    display_state_set_link(&disp_state, connected);
    first_frame = connected;
    work_rx_us = 0;
    atomic_store(&shown_rev, 0);
    atomic_store(&last_activity, now_ms());
    native_ui.dirty = true;
    native_ui.pressed_idx = -1;
    if (!connected) {
        native_ui.anim_kind = 0;
        native_ui.vu_mode = LARK_VU_OFF;
        if (!native_ui.active) {
            gfx_offline(fb);
        }
    }
    xSemaphoreGive(fb_lock);
    if (!connected) xTaskNotifyGive(painter);
}

bool display_apply_ui_state(const uint8_t *data, size_t len)
{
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

void display_on_power_source_change(bool plugged_in)
{
    atomic_store(&last_activity, now_ms());
    // Plugging into USB wakes an auto-dimmed screen (DIM) without overriding an explicit screen-off (0).
    if (plugged_in && atomic_load(&brightness) == DIM) {
        display_set_brightness(BRIGHT);
    }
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

void lark_esp_hal_touch_wait(bool down)
{
    if (atomic_load_explicit(&touch_irq_ok, memory_order_acquire)) {
        ulTaskNotifyTake(pdTRUE, down ? pdMS_TO_TICKS(12) : portMAX_DELAY);
    } else {
        vTaskDelay(pdMS_TO_TICKS(down ? 12 : 30));
    }
}

bool lark_esp_hal_touch_take_injected(uint16_t *xy, size_t len)
{
    if (!xy || len < 2) return false;
    uint32_t inj = atomic_exchange_explicit(&inject_tap, 0, memory_order_acq_rel);
    if (!(inj & (1u << 31))) return false;
    xy[0] = (uint16_t)((inj >> 16) & 0x7fff);
    xy[1] = (uint16_t)(inj & 0xffff);
    return true;
}

int32_t lark_esp_hal_touch_read_point(uint16_t *xy, size_t len)
{
    if (!xy || len < 2) return -1;
    esp_lcd_touch_point_data_t p = { 0 };
    uint8_t count = 0;
    if (esp_lcd_touch_read_data(touch) != ESP_OK ||
        esp_lcd_touch_get_data(touch, &p, &count, 1) != ESP_OK) {
        return -1;
    }
    xy[0] = p.x;
    xy[1] = p.y;
    return count ? 1 : 0;
}

uint16_t lark_esp_hal_touch_on_press(uint16_t x, uint16_t y)
{
    uint16_t press_rev = atomic_load(&shown_rev);
    display_wake();
    int64_t now_us = esp_timer_get_time();
    bool notify = false;
    xSemaphoreTake(fb_lock, portMAX_DELAY);
    if (native_ui.active) {
        int64_t dt_us = now_us - native_ui.rx_us;
        uint64_t elapsed_ms = dt_us > 0 ? (uint64_t)(dt_us / 1000LL) : 0ULL;
        int32_t hit = lark_fw_ui_hit_test(
            native_ui.json_len ? native_ui.json : NULL,
            native_ui.json_len, elapsed_ms, disp_state.linked, x, y);
        if (hit >= 0) {
            native_ui.pressed_idx = hit;
            native_ui.pressed_until_us = esp_timer_get_time() + 150000LL;
            native_ui.dirty = true;
            notify = true;
        }
    }
    xSemaphoreGive(fb_lock);
    if (notify && painter) xTaskNotifyGive(painter);
    return press_rev;
}

void lark_esp_hal_touch_on_tap(uint16_t x, uint16_t y, uint16_t press_rev)
{
    net_client_tap(x, y, press_rev);
}

static void touch_task(void *arg)
{
    (void)arg;
    atomic_store_explicit(&touch_handle, xTaskGetCurrentTaskHandle(), memory_order_release);
    lark_fw_touch_task_loop();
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
