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
#include "lark_fw_blood.h"

enum { GAUGE_ADDRESS = 0x55, VOLTAGE = 0x08, AVERAGE_CURRENT = 0x14, RELATIVE_SOC = 0x2c };
static const char *TAG = "power";
static battery_status_t status = { .pct = -1 };
static portMUX_TYPE status_lock = portMUX_INITIALIZER_UNLOCKED;
static i2c_master_bus_handle_t gauge_bus;
static i2c_master_dev_handle_t gauge_dev;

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

bool lark_esp_hal_power_read_gauge(uint16_t *out, size_t len)
{
    if (!gauge_bus || !gauge_dev || !out || len < 3) return false;
    uint16_t mv = 0, soc = 0, current = 0;
    bool ok = i2c_master_probe(gauge_bus, GAUGE_ADDRESS, 40) == ESP_OK &&
              read_word(gauge_dev, VOLTAGE, &mv) &&
              read_word(gauge_dev, AVERAGE_CURRENT, &current) &&
              read_word(gauge_dev, RELATIVE_SOC, &soc);
    out[0] = mv;
    out[1] = soc;
    out[2] = current;
    return ok;
}

void lark_esp_hal_power_publish(int32_t pct, uint32_t mv, bool charging)
{
    battery_status_t prev;
    battery_status_t next = { .pct = (int)pct, .millivolts = (unsigned)mv, .charging = charging };
    portENTER_CRITICAL(&status_lock);
    prev = status;
    status = next;
    portEXIT_CRITICAL(&status_lock);
    if (pct >= 0 && (prev.pct < 0 || prev.charging != charging)) {
        display_on_power_source_change(charging);
    }
}

void lark_esp_hal_power_log_unavailable(void)
{
    ESP_LOGW(TAG, "BQ27220 unavailable");
}

void lark_esp_hal_power_enter_deep_sleep(int32_t pct, uint32_t mv)
{
    ESP_LOGW(TAG, "Battery critically low (%d%%, %u mV, not charging); entering deep sleep",
             (int)pct, (unsigned)mv);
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

static void power_task(void *arg)
{
    (void)arg;
    gauge_bus = bsp_i2c_get_handle();
    const i2c_device_config_t config = { .dev_addr_length = I2C_ADDR_BIT_LEN_7,
                                        .device_address = GAUGE_ADDRESS, .scl_speed_hz = 100000 };
    if (!gauge_bus || i2c_master_bus_add_device(gauge_bus, &config, &gauge_dev) != ESP_OK) {
        ESP_LOGW(TAG, "Battery gauge bus unavailable");
        vTaskDelete(NULL);
        return;
    }
    lark_fw_power_task_loop();
}

esp_err_t power_start(void)
{
    esp_err_t err = bsp_i2c_init();
    if (err != ESP_OK) {
        return err;
    }
    return xTaskCreate(power_task, "power", 3072, NULL, 3, NULL) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}
