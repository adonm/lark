---
title: Blood Alignment
description: How Lark aligns with Blood 0.0.28 capabilities, first-party packages, Bandage fences, linear types, contracts, and verification.
keywords: [blood, capabilities, bandage, lint, budget, verify, pkg, abi, otel, semver, ffi]
---

Lark is a showcase real-world application for **Blood** (`0.0.28`). This guide documents the concrete patterns enforced across the 15-crate workspace and `firmware/blood_fw/`, plus the next alignment frontiers.

## 1. Capability least-privilege & FFI containment

Every Blood crate declares its exact capabilities in `package.blood`, and transitive capabilities from git/first-party packages must be granted explicitly in `blood/workspace.blood`.

- **Pure / zero-cap cores (`caps: []`):** `lark_proto`, `lark_ui`, `lark_pixel`, `lark_wasm`, and `firmware/blood_fw` cannot touch the filesystem, network, clock, or processes.
- **15 capability-fenced crates:** The former `lark_server` monolith is decomposed into `lark_edge`, `lark_llm`, `lark_media`, `lark_core`, `lark_http`, and `lark_daemon`, isolating `lark_vk` FFI strictly in `lark_daemon`, `korotkoff` + `tls12` in `lark_media`, and `bs_remux` in `lark_http`, while stripping `.Process`/`.Stdio` from `lark_edge`.
- **Isolated FFI:** only two workspace crates opt into native FFI:
  - `lark_vk` dynamically loads `libvulkan.so.1` via `dlopen`/`dlsym` and compiles WGSL shaders in pure Blood via `bnaga`, with silent CPU fallback.
  - `lark_cli` isolates `pkg/tui` / `pkg/terminal` termios FFI completely away from `larkd` (`bandage.toml` forbids `lark_cli` from importing any server crate).

## 2. First-party Blood `0.0.28` package alignment

| Area | Current implementation | Status |
| --- | --- | --- |
| Storage | `pkg/bsqlite` WAL v2 (`lark_db`) | Adopted |
| HTTP, SSE & rate limits | `pkg/http` `BoundServer` + compiled `RouterBuilder` + `http.openapi` + `Client.Reactor`, `pkg/ratelimit` | Adopted |
| Filesystem watching | `pkg/watch` (`inotify`/`epoll` in `lark_daemon/src/fs_watch.blood`, 0 C/libs) | Adopted |
| Scheduling, config & cache | `pkg/schedule`, `pkg/cache`, `pkg/config`, `pkg/time` | Adopted |
| SemVer & auto-OTA | `pkg/semver` (`Version.parse` + `cmp_precedence` in `lark_daemon`) | Adopted |
| Compression, XML & audio | `pkg/lz4`, `std.compress.gzip`, `pkg/xml`, `pkg/audio`, `pkg/image` | Adopted |
| Observability | `pkg/log`, `pkg/metrics`, linear `LarkTracer` (`pkg/otel` + `otel.http`) | Adopted |
| Verification | `pkg/verify` PBT + BFS FSM proofs, `@budget(max_heap_allocs: 0)`, `ensures` contracts | Adopted (expanding) |
| Docs & API reference | [Bloody](https://bloodydocs.com/) (`docs/bloody.json`) with integrated OpenAPI 3.1 pages | Adopted |
| Puck JPEG encode | `pkg/image` pure-Blood JPEG encoder in `lark_cli/src/puck_render.blood` | Adopted (zero `ffmpeg`) |
| Repo hygiene & diff scope | `pkg/git` in `lark_cli` (`repo_check.blood`, `check_ops.blood`) | Adopted (zero `git` CLI) |
| Firmware C11 ABI headers | `pkg/abi` (`@derive(abi.C)` + `lark abi-gen`) | Adopted |
| TLS | `pkg/tls` (1.3) + `tls12` (`lark_media`); track `pkg/tls.awslc` for internet-facing prod | Trusted LAN / Tracking `tls.awslc` |

:::warning[Pre-alpha crypto & TLS notice]
Blood's built-in `pkg/tls` and `std.crypto` are unaudited pre-alpha implementations. Lark stays inside a trusted LAN boundary (`LARK_TOKEN`) with OpenTunnel handling external HTTPS termination for `/remote`. For direct internet-facing deployments, track `pkg/tls.awslc`.
:::

## 3. Linear types, contracts & lint discipline

- **Zero lint findings:** `blood/blood-lint.json` enforces `"allow": []` and `"lexicon": true`, with **0** `blood lint` findings across all 15 workspace crates and `firmware/blood_fw/`.
- **Bandage architectural enforcement:** `blood/bandage.toml` enforces dead-code, package cycles, `test-only-definition`, duplication (threshold `4.0%`), and crate dependency fences as errors.
- **Linear resource ownership:** Long-lived handles (`Router`, `LarkTracer`, `LarkMetrics`, `HttpServer`, `MediaProxyServer`, `Brain`) are declared `linear struct` so forgotten `release` / `close` calls fail at compile time.
- **Design-by-contract (`ensures`):** Low-level DSP (`lark_dsp.pcm16_to_f32`) and firmware OTA boundary routines (`ota_check_range_impl`, `lark_fw_ota_next_chunk_len`) carry checked `ensures` postconditions.

## 4. Deterministic effect testing & zero-alloc budgets

- **Fake effect layers over live I/O:** tests inject `provide { std.sys.MemFs, std.sys.Clock.Test, std.sys.Stdio.Capture, http.Client.Stub(...), ... }` and `std.r#test.TempDir` over real sockets or disk paths.
- **Hot-path allocation guards:** real-time audio, wire framing (`lark_proto`), `lark_ui` state encoding, framebuffer blitting (`lark_pixel`), MP3/M4A header parsing (`lark_media`), ONNX pre-processing (`lark_onnx`), and Xtensa firmware OTA/ticker paths (`firmware/blood_fw`) carry `@budget(max_heap_allocs: 0)` checks.
- **Model checking:** `pkg/verify` BFS state-space exploration verifies capture/playback/barge-in, board UI FSM, optimistic DB versioning, media proxy cache/HLS eviction, audiobook multi-file queues, and OAuth refresh monotonicity.

## 5. `blood-web` vs. JavaScript boundary

Lark's `/remote` UI renders on the server via `pkg/web` (`View`/`Document`/`IslandHost`) and hydrates in place from `lark_wasm` (`vocat.wasm`) through two tiny runtime bridges (`blood-dom.js` and `blood-canvas2d.js`), with Listen UI state and dispatch living in `lark_wasm` and `assets/remote/remote-hook.js` scoped to browser hardware APIs (WebAudio mic/playback, SSE, and `<audio>` hooks).

## 6. Event-driven watching & generated API contract (Completed)

- **`pkg/watch` (`inotify`/`epoll`):** `lark_daemon/src/fs_watch.blood` (confined to `lark_daemon` via `blood/bandage.toml`) watches credential, `/remote` asset, and firmware build directories with zero external libraries—eliminating steady-state `stat()` polling in `AuthStore` and `RemoteAssetCache` and waking background auto-OTA instantaneously.
- **Compiled `pkg/http` `RouterBuilder` & generated OpenAPI 3.1:** `lark_http/src/routes.blood` registers every `:8765` route explicitly in `http.RouterBuilder` (zero catch-all `/*rest`) and emits `GET /openapi.json`, `larkd --print-openapi`, and `docs/public/openapi.json` from the same canonical table (sync-verified in `http_tests.blood`).
- **Deterministic CLI/daemon test layers & parser hygiene:** CLI and daemon tests inject `std.sys.Clock.Test`, `std.sys.Stdio.Capture`, and `http.Client.Stub`, and `lark_cli/src/main.blood` has zero functions above Bandage's cognitive complexity limit.
