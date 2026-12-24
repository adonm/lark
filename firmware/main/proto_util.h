#pragma once

// Envelope and URL helpers included at the end of proto.h (Blood-backed).
#include "lark_fw_blood.h"

static inline void lark_pack_hdr(uint8_t *dst, uint8_t type, uint16_t seq, uint32_t length)
{
    (void)lark_fw_proto_pack_hdr(dst, LARK_PROTO_HDR_SIZE, type, seq, length);
}

static inline bool lark_unpack_hdr(const uint8_t *src, lark_hdr_t *out)
{
    if (!src || !out) return false;
    uint32_t f[3] = { 0, 0, 0 };
    if (!lark_fw_proto_unpack_hdr(src, LARK_PROTO_HDR_SIZE, f, 3)) return false;
    out->magic = LARK_PROTO_MAGIC;
    out->type = (uint8_t)f[0];
    out->seq = (uint16_t)f[1];
    out->length = f[2];
    return true;
}

static inline bool lark_parse_edge_url(const char *url, char *host_out, size_t host_cap, uint16_t *port_out)
{
    if (!url || !host_out || !host_cap || !port_out) return false;
    uint16_t port = 0;
    if (!lark_fw_proto_parse_edge_url((const uint8_t *)url, strlen(url), (uint8_t *)host_out, host_cap, &port, 1)) {
        return false;
    }
    *port_out = port;
    return true;
}
