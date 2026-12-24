#pragma once

// Envelope and URL helpers included at the end of proto.h.
#ifdef LARK_BLOOD_FW
#include "lark_fw_blood.h"
#endif

static inline void lark_pack_hdr(uint8_t *dst, uint8_t type, uint16_t seq, uint32_t length)
{
#ifdef LARK_BLOOD_FW
    (void)lark_fw_proto_pack_hdr(dst, LARK_PROTO_HDR_SIZE, type, seq, length);
#else
    dst[0] = LARK_PROTO_MAGIC;
    dst[1] = type;
    dst[2] = (uint8_t)(seq & 0xFF);
    dst[3] = (uint8_t)(seq >> 8);
    dst[4] = (uint8_t)(length & 0xFF);
    dst[5] = (uint8_t)((length >> 8) & 0xFF);
    dst[6] = (uint8_t)((length >> 16) & 0xFF);
    dst[7] = (uint8_t)((length >> 24) & 0xFF);
#endif
}

static inline bool lark_unpack_hdr(const uint8_t *src, lark_hdr_t *out)
{
    if (!src || !out) return false;
#ifdef LARK_BLOOD_FW
    uint32_t f[3] = { 0, 0, 0 };
    if (!lark_fw_proto_unpack_hdr(src, LARK_PROTO_HDR_SIZE, f, 3)) return false;
    out->magic = LARK_PROTO_MAGIC;
    out->type = (uint8_t)f[0];
    out->seq = (uint16_t)f[1];
    out->length = f[2];
    return true;
#else
    if (src[0] != LARK_PROTO_MAGIC) return false;
    uint32_t length = (uint32_t)src[4] | ((uint32_t)src[5] << 8) |
                      ((uint32_t)src[6] << 16) | ((uint32_t)src[7] << 24);
    if (length > LARK_PROTO_MAX_PAYLOAD) return false;
    out->magic = src[0];
    out->type = src[1];
    out->seq = (uint16_t)src[2] | ((uint16_t)src[3] << 8);
    out->length = length;
    return true;
#endif
}

static inline bool lark_parse_port(const char *s, size_t len, uint16_t *out)
{
    if (!len) return false;
    uint32_t v = 0;
    for (size_t i = 0; i < len; ++i) {
        if (s[i] < '0' || s[i] > '9') return false;
        v = v * 10 + (uint32_t)(s[i] - '0');
        if (v > 65535) return false;
    }
    if (v == 0) return false;
    *out = (uint16_t)v;
    return true;
}

static inline bool lark_parse_edge_url(const char *url, char *host_out, size_t host_cap, uint16_t *port_out)
{
    if (!url || !host_out || !host_cap || !port_out) return false;
#ifdef LARK_BLOOD_FW
    uint16_t port = 0;
    if (!lark_fw_proto_parse_edge_url((const uint8_t *)url, strlen(url), (uint8_t *)host_out, host_cap, &port, 1)) {
        return false;
    }
    *port_out = port;
    return true;
#else
    const char *p = url;
    bool custom_port = true;
    if (!strncmp(url, "http://", 7)) {
        p = url + 7;
        custom_port = false;
    } else if (!strncmp(url, "lark://", 7)) {
        p = url + 7;
    } else if (strstr(url, "://")) {
        return false;
    }
    size_t auth_len = strcspn(p, "/?#");
    if (!auth_len || memchr(p, '@', auth_len)) return false;

    const char *host_start = p, *port_str = NULL;
    size_t host_len = auth_len, port_len = 0;
    if (p[0] == '[') {
        const char *close = memchr(p, ']', auth_len);
        if (!close || close == p + 1) return false;
        host_start = p + 1;
        host_len = (size_t)(close - host_start);
        if (close + 1 < p + auth_len) {
            if (close[1] != ':') return false;
            port_str = close + 2;
            port_len = (size_t)((p + auth_len) - port_str);
        }
    } else {
        const char *colon = memchr(p, ':', auth_len);
        if (colon) {
            port_str = colon + 1;
            port_len = (size_t)((p + auth_len) - port_str);
            if (memchr(port_str, ':', port_len)) return false;
            host_len = (size_t)(colon - p);
        }
    }
    uint16_t port = LARK_DEFAULT_DEVICE_PORT;
    if (port_str) {
        uint16_t parsed = 0;
        if (!lark_parse_port(port_str, port_len, &parsed)) return false;
        if (custom_port) port = parsed;
    }
    if (!host_len || host_len >= host_cap) return false;
    memcpy(host_out, host_start, host_len);
    host_out[host_len] = '\0';
    *port_out = port;
    return true;
#endif
}
