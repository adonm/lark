#include "peripherals.h"
#include "peripherals_logic.h"

#include <limits.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>

#include "bsp/esp_vocat.h"
#include "display.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "iot_button.h"
#include "led_indicator.h"
#include "net_client.h"
#include "power.h"

static const char *TAG = "peripherals";
static atomic_uint hello_flags;

static led_indicator_handle_t led_handle;
static int led_active_effect = -1;
static SemaphoreHandle_t led_lock;
static button_handle_t vocat_buttons[BSP_BUTTON_NUM];

uint8_t peripherals_hello_flags(void)
{
    return (uint8_t)atomic_load(&hello_flags);
}

static bsp_led_effect_t map_led_effect(uint8_t mode)
{
    switch (mode) {
    case LARK_LED_ON:         return BSP_LED_ON;
    case LARK_LED_BLINK_SLOW: return BSP_LED_BLINK_SLOW;
    case LARK_LED_BLINK_FAST: return BSP_LED_BLINK_FAST;
    case LARK_LED_PULSE:      return BSP_LED_BLINK_SLOW;
    default:                  return BSP_LED_OFF;
    }
}

static void on_vocat_btn_click(void *btn_handle, void *usr_data)
{
    (void)btn_handle;
    uint8_t id = (uint8_t)(uintptr_t)usr_data;
    display_wake();
    net_client_input(LARK_INPUT_BUTTON_CLICK, id, 1);
}

static void on_vocat_btn_long(void *btn_handle, void *usr_data)
{
    (void)btn_handle;
    uint8_t id = (uint8_t)(uintptr_t)usr_data;
    display_wake();
    net_client_input(LARK_INPUT_BUTTON_LONG, id, 1);
}

esp_err_t peripherals_start(void)
{
    uint8_t flags = 0;

    led_lock = xSemaphoreCreateMutex();
    if (led_lock) {
        led_indicator_handle_t leds[BSP_LED_NUM] = { 0 };
        int led_cnt = 0;
        esp_err_t led_err = bsp_led_indicator_create(leds, &led_cnt, BSP_LED_NUM);
        if (led_err == ESP_OK && led_cnt >= 1 && leds[BSP_LED_1] != NULL) {
            led_handle = leds[BSP_LED_1];
            if (led_indicator_start(led_handle, BSP_LED_OFF) == ESP_OK) {
                led_active_effect = BSP_LED_OFF;
            }
            flags |= LARK_HELLO_LED;
        } else {
            ESP_LOGW(TAG, "LED unavailable: %s", esp_err_to_name(led_err));
        }
    }

    int btn_cnt = 0;
    esp_err_t btn_err = bsp_iot_button_create(vocat_buttons, &btn_cnt, BSP_BUTTON_NUM);
    if (btn_err == ESP_OK && btn_cnt > 0) {
        int registered = 0;
        for (int i = 0; i < btn_cnt && i < BSP_BUTTON_NUM; ++i) {
            if (!vocat_buttons[i]) continue;
            esp_err_t c_err = iot_button_register_cb(vocat_buttons[i], BUTTON_SINGLE_CLICK, NULL,
                                                     on_vocat_btn_click, (void *)(uintptr_t)i);
            esp_err_t l_err = iot_button_register_cb(vocat_buttons[i], BUTTON_LONG_PRESS_START, NULL,
                                                     on_vocat_btn_long, (void *)(uintptr_t)i);
            if (c_err == ESP_OK && l_err == ESP_OK) ++registered;
        }
        if (registered > 0) {
            flags |= LARK_HELLO_BUTTONS;
        } else {
            ESP_LOGW(TAG, "Button callback registration failed");
        }
    } else {
        ESP_LOGW(TAG, "Buttons unavailable: %s", esp_err_to_name(btn_err));
    }

    atomic_store(&hello_flags, flags);
    ESP_LOGI(TAG, "VoCat peripherals initialized (flags=0x%02x)", flags);
    return ESP_OK;
}

void peripherals_set_led(const lark_led_t *led)
{
    if (!led_handle || !led_lock || !led) return;
    lark_led_t norm;
    peripherals_led_normalize(led, &norm);
    int next = (int)map_led_effect(norm.mode);

    xSemaphoreTake(led_lock, portMAX_DELAY);
    if (next != led_active_effect) {
        if (led_active_effect >= 0) {
            led_indicator_stop(led_handle, led_active_effect);
        }
        if (led_indicator_start(led_handle, next) == ESP_OK) {
            led_active_effect = next;
        } else {
            led_active_effect = -1;
        }
    }
    xSemaphoreGive(led_lock);
}

void peripherals_poll_sensors(lark_sensors_t *out)
{
    if (!out) return;
    battery_status_t bat = battery_status();
    uint16_t mv = bat.millivolts > UINT16_MAX ? UINT16_MAX : (uint16_t)bat.millivolts;
    *out = peripherals_pack_sensors(false, 0.0f, 0.0f, mv, false, false);
}
