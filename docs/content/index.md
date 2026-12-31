---
title: Lark
description: Braun / Teenage Engineering-inspired household voice & screen instrument built in native Blood.
keywords: [lark, blood, vocat, esp32, voice, instrument, quickstart]
---

One native **Blood** daemon (`larkd`, managed by `lark.service`) owns every room station, runs speech recognition and synthesis 100% locally in-process, casts movies/TV/YouTube and plays podcasts & audiobooks, and drives round 360 × 360 **ESP-VoCat v1.2** touchscreens over a single LAN TCP connection.

![Lark round voice and screen instruments](/lark/diagrams/lark-hero.jpg)

:::cards
::card[Architecture](./architecture.md)
15 capability-fenced Blood crates, shared `lark_ui` rendering across host, WASM, and Xtensa LX7, 12-table SQLite WAL v2 store, `pkg/otel` tracing, and 11 LLM tools.
::card[Roadmap](./roadmap.md)
Phased Blood-alignment plan: decomposing `lark_server`, zero-advice `blood lint`, pure-Blood `/remote` & runtime, `pkg/abi`, `pkg/otel`, and KALLSUP Rev K hardware.
::card[Blood Alignment](./blood-alignment.md)
How Lark leverages Blood `0.0.28` capabilities, `bandage` boundaries, first-party packages, `@budget` guards, and `pkg/verify` proofs.
::card[Media & Listening](./media-and-listening.md)
Multi-debrid TV/YouTube casting, LAN HLS remuxing, pure-Blood podcast/audiobook streaming, and 2,000-row finished-first history.
::card[Wire Protocol v2](./reference/protocol.md)
23-message binary TCP `:8766` wire contract shared byte-for-byte with ESP32-S3 firmware.
::card[Operations & Testing](./reference/operations.md)
Day-to-day onboarding, push OTA, `pkg/metrics`, debug audio ring, and the `./blood/bin/lark check` gate.
:::

## Quick start

### 1. Build and install the host (`larkd`)

Requires **Blood** (`~/.blood/bin/blood`, pinned to `0.0.28`), Clang 16+, `ffmpeg`, `curl`, and a systemd user session.

```sh
(cd blood && unset CC && blood build lark_cli.main -o bin/lark)
./blood/bin/lark setup
```

`lark setup` downloads and SHA-256-verifies all 4 ONNX speech models (plus 16 Phonon voices), builds native `larkd`, `lark`, and `vocat.wasm`, and starts `lark.service`. Rebuild and restart anytime with:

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
