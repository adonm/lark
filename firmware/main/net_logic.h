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
    NET_REC_RING_CAP = 32,
};

typedef struct { int delay_ms; } net_backoff_t;

static inline void net_backoff_init(net_backoff_t *b) { if (b) b->delay_ms = NET_BACKOFF_MIN_MS; }
static inline void net_backoff_failed(net_backoff_t *b) { if (b) b->delay_ms = (int)lark_fw_net_backoff_next((int32_t)b->delay_ms); }
static inline int net_backoff_delay_ms(const net_backoff_t *b) { return b ? b->delay_ms : NET_BACKOFF_MIN_MS; }

typedef enum { NET_REC_SLOT_PCM = 0, NET_REC_SLOT_END = 1 } net_rec_slot_kind_t;

typedef struct {
    uint8_t kind, cancelled;
    uint16_t rec_session, pcm_bytes;
    uint32_t session;
    uint8_t pcm[LARK_REC_PCM_BYTES];
} net_rec_slot_t;

typedef struct {
    net_rec_slot_t *slots;
    uint32_t cap;
    atomic_uint head, tail;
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

static inline bool net_rec_ring_push_pcm(net_rec_ring_t *r, uint32_t session, uint16_t rec_session,
                                         const void *pcm, size_t pcm_bytes)
{
    if (!r || !r->slots || r->cap < 2 || !session || pcm_bytes > LARK_REC_PCM_BYTES || (pcm_bytes && !pcm)) return false;
    unsigned h = atomic_load_explicit(&r->head, memory_order_relaxed);
    unsigned t = atomic_load_explicit(&r->tail, memory_order_acquire);
    if ((uint32_t)(h - t) >= r->cap - 1u) return false;
    net_rec_slot_t *dst = &r->slots[h & (r->cap - 1u)];
    *dst = (net_rec_slot_t){ .kind = NET_REC_SLOT_PCM, .rec_session = rec_session,
                             .pcm_bytes = (uint16_t)pcm_bytes, .session = session };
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
    r->slots[h & (r->cap - 1u)] = (net_rec_slot_t){
        .kind = NET_REC_SLOT_END, .cancelled = cancelled ? 1u : 0u,
        .rec_session = rec_session, .session = session,
    };
    atomic_store_explicit(&r->head, h + 1u, memory_order_release);
    return true;
}

static inline const net_rec_slot_t *net_rec_ring_peek(const net_rec_ring_t *r)
{
    if (!r || !r->slots || !r->cap) return NULL;
    unsigned t = atomic_load_explicit(&r->tail, memory_order_relaxed);
    unsigned h = atomic_load_explicit(&r->head, memory_order_acquire);
    return (h == t) ? NULL : &r->slots[t & (r->cap - 1u)];
}

static inline void net_rec_ring_consume(net_rec_ring_t *r)
{
    if (!r || !r->slots || !r->cap) return;
    atomic_store_explicit(&r->tail, atomic_load_explicit(&r->tail, memory_order_relaxed) + 1u,
                          memory_order_release);
}

typedef struct {
    bool pending, aborted;
    uint32_t session, audio_id;
} net_ack_t;

static inline void net_ack_submit(net_ack_t *ack, uint32_t session, uint32_t audio_id, bool aborted)
{
    if (!ack) return;
    uint32_t a[4] = { ack->pending ? 1u : 0u, ack->aborted ? 1u : 0u, ack->session, ack->audio_id };
    lark_fw_net_ack_submit(a, 4, session, audio_id, aborted);
    ack->pending = a[0] != 0; ack->aborted = a[1] != 0;
    ack->session = a[2]; ack->audio_id = a[3];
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
