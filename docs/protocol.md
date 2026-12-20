# Terminal wire protocol v2

Shared binary wire contract between `brain/src/edge/proto.ts` (TypeScript host)
and `firmware/main/proto.h` (ESP32-S3 firmware), verified byte-for-byte against
`firmware/tests/testdata/proto_fixtures.h` in both C and Node tests.

All traffic flows over one TCP connection on port `:8766` (default).

## Envelope

Every message is an 8-byte little-endian envelope followed by the payload:

| Offset | Field | Type | Width | Notes |
| --- | --- | --- | --- | --- |
| 0 | `magic` | u8 | 1 | `0x4C` (`'L'`) |
| 1 | `type` | u8 | 1 | Message type byte |
| 2 | `seq` | u16 | 2 | Monotonic sequence |
| 4 | `length` | u32 | 4 | Payload byte length (max 327,680) |

## Terminal → Host messages

### `0x01` HELLO

Fixed prefix: 11 bytes, followed by four `str8` strings (`id`, `board`, `firmware`, `token`).

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | `proto_version` | u8 | Must be `2` |
| 1 | `flags` | u8 | `bit0`: battery, `bit1`: audio |
| 2 | `width` | u16 | Panel width in physical pixels |
| 4 | `height` | u16 | Panel height in physical pixels |
| 6 | `shape` | u8 | `0`: round (VoCat), `1`: rect (BOX-3) |
| 7 | `id_len` | u8 | Length of `id` string |
| 8 | `board_len` | u8 | Length of `board` string |
| 9 | `fw_len` | u8 | Length of `firmware` string |
| 10 | `tok_len` | u8 | Length of `token` string |

### `0x03` TELEMETRY

Fixed size: 12 bytes. Sent every 5 s awake, 15 s asleep.

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | `wifi_rssi` | i8 | Wi-Fi RSSI in dBm |
| 1 | `battery_pct` | i8 | 0–100 or `-1` if absent |
| 2 | `cpu_pct` | u8 | 0–100 |
| 3 | `flags` | u8 | `bit0`: sleeping, `bit1`: charging |
| 4 | `free_heap` | u32 | Free internal heap bytes |
| 8 | `uptime_s` | u32 | Seconds since boot |

### `0x04` TAP

Fixed size: 6 bytes.

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | `x` | u16 | Physical X coordinate |
| 2 | `y` | u16 | Physical Y coordinate |
| 4 | `rev_lo` | u16 | Low 16 bits of shown screen revision |

### `0x05` REC_PCM

2-byte `session` (u16) followed by 16 kHz mono s16le PCM bytes (normally 640 bytes = 20 ms).

### `0x07` REC_END

Fixed size: 3 bytes (`session` u16, `cancelled` u8). Sent strictly after the last `REC_PCM` of `session`.

### `0x08` TTS_ACK

Fixed size: 5 bytes (`aborted` u8, `audio_id` u32).

### `0x0F` PING / `0x10` PONG

Fixed size: 4 bytes (`ts_low32` u32 echoed back).

## Host → Terminal messages

### `0x81` WELCOME

Fixed size: 1 byte (`proto_version` u8 = `2`).

### `0x82` REJECT

`reason` u8 (`1`: bad token, `2`: bad version, `3`: bad hello) followed by `msg_len` u8 and UTF-8 message bytes.

### `0x83` FRAME

Fixed prefix: 11 bytes followed by encoded RGB565-BE pixels (`0`: RAW, `1`: raw LZ4 block).

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | `x` | u16 | Dirty-rect X (even-aligned) |
| 2 | `y` | u16 | Dirty-rect Y |
| 4 | `w` | u16 | Dirty-rect width (even-aligned) |
| 6 | `h` | u16 | Dirty-rect height |
| 8 | `rev_lo` | u16 | Low 16 bits of screen revision |
| 10 | `codec` | u8 | `0`: Raw RGB565-BE, `1`: LZ4 block |

### `0x86` REC_CTRL

Fixed size: 3 bytes (`op` u8: `0`=Stop, `1`=Start, `2`=Cancel; `session` u16).

### `0x87` TTS_CTRL

Fixed size: 5 bytes (`op` u8: `0`=Stop, `1`=Start, `2`=End; `audio_id` u32).

### `0x88` TTS_PCM

Raw 16 kHz mono s16le PCM payload bytes for the active `audio_id`.

### `0x8A` CHIME

Fixed size: 1 byte (`kind` u8: `0`=Tap, `1`=Think, `2`=Cancel, `3`=Intercom, `4`=Ring).

### `0x8B` POWER

Fixed size: 1 byte (`level` u8: `0`=sleep, `1..100`=backlight percent).

### `0x8C` VOLUME

Fixed size: 1 byte (`level` u8: `0..100` speaker volume percent).
