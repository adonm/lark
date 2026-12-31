#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include "lark_fw_blood.h"
#include "audio_logic.h"
#include "debug_parse.h"
#include "display_logic.h"
#include "frame.h"
#include "gfx.h"
#include "net_logic.h"
#include "peripherals_logic.h"
#include "proto.h"
#include "telemetry_logic.h"
#include "touch_gesture.h"
int64_t lark_esp_hal_uptime_us(void) { return 0; }
void lark_esp_hal_log_boot(uint32_t a, uint32_t b, uint32_t c, uint32_t d) { (void)a;(void)b;(void)c;(void)d; }
void lark_esp_hal_delay_ms(uint32_t ms) { (void)ms; }
void lark_esp_hal_restart(void) {}
void lark_esp_hal_init_nvs_and_pm(void) {}
void lark_esp_hal_init_wifi_identity(void) {}
void lark_esp_hal_init_audio_and_media(void) {}
void lark_esp_hal_init_display(void) {}
void lark_esp_hal_start_power_and_peripherals(void) {}
void lark_esp_hal_start_net_wifi_ota(void) {}
void lark_esp_hal_log_ready(void) {}
bool lark_esp_hal_ota_is_pending_verify(void) { return false; }
bool lark_esp_hal_ota_media_audio_ready(void) { return true; }
bool lark_esp_hal_ota_wait_connected(uint32_t ms) { (void)ms; return true; }
bool lark_esp_hal_ota_confirm_valid(void) { return true; }
void lark_esp_hal_ota_rollback_and_reboot(void) {}
void lark_esp_hal_wifi_force_reconnect(void) {}
void lark_esp_hal_net_on_welcome(uint32_t s, uint8_t v) { (void)s;(void)v; }
void lark_esp_hal_net_on_reject(uint8_t r, const uint8_t *p, size_t n) { (void)r;(void)p;(void)n; }
void lark_esp_hal_net_display_ui_state(const uint8_t *p, size_t n) { (void)p;(void)n; }
void lark_esp_hal_net_display_brightness(uint8_t l) { (void)l; }
void lark_esp_hal_net_rec_start(uint32_t s, uint16_t r) { (void)s;(void)r; }
void lark_esp_hal_net_rec_stop(bool c) { (void)c; }
bool lark_esp_hal_net_tts_start(uint32_t s, uint32_t a) { (void)s;(void)a; return true; }
void lark_esp_hal_net_tts_pcm(const uint8_t *p, size_t n) { (void)p;(void)n; }
bool lark_esp_hal_net_tts_close(bool e, uint32_t a) { (void)e;(void)a; return true; }
void lark_esp_hal_net_chime(uint8_t t) { (void)t; }
void lark_esp_hal_net_set_volume(uint8_t l) { (void)l; }
void lark_esp_hal_net_set_led(uint8_t m, uint8_t r, uint8_t g, uint8_t b, uint16_t p) { (void)m;(void)r;(void)g;(void)b;(void)p; }
void lark_esp_hal_net_send_pong(uint32_t s, const uint8_t *p, size_t n) { (void)s;(void)p;(void)n; }
void lark_esp_hal_power_enter_deep_sleep(int32_t pct, uint32_t mv) { (void)pct;(void)mv; }
bool lark_esp_hal_power_read_gauge(uint16_t *o, size_t n) { (void)o;(void)n; return false; }
void lark_esp_hal_power_publish(int32_t pct, uint32_t mv, bool c) { (void)pct;(void)mv;(void)c; }
void lark_esp_hal_power_log_unavailable(void) {}
void lark_esp_hal_touch_wait(bool d) { (void)d; }
bool lark_esp_hal_touch_take_injected(uint16_t *xy, size_t n) { (void)xy;(void)n; return false; }
int32_t lark_esp_hal_touch_read_point(uint16_t *xy, size_t n) { (void)xy;(void)n; return 0; }
uint16_t lark_esp_hal_touch_on_press(uint16_t x, uint16_t y) { (void)x;(void)y; return 0; }
void lark_esp_hal_touch_on_tap(uint16_t x, uint16_t y, uint16_t r) { (void)x;(void)y;(void)r; }
void lark_esp_hal_display_poll_flags(uint8_t *o, size_t n) { (void)o;(void)n; }
void lark_esp_hal_display_wait_notify(uint32_t ms) { (void)ms; }
bool lark_esp_hal_display_drain_pkt(void) { return false; }
void lark_esp_hal_display_step_frame(int32_t *s, size_t n) { (void)s;(void)n; }
uint8_t lark_esp_hal_media_next_job(uint32_t *m, size_t n) { (void)m;(void)n; return 0; }
void lark_esp_hal_media_run_record(uint32_t s, uint16_t r) { (void)s;(void)r; }
void lark_esp_hal_media_run_chime(uint8_t t, uint32_t e) { (void)t;(void)e; }
bool lark_esp_hal_media_play_begin(uint32_t *s, size_t n) { (void)s;(void)n; return false; }
bool lark_esp_hal_media_play_prefill_wait(uint32_t s, uint32_t m) { (void)s;(void)m; return false; }
int32_t lark_esp_hal_media_play_step_chunk(uint32_t s, bool f, uint64_t *st, size_t n) { (void)s;(void)f;(void)st;(void)n; return 0; }
void lark_esp_hal_media_play_note_underrun(uint32_t g) { (void)g; }
void lark_esp_hal_media_play_update_progress(uint32_t s, uint32_t g) { (void)s;(void)g; }
void lark_esp_hal_media_play_wait_data(void) {}
void lark_esp_hal_media_play_finish(uint32_t s, bool e, uint32_t t, uint32_t r, uint32_t g) { (void)s;(void)e;(void)t;(void)r;(void)g; }
bool lark_esp_hal_net_wifi_online(void) { return false; }
void lark_esp_hal_net_close_sockets(void) {}
void lark_esp_hal_net_wait_notify(uint32_t ms) { (void)ms; }
bool lark_esp_hal_net_open_connection(uint32_t *s, size_t n) { (void)s;(void)n; return false; }
bool lark_esp_hal_net_session_alive(void) { return false; }
void lark_esp_hal_net_drain_outbound(uint8_t *f, size_t n) { (void)f;(void)n; }
uint32_t lark_esp_hal_net_ready_session(void) { return 0; }
bool lark_esp_hal_net_display_is_sleeping(void) { return false; }
void lark_esp_hal_net_log_rx_timeout(bool w, int64_t ms) { (void)w;(void)ms; }
void lark_esp_hal_net_send_status(uint32_t s) { (void)s; }
bool lark_esp_hal_net_sensors_dirty_take(void) { return false; }
void lark_esp_hal_net_send_sensors(uint32_t s) { (void)s; }
int32_t lark_esp_hal_net_select_and_recv(uint32_t s, int64_t ms) { (void)s;(void)ms; return -1; }
int main(void) {
    assert(lark_fw_blood_version() >= 0x00002400u);
    uint16_t fb[FRAME_PIXELS];
    gfx_offline(fb);
    assert(fb[0] == 0xc518u);
    touch_gesture_t tg = { 0 };
    assert(touch_gesture_update(&tg, true, 10, 20).kind == TOUCH_PRESS);
    assert(touch_gesture_update(&tg, false, 0, 0).kind == TOUCH_NONE);
    touch_event_t tap = touch_gesture_update(&tg, false, 0, 0);
    assert(tap.kind == TOUCH_TAP && tap.x == 10 && tap.y == 20);
    uint8_t hdr[LARK_PROTO_HDR_SIZE];
    lark_pack_hdr(hdr, LARK_MSG_PING, 7, 4);
    lark_hdr_t out;
    assert(lark_unpack_hdr(hdr, &out) && out.type == LARK_MSG_PING && out.seq == 7 && out.length == 4);
    net_backoff_t b; net_backoff_init(&b); net_backoff_failed(&b);
    assert(net_backoff_delay_ms(&b) == 2000);
    return 0;
}
