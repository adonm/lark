#include "telemetry.h"

#include <stdio.h>

#include "telemetry_logic.h"

#include "esp_heap_caps.h"
#include "esp_mac.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static portMUX_TYPE cpu_lock = portMUX_INITIALIZER_UNLOCKED;
static uint64_t sampled_us, idle_us;
static unsigned cpu_pct;
static bool sampling;
struct telemetry_io telemetry_io;

static unsigned sample_cpu(uint64_t *uptime_us)
{
    uint64_t now = esp_timer_get_time();
    uint64_t previous_sampled = 0, previous_idle = 0;
    bool due = false;
    unsigned result = 0;
    portENTER_CRITICAL(&cpu_lock);
    result = cpu_pct;
    // Share a five-second minimum sample window between HTTP and edge readers;
    // one reader computes while the other returns the last value.
    if (!sampling && (!sampled_us || now - sampled_us >= 5000000)) {
        due = true;
        sampling = true;
        previous_sampled = sampled_us;
        previous_idle = idle_us;
        sampled_us = now;
    }
    portEXIT_CRITICAL(&cpu_lock);

    if (due) {
        // Idle-run-time counters are sampled outside the lock, where they
        // cannot block an ISR or another status reader.
        uint64_t idle = 0;
        for (int core = 0; core < configNUMBER_OF_CORES; ++core) {
            idle += ulTaskGetIdleRunTimeCounterForCore(core);
        }
        uint64_t idle_delta = idle >= previous_idle ? idle - previous_idle : 0;
        result = telemetry_cpu_pct((now - previous_sampled) * configNUMBER_OF_CORES, idle_delta);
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
    if (has_ap) {
        snprintf(out.wifi_bssid, sizeof(out.wifi_bssid), MACSTR, MAC2STR(ap.bssid));
    } else {
        out.wifi_bssid[0] = '\0';
    }
    return out;
}
