#include "ota_server.h"

#include <inttypes.h>
#include <stdio.h>
#include <string.h>

#include "audio.h"
#include "board.h"
#include "debug_parse.h"
#include "display.h"
#include "frame.h"
#include "esp_app_desc.h"
#include "esp_http_server.h"
#include "esp_image_format.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "media.h"
#include "power.h"
#include "sdkconfig.h"
#include "telemetry.h"
#include "telemetry_logic.h"
#include "wifi.h"
#include "net_client.h"
#ifdef LARK_BLOOD_FW
#include "lark_fw_blood.h"
#endif

static const char *TAG = "ota";

static bool pending_verification(void)
{
    esp_ota_img_states_t state;
    return esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK &&
           state == ESP_OTA_IMG_PENDING_VERIFY;
}

static esp_err_t text_response(httpd_req_t *request, const char *status, const char *message)
{
    httpd_resp_set_status(request, status);
    httpd_resp_set_type(request, "text/plain");
    return httpd_resp_sendstr(request, message);
}

static esp_err_t json_response(httpd_req_t *request, const char *json)
{
    httpd_resp_set_type(request, "application/json");
    return httpd_resp_sendstr(request, json);
}

static bool require_token(httpd_req_t *request)
{
    static const char expected[] = CONFIG_LARK_TOKEN;
    char actual[sizeof(expected)];
    size_t len = httpd_req_get_hdr_value_len(request, "X-Lark-Token");
    if (len && len == sizeof(expected) - 1 &&
        httpd_req_get_hdr_value_str(request, "X-Lark-Token", actual, sizeof(actual)) == ESP_OK) {
#ifdef LARK_BLOOD_FW
        if (lark_fw_ota_token_eq((const uint8_t *)expected, sizeof(expected) - 1,
                                 (const uint8_t *)actual, len)) {
            return true;
        }
#else
        unsigned diff = 0;
        for (size_t i = 0; i < len; ++i) {
            diff |= (unsigned char)expected[i] ^ (unsigned char)actual[i];
        }
        if (!diff) return true;
#endif
    }
    text_response(request, "401 Unauthorized", "Invalid device token\n");
    return false;
}

static esp_err_t read_bytes(httpd_req_t *request, char *buf, size_t len)
{
    for (size_t offset = 0; offset < len;) {
        int count = httpd_req_recv(request, buf + offset, len - offset);
        if (count <= 0) {
            text_response(request, "408 Request Timeout", "Incomplete request body\n");
            return ESP_FAIL;
        }
        offset += count;
    }
    return ESP_OK;
}

static bool read_json_body(httpd_req_t *request, char *buf, size_t cap, const char *usage, esp_err_t *err)
{
    size_t len = request->content_len;
    if (!len || len >= cap) {
        *err = text_response(request, "400 Bad Request", usage);
        return false;
    }
    *err = read_bytes(request, buf, len);
    if (*err != ESP_OK) return false;
    buf[len] = '\0';
    return true;
}

#define TELEMETRY_JSON_VAL(name, type, atype, fmt) , hw.name

static esp_err_t status_get(httpd_req_t *request)
{
    char ip[WIFI_IP_LEN];
    wifi_get_ip(ip);
    telemetry_t hw = telemetry_read();
    const esp_partition_t *running = esp_ota_get_running_partition();
    battery_status_t battery = battery_status();
    char pct[12] = "null", mv[16] = "null";
    if (battery.pct >= 0) {
        snprintf(pct, sizeof(pct), "%d", battery.pct);
        snprintf(mv, sizeof(mv), "%u", battery.millivolts);
    }
    char json[1152];
    int len = snprintf(json, sizeof(json),
             "{\"device\":\"%s\",\"character\":\"" BOARD_CHARACTER "\",\"mac\":\"%s\",\"ip\":\"%s\",\"wifi_rssi\":%d,"
             "\"wifi_bssid\":\"%s\",\"wifi_channel\":%u,"
             "\"free_heap\":%zu,\"min_free_heap\":%zu,\"free_psram\":%zu,\"uptime_s\":%" PRIu64 ",\"cpu_pct\":%u,"
             "\"firmware\":\"%s\",\"running_partition\":\"%s\",\"reset_reason\":\"%s\","
             "\"board\":\"" BOARD_NAME "\",\"width\":%d,\"height\":%d,\"has_battery\":%s,"
             "\"volume\":%d,\"battery_pct\":%s,\"battery_mv\":%s,\"charging\":%s,\"sleeping\":%s,\"connected\":%s,"
             "\"ota_pending\":%s"
             TELEMETRY_IO_JSON "}",
             device_id, device_mac, ip, hw.wifi_rssi,
             hw.wifi_bssid, (unsigned)hw.wifi_channel,
             hw.free_heap, hw.min_free_heap, hw.free_psram, hw.uptime_s, hw.cpu_pct,
             esp_app_get_description()->version, running->label,
             telemetry_reset_reason((int)esp_reset_reason()),
             FRAME_WIDTH, FRAME_HEIGHT, BOARD_HAS_BATTERY ? "true" : "false",
             audio_get_volume(), pct, mv, BOARD_HAS_BATTERY ? (battery.charging ? "true" : "false") : "null",
             display_is_sleeping() ? "true" : "false", net_client_connected() ? "true" : "false",
             pending_verification() ? "true" : "false"
             TELEMETRY_IO_FIELDS(TELEMETRY_JSON_VAL));
    if (len < 0 || (size_t)len >= sizeof(json)) {
        return text_response(request, "500 Internal Server Error", "Status response too large\n");
    }
    return json_response(request, json);
}

static esp_err_t respond_and_reboot(httpd_req_t *request, const char *message)
{
    esp_err_t err = text_response(request, "200 OK", message);
    // Give TCP a chance to transmit the response before resetting the interface.
    vTaskDelay(pdMS_TO_TICKS(500));
    esp_restart();
    return err;
}

static esp_err_t reboot_post(httpd_req_t *request)
{
    return respond_and_reboot(request, "Rebooting\n");
}

static esp_err_t volume_post(httpd_req_t *request)
{
    char body[64];
    esp_err_t err;
    if (!read_json_body(request, body, sizeof(body), "Expected {\"level\":0..100}\n", &err)) return err;
    int value = -1;
    if (!debug_parse_level(body, &value)) {
        return text_response(request, "400 Bad Request", "Expected an integer level from 0 to 100\n");
    }
    if (audio_set_volume(value, true) != ESP_OK) {
        return text_response(request, "503 Service Unavailable", "Could not save volume\n");
    }
    display_wake();
    media_chime(AUDIO_HAPPY_TONE);
    char reply[40];
    snprintf(reply, sizeof(reply), "{\"ok\":true,\"volume\":%d}", value);
    return json_response(request, reply);
}

static bool matching_board(const esp_app_desc_t *image)
{
    const char *project = esp_app_get_description()->project_name;
    return strncmp(image->project_name, project, sizeof(image->project_name)) == 0;
}

static esp_err_t ota_upload_post(httpd_req_t *request)
{
    const esp_partition_t *target = esp_ota_get_next_update_partition(NULL);
    if (!target) return text_response(request, "500 Internal Server Error", "No OTA partition\n");
    const size_t desc_off = sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t);
    const size_t min_image = desc_off + sizeof(esp_app_desc_t);
    if (request->content_len < min_image || request->content_len > target->size) {
        return text_response(request, "400 Bad Request", "Invalid image size\n");
    }

    char chunk[2048];
    _Static_assert(sizeof(chunk) >= sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t) + sizeof(esp_app_desc_t),
                   "OTA chunk must fit image header and app descriptor");
    size_t remaining = request->content_len;
    size_t len = remaining < sizeof(chunk) ? remaining : sizeof(chunk);
    if (read_bytes(request, chunk, len) != ESP_OK) return ESP_FAIL;
    esp_app_desc_t image;
    memcpy(&image, chunk + desc_off, sizeof(image));
#ifdef LARK_BLOOD_FW
    {
        const char *project = esp_app_get_description()->project_name;
        uint8_t rc = lark_fw_ota_validate_header(
            (uint64_t)request->content_len, (uint64_t)min_image, (uint64_t)target->size,
            (const uint8_t *)&image, sizeof(image),
            (const uint8_t *)project, strlen(project));
        if (rc == 1) return text_response(request, "400 Bad Request", "Invalid image size\n");
        if (rc == 2) return text_response(request, "400 Bad Request", "Invalid firmware image\n");
        if (rc == 3) return text_response(request, "400 Bad Request", "Firmware is for a different board\n");
    }
#else
    if (image.magic_word != ESP_APP_DESC_MAGIC_WORD) {
        return text_response(request, "400 Bad Request", "Invalid firmware image\n");
    }
    if (!matching_board(&image)) {
        return text_response(request, "400 Bad Request", "Firmware is for a different board\n");
    }
#endif

    esp_ota_handle_t update;
    esp_err_t err = esp_ota_begin(target, OTA_WITH_SEQUENTIAL_WRITES, &update);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Begin upload: %s", esp_err_to_name(err));
        return text_response(request, "500 Internal Server Error", "Could not start OTA\n");
    }
    do {
        err = esp_ota_write(update, chunk, len);
        if (err != ESP_OK) {
            esp_ota_abort(update);
            ESP_LOGE(TAG, "Write upload: %s", esp_err_to_name(err));
            text_response(request, "400 Bad Request", "OTA write failed or image is invalid\n");
            return ESP_FAIL;
        }
        remaining -= len;
        len = remaining < sizeof(chunk) ? remaining : sizeof(chunk);
    } while (remaining > 0 && read_bytes(request, chunk, len) == ESP_OK);
    if (remaining > 0) {
        esp_ota_abort(update);
        return ESP_FAIL;
    }

    err = esp_ota_end(update);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Verify upload: %s", esp_err_to_name(err));
        return text_response(request, "400 Bad Request", "Invalid firmware image\n");
    }
    if (esp_ota_get_partition_description(target, &image) != ESP_OK || !matching_board(&image)) {
        return text_response(request, "400 Bad Request", "Firmware is for a different board\n");
    }
    err = esp_ota_set_boot_partition(target);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Set boot partition: %s", esp_err_to_name(err));
        return text_response(request, "500 Internal Server Error", "Could not activate OTA image\n");
    }
    return respond_and_reboot(request, "OTA installed; rebooting\n");
}

static esp_err_t debug_tap_post(httpd_req_t *request)
{
    char body[64];
    esp_err_t err;
    if (!read_json_body(request, body, sizeof(body), "Expected {\"x\":N,\"y\":M}\n", &err)) return err;
    uint16_t x = 0, y = 0;
    if (!debug_parse_tap(body, FRAME_WIDTH, FRAME_HEIGHT, &x, &y)) {
        return text_response(request, "400 Bad Request", "Expected {\"x\":0..W-1,\"y\":0..H-1}\n");
    }
    if (!display_inject_tap(x, y)) {
        return text_response(request, "503 Service Unavailable", "Touch task unavailable\n");
    }
    char reply[48];
    snprintf(reply, sizeof(reply), "{\"ok\":true,\"x\":%u,\"y\":%u}\n", x, y);
    return json_response(request, reply);
}

static esp_err_t debug_mic_post(httpd_req_t *request)
{
    size_t total = request->content_len;
    // Invalidate any previously committed buffer even when this body is
    // rejected, so a stale sample never plays after a failed upload.
    uint32_t gen = media_debug_mic_begin();
    if (!debug_mic_len_valid(total, DEBUG_MIC_MAX_BYTES)) {
        return text_response(request, "400 Bad Request", "Expected 1..320000 even bytes of 16 kHz mono PCM\n");
    }
    uint8_t chunk[2048];
    for (size_t offset = 0; offset < total;) {
        size_t want = total - offset < sizeof(chunk) ? total - offset : sizeof(chunk);
        int got = httpd_req_recv(request, (char *)chunk, want);
        if (got <= 0) {
            media_debug_mic_abort(gen);
            return text_response(request, "408 Request Timeout", "Incomplete PCM body\n");
        }
        bool last = offset + (size_t)got == total;
        if (!media_debug_mic_load(gen, offset, chunk, (size_t)got, total, last)) {
            media_debug_mic_abort(gen);
            return text_response(request, "503 Service Unavailable", "Debug mic buffer unavailable\n");
        }
        offset += (size_t)got;
    }
    char reply[48];
    snprintf(reply, sizeof(reply), "{\"ok\":true,\"bytes\":%zu}\n", total);
    return json_response(request, reply);
}

static esp_err_t debug_screen_get(httpd_req_t *request)
{
    char w_hdr[12], h_hdr[12];
    snprintf(w_hdr, sizeof(w_hdr), "%d", FRAME_WIDTH);
    snprintf(h_hdr, sizeof(h_hdr), "%d", FRAME_HEIGHT);
    httpd_resp_set_type(request, "application/octet-stream");
    httpd_resp_set_hdr(request, "X-Width", w_hdr);
    httpd_resp_set_hdr(request, "X-Height", h_hdr);

    enum { CHUNK_PIXELS = 512 };
    uint16_t chunk[CHUNK_PIXELS];
    for (size_t off = 0; off < FRAME_PIXELS; off += CHUNK_PIXELS) {
        size_t count = FRAME_PIXELS - off < CHUNK_PIXELS ? FRAME_PIXELS - off : CHUNK_PIXELS;
        display_copy_fb_chunk(chunk, off, count);
        esp_err_t err = httpd_resp_send_chunk(request, (const char *)chunk, count * sizeof(uint16_t));
        if (err != ESP_OK) return err;
    }
    return httpd_resp_send_chunk(request, NULL, 0);
}

typedef struct {
    const char *uri;
    httpd_method_t method;
    bool auth;
    esp_err_t (*handler)(httpd_req_t *);
} route_t;

static esp_err_t dispatch_route(httpd_req_t *request)
{
    const route_t *route = request->user_ctx;
    return (!route->auth || require_token(request)) ? route->handler(request) : ESP_OK;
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
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.stack_size = 8192;
    config.max_open_sockets = 4;
    config.max_uri_handlers = sizeof(routes) / sizeof(routes[0]);
    config.recv_wait_timeout = 15;
    config.lru_purge_enable = true;
    httpd_handle_t server;
    esp_err_t err = httpd_start(&server, &config);
    if (err != ESP_OK) return err;
    for (size_t i = 0; err == ESP_OK && i < sizeof(routes) / sizeof(routes[0]); ++i) {
        const httpd_uri_t uri = {
            .uri = routes[i].uri, .method = routes[i].method, .handler = dispatch_route,
            .user_ctx = (void *)&routes[i],
        };
        err = httpd_register_uri_handler(server, &uri);
    }
    if (err != ESP_OK) httpd_stop(server);
    return err;
}

#ifdef LARK_BLOOD_FW
bool lark_esp_hal_ota_is_pending_verify(void)
{
    return pending_verification();
}

bool lark_esp_hal_ota_media_audio_ready(void)
{
    bool ok = media_audio_ready();
    if (!ok) {
        ESP_LOGE(TAG, "Audio unavailable at OTA health check; continuing without rollback");
    }
    return ok;
}

bool lark_esp_hal_ota_wait_connected(uint32_t timeout_ms)
{
    if (net_client_connected()) return true;
    return timeout_ms > 0 && net_client_wait_connected(timeout_ms);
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
}
#endif

void ota_check_boot(int64_t boot_us)
{
#ifdef LARK_BLOOD_FW
    lark_fw_ota_check_boot(boot_us);
#else
    if (!pending_verification()) return;
    // Roll back only if the edge never completes HELLO_OK within 45 s of
    // boot. Audio init is logged but not fatal: a codec fault must not roll
    // back every image forever.
    if (!media_audio_ready()) {
        ESP_LOGE(TAG, "Audio unavailable at OTA health check; continuing without rollback");
    }
    int64_t remaining_us = 45 * 1000000LL - (esp_timer_get_time() - boot_us);
    if ((net_client_connected() || (remaining_us > 0 && net_client_wait_connected((uint32_t)(remaining_us / 1000))))) {
        esp_err_t err = esp_ota_mark_app_valid_cancel_rollback();
        if (err == ESP_OK) {
            ESP_LOGI(TAG, "Confirmed OTA image after edge hello");
            return;
        }
        ESP_LOGE(TAG, "Confirm OTA image: %s", esp_err_to_name(err));
    }
    ESP_LOGE(TAG, "OTA boot health check failed (edge=%d)", net_client_connected());
    esp_err_t err = esp_ota_mark_app_invalid_rollback_and_reboot();
    ESP_LOGE(TAG, "Roll back OTA image: %s", esp_err_to_name(err));
    // USB flashes may have no known-good OTA image. Keep local recovery reachable.
#endif
}
