// Native Lark binary wire protocol definitions (matches lark/protospec/spec.go).
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

enum {
    LARK_PROTO_MAGIC = 76, // 'L'
    LARK_PROTO_VERSION = 1,
    LARK_PROTO_HDR_SIZE = 8,
    LARK_PROTO_MAX_PAYLOAD = 327680,
    LARK_RESUME_TOKEN_LEN = 16,
    LARK_RESUME_WINDOW_MS = 30000,
    LARK_DEFAULT_DEVICE_PORT = 8766,
    LARK_DEFAULT_HTTP_PORT = 8765,

    LARK_KIND_HARDWARE = 0,
    LARK_DISP_RGB565 = 1u << 0,

    LARK_CODEC_RAW = 1u << 0,
    LARK_CODEC_RLE565 = 1u << 1,
    LARK_CODEC_LZ4 = 1u << 2,
    LARK_CODEC_JPEG = 1u << 3,

    LARK_SHAPE_ROUND = 0,
    LARK_SHAPE_RECT = 1,

    LARK_WELCOME_FLAG_EDGE_EP = 1u << 0,
    LARK_TELEMETRY_SLEEPING = 1u << 0,

    // HELLO capability bits
    LARK_CAP_BATTERY = 1u << 0,
    LARK_CAP_DRAG = 1u << 4,
    LARK_CAP_POINTER_REV = 1u << 5,
    LARK_CAP_EDGE_ENDPOINT = 1u << 6,
    LARK_CAP_PANEL_SLEEP = 1u << 7,

    // reject reasons
    LARK_REJECT_BAD_TOKEN = 1,
    LARK_REJECT_BAD_VERSION = 2,
    LARK_REJECT_UNKNOWN_TERMINAL = 3,
    LARK_REJECT_FULL = 4,
    LARK_REJECT_BAD_CAPS = 6,

    // status states
    LARK_STATE_IDLE = 0,
    LARK_STATE_RESERVED1 = 1,
    LARK_STATE_THINKING = 2,
    LARK_STATE_SPEAKING = 3,
    LARK_STATE_DONE = 5,
    LARK_STATE_ERROR = 6,

    // pointer kinds
    LARK_PTR_TAP = 0,
    LARK_PTR_DRAG = 1,
    LARK_PTR_UP = 2,

    // recording ops and target flags
    LARK_REC_STOP = 0,
    LARK_REC_START = 1,
    LARK_REC_CANCEL = 2,
    LARK_REC_TARGET_INTERCOM = 1u << 0,
    LARK_REC_TARGET_RESERVED6 = 1u << 6,
    LARK_REC_TARGET_EDGE_EP = 1u << 7,

    // TTS ops
    LARK_TTS_STOP = 0,
    LARK_TTS_START = 1,
    LARK_TTS_END = 2,

    // chime kinds
    LARK_CHIME_TAP = 0,
    LARK_CHIME_THINK = 1,
    LARK_CHIME_CANCEL = 2,
    LARK_CHIME_INTERCOM = 3,
    LARK_CHIME_RING = 4,

    // RTP (RFC 3550) constants
    LARK_RTP_VERSION_BYTE = 128,
    LARK_RTP_HDR_SIZE = 12,
    LARK_RTP_SAMPLES = 320,
    LARK_RTP_PCM_BYTES = 640,
    LARK_RTP_PACKET_BYTES = 652,
    LARK_RTP_PT_REC_PCM = 96,
};

// Message type bytes.
enum {
    LARK_MSG_HELLO = 0x01,
    LARK_MSG_RESUME = 0x02,
    LARK_MSG_TELEMETRY = 0x03,
    LARK_MSG_POINTER = 0x04,
    LARK_MSG_REC_START = 0x06,
    LARK_MSG_REC_END = 0x07,
    LARK_MSG_TTS_ACK = 0x08,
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
    LARK_MSG_STATUS = 0x8D,
    LARK_MSG_VOICE_OWNER = 0x8E,
};

typedef struct __attribute__((packed)) {
    uint8_t proto_version;
    uint8_t kind;
    uint32_t caps_mask;
    uint8_t display_formats;
    uint8_t frame_codecs;
    uint16_t width;
    uint16_t height;
    uint8_t shape;
    uint8_t flags;
    uint16_t udp_port;
    uint8_t id_len;
    uint8_t comp_len;
    uint8_t board_len;
    uint8_t fw_len;
    uint8_t tok_len;
} lark_hello_t;

typedef struct __attribute__((packed)) {
    uint8_t proto_version;
    uint8_t resume_token[16];
    uint32_t reserved0;
    uint8_t id_len;
} lark_resume_t;

typedef struct __attribute__((packed)) {
    int16_t wifi_rssi;
    int16_t battery_pct;
    uint8_t charging;
    uint8_t cpu_pct;
    uint8_t flags;
    uint8_t pad;
    uint32_t free_heap;
    uint32_t uptime_s;
} lark_telemetry_t;

typedef struct __attribute__((packed)) {
    uint8_t kind;
    uint8_t pad;
    uint16_t x;
    uint16_t y;
    uint16_t rev_lo;
} lark_pointer_t;

typedef struct __attribute__((packed)) {
    uint16_t session;
    uint8_t target_len;
} lark_rec_start_t;

typedef struct __attribute__((packed)) {
    uint16_t session;
    uint8_t cancelled;
    uint8_t target_len;
} lark_rec_end_t;

typedef struct __attribute__((packed)) {
    uint8_t aborted;
    uint64_t audio_id;
} lark_tts_ack_t;

typedef struct __attribute__((packed)) {
    uint8_t payload[4];
} lark_ping_t;

typedef struct __attribute__((packed)) {
    uint8_t payload[4];
} lark_pong_t;

typedef struct __attribute__((packed)) {
    uint8_t proto_version;
    uint8_t flags;
    uint16_t udp_port;
    uint32_t ssrc;
    uint32_t max_msg_bytes;
    uint32_t resume_window_ms;
    uint32_t reserved0;
    uint8_t resume_token[16];
    uint8_t id_len;
    uint8_t comp_len;
} lark_welcome_t;

typedef struct __attribute__((packed)) {
    uint8_t reason;
    uint8_t msg_len;
} lark_reject_t;

typedef struct __attribute__((packed)) {
    uint8_t op;
    uint8_t flags;
    uint16_t session;
    uint8_t target_len;
} lark_rec_ctrl_t;

typedef struct __attribute__((packed)) {
    uint8_t op;
    uint64_t audio_id;
} lark_tts_ctrl_t;

typedef struct __attribute__((packed)) {
    uint8_t kind;
} lark_chime_t;

typedef struct __attribute__((packed)) {
    uint8_t level;
} lark_power_t;

typedef struct __attribute__((packed)) {
    uint8_t level;
    uint8_t persist;
    uint8_t reserved0;
    uint8_t id_len;
    uint8_t comp_len;
} lark_volume_t;

typedef struct __attribute__((packed)) {
    uint32_t reserved0;
    uint8_t state;
    uint8_t reserved1;
    uint8_t reserved2;
    uint16_t reserved3_len;
} lark_status_t;

typedef struct __attribute__((packed)) {
    uint32_t reserved0;
    uint8_t comp_len;
    uint8_t term_len;
} lark_voice_owner_t;

typedef struct __attribute__((packed)) {
    uint8_t magic;
    uint8_t type;
    uint16_t seq;
    uint32_t length;
} lark_hdr_t;

_Static_assert(sizeof(lark_hdr_t) == 8, "lark_hdr_t must be 8 bytes");
_Static_assert(sizeof(lark_hello_t) == 21, "lark_hello_t must be 21 bytes");
_Static_assert(sizeof(lark_resume_t) == 22, "lark_resume_t must be 22 bytes");
_Static_assert(sizeof(lark_telemetry_t) == 16, "lark_telemetry_t must be 16 bytes");
_Static_assert(sizeof(lark_pointer_t) == 8, "lark_pointer_t must be 8 bytes");
_Static_assert(sizeof(lark_rec_start_t) == 3, "lark_rec_start_t must be 3 bytes");
_Static_assert(sizeof(lark_rec_end_t) == 4, "lark_rec_end_t must be 4 bytes");
_Static_assert(sizeof(lark_tts_ack_t) == 9, "lark_tts_ack_t must be 9 bytes");
_Static_assert(sizeof(lark_ping_t) == 4, "lark_ping_t must be 4 bytes");
_Static_assert(sizeof(lark_pong_t) == 4, "lark_pong_t must be 4 bytes");
_Static_assert(sizeof(lark_welcome_t) == 38, "lark_welcome_t must be 38 bytes");
_Static_assert(sizeof(lark_reject_t) == 2, "lark_reject_t must be 2 bytes");
_Static_assert(sizeof(lark_rec_ctrl_t) == 5, "lark_rec_ctrl_t must be 5 bytes");
_Static_assert(sizeof(lark_tts_ctrl_t) == 9, "lark_tts_ctrl_t must be 9 bytes");
_Static_assert(sizeof(lark_chime_t) == 1, "lark_chime_t must be 1 bytes");
_Static_assert(sizeof(lark_power_t) == 1, "lark_power_t must be 1 bytes");
_Static_assert(sizeof(lark_volume_t) == 5, "lark_volume_t must be 5 bytes");
_Static_assert(sizeof(lark_status_t) == 9, "lark_status_t must be 9 bytes");
_Static_assert(sizeof(lark_voice_owner_t) == 6, "lark_voice_owner_t must be 6 bytes");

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
                                       const char *terminalID, const char *companionID,
                                       const char *board, const char *firmware, const char *token)
{
    if (!dst || !m) return 0;
    lark_hello_t tmp = *m;
    tmp.id_len = lark_str8_len(terminalID);
    tmp.comp_len = lark_str8_len(companionID);
    tmp.board_len = lark_str8_len(board);
    tmp.fw_len = lark_str8_len(firmware);
    tmp.tok_len = lark_str8_len(token);
    size_t total = sizeof(tmp) + tmp.id_len + tmp.comp_len + tmp.board_len + tmp.fw_len + tmp.tok_len;
    if (total > cap) return 0;
    memcpy(dst, &tmp, sizeof(tmp));
    size_t off = sizeof(tmp);
    lark_put_str8(dst, &off, terminalID, tmp.id_len);
    lark_put_str8(dst, &off, companionID, tmp.comp_len);
    lark_put_str8(dst, &off, board, tmp.board_len);
    lark_put_str8(dst, &off, firmware, tmp.fw_len);
    lark_put_str8(dst, &off, token, tmp.tok_len);
    return total;
}

static inline size_t lark_encode_resume(uint8_t *dst, size_t cap, const lark_resume_t *m, const char *terminalID)
{
    if (!dst || !m) return 0;
    lark_resume_t tmp = *m;
    tmp.reserved0 = 0;
    tmp.id_len = lark_str8_len(terminalID);
    size_t total = sizeof(tmp) + tmp.id_len;
    if (total > cap) return 0;
    memcpy(dst, &tmp, sizeof(tmp));
    size_t off = sizeof(tmp);
    lark_put_str8(dst, &off, terminalID, tmp.id_len);
    return total;
}

static inline bool lark_decode_welcome(const uint8_t *src, size_t len, lark_welcome_t *out,
                                       char *terminalID, size_t terminalID_cap,
                                       char *companionID, size_t companionID_cap)
{
    if (!src || !out || len < sizeof(*out)) return false;
    memcpy(out, src, sizeof(*out));
    if (len != sizeof(*out) + out->id_len + out->comp_len) return false;
    size_t off = sizeof(*out);
    lark_get_str8(src, &off, out->id_len, terminalID, terminalID_cap);
    lark_get_str8(src, &off, out->comp_len, companionID, companionID_cap);
    return true;
}

static inline bool lark_decode_reject(const uint8_t *src, size_t len, lark_reject_t *out,
                                      char *message, size_t message_cap)
{
    if (!src || !out || len < sizeof(*out)) return false;
    memcpy(out, src, sizeof(*out));
    if (len != sizeof(*out) + out->msg_len) return false;
    size_t off = sizeof(*out);
    lark_get_str8(src, &off, out->msg_len, message, message_cap);
    return true;
}

static inline bool lark_decode_rec_ctrl(const uint8_t *src, size_t len, lark_rec_ctrl_t *out,
                                        char *target, size_t target_cap)
{
    if (!src || !out || len < sizeof(*out)) return false;
    memcpy(out, src, sizeof(*out));
    if (len != sizeof(*out) + out->target_len) return false;
    size_t off = sizeof(*out);
    lark_get_str8(src, &off, out->target_len, target, target_cap);
    return true;
}

static inline bool lark_decode_tts_ctrl(const uint8_t *src, size_t len, lark_tts_ctrl_t *out)
{
    if (!src || !out || len < sizeof(*out)) return false;
    memcpy(out, src, sizeof(*out));
    return true;
}

#include "proto_util.h"
