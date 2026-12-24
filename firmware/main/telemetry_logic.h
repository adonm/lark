#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#ifdef LARK_BLOOD_FW
#include "lark_fw_blood.h"
#endif

// Pure telemetry arithmetic, host-tested outside the ESP-IDF task APIs.

enum {
    TELEMETRY_STATUS_AWAKE_MS = 5000,
    TELEMETRY_STATUS_SLEEPING_MS = 15000,
    POWER_LOW_MV_THRESHOLD = 3350,
    POWER_LOW_PCT_THRESHOLD = 2,
    POWER_LOW_PCT_MV_CEILING = 3400,
    POWER_LOW_STRIKES_REQUIRED = 2,
};

// Busy percentage from idle-run-time deltas for every core. Rounds to the
// nearest percent and clamps to 0..100.
static inline unsigned telemetry_cpu_pct(uint64_t capacity_us, uint64_t idle_us)
{
#ifdef LARK_BLOOD_FW
    return (unsigned)lark_fw_telemetry_cpu_pct(capacity_us, idle_us);
#else
    if (!capacity_us || idle_us >= capacity_us) return 0;
    uint64_t pct = ((capacity_us - idle_us) * 100 + capacity_us / 2) / capacity_us;
    return pct > 100 ? 100 : (unsigned)pct;
#endif
}

// Maps an esp_reset_reason() value to a stable status string.
static inline const char *telemetry_reset_reason(int reason)
{
    static const char *const names[] = {
        [1] = "poweron", [3] = "sw", [4] = "panic", [5] = "int_wdt",
        [6] = "task_wdt", [7] = "wdt", [8] = "deepsleep", [9] = "brownout",
        [10] = "sdio", [11] = "usb", [12] = "jtag",
    };
    if (reason >= 0 && (size_t)reason < sizeof(names) / sizeof(names[0]) && names[reason]) {
        return names[reason];
    }
    return "other";
}

// Telemetry cadence: slower while the panel sleeps, well inside the edge's
// 75 s read deadline but cutting idle radio wakeups by three.
static inline int telemetry_status_interval_ms(bool sleeping)
{
#ifdef LARK_BLOOD_FW
    return (int)lark_fw_telemetry_status_interval_ms(sleeping);
#else
    return sleeping ? TELEMETRY_STATUS_SLEEPING_MS : TELEMETRY_STATUS_AWAKE_MS;
#endif
}

// Accumulates muted PCM gaps in whole milliseconds while a TTS stream plays.
typedef struct {
    int64_t gap_start_us;
    uint32_t total_ms;
} telemetry_gap_t;

static inline void telemetry_gap_close(telemetry_gap_t *gap, int64_t now_us)
{
    if (!gap) return;
#ifdef LARK_BLOOD_FW
    int64_t g[2] = { gap->gap_start_us, (int64_t)gap->total_ms };
    lark_fw_telemetry_gap_close(g, 2, now_us);
    gap->gap_start_us = g[0];
    gap->total_ms = (uint32_t)g[1];
#else
    if (!gap->gap_start_us) return;
    if (now_us > gap->gap_start_us) {
        gap->total_ms += (uint32_t)((now_us - gap->gap_start_us) / 1000);
    }
    gap->gap_start_us = 0;
#endif
}

// starving=true opens a gap; starving=false closes it and adds its duration.
static inline void telemetry_gap_update(telemetry_gap_t *gap, int64_t now_us, bool starving)
{
    if (!gap) return;
#ifdef LARK_BLOOD_FW
    int64_t g[2] = { gap->gap_start_us, (int64_t)gap->total_ms };
    lark_fw_telemetry_gap_update(g, 2, now_us, starving);
    gap->gap_start_us = g[0];
    gap->total_ms = (uint32_t)g[1];
#else
    if (!starving) {
        telemetry_gap_close(gap, now_us);
    } else if (!gap->gap_start_us) {
        gap->gap_start_us = now_us;
    }
#endif
}

// Tracks sustained critically low battery while discharging. Resets on charging
// or unavailable gauge (pct < 0); returns true once consecutive critical polls
// reach POWER_LOW_STRIKES_REQUIRED.
static inline bool power_low_battery_update(unsigned *strikes, int pct, unsigned mv, bool charging)
{
    if (!strikes) return false;
#ifdef LARK_BLOOD_FW
    uint32_t s = (uint32_t)(*strikes);
    bool trig = lark_fw_power_low_battery_update(&s, 1, (int32_t)pct, (uint32_t)mv, charging);
    *strikes = (unsigned)s;
    return trig;
#else
    bool critical = pct >= 0 && !charging &&
                    (mv < POWER_LOW_MV_THRESHOLD ||
                     (pct <= POWER_LOW_PCT_THRESHOLD && mv < POWER_LOW_PCT_MV_CEILING));
    if (!critical) {
        *strikes = 0;
        return false;
    }
    if (*strikes < POWER_LOW_STRIKES_REQUIRED) ++(*strikes);
    return *strikes >= POWER_LOW_STRIKES_REQUIRED;
#endif
}
