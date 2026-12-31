---
title: Lark
description: Braun / Teenage Engineering-inspired household voice & screen instrument built in native Blood.
keywords: [lark, blood, vocat, esp32, voice, instrument, quickstart]
---

One native **Blood** daemon (`larkd`, managed by `lark.service`) owns every room station, runs speech recognition and synthesis 100% locally in-process, casts movies/TV/YouTube, plays podcasts & local audiobooks with unified queues and cross-device handoff, and drives round 360 × 360 **ESP-VoCat v1.2** touchscreens over a single LAN TCP connection.

![Lark round voice and screen instruments](/lark/diagrams/lark-hero.jpg)

:::cards
::card[Architecture](./architecture.md)
16 capability-fenced Blood crates (0 `unsafe`), shared `lark_ui` across host/WASM/Xtensa LX7, 18-table SQLite WAL v2 store, `pkg/otel` tracing, and 11 LLM tools.
::card[Roadmap](./roadmap.md)
Active Blood-native hardening roadmap (Phases B1–B6: zero-warning Bandage, arenas, structured concurrency, `std.sim`, QEMU Xtensa benchmarks) plus completed Phases 1–5, M0–M4, and R0–R5.
::card[Blood Alignment](./blood-alignment.md)
Measured Blood `0.0.28` scorecard: capabilities, `bandage` boundaries, first-party packages, linear types, `@budget` guards, `pkg/verify` proofs, and next-frontier targets.
::card[Media & Listening](./media-and-listening.md)
Unified playback engine, Up Next queue, cross-device handoff, `bloodstream/pkg/bs_proxy` LAN HLS remuxing, local audiobook library upload, and zero-interruption deploy resume.
::card[Wire Protocol v2](./reference/protocol.md)
20-message binary TCP `:8766` wire contract (`10` uplink / `10` downlink, on-device `UI_STATE`) shared byte-for-byte with ESP32-S3 firmware.
::card[Operations & Testing](./reference/operations.md)
Day-to-day onboarding, push OTA, `pkg/metrics`, debug audio ring, and the `./blood/bin/lark check` gate.
:::

## Quick start

### 1. Build and install the host (`larkd`)

Requires **Blood** (`~/.blood/bin/blood`, pinned to `0.0.28`), Clang 16+, and a systemd user session.

```sh
(cd blood && unset CC && blood build lark_cli.main -o bin/lark)
./blood/bin/lark setup
```

`lark setup` downloads and SHA-256-verifies all 4 ONNX speech models (plus 16 Phonon voices), builds native `larkd`, `lark`, and `vocat.wasm`, and starts `lark.service`. Rebuild and restart anytime with zero-interruption media auto-resume:

```sh
~/.local/share/lark/lark deploy
```

### 2. Flash an ESP-VoCat v1.2 room station

```sh
cp firmware/sdkconfig.local.example firmware/sdkconfig.local
chmod 600 firmware/sdkconfig.local
lark fw build
lark fw flash /dev/ttyACM0
```

### 3. Pair Delta Chat & run the verification gate

```sh
~/.local/share/lark/lark pair
./blood/bin/lark check
./blood/bin/lark hooks install
```

:::tip[In-repo Bloody docs]
This documentation site is built with [Bloody](https://bloodydocs.com/), a zero-Node static docs generator written in Blood. Preview locally with `cd docs && bloody dev`, validate with `bloody check --strict`, or build static HTML + `llms.txt` with `bloody build`.
:::
