#include "proto.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "testdata/proto_fixtures.h"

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

    // Match TypeScript encodeEnvelope fixture byte-for-byte.
    uint8_t env[PROTO_FIXTURE_ENVELOPE_TAP_LEN];
    lark_pack_hdr(env, LARK_MSG_TAP, FIXTURE_ENVELOPE_TAP_SEQ, PROTO_FIXTURE_TAP_LEN);
    memcpy(env + LARK_PROTO_HDR_SIZE, proto_fixture_tap, PROTO_FIXTURE_TAP_LEN);
    assert(memcmp(env, proto_fixture_envelope_tap, sizeof(env)) == 0);
    assert(lark_unpack_hdr(proto_fixture_envelope_tap, &hdr));
    assert(hdr.type == LARK_MSG_TAP && hdr.seq == FIXTURE_ENVELOPE_TAP_SEQ && hdr.length == PROTO_FIXTURE_TAP_LEN);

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

// Each fixture matches blood/crates/lark_proto/src/lib.blood byte-for-byte.
static void test_tx_fixtures(void)
{
    uint8_t buf[128];

    lark_hello_t h = {
        .proto_version = FIXTURE_HELLO_PROTO_VERSION,
        .flags = FIXTURE_HELLO_FLAGS,
        .width = FIXTURE_HELLO_WIDTH,
        .height = FIXTURE_HELLO_HEIGHT,
        .shape = FIXTURE_HELLO_SHAPE,
    };
    size_t n = lark_encode_hello(buf, sizeof(buf), &h, FIXTURE_HELLO_ID, FIXTURE_HELLO_BOARD,
                                 FIXTURE_HELLO_FW, FIXTURE_HELLO_TOK);
    assert(n == PROTO_FIXTURE_HELLO_LEN && memcmp(buf, proto_fixture_hello, n) == 0);
    assert(lark_encode_hello(buf, 10, &h, FIXTURE_HELLO_ID, FIXTURE_HELLO_BOARD,
                             FIXTURE_HELLO_FW, FIXTURE_HELLO_TOK) == 0);

    lark_telemetry_t t = {
        .wifi_rssi = FIXTURE_TELEMETRY_WIFI_RSSI,
        .battery_pct = FIXTURE_TELEMETRY_BATTERY_PCT,
        .cpu_pct = FIXTURE_TELEMETRY_CPU_PCT,
        .flags = FIXTURE_TELEMETRY_FLAGS,
        .free_heap = FIXTURE_TELEMETRY_FREE_HEAP,
        .uptime_s = FIXTURE_TELEMETRY_UPTIME_S,
    };
    assert(sizeof(t) == PROTO_FIXTURE_TELEMETRY_LEN && memcmp(&t, proto_fixture_telemetry, sizeof(t)) == 0);

    lark_tap_t tap = {
        .x = FIXTURE_TAP_X,
        .y = FIXTURE_TAP_Y,
        .rev_lo = FIXTURE_TAP_REV_LO,
    };
    assert(sizeof(tap) == PROTO_FIXTURE_TAP_LEN && memcmp(&tap, proto_fixture_tap, sizeof(tap)) == 0);

    const uint8_t pcm[] = { 0x01, 0x80, 0xFF, 0x7F, 0x34, 0x12 };
    n = lark_encode_rec_pcm(buf, sizeof(buf), FIXTURE_REC_PCM_SESSION, pcm, sizeof(pcm));
    assert(n == PROTO_FIXTURE_REC_PCM_LEN && memcmp(buf, proto_fixture_rec_pcm, n) == 0);
    assert(lark_encode_rec_pcm(buf, sizeof(pcm) + 1, FIXTURE_REC_PCM_SESSION, pcm, sizeof(pcm)) == 0);
    assert(lark_encode_rec_pcm(buf, sizeof(buf), FIXTURE_REC_PCM_SESSION, NULL, 2) == 0);
    assert(lark_encode_rec_pcm(buf, sizeof(buf), FIXTURE_REC_PCM_SESSION, NULL, 0) == sizeof(lark_rec_pcm_hdr_t));

    lark_rec_end_t re = {
        .session = FIXTURE_REC_END_SESSION,
        .cancelled = FIXTURE_REC_END_CANCELLED,
    };
    assert(sizeof(re) == PROTO_FIXTURE_REC_END_LEN && memcmp(&re, proto_fixture_rec_end, sizeof(re)) == 0);

    lark_tts_ack_t ack = { .aborted = FIXTURE_TTS_ACK_ABORTED, .audio_id = FIXTURE_TTS_ACK_AUDIO_ID };
    assert(sizeof(ack) == PROTO_FIXTURE_TTS_ACK_LEN && memcmp(&ack, proto_fixture_tts_ack, sizeof(ack)) == 0);

    lark_pong_t pong = { .payload = { 0xAA, 0xBB, 0xCC, 0xDD } };
    assert(sizeof(pong) == PROTO_FIXTURE_PONG_LEN && memcmp(&pong, proto_fixture_pong, sizeof(pong)) == 0);

    lark_input_t inp = {
        .kind = FIXTURE_INPUT_KIND,
        .id = FIXTURE_INPUT_ID,
        .value = FIXTURE_INPUT_VALUE,
    };
    assert(sizeof(inp) == PROTO_FIXTURE_INPUT_LEN && memcmp(&inp, proto_fixture_input, sizeof(inp)) == 0);

    lark_sensors_t sens = {
        .temp_c_x100 = FIXTURE_SENSORS_TEMP_C_X100,
        .humidity_x100 = FIXTURE_SENSORS_HUMIDITY_X100,
        .battery_mv = FIXTURE_SENSORS_BATTERY_MV,
        .flags = FIXTURE_SENSORS_FLAGS,
        .reserved = 0,
    };
    assert(sizeof(sens) == PROTO_FIXTURE_SENSORS_LEN && memcmp(&sens, proto_fixture_sensors, sizeof(sens)) == 0);
}

static void test_rx_fixtures(void)
{
    lark_welcome_t w = { 0 };
    assert(lark_decode_welcome(proto_fixture_welcome, sizeof(proto_fixture_welcome), &w));
    assert(w.proto_version == FIXTURE_WELCOME_PROTO_VERSION);
    assert(!lark_decode_welcome(proto_fixture_welcome, 0, &w));
    uint8_t extra[8] = { 0 };
    assert(!lark_decode_welcome(extra, 2, &w));

    lark_reject_t rej = { 0 };
    char msg[32];
    assert(lark_decode_reject(proto_fixture_reject, sizeof(proto_fixture_reject), &rej, msg, sizeof(msg)));
    assert(rej.reason == FIXTURE_REJECT_REASON && strcmp(msg, FIXTURE_REJECT_MSG) == 0);
    assert(!lark_decode_reject(proto_fixture_reject, sizeof(proto_fixture_reject) - 1, &rej, msg, sizeof(msg)));

    lark_frame_t frame = { 0 };
    assert(PROTO_FIXTURE_FRAME_LEN > sizeof(frame));
    memcpy(&frame, proto_fixture_frame, sizeof(frame));
    assert(frame.x == FIXTURE_FRAME_X && frame.y == FIXTURE_FRAME_Y);
    assert(frame.w == FIXTURE_FRAME_W && frame.h == FIXTURE_FRAME_H);
    assert(frame.rev_lo == FIXTURE_FRAME_REV_LO && frame.codec == FIXTURE_FRAME_CODEC);

    lark_rec_ctrl_t rc = { 0 };
    assert(lark_decode_rec_ctrl(proto_fixture_rec_ctrl, sizeof(proto_fixture_rec_ctrl), &rc));
    assert(rc.op == FIXTURE_REC_CTRL_OP && rc.session == FIXTURE_REC_CTRL_SESSION);
    assert(!lark_decode_rec_ctrl(proto_fixture_rec_ctrl, sizeof(proto_fixture_rec_ctrl) - 1, &rc));
    assert(!lark_decode_rec_ctrl(extra, sizeof(rc) + 1, &rc));

    lark_tts_ctrl_t tc = { 0 };
    assert(lark_decode_tts_ctrl(proto_fixture_tts_ctrl, sizeof(proto_fixture_tts_ctrl), &tc));
    assert(tc.op == FIXTURE_TTS_CTRL_OP && tc.audio_id == FIXTURE_TTS_CTRL_AUDIO_ID);
    assert(!lark_decode_tts_ctrl(proto_fixture_tts_ctrl, sizeof(proto_fixture_tts_ctrl) - 1, &tc));
    assert(!lark_decode_tts_ctrl(extra, sizeof(tc) + 1, &tc));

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
    assert(sizeof(vol) == PROTO_FIXTURE_VOLUME_LEN);
    memcpy(&vol, proto_fixture_volume, sizeof(vol));
    assert(vol.level == FIXTURE_VOLUME_LEVEL);

    lark_led_t led = { 0 };
    assert(lark_decode_led(proto_fixture_led, sizeof(proto_fixture_led), &led));
    assert(led.mode == FIXTURE_LED_MODE && led.r == FIXTURE_LED_R &&
           led.g == FIXTURE_LED_G && led.b == FIXTURE_LED_B &&
           led.period_ms == FIXTURE_LED_PERIOD_MS);
    assert(!lark_decode_led(proto_fixture_led, sizeof(proto_fixture_led) - 1, &led));
    assert(!lark_decode_led(extra, sizeof(led) + 1, &led));

    // TICKER (19-byte header + optional pixels) and VU (17-byte fixed) wire layouts.
    const uint8_t ticker_wire[] = {
        0x40, 0x00, 0xd4, 0x00, 0xe8, 0x00, 0x1e, 0x00,
        0x00, 0x02, 0x91, 0x00, 0x5e, 0x01, 0x30, 0x00,
        0x23, 0x19, 0x00, 0x19, 0x23, 0xff, 0xff,
    };
    lark_ticker_t tk = { 0 };
    assert(lark_decode_ticker(ticker_wire, sizeof(ticker_wire), &tk));
    assert(tk.x == 64 && tk.y == 212 && tk.view_w == 232 && tk.h == 30);
    assert(tk.strip_w == 512 && tk.speed_px_s == 145 && tk.hold_ms == 350 && tk.gap_px == 48);
    assert(tk.bg_rgb565 == 0x1923 && tk.codec == LARK_CODEC_RAW);
    assert(!lark_decode_ticker(ticker_wire, sizeof(lark_ticker_t) - 1, &tk));

    const uint8_t vu_wire[] = {
        0x02, 0x58, 0x00, 0xbc, 0x00, 0xd0, 0x00, 0x0c, 0x00,
        0x02, 0x11, 0x47, 0x3a, 0x14, 0x56, 0x7b, 0xf7,
    };
    lark_vu_t vu = { 0 };
    assert(lark_decode_vu(vu_wire, sizeof(vu_wire), &vu));
    assert(vu.mode == LARK_VU_SPEAKER && vu.x == 88 && vu.y == 188 && vu.w == 208 && vu.h == 12);
    assert(vu.bg_rgb565 == 0x1102 && vu.dim_rgb565 == 0x3a47 &&
           vu.active_rgb565 == 0x5614 && vu.peak_rgb565 == 0xf77b);
    assert(!lark_decode_vu(vu_wire, sizeof(vu_wire) - 1, &vu));
    uint8_t vu_over[sizeof(vu_wire) + 1] = { 0 };
    assert(!lark_decode_vu(vu_over, sizeof(vu_over), &vu));
}

int main(void)
{
    test_tcp_header();
    test_url_parsing();
    test_tx_fixtures();
    test_rx_fixtures();
    assert(LARK_MSG_UI_STATE == 0x90);
    printf("PASS host proto tests (v2, 23 message layouts)\n");
    return 0;
}
