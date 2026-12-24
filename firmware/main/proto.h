// Native Lark binary wire protocol v2 (matches blood/crates/lark_proto/src/lib.blood).
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#ifdef LARK_BLOOD_FW
#include "lark_fw_blood.h"
#endif

enum {
    LARK_PROTO_MAGIC = 0x4C, // 'L'
    LARK_PROTO_VERSION = 2,
    LARK_PROTO_HDR_SIZE = 8,
    LARK_PROTO_MAX_PAYLOAD = 327680,
    LARK_DEFAULT_DEVICE_PORT = 8766,

    // HELLO flags
    LARK_HELLO_BATTERY = 1u << 0,
    LARK_HELLO_AUDIO = 1u << 1,
    LARK_HELLO_LED = 1u << 2,
    LARK_HELLO_BUTTONS = 1u << 3,
    LARK_HELLO_IMU = 1u << 4,
    LARK_HELLO_ENV_SENSOR = 1u << 5,
    LARK_HELLO_MUTE_SWITCH = 1u << 6,
    LARK_HELLO_LOCAL_ANIM = 1u << 7,

    // Local VU overlay modes
    LARK_VU_OFF = 0,
    LARK_VU_MIC = 1,
    LARK_VU_SPEAKER = 2,

    // TELEMETRY flags
    LARK_TELEMETRY_SLEEPING = 1u << 0,
    LARK_TELEMETRY_CHARGING = 1u << 1,

    // INPUT kinds
    LARK_INPUT_BUTTON_CLICK = 0,
    LARK_INPUT_BUTTON_LONG = 1,
    LARK_INPUT_MUTE_CHANGED = 2,
    LARK_INPUT_IMU_SHAKE = 3,
    LARK_INPUT_IMU_FLIP = 4,

    // SENSORS flags and absent sentinels
    LARK_SENSOR_MUTED = 1u << 0,
    LARK_SENSOR_ENV_VALID = 1u << 1,
    LARK_SENSOR_IMU_VALID = 1u << 2,
    LARK_SENSOR_TEMP_ABSENT = -32768,
    LARK_SENSOR_HUMIDITY_ABSENT = 0xFFFF,

    // LED modes
    LARK_LED_OFF = 0,
    LARK_LED_ON = 1,
    LARK_LED_BLINK_SLOW = 2,
    LARK_LED_BLINK_FAST = 3,
    LARK_LED_PULSE = 4,

    // Display shapes
    LARK_SHAPE_ROUND = 0,
    LARK_SHAPE_RECT = 1,

    // Frame codecs
    LARK_CODEC_RAW = 0,
    LARK_CODEC_LZ4 = 1,

    // Recording ops
    LARK_REC_STOP = 0,
    LARK_REC_START = 1,
    LARK_REC_CANCEL = 2,

    // TTS ops
    LARK_TTS_STOP = 0,
    LARK_TTS_START = 1,
    LARK_TTS_END = 2,

    // Reject reasons
    LARK_REJECT_BAD_TOKEN = 1,
    LARK_REJECT_BAD_VERSION = 2,
    LARK_REJECT_BAD_HELLO = 3,

    // Chime kinds
    LARK_CHIME_TAP = 0,
    LARK_CHIME_THINK = 1,
    LARK_CHIME_CANCEL = 2,
    LARK_CHIME_INTERCOM = 3,
    LARK_CHIME_RING = 4,

    // Mic PCM chunk cadence (20 ms @ 16 kHz mono s16le)
    LARK_REC_PCM_SAMPLES = 320,
    LARK_REC_PCM_BYTES = 640,
};

// Message type bytes (23 messages, TCP-only).
enum {
    LARK_MSG_HELLO = 0x01,
    LARK_MSG_TELEMETRY = 0x03,
    LARK_MSG_TAP = 0x04,
    LARK_MSG_REC_PCM = 0x05,
    LARK_MSG_REC_END = 0x07,
    LARK_MSG_TTS_ACK = 0x08,
    LARK_MSG_INPUT = 0x09,
    LARK_MSG_SENSORS = 0x0A,
    LARK_MSG_PING = 0x0F,
    LARK_MSG_PONG = 0x10,

    LARK_MSG_WELCOME = 0x81,
    LARK_MSG_REJECT = 0x82,
    LARK_MSG_FRAME = 0x83,
    LARK_MSG_REC_CTRL = 0x86,
    LARK_MSG_TTS_CTRL = 0x87,
    LARK_MSG_TTS_PCM = 0x88,
    LARK_MSG_CHIME = 0x8A,
    LARK_MSG_POWER = 0x8B,
    LARK_MSG_VOLUME = 0x8C,
    LARK_MSG_LED = 0x8D,
    LARK_MSG_TICKER = 0x8E,
    LARK_MSG_VU = 0x8F,
    LARK_MSG_UI_STATE = 0x90,
};

typedef struct __attribute__((packed)) {
    uint8_t magic;
    uint8_t type;
    uint16_t seq;
    uint32_t length;
} lark_hdr_t;

typedef struct __attribute__((packed)) {
    uint8_t proto_version;
    uint8_t flags;
    uint16_t width;
    uint16_t height;
    uint8_t shape;
    uint8_t id_len;
    uint8_t board_len;
    uint8_t fw_len;
    uint8_t tok_len;
} lark_hello_t;

typedef struct __attribute__((packed)) {
    int8_t wifi_rssi;
    int8_t battery_pct;
    uint8_t cpu_pct;
    uint8_t flags;
    uint32_t free_heap;
    uint32_t uptime_s;
} lark_telemetry_t;

typedef struct __attribute__((packed)) {
    uint16_t x;
    uint16_t y;
    uint16_t rev_lo;
} lark_tap_t;

typedef struct __attribute__((packed)) {
    uint16_t session;
} lark_rec_pcm_hdr_t;

typedef struct __attribute__((packed)) {
    uint16_t session;
    uint8_t cancelled;
} lark_rec_end_t;

typedef struct __attribute__((packed)) {
    uint8_t aborted;
    uint32_t audio_id;
} lark_tts_ack_t;

typedef struct __attribute__((packed)) {
    uint8_t kind;
    uint8_t id;
    uint8_t value;
} lark_input_t;

typedef struct __attribute__((packed)) {
    int16_t temp_c_x100;
    uint16_t humidity_x100;
    uint16_t battery_mv;
    uint8_t flags;
    uint8_t reserved;
} lark_sensors_t;

typedef struct __attribute__((packed)) {
    uint8_t payload[4];
} lark_ping_t;

typedef struct __attribute__((packed)) {
    uint8_t payload[4];
} lark_pong_t;

typedef struct __attribute__((packed)) {
    uint8_t proto_version;
} lark_welcome_t;

typedef struct __attribute__((packed)) {
    uint8_t reason;
    uint8_t msg_len;
} lark_reject_t;

typedef struct __attribute__((packed)) {
    uint16_t x;
    uint16_t y;
    uint16_t w;
    uint16_t h;
    uint16_t rev_lo;
    uint8_t codec;
} lark_frame_t;

typedef struct __attribute__((packed)) {
    uint8_t op;
    uint16_t session;
} lark_rec_ctrl_t;

typedef struct __attribute__((packed)) {
    uint8_t op;
    uint32_t audio_id;
} lark_tts_ctrl_t;

typedef struct __attribute__((packed)) {
    uint8_t kind;
} lark_chime_t;

typedef struct __attribute__((packed)) {
    uint8_t level;
} lark_power_t;

typedef struct __attribute__((packed)) {
    uint8_t level;
} lark_volume_t;

typedef struct __attribute__((packed)) {
    uint8_t mode;
    uint8_t r;
    uint8_t g;
    uint8_t b;
    uint16_t period_ms;
} lark_led_t;

typedef struct __attribute__((packed)) {
    uint16_t x;
    uint16_t y;
    uint16_t view_w;
    uint16_t h;
    uint16_t strip_w;
    uint16_t speed_px_s;
    uint16_t hold_ms;
    uint16_t gap_px;
    uint16_t bg_rgb565;
    uint8_t codec;
} lark_ticker_t;

typedef struct __attribute__((packed)) {
    uint8_t mode;
    uint16_t x;
    uint16_t y;
    uint16_t w;
    uint16_t h;
    uint16_t bg_rgb565;
    uint16_t dim_rgb565;
    uint16_t active_rgb565;
    uint16_t peak_rgb565;
} lark_vu_t;

_Static_assert(sizeof(lark_hdr_t) == 8, "lark_hdr_t must be 8 bytes");
_Static_assert(sizeof(lark_hello_t) == 11, "lark_hello_t must be 11 bytes");
_Static_assert(sizeof(lark_telemetry_t) == 12, "lark_telemetry_t must be 12 bytes");
_Static_assert(sizeof(lark_tap_t) == 6, "lark_tap_t must be 6 bytes");
_Static_assert(sizeof(lark_rec_pcm_hdr_t) == 2, "lark_rec_pcm_hdr_t must be 2 bytes");
_Static_assert(sizeof(lark_rec_end_t) == 3, "lark_rec_end_t must be 3 bytes");
_Static_assert(sizeof(lark_tts_ack_t) == 5, "lark_tts_ack_t must be 5 bytes");
_Static_assert(sizeof(lark_input_t) == 3, "lark_input_t must be 3 bytes");
_Static_assert(sizeof(lark_sensors_t) == 8, "lark_sensors_t must be 8 bytes");
_Static_assert(sizeof(lark_ping_t) == 4, "lark_ping_t must be 4 bytes");
_Static_assert(sizeof(lark_pong_t) == 4, "lark_pong_t must be 4 bytes");
_Static_assert(sizeof(lark_welcome_t) == 1, "lark_welcome_t must be 1 byte");
_Static_assert(sizeof(lark_reject_t) == 2, "lark_reject_t must be 2 bytes");
_Static_assert(sizeof(lark_frame_t) == 11, "lark_frame_t must be 11 bytes");
_Static_assert(sizeof(lark_rec_ctrl_t) == 3, "lark_rec_ctrl_t must be 3 bytes");
_Static_assert(sizeof(lark_tts_ctrl_t) == 5, "lark_tts_ctrl_t must be 5 bytes");
_Static_assert(sizeof(lark_chime_t) == 1, "lark_chime_t must be 1 byte");
_Static_assert(sizeof(lark_power_t) == 1, "lark_power_t must be 1 byte");
_Static_assert(sizeof(lark_volume_t) == 1, "lark_volume_t must be 1 byte");
_Static_assert(sizeof(lark_led_t) == 6, "lark_led_t must be 6 bytes");
_Static_assert(sizeof(lark_ticker_t) == 19, "lark_ticker_t must be 19 bytes");
_Static_assert(sizeof(lark_vu_t) == 17, "lark_vu_t must be 17 bytes");

_Static_assert(offsetof(lark_hello_t, width) == 2 && offsetof(lark_hello_t, shape) == 6 &&
                   offsetof(lark_hello_t, tok_len) == 10,
               "lark_hello_t layout mismatch");
_Static_assert(offsetof(lark_telemetry_t, free_heap) == 4 && offsetof(lark_telemetry_t, uptime_s) == 8,
               "lark_telemetry_t layout mismatch");
_Static_assert(offsetof(lark_frame_t, rev_lo) == 8 && offsetof(lark_frame_t, codec) == 10,
               "lark_frame_t layout mismatch");
_Static_assert(offsetof(lark_sensors_t, humidity_x100) == 2 && offsetof(lark_sensors_t, battery_mv) == 4 &&
                   offsetof(lark_sensors_t, flags) == 6,
               "lark_sensors_t layout mismatch");
_Static_assert(offsetof(lark_led_t, period_ms) == 4, "lark_led_t layout mismatch");
_Static_assert(offsetof(lark_ticker_t, strip_w) == 8 && offsetof(lark_ticker_t, bg_rgb565) == 16 &&
                   offsetof(lark_ticker_t, codec) == 18,
               "lark_ticker_t layout mismatch");
_Static_assert(offsetof(lark_vu_t, x) == 1 && offsetof(lark_vu_t, bg_rgb565) == 9 &&
                   offsetof(lark_vu_t, peak_rgb565) == 15,
               "lark_vu_t layout mismatch");

static inline uint8_t lark_str8_len(const char *s)
{
    size_t n = s ? strlen(s) : 0;
    return n > 255 ? 255 : (uint8_t)n;
}

static inline void lark_put_str8(uint8_t *dst, size_t *off, const char *s, uint8_t len)
{
    if (len) memcpy(dst + *off, s, len);
    *off += len;
}

static inline void lark_get_str8(const uint8_t *src, size_t *off, uint8_t len, char *out, size_t cap)
{
    if (out && cap) {
        size_t n = len < cap - 1 ? len : cap - 1;
        if (n) memcpy(out, src + *off, n);
        out[n] = '\0';
    }
    *off += len;
}

static inline size_t lark_encode_hello(uint8_t *dst, size_t cap, const lark_hello_t *m,
                                       const char *terminal_id, const char *board,
                                       const char *firmware, const char *token)
{
    if (!dst || !m) return 0;
#ifdef LARK_BLOOD_FW
    return (size_t)lark_fw_proto_encode_hello(
        dst, cap, m->proto_version, m->flags, m->width, m->height, m->shape,
        (const uint8_t *)(terminal_id ? terminal_id : ""), terminal_id ? strlen(terminal_id) : 0,
        (const uint8_t *)(board ? board : ""), board ? strlen(board) : 0,
        (const uint8_t *)(firmware ? firmware : ""), firmware ? strlen(firmware) : 0,
        (const uint8_t *)(token ? token : ""), token ? strlen(token) : 0);
#else
    lark_hello_t tmp = *m;
    tmp.id_len = lark_str8_len(terminal_id);
    tmp.board_len = lark_str8_len(board);
    tmp.fw_len = lark_str8_len(firmware);
    tmp.tok_len = lark_str8_len(token);
    size_t total = sizeof(tmp) + tmp.id_len + tmp.board_len + tmp.fw_len + tmp.tok_len;
    if (total > cap) return 0;
    memcpy(dst, &tmp, sizeof(tmp));
    size_t off = sizeof(tmp);
    lark_put_str8(dst, &off, terminal_id, tmp.id_len);
    lark_put_str8(dst, &off, board, tmp.board_len);
    lark_put_str8(dst, &off, firmware, tmp.fw_len);
    lark_put_str8(dst, &off, token, tmp.tok_len);
    return total;
#endif
}

static inline size_t lark_encode_rec_pcm(uint8_t *dst, size_t cap, uint16_t session,
                                         const void *pcm, size_t pcm_bytes)
{
    if (!dst || (pcm_bytes && !pcm)) return 0;
#ifdef LARK_BLOOD_FW
    return (size_t)lark_fw_proto_encode_rec_pcm(dst, cap, session, (const uint8_t *)pcm, pcm_bytes);
#else
    if (pcm_bytes > LARK_PROTO_MAX_PAYLOAD - sizeof(lark_rec_pcm_hdr_t)) return 0;
    size_t total = sizeof(lark_rec_pcm_hdr_t) + pcm_bytes;
    if (total > cap) return 0;
    lark_rec_pcm_hdr_t hdr = { .session = session };
    memcpy(dst, &hdr, sizeof(hdr));
    if (pcm_bytes) memcpy(dst + sizeof(hdr), pcm, pcm_bytes);
    return total;
#endif
}

static inline bool lark_decode_welcome(const uint8_t *src, size_t len, lark_welcome_t *out)
{
    if (!src || !out || len != sizeof(*out)) return false;
    memcpy(out, src, sizeof(*out));
    return true;
}

static inline bool lark_decode_reject(const uint8_t *src, size_t len, lark_reject_t *out,
                                      char *message, size_t message_cap)
{
    if (!src || !out || len < sizeof(*out)) return false;
#ifdef LARK_BLOOD_FW
    uint8_t reason = 0;
    if (!lark_fw_proto_decode_reject(src, len, &reason, 1, (uint8_t *)message, message ? message_cap : 0)) {
        return false;
    }
    out->reason = reason;
    out->msg_len = src[1];
    return true;
#else
    memcpy(out, src, sizeof(*out));
    if (len != sizeof(*out) + out->msg_len) return false;
    size_t off = sizeof(*out);
    lark_get_str8(src, &off, out->msg_len, message, message_cap);
    return true;
#endif
}

static inline bool lark_decode_rec_ctrl(const uint8_t *src, size_t len, lark_rec_ctrl_t *out)
{
    if (!src || !out || len != sizeof(*out)) return false;
    memcpy(out, src, sizeof(*out));
    return true;
}

static inline bool lark_decode_tts_ctrl(const uint8_t *src, size_t len, lark_tts_ctrl_t *out)
{
    if (!src || !out || len != sizeof(*out)) return false;
    memcpy(out, src, sizeof(*out));
    return true;
}

static inline bool lark_decode_led(const uint8_t *src, size_t len, lark_led_t *out)
{
    if (!src || !out || len != sizeof(*out)) return false;
    memcpy(out, src, sizeof(*out));
    return true;
}

static inline bool lark_decode_ticker(const uint8_t *src, size_t len, lark_ticker_t *out)
{
    if (!src || !out || len < sizeof(*out)) return false;
    memcpy(out, src, sizeof(*out));
    return true;
}

static inline bool lark_decode_vu(const uint8_t *src, size_t len, lark_vu_t *out)
{
    if (!src || !out || len != sizeof(*out)) return false;
    memcpy(out, src, sizeof(*out));
    return true;
}

#include "proto_util.h"
