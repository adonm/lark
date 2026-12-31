---
title: Roadmap
description: Completed Blood-native engineering roadmap across 15-crate decomposition, pure-Blood runtime, first-party platform alignment, and KALLSUP Rev K hardware.
---

All five phases of Lark's Blood-native architectural alignment roadmap are **complete and shipped on Blood `0.0.28`**.

## Phase 1 — Blood workspace decomposition & zero-advice hygiene ✅

- **15 capability-fenced crates:** Decomposed the former 53k LOC `lark_server` monolith into `lark_edge`, `lark_llm`, `lark_media`, `lark_core`, `lark_http`, and `lark_daemon`, confining `lark_vk` (`allow_ffi: true`) strictly to `lark_daemon`, `korotkoff` + `tls12` to `lark_media`, and `bs_remux` to `lark_http`, all statically enforced in `blood/bandage.toml`.
- **Zero `blood lint` findings:** Cleared all 107 lint advice items (`needless_clone`, `unused_needs`, `bool_param_flag`, `swappable_str_params`, `unmarked_copy`) with `"allow": []` in `blood/blood-lint.json`.
- **Zero-alloc `@budget` & `pkg/verify` proofs:** Added `@budget(max_heap_allocs: 0)` tests for `lark_ui` (`encode_ui_state_into` + zero-alloc `put_str16`), `lark_proto` (`REC_PCM` / `TTS_PCM` chunk framing), and `lark_media` (MP3 frame & M4A box headers), plus exhaustive BFS `verify.Model` proofs for media proxy cache/HLS eviction, multi-file audiobook queue transitions, and `AuthStore` OAuth refresh monotonicity.

## Phase 2 — Pure-Blood `/remote` frontend & zero-shell-out runtime ✅

- **Pure-Blood Listen UI in `lark_wasm`:** Migrated podcast/audiobook search, collision alerts, overlay dialog, queue controls, and history actions into `lark_wasm` (`listen.blood` + `draw_listen.blood`), shrinking `assets/remote/remote-hook.js` from 951 LOC to **564 LOC** (minimal hardware/WebAudio/`<audio>`/`pagehide` bridge).
- **Zero `ffmpeg`, `gzip`, `git`, or `opencode` runtime shell-outs:**
  - `lark_cli/src/puck_render.blood`: pure-Blood `pkg/image` JPEG encoding and `std.compress.gzip` compression.
  - `lark_cli/src/{repo_check,check_ops,fw_ops}.blood`: pure-Blood `pkg/git` index, rev-parse, merge-base, tree-diff, and worktree status.
  - `lark_core/src/dc_rpc.blood`: 100% pure-Blood Delta Chat voice-note decoding across WAV, M4A/M4B, Ogg Opus/Vorbis, MP3, and FLAC via `lark_dsp` and `lark_media`.
  - `lark_cli/src/deploy_ops.blood`: native `pkg/http` RFC 8628 OAuth 2.0 device-code & `--key` API-key login persisted atomically into `~/.local/share/lark/auth-cache.json`.

## Phase 3 — Blood platform alignment (ABI, observability, TLS, docs) ✅

- **C11 firmware ABI headers (`pkg/abi`):** `lark abi-gen [out.h]` generates C11 wire headers from `@repr(C) @derive(abi.C)` structs with compile-time `_Static_assert` layout verification.
- **Structured OpenTelemetry tracing (`pkg/otel` + `otel.http`):** `LarkTracer` records parent/child voice-turn span trees (`vad` → `endpoint` → `stt` → `llm.ttft` → `tts.ttfb` → `playback`) and media remux spans, with optional OTLP/HTTP export in `lark_daemon` (`OTEL_EXPORTER_OTLP_ENDPOINT` / `LARK_OTEL_ENDPOINT`).
- **Automated Bloody Pages & OpenAPI 3.1:** `.github/workflows/docs.yml` validates (`bloody check --strict`) and deploys `docs/` to GitHub Pages alongside [openapi.json](/lark/openapi.json).
- **TLS isolation:** `tls12` is isolated solely inside `lark_media` behind `MediaFetcher`, keeping `larkd` link-pure (`libc` + `libm`).

## Phase 4 — Firmware Blood expansion, KALLSUP Rev K & household polish ✅

- **Firmware Blood expansion (`firmware/blood_fw/` → 5,420 LOC):** Migrated OTA HTTP header/range/app-desc validation & upload FSM (`ota.blood`), power/battery policy, telemetry formatting, and peripheral FSMs into Xtensa LX7 Blood (`0` `bandage --fail-on warn` findings, `18/18` tests, C11 ABI smoke verified).
- **Lark KALLSUP Rev K board target (`firmware/boards/kallsup/`):** Parameterized `firmware/CMakeLists.txt` (`LARK_BOARD=vocat|kallsup`) and added the Waveshare `ESP32-S3-Touch-LCD-1.85C` V2 BSP with TCA9554, ST77916 QSPI, CST816S, ES8311/ES7210/NS4150B, Seesaw `0x36` rotary crown (`INPUT_KIND_ROTARY_DELTA = 6`), GPIO43 mute switch, and GPIO44 12-LED `SK6812RGBW` warm halo.
- **Household polish:** Added RFC 5545 `.ics` calendar import (`POST /remote/api/calendar/import_ics` + auto-detection in bulk paste), cross-device listening handoff (`POST /remote/api/listen/handoff`), and zero-LLM `ListenResume` local voice fast-paths.

## Phase 5 — Event-driven `pkg/watch`, compiled `RouterBuilder` & deterministic tests ✅

- **Event-driven `pkg/watch` (`inotify`/`epoll`):** `lark_daemon/src/fs_watch.blood` (confined to `lark_daemon` via `blood/bandage.toml`, zero external libs) replaces steady-state `stat()` mtime polling in `AuthStore` and `RemoteAssetCache` and wakes background auto-OTA immediately on firmware builds.
- **Compiled `pkg/http` `RouterBuilder` & generated OpenAPI 3.1:** `lark_http/src/routes.blood` drives both `http.RouterBuilder` (zero catch-all `/*rest`) and the live OpenAPI 3.1 schema served at `GET /openapi.json`, emitted by `larkd --print-openapi`, and published directly into Bloody's API reference pages.
- **Deterministic test layers & CLI parser hygiene:** `lark_cli` and `lark_daemon` tests inject `std.sys.Clock.Test`, `std.sys.Stdio.Capture`, and `http.Client.Stub`, and `lark_cli/src/main.blood` carries zero Bandage complexity warnings.
