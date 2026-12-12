#include "net_logic.h"

#include <assert.h>
#include <stdio.h>

static void test_backoff_needs_welcome_to_reset(void)
{
    net_backoff_t b;
    net_backoff_init(&b);
    assert(net_backoff_delay_ms(&b) == NET_BACKOFF_MIN_MS);
    const int want[] = { 2000, 4000, 8000, 16000, 30000, 30000 };
    for (size_t i = 0; i < sizeof(want) / sizeof(want[0]); ++i) {
        net_backoff_failed(&b);
        assert(net_backoff_delay_ms(&b) == want[i]);
    }

    // A drop before WELCOME keeps the grown delay; only WELCOME restarts it.
    net_backoff_failed(&b);
    assert(net_backoff_delay_ms(&b) == NET_BACKOFF_MAX_MS);
    net_backoff_connected(&b);
    assert(net_backoff_delay_ms(&b) == NET_BACKOFF_MIN_MS);
}

static void test_terminal_reject_backs_off_but_keeps_retrying(void)
{
    net_backoff_t b;
    net_backoff_init(&b);
    for (int i = 0; i < 8; ++i) {
        net_backoff_rejected(&b);
        assert(net_backoff_delay_ms(&b) <= NET_BACKOFF_MAX_MS);
    }
    // Bad token/version never halts the board; it settles at the 30 s cap and
    // recovers as soon as the server accepts a WELCOME.
    assert(net_backoff_delay_ms(&b) == NET_BACKOFF_MAX_MS);
    net_backoff_connected(&b);
    assert(net_backoff_delay_ms(&b) == NET_BACKOFF_MIN_MS);
}

static void test_upload_drops_until_limit(void)
{
    net_upload_t u;
    net_upload_init(&u);
    for (unsigned i = 1; i < NET_UPLOAD_FAIL_LIMIT; ++i) {
        assert(net_upload_result(&u, false, NET_UPLOAD_FAIL_LIMIT) == NET_UPLOAD_DROPPED);
    }
    assert(net_upload_result(&u, true, NET_UPLOAD_FAIL_LIMIT) == NET_UPLOAD_SENT);
    // One good datagram resets the consecutive-failure budget.
    for (unsigned i = 1; i < NET_UPLOAD_FAIL_LIMIT; ++i) {
        assert(net_upload_result(&u, false, NET_UPLOAD_FAIL_LIMIT) == NET_UPLOAD_DROPPED);
    }
    assert(net_upload_result(&u, false, NET_UPLOAD_FAIL_LIMIT) == NET_UPLOAD_CANCELLED);
    assert(net_upload_result(&u, true, NET_UPLOAD_FAIL_LIMIT) == NET_UPLOAD_SENT);
}

static void test_ack_newest_stream_wins(void)
{
    net_ack_t ack = { 0 }, out;
    assert(!net_ack_take(&ack, &out));
    net_ack_submit(&ack, 4, 10, false);
    assert(net_ack_take(&ack, &out) && out.session == 4 && out.audio_id == 10 && !out.aborted);
    // Still pending until the frame is sent.
    assert(net_ack_take(&ack, &out));
    net_ack_sent(&ack, &out);
    assert(!net_ack_take(&ack, &out));

    // A late abort cannot retract a queued completion.
    net_ack_submit(&ack, 4, 10, false);
    net_ack_submit(&ack, 4, 10, true);
    assert(net_ack_take(&ack, &out) && !out.aborted);

    // A newer stream replaces an unsent ack, including an aborted one.
    net_ack_submit(&ack, 4, 10, true);
    net_ack_submit(&ack, 4, 11, false);
    assert(net_ack_take(&ack, &out) && out.audio_id == 11 && !out.aborted);

    // Completing the send of an older ack must not clobber a newer ack that
    // arrived while the older frame was being written to the socket.
    net_ack_t stale = { .pending = true, .session = 4, .audio_id = 10, .aborted = true };
    net_ack_sent(&ack, &stale);
    assert(net_ack_take(&ack, &out) && out.audio_id == 11 && !out.aborted);
    net_ack_t wrong_flag = { .pending = true, .session = 4, .audio_id = 11, .aborted = true };
    net_ack_sent(&ack, &wrong_flag);
    assert(net_ack_take(&ack, &out) && out.audio_id == 11 && !out.aborted);
    net_ack_t wrong_sess = { .pending = true, .session = 3, .audio_id = 11, .aborted = false };
    net_ack_sent(&ack, &wrong_sess);
    assert(net_ack_take(&ack, &out) && out.audio_id == 11 && !out.aborted);
    net_ack_sent(&ack, &out);
    assert(!net_ack_take(&ack, &out));

    // A new socket session invalidates the old stream's ack.
    net_ack_submit(&ack, 5, 12, true);
    assert(net_ack_take(&ack, &out) && out.session == 5 && out.aborted);

    // Invalid ids never enter the slot.
    net_ack_sent(&ack, &out);
    net_ack_submit(&ack, 0, 12, false);
    net_ack_submit(&ack, 5, 0, false);
    assert(!net_ack_take(&ack, &out));
}

static void test_rx_watchdog_timeouts(void)
{
    assert(net_rx_timeout_ms(false, false) == NET_HANDSHAKE_TIMEOUT_MS);
    assert(net_rx_timeout_ms(false, true) == NET_HANDSHAKE_TIMEOUT_MS);
    assert(net_rx_timeout_ms(true, false) == NET_RX_TIMEOUT_AWAKE_MS);
    assert(net_rx_timeout_ms(true, true) == NET_RX_TIMEOUT_SLEEPING_MS);

    int64_t t0 = 1000000LL;
    assert(!net_rx_timed_out(t0 + 5000000LL, t0, false, false));
    assert(net_rx_timed_out(t0 + 5000001LL, t0, false, false));
    assert(net_rx_timed_out(t0 + 5000001LL, t0, false, true));

    assert(!net_rx_timed_out(t0 + 35000000LL, t0, true, false));
    assert(net_rx_timed_out(t0 + 35000001LL, t0, true, false));

    assert(!net_rx_timed_out(t0 + 75000000LL, t0, true, true));
    assert(net_rx_timed_out(t0 + 75000001LL, t0, true, true));
}

int main(void)
{
    test_backoff_needs_welcome_to_reset();
    test_terminal_reject_backs_off_but_keeps_retrying();
    test_upload_drops_until_limit();
    test_ack_newest_stream_wins();
    test_rx_watchdog_timeouts();
    puts("PASS reconnect backoff, upload drops, TTS ack and RX watchdog policy");
    return 0;
}
