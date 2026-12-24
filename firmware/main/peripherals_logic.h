#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "lark_fw_blood.h"
#include "proto.h"

enum {
    PERIPHERALS_IMU_SHAKE_COOLDOWN_MS = 1200,
    PERIPHERALS_IMU_FLIP_DEBOUNCE = 4,
    PERIPHERALS_LED_PERIOD_MIN_MS = 100,
    PERIPHERALS_LED_PERIOD_MAX_MS = 10000,
    PERIPHERALS_LED_DEFAULT_SLOW_MS = 1000,
    PERIPHERALS_LED_DEFAULT_FAST_MS = 500,
    PERIPHERALS_LED_DEFAULT_PULSE_MS = 1200,
};

typedef struct {
    bool shake_seen;
    uint32_t last_shake_ms;
    bool flip_settled;
    uint8_t face_down;
    uint8_t cand_face_down;
    uint8_t cand_count;
} peripherals_imu_state_t;

static inline bool peripherals_imu_update(peripherals_imu_state_t *st, float ax_g, float ay_g, float az_g,
                                          uint32_t now_ms, lark_input_t *out_ev)
{
    if (!st || !out_ev) return false;
    uint32_t s[6] = {
        st->shake_seen ? 1u : 0u, st->last_shake_ms,
        st->flip_settled ? 1u : 0u, st->face_down,
        st->cand_face_down, st->cand_count,
    };
    uint8_t ev[3] = { 0, 0, 0 };
    bool fired = lark_fw_peripherals_imu_update(s, 6, ax_g, ay_g, az_g, now_ms, ev, 3);
    st->shake_seen = s[0] != 0;
    st->last_shake_ms = s[1];
    st->flip_settled = s[2] != 0;
    st->face_down = (uint8_t)s[3];
    st->cand_face_down = (uint8_t)s[4];
    st->cand_count = (uint8_t)s[5];
    if (fired) {
        *out_ev = (lark_input_t){ .kind = ev[0], .id = ev[1], .value = ev[2] };
    }
    return fired;
}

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
