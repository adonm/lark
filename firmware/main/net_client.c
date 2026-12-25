#include "net_client.h"

#include <errno.h>
#include <inttypes.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#include "audio_logic.h"
#include "board.h"
#include "display.h"
#include "esp_app_desc.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "frame.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include "media.h"
#include "net_logic.h"
#include "net_transport.h"
#include "peripherals.h"
#include "power.h"
#include "proto.h"
#include "sdkconfig.h"
#include "telemetry.h"
#include "telemetry_logic.h"
#include "wifi.h"
#include "lark_fw_blood.h"

enum {
    INPUT_CAP = 24,
    HW_INPUT_CAP = 8,
};

_Static_assert(FRAME_PACKET_CAP >= FRAME_HEADER_SIZE + FRAME_PIXELS * sizeof(uint16_t),
               "Receive buffer must fit full raw frames");
_Static_assert((int)AUDIO_RECORD_CHUNK_SAMPLES == (int)LARK_REC_PCM_SAMPLES,
               "Record cadence must be 20 ms (320 samples)");

typedef struct {
    uint32_t session;
    uint16_t rev_lo;
    int x, y;
    int64_t ts_us;
} tap_input_t;

typedef struct {
    uint32_t session;
    lark_input_t ev;
} hw_input_t;

static const char *TAG = "net";

static char edge_host[128];
static uint16_t edge_port = LARK_DEFAULT_DEVICE_PORT;

static TaskHandle_t service;
static SemaphoreHandle_t hello_sem;
static portMUX_TYPE input_lock = portMUX_INITIALIZER_UNLOCKED;
static tap_input_t inputs[INPUT_CAP];
static unsigned input_head, input_count;

static portMUX_TYPE hw_input_lock = portMUX_INITIALIZER_UNLOCKED;
static hw_input_t hw_inputs[HW_INPUT_CAP];
static unsigned hw_input_head, hw_input_count;
static atomic_bool sensors_dirty;

static uint8_t *rx_buffer;
static net_rec_slot_t *rec_tx_slots;
static net_rec_ring_t rec_tx_ring;
static bool tts_accepted;
static uint32_t tts_audio_id;
static audio_tts_splitter_t tts_split;

static atomic_bool wifi_online;
static atomic_uint socket_session, ready_session;
static atomic_uint_fast64_t rec_ctrl_us;
static atomic_bool rec_first_pcm;
static uint32_t next_session;
static uint32_t tcp_sessions;
static portMUX_TYPE ack_lock = portMUX_INITIALIZER_UNLOCKED;
static net_ack_t pending_ack;

uint32_t net_client_session(void)
{
    return atomic_load(&socket_session);
}

static uint32_t ready_socket_session(void)
{
    uint32_t session = net_client_session();
    return atomic_load(&wifi_online) && atomic_load(&ready_session) == session ? session : 0;
}

bool net_client_connected(void)
{
    return ready_socket_session() != 0;
}

bool net_client_wait_connected(uint32_t timeout_ms)
{
    if (net_client_connected()) return true;
    if (!hello_sem) return false;
    int64_t deadline = esp_timer_get_time() + (int64_t)timeout_ms * 1000LL;
    while (!net_client_connected()) {
        int64_t rem_us = deadline - esp_timer_get_time();
        if (rem_us <= 0) break;
        TickType_t ticks = pdMS_TO_TICKS((uint32_t)((rem_us + 999) / 1000));
        if (ticks == 0) ticks = 1;
        xSemaphoreTake(hello_sem, ticks);
    }
    return net_client_connected();
}

static bool send_tcp_frame(uint32_t session, uint8_t type, const void *payload, uint32_t len, bool require_ready)
{
    if (!atomic_load(&wifi_online) || !session || session != net_client_session()) return false;
    if (require_ready && session != atomic_load(&ready_session)) return false;
    return net_transport_send(type, payload, len);
}

static void wake_service(void)
{
    if (service) xTaskNotifyGive(service);
    net_transport_kick();
}

static bool enqueue_tap(tap_input_t input)
{
    if (!input.session || !service) return false;
    bool full = false;
    portENTER_CRITICAL(&input_lock);
    if (input_count < INPUT_CAP) {
        inputs[(input_head + input_count) % INPUT_CAP] = input;
        ++input_count;
    } else {
        full = true;
    }
    portEXIT_CRITICAL(&input_lock);
    if (full) atomic_fetch_add_explicit(&telemetry_io.input_drops, 1, memory_order_relaxed);
    else wake_service();
    return !full;
}

static bool next_input(tap_input_t *input)
{
    bool available = false;
    portENTER_CRITICAL(&input_lock);
    if (input_count) {
        *input = inputs[input_head];
        input_head = (input_head + 1) % INPUT_CAP;
        --input_count;
        available = true;
    }
    portEXIT_CRITICAL(&input_lock);
    return available;
}

void net_client_tap(int x, int y, uint16_t rev_lo)
{
    uint32_t session = ready_socket_session();
    if (!session) return;
    enqueue_tap((tap_input_t){
        .session = session, .x = x, .y = y, .rev_lo = rev_lo, .ts_us = esp_timer_get_time(),
    });
}

static bool next_hw_input(hw_input_t *out)
{
    bool available = false;
    portENTER_CRITICAL(&hw_input_lock);
    if (hw_input_count) {
        *out = hw_inputs[hw_input_head];
        hw_input_head = (hw_input_head + 1) % HW_INPUT_CAP;
        --hw_input_count;
        available = true;
    }
    portEXIT_CRITICAL(&hw_input_lock);
    return available;
}

void net_client_input(uint8_t kind, uint8_t id, uint8_t value)
{
    uint32_t session = ready_socket_session();
    if (!session || !service) return;
    bool full = false;
    portENTER_CRITICAL(&hw_input_lock);
    if (hw_input_count < HW_INPUT_CAP) {
        hw_inputs[(hw_input_head + hw_input_count) % HW_INPUT_CAP] = (hw_input_t){
            .session = session,
            .ev = { .kind = kind, .id = id, .value = value },
        };
        ++hw_input_count;
    } else {
        full = true;
    }
    portEXIT_CRITICAL(&hw_input_lock);
    if (full) atomic_fetch_add_explicit(&telemetry_io.input_drops, 1, memory_order_relaxed);
    else wake_service();
}

void net_client_sensors_dirty(void)
{
    atomic_store(&sensors_dirty, true);
    if (ready_socket_session()) wake_service();
}

bool net_client_rec_pcm(uint32_t session, uint16_t rec_session, const int16_t *pcm, size_t samples)
{
    if (!pcm || !samples || samples > LARK_REC_PCM_SAMPLES) return false;
    if (!session || session != ready_socket_session()) return false;
    if (!net_rec_ring_push_pcm(&rec_tx_ring, session, rec_session, pcm, samples * sizeof(int16_t))) {
        atomic_fetch_add_explicit(&telemetry_io.audio_drops, 1, memory_order_relaxed);
        return true;
    }
    wake_service();
    return true;
}

void net_client_rec_end(uint32_t session, uint16_t rec_session, bool cancelled)
{
    if (!session || session != ready_socket_session()) return;
    if (net_rec_ring_push_end(&rec_tx_ring, session, rec_session, cancelled)) {
        wake_service();
        return;
    }
    wake_service();
    int64_t deadline = esp_timer_get_time() + 500000LL;
    while (session == ready_socket_session() && esp_timer_get_time() < deadline) {
        wake_service();
        vTaskDelay(1);
        if (net_rec_ring_push_end(&rec_tx_ring, session, rec_session, cancelled)) {
            wake_service();
            return;
        }
    }
    if (session == ready_socket_session()) {
        ESP_LOGW(TAG, "Dropped REC_END (session=%" PRIu32 " rec=%u)", session, rec_session);
    }
}

void net_client_tts_ack(uint32_t session, uint32_t audio_id, bool aborted)
{
    if (!session || !audio_id) return;
    // Acks share no ring with tap input: the newest stream replaces an unsent
    // ack, and the service loop retries until the frame is on the wire.
    portENTER_CRITICAL(&ack_lock);
    net_ack_submit(&pending_ack, session, audio_id, aborted);
    portEXIT_CRITICAL(&ack_lock);
    wake_service();
}

static bool drain_ack_retry(void)
{
    uint32_t ready = ready_socket_session();
    net_ack_t ack;
    portENTER_CRITICAL(&ack_lock);
    if (pending_ack.pending && pending_ack.session != ready) {
        // The stream or socket it belonged to is gone; it can never be sent.
        pending_ack.pending = false;
    }
    bool pending = net_ack_take(&pending_ack, &ack);
    portEXIT_CRITICAL(&ack_lock);
    if (!pending) return false;

    lark_tts_ack_t wire = { .aborted = ack.aborted ? 1 : 0, .audio_id = ack.audio_id };
    if (send_tcp_frame(ack.session, LARK_MSG_TTS_ACK, &wire, sizeof(wire), true)) {
        portENTER_CRITICAL(&ack_lock);
        net_ack_sent(&pending_ack, &ack);
        bool more = pending_ack.pending;
        portEXIT_CRITICAL(&ack_lock);
        return more;
    }
    return true;
}

static void drain_rec_tx(void)
{
    static uint8_t wire[sizeof(lark_rec_pcm_hdr_t) + LARK_REC_PCM_BYTES];
    const net_rec_slot_t *slot;
    while (!net_transport_broken() && (slot = net_rec_ring_peek(&rec_tx_ring)) != NULL) {
        if (slot->session == ready_socket_session()) {
            if (slot->kind == NET_REC_SLOT_PCM) {
                size_t len = lark_encode_rec_pcm(wire, sizeof(wire), slot->rec_session, slot->pcm, slot->pcm_bytes);
                if (len && send_tcp_frame(slot->session, LARK_MSG_REC_PCM, wire, (uint32_t)len, true) &&
                    atomic_exchange_explicit(&rec_first_pcm, false, memory_order_relaxed)) {
                    uint64_t dt = (uint64_t)esp_timer_get_time() -
                                  atomic_load_explicit(&rec_ctrl_us, memory_order_relaxed);
                    atomic_store_explicit(&telemetry_io.rec_start_us, (unsigned)dt, memory_order_relaxed);
                }
            } else if (slot->kind == NET_REC_SLOT_END) {
                lark_rec_end_t end = { .session = slot->rec_session, .cancelled = slot->cancelled };
                send_tcp_frame(slot->session, LARK_MSG_REC_END, &end, sizeof(end), true);
            }
        }
        net_rec_ring_consume(&rec_tx_ring);
    }
}

static void discard_rec_tx(void)
{
    while (net_rec_ring_peek(&rec_tx_ring) != NULL) {
        net_rec_ring_consume(&rec_tx_ring);
    }
}

static void send_tap(const tap_input_t *input)
{
    uint32_t session = input->session;
    if (session != atomic_load(&ready_session)) return;
    lark_tap_t tap = {
        .x = (uint16_t)input->x,
        .y = (uint16_t)input->y,
        .rev_lo = input->rev_lo,
    };
    if (send_tcp_frame(session, LARK_MSG_TAP, &tap, sizeof(tap), true) && input->ts_us) {
        uint64_t dt = (uint64_t)esp_timer_get_time() - (uint64_t)input->ts_us;
        atomic_store_explicit(&telemetry_io.ptr_send_us, (unsigned)dt, memory_order_relaxed);
    }
}

static void send_hw_input(const hw_input_t *input)
{
    if (input->session != atomic_load(&ready_session)) return;
    send_tcp_frame(input->session, LARK_MSG_INPUT, &input->ev, sizeof(input->ev), true);
}

static void send_sensors(uint32_t session)
{
    lark_sensors_t sensors;
    peripherals_poll_sensors(&sensors);
    send_tcp_frame(session, LARK_MSG_SENSORS, &sensors, sizeof(sensors), true);
}

static bool send_hello(uint32_t session)
{
    uint8_t flags = peripherals_hello_flags() | LARK_HELLO_LOCAL_ANIM;
    if (BOARD_HAS_BATTERY) flags |= LARK_HELLO_BATTERY;
    if (media_audio_ready()) flags |= LARK_HELLO_AUDIO;

    uint8_t buf[sizeof(lark_hello_t) + 512];
    lark_hello_t hello = {
        .proto_version = LARK_PROTO_VERSION,
        .flags = flags,
        .width = FRAME_WIDTH,
        .height = FRAME_HEIGHT,
        .shape = LARK_SHAPE_ROUND,
    };
    size_t total = lark_encode_hello(buf, sizeof(buf), &hello, device_id, BOARD_NAME,
                                     esp_app_get_description()->version, CONFIG_LARK_TOKEN);
    return total && send_tcp_frame(session, LARK_MSG_HELLO, buf, (uint32_t)total, false);
}

static void send_status(uint32_t session)
{
    if (media_is_recording()) return;
    telemetry_t hw = telemetry_read();
    battery_status_t battery = battery_status();
    uint8_t raw[sizeof(lark_telemetry_t)] = { 0 };
    if (lark_fw_proto_pack_telemetry(raw, sizeof(raw), hw.wifi_rssi,
                                     BOARD_HAS_BATTERY ? battery.pct : -1,
                                     (uint32_t)hw.cpu_pct, display_is_sleeping(),
                                     BOARD_HAS_BATTERY && battery.charging,
                                     (uint32_t)hw.free_heap, (uint32_t)hw.uptime_s)) {
        send_tcp_frame(session, LARK_MSG_TELEMETRY, raw, sizeof(raw), true);
    }
}

static bool tts_pcm_sink(const void *data, size_t len, void *ctx)
{
    (void)ctx;
    return media_tts_pcm(data, len);
}

static void receive_tts_pcm(const uint8_t *bytes, size_t len)
{
    if (!len || !tts_accepted) return;
    if (!audio_tts_feed(&tts_split, bytes, len, tts_pcm_sink, NULL)) tts_accepted = false;
}

void lark_esp_hal_wifi_force_reconnect(void)
{
    wifi_force_reconnect();
}

void lark_esp_hal_net_on_welcome(uint32_t session, uint8_t proto_ver)
{
    atomic_store(&ready_session, session);
    if (hello_sem) xSemaphoreGive(hello_sem);
    display_set_link(true);
    ESP_LOGI(TAG, "Edge welcome (proto=%u)", proto_ver);
    atomic_store(&sensors_dirty, false);
    send_sensors(session);
}

void lark_esp_hal_net_on_reject(uint8_t reason, const uint8_t *msg_ptr, size_t msg_len)
{
    char msg[128];
    size_t n = msg_len < sizeof(msg) - 1 ? msg_len : sizeof(msg) - 1;
    if (n && msg_ptr) memcpy(msg, msg_ptr, n);
    msg[n] = '\0';
    ESP_LOGW(TAG, "Edge rejected connection (reason=%u: %s)", reason, msg);
}

void lark_esp_hal_net_display_frame(const uint8_t *payload_ptr, size_t payload_len)
{
    if (!display_apply_frame(payload_ptr, payload_len)) ESP_LOGD(TAG, "Ignored display frame");
}

void lark_esp_hal_net_display_ticker(const uint8_t *payload_ptr, size_t payload_len)
{
    if (!display_apply_ticker(payload_ptr, payload_len)) ESP_LOGD(TAG, "Ignored ticker overlay");
}

void lark_esp_hal_net_display_vu(const uint8_t *payload_ptr, size_t payload_len)
{
    if (!display_apply_vu(payload_ptr, payload_len)) ESP_LOGD(TAG, "Ignored VU overlay");
}

void lark_esp_hal_net_display_ui_state(const uint8_t *payload_ptr, size_t payload_len)
{
    if (!display_apply_ui_state(payload_ptr, payload_len)) ESP_LOGD(TAG, "Ignored UI state");
}

void lark_esp_hal_net_display_brightness(uint8_t level)
{
    display_set_brightness((int)level);
}

void lark_esp_hal_net_rec_start(uint32_t session, uint16_t rec_session)
{
    atomic_store_explicit(&rec_ctrl_us, (uint64_t)esp_timer_get_time(), memory_order_relaxed);
    atomic_store_explicit(&rec_first_pcm, true, memory_order_relaxed);
    if (!media_record_start(rec_session)) {
        lark_rec_end_t wire = { .session = rec_session, .cancelled = 1 };
        send_tcp_frame(session, LARK_MSG_REC_END, &wire, sizeof(wire), true);
    }
}

void lark_esp_hal_net_rec_stop(bool cancelled)
{
    media_record_stop(cancelled);
}

bool lark_esp_hal_net_tts_start(uint32_t session, uint32_t audio_id)
{
    tts_split = (audio_tts_splitter_t){ 0 };
    tts_accepted = media_tts_start(audio_id);
    tts_audio_id = tts_accepted ? audio_id : 0;
    if (!tts_accepted) net_client_tts_ack(session, audio_id, true);
    return tts_accepted;
}

void lark_esp_hal_net_tts_pcm(const uint8_t *payload_ptr, size_t payload_len)
{
    receive_tts_pcm(payload_ptr, payload_len);
}

bool lark_esp_hal_net_tts_close(bool is_end, uint32_t audio_id)
{
    bool applied = is_end ? media_tts_end(audio_id) : media_tts_stop(audio_id);
    if (applied || audio_id == 0 || audio_id == tts_audio_id) {
        tts_accepted = false;
        tts_audio_id = 0;
        tts_split = (audio_tts_splitter_t){ 0 };
    }
    return applied;
}

void lark_esp_hal_net_chime(uint8_t tone)
{
    static const audio_tone_t map[] = {
        [LARK_CHIME_TAP] = AUDIO_START_TONE,
        [LARK_CHIME_THINK] = AUDIO_THINK_TONE,
        [LARK_CHIME_CANCEL] = AUDIO_QUIET_TONE,
        [LARK_CHIME_INTERCOM] = AUDIO_HAPPY_TONE,
        [LARK_CHIME_RING] = AUDIO_RING_TONE,
    };
    if (tone < sizeof(map) / sizeof(map[0])) media_chime(map[tone]);
}

void lark_esp_hal_net_set_volume(uint8_t level)
{
    if (audio_set_volume(level, true) != ESP_OK) {
        ESP_LOGW(TAG, "Could not set volume");
    }
}

void lark_esp_hal_net_set_led(uint8_t mode, uint8_t r, uint8_t g, uint8_t b, uint16_t period_ms)
{
    lark_led_t led = { .mode = mode, .r = r, .g = g, .b = b, .period_ms = period_ms };
    peripherals_set_led(&led);
}

void lark_esp_hal_net_send_pong(uint32_t session, const uint8_t *payload_ptr, size_t payload_len)
{
    if (payload_ptr && payload_len == 4) {
        send_tcp_frame(session, LARK_MSG_PONG, payload_ptr, 4, false);
    }
}

static void handle_tcp_message(uint32_t session, uint8_t type, const uint8_t *payload, uint32_t len)
{
    lark_fw_net_handle_msg(session, type, payload, (size_t)len);
}

static void close_sockets(void)
{
    net_transport_close();
    if (atomic_exchange(&socket_session, 0)) {
        atomic_exchange(&ready_session, 0);
        atomic_store(&sensors_dirty, false);
        portENTER_CRITICAL(&hw_input_lock);
        hw_input_head = 0;
        hw_input_count = 0;
        portEXIT_CRITICAL(&hw_input_lock);
        tts_accepted = false;
        tts_audio_id = 0;
        tts_split = (audio_tts_splitter_t){ 0 };
        media_link_lost();
        display_set_link(false);
        const lark_led_t off = { .mode = LARK_LED_OFF };
        peripherals_set_led(&off);
    }
    discard_rec_tx();
}

static bool is_mdns_host(const char *host)
{
    return !host || !host[0] || strcmp(host, "mdns") == 0 ||
           strcmp(host, "auto") == 0 || strcmp(host, "lark.local") == 0;
}

static bool open_connection(uint32_t *out_session)
{
    struct sockaddr_in remote;
    bool opened = false;
    if (is_mdns_host(edge_host)) {
        if (net_transport_discover_mdns(&remote, 1000)) {
            opened = net_transport_open(&remote);
        }
    } else {
        if (net_transport_resolve(edge_host, edge_port, &remote)) {
            opened = net_transport_open(&remote);
        }
        if (!opened && net_transport_discover_mdns(&remote, 800)) {
            uint32_t ip = ntohl(remote.sin_addr.s_addr);
            ESP_LOGI(TAG, "Static %s:%u unreachable; mDNS discovered %u.%u.%u.%u:%u",
                     edge_host, edge_port,
                     (unsigned)((ip >> 24) & 0xFF), (unsigned)((ip >> 16) & 0xFF),
                     (unsigned)((ip >> 8) & 0xFF), (unsigned)(ip & 0xFF),
                     (unsigned)ntohs(remote.sin_port));
            opened = net_transport_open(&remote);
        }
    }
    if (!opened) return false;

    if (++next_session == 0) ++next_session;
    uint32_t session = next_session;

    atomic_store(&socket_session, session);
    if (!send_hello(session)) {
        close_sockets();
        return false;
    }
    if (tcp_sessions++) {
        atomic_fetch_add_explicit(&telemetry_io.reconnects, 1, memory_order_relaxed);
    }
    *out_session = session;
    return true;
}

bool lark_esp_hal_net_wifi_online(void)
{
    return atomic_load(&wifi_online);
}

void lark_esp_hal_net_close_sockets(void)
{
    close_sockets();
}

void lark_esp_hal_net_wait_notify(uint32_t ms)
{
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(ms));
}

bool lark_esp_hal_net_open_connection(uint32_t *sess_out, size_t len)
{
    if (!sess_out || len < 1) return false;
    uint32_t session = 0;
    if (!open_connection(&session)) return false;
    sess_out[0] = session;
    return true;
}

bool lark_esp_hal_net_session_alive(void)
{
    return atomic_load(&wifi_online) && net_transport_tcp_fd() >= 0 && !net_transport_broken();
}

void lark_esp_hal_net_drain_outbound(uint8_t *flags, size_t len)
{
    net_transport_drain_wake();
    drain_rec_tx();
    tap_input_t input;
    while (next_input(&input)) send_tap(&input);
    hw_input_t hw_in;
    while (next_hw_input(&hw_in)) send_hw_input(&hw_in);
    bool ack_waiting = drain_ack_retry();
    if (flags && len >= 2) {
        flags[0] = ack_waiting ? 1 : 0;
        flags[1] = net_transport_wake_fd() >= 0 ? 1 : 0;
    }
}

uint32_t lark_esp_hal_net_ready_session(void)
{
    return atomic_load(&ready_session);
}

bool lark_esp_hal_net_display_is_sleeping(void)
{
    return display_is_sleeping();
}

void lark_esp_hal_net_log_rx_timeout(bool welcomed, int64_t elapsed_ms)
{
    ESP_LOGW(TAG, "%s timeout (%" PRId64 " ms without RX); closing session",
             welcomed ? "RX watchdog" : "Handshake", elapsed_ms);
}

void lark_esp_hal_net_send_status(uint32_t session)
{
    send_status(session);
}

bool lark_esp_hal_net_sensors_dirty_take(void)
{
    return atomic_exchange(&sensors_dirty, false);
}

void lark_esp_hal_net_send_sensors(uint32_t session)
{
    send_sensors(session);
}

int32_t lark_esp_hal_net_select_and_recv(uint32_t session, int64_t timeout_ms)
{
    int tcp = net_transport_tcp_fd();
    int wake_fd = net_transport_wake_fd();
    if (tcp < 0) return -1;
    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET(tcp, &rfds);
    int maxfd = tcp;
    if (wake_fd >= 0) {
        FD_SET(wake_fd, &rfds);
        if (wake_fd > maxfd) maxfd = wake_fd;
    }
    struct timeval tv = { .tv_sec = (time_t)(timeout_ms / 1000), .tv_usec = (suseconds_t)((timeout_ms % 1000) * 1000) };
    int ready = lwip_select(maxfd + 1, &rfds, NULL, NULL, &tv);
    if (ready < 0) {
        atomic_store_explicit(&telemetry_io.last_net_errno, errno, memory_order_relaxed);
        return -1;
    }
    if (!FD_ISSET(tcp, &rfds)) return 0;

    uint8_t hbuf[LARK_PROTO_HDR_SIZE];
    if (!net_transport_recv_exact(hbuf, sizeof(hbuf), &wifi_online)) return -1;
    lark_hdr_t hdr;
    if (!lark_unpack_hdr(hbuf, &hdr)) {
        ESP_LOGW(TAG, "Invalid TCP frame header");
        return -1;
    }
    if (hdr.length <= FRAME_PACKET_CAP) {
        if (hdr.length && !net_transport_recv_exact(rx_buffer, hdr.length, &wifi_online)) return -1;
        handle_tcp_message(session, hdr.type, rx_buffer, hdr.length);
    } else {
        uint32_t rem = hdr.length;
        while (rem > 0) {
            uint32_t chunk = rem > FRAME_PACKET_CAP ? FRAME_PACKET_CAP : rem;
            if (!net_transport_recv_exact(rx_buffer, chunk, &wifi_online)) return -1;
            if (hdr.type == LARK_MSG_TTS_PCM) receive_tts_pcm(rx_buffer, chunk);
            rem -= chunk;
        }
    }
    return 1;
}

static void service_task(void *arg)
{
    (void)arg;
    lark_fw_net_service_loop();
}

void net_client_network_changed(bool online)
{
    atomic_store(&wifi_online, online);
    wake_service();
}

esp_err_t net_client_init(void)
{
    if (!lark_parse_edge_url(CONFIG_LARK_URL, edge_host, sizeof(edge_host), &edge_port)) {
        return ESP_ERR_INVALID_ARG;
    }
    rx_buffer = heap_caps_malloc(FRAME_PACKET_CAP, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    rec_tx_slots = heap_caps_malloc(NET_REC_RING_CAP * sizeof(*rec_tx_slots), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!rec_tx_slots) {
        rec_tx_slots = heap_caps_malloc(NET_REC_RING_CAP * sizeof(*rec_tx_slots), MALLOC_CAP_8BIT);
    }
    hello_sem = xSemaphoreCreateBinary();
    if (!rx_buffer || !rec_tx_slots || !hello_sem ||
        !net_rec_ring_init(&rec_tx_ring, rec_tx_slots, NET_REC_RING_CAP) ||
        xTaskCreate(service_task, "net_service", 6144, NULL, 5, &service) != pdPASS) {
        goto fail;
    }
    ESP_LOGI(TAG, "Native Lark device client targeting %s:%u", edge_host, edge_port);
    return ESP_OK;
fail:
    free(rx_buffer);
    rx_buffer = NULL;
    free(rec_tx_slots);
    rec_tx_slots = NULL;
    if (hello_sem) vSemaphoreDelete(hello_sem);
    hello_sem = NULL;
    return ESP_ERR_NO_MEM;
}
