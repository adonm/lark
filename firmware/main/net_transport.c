#include "net_transport.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>

#include "lwip/netdb.h"
#include "proto.h"
#include "telemetry.h"
#include "wake_gate.h"

enum {
    TCP_BUF_BYTES = 64 * 1024,
    CONNECT_TIMEOUT_MS = 5000,
    // Above the Wi-Fi PS wake budget, so a modem-sleep wake never turns a
    // healthy frame into a false session failure.
    SEND_TIMEOUT_MS = 2000,
    RECV_TIMEOUT_MS = 5000,
    TCP_KEEP_IDLE_S = 15,
    TCP_KEEP_INTVL_S = 5,
    TCP_KEEP_CNT = 3,
    // Every client-to-server payload (including 642 B REC_PCM and HELLO) fits
    // in one stack buffer so header+payload is always a single send.
    TX_FRAME_CAP = 1024,
};

static int tcp_fd = -1;
static int wake_rx_fd = -1;
static int wake_tx_fd = -1;
static wake_gate_t wake_gate;

static uint16_t tx_seq;
static atomic_bool session_broken;

static void note_net_errno(int err)
{
    if (err) atomic_store_explicit(&telemetry_io.last_net_errno, err, memory_order_relaxed);
}

static struct timeval ms_to_tv(int ms)
{
    return (struct timeval){ .tv_sec = ms / 1000, .tv_usec = (ms % 1000) * 1000 };
}

static int set_nonblock(int fd)
{
    int flags = lwip_fcntl(fd, F_GETFL, 0);
    lwip_fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    return flags;
}

bool net_transport_resolve(const char *host, uint16_t port, struct sockaddr_in *remote)
{
    char port_str[8];
    snprintf(port_str, sizeof(port_str), "%u", port);
    struct addrinfo hints = { .ai_family = AF_INET, .ai_socktype = SOCK_STREAM };
    struct addrinfo *res = NULL;
    if (lwip_getaddrinfo(host, port_str, &hints, &res) != 0 || !res) return false;
    *remote = *(const struct sockaddr_in *)res->ai_addr;
    lwip_freeaddrinfo(res);
    return true;
}

bool net_transport_discover_mdns(struct sockaddr_in *remote, int timeout_ms)
{
    if (!remote || timeout_ms <= 0) return false;
    int fd = lwip_socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (fd < 0) return false;

    int reuse = 1;
    lwip_setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));

    struct sockaddr_in bind_addr = {
        .sin_family = AF_INET,
        .sin_addr.s_addr = htonl(INADDR_ANY),
        .sin_port = htons(5353),
    };
    if (lwip_bind(fd, (const struct sockaddr *)&bind_addr, sizeof(bind_addr)) != 0) {
        // Fallback to ephemeral port if 5353 is busy; multicast response arrives if unicast-reply or port-5353 free.
        bind_addr.sin_port = 0;
        (void)lwip_bind(fd, (const struct sockaddr *)&bind_addr, sizeof(bind_addr));
    }

    struct ip_mreq mreq = {
        .imr_multiaddr.s_addr = htonl(0xE00000FBU), // 224.0.0.251
        .imr_interface.s_addr = htonl(INADDR_ANY),
    };
    (void)lwip_setsockopt(fd, IPPROTO_IP, IP_ADD_MEMBERSHIP, &mreq, sizeof(mreq));
    set_nonblock(fd);

    uint8_t query[48];
    size_t qlen = (size_t)lark_fw_mdns_build_query(query, sizeof(query));
    if (qlen > 0) {
        struct sockaddr_in mcast = {
            .sin_family = AF_INET,
            .sin_addr.s_addr = htonl(0xE00000FBU),
            .sin_port = htons(5353),
        };
        (void)lwip_sendto(fd, query, qlen, 0, (const struct sockaddr *)&mcast, sizeof(mcast));
    }

    bool found = false;
    uint8_t rx[512];
    int remaining = timeout_ms;
    while (remaining > 0) {
        int slice = remaining > 200 ? 200 : remaining;
        fd_set rfds;
        FD_ZERO(&rfds);
        FD_SET(fd, &rfds);
        struct timeval tv = ms_to_tv(slice);
        int ready = lwip_select(fd + 1, &rfds, NULL, NULL, &tv);
        if (ready > 0 && FD_ISSET(fd, &rfds)) {
            int n = lwip_recv(fd, rx, sizeof(rx), 0);
            if (n > 0) {
                uint32_t ip_port[2] = { 0, 0 };
                if (lark_fw_mdns_parse_response(rx, (size_t)n, ip_port, 2)) {
                    memset(remote, 0, sizeof(*remote));
                    remote->sin_family = AF_INET;
                    remote->sin_addr.s_addr = htonl(ip_port[0]);
                    remote->sin_port = htons((uint16_t)ip_port[1]);
                    found = true;
                    break;
                }
            }
        }
        remaining -= slice;
    }

    lwip_close(fd);
    return found;
}

// A failed or short send leaves the stream desynchronised. Never try another
// frame on it: mark it broken so the session closes and reconnects at once.
static bool send_all_tcp(int fd, const void *data, size_t len)
{
    const uint8_t *p = data;
    size_t sent = 0;
    while (sent < len) {
        int n = lwip_send(fd, p + sent, len - sent, 0);
        if (n <= 0) {
            note_net_errno(errno);
            atomic_store_explicit(&session_broken, true, memory_order_relaxed);
            return false;
        }
        sent += (size_t)n;
    }
    return true;
}

bool net_transport_send(uint8_t type, const void *payload, uint32_t len)
{
    if (tcp_fd < 0 || len > LARK_PROTO_MAX_PAYLOAD) return false;
    if (atomic_load_explicit(&session_broken, memory_order_relaxed)) return false;
    if (len > TX_FRAME_CAP) {
        note_net_errno(EMSGSIZE);
        atomic_store_explicit(&session_broken, true, memory_order_relaxed);
        return false;
    }

    uint8_t buf[LARK_PROTO_HDR_SIZE + TX_FRAME_CAP];
    lark_pack_hdr(buf, type, tx_seq++, len);
    if (len) memcpy(buf + LARK_PROTO_HDR_SIZE, payload, len);
    return send_all_tcp(tcp_fd, buf, LARK_PROTO_HDR_SIZE + len);
}

bool net_transport_recv_exact(uint8_t *dst, size_t len, const atomic_bool *online)
{
    size_t got = 0;
    while (got < len) {
        if (!atomic_load(online)) return false;
        int n = lwip_recv(tcp_fd, dst + got, len - got, 0);
        if (n > 0) {
            got += (size_t)n;
            continue;
        }
        if (n == 0) {
            // Peer closed mid-frame; report it as a reset for /status.
            note_net_errno(ECONNRESET);
            return false;
        }
        if (errno == EINTR) continue;
        // SO_RCVTIMEO bounds every recv, so EAGAIN means the 5 s mid-frame
        // stall guard fired rather than a transient scheduling hiccup.
        note_net_errno(errno);
        return false;
    }
    return true;
}

static void open_wake_sockets(void)
{
    if (wake_rx_fd >= 0) return;
    int rfd = lwip_socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    int tfd = lwip_socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (rfd < 0 || tfd < 0) {
        if (rfd >= 0) lwip_close(rfd);
        if (tfd >= 0) lwip_close(tfd);
        return;
    }
    struct sockaddr_in addr = {
        .sin_family = AF_INET,
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
        .sin_port = 0,
    };
    socklen_t alen = sizeof(addr);
    if (lwip_bind(rfd, (struct sockaddr *)&addr, sizeof(addr)) != 0 ||
        lwip_getsockname(rfd, (struct sockaddr *)&addr, &alen) != 0 ||
        lwip_connect(tfd, (const struct sockaddr *)&addr, sizeof(addr)) != 0) {
        lwip_close(rfd);
        lwip_close(tfd);
        return;
    }
    set_nonblock(rfd);
    set_nonblock(tfd);
    wake_rx_fd = rfd;
    wake_tx_fd = tfd;
}

void net_transport_kick(void)
{
    if (wake_tx_fd >= 0 && wake_gate_request(&wake_gate)) {
        uint8_t b = 1;
        if (lwip_send(wake_tx_fd, &b, sizeof(b), 0) <= 0) {
            // Retry on the next request instead of coalescing into a lost datagram.
            wake_gate_clear(&wake_gate);
        }
    }
}

static int wake_recv(void *ctx, void *buf, size_t len)
{
    return lwip_recv((int)(intptr_t)ctx, buf, len, 0);
}

void net_transport_drain_wake(void)
{
    if (wake_rx_fd < 0) {
        wake_gate_clear(&wake_gate);
        return;
    }
    wake_gate_drain(&wake_gate, wake_recv, (void *)(intptr_t)wake_rx_fd);
}

static int open_tcp_socket(const struct sockaddr_in *remote)
{
    int fd = lwip_socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (fd < 0) return -1;
    static const struct { int level, opt, val; } opts[] = {
        { IPPROTO_TCP, TCP_NODELAY, 1 },
        { SOL_SOCKET, SO_KEEPALIVE, 1 },
        { IPPROTO_TCP, TCP_KEEPIDLE, TCP_KEEP_IDLE_S },
        { IPPROTO_TCP, TCP_KEEPINTVL, TCP_KEEP_INTVL_S },
        { IPPROTO_TCP, TCP_KEEPCNT, TCP_KEEP_CNT },
        { SOL_SOCKET, SO_RCVBUF, TCP_BUF_BYTES },
    };
    for (size_t i = 0; i < sizeof(opts) / sizeof(opts[0]); ++i) {
        lwip_setsockopt(fd, opts[i].level, opts[i].opt, &opts[i].val, sizeof(opts[i].val));
    }

    int flags = set_nonblock(fd);
    int rc = lwip_connect(fd, (const struct sockaddr *)remote, sizeof(*remote));
    if (rc < 0 && errno != EINPROGRESS) {
        lwip_close(fd);
        return -1;
    }
    if (rc < 0) {
        fd_set wfds;
        FD_ZERO(&wfds);
        FD_SET(fd, &wfds);
        struct timeval tv = ms_to_tv(CONNECT_TIMEOUT_MS);
        int err = 0;
        socklen_t elen = sizeof(err);
        if (lwip_select(fd + 1, NULL, &wfds, NULL, &tv) <= 0 ||
            lwip_getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &elen) != 0 || err != 0) {
            lwip_close(fd);
            return -1;
        }
    }
    lwip_fcntl(fd, F_SETFL, flags);
    struct timeval snd_tv = ms_to_tv(SEND_TIMEOUT_MS);
    struct timeval rcv_tv = ms_to_tv(RECV_TIMEOUT_MS);
    lwip_setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &snd_tv, sizeof(snd_tv));
    // Without this, recv_exact blocks forever on a half-open socket and its
    // 5 s mid-frame stall guard never fires.
    lwip_setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &rcv_tv, sizeof(rcv_tv));
    return fd;
}

bool net_transport_open(const struct sockaddr_in *remote)
{
    open_wake_sockets();
    int tfd = open_tcp_socket(remote);
    if (tfd < 0) {
        note_net_errno(errno);
        return false;
    }

    tcp_fd = tfd;
    tx_seq = 0;
    atomic_store_explicit(&session_broken, false, memory_order_relaxed);
    return true;
}

void net_transport_close(void)
{
    atomic_store_explicit(&session_broken, false, memory_order_relaxed);
    int tfd = tcp_fd;
    tcp_fd = -1;
    if (tfd >= 0) lwip_close(tfd);
}

int net_transport_tcp_fd(void) { return tcp_fd; }
int net_transport_wake_fd(void) { return wake_rx_fd; }
bool net_transport_broken(void) { return atomic_load_explicit(&session_broken, memory_order_relaxed); }
