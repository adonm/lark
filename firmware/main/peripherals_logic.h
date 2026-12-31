#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#include "lark_fw_blood.h"
#include "proto.h"

static inline lark_sensors_t peripherals_pack_sensors(bool has_env, float temp_c, float humidity_pct,
                                                      uint16_t battery_mv, bool muted, bool has_imu)
{
    uint8_t raw[8] = { 0 };
    (void)lark_fw_peripherals_pack_sensors(has_env, temp_c, humidity_pct, battery_mv, muted, has_imu, raw, 8);
    lark_sensors_t out;
    memcpy(&out, raw, sizeof(out));
    return out;
}

static inline void peripherals_led_normalize(const lark_led_t *in, lark_led_t *out)
{
    if (!out) return;
    if (!in) {
        *out = (lark_led_t){ .mode = LARK_LED_OFF };
        return;
    }
    lark_led_t norm = *in;
    uint16_t res[2] = { 0, 0 };
    lark_fw_peripherals_led_normalize(norm.mode, norm.period_ms, res, 2);
    norm.mode = (uint8_t)res[0];
    norm.period_ms = res[1];
    *out = norm;
}
