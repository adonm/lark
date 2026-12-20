#include "peripherals.h"
#include "peripherals_logic.h"

#include <limits.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>

#include "display.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "net_client.h"

static const char *TAG = "peripherals";
static atomic_uint hello_flags;

uint8_t peripherals_hello_flags(void)
{
    return (uint8_t)atomic_load(&hello_flags);
}

#ifndef LARK_BOX3

#include "bsp/esp_vocat.h"
#include "iot_button.h"
#include "led_indicator.h"
#include "power.h"

static led_indicator_handle_t led_handle;
static int led_active_effect = -1;
static SemaphoreHandle_t led_lock;
static button_handle_t vocat_buttons[BSP_BUTTON_NUM];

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

#else // LARK_BOX3

#include "bsp/esp-box-3.h"
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "esp_timer.h"
#include "icm42670.h"

enum {
    BOX3_POLL_MS = 20,
    BOX3_DEBOUNCE_TICKS = 2,      // 40 ms
    BOX3_LONG_PRESS_MS = 700,
    BOX3_IMU_EVERY_TICKS = 3,     // 60 ms
    BOX3_ENV_EVERY_TICKS = 250,   // 5000 ms
    BOX3_ENV_MEAS_TICKS = 5,      // 100 ms conversion time
    BOX3_AHT30_ADDR = 0x38,
    BOX3_I2C_TIMEOUT_MS = 50,
    BOX3_ENV_MAX_FAILS = 3,
};

static portMUX_TYPE sensor_lock = portMUX_INITIALIZER_UNLOCKED;
static bool has_config_btn;
static bool has_mute_switch;
static bool has_imu;
static atomic_bool hw_muted;
static icm42670_handle_t imu_handle;
static i2c_master_dev_handle_t aht30_dev;
static bool env_valid;
static float env_temp_c;
static float env_humidity_pct;

static uint32_t now_ms(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

static uint8_t aht30_crc8(const uint8_t *data, size_t len)
{
    uint8_t crc = 0xFF;
    for (size_t i = 0; i < len; ++i) {
        crc ^= data[i];
        for (int b = 0; b < 8; ++b) {
            crc = (crc & 0x80) ? (uint8_t)((crc << 1) ^ 0x31) : (uint8_t)(crc << 1);
        }
    }
    return crc;
}

static esp_err_t aht30_trigger(i2c_master_dev_handle_t dev)
{
    static const uint8_t cmd[3] = { 0xAC, 0x33, 0x00 };
    return i2c_master_transmit(dev, cmd, sizeof(cmd), BOX3_I2C_TIMEOUT_MS);
}

static esp_err_t aht30_read_result(i2c_master_dev_handle_t dev, float *temp_c, float *humidity_pct)
{
    uint8_t buf[7];
    esp_err_t err = i2c_master_receive(dev, buf, sizeof(buf), BOX3_I2C_TIMEOUT_MS);
    if (err != ESP_OK) return err;
    if (buf[0] & 0x80) return ESP_ERR_NOT_FINISHED;
    if (aht30_crc8(buf, 6) != buf[6]) return ESP_ERR_INVALID_CRC;

    uint32_t raw_h = ((uint32_t)buf[1] << 12) | ((uint32_t)buf[2] << 4) | (uint32_t)(buf[3] >> 4);
    uint32_t raw_t = (((uint32_t)buf[3] & 0x0Fu) << 16) | ((uint32_t)buf[4] << 8) | (uint32_t)buf[5];
    *humidity_pct = (float)raw_h * 100.0f / (float)(1u << 20);
    *temp_c = (float)raw_t * 200.0f / (float)(1u << 20) - 50.0f;
    return ESP_OK;
}

static void init_imu(uint8_t *flags)
{
    i2c_master_bus_handle_t bus = bsp_i2c_get_handle();
    if (!bus || i2c_master_probe(bus, ICM42670_I2C_ADDRESS, 40) != ESP_OK) {
        ESP_LOGW(TAG, "ICM-42670 not found on I2C bus");
        return;
    }
    icm42670_handle_t h = NULL;
    esp_err_t err = icm42670_create(bus, ICM42670_I2C_ADDRESS, &h);
    if (err != ESP_OK || !h) {
        ESP_LOGW(TAG, "ICM-42670 create failed: %s", esp_err_to_name(err));
        return;
    }
    const icm42670_cfg_t cfg = {
        .acce_fs = ACCE_FS_8G,
        .acce_odr = ACCE_ODR_50HZ,
        .gyro_fs = GYRO_FS_2000DPS,
        .gyro_odr = GYRO_ODR_50HZ,
    };
    if (icm42670_config(h, &cfg) != ESP_OK ||
        icm42670_acce_set_pwr(h, ACCE_PWR_LOWNOISE) != ESP_OK) {
        ESP_LOGW(TAG, "ICM-42670 configuration failed");
        icm42670_delete(h);
        return;
    }
    imu_handle = h;
    has_imu = true;
    *flags |= LARK_HELLO_IMU;
}

static void init_dock_env(uint8_t *flags)
{
#if BSP_I2C_NUM == 1
    const i2c_port_num_t dock_port = I2C_NUM_0;
#else
    const i2c_port_num_t dock_port = I2C_NUM_1;
#endif
    i2c_master_bus_handle_t dock_bus = NULL;
    if (i2c_master_get_bus_handle(dock_port, &dock_bus) != ESP_OK || !dock_bus) return;
    if (i2c_master_probe(dock_bus, BOX3_AHT30_ADDR, 40) != ESP_OK) return;

    const i2c_device_config_t dev_cfg = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = BOX3_AHT30_ADDR,
        .scl_speed_hz = 100000,
    };
    i2c_master_dev_handle_t dev = NULL;
    if (i2c_master_bus_add_device(dock_bus, &dev_cfg, &dev) != ESP_OK || !dev) return;

    float t = 0.0f, h = 0.0f;
    bool ok = false;
    if (aht30_trigger(dev) == ESP_OK) {
        vTaskDelay(pdMS_TO_TICKS(90));
        ok = (aht30_read_result(dev, &t, &h) == ESP_OK);
    }
    if (!ok) {
        i2c_master_bus_rm_device(dev);
        return;
    }

    portENTER_CRITICAL(&sensor_lock);
    env_temp_c = t;
    env_humidity_pct = h;
    env_valid = true;
    portEXIT_CRITICAL(&sensor_lock);
    aht30_dev = dev;
    *flags |= LARK_HELLO_ENV_SENSOR;
    ESP_LOGI(TAG, "Dock AHT30 ready (%.2f C, %.1f%%)", (double)t, (double)h);
}

static void peripherals_task(void *arg)
{
    (void)arg;
    bool btn_debounced = has_config_btn ? (gpio_get_level(BSP_BUTTON_CONFIG_IO) == 0) : false;
    unsigned btn_debounce = 0;
    uint32_t btn_press_ms = now_ms();
    bool btn_long_sent = btn_debounced;

    bool mute_debounced = atomic_load(&hw_muted);
    unsigned mute_debounce = 0;

    peripherals_imu_state_t imu_state = { 0 };
    unsigned imu_ticks = 0;
    unsigned env_ticks = 0;
    bool env_measuring = false;
    unsigned env_meas_ticks = 0;
    unsigned env_fails = 0;

    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(BOX3_POLL_MS));
        uint32_t t_ms = now_ms();

        if (has_config_btn) {
            bool raw_pressed = (gpio_get_level(BSP_BUTTON_CONFIG_IO) == 0);
            if (raw_pressed != btn_debounced) {
                if (++btn_debounce >= BOX3_DEBOUNCE_TICKS) {
                    btn_debounced = raw_pressed;
                    btn_debounce = 0;
                    if (btn_debounced) {
                        btn_press_ms = t_ms;
                        btn_long_sent = false;
                        display_wake();
                    } else if (!btn_long_sent) {
                        display_wake();
                        net_client_input(LARK_INPUT_BUTTON_CLICK, 0, 1);
                    }
                }
            } else {
                btn_debounce = 0;
                if (btn_debounced && !btn_long_sent &&
                    (uint32_t)(t_ms - btn_press_ms) >= BOX3_LONG_PRESS_MS) {
                    btn_long_sent = true;
                    display_wake();
                    net_client_input(LARK_INPUT_BUTTON_LONG, 0, 1);
                }
            }
        }

        if (has_mute_switch) {
            // BSP_MUTE_STATUS (GPIO1) is active-low: 0 = muted, 1 = unmuted.
            bool raw_muted = (gpio_get_level(BSP_MUTE_STATUS) == 0);
            if (raw_muted != mute_debounced) {
                if (++mute_debounce >= BOX3_DEBOUNCE_TICKS) {
                    mute_debounced = raw_muted;
                    mute_debounce = 0;
                    atomic_store(&hw_muted, mute_debounced);
                    net_client_input(LARK_INPUT_MUTE_CHANGED, 0, mute_debounced ? 1 : 0);
                    net_client_sensors_dirty();
                }
            } else {
                mute_debounce = 0;
            }
        }

        if (imu_handle && ++imu_ticks >= BOX3_IMU_EVERY_TICKS) {
            imu_ticks = 0;
            icm42670_value_t acce;
            if (icm42670_get_acce_value(imu_handle, &acce) == ESP_OK) {
                lark_input_t ev;
                if (peripherals_imu_update(&imu_state, acce.x, acce.y, acce.z, t_ms, &ev)) {
                    if (ev.kind == LARK_INPUT_IMU_SHAKE) display_wake();
                    net_client_input(ev.kind, ev.id, ev.value);
                }
            }
        }

        if (aht30_dev) {
            if (!env_measuring) {
                if (++env_ticks >= BOX3_ENV_EVERY_TICKS) {
                    env_ticks = 0;
                    if (aht30_trigger(aht30_dev) == ESP_OK) {
                        env_measuring = true;
                        env_meas_ticks = 0;
                    } else if (++env_fails >= BOX3_ENV_MAX_FAILS) {
                        portENTER_CRITICAL(&sensor_lock);
                        env_valid = false;
                        portEXIT_CRITICAL(&sensor_lock);
                    }
                }
            } else if (++env_meas_ticks >= BOX3_ENV_MEAS_TICKS) {
                env_measuring = false;
                float t = 0.0f, h = 0.0f;
                if (aht30_read_result(aht30_dev, &t, &h) == ESP_OK) {
                    env_fails = 0;
                    portENTER_CRITICAL(&sensor_lock);
                    env_temp_c = t;
                    env_humidity_pct = h;
                    env_valid = true;
                    portEXIT_CRITICAL(&sensor_lock);
                } else if (++env_fails >= BOX3_ENV_MAX_FAILS) {
                    portENTER_CRITICAL(&sensor_lock);
                    env_valid = false;
                    portEXIT_CRITICAL(&sensor_lock);
                }
            }
        }
    }
}

esp_err_t peripherals_start(void)
{
    uint8_t flags = 0;

    // Configure GPIO buttons directly rather than bsp_iot_button_create(), because
    // BSP_BUTTON_MAIN dereferences the BSP's internal touch handle (NULL here).
    const gpio_config_t cfg_btn = {
        .pin_bit_mask = 1ULL << BSP_BUTTON_CONFIG_IO,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    if (gpio_config(&cfg_btn) == ESP_OK) {
        has_config_btn = true;
        flags |= LARK_HELLO_BUTTONS;
    }

    const gpio_config_t mute_io = {
        .pin_bit_mask = 1ULL << BSP_MUTE_STATUS,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    if (gpio_config(&mute_io) == ESP_OK) {
        has_mute_switch = true;
        atomic_store(&hw_muted, gpio_get_level(BSP_MUTE_STATUS) == 0);
        flags |= LARK_HELLO_MUTE_SWITCH;
    }

    if (bsp_i2c_init() == ESP_OK) {
        init_imu(&flags);
        init_dock_env(&flags);
    }

    atomic_store(&hello_flags, flags);
    if (xTaskCreate(peripherals_task, "peripherals", 4096, NULL, 3, NULL) != pdPASS) {
        ESP_LOGW(TAG, "Failed to create peripherals task");
        return ESP_ERR_NO_MEM;
    }
    ESP_LOGI(TAG, "BOX-3 peripherals initialized (flags=0x%02x, muted=%u)",
             flags, atomic_load(&hw_muted) ? 1u : 0u);
    return ESP_OK;
}

void peripherals_set_led(const lark_led_t *led)
{
    (void)led;
}

void peripherals_poll_sensors(lark_sensors_t *out)
{
    if (!out) return;
    bool env_ok;
    float t, h;
    portENTER_CRITICAL(&sensor_lock);
    env_ok = env_valid;
    t = env_temp_c;
    h = env_humidity_pct;
    portEXIT_CRITICAL(&sensor_lock);
    *out = peripherals_pack_sensors(env_ok, t, h, 0, atomic_load(&hw_muted), has_imu);
}

#endif // LARK_BOX3
