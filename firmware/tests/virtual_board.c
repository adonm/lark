#define _POSIX_C_SOURCE 200809L

// Automated native TCP v2 loopback harness linking real firmware C modules
// (proto, frame LZ4/RAW decoder, touch_gesture, display_logic, net_logic, audio_logic).

#include <arpa/inet.h>
#include <errno.h>
#include <inttypes.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include "audio_logic.h"
#include "board.h"
#include "display_logic.h"
#include "frame.h"
#include "net_logic.h"
#include "peripherals_logic.h"
#include "proto.h"
#include "touch_gesture.h"

enum { IO_TIMEOUT_MS = 10000, REC_CHUNKS = 8, REC_END_DELAY_NS = 25000000L };

typedef struct {
    size_t len;
    uint32_t link_gen;
    uint8_t data[];
} frame_pkt_t;

static uint16_t read_le16(const uint8_t *p) { return (uint16_t)p[0] | ((uint16_t)p[1] << 8); }

static bool parse_u16_lt(const char *s, uint16_t limit, uint16_t *out)
{
    if (!s || !s[0]) return false;
    char *end = NULL;
    errno = 0;
    unsigned long v = strtoul(s, &end, 10);
    if (errno != 0 || !end || *end != '\0' || v >= limit) return false;
    *out = (uint16_t)v;
    return true;
}

static bool send_all(int fd, const uint8_t *buf, size_t len)
{
    for (size_t off = 0; off < len; ) {
        ssize_t n = send(fd, buf + off, len - off, MSG_NOSIGNAL);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        off += (size_t)n;
    }
    return true;
}

static bool send_frame(int fd, uint16_t *seq, uint8_t type, const void *payload, uint32_t len)
{
    uint8_t hdr[LARK_PROTO_HDR_SIZE];
    lark_pack_hdr(hdr, type, (*seq)++, len);
    if (len <= 1024) {
        uint8_t wire[LARK_PROTO_HDR_SIZE + 1024];
        memcpy(wire, hdr, sizeof(hdr));
        if (len) memcpy(wire + sizeof(hdr), payload, len);
        return send_all(fd, wire, sizeof(hdr) + len);
    }
    return send_all(fd, hdr, sizeof(hdr)) && send_all(fd, (const uint8_t *)payload, len);
}

static bool recv_exact(int fd, uint8_t *buf, size_t len)
{
    for (size_t off = 0; off < len; ) {
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        int rc = poll(&pfd, 1, IO_TIMEOUT_MS);
        if (rc < 0 && errno == EINTR) continue;
        if (rc <= 0) return false;
        ssize_t n = recv(fd, buf + off, len - off, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        off += (size_t)n;
    }
    return true;
}

static int connect_loopback(uint16_t port)
{
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    int one = 1;
    (void)setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    struct sockaddr_in addr = { .sin_family = AF_INET, .sin_port = htons(port) };
    if (inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr) != 1 ||
        connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return -1;
    }
    return fd;
}

static uint64_t fnv1a64(const uint8_t *data, size_t len)
{
    uint64_t h = UINT64_C(14695981039346656037);
    for (size_t i = 0; i < len; ++i) h = (h ^ data[i]) * UINT64_C(1099511628211);
    return h;
}

static bool tts_pcm_sink(const void *data, size_t len, void *ctx)
{
    (void)data;
    *(size_t *)ctx += len;
    return true;
}

static bool drain_rec_ring(int fd, uint16_t *tx_seq, net_rec_ring_t *ring, unsigned *rec_sent)
{
    uint8_t wire[sizeof(lark_rec_pcm_hdr_t) + LARK_REC_PCM_BYTES];
    net_rec_slot_t slot;
    while (net_rec_ring_pop(ring, &slot)) {
        if (slot.kind == NET_REC_SLOT_PCM) {
            size_t len = lark_encode_rec_pcm(wire, sizeof(wire), slot.rec_session, slot.pcm, slot.pcm_bytes);
            if (!len || !send_frame(fd, tx_seq, LARK_MSG_REC_PCM, wire, (uint32_t)len)) return false;
            ++(*rec_sent);
        } else if (slot.kind == NET_REC_SLOT_END) {
            struct timespec ts = { .tv_sec = 0, .tv_nsec = REC_END_DELAY_NS };
            (void)nanosleep(&ts, NULL);
            lark_rec_end_t end = { .session = slot.rec_session, .cancelled = slot.cancelled };
            if (!send_frame(fd, tx_seq, LARK_MSG_REC_END, &end, sizeof(end))) return false;
        }
    }
    return true;
}

static bool apply_frame_msg(const uint8_t *payload, size_t len, display_pkt_queue_t *pkt_q,
                            display_state_t *dstate, uint16_t *fb, uint16_t *strip,
                            uint16_t *shown_rev, unsigned *frames, unsigned *partial_frames)
{
    if (len < FRAME_HEADER_SIZE || len > FRAME_PACKET_CAP) return false;
    bool full = read_le16(payload + 4) == FRAME_WIDTH && read_le16(payload + 6) == FRAME_HEIGHT;
    frame_pkt_t *pkt = malloc(sizeof(*pkt) + len);
    if (!pkt) return false;
    pkt->len = len;
    pkt->link_gen = dstate->link_gen;
    memcpy(pkt->data, payload, len);
    if (!display_pkt_queue_push(pkt_q, pkt, full, free)) return false;

    frame_pkt_t *queued = NULL;
    while ((queued = (frame_pkt_t *)display_pkt_queue_pop(pkt_q)) != NULL) {
        frame_decoded_t decoded;
        bool ok = frame_decode(queued->data, queued->len, &decoded);
        if (ok && display_state_note_frame(dstate, queued->link_gen, decoded.rect.rev_lo)) {
            frame_commit(fb, &decoded);
            frame_union(&dstate->dirty_bounds, decoded.rect);
            ++(*frames);
            if (decoded.rect.w < FRAME_WIDTH || decoded.rect.h < FRAME_HEIGHT) ++(*partial_frames);
        }
        free(queued);
        if (!ok) return false;
    }
    display_blit_plan_t plan = display_state_take_blit(dstate);
    if (plan.area.x0 < plan.area.x1 && plan.area.y0 < plan.area.y1) {
        for (int y = plan.area.y0; y < plan.area.y1; ) {
            int rows = display_strip_rows(plan.area, y, DISPLAY_STRIP_ROWS);
            if (rows <= 0 || !frame_copy_strip(strip, fb, plan.area, y, rows)) return false;
            y += rows;
        }
        uint16_t pub_rev = 0;
        if (display_state_finish_blit(dstate, plan, &pub_rev)) *shown_rev = pub_rev;
    }
    return true;
}

int main(int argc, char **argv)
{
    if (argc < 6 || argc > 7) {
        fprintf(stderr, "usage: %s <port> <terminal_id> <token> <tap_x> <tap_y> [fb_dump_path]\n", argv[0]);
        return 2;
    }
    uint16_t port = 0, tap_x = 0, tap_y = 0;
    if (!lark_parse_port(argv[1], strlen(argv[1]), &port) ||
        !parse_u16_lt(argv[4], FRAME_WIDTH, &tap_x) ||
        !parse_u16_lt(argv[5], FRAME_HEIGHT, &tap_y)) {
        fprintf(stderr, "invalid port or tap coordinates\n");
        return 2;
    }

    int exit_code = 1, fd = -1;
    uint16_t *fb = calloc(FRAME_PIXELS, sizeof(uint16_t));
    uint16_t *strip = calloc((size_t)DISPLAY_STRIP_ROWS * FRAME_WIDTH, sizeof(uint16_t));
    uint8_t *rx_buf = malloc(FRAME_PACKET_CAP);
    display_pkt_queue_t pkt_q = { 0 };
    display_state_t dstate = { 0 };
    net_rec_slot_t rec_slots[NET_REC_RING_CAP];
    net_rec_ring_t rec_ring;
    if (!fb || !strip || !rx_buf || !net_rec_ring_init(&rec_ring, rec_slots, NET_REC_RING_CAP)) goto cleanup;
    if ((fd = connect_loopback(port)) < 0) goto cleanup;

    uint16_t tx_seq = 0, shown_rev = 0;
    const uint32_t link_session = 1;
    uint8_t hello_buf[sizeof(lark_hello_t) + 512], hbuf[LARK_PROTO_HDR_SIZE];
    lark_hello_t hello = {
        .proto_version = LARK_PROTO_VERSION,
        .flags = (uint8_t)(LARK_HELLO_BATTERY | LARK_HELLO_AUDIO | LARK_HELLO_LED |
                           LARK_HELLO_BUTTONS | LARK_HELLO_IMU | LARK_HELLO_ENV_SENSOR |
                           LARK_HELLO_MUTE_SWITCH),
        .width = FRAME_WIDTH, .height = FRAME_HEIGHT,
#ifdef LARK_BOX3
        .shape = LARK_SHAPE_RECT,
#else
        .shape = LARK_SHAPE_ROUND,
#endif
    };
    size_t hlen = lark_encode_hello(hello_buf, sizeof(hello_buf), &hello, argv[2], BOARD_NAME, "0.28.0", argv[3]);
    lark_hdr_t hdr;
    lark_welcome_t welcome;
    if (!hlen || !send_frame(fd, &tx_seq, LARK_MSG_HELLO, hello_buf, (uint32_t)hlen) ||
        !recv_exact(fd, hbuf, sizeof(hbuf)) || !lark_unpack_hdr(hbuf, &hdr) ||
        hdr.length > FRAME_PACKET_CAP || (hdr.length && !recv_exact(fd, rx_buf, hdr.length)) ||
        hdr.type != LARK_MSG_WELCOME || !lark_decode_welcome(rx_buf, hdr.length, &welcome) ||
        welcome.proto_version != LARK_PROTO_VERSION) {
        fprintf(stderr, "handshake failed\n");
        goto cleanup;
    }
    display_state_set_link(&dstate, true);
    lark_sensors_t sensors = peripherals_pack_sensors(true, 23.45f, 51.20f, 4120u, false, true);
    if (!send_frame(fd, &tx_seq, LARK_MSG_SENSORS, &sensors, sizeof(sensors))) goto cleanup;

    touch_gesture_t tg = { 0 };
    net_ack_t pending_ack = { 0 };
    audio_tts_splitter_t tts_split = { 0 };
    unsigned frames = 0, partial_frames = 0, rec_sent = 0, tts_ignored = 0;
    bool tap_sent = false, tts_open = false, tts_done = false;
    uint32_t tts_active_id = 0, tts_done_id = 0;
    size_t tts_bytes = 0;

    while (!tts_done) {
        if (!recv_exact(fd, hbuf, sizeof(hbuf)) || !lark_unpack_hdr(hbuf, &hdr)) goto cleanup;
        if (hdr.length > FRAME_PACKET_CAP) {
            for (uint32_t rem = hdr.length; rem > 0; ) {
                uint32_t chunk = rem > FRAME_PACKET_CAP ? FRAME_PACKET_CAP : rem;
                if (!recv_exact(fd, rx_buf, chunk)) goto cleanup;
                if (hdr.type == LARK_MSG_TTS_PCM && tts_open) {
                    (void)audio_tts_feed(&tts_split, rx_buf, chunk, tts_pcm_sink, &tts_bytes);
                }
                rem -= chunk;
            }
            continue;
        }
        if (hdr.length && !recv_exact(fd, rx_buf, hdr.length)) goto cleanup;

        switch (hdr.type) {
        case LARK_MSG_PING:
            if (hdr.length == 4 && !send_frame(fd, &tx_seq, LARK_MSG_PONG, rx_buf, 4)) goto cleanup;
            break;
        case LARK_MSG_FRAME:
            if (!apply_frame_msg(rx_buf, hdr.length, &pkt_q, &dstate, fb, strip,
                                 &shown_rev, &frames, &partial_frames)) goto cleanup;
            if (frames >= 2 && !tap_sent) {
                touch_event_t ev = touch_gesture_update(&tg, true, tap_x, tap_y);
                uint16_t press_rev = shown_rev;
                if (ev.kind != TOUCH_PRESS ||
                    touch_gesture_update(&tg, false, tap_x, tap_y).kind != TOUCH_NONE) goto cleanup;
                ev = touch_gesture_update(&tg, false, tap_x, tap_y);
                lark_tap_t tap = { .x = ev.x, .y = ev.y, .rev_lo = press_rev };
                if (ev.kind != TOUCH_TAP || !send_frame(fd, &tx_seq, LARK_MSG_TAP, &tap, sizeof(tap))) goto cleanup;
                tap_sent = true;
            }
            break;
        case LARK_MSG_REC_CTRL: {
            lark_rec_ctrl_t ctrl;
            if (!lark_decode_rec_ctrl(rx_buf, hdr.length, &ctrl)) goto cleanup;
            if (ctrl.op == LARK_REC_START) {
                int16_t pcm[LARK_REC_PCM_SAMPLES];
                for (size_t i = 0; i < LARK_REC_PCM_SAMPLES; ++i) pcm[i] = (i & 1u) ? 4000 : -4000;
                for (unsigned c = 0; c < REC_CHUNKS; ++c) {
                    if (!net_rec_ring_push_pcm(&rec_ring, link_session, ctrl.session, pcm, sizeof(pcm))) goto cleanup;
                }
                if (!net_rec_ring_push_end(&rec_ring, link_session, ctrl.session, false) ||
                    !drain_rec_ring(fd, &tx_seq, &rec_ring, &rec_sent)) goto cleanup;
            }
            break;
        }
        case LARK_MSG_TTS_CTRL: {
            lark_tts_ctrl_t ctrl;
            if (!lark_decode_tts_ctrl(rx_buf, hdr.length, &ctrl)) goto cleanup;
            if (ctrl.op == LARK_TTS_START) {
                tts_open = true;
                tts_active_id = ctrl.audio_id;
                tts_split = (audio_tts_splitter_t){ 0 };
            } else if (ctrl.op == LARK_TTS_END || ctrl.op == LARK_TTS_STOP) {
                if (!audio_tts_id_matches(tts_open, tts_active_id, ctrl.audio_id)) { ++tts_ignored; break; }
                bool aborted = ctrl.op == LARK_TTS_STOP;
                net_ack_submit(&pending_ack, link_session, tts_active_id, aborted);
                net_ack_t ack;
                if (net_ack_take(&pending_ack, &ack)) {
                    lark_tts_ack_t wire = { .aborted = ack.aborted ? 1u : 0u, .audio_id = ack.audio_id };
                    if (!send_frame(fd, &tx_seq, LARK_MSG_TTS_ACK, &wire, sizeof(wire))) goto cleanup;
                    net_ack_sent(&pending_ack, &ack);
                }
                tts_done_id = tts_active_id;
                tts_open = false;
                tts_active_id = 0;
                if (aborted) goto cleanup;
                tts_done = true;
            }
            break;
        }
        case LARK_MSG_TTS_PCM:
            if (tts_open && !audio_tts_feed(&tts_split, rx_buf, hdr.length, tts_pcm_sink, &tts_bytes)) goto cleanup;
            break;
        case LARK_MSG_LED: {
            lark_led_t led, norm;
            if (!lark_decode_led(rx_buf, hdr.length, &led)) goto cleanup;
            peripherals_led_normalize(&led, &norm);
            lark_input_t inp = { .kind = LARK_INPUT_BUTTON_CLICK, .id = norm.mode, .value = norm.r };
            if (!send_frame(fd, &tx_seq, LARK_MSG_INPUT, &inp, sizeof(inp))) goto cleanup;
            break;
        }
        default:
            break;
        }
    }

    (void)shutdown(fd, SHUT_WR);
    uint8_t drain[64];
    for (struct pollfd pfd = { .fd = fd, .events = POLLIN }; poll(&pfd, 1, 500) > 0; ) {
        if (recv(fd, drain, sizeof(drain), 0) <= 0) break;
    }

    if (argc == 7) {
        FILE *f = fopen(argv[6], "wb");
        if (!f) goto cleanup;
        size_t fb_bytes = (size_t)FRAME_PIXELS * 2;
        bool ok = fwrite(fb, 1, fb_bytes, f) == fb_bytes;
        if (fclose(f) != 0 || !ok) goto cleanup;
    }

    printf("{\"ok\":true,\"board\":\"%s\",\"width\":%d,\"height\":%d,"
           "\"frames\":%u,\"partial_frames\":%u,\"shown_rev\":%u,\"rec_sent\":%u,"
           "\"tts_audio_id\":%" PRIu32 ",\"tts_bytes\":%zu,\"tts_ignored\":%u,"
           "\"fb_fnv64\":\"%016" PRIx64 "\"}\n",
           BOARD_NAME, FRAME_WIDTH, FRAME_HEIGHT, frames, partial_frames, (unsigned)shown_rev,
           rec_sent, tts_done_id, tts_bytes, tts_ignored,
           fnv1a64((const uint8_t *)fb, (size_t)FRAME_PIXELS * 2));
    exit_code = 0;

cleanup:
    display_pkt_queue_clear(&pkt_q, free);
    if (fd >= 0) close(fd);
    free(rx_buf);
    free(strip);
    free(fb);
    return exit_code;
}
