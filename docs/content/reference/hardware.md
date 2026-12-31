---
title: Hardware
description: Shipping ESP-VoCat v1.2 room stations (v0.38.0 on blood-esp@61ec1b760) and the experimental cordless Lark KALLSUP (Rev K) hardware track.
tags: [reference]
keywords: [hardware, esp-vocat, esp32-s3, kallsup, puck, bloodshot, waveshare, blood-esp]
---

Lark ships on off-the-shelf **ESP-VoCat v1.2** boards and explores a cordless custom-enclosure track (**Lark KALLSUP Rev K**) designed in pure Bloodshot SDF CAD.

## Shipping: ESP-VoCat v1.2 (`v0.38.0`)

- **Compute & screen:** ESP32-S3R8 (16 MB Flash / 8 MB PSRAM), round 360 × 360 `ST77916` QSPI LCD + `CST816S` capacitive touch.
- **Audio & power:** `ES7210` dual-mic ADC (+30 dB gain), `ES8311` DAC + 3 W speaker amp, `BQ27220` battery fuel gauge.
- **Firmware stack:** Thin ESP-IDF 5.5 hardware driver shim (`firmware/main/`, 4,515 LOC C) linked with native Xtensa LX7 Blood (`firmware/blood_fw/`, 5,361 LOC + shared `lark_ui`) built with `adonm/blood` (`xtensa-esp32s3` @ `61ec1b760`, 32-bit word-range lowering & loop-guard fixes):
  - `liblark_fw.a` `.text`: `654,314 B` (−5.02% vs prior compiler), `0` `.rodata.*.literal`, `0` `.tdata`/`.tbss`, weak hidden `__multi3`.
  - `lark.bin`: `1,497,536 B` (64% app partition free).
  - Owns display backlight/dim/overlay/dirty-rect policy, TTS jitter/pacing & energy accounting, wire codec, touch gestures, OTA HTTP upload/range/app-desc FSM, power/battery policy, telemetry formatting, and main task loops with `@budget(max_heap_allocs: 0)` hot paths.
  - Renders 60 FPS Braun/TE faces, on-device Now Playing, 100 Hz 12-bar VU bars, and 0 ms touch highlights from ~250 B `UI_STATE` packets over TCP `:8766`.

## Experimental R&D: Lark KALLSUP (Rev K — 2A Matte White)

A cordless tabletop voice & screen instrument (`70 × 70 × 130 mm`) that snaps a matte-white 22°-angled Top-Hat onto an **uncut IKEA KALLSUP** Bluetooth speaker using zero custom PCBs:

- **Board:** Waveshare `ESP32-S3-Touch-LCD-1.85C` V2 (`SKU 30683`, identical `ESP32-S3R8` + `ST77916` + `CST816S` + `ES8311` + `ES7210` + `NS4150B` chipset as ESP-VoCat v1.2).
- **Controls & power:** Protected `2500 mAh` `104050` LiPo pouch inside KALLSUP's rear cavity (`10–36 h` cordless), Adafruit `seesaw` I2C rotary crown encoder (`Alps EC11E`, twist = volume, click = Play/Pause), left-flank physical mute switch (`GPIO43`), and optional 12-LED `SK6812RGBW` warm halo ring (`GPIO44`).
- **Pure-Blood CAD & rendering:** Generated end-to-end with **Bloodshot** (`./blood/bin/lark puck-render`) for JLC3DP STLs, GLB, engineering blueprints, and OpenPBR studio renders.

See `hardware/lark-puck/README.md` in the repository for the full Rev K BOM, wiring diagram, and print tolerances.
