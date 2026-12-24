#pragma once

#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "lark_fw_blood.h"
#include "proto.h"

enum {
    NET_BACKOFF_MIN_MS = 1000,
    NET_BACKOFF_MAX_MS = 30000,
    NET_BACKOFF_STEP_AT_MS = 16000,
    NET_REC_RING_CAP = 32,
    NET_HANDSHAKE_TIMEOUT_MS = 5000,
    NET_RX_TIMEOUT_AWAKE_MS = 35000,
    NET_RX_TIMEOUT_SLEEPING_MS = 75000,
    NET_OFFLINE_WIFI_CYCLE_MS = 120000,
    NET_OFFLINE_REBOOT_MS = 300000,
};

typedef struct {
    int delay_ms;
} net_backoff_t;

static inline void net_backoff_init(net_backoff_t *backoff)
{
    if (backoff) backoff->delay_ms = NET_BACKOFF_MIN_MS;
}

static inline void net_backoff_failed(net_backoff_t *backoff)
{
    if (!backoff) return;
    backoff->delay_ms = (int)lark_fw_net_backoff_next((int32_t)backoff->delay_ms);
}

static inline int net_backoff_delay_ms(const net_backoff_t *backoff)
{
    return backoff ? backoff->delay_ms : NET_BACKOFF_MIN_MS;
}

typedef enum {
    NET_REC_SLOT_PCM = 0,
    NET_REC_SLOT_END = 1,
} net_rec_slot_kind_t;

typedef struct {
    uint8_t kind;
    uint8_t cancelled;
    uint16_t rec_session;
    uint16_t pcm_bytes;
    uint32_t session;
    uint8_t pcm[LARK_REC_PCM_BYTES];
} net_rec_slot_t;

typedef struct {
    net_rec_slot_t *slots;
    uint32_t cap;
    atomic_uint head;
    atomic_uint tail;
} net_rec_ring_t;

static inline bool net_rec_ring_init(net_rec_ring_t *r, net_rec_slot_t *slots, uint32_t cap)
{
    if (!r || !slots || cap < 2 || (cap & (cap - 1u)) != 0) return false;
    r->slots = slots;
    r->cap = cap;
    atomic_store_explicit(&r->head, 0u, memory_order_relaxed);
    atomic_store_explicit(&r->tail, 0u, memory_order_relaxed);
    return true;
}

static inline uint32_t net_rec_ring_used(const net_rec_ring_t *r)
{
    if (!r || !r->slots || !r->cap) return 0;
    unsigned h = atomic_load_explicit(&r->head, memory_order_acquire);
    unsigned t = atomic_load_explicit(&r->tail, memory_order_acquire);
    return (uint32_t)(h - t);
}

static inline bool net_rec_ring_push_pcm(net_rec_ring_t *r, uint32_t session, uint16_t rec_session,
                                         const void *pcm, size_t pcm_bytes)
{
    if (!r || !r->slots || r->cap < 2 || !session || (pcm_bytes && !pcm) || pcm_bytes > LARK_REC_PCM_BYTES) {
        return false;
    }
    unsigned h = atomic_load_explicit(&r->head, memory_order_relaxed);
    unsigned t = atomic_load_explicit(&r->tail, memory_order_acquire);
    if ((uint32_t)(h - t) >= r->cap - 1u) return false;
    net_rec_slot_t *dst = &r->slots[h & (r->cap - 1u)];
    dst->kind = NET_REC_SLOT_PCM;
    dst->cancelled = 0;
    dst->rec_session = rec_session;
    dst->pcm_bytes = (uint16_t)pcm_bytes;
    dst->session = session;
    if (pcm_bytes) memcpy(dst->pcm, pcm, pcm_bytes);
    atomic_store_explicit(&r->head, h + 1u, memory_order_release);
    return true;
}

static inline bool net_rec_ring_push_end(net_rec_ring_t *r, uint32_t session, uint16_t rec_session, bool cancelled)
{
    if (!r || !r->slots || r->cap < 2 || !session) return false;
    unsigned h = atomic_load_explicit(&r->head, memory_order_relaxed);
    unsigned t = atomic_load_explicit(&r->tail, memory_order_acquire);
    if ((uint32_t)(h - t) >= r->cap) return false;
    net_rec_slot_t *dst = &r->slots[h & (r->cap - 1u)];
    dst->kind = NET_REC_SLOT_END;
    dst->cancelled = cancelled ? 1u : 0u;
    dst->rec_session = rec_session;
    dst->pcm_bytes = 0;
    dst->session = session;
    atomic_store_explicit(&r->head, h + 1u, memory_order_release);
    return true;
}

static inline const net_rec_slot_t *net_rec_ring_peek(const net_rec_ring_t *r)
{
    if (!r || !r->slots || !r->cap) return NULL;
    unsigned t = atomic_load_explicit(&r->tail, memory_order_relaxed);
    unsigned h = atomic_load_explicit(&r->head, memory_order_acquire);
    if (h == t) return NULL;
    return &r->slots[t & (r->cap - 1u)];
}

static inline void net_rec_ring_consume(net_rec_ring_t *r)
{
    if (!r || !r->slots || !r->cap) return;
    unsigned t = atomic_load_explicit(&r->tail, memory_order_relaxed);
    atomic_store_explicit(&r->tail, t + 1u, memory_order_release);
}

static inline bool net_rec_ring_pop(net_rec_ring_t *r, net_rec_slot_t *out)
{
    if (!out) return false;
    const net_rec_slot_t *slot = net_rec_ring_peek(r);
    if (!slot) return false;
    *out = *slot;
    net_rec_ring_consume(r);
    return true;
}

typedef struct {
    bool pending;
    bool aborted;
    uint32_t session;
    uint32_t audio_id;
} net_ack_t;

static inline void net_ack_submit(net_ack_t *ack, uint32_t session, uint32_t audio_id, bool aborted)
{
    if (!ack) return;
    uint32_t a[4] = { ack->pending ? 1u : 0u, ack->aborted ? 1u : 0u, ack->session, ack->audio_id };
    lark_fw_net_ack_submit(a, 4, session, audio_id, aborted);
    ack->pending = a[0] != 0;
    ack->aborted = a[1] != 0;
    ack->session = a[2];
    ack->audio_id = a[3];
}

static inline bool net_ack_take(const net_ack_t *ack, net_ack_t *out)
{
    if (!ack || !out || !ack->pending) return false;
    *out = *ack;
    return true;
}

static inline void net_ack_sent(net_ack_t *ack, const net_ack_t *sent)
{
    if (!ack || !sent) return;
    uint32_t a[4] = { ack->pending ? 1u : 0u, ack->aborted ? 1u : 0u, ack->session, ack->audio_id };
    lark_fw_net_ack_sent(a, 4, sent->session, sent->audio_id, sent->aborted);
    ack->pending = a[0] != 0;
}

static inline int64_t net_rx_timeout_ms(bool welcomed, bool sleeping)
{
    return lark_fw_net_rx_timeout_ms(welcomed, sleeping);
}

static inline bool net_rx_timed_out(int64_t now_us, int64_t last_rx_us, bool welcomed, bool sleeping)
{
    return lark_fw_net_rx_timed_out(now_us, last_rx_us, welcomed, sleeping);
}

typedef enum {
    NET_OFFLINE_NONE = 0,
    NET_OFFLINE_CYCLE_WIFI = 1,
    NET_OFFLINE_REBOOT = 2,
} net_offline_action_t;

static inline net_offline_action_t net_offline_check(int64_t now_us, int64_t offline_since_us, bool wifi_cycled)
{
    return (net_offline_action_t)lark_fw_net_offline_check(now_us, offline_since_us, wifi_cycled);
}
