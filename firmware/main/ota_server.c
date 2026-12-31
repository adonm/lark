#include "ota_server.h"

#include <stdio.h>
#include <string.h>

#include "audio.h"
#include "board.h"
#include "debug_parse.h"
#include "display.h"
#include "esp_app_desc.h"
#include "esp_http_server.h"
#include "esp_image_format.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "frame.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lark_fw_blood.h"
#include "media.h"
#include "net_client.h"
#include "power.h"
#include "sdkconfig.h"
#include "telemetry.h"
#include "wifi.h"

static const char *TAG = "ota";

static bool pending_verification(void)
{
    esp_ota_img_states_t state;
    return esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK &&
           state == ESP_OTA_IMG_PENDING_VERIFY;
}

static const char *http_status_str(uint16_t code)
{
    switch (code) {
    case 200: return "200 OK";
    case 400: return "400 Bad Request";
    case 401: return "401 Unauthorized";
    case 408: return "408 Request Timeout";
    case 503: return "503 Service Unavailable";
    default:  return "500 Internal Server Error";
    }
}

static esp_err_t send_resp(httpd_req_t *req, uint16_t code, const char *ctype, const char *body)
{
    httpd_resp_set_status(req, http_status_str(code));
    httpd_resp_set_type(req, ctype);
    return httpd_resp_sendstr(req, body);
}

static bool require_token(httpd_req_t *req)
{
    static const char expected[] = CONFIG_LARK_TOKEN;
    char actual[sizeof(expected)];
    size_t len = httpd_req_get_hdr_value_len(req, "X-Lark-Token");
    if (len == sizeof(expected) - 1 &&
        httpd_req_get_hdr_value_str(req, "X-Lark-Token", actual, sizeof(actual)) == ESP_OK &&
        lark_fw_ota_token_eq((const uint8_t *)expected, sizeof(expected) - 1,
                             (const uint8_t *)actual, len)) {
        return true;
    }
    send_resp(req, lark_fw_ota_status_http(10), "text/plain", "Invalid device token\n");
    return false;
}

static esp_err_t read_bytes(httpd_req_t *req, char *buf, size_t len)
{
    for (size_t off = 0; off < len;) {
        int n = httpd_req_recv(req, buf + off, len - off);
        if (n <= 0) {
            send_resp(req, lark_fw_ota_status_http(11), "text/plain", "Incomplete request body\n");
            return ESP_FAIL;
        }
        off += (size_t)n;
    }
    return ESP_OK;
}

static bool read_json_body(httpd_req_t *req, char *buf, size_t cap, const char *usage, esp_err_t *err)
{
    size_t len = req->content_len;
    if (!lark_fw_ota_body_len_valid((uint64_t)len, (uint64_t)cap)) {
        *err = send_resp(req, 400, "text/plain", usage);
        return false;
    }
    *err = read_bytes(req, buf, len);
    if (*err != ESP_OK) return false;
    buf[len] = '\0';
    return true;
}

static size_t append_nul_str(uint8_t *dst, size_t cap, size_t off, const char *s)
{
    size_t n = s ? strlen(s) : 0;
    if (off + n + 1 > cap) return cap + 1;
    if (n) memcpy(dst + off, s, n);
    dst[off + n] = '\0';
    return off + n + 1;
}

#define TELEMETRY_IO_I64(name, type, atype, fmt) (int64_t)hw.name,

static esp_err_t status_get(httpd_req_t *req)
{
    char ip[WIFI_IP_LEN];
    wifi_get_ip(ip);
    telemetry_t hw = telemetry_read();
    const esp_partition_t *running = esp_ota_get_running_partition();
    battery_status_t bat = battery_status();

    uint8_t strs[384];
    size_t slen = 0;
    slen = append_nul_str(strs, sizeof(strs), slen, device_id);
    slen = append_nul_str(strs, sizeof(strs), slen, BOARD_CHARACTER);
    slen = append_nul_str(strs, sizeof(strs), slen, device_mac);
    slen = append_nul_str(strs, sizeof(strs), slen, ip);
    slen = append_nul_str(strs, sizeof(strs), slen, hw.wifi_bssid);
    slen = append_nul_str(strs, sizeof(strs), slen, esp_app_get_description()->version);
    slen = append_nul_str(strs, sizeof(strs), slen, running ? running->label : "");
    slen = append_nul_str(strs, sizeof(strs), slen, BOARD_NAME);

    const int64_t scalars[18] = {
        hw.wifi_rssi, hw.wifi_channel, (int64_t)hw.free_heap, (int64_t)hw.min_free_heap,
        (int64_t)hw.free_psram, (int64_t)hw.uptime_s, hw.cpu_pct, (int64_t)esp_reset_reason(),
        FRAME_WIDTH, FRAME_HEIGHT, BOARD_HAS_BATTERY ? 1 : 0, audio_get_volume(),
        bat.pct, bat.millivolts, bat.charging ? 1 : 0, display_is_sleeping() ? 1 : 0,
        net_client_connected() ? 1 : 0, pending_verification() ? 1 : 0,
    };
    const int64_t io[16] = { TELEMETRY_IO_FIELDS(TELEMETRY_IO_I64) };

    char json[1152];
    uint64_t out_len = slen <= sizeof(strs)
        ? lark_fw_telemetry_format_status_json(strs, slen, scalars, 18, io, 16,
                                               (uint8_t *)json, sizeof(json))
        : 0;
    if (!out_len) return send_resp(req, 500, "text/plain", "Status response too large\n");
    return send_resp(req, 200, "application/json", json);
}

static esp_err_t respond_and_reboot(httpd_req_t *req, const char *msg)
{
    esp_err_t err = send_resp(req, 200, "text/plain", msg);
    vTaskDelay(pdMS_TO_TICKS(500));
    esp_restart();
    return err;
}

static esp_err_t reboot_post(httpd_req_t *req) { return respond_and_reboot(req, "Rebooting\n"); }

static esp_err_t volume_post(httpd_req_t *req)
{
    char body[64], reply[40];
    esp_err_t err;
    if (!read_json_body(req, body, sizeof(body), "Expected {\"level\":0..100}\n", &err)) return err;
    int value = -1;
    if (!debug_parse_level(body, &value)) {
        return send_resp(req, 400, "text/plain", "Expected an integer level from 0 to 100\n");
    }
    if (audio_set_volume(value, true) != ESP_OK) {
        return send_resp(req, 503, "text/plain", "Could not save volume\n");
    }
    display_wake();
    media_chime(AUDIO_HAPPY_TONE);
    snprintf(reply, sizeof(reply), "{\"ok\":true,\"volume\":%d}", value);
    return send_resp(req, 200, "application/json", reply);
}

static const char *ota_err_msg(uint8_t rc)
{
    switch (rc) {
    case 1: case 2: return "Invalid image size\n";
    case 4:         return "Firmware is for a different board\n";
    case 5: case 6: return "Invalid firmware version\n";
    default:        return "Invalid firmware image\n";
    }
}

static esp_err_t ota_upload_post(httpd_req_t *req)
{
    const esp_partition_t *target = esp_ota_get_next_update_partition(NULL);
    if (!target) return send_resp(req, 500, "text/plain", "No OTA partition\n");

    const size_t desc_off = sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t);
    const size_t min_image = desc_off + sizeof(esp_app_desc_t);
    uint64_t fsm[4] = { 0 };
    uint8_t rc = lark_fw_ota_session_begin(fsm, 4, req->content_len, min_image, target->size);
    if (rc) return send_resp(req, lark_fw_ota_status_http(rc), "text/plain", ota_err_msg(rc));

    char chunk[2048];
    _Static_assert(sizeof(chunk) >= sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t) + sizeof(esp_app_desc_t),
                   "OTA chunk must fit image header and app descriptor");
    size_t remaining = req->content_len;
    size_t len = (size_t)lark_fw_ota_next_chunk_len(remaining, sizeof(chunk));
    if (read_bytes(req, chunk, len) != ESP_OK) return ESP_FAIL;

    const esp_app_desc_t *cur = esp_app_get_description();
    esp_app_desc_t image;
    memcpy(&image, chunk + desc_off, sizeof(image));
    rc = lark_fw_ota_validate_app_desc((const uint8_t *)&image, sizeof(image),
                                       (const uint8_t *)cur->project_name, strlen(cur->project_name),
                                       (const uint8_t *)cur->version, strlen(cur->version), true);
    if (rc) return send_resp(req, lark_fw_ota_status_http(rc), "text/plain", ota_err_msg(rc));

    esp_ota_handle_t update;
    esp_err_t err = esp_ota_begin(target, OTA_WITH_SEQUENTIAL_WRITES, &update);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Begin upload: %s", esp_err_to_name(err));
        return send_resp(req, 500, "text/plain", "Could not start OTA\n");
    }
    bool first = true;
    do {
        if (esp_ota_write(update, chunk, len) != ESP_OK ||
            lark_fw_ota_session_chunk(fsm, 4, len, first) == 5) {
            esp_ota_abort(update);
            send_resp(req, 400, "text/plain", "OTA write failed or image is invalid\n");
            return ESP_FAIL;
        }
        first = false;
        remaining -= len;
        len = (size_t)lark_fw_ota_next_chunk_len(remaining, sizeof(chunk));
    } while (remaining > 0 && read_bytes(req, chunk, len) == ESP_OK);
    if (remaining > 0) {
        esp_ota_abort(update);
        return ESP_FAIL;
    }

    bool verified = esp_ota_end(update) == ESP_OK;
    bool desc_ok = verified && esp_ota_get_partition_description(target, &image) == ESP_OK &&
                   lark_fw_ota_validate_app_desc((const uint8_t *)&image, sizeof(image),
                                                 (const uint8_t *)cur->project_name, strlen(cur->project_name),
                                                 (const uint8_t *)cur->version, strlen(cur->version), true) == 0;
    rc = lark_fw_ota_session_finish(fsm, 4, verified, desc_ok);
    if (rc) return send_resp(req, lark_fw_ota_status_http(rc), "text/plain", ota_err_msg(rc));
    if (esp_ota_set_boot_partition(target) != ESP_OK) {
        return send_resp(req, 500, "text/plain", "Could not activate OTA image\n");
    }
    return respond_and_reboot(req, "OTA installed; rebooting\n");
}

static esp_err_t debug_tap_post(httpd_req_t *req)
{
    char body[64], reply[48];
    esp_err_t err;
    if (!read_json_body(req, body, sizeof(body), "Expected {\"x\":N,\"y\":M}\n", &err)) return err;
    uint16_t x = 0, y = 0;
    if (!debug_parse_tap(body, FRAME_WIDTH, FRAME_HEIGHT, &x, &y)) {
        return send_resp(req, 400, "text/plain", "Expected {\"x\":0..W-1,\"y\":0..H-1}\n");
    }
    if (!display_inject_tap(x, y)) return send_resp(req, 503, "text/plain", "Touch task unavailable\n");
    snprintf(reply, sizeof(reply), "{\"ok\":true,\"x\":%u,\"y\":%u}\n", x, y);
    return send_resp(req, 200, "application/json", reply);
}

static esp_err_t debug_mic_post(httpd_req_t *req)
{
    size_t total = req->content_len;
    uint32_t gen = media_debug_mic_begin();
    if (!debug_mic_len_valid(total, DEBUG_MIC_MAX_BYTES)) {
        return send_resp(req, 400, "text/plain", "Expected 1..320000 even bytes of 16 kHz mono PCM\n");
    }
    uint8_t chunk[2048];
    for (size_t off = 0; off < total;) {
        size_t want = (size_t)lark_fw_ota_next_chunk_len(total - off, sizeof(chunk));
        int got = httpd_req_recv(req, (char *)chunk, want);
        if (got <= 0) {
            media_debug_mic_abort(gen);
            return send_resp(req, 408, "text/plain", "Incomplete PCM body\n");
        }
        if (!media_debug_mic_load(gen, off, chunk, (size_t)got, total, off + (size_t)got == total)) {
            media_debug_mic_abort(gen);
            return send_resp(req, 503, "text/plain", "Debug mic buffer unavailable\n");
        }
        off += (size_t)got;
    }
    char reply[48];
    snprintf(reply, sizeof(reply), "{\"ok\":true,\"bytes\":%zu}\n", total);
    return send_resp(req, 200, "application/json", reply);
}

static esp_err_t debug_screen_get(httpd_req_t *req)
{
    char w_hdr[12], h_hdr[12];
    snprintf(w_hdr, sizeof(w_hdr), "%d", FRAME_WIDTH);
    snprintf(h_hdr, sizeof(h_hdr), "%d", FRAME_HEIGHT);
    httpd_resp_set_type(req, "application/octet-stream");
    httpd_resp_set_hdr(req, "X-Width", w_hdr);
    httpd_resp_set_hdr(req, "X-Height", h_hdr);

    enum { CHUNK_PIXELS = 512 };
    uint16_t chunk[CHUNK_PIXELS];
    for (size_t off = 0; off < FRAME_PIXELS; off += CHUNK_PIXELS) {
        size_t count = (size_t)lark_fw_ota_next_chunk_len(FRAME_PIXELS - off, CHUNK_PIXELS);
        display_copy_fb_chunk(chunk, off, count);
        esp_err_t err = httpd_resp_send_chunk(req, (const char *)chunk, count * sizeof(uint16_t));
        if (err != ESP_OK) return err;
    }
    return httpd_resp_send_chunk(req, NULL, 0);
}

typedef struct {
    const char *uri;
    httpd_method_t method;
    bool auth;
    esp_err_t (*handler)(httpd_req_t *);
} route_t;

static esp_err_t dispatch_route(httpd_req_t *req)
{
    const route_t *r = req->user_ctx;
    return (!r->auth || require_token(req)) ? r->handler(req) : ESP_OK;
}

esp_err_t ota_server_start(void)
{
    static const route_t routes[] = {
        { "/status", HTTP_GET, false, status_get },
        { "/debug/screen", HTTP_GET, true, debug_screen_get },
        { "/ota/upload", HTTP_POST, true, ota_upload_post },
        { "/reboot", HTTP_POST, true, reboot_post },
        { "/volume", HTTP_POST, true, volume_post },
        { "/debug/tap", HTTP_POST, true, debug_tap_post },
        { "/debug/mic", HTTP_POST, true, debug_mic_post },
    };
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.stack_size = 8192;
    cfg.max_open_sockets = 4;
    cfg.max_uri_handlers = sizeof(routes) / sizeof(routes[0]);
    cfg.recv_wait_timeout = 15;
    cfg.lru_purge_enable = true;
    httpd_handle_t server;
    esp_err_t err = httpd_start(&server, &cfg);
    if (err != ESP_OK) return err;
    for (size_t i = 0; err == ESP_OK && i < sizeof(routes) / sizeof(routes[0]); ++i) {
        const httpd_uri_t uri = {
            .uri = routes[i].uri, .method = routes[i].method,
            .handler = dispatch_route, .user_ctx = (void *)&routes[i],
        };
        err = httpd_register_uri_handler(server, &uri);
    }
    if (err != ESP_OK) httpd_stop(server);
    return err;
}

bool lark_esp_hal_ota_is_pending_verify(void) { return pending_verification(); }

bool lark_esp_hal_ota_media_audio_ready(void)
{
    bool ok = media_audio_ready();
    if (!ok) ESP_LOGE(TAG, "Audio unavailable at OTA health check; continuing without rollback");
    return ok;
}

bool lark_esp_hal_ota_wait_connected(uint32_t timeout_ms)
{
    return net_client_connected() || (timeout_ms > 0 && net_client_wait_connected(timeout_ms));
}

bool lark_esp_hal_ota_confirm_valid(void)
{
    esp_err_t err = esp_ota_mark_app_valid_cancel_rollback();
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "Confirmed OTA image after edge hello");
        return true;
    }
    ESP_LOGE(TAG, "Confirm OTA image: %s", esp_err_to_name(err));
    return false;
}

void lark_esp_hal_ota_rollback_and_reboot(void)
{
    ESP_LOGE(TAG, "OTA boot health check failed (edge=%d)", net_client_connected());
    esp_err_t err = esp_ota_mark_app_invalid_rollback_and_reboot();
    ESP_LOGE(TAG, "Roll back OTA image: %s", esp_err_to_name(err));
    esp_restart();
}
