#pragma once

#include <stdbool.h>
#include <stdint.h>

// Pure reconnect, recording-upload and TTS-ack policy for net_client.c.

enum {
    NET_BACKOFF_MIN_MS = 1000,
    NET_BACKOFF_MAX_MS = 30000,
    NET_BACKOFF_STEP_AT_MS = 16000,
    // 50 consecutive 20 ms RTP failures is the audio time a capture may lose
    // before it is treated as dead rather than merely congested.
    NET_UPLOAD_FAIL_LIMIT = 50,
    // Client-side session liveness watchdogs. Edge pings every 12 s awake and
    // 30 s asleep, so silent half-open links recover in seconds instead of
    // waiting on lwIP TCP_MAXRTX retransmits.
    NET_HANDSHAKE_TIMEOUT_MS = 5000,
    NET_RX_TIMEOUT_AWAKE_MS = 35000,
    NET_RX_TIMEOUT_SLEEPING_MS = 75000,
};

// Backoff is always bounded. A bad token or protocol version keeps retrying,
// because a server-side misconfiguration can heal without a board reboot.
typedef struct {
    int delay_ms;
} net_backoff_t;

static inline void net_backoff_init(net_backoff_t *backoff)
{
    if (backoff) backoff->delay_ms = NET_BACKOFF_MIN_MS;
}

// Doubles the delay, jumps to the cap from 16 s, and never exceeds it.
static inline void net_backoff_failed(net_backoff_t *backoff)
{
    if (!backoff) return;
    int current = backoff->delay_ms < NET_BACKOFF_MIN_MS ? NET_BACKOFF_MIN_MS : backoff->delay_ms;
    if (current >= NET_BACKOFF_MAX_MS || current > NET_BACKOFF_STEP_AT_MS) {
        backoff->delay_ms = NET_BACKOFF_MAX_MS;
        return;
    }
    int next = current * 2;
    backoff->delay_ms = next > NET_BACKOFF_MAX_MS ? NET_BACKOFF_MAX_MS : next;
}

static inline int net_backoff_delay_ms(const net_backoff_t *backoff)
{
    return backoff ? backoff->delay_ms : NET_BACKOFF_MIN_MS;
}

typedef struct {
    unsigned failures;
} net_upload_t;

typedef enum {
    NET_UPLOAD_SENT,      // the datagram reached the socket
    NET_UPLOAD_DROPPED,   // transient failure: drop this packet, keep recording
    NET_UPLOAD_CANCELLED, // too many consecutive failures: end the capture
} net_upload_action_t;

static inline void net_upload_init(net_upload_t *upload)
{
    if (upload) upload->failures = 0;
}

static inline net_upload_action_t net_upload_result(net_upload_t *upload, bool sent, unsigned fail_limit)
{
    if (!upload) return NET_UPLOAD_CANCELLED;
    if (sent) {
        upload->failures = 0;
        return NET_UPLOAD_SENT;
    }
    ++upload->failures;
    return upload->failures >= fail_limit ? NET_UPLOAD_CANCELLED : NET_UPLOAD_DROPPED;
}

// A single pending acknowledgement: the newest stream replaces an unsent one,
// and an abort never overwrites a completed ack for the same audio id.
typedef struct {
    bool pending;
    bool aborted;
    uint32_t session;
    uint32_t audio_id;
} net_ack_t;

static inline void net_ack_submit(net_ack_t *ack, uint32_t session, uint32_t audio_id, bool aborted)
{
    if (!ack || !session || !audio_id) return;
    if (ack->pending && ack->session == session && ack->audio_id == audio_id && !ack->aborted) return;
    ack->pending = true;
    ack->aborted = aborted;
    ack->session = session;
    ack->audio_id = audio_id;
}

static inline bool net_ack_take(const net_ack_t *ack, net_ack_t *out)
{
    if (!ack || !out || !ack->pending) return false;
    *out = *ack;
    return true;
}

static inline void net_ack_sent(net_ack_t *ack, const net_ack_t *sent)
{
    if (!ack || !sent || !ack->pending) return;
    if (ack->session == sent->session && ack->audio_id == sent->audio_id && ack->aborted == sent->aborted) {
        ack->pending = false;
    }
}

static inline int64_t net_rx_timeout_ms(bool welcomed, bool sleeping)
{
    if (!welcomed) return NET_HANDSHAKE_TIMEOUT_MS;
    return sleeping ? NET_RX_TIMEOUT_SLEEPING_MS : NET_RX_TIMEOUT_AWAKE_MS;
}

static inline bool net_rx_timed_out(int64_t now_us, int64_t last_rx_us, bool welcomed, bool sleeping)
{
    return (now_us - last_rx_us) > net_rx_timeout_ms(welcomed, sleeping) * 1000LL;
}
