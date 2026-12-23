// Wire protocol v2 fixtures matching blood/crates/lark_proto/src/lib.blood byte-for-byte.
#pragma once

#include <stdint.h>

static const uint8_t proto_fixture_envelope_tap[] = {
    0x4C, 0x04, 0x34, 0x12, 0x06, 0x00, 0x00, 0x00, 0x7B, 0x00, 0xEA, 0x00,
    0x2E, 0x16,
};
enum { PROTO_FIXTURE_ENVELOPE_TAP_LEN = 14 };
#define FIXTURE_ENVELOPE_TAP_SEQ 0x1234u

static const uint8_t proto_fixture_hello[] = {
    0x02, 0x03, 0x68, 0x01, 0x68, 0x01, 0x00, 0x0A, 0x09, 0x06, 0x05, 0x76,
    0x6F, 0x63, 0x61, 0x74, 0x2D, 0x33, 0x33, 0x64, 0x38, 0x65, 0x73, 0x70,
    0x2D, 0x76, 0x6F, 0x63, 0x61, 0x74, 0x30, 0x2E, 0x32, 0x38, 0x2E, 0x30,
    0x74, 0x6F, 0x6B, 0x65, 0x6E,
};
enum { PROTO_FIXTURE_HELLO_LEN = 41 };
#define FIXTURE_HELLO_PROTO_VERSION 2
#define FIXTURE_HELLO_FLAGS 3
#define FIXTURE_HELLO_WIDTH 360
#define FIXTURE_HELLO_HEIGHT 360
#define FIXTURE_HELLO_SHAPE 0
#define FIXTURE_HELLO_ID "vocat-33d8"
#define FIXTURE_HELLO_BOARD "esp-vocat"
#define FIXTURE_HELLO_FW "0.28.0"
#define FIXTURE_HELLO_TOK "token"

static const uint8_t proto_fixture_telemetry[] = {
    0xCC, 0x57, 0x2A, 0x02, 0x40, 0xE2, 0x01, 0x00, 0x15, 0x03, 0x00, 0x00,
};
enum { PROTO_FIXTURE_TELEMETRY_LEN = 12 };
#define FIXTURE_TELEMETRY_WIFI_RSSI -52
#define FIXTURE_TELEMETRY_BATTERY_PCT 87
#define FIXTURE_TELEMETRY_CPU_PCT 42
#define FIXTURE_TELEMETRY_FLAGS 2
#define FIXTURE_TELEMETRY_FREE_HEAP 123456u
#define FIXTURE_TELEMETRY_UPTIME_S 789u

static const uint8_t proto_fixture_tap[] = {
    0x7B, 0x00, 0xEA, 0x00, 0x2E, 0x16,
};
enum { PROTO_FIXTURE_TAP_LEN = 6 };
#define FIXTURE_TAP_X 123
#define FIXTURE_TAP_Y 234
#define FIXTURE_TAP_REV_LO 5678

static const uint8_t proto_fixture_rec_pcm[] = {
    0x07, 0x00, 0x01, 0x80, 0xFF, 0x7F, 0x34, 0x12,
};
enum { PROTO_FIXTURE_REC_PCM_LEN = 8 };
#define FIXTURE_REC_PCM_SESSION 7

static const uint8_t proto_fixture_rec_end[] = {
    0x07, 0x00, 0x01,
};
enum { PROTO_FIXTURE_REC_END_LEN = 3 };
#define FIXTURE_REC_END_SESSION 7
#define FIXTURE_REC_END_CANCELLED 1

static const uint8_t proto_fixture_tts_ack[] = {
    0x01, 0x04, 0x03, 0x02, 0x01,
};
enum { PROTO_FIXTURE_TTS_ACK_LEN = 5 };
#define FIXTURE_TTS_ACK_ABORTED 1
#define FIXTURE_TTS_ACK_AUDIO_ID 0x01020304u

static const uint8_t proto_fixture_ping[] = {
    0xAA, 0xBB, 0xCC, 0xDD,
};
enum { PROTO_FIXTURE_PING_LEN = 4 };

static const uint8_t proto_fixture_pong[] = {
    0xAA, 0xBB, 0xCC, 0xDD,
};
enum { PROTO_FIXTURE_PONG_LEN = 4 };

static const uint8_t proto_fixture_welcome[] = {
    0x02,
};
enum { PROTO_FIXTURE_WELCOME_LEN = 1 };
#define FIXTURE_WELCOME_PROTO_VERSION 2

static const uint8_t proto_fixture_reject[] = {
    0x01, 0x09, 0x62, 0x61, 0x64, 0x20, 0x74, 0x6F, 0x6B, 0x65, 0x6E,
};
enum { PROTO_FIXTURE_REJECT_LEN = 11 };
#define FIXTURE_REJECT_REASON 1
#define FIXTURE_REJECT_MSG "bad token"

static const uint8_t proto_fixture_frame[] = {
    0x0A, 0x00, 0x14, 0x00, 0x02, 0x00, 0x01, 0x00, 0x3E, 0xAB, 0x00, 0xF8,
    0x00, 0x00, 0x1F,
};
enum { PROTO_FIXTURE_FRAME_LEN = 15 };
#define FIXTURE_FRAME_X 10
#define FIXTURE_FRAME_Y 20
#define FIXTURE_FRAME_W 2
#define FIXTURE_FRAME_H 1
#define FIXTURE_FRAME_REV_LO 0xAB3Eu
#define FIXTURE_FRAME_CODEC 0

static const uint8_t proto_fixture_rec_ctrl[] = {
    0x01, 0x07, 0x00,
};
enum { PROTO_FIXTURE_REC_CTRL_LEN = 3 };
#define FIXTURE_REC_CTRL_OP 1
#define FIXTURE_REC_CTRL_SESSION 7

static const uint8_t proto_fixture_tts_ctrl[] = {
    0x01, 0x04, 0x03, 0x02, 0x01,
};
enum { PROTO_FIXTURE_TTS_CTRL_LEN = 5 };
#define FIXTURE_TTS_CTRL_OP 1
#define FIXTURE_TTS_CTRL_AUDIO_ID 0x01020304u

static const uint8_t proto_fixture_chime[] = {
    0x03,
};
enum { PROTO_FIXTURE_CHIME_LEN = 1 };
#define FIXTURE_CHIME_KIND 3

static const uint8_t proto_fixture_power[] = {
    0x55,
};
enum { PROTO_FIXTURE_POWER_LEN = 1 };
#define FIXTURE_POWER_LEVEL 85

static const uint8_t proto_fixture_volume[] = {
    0x3C,
};
enum { PROTO_FIXTURE_VOLUME_LEN = 1 };
#define FIXTURE_VOLUME_LEVEL 60

static const uint8_t proto_fixture_input[] = {
    0x00, 0x01, 0x01,
};
enum { PROTO_FIXTURE_INPUT_LEN = 3 };
#define FIXTURE_INPUT_KIND 0
#define FIXTURE_INPUT_ID 1
#define FIXTURE_INPUT_VALUE 1

static const uint8_t proto_fixture_sensors[] = {
    0x29, 0x09, 0x00, 0x14, 0x18, 0x10, 0x06, 0x00,
};
enum { PROTO_FIXTURE_SENSORS_LEN = 8 };
#define FIXTURE_SENSORS_TEMP_C_X100 2345
#define FIXTURE_SENSORS_HUMIDITY_X100 5120u
#define FIXTURE_SENSORS_BATTERY_MV 4120u
#define FIXTURE_SENSORS_FLAGS 6u

static const uint8_t proto_fixture_led[] = {
    0x03, 0x52, 0xD1, 0xA0, 0xF4, 0x01,
};
enum { PROTO_FIXTURE_LED_LEN = 6 };
#define FIXTURE_LED_MODE 3
#define FIXTURE_LED_R 0x52
#define FIXTURE_LED_G 0xD1
#define FIXTURE_LED_B 0xA0
#define FIXTURE_LED_PERIOD_MS 500u
