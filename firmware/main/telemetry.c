#include "telemetry.h"

#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lark_fw_blood.h"

struct telemetry_io telemetry_io;
static portMUX_TYPE cpu_lock = portMUX_INITIALIZER_UNLOCKED;

static unsigned sample_cpu(uint64_t *uptime_us)
{
    static uint64_t sampled_us, idle_us;
    static unsigned cpu_pct;
    static bool sampling;
    uint64_t now = (uint64_t)esp_timer_get_time(), prev_sampled = 0, prev_idle = 0;
    bool due = false;

    portENTER_CRITICAL(&cpu_lock);
    unsigned result = cpu_pct;
    if (lark_fw_telemetry_cpu_sample_due(now, sampled_us, sampling)) {
        due = sampling = true;
        prev_sampled = sampled_us;
        prev_idle = idle_us;
        sampled_us = now;
    }
    portEXIT_CRITICAL(&cpu_lock);

    if (due) {
        uint64_t idle = 0;
        for (int core = 0; core < configNUMBER_OF_CORES; ++core) {
            idle += ulTaskGetIdleRunTimeCounterForCore(core);
        }
        result = lark_fw_telemetry_cpu_finish_sample(now, prev_sampled, prev_idle, idle,
                                                     (uint32_t)configNUMBER_OF_CORES);
        portENTER_CRITICAL(&cpu_lock);
        idle_us = idle;
        cpu_pct = result;
        sampling = false;
        portEXIT_CRITICAL(&cpu_lock);
    }
    *uptime_us = now;
    return result;
}

#define TELEMETRY_LOAD(name, type, atype, fmt) \
    .name = (type)atomic_load_explicit(&telemetry_io.name, memory_order_relaxed),

telemetry_t telemetry_read(void)
{
    uint64_t uptime_us;
    unsigned cpu = sample_cpu(&uptime_us);
    wifi_ap_record_t ap;
    bool has_ap = esp_wifi_sta_get_ap_info(&ap) == ESP_OK;
    telemetry_t out = {
        .free_heap = heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
        .min_free_heap = heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL),
        .free_psram = heap_caps_get_free_size(MALLOC_CAP_SPIRAM),
        .uptime_s = uptime_us / 1000000,
        .wifi_rssi = has_ap ? ap.rssi : 0,
        .wifi_channel = has_ap ? ap.primary : 0,
        .cpu_pct = cpu,
        TELEMETRY_IO_FIELDS(TELEMETRY_LOAD)
    };
    (void)lark_fw_telemetry_format_bssid(has_ap, ap.bssid, sizeof(ap.bssid),
                                         (uint8_t *)out.wifi_bssid, sizeof(out.wifi_bssid));
    return out;
}
