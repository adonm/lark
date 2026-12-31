#include "peripherals.h"
#include "peripherals_logic.h"

#include <limits.h>
#include <stdatomic.h>

#include "board.h"
#include "display.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lark_fw_blood.h"
#include "net_client.h"
#include "power.h"

static const char *TAG = "peripherals";
static atomic_uint hello_flags;
static atomic_bool hw_muted;

uint8_t peripherals_hello_flags(void) { return (uint8_t)atomic_load(&hello_flags); }
bool peripherals_is_muted(void) { return atomic_load_explicit(&hw_muted, memory_order_relaxed); }

#if BOARD_HAS_VOCAT_LED || BOARD_HAS_VOCAT_BUTTONS
#include "iot_button.h"
#include "led_indicator.h"

static led_indicator_handle_t led_handle;
static int32_t led_active_effect = -1;
static SemaphoreHandle_t led_lock;
static button_handle_t vocat_buttons[BSP_BUTTON_NUM];

static void on_vocat_btn_click(void *btn, void *usr)
{
    (void)btn;
    display_wake();
    net_client_input(LARK_INPUT_BUTTON_CLICK, (uint8_t)(uintptr_t)usr, 1);
}

static void on_vocat_btn_long(void *btn, void *usr)
{
    (void)btn;
    display_wake();
    net_client_input(LARK_INPUT_BUTTON_LONG, (uint8_t)(uintptr_t)usr, 1);
}

esp_err_t peripherals_start(void)
{
    bool has_led = false, has_buttons = false;
    led_lock = xSemaphoreCreateMutex();
    if (led_lock) {
        led_indicator_handle_t leds[BSP_LED_NUM] = { 0 };
        int n = 0;
        if (bsp_led_indicator_create(leds, &n, BSP_LED_NUM) == ESP_OK && n >= 1 && leds[BSP_LED_1]) {
            led_handle = leds[BSP_LED_1];
            if (led_indicator_start(led_handle, BSP_LED_OFF) == ESP_OK) led_active_effect = 0;
            has_led = true;
        }
    }
    int btn_cnt = 0;
    if (bsp_iot_button_create(vocat_buttons, &btn_cnt, BSP_BUTTON_NUM) == ESP_OK && btn_cnt > 0) {
        for (int i = 0; i < btn_cnt && i < BSP_BUTTON_NUM; ++i) {
            if (!vocat_buttons[i]) continue;
            if (iot_button_register_cb(vocat_buttons[i], BUTTON_SINGLE_CLICK, NULL,
                                       on_vocat_btn_click, (void *)(uintptr_t)i) == ESP_OK &&
                iot_button_register_cb(vocat_buttons[i], BUTTON_LONG_PRESS_START, NULL,
                                       on_vocat_btn_long, (void *)(uintptr_t)i) == ESP_OK) {
                has_buttons = true;
            }
        }
    }
    uint8_t flags = lark_fw_peripherals_hello_flags(has_led, has_buttons, false, false, false);
    atomic_store(&hello_flags, flags);
    ESP_LOGI(TAG, BOARD_NAME " peripherals ready (flags=0x%02x)", flags);
    return ESP_OK;
}

void peripherals_set_led(const lark_led_t *led)
{
    if (!led_handle || !led_lock || !led) return;
    static const bsp_led_effect_t bsp_map[4] = {
        BSP_LED_OFF, BSP_LED_ON, BSP_LED_BLINK_SLOW, BSP_LED_BLINK_FAST,
    };
    xSemaphoreTake(led_lock, portMAX_DELAY);
    int32_t res[3] = { 0 };
    if (lark_fw_peripherals_led_effect(led->mode, led->period_ms, led_active_effect, res, 3)) {
        if (led_active_effect >= 0) led_indicator_stop(led_handle, bsp_map[led_active_effect]);
        int32_t next = (res[0] >= 0 && res[0] < 4) ? res[0] : 0;
        led_active_effect = (led_indicator_start(led_handle, bsp_map[next]) == ESP_OK) ? next : -1;
    }
    xSemaphoreGive(led_lock);
}
#else
static SemaphoreHandle_t halo_lock;
static lark_led_t halo_cfg;
static uint32_t halo_epoch_ms;
static bool has_crown, has_mute, has_halo;

static void kallsup_peripherals_task(void *arg)
{
    (void)arg;
    int32_t crown_st[6] = { 0 };
    uint32_t mute_st[4] = { 0 };
    uint8_t grbw[KALLSUP_HALO_GRBW_BYTES];

    for (;;) {
        uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000);
        if (has_crown) {
            uint8_t d_raw[4] = { 0 }, b_raw[4] = { 0 };
            if (lark_board_seesaw_poll(d_raw, b_raw)) {
                int32_t delta = lark_fw_seesaw_decode_delta(d_raw, 4);
                bool pressed = lark_fw_seesaw_decode_btn(b_raw, 4, KALLSUP_SEESAW_BTN_PIN);
                uint8_t evs[6] = { 0 };
                uint8_t n = lark_fw_crown_update(crown_st, 6, delta, pressed, now_ms, evs, 6);
                for (uint8_t i = 0; i < n; ++i) {
                    display_wake();
                    net_client_input(evs[i * 3], evs[i * 3 + 1], evs[i * 3 + 2]);
                }
            }
        }
        if (has_mute) {
            uint8_t ev[3] = { 0 };
            bool changed = lark_fw_mute_switch_update(mute_st, 4, lark_board_mute_is_low(), ev, 3);
            atomic_store_explicit(&hw_muted, mute_st[1] != 0, memory_order_relaxed);
            if (changed) {
                net_client_input(ev[0], ev[1], ev[2]);
                net_client_sensors_dirty();
            }
        }
        if (has_halo && halo_lock) {
            xSemaphoreTake(halo_lock, portMAX_DELAY);
            lark_led_t cfg = halo_cfg;
            uint32_t elapsed = now_ms - halo_epoch_ms;
            xSemaphoreGive(halo_lock);
            if (lark_fw_halo_render_grbw(cfg.mode, cfg.r, cfg.g, cfg.b, cfg.period_ms, elapsed,
                                         grbw, sizeof(grbw))) {
                (void)lark_board_halo_flush(grbw);
            }
        }
        vTaskDelay(pdMS_TO_TICKS(20));
    }
}

esp_err_t peripherals_start(void)
{
    halo_lock = xSemaphoreCreateMutex();
    has_crown = lark_board_seesaw_init() == ESP_OK;
    has_mute = lark_board_mute_init() == ESP_OK;
    has_halo = lark_board_halo_init() == ESP_OK;
    if (has_mute) atomic_store_explicit(&hw_muted, lark_board_mute_is_low(), memory_order_relaxed);

    uint8_t flags = lark_fw_peripherals_hello_flags(has_halo, has_crown, false, false, has_mute);
    atomic_store(&hello_flags, flags);
    if (has_crown || has_mute || has_halo) {
        xTaskCreate(kallsup_peripherals_task, "periph", 4096, NULL, 3, NULL);
    }
    ESP_LOGI(TAG, BOARD_NAME " peripherals ready (flags=0x%02x)", flags);
    return ESP_OK;
}

void peripherals_set_led(const lark_led_t *led)
{
    if (!has_halo || !halo_lock || !led) return;
    xSemaphoreTake(halo_lock, portMAX_DELAY);
    peripherals_led_normalize(led, &halo_cfg);
    halo_epoch_ms = (uint32_t)(esp_timer_get_time() / 1000);
    xSemaphoreGive(halo_lock);
}
#endif

void peripherals_poll_sensors(lark_sensors_t *out)
{
    if (!out) return;
    battery_status_t bat = battery_status();
    uint16_t mv = bat.millivolts > UINT16_MAX ? UINT16_MAX : (uint16_t)bat.millivolts;
    *out = peripherals_pack_sensors(false, 0.0f, 0.0f, mv, peripherals_is_muted(), false);
}
