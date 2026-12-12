#pragma once

#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// One byte is sent to the loopback wake socket per service request. Requests
// coalesce while a datagram is in flight. Draining clears the flag before each
// recv pass (with seq_cst ordering) so a producer that updates shared state
// after the final clear always sees pending==false and sends a datagram that
// wakes select(), while any producer that raced before the final clear has its
// state observed by the consumer before entering select().
typedef struct {
    _Atomic bool pending;
} wake_gate_t;

typedef int (*wake_recv_fn)(void *ctx, void *buf, size_t len);

static inline bool wake_gate_request(wake_gate_t *gate)
{
    return !atomic_exchange_explicit(&gate->pending, true, memory_order_seq_cst);
}

static inline void wake_gate_clear(wake_gate_t *gate)
{
    atomic_store_explicit(&gate->pending, false, memory_order_seq_cst);
}

static inline void wake_gate_drain(wake_gate_t *gate, wake_recv_fn recv, void *ctx)
{
    uint8_t buf[16];
    do {
        wake_gate_clear(gate);
    } while (recv(ctx, buf, sizeof(buf)) > 0);
}
