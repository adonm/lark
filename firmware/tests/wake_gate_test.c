#include "wake_gate.h"

#include <assert.h>
#include <stdio.h>

// Loopback socket model: a FIFO of single-byte wake datagrams.
typedef struct {
    wake_gate_t *gate;
    int datagrams;
    int recv_calls;
    int race_at_call;       // producer requests & sends from inside this recv call
    int late_race_at_call;  // producer requests & sends AFTER this recv sees empty
    int check_cleared_at;   // recv call entry where the gate must already be clear
    bool seen_cleared;
    bool late_race_sent;
} fake_socket_t;

static int fake_recv(void *ctx, void *buf, size_t len)
{
    fake_socket_t *sock = ctx;
    assert(len >= 1 && buf);
    ++sock->recv_calls;
    if (sock->check_cleared_at == sock->recv_calls) {
        sock->seen_cleared = !atomic_load_explicit(&sock->gate->pending, memory_order_acquire);
    }
    if (sock->race_at_call == sock->recv_calls) {
        // Producer updates state and kicks while drain is mid-pass.
        if (wake_gate_request(sock->gate)) {
            ++sock->datagrams;
        }
    }
    if (!sock->datagrams) {
        if (sock->late_race_at_call == sock->recv_calls) {
            // Producer updates state (e.g. wifi_online=false) after the final
            // empty recv; because pending was cleared before recv, it must send
            // a datagram so select() wakes immediately.
            sock->late_race_sent = wake_gate_request(sock->gate);
            if (sock->late_race_sent) ++sock->datagrams;
        }
        return -1; // EWOULDBLOCK
    }
    --sock->datagrams;
    *(uint8_t *)buf = 1;
    return 1;
}

static void test_clears_before_recv_and_drains_all(void)
{
    wake_gate_t gate = { 0 };
    fake_socket_t sock = { .gate = &gate, .datagrams = 2, .check_cleared_at = 1 };
    assert(wake_gate_request(&gate));
    assert(!wake_gate_request(&gate)); // coalesced while one is in flight
    wake_gate_drain(&gate, fake_recv, &sock);
    // Two datagrams plus the final EWOULDBLOCK call, with the flag cleared
    // before each recv pass.
    assert(sock.recv_calls == 3);
    assert(sock.seen_cleared);
    assert(!atomic_load(&gate.pending));
    assert(!sock.datagrams);
    // A request after the drain sends again.
    assert(wake_gate_request(&gate));
}

static void test_race_during_drain_never_strands_flag(void)
{
    wake_gate_t gate = { 0 };
    fake_socket_t sock = { .gate = &gate, .datagrams = 1, .race_at_call = 1 };
    assert(wake_gate_request(&gate));
    wake_gate_drain(&gate, fake_recv, &sock);
    // The racing producer set pending=true and queued a second datagram during
    // recv #1; draining clears pending again before recv #2 and #3 so pending
    // is never stranded true with an empty socket.
    assert(sock.recv_calls == 3);
    assert(!sock.datagrams);
    assert(!atomic_load(&gate.pending));
}

static void test_race_after_empty_recv_wakes_select(void)
{
    wake_gate_t gate = { 0 };
    fake_socket_t sock = { .gate = &gate, .datagrams = 1, .late_race_at_call = 2 };
    assert(wake_gate_request(&gate));
    wake_gate_drain(&gate, fake_recv, &sock);
    // Because drain cleared pending before the empty recv #2, a producer racing
    // right after recv #2 sees pending==false and queues a fresh datagram that
    // stays readable for the upcoming select().
    assert(sock.recv_calls == 2);
    assert(sock.late_race_sent);
    assert(sock.datagrams == 1);
    assert(atomic_load(&gate.pending));

    // Next drain consumes that datagram cleanly.
    sock.late_race_at_call = 0;
    wake_gate_drain(&gate, fake_recv, &sock);
    assert(!sock.datagrams && !atomic_load(&gate.pending));
}

static void test_send_failure_retries(void)
{
    wake_gate_t gate = { 0 };
    fake_socket_t sock = { .gate = &gate };
    assert(wake_gate_request(&gate));
    wake_gate_clear(&gate); // send failed: the next request must try again
    assert(wake_gate_request(&gate));
    assert(sock.datagrams == 0);
    ++sock.datagrams;
    wake_gate_drain(&gate, fake_recv, &sock);
    assert(!atomic_load(&gate.pending));
}

int main(void)
{
    test_clears_before_recv_and_drains_all();
    test_race_during_drain_never_strands_flag();
    test_race_after_empty_recv_wakes_select();
    test_send_failure_retries();
    puts("PASS wake gate clears before recv and never drops or strands a wakeup");
    return 0;
}
