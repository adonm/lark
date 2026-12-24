#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "lark_fw_blood.h"

enum {
    TELEMETRY_STATUS_AWAKE_MS = 5000,
    TELEMETRY_STATUS_SLEEPING_MS = 15000,
    POWER_LOW_MV_THRESHOLD = 3350,
    POWER_LOW_PCT_THRESHOLD = 2,
    POWER_LOW_PCT_MV_CEILING = 3400,
    POWER_LOW_STRIKES_REQUIRED = 2,
};

static inline unsigned telemetry_cpu_pct(uint64_t capacity_us, uint64_t idle_us)
{
    return (unsigned)lark_fw_telemetry_cpu_pct(capacity_us, idle_us);
}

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

static inline int telemetry_status_interval_ms(bool sleeping)
{
    return (int)lark_fw_telemetry_status_interval_ms(sleeping);
}

typedef struct {
    int64_t gap_start_us;
    uint32_t total_ms;
} telemetry_gap_t;

static inline void telemetry_gap_close(telemetry_gap_t *gap, int64_t now_us)
{
    if (!gap) return;
    int64_t g[2] = { gap->gap_start_us, (int64_t)gap->total_ms };
    lark_fw_telemetry_gap_close(g, 2, now_us);
    gap->gap_start_us = g[0];
    gap->total_ms = (uint32_t)g[1];
}

static inline void telemetry_gap_update(telemetry_gap_t *gap, int64_t now_us, bool starving)
{
    if (!gap) return;
    int64_t g[2] = { gap->gap_start_us, (int64_t)gap->total_ms };
    lark_fw_telemetry_gap_update(g, 2, now_us, starving);
    gap->gap_start_us = g[0];
    gap->total_ms = (uint32_t)g[1];
}

static inline bool power_low_battery_update(unsigned *strikes, int pct, unsigned mv, bool charging)
{
    if (!strikes) return false;
    uint32_t s = (uint32_t)(*strikes);
    bool trig = lark_fw_power_low_battery_update(&s, 1, (int32_t)pct, (uint32_t)mv, charging);
    *strikes = (unsigned)s;
    return trig;
}
