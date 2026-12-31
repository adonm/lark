#include "power.h"

#include "board.h"
#include "display.h"
#include "driver/gpio.h"
#include "driver/rtc_io.h"
#include "esp_log.h"
#include "esp_sleep.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lark_fw_blood.h"

static const char *TAG = "power";
static battery_status_t status = { .pct = -1 };
static portMUX_TYPE status_lock = portMUX_INITIALIZER_UNLOCKED;

#if BOARD_HAS_BQ27220
enum { GAUGE_ADDRESS = 0x55, REG_VOLTAGE = 0x08, REG_AVG_CURRENT = 0x14, REG_SOC = 0x2c };
static i2c_master_bus_handle_t gauge_bus;
static i2c_master_dev_handle_t gauge_dev;
#endif

battery_status_t battery_status(void)
{
    portENTER_CRITICAL(&status_lock);
    battery_status_t copy = status;
    portEXIT_CRITICAL(&status_lock);
    return copy;
}

bool lark_esp_hal_power_read_gauge(uint16_t *out, size_t len)
{
#if BOARD_HAS_BQ27220
    if (!gauge_bus || !gauge_dev || !out || len < 3) return false;
    static const uint8_t regs[3] = { REG_VOLTAGE, REG_SOC, REG_AVG_CURRENT };
    uint8_t raw[6] = { 0 };
    bool ok = i2c_master_probe(gauge_bus, GAUGE_ADDRESS, 40) == ESP_OK;
    for (int i = 0; ok && i < 3; ++i) {
        ok = i2c_master_transmit_receive(gauge_dev, &regs[i], 1, &raw[i * 2], 2, 40) == ESP_OK;
    }
    int32_t dec[3] = { -1, 0, 0 };
    if (!lark_fw_power_decode_gauge_bytes(ok, raw, sizeof(raw), dec, 3)) return false;
    out[0] = (uint16_t)dec[1];
    out[1] = (uint16_t)dec[0];
    out[2] = (uint16_t)((uint16_t)raw[4] | ((uint16_t)raw[5] << 8));
    return true;
#else
    (void)out;
    (void)len;
    return false;
#endif
}

void lark_esp_hal_power_publish(int32_t pct, uint32_t mv, bool charging)
{
    battery_status_t prev;
    battery_status_t next = { .pct = (int)pct, .millivolts = (unsigned)mv, .charging = charging };
    portENTER_CRITICAL(&status_lock);
    prev = status;
    status = next;
    portEXIT_CRITICAL(&status_lock);
    if (lark_fw_power_source_changed(prev.pct, prev.charging, pct, charging)) {
        display_on_power_source_change(charging);
    }
}

void lark_esp_hal_power_log_unavailable(void) { ESP_LOGW(TAG, "BQ27220 unavailable"); }

void lark_esp_hal_power_enter_deep_sleep(int32_t pct, uint32_t mv)
{
    ESP_LOGW(TAG, "Battery critically low (%d%%, %u mV); entering deep sleep", (int)pct, (unsigned)mv);
    display_set_brightness(0);
    bsp_display_backlight_off();
    esp_wifi_stop();
    vTaskDelay(pdMS_TO_TICKS(100));
    gpio_set_level(BSP_POWER_AMP_IO, 0);
    bsp_feature_enable(BSP_FEATURE_SPEAKER, false);
    bsp_feature_enable(BSP_FEATURE_LCD, false);
    if (lark_fw_power_wake_pin_ok(esp_sleep_is_valid_wakeup_gpio(GPIO_NUM_0), gpio_get_level(GPIO_NUM_0))) {
        rtc_gpio_pullup_en(GPIO_NUM_0);
        rtc_gpio_pulldown_dis(GPIO_NUM_0);
        esp_sleep_enable_ext1_wakeup_io(1ULL << GPIO_NUM_0, ESP_EXT1_WAKEUP_ANY_LOW);
    }
    esp_deep_sleep_start();
}

#if BOARD_HAS_BQ27220
static void power_task(void *arg)
{
    (void)arg;
    gauge_bus = bsp_i2c_get_handle();
    const i2c_device_config_t cfg = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7, .device_address = GAUGE_ADDRESS, .scl_speed_hz = 100000,
    };
    if (!gauge_bus || i2c_master_bus_add_device(gauge_bus, &cfg, &gauge_dev) != ESP_OK) {
        ESP_LOGW(TAG, "Battery gauge bus unavailable");
        vTaskDelete(NULL);
        return;
    }
    lark_fw_power_task_loop();
}
#endif

esp_err_t power_start(void)
{
    esp_err_t err = bsp_i2c_init();
    if (err != ESP_OK) return err;
#if BOARD_HAS_BQ27220
    return xTaskCreate(power_task, "power", 3072, NULL, 3, NULL) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
#else
    return ESP_OK;
#endif
}
