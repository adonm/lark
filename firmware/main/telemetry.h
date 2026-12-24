#pragma once

#include <inttypes.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>

#define TELEMETRY_IO_FIELDS(X) \
    X(last_frame_rev, uint32_t, atomic_uint, PRIu32) \
    X(display_flush_ms, uint32_t, atomic_uint, PRIu32) \
    X(input_drops, uint32_t, atomic_uint, PRIu32) \
    X(audio_underruns, uint32_t, atomic_uint, PRIu32) \
    X(audio_drops, uint32_t, atomic_uint, PRIu32) \
    X(rec_start_us, uint32_t, atomic_uint, PRIu32) \
    X(tts_first_us, uint32_t, atomic_uint, PRIu32) \
    X(tts_gap_ms, uint32_t, atomic_uint, PRIu32) \
    X(ptr_send_us, uint32_t, atomic_uint, PRIu32) \
    X(frame_flush_us, uint32_t, atomic_uint, PRIu32) \
    X(tts_rms, uint32_t, atomic_uint, PRIu32) \
    X(tts_samples, uint32_t, atomic_uint, PRIu32) \
    X(wifi_disconnects, uint32_t, atomic_uint, PRIu32) \
    X(last_wifi_reason, int32_t, atomic_int, PRId32) \
    X(reconnects, uint32_t, atomic_uint, PRIu32) \
    X(last_net_errno, int32_t, atomic_int, PRId32)

#define TELEMETRY_FIELD_DECL(name, type, atype, fmt) type name;
#define TELEMETRY_ATOMIC_DECL(name, type, atype, fmt) atype name;
#define TELEMETRY_JSON_FMT(name, type, atype, fmt) ",\"" #name "\":%" fmt
#define TELEMETRY_IO_JSON TELEMETRY_IO_FIELDS(TELEMETRY_JSON_FMT)

typedef struct {
    size_t free_heap, min_free_heap, free_psram;
    uint64_t uptime_s;
    int wifi_rssi;
    uint8_t wifi_channel;
    char wifi_bssid[18];
    unsigned cpu_pct;
    TELEMETRY_IO_FIELDS(TELEMETRY_FIELD_DECL)
} telemetry_t;

extern struct telemetry_io {
    TELEMETRY_IO_FIELDS(TELEMETRY_ATOMIC_DECL)
} telemetry_io;

telemetry_t telemetry_read(void);
