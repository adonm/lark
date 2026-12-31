---
title: Wire Protocol v2
description: Shared 20-message binary TCP wire contract between lark_proto (Blood host) and ESP32-S3 firmware.
tags: [reference]
keywords: [protocol, tcp, 8766, wire, envelope, ui_state, vocat]
---

Shared binary wire contract between `blood/crates/lark_proto/src/lib.blood` (Blood host) and `firmware/main/proto.h` (ESP32-S3 firmware), verified with Blood `pkg/abi` (`lark abi-gen` C11 `_Static_assert` layout headers), `lark_proto` unit/property tests, and firmware C ABI smoke checks.

All traffic flows over one TCP connection on port `:8766` (default). The protocol defines **20** message types (10 terminal → host, 10 host → terminal). Legacy pixel/strip frame opcodes (`0x83`, `0x8E`, `0x8F`) were retired in Phase R1 now that all terminals render locally via `UI_STATE` (`0x90`).

![Terminal wire protocol v2](/lark/diagrams/wire.svg)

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
| 1 | `flags` | u8 | Capability bitmask: `bit0` (`0x01`): battery, `bit1` (`0x02`): audio, `bit2` (`0x04`): led, `bit3` (`0x08`): buttons, `bit4` (`0x10`): imu, `bit5` (`0x20`): env_sensor, `bit6` (`0x40`): mute_switch, `bit7` (`0x80`): local_anim |
| 2 | `width` | u16 | Panel width in physical pixels |
| 4 | `height` | u16 | Panel height in physical pixels |
| 6 | `shape` | u8 | `0`: round (VoCat), `1`: rect |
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

### `0x09` INPUT

Fixed size: 3 bytes. Reports physical button clicks/long-presses, mute switch changes, and IMU gestures.

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | `kind` | u8 | `0`: button_click, `1`: button_long, `2`: mute_changed, `3`: imu_shake, `4`: imu_flip, `5`: voice_barge_in, `6`: rotary_delta |
| 1 | `id` | u8 | Input index (e.g. button ID `0`, `1`) |
| 2 | `value` | u8 | Event value (e.g. mute `0`/`1`, flip `0`=face-up / `1`=face-down) |

### `0x0A` SENSORS

Fixed size: 8 bytes. Periodic environmental, battery voltage, and hardware switch snapshot.

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | `temp_c_x100` | i16 | Temperature in 0.01 °C (`-32768` / `0x8000` if absent) |
| 2 | `humidity_x100` | u16 | Relative humidity in 0.01 % (`0xFFFF` if absent) |
| 4 | `battery_mv` | u16 | Battery voltage in mV (`0` if absent) |
| 6 | `flags` | u8 | `bit0`: muted, `bit1`: env_valid, `bit2`: imu_valid |
| 7 | `reserved` | u8 | Reserved (`0`) |

### `0x0F` PING / `0x10` PONG

Fixed size: 4 bytes (`ts_low32` u32 echoed back).

## Host → Terminal messages

### `0x81` WELCOME

Fixed size: 1 byte (`proto_version` u8 = `2`).

### `0x82` REJECT

`reason` u8 (`1`: bad token, `2`: bad version, `3`: bad hello) followed by `msg_len` u8 and UTF-8 message bytes.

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

### `0x8D` LED

Fixed size: 6 bytes. Controls an onboard RGB/status LED when `HELLO.flags` advertises `bit2` (`led`).

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | `mode` | u8 | `0`: off, `1`: on, `2`: blink_slow, `3`: blink_fast, `4`: pulse |
| 1 | `r` | u8 | Red channel (`0..255`) |
| 2 | `g` | u8 | Green channel (`0..255`) |
| 3 | `b` | u8 | Blue channel (`0..255`) |
| 4 | `period_ms` | u16 | Blink/pulse period in milliseconds (`0` = device default) |

### `0x90` UI_STATE

Variable compact binary payload (`0x55` magic, version `1`, length-prefixed UTF-8 fields + scalars, ~120–350 B) encoding `lark_ui.UiState`. Sent to all native-UI terminals (`v0.32.0+`). The terminal renders all Braun/TE screens, local 1 Hz clock & timer countdowns, 60 FPS UTF-8 ticker scrolling, 100 Hz VU bars, and 0 ms touch press feedback directly on-device using the shared `lark_ui` Blood crate.
