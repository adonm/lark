#include "peripherals_logic.h"

#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "testdata/proto_fixtures.h"

static float float_from_bits(uint32_t bits)
{
    float v = 0.0f;
    memcpy(&v, &bits, sizeof(v));
    return v;
}

static void test_imu_shake_and_cooldown(void)
{
    peripherals_imu_state_t st = { 0 };
    lark_input_t ev = { 0 };

    // Null and non-finite safety.
    assert(!peripherals_imu_update(NULL, 3.0f, 0.0f, 0.0f, 0, &ev));
    assert(!peripherals_imu_update(&st, 3.0f, 0.0f, 0.0f, 0, NULL));
    float qnan = float_from_bits(0x7fc00000u);
    float pinf = float_from_bits(0x7f800000u);
    assert(!peripherals_imu_update(&st, qnan, 0.0f, 1.0f, 0, &ev));
    assert(!peripherals_imu_update(&st, 0.0f, pinf, 1.0f, 0, &ev));

    // Resting at 1g and sub-threshold motion (|mag - 1.0| <= 1.15) do not trigger.
    assert(!peripherals_imu_update(&st, 0.0f, 0.0f, 1.0f, 0, &ev));
    assert(!peripherals_imu_update(&st, 2.14f, 0.0f, 0.0f, 50, &ev));
    assert(!peripherals_imu_update(&st, 0.0f, 0.0f, 0.0f, 100, &ev)); // |0 - 1| = 1.0 <= 1.15

    // First shake fires immediately even at now_ms == 100 (< cooldown).
    assert(peripherals_imu_update(&st, 2.20f, 0.0f, 0.0f, 100, &ev));
    assert(ev.kind == LARK_INPUT_IMU_SHAKE && ev.id == 0 && ev.value >= 1 && ev.value <= 255);
    uint8_t mild_intensity = ev.value;

    // Suppressed throughout the 1200 ms cooldown window.
    assert(!peripherals_imu_update(&st, 4.0f, 0.0f, 0.0f, 101, &ev));
    assert(!peripherals_imu_update(&st, 4.0f, 0.0f, 0.0f, 1299, &ev));

    // Fires again at exactly +1200 ms with higher intensity.
    assert(peripherals_imu_update(&st, 3.50f, 0.0f, 0.0f, 1300, &ev));
    assert(ev.kind == LARK_INPUT_IMU_SHAKE && ev.id == 0 && ev.value > mild_intensity);

    // Extreme acceleration saturates cleanly at 255.
    assert(peripherals_imu_update(&st, 10.0f, 10.0f, 10.0f, 2500, &ev));
    assert(ev.kind == LARK_INPUT_IMU_SHAKE && ev.value == 255);

    // 32-bit uint32_t timestamp wraparound across UINT32_MAX.
    peripherals_imu_state_t wrap = { 0 };
    assert(peripherals_imu_update(&wrap, 3.0f, 0.0f, 0.0f, UINT32_MAX - 100u, &ev));
    assert(ev.kind == LARK_INPUT_IMU_SHAKE);
    assert(!peripherals_imu_update(&wrap, 3.0f, 0.0f, 0.0f, 1098u, &ev)); // elapsed 1199 ms
    assert(peripherals_imu_update(&wrap, 3.0f, 0.0f, 0.0f, 1099u, &ev));  // elapsed 1200 ms
    assert(ev.kind == LARK_INPUT_IMU_SHAKE);
}

static void test_imu_flip_hysteresis_and_debounce(void)
{
    peripherals_imu_state_t st = { 0 };
    lark_input_t ev = { 0 };

    // Initial face-up baseline settles over 4 samples without emitting a flip.
    for (uint32_t i = 0; i < 6; ++i) {
        assert(!peripherals_imu_update(&st, 0.0f, 0.0f, 1.0f, i * 50u, &ev));
    }
    assert(st.flip_settled && st.face_down == 0);

    // 3 samples face-down interrupted by deadband do not trigger a flip.
    for (uint32_t i = 0; i < 3; ++i) {
        assert(!peripherals_imu_update(&st, 0.0f, 0.0f, -0.90f, 300u + i * 50u, &ev));
    }
    assert(!peripherals_imu_update(&st, 0.0f, 0.0f, -0.50f, 450u, &ev));
    assert(!peripherals_imu_update(&st, 0.0f, 0.0f, -0.75f, 500u, &ev)); // exact boundary in deadband
    assert(st.face_down == 0);

    // 4 consecutive face-down samples emit LARK_INPUT_IMU_FLIP(1) on sample 4 only.
    for (uint32_t i = 0; i < 3; ++i) {
        assert(!peripherals_imu_update(&st, 0.0f, 0.0f, -0.80f, 550u + i * 50u, &ev));
    }
    assert(peripherals_imu_update(&st, 0.0f, 0.0f, -0.80f, 700u, &ev));
    assert(ev.kind == LARK_INPUT_IMU_FLIP && ev.id == 0 && ev.value == 1);
    // Sustained face-down does not re-emit.
    assert(!peripherals_imu_update(&st, 0.0f, 0.0f, -0.95f, 750u, &ev));

    // Deadband hysteresis preserves face-down state.
    assert(!peripherals_imu_update(&st, 0.0f, 0.0f, 0.0f, 800u, &ev));
    assert(!peripherals_imu_update(&st, 0.0f, 0.0f, 0.75f, 850u, &ev));
    assert(st.face_down == 1);

    // 4 consecutive face-up samples emit LARK_INPUT_IMU_FLIP(0).
    for (uint32_t i = 0; i < 3; ++i) {
        assert(!peripherals_imu_update(&st, 0.0f, 0.0f, 0.85f, 900u + i * 50u, &ev));
    }
    assert(peripherals_imu_update(&st, 0.0f, 0.0f, 0.85f, 1050u, &ev));
    assert(ev.kind == LARK_INPUT_IMU_FLIP && ev.id == 0 && ev.value == 0);
    assert(!peripherals_imu_update(&st, 0.0f, 0.0f, 1.0f, 1100u, &ev));

    // Booting face-down settles silently, then flipping face-up emits value 0.
    peripherals_imu_state_t boot_down = { 0 };
    for (uint32_t i = 0; i < 4; ++i) {
        assert(!peripherals_imu_update(&boot_down, 0.0f, 0.0f, -1.0f, i * 50u, &ev));
    }
    assert(boot_down.flip_settled && boot_down.face_down == 1);
    for (uint32_t i = 0; i < 3; ++i) {
        assert(!peripherals_imu_update(&boot_down, 0.0f, 0.0f, 1.0f, 200u + i * 50u, &ev));
    }
    assert(peripherals_imu_update(&boot_down, 0.0f, 0.0f, 1.0f, 350u, &ev));
    assert(ev.kind == LARK_INPUT_IMU_FLIP && ev.value == 0);
}

static void test_pack_sensors(void)
{
    // Matches proto_fixture_sensors byte-for-byte.
    lark_sensors_t s = peripherals_pack_sensors(true, 23.45f, 51.20f, 4120u, false, true);
    assert(s.temp_c_x100 == FIXTURE_SENSORS_TEMP_C_X100);
    assert(s.humidity_x100 == FIXTURE_SENSORS_HUMIDITY_X100);
    assert(s.battery_mv == FIXTURE_SENSORS_BATTERY_MV);
    assert(s.flags == FIXTURE_SENSORS_FLAGS);
    assert(s.reserved == 0);
    assert(memcmp(&s, proto_fixture_sensors, sizeof(s)) == 0);

    // Env absent uses sentinels and clears LARK_SENSOR_ENV_VALID.
    lark_sensors_t absent = peripherals_pack_sensors(false, 25.0f, 50.0f, 3850u, true, false);
    assert(absent.temp_c_x100 == LARK_SENSOR_TEMP_ABSENT);
    assert(absent.humidity_x100 == LARK_SENSOR_HUMIDITY_ABSENT);
    assert(absent.battery_mv == 3850u);
    assert(absent.flags == LARK_SENSOR_MUTED);
    assert(absent.reserved == 0);

    // Clamping boundaries and negative rounding.
    lark_sensors_t lo = peripherals_pack_sensors(true, -99.9f, -5.0f, 0u, false, false);
    assert(lo.temp_c_x100 == -4000 && lo.humidity_x100 == 0 && lo.flags == LARK_SENSOR_ENV_VALID);

    lark_sensors_t hi = peripherals_pack_sensors(true, 200.0f, 150.0f, 5000u, true, true);
    assert(hi.temp_c_x100 == 12500 && hi.humidity_x100 == 10000);
    assert(hi.flags == (LARK_SENSOR_MUTED | LARK_SENSOR_ENV_VALID | LARK_SENSOR_IMU_VALID));

    lark_sensors_t neg = peripherals_pack_sensors(true, -12.34f, 0.05f, 3700u, false, false);
    assert(neg.temp_c_x100 == -1234 && neg.humidity_x100 == 5);

    // NaN env reading degrades to absent without UB.
    float qnan = float_from_bits(0x7fc00000u);
    lark_sensors_t nan_s = peripherals_pack_sensors(true, qnan, 40.0f, 4000u, false, true);
    assert(nan_s.temp_c_x100 == LARK_SENSOR_TEMP_ABSENT);
    assert(nan_s.humidity_x100 == LARK_SENSOR_HUMIDITY_ABSENT);
    assert(nan_s.flags == LARK_SENSOR_IMU_VALID);
}

static void test_led_normalize(void)
{
    lark_led_t out = { 0 };

    // Null safety.
    peripherals_led_normalize(NULL, NULL);
    peripherals_led_normalize(NULL, &out);
    assert(out.mode == LARK_LED_OFF && out.period_ms == 0);

    // Unknown mode clamps to LARK_LED_OFF.
    lark_led_t bad = { .mode = LARK_LED_PULSE + 1, .r = 10, .g = 20, .b = 30, .period_ms = 0 };
    peripherals_led_normalize(&bad, &out);
    assert(out.mode == LARK_LED_OFF && out.r == 10 && out.g == 20 && out.b == 30 && out.period_ms == 0);

    // Defaults when period_ms == 0.
    static const struct { uint8_t mode; uint16_t want_period; } defaults[] = {
        { LARK_LED_OFF, 0 },
        { LARK_LED_ON, 0 },
        { LARK_LED_BLINK_SLOW, 1000 },
        { LARK_LED_BLINK_FAST, 500 },
        { LARK_LED_PULSE, 1200 },
    };
    for (size_t i = 0; i < sizeof(defaults) / sizeof(defaults[0]); ++i) {
        lark_led_t in = { .mode = defaults[i].mode, .r = 0x52, .g = 0xD1, .b = 0xA0, .period_ms = 0 };
        peripherals_led_normalize(&in, &out);
        assert(out.mode == defaults[i].mode && out.period_ms == defaults[i].want_period);
        assert(out.r == 0x52 && out.g == 0xD1 && out.b == 0xA0);
    }

    // Non-zero period_ms clamps to [100, 10000], including in-place aliasing.
    lark_led_t fast_lo = { .mode = LARK_LED_BLINK_FAST, .r = 1, .g = 2, .b = 3, .period_ms = 25 };
    peripherals_led_normalize(&fast_lo, &fast_lo);
    assert(fast_lo.mode == LARK_LED_BLINK_FAST && fast_lo.period_ms == 100);

    lark_led_t slow_hi = { .mode = LARK_LED_BLINK_SLOW, .r = 4, .g = 5, .b = 6, .period_ms = 60000 };
    peripherals_led_normalize(&slow_hi, &out);
    assert(out.mode == LARK_LED_BLINK_SLOW && out.period_ms == 10000);

    lark_led_t mid = { .mode = LARK_LED_PULSE, .r = 7, .g = 8, .b = 9, .period_ms = 750 };
    peripherals_led_normalize(&mid, &out);
    assert(out.mode == LARK_LED_PULSE && out.period_ms == 750);
}

int main(void)
{
    test_imu_shake_and_cooldown();
    test_imu_flip_hysteresis_and_debounce();
    test_pack_sensors();
    test_led_normalize();
    printf("PASS host peripherals logic tests\n");
    return 0;
}
