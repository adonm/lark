#include "proto.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "testdata/proto_fixtures.h"

static bool lark_rtp_decode(const uint8_t *src, size_t len, uint8_t *pt, uint16_t *seq, uint32_t *ts, uint32_t *ssrc)
{
    if (!src || len < LARK_RTP_HDR_SIZE || src[0] != LARK_RTP_VERSION_BYTE) return false;
    if (pt) *pt = src[1] & 0x7F;
    if (seq) *seq = ((uint16_t)src[2] << 8) | (uint16_t)src[3];
    if (ts) *ts = ((uint32_t)src[4] << 24) | ((uint32_t)src[5] << 16) | ((uint32_t)src[6] << 8) | (uint32_t)src[7];
    if (ssrc) *ssrc = ((uint32_t)src[8] << 24) | ((uint32_t)src[9] << 16) | ((uint32_t)src[10] << 8) | (uint32_t)src[11];
    return true;
}

static void test_tcp_header(void)
{
    uint8_t buf[LARK_PROTO_HDR_SIZE];
    lark_pack_hdr(buf, LARK_MSG_FRAME, 0x1234, 4096);
    assert(buf[0] == LARK_PROTO_MAGIC);
    assert(buf[1] == LARK_MSG_FRAME);
    assert(buf[2] == 0x34 && buf[3] == 0x12);
    assert(buf[4] == 0x00 && buf[5] == 0x10 && buf[6] == 0x00 && buf[7] == 0x00);

    lark_hdr_t hdr = { 0 };
    assert(lark_unpack_hdr(buf, &hdr));
    assert(hdr.magic == LARK_PROTO_MAGIC);
    assert(hdr.type == LARK_MSG_FRAME);
    assert(hdr.seq == 0x1234);
    assert(hdr.length == 4096);

    // Reject bad magic
    buf[0] = 0x4D;
    assert(!lark_unpack_hdr(buf, &hdr));

    // Reject oversized payload (> 320 KB)
    lark_pack_hdr(buf, LARK_MSG_FRAME, 1, LARK_PROTO_MAX_PAYLOAD + 1);
    assert(!lark_unpack_hdr(buf, &hdr));

    // Accept exact max payload
    lark_pack_hdr(buf, LARK_MSG_FRAME, 1, LARK_PROTO_MAX_PAYLOAD);
    assert(lark_unpack_hdr(buf, &hdr));
    assert(hdr.length == LARK_PROTO_MAX_PAYLOAD);
}

static void test_rtp_header(void)
{
    uint8_t pkt[LARK_RTP_PACKET_BYTES];
    lark_rtp_encode(pkt, LARK_RTP_PT_REC_PCM, 0xABCD, 0x11223344u, 0xDEADBEEFu);
    assert(pkt[0] == 0x80);
    assert(pkt[1] == LARK_RTP_PT_REC_PCM);
    assert(pkt[2] == 0xAB && pkt[3] == 0xCD);
    assert(pkt[4] == 0x11 && pkt[5] == 0x22 && pkt[6] == 0x33 && pkt[7] == 0x44);
    assert(pkt[8] == 0xDE && pkt[9] == 0xAD && pkt[10] == 0xBE && pkt[11] == 0xEF);

    uint8_t pt = 0;
    uint16_t seq = 0;
    uint32_t ts = 0, ssrc = 0;
    assert(lark_rtp_decode(pkt, sizeof(pkt), &pt, &seq, &ts, &ssrc));
    assert(pt == LARK_RTP_PT_REC_PCM);
    assert(seq == 0xABCD);
    assert(ts == 0x11223344u);
    assert(ssrc == 0xDEADBEEFu);

    assert(!lark_rtp_decode(pkt, LARK_RTP_HDR_SIZE - 1, &pt, &seq, &ts, &ssrc));
    pkt[0] = 0x00;
    assert(!lark_rtp_decode(pkt, sizeof(pkt), &pt, &seq, &ts, &ssrc));
}

static void test_url_parsing(void)
{
    char host[128];
    uint16_t port = 0;

    assert(lark_parse_edge_url("http://192.168.1.42:8765", host, sizeof(host), &port));
    assert(strcmp(host, "192.168.1.42") == 0 && port == 8766);

    assert(lark_parse_edge_url("10.0.0.5", host, sizeof(host), &port));
    assert(strcmp(host, "10.0.0.5") == 0 && port == 8766);

    assert(lark_parse_edge_url("edge.local:9001", host, sizeof(host), &port));
    assert(strcmp(host, "edge.local") == 0 && port == 9001);

    assert(lark_parse_edge_url("lark://10.0.0.5:9001", host, sizeof(host), &port));
    assert(strcmp(host, "10.0.0.5") == 0 && port == 9001);

    assert(lark_parse_edge_url("lark://lark.local", host, sizeof(host), &port));
    assert(strcmp(host, "lark.local") == 0 && port == 8766);

    assert(lark_parse_edge_url("lark://[::1]:7777", host, sizeof(host), &port));
    assert(strcmp(host, "::1") == 0 && port == 7777);

    assert(!lark_parse_edge_url("https://edge.local:8443/", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("ws://10.0.0.5:8765/ws", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("wss://10.0.0.5:8765/ws", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("ftp://10.0.0.5", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("http://user@10.0.0.5:8765", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://10.0.0.5:99999", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://10.0.0.5: 8766", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://10.0.0.5:+8766", host, sizeof(host), &port));
    assert(!lark_parse_edge_url("lark://[::1]:+7777", host, sizeof(host), &port));
}

// Each fixture below was produced by the Go codec from lark/protospec/spec.go.
// Firmware TX messages must encode byte-for-byte identically to the Go fixtures;
// firmware RX messages must decode the Go fixtures to the exact sample fields.
static void test_tx_fixtures(void)
{
    uint8_t buf[128];

    lark_hello_t h = {
        .proto_version = FIXTURE_HELLO_PROTO_VERSION,
        .kind = FIXTURE_HELLO_KIND,
        .caps_mask = FIXTURE_HELLO_CAPS_MASK,
        .display_formats = FIXTURE_HELLO_DISPLAY_FORMATS,
        .frame_codecs = FIXTURE_HELLO_FRAME_CODECS,
        .width = FIXTURE_HELLO_WIDTH,
        .height = FIXTURE_HELLO_HEIGHT,
        .shape = FIXTURE_HELLO_SHAPE,
        .flags = FIXTURE_HELLO_FLAGS,
        .udp_port = FIXTURE_HELLO_UDP_PORT,
    };
    size_t n = lark_encode_hello(buf, sizeof(buf), &h, FIXTURE_HELLO_ID_LEN, FIXTURE_HELLO_COMP_LEN,
                                 FIXTURE_HELLO_BOARD_LEN, FIXTURE_HELLO_FW_LEN, FIXTURE_HELLO_TOK_LEN);
    assert(n == PROTO_FIXTURE_HELLO_LEN && memcmp(buf, proto_fixture_hello, n) == 0);
    assert(lark_encode_hello(buf, 10, &h, FIXTURE_HELLO_ID_LEN, FIXTURE_HELLO_COMP_LEN,
                             FIXTURE_HELLO_BOARD_LEN, FIXTURE_HELLO_FW_LEN, FIXTURE_HELLO_TOK_LEN) == 0);

    lark_resume_t r = { .proto_version = FIXTURE_RESUME_PROTO_VERSION, .reserved0 = 0xdeadbeefu };
    for (int i = 0; i < LARK_RESUME_TOKEN_LEN; ++i) r.resume_token[i] = (uint8_t)(i + 1);
    n = lark_encode_resume(buf, sizeof(buf), &r, FIXTURE_RESUME_ID_LEN);
    assert(n == PROTO_FIXTURE_RESUME_LEN && memcmp(buf, proto_fixture_resume, n) == 0);
    assert(lark_encode_resume(buf, 10, &r, FIXTURE_RESUME_ID_LEN) == 0);

    lark_telemetry_t t = {
        .wifi_rssi = FIXTURE_TELEMETRY_WIFI_RSSI,
        .battery_pct = FIXTURE_TELEMETRY_BATTERY_PCT,
        .charging = FIXTURE_TELEMETRY_CHARGING,
        .cpu_pct = FIXTURE_TELEMETRY_CPU_PCT,
        .flags = FIXTURE_TELEMETRY_FLAGS,
        .pad = FIXTURE_TELEMETRY_PAD,
        .free_heap = FIXTURE_TELEMETRY_FREE_HEAP,
        .uptime_s = FIXTURE_TELEMETRY_UPTIME_S,
    };
    assert(sizeof(t) == PROTO_FIXTURE_TELEMETRY_LEN && memcmp(&t, proto_fixture_telemetry, sizeof(t)) == 0);

    lark_pointer_t p = {
        .kind = FIXTURE_POINTER_KIND,
        .pad = FIXTURE_POINTER_PAD,
        .x = FIXTURE_POINTER_X,
        .y = FIXTURE_POINTER_Y,
        .rev_lo = FIXTURE_POINTER_REV_LO,
    };
    assert(sizeof(p) == PROTO_FIXTURE_POINTER_LEN && memcmp(&p, proto_fixture_pointer, sizeof(p)) == 0);

    lark_rec_start_t rs = { .session = FIXTURE_REC_START_SESSION, .target_len = strlen(FIXTURE_REC_START_TARGET_LEN) };
    assert(sizeof(rs) + rs.target_len == PROTO_FIXTURE_REC_START_LEN);
    assert(memcmp(&rs, proto_fixture_rec_start, sizeof(rs)) == 0);
    assert(memcmp(proto_fixture_rec_start + sizeof(rs), FIXTURE_REC_START_TARGET_LEN, rs.target_len) == 0);

    lark_rec_end_t re = {
        .session = FIXTURE_REC_END_SESSION,
        .cancelled = FIXTURE_REC_END_CANCELLED,
        .target_len = strlen(FIXTURE_REC_END_TARGET_LEN),
    };
    assert(sizeof(re) + re.target_len == PROTO_FIXTURE_REC_END_LEN);
    assert(memcmp(&re, proto_fixture_rec_end, sizeof(re)) == 0);
    assert(memcmp(proto_fixture_rec_end + sizeof(re), FIXTURE_REC_END_TARGET_LEN, re.target_len) == 0);

    lark_tts_ack_t ack = { .aborted = FIXTURE_TTS_ACK_ABORTED, .audio_id = FIXTURE_TTS_ACK_AUDIO_ID };
    assert(sizeof(ack) == PROTO_FIXTURE_TTS_ACK_LEN && memcmp(&ack, proto_fixture_tts_ack, sizeof(ack)) == 0);

    lark_pong_t pong = { .payload = { 0xAA, 0xBB, 0xCC, 0xDD } };
    assert(sizeof(pong) == PROTO_FIXTURE_PONG_LEN && memcmp(&pong, proto_fixture_pong, sizeof(pong)) == 0);
}

static void test_rx_fixtures(void)
{
    lark_welcome_t w;
    char tid[32], cid[32];
    assert(lark_decode_welcome(proto_fixture_welcome, sizeof(proto_fixture_welcome), &w,
                               tid, sizeof(tid), cid, sizeof(cid)));
    assert(w.proto_version == FIXTURE_WELCOME_PROTO_VERSION && w.flags == FIXTURE_WELCOME_FLAGS);
    assert(w.udp_port == FIXTURE_WELCOME_UDP_PORT && w.ssrc == FIXTURE_WELCOME_SSRC);
    assert(w.max_msg_bytes == FIXTURE_WELCOME_MAX_MSG_BYTES && w.resume_window_ms == FIXTURE_WELCOME_RESUME_WINDOW_MS);
    assert(w.resume_token[0] == 1 && w.resume_token[15] == 16);
    assert(strcmp(tid, FIXTURE_WELCOME_ID_LEN) == 0 && strcmp(cid, FIXTURE_WELCOME_COMP_LEN) == 0);
    assert(!lark_decode_welcome(proto_fixture_welcome, sizeof(proto_fixture_welcome) - 1, &w,
                                tid, sizeof(tid), cid, sizeof(cid)));

    lark_reject_t rej;
    char msg[32];
    assert(lark_decode_reject(proto_fixture_reject, sizeof(proto_fixture_reject), &rej, msg, sizeof(msg)));
    assert(rej.reason == FIXTURE_REJECT_REASON && strcmp(msg, FIXTURE_REJECT_MSG_LEN) == 0);
    assert(!lark_decode_reject(proto_fixture_reject, sizeof(proto_fixture_reject) - 1, &rej, msg, sizeof(msg)));

    lark_rec_ctrl_t rc;
    char target[32];
    assert(lark_decode_rec_ctrl(proto_fixture_rec_ctrl, sizeof(proto_fixture_rec_ctrl), &rc, target, sizeof(target)));
    assert(rc.op == FIXTURE_REC_CTRL_OP && rc.flags == FIXTURE_REC_CTRL_FLAGS);
    assert(rc.session == FIXTURE_REC_CTRL_SESSION && strcmp(target, FIXTURE_REC_CTRL_TARGET_LEN) == 0);
    assert(!lark_decode_rec_ctrl(proto_fixture_rec_ctrl, sizeof(proto_fixture_rec_ctrl) - 1, &rc, target, sizeof(target)));

    lark_tts_ctrl_t tc;
    assert(lark_decode_tts_ctrl(proto_fixture_tts_ctrl, sizeof(proto_fixture_tts_ctrl), &tc));
    assert(tc.op == FIXTURE_TTS_CTRL_OP && tc.audio_id == FIXTURE_TTS_CTRL_AUDIO_ID);
    assert(!lark_decode_tts_ctrl(proto_fixture_tts_ctrl, sizeof(proto_fixture_tts_ctrl) - 1, &tc));

    lark_ping_t ping;
    assert(sizeof(ping) == PROTO_FIXTURE_PING_LEN);
    memcpy(&ping, proto_fixture_ping, sizeof(ping));
    assert(ping.payload[0] == 0xAA && ping.payload[3] == 0xDD);

    lark_chime_t chime;
    assert(sizeof(chime) == PROTO_FIXTURE_CHIME_LEN);
    memcpy(&chime, proto_fixture_chime, sizeof(chime));
    assert(chime.kind == FIXTURE_CHIME_KIND);

    lark_power_t power;
    assert(sizeof(power) == PROTO_FIXTURE_POWER_LEN);
    memcpy(&power, proto_fixture_power, sizeof(power));
    assert(power.level == FIXTURE_POWER_LEVEL);

    lark_volume_t vol;
    assert(PROTO_FIXTURE_VOLUME_LEN >= sizeof(vol));
    memcpy(&vol, proto_fixture_volume, sizeof(vol));
    assert(vol.level == FIXTURE_VOLUME_LEVEL && vol.persist == FIXTURE_VOLUME_PERSIST);
    assert(sizeof(vol) + vol.id_len + vol.comp_len == PROTO_FIXTURE_VOLUME_LEN);

    lark_status_t status;
    assert(sizeof(status) == PROTO_FIXTURE_STATUS_LEN);
    memcpy(&status, proto_fixture_status, sizeof(status));
    assert(status.state == FIXTURE_STATUS_STATE && status.reserved3_len == 0);

    lark_voice_owner_t owner;
    assert(PROTO_FIXTURE_VOICE_OWNER_LEN >= sizeof(owner));
    memcpy(&owner, proto_fixture_voice_owner, sizeof(owner));
    assert(sizeof(owner) + owner.comp_len + owner.term_len == PROTO_FIXTURE_VOICE_OWNER_LEN);
}

int main(void)
{
    test_tcp_header();
    test_rtp_header();
    test_url_parsing();
    test_tx_fixtures();
    test_rx_fixtures();
    printf("PASS host proto tests\n");
    return 0;
}
