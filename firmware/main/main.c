#include "audio.h"
#include "display.h"
#include "media.h"
#include "ota_server.h"
#include "peripherals.h"
#include "power.h"
#include "wifi.h"
#include "net_client.h"

#include "esp_log.h"
#include "esp_pm.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs_flash.h"
#include "sdkconfig.h"

#ifdef LARK_BLOOD_FW
#include "lark_fw_blood.h"
#endif

static const char *TAG = "lark";

static void on_wifi(bool online)
{
    if (online) display_sync_power_save();
    net_client_network_changed(online);
}

#ifdef LARK_BLOOD_FW
int64_t lark_esp_hal_uptime_us(void)
{
    return esp_timer_get_time();
}

void lark_esp_hal_log_boot(uint32_t major, uint32_t minor, uint32_t patch, uint32_t uptime_ms)
{
    ESP_LOGI(TAG, "Native Blood runtime v%u.%u.%u online on Xtensa LX7 (boot %u ms)",
             (unsigned)major, (unsigned)minor, (unsigned)patch, (unsigned)uptime_ms);
}

void lark_esp_hal_delay_ms(uint32_t ms)
{
    vTaskDelay(pdMS_TO_TICKS(ms));
}

void lark_esp_hal_restart(void)
{
    esp_restart();
}

void lark_esp_hal_init_nvs_and_pm(void)
{
    esp_err_t nvs = nvs_flash_init();
    if (nvs == ESP_ERR_NVS_NO_FREE_PAGES || nvs == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        nvs = nvs_flash_init();
    }
    ESP_ERROR_CHECK(nvs);
#if CONFIG_PM_ENABLE
    const esp_pm_config_t pm = {
        .max_freq_mhz = 240,
        .min_freq_mhz = 80,
        .light_sleep_enable = false,
    };
    esp_err_t pm_err = esp_pm_configure(&pm);
    if (pm_err != ESP_OK) ESP_LOGW(TAG, "PM configure: %s", esp_err_to_name(pm_err));
#endif
}

void lark_esp_hal_init_wifi_identity(void)
{
    ESP_ERROR_CHECK(wifi_init_identity());
}

void lark_esp_hal_init_audio_and_media(void)
{
    ESP_ERROR_CHECK(media_init(audio_init() == ESP_OK));
}

void lark_esp_hal_init_display(void)
{
    ESP_ERROR_CHECK(display_init());
}

void lark_esp_hal_start_power_and_peripherals(void)
{
    if (power_start() != ESP_OK) ESP_LOGW(TAG, "Battery monitor unavailable");
    if (peripherals_start() != ESP_OK) ESP_LOGW(TAG, "Peripherals unavailable");
}

void lark_esp_hal_start_net_wifi_ota(void)
{
    esp_err_t net = net_client_init();
    if (net != ESP_OK) ESP_LOGW(TAG, "Edge client unavailable: %s", esp_err_to_name(net));
    ESP_ERROR_CHECK(wifi_start(on_wifi));
    ESP_ERROR_CHECK(ota_server_start());
}

void lark_esp_hal_log_ready(void)
{
    ESP_LOGI(TAG, "%s ready", device_id);
}
#endif

void app_main(void)
{
#ifdef LARK_BLOOD_FW
    lark_fw_app_boot();
#else
    int64_t boot_us = esp_timer_get_time();
    esp_err_t nvs = nvs_flash_init();
    if (nvs == ESP_ERR_NVS_NO_FREE_PAGES || nvs == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        nvs = nvs_flash_init();
    }
    ESP_ERROR_CHECK(nvs);
#if CONFIG_PM_ENABLE
    const esp_pm_config_t pm = {
        .max_freq_mhz = 240,
        .min_freq_mhz = 80,
        .light_sleep_enable = false,
    };
    esp_err_t pm_err = esp_pm_configure(&pm);
    if (pm_err != ESP_OK) ESP_LOGW(TAG, "PM configure: %s", esp_err_to_name(pm_err));
#endif
    ESP_ERROR_CHECK(wifi_init_identity());
    ESP_ERROR_CHECK(media_init(audio_init() == ESP_OK));
    ESP_ERROR_CHECK(display_init());
    if (power_start() != ESP_OK) ESP_LOGW(TAG, "Battery monitor unavailable");
    if (peripherals_start() != ESP_OK) ESP_LOGW(TAG, "Peripherals unavailable");
    esp_err_t net = net_client_init();
    if (net != ESP_OK) ESP_LOGW(TAG, "Edge client unavailable: %s", esp_err_to_name(net));
    ESP_ERROR_CHECK(wifi_start(on_wifi));
    ESP_ERROR_CHECK(ota_server_start());
    ota_check_boot(boot_us);
    ESP_LOGI(TAG, "%s ready", device_id);
#endif
}
