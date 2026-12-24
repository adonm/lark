#include "power.h"

#include "bsp/display.h"
#include "bsp/esp_vocat.h"
#include "display.h"
#include "driver/gpio.h"
#include "driver/rtc_io.h"
#include "esp_log.h"
#include "esp_sleep.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "telemetry_logic.h"
#ifdef LARK_BLOOD_FW
#include "lark_fw_blood.h"
#endif

enum { GAUGE_ADDRESS = 0x55, VOLTAGE = 0x08, AVERAGE_CURRENT = 0x14, RELATIVE_SOC = 0x2c };
static const char *TAG = "power";
static battery_status_t status = { .pct = -1 };
static portMUX_TYPE status_lock = portMUX_INITIALIZER_UNLOCKED;

battery_status_t battery_status(void)
{
    portENTER_CRITICAL(&status_lock);
    battery_status_t copy = status;
    portEXIT_CRITICAL(&status_lock);
    return copy;
}

static bool read_word(i2c_master_dev_handle_t gauge, uint8_t reg, uint16_t *word)
{
    uint8_t bytes[2];
    if (i2c_master_transmit_receive(gauge, &reg, 1, bytes, sizeof(bytes), 40) != ESP_OK) {
        return false;
    }
    *word = ((uint16_t)bytes[1] << 8) | bytes[0];
    return true;
}

static void enter_low_battery_sleep(const battery_status_t *st)
{
    ESP_LOGW(TAG, "Battery critically low (%d%%, %u mV, not charging); entering deep sleep",
             st->pct, st->millivolts);
    display_set_brightness(0);
    bsp_display_backlight_off();
    esp_wifi_stop();
    // Allow painter to switch the panel off before cutting peripheral power rails.
    vTaskDelay(pdMS_TO_TICKS(100));
    gpio_set_level(BSP_POWER_AMP_IO, 0);
    bsp_feature_enable(BSP_FEATURE_SPEAKER, false);
    bsp_feature_enable(BSP_FEATURE_LCD, false);
    // Wake on BOOT button (GPIO0, active low) or USB plug-in / reset.
    if (esp_sleep_is_valid_wakeup_gpio(GPIO_NUM_0) && gpio_get_level(GPIO_NUM_0) == 1) {
        rtc_gpio_pullup_en(GPIO_NUM_0);
        rtc_gpio_pulldown_dis(GPIO_NUM_0);
        esp_sleep_enable_ext1_wakeup_io(1ULL << GPIO_NUM_0, ESP_EXT1_WAKEUP_ANY_LOW);
    }
    esp_deep_sleep_start();
}

#ifdef LARK_BLOOD_FW
void lark_esp_hal_power_enter_deep_sleep(int32_t pct, uint32_t mv)
{
    battery_status_t st = { .pct = (int)pct, .millivolts = (unsigned)mv, .charging = false };
    enter_low_battery_sleep(&st);
}
#endif

static void power_task(void *arg)
{
    i2c_master_bus_handle_t bus = bsp_i2c_get_handle();
    const i2c_device_config_t config = { .dev_addr_length = I2C_ADDR_BIT_LEN_7,
                                        .device_address = GAUGE_ADDRESS, .scl_speed_hz = 100000 };
    i2c_master_dev_handle_t gauge;
    if (!bus || i2c_master_bus_add_device(bus, &config, &gauge) != ESP_OK) {
        ESP_LOGW(TAG, "Battery gauge bus unavailable");
        vTaskDelete(NULL);
        return;
    }
    bool warned = false;
    uint32_t low_strikes = 0;
    for (;;) {
        uint16_t mv = 0, soc = 0, current = 0;
        bool read_ok = i2c_master_probe(bus, GAUGE_ADDRESS, 40) == ESP_OK &&
                       read_word(gauge, VOLTAGE, &mv) &&
                       read_word(gauge, AVERAGE_CURRENT, &current) &&
                       read_word(gauge, RELATIVE_SOC, &soc);
        battery_status_t next = { .pct = -1 };
#ifdef LARK_BLOOD_FW
        int32_t decoded[3] = { -1, 0, 0 };
        if (lark_fw_power_decode_gauge(read_ok, mv, soc, current, decoded, 3)) {
            next = (battery_status_t){
                .pct = (int)decoded[0],
                .millivolts = (unsigned)decoded[1],
                .charging = decoded[2] != 0,
            };
        }
#else
        if (read_ok && soc <= 100 && mv > 0 && mv < 6000) {
            next = (battery_status_t){ .pct = soc, .millivolts = mv, .charging = (int16_t)current > 0 };
        }
#endif
        portENTER_CRITICAL(&status_lock);
        status = next;
        portEXIT_CRITICAL(&status_lock);
#ifdef LARK_BLOOD_FW
        (void)lark_fw_power_step(&low_strikes, 1, (int32_t)next.pct, (uint32_t)next.millivolts, next.charging);
#else
        unsigned strikes_u = (unsigned)low_strikes;
        if (power_low_battery_update(&strikes_u, next.pct, next.millivolts, next.charging)) {
            enter_low_battery_sleep(&next);
        }
        low_strikes = (uint32_t)strikes_u;
#endif
        if (next.pct < 0 && !warned) {
            ESP_LOGW(TAG, "BQ27220 unavailable");
        }
        warned = next.pct < 0;
        vTaskDelay(pdMS_TO_TICKS(30000));
    }
}

esp_err_t power_start(void)
{
    esp_err_t err = bsp_i2c_init();
    if (err != ESP_OK) {
        return err;
    }
    return xTaskCreate(power_task, "power", 3072, NULL, 3, NULL) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}
