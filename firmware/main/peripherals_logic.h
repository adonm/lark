#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "proto.h"
#ifdef LARK_BLOOD_FW
#include "lark_fw_blood.h"
#endif

// Pure host-testable peripheral signal processing and wire packing (no ESP-IDF or libm deps).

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
    uint8_t face_down;      // 0 = face-up, 1 = face-down (valid once flip_settled)
    uint8_t cand_face_down; // candidate orientation being debounced
    uint8_t cand_count;     // consecutive samples matching cand_face_down
} peripherals_imu_state_t;

static inline bool peripherals_isfinitef(float x)
{
    return (x == x) && ((x - x) == 0.0f);
}

static inline float peripherals_fabsf(float x)
{
    return x < 0.0f ? -x : x;
}

static inline float peripherals_sqrtf(float x)
{
    if (!(x > 0.0f) || !peripherals_isfinitef(x)) return 0.0f;
    uint32_t bits = 0;
    memcpy(&bits, &x, sizeof(bits));
    // Halve the biased exponent for an initial estimate across all normal floats.
    bits = (bits >> 1) + 0x1fc00000u;
    float g = 0.0f;
    memcpy(&g, &bits, sizeof(g));
    for (int i = 0; i < 6; ++i) {
        g = 0.5f * (g + x / g);
    }
    return g;
}

static inline bool peripherals_imu_update(peripherals_imu_state_t *st, float ax_g, float ay_g, float az_g,
                                          uint32_t now_ms, lark_input_t *out_ev)
{
    if (!st || !out_ev) return false;
#ifdef LARK_BLOOD_FW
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
#else
    if (!peripherals_isfinitef(ax_g) || !peripherals_isfinitef(ay_g) || !peripherals_isfinitef(az_g)) {
        return false;
    }

    const float shake_thresh_g = 1.15f;
    const float flip_z_thresh_g = 0.75f;

    float sq = ax_g * ax_g + ay_g * ay_g + az_g * az_g;
    float dev = peripherals_isfinitef(sq) ? peripherals_fabsf(peripherals_sqrtf(sq) - 1.0f) : 100.0f;

    if (dev > shake_thresh_g) {
        st->cand_count = 0;
        if (!st->shake_seen || (uint32_t)(now_ms - st->last_shake_ms) >= PERIPHERALS_IMU_SHAKE_COOLDOWN_MS) {
            st->shake_seen = true;
            st->last_shake_ms = now_ms;
            uint8_t intensity = 255u;
            if (dev < shake_thresh_g + 3.0f) {
                float scaled = 1.0f + ((dev - shake_thresh_g) * (254.0f / 3.0f));
                int iv = (int)(scaled + 0.5f);
                if (iv < 1) iv = 1;
                if (iv > 255) iv = 255;
                intensity = (uint8_t)iv;
            }
            *out_ev = (lark_input_t){
                .kind = LARK_INPUT_IMU_SHAKE,
                .id = 0,
                .value = intensity,
            };
            return true;
        }
        return false;
    }

    int dir = -1;
    if (az_g < -flip_z_thresh_g) {
        dir = 1;
    } else if (az_g > flip_z_thresh_g) {
        dir = 0;
    } else {
        st->cand_count = 0;
        return false;
    }

    if (st->cand_count == 0 || st->cand_face_down != (uint8_t)dir) {
        st->cand_face_down = (uint8_t)dir;
        st->cand_count = 1;
    } else if (st->cand_count < PERIPHERALS_IMU_FLIP_DEBOUNCE) {
        ++st->cand_count;
    }

    if (st->cand_count >= PERIPHERALS_IMU_FLIP_DEBOUNCE) {
        if (!st->flip_settled) {
            st->flip_settled = true;
            st->face_down = (uint8_t)dir;
            return false;
        }
        if (st->face_down != (uint8_t)dir) {
            st->face_down = (uint8_t)dir;
            *out_ev = (lark_input_t){
                .kind = LARK_INPUT_IMU_FLIP,
                .id = 0,
                .value = st->face_down,
            };
            return true;
        }
    }

    return false;
#endif
}

static inline lark_sensors_t peripherals_pack_sensors(bool has_env, float temp_c, float humidity_pct,
                                                      uint16_t battery_mv, bool muted, bool has_imu)
{
#ifdef LARK_BLOOD_FW
    uint8_t raw[8] = { 0 };
    (void)lark_fw_peripherals_pack_sensors(has_env, temp_c, humidity_pct, battery_mv, muted, has_imu, raw, 8);
    lark_sensors_t out;
    memcpy(&out, raw, sizeof(out));
    return out;
#else
    lark_sensors_t out = {
        .temp_c_x100 = (int16_t)LARK_SENSOR_TEMP_ABSENT,
        .humidity_x100 = (uint16_t)LARK_SENSOR_HUMIDITY_ABSENT,
        .battery_mv = battery_mv,
        .flags = 0,
        .reserved = 0,
    };

    if (muted) out.flags |= LARK_SENSOR_MUTED;
    if (has_imu) out.flags |= LARK_SENSOR_IMU_VALID;

    // Reject NaN env readings as absent; clamp finite or infinite readings to valid ranges.
    if (has_env && temp_c == temp_c && humidity_pct == humidity_pct) {
        float tc = temp_c;
        if (tc < -40.0f) tc = -40.0f;
        else if (tc > 125.0f) tc = 125.0f;
        int ti = tc >= 0.0f ? (int)(tc * 100.0f + 0.5f) : (int)(tc * 100.0f - 0.5f);
        if (ti < -4000) ti = -4000;
        if (ti > 12500) ti = 12500;

        float hc = humidity_pct;
        if (hc < 0.0f) hc = 0.0f;
        else if (hc > 100.0f) hc = 100.0f;
        int hi = (int)(hc * 100.0f + 0.5f);
        if (hi < 0) hi = 0;
        if (hi > 10000) hi = 10000;

        out.temp_c_x100 = (int16_t)ti;
        out.humidity_x100 = (uint16_t)hi;
        out.flags |= LARK_SENSOR_ENV_VALID;
    }

    return out;
#endif
}

static inline void peripherals_led_normalize(const lark_led_t *in, lark_led_t *out)
{
    if (!out) return;
    if (!in) {
        *out = (lark_led_t){ .mode = LARK_LED_OFF };
        return;
    }
#ifdef LARK_BLOOD_FW
    lark_led_t norm = *in;
    uint16_t res[2] = { 0, 0 };
    lark_fw_peripherals_led_normalize(norm.mode, norm.period_ms, res, 2);
    norm.mode = (uint8_t)res[0];
    norm.period_ms = res[1];
    *out = norm;
#else
    lark_led_t norm = *in;
    if (norm.mode > LARK_LED_PULSE) {
        norm.mode = LARK_LED_OFF;
    }

    if (norm.period_ms == 0) {
        switch (norm.mode) {
        case LARK_LED_BLINK_SLOW: norm.period_ms = PERIPHERALS_LED_DEFAULT_SLOW_MS; break;
        case LARK_LED_BLINK_FAST: norm.period_ms = PERIPHERALS_LED_DEFAULT_FAST_MS; break;
        case LARK_LED_PULSE:      norm.period_ms = PERIPHERALS_LED_DEFAULT_PULSE_MS; break;
        default:                  norm.period_ms = 0; break;
        }
    } else if (norm.period_ms < PERIPHERALS_LED_PERIOD_MIN_MS) {
        norm.period_ms = PERIPHERALS_LED_PERIOD_MIN_MS;
    } else if (norm.period_ms > PERIPHERALS_LED_PERIOD_MAX_MS) {
        norm.period_ms = PERIPHERALS_LED_PERIOD_MAX_MS;
    }

    *out = norm;
#endif
}
