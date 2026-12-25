#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdatomic.h>

#include "lwip/sockets.h"

// TCP socket ownership, framing, and the loopback wake pipe. Session state
// (handshake, queues, retries) lives in net_client.c.

bool net_transport_resolve(const char *host, uint16_t port, struct sockaddr_in *remote);
bool net_transport_discover_mdns(struct sockaddr_in *remote, int timeout_ms);
bool net_transport_open(const struct sockaddr_in *remote);
void net_transport_close(void);
int net_transport_tcp_fd(void);
int net_transport_wake_fd(void);

// Packs and sends one frame. A failed or short write marks the stream broken
// so the caller reconnects instead of writing another frame.
bool net_transport_send(uint8_t type, const void *payload, uint32_t len);
bool net_transport_recv_exact(uint8_t *dst, size_t len, const atomic_bool *online);
bool net_transport_broken(void);

// Pokes the blocked service select; a no-op when the wake pipe is unavailable.
void net_transport_kick(void);
void net_transport_drain_wake(void);
