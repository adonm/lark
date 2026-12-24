#include "net_logic.h"

#include <assert.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>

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
    net_backoff_init(&b);
    assert(net_backoff_delay_ms(&b) == NET_BACKOFF_MIN_MS);
}

static void test_terminal_reject_backs_off_but_keeps_retrying(void)
{
    net_backoff_t b;
    net_backoff_init(&b);
    for (int i = 0; i < 8; ++i) {
        net_backoff_failed(&b);
        assert(net_backoff_delay_ms(&b) <= NET_BACKOFF_MAX_MS);
    }
    // Bad token/version never halts the board; it settles at the 30 s cap and
    // recovers as soon as the server accepts a WELCOME.
    assert(net_backoff_delay_ms(&b) == NET_BACKOFF_MAX_MS);
    net_backoff_init(&b);
    assert(net_backoff_delay_ms(&b) == NET_BACKOFF_MIN_MS);
}

static void test_rec_tx_ring_fifo_and_end_reservation(void)
{
    net_rec_slot_t slots[NET_REC_RING_CAP];
    net_rec_ring_t ring;

    // Non-power-of-2 or invalid init arguments must be rejected.
    assert(!net_rec_ring_init(NULL, slots, NET_REC_RING_CAP));
    assert(!net_rec_ring_init(&ring, NULL, NET_REC_RING_CAP));
    assert(!net_rec_ring_init(&ring, slots, 1));
    assert(!net_rec_ring_init(&ring, slots, 3));
    assert(net_rec_ring_init(&ring, slots, NET_REC_RING_CAP));
    assert(net_rec_ring_used(&ring) == 0);
    assert(net_rec_ring_peek(&ring) == NULL);

    // Invalid PCM pushes must fail cleanly.
    uint8_t pcm[LARK_REC_PCM_BYTES];
    memset(pcm, 0x5A, sizeof(pcm));
    assert(!net_rec_ring_push_pcm(&ring, 0, 1, pcm, sizeof(pcm)));
    assert(!net_rec_ring_push_pcm(&ring, 1, 1, NULL, 2));
    assert(!net_rec_ring_push_pcm(&ring, 1, 1, pcm, LARK_REC_PCM_BYTES + 1));
    assert(!net_rec_ring_push_end(&ring, 0, 1, false));

    // Fill all PCM slots (CAP - 1 = 31); the 32nd PCM must drop to reserve space for REC_END.
    for (uint32_t i = 0; i < NET_REC_RING_CAP - 1; ++i) {
        pcm[0] = (uint8_t)i;
        pcm[LARK_REC_PCM_BYTES - 1] = (uint8_t)(0xFFu - i);
        assert(net_rec_ring_push_pcm(&ring, 9, 42, pcm, sizeof(pcm)));
    }
    assert(net_rec_ring_used(&ring) == NET_REC_RING_CAP - 1);
    assert(!net_rec_ring_push_pcm(&ring, 9, 42, pcm, sizeof(pcm)));

    // REC_END must STILL fit in the reserved final slot strictly after all PCM.
    assert(net_rec_ring_push_end(&ring, 9, 42, false));
    assert(net_rec_ring_used(&ring) == NET_REC_RING_CAP);
    // Now ring is completely full.
    assert(!net_rec_ring_push_end(&ring, 9, 42, true));

    // Drain strictly FIFO: 31 REC_PCM slots in exact order, followed by REC_END.
    net_rec_slot_t out;
    for (uint32_t i = 0; i < NET_REC_RING_CAP - 1; ++i) {
        const net_rec_slot_t *peeked = net_rec_ring_peek(&ring);
        assert(peeked != NULL && peeked->kind == NET_REC_SLOT_PCM);
        assert(net_rec_ring_pop(&ring, &out));
        assert(out.kind == NET_REC_SLOT_PCM && out.session == 9 && out.rec_session == 42);
        assert(out.pcm_bytes == LARK_REC_PCM_BYTES);
        assert(out.pcm[0] == (uint8_t)i && out.pcm[LARK_REC_PCM_BYTES - 1] == (uint8_t)(0xFFu - i));
    }
    assert(net_rec_ring_pop(&ring, &out));
    assert(out.kind == NET_REC_SLOT_END && out.session == 9 && out.rec_session == 42 && out.cancelled == 0);
    assert(net_rec_ring_used(&ring) == 0 && !net_rec_ring_pop(&ring, &out));

    // Unsigned index wraparound across UINT_MAX -> 0 stays exact.
    atomic_store(&ring.head, UINT_MAX - 2u);
    atomic_store(&ring.tail, UINT_MAX - 2u);
    for (unsigned i = 0; i < 6; ++i) {
        uint8_t b[4] = { (uint8_t)i, 1, 2, 3 };
        assert(net_rec_ring_push_pcm(&ring, 1, (uint16_t)(10 + i), b, sizeof(b)));
    }
    assert(net_rec_ring_push_end(&ring, 1, 15, true));
    assert(net_rec_ring_used(&ring) == 7);
    for (unsigned i = 0; i < 6; ++i) {
        assert(net_rec_ring_pop(&ring, &out));
        assert(out.kind == NET_REC_SLOT_PCM && out.rec_session == (uint16_t)(10 + i) && out.pcm[0] == (uint8_t)i);
    }
    assert(net_rec_ring_pop(&ring, &out));
    assert(out.kind == NET_REC_SLOT_END && out.rec_session == 15 && out.cancelled == 1);
    assert(net_rec_ring_used(&ring) == 0);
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

static void test_offline_self_heal_policy(void)
{
    int64_t t0 = 10000000LL;
    assert(net_offline_check(t0, 0, false) == NET_OFFLINE_NONE);
    assert(net_offline_check(t0 + 119999000LL, t0, false) == NET_OFFLINE_NONE);
    assert(net_offline_check(t0 + 120000000LL, t0, false) == NET_OFFLINE_CYCLE_WIFI);
    // Once Wi-Fi has already been cycled, do not spam cycles; wait for reboot cap.
    assert(net_offline_check(t0 + 120000000LL, t0, true) == NET_OFFLINE_NONE);
    assert(net_offline_check(t0 + 299999000LL, t0, true) == NET_OFFLINE_NONE);
    assert(net_offline_check(t0 + 300000000LL, t0, true) == NET_OFFLINE_REBOOT);
    assert(net_offline_check(t0 + 300000000LL, t0, false) == NET_OFFLINE_REBOOT);
}

int main(void)
{
    test_backoff_needs_welcome_to_reset();
    test_terminal_reject_backs_off_but_keeps_retrying();
    test_rec_tx_ring_fifo_and_end_reservation();
    test_ack_newest_stream_wins();
    test_rx_watchdog_timeouts();
    test_offline_self_heal_policy();
    puts("PASS reconnect backoff, rec_tx_ring FIFO, TTS ack and RX watchdog policy");
    return 0;
}
