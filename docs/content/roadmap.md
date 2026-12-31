---
title: Roadmap
description: Active Blood-native hardening roadmap (Phases B1–B6) and completed milestones across the 15-crate workspace, unified media engine, and Xtensa LX7 firmware.
keywords: [roadmap, blood, bandage, capabilities, arena, structured-concurrency, sim, xtensa, kallsup]
---

Lark is built as a showcase real-world Blood application spanning a native Linux daemon (`larkd`), a `wasm32` `blood-web` UI (`/remote`), an operator CLI/TUI (`lark`), and native Xtensa LX7 ESP32-S3 firmware (`firmware/blood_fw/` + shared `lark_ui`).

The foundation (**Phases 1–5**), Media UX & Local Library (**Phases M0–M4**), and Architecture Streamlining (**Phases R0–R5**) are **complete**. The active frontier below (**Phases B1–B6**) deepens Lark's alignment with idiomatic Blood `0.0.28+` capabilities, static verification, structured concurrency, typed ownership, deterministic simulation, and embedded Xtensa performance.

---

## Active Roadmap: Blood-Native Hardening & Idiomatic Excellence (Phases B1–B6)

Grounded in a codebase audit across all **15** workspace crates (~89.1k LOC host Blood, 0 `unsafe`, 0 `blood lint` findings) and `firmware/blood_fw/` (5.4k LOC).

### Phase B1 — Zero-Warning Bandage Hygiene, Complexity Decomposition & Modularity
- **Eliminate Bandage warnings & tighten gates:** Clear all **34 `unused-export`** and **111 `code-duplication`** (2.7%) warnings reported by `bandage audit`; promote `unused-export = "error"` and lower `[duplication] threshold` from `4.0%` → `1.5%` in `blood/bandage.toml`.
- **Decompose cognitive-complexity hotspots (167 functions > 25):** Break up the largest state machines into pure, unit-testable transition functions:
  - `lark_core.Router.on_commit` (complexity 491)
  - `lark_core.parse_podcast_rss` (complexity 303)
  - `lark_core.Router.tick_vocat_listening` (complexity 201)
  - `lark_core.Router.remote_vocat_voice` (complexity 149)
  - `lark_core.scan_book_files` (complexity 90)
- **Split oversized modules:** Decompose `lark_wasm/src/state.blood` (3,295 LOC) by tab domain (`state_home`, `state_listen`, `state_watch`, `state_plan`, `state_system`), and extract pure zero-cap (`caps: []`) RSS/ICS/audio-metadata parsers out of `lark_core` (24.1k LOC) so parsing logic cannot touch `Fs` or `Net`.

### Phase B2 — Tighter Capability Least-Privilege, `std.Log` Unification & FFI Minimization
- **Confine `.Stdio` to binaries:** Audit and remove `.Stdio` from library crates (`lark_db`, `lark_llm`, `lark_core`, `lark_http`) so only `lark_daemon` and `lark_cli` can write directly to stdout/stderr.
- **Isolate `.Process` behind a service seam:** Wrap `opentunnel` subprocess control in `lark_core/src/remote.blood` behind an injectable `TunnelRunner` service so `lark_core` tests never spawn OS processes, and track upstream `pkg/http` splitting `.Process` out of its core caps so `lark_llm` / `lark_media` / `lark_http` drop `.Process`.
- **Unify structured logging on `std.Log` + `pkg/log`:** Standardize `std.Log` capability injection across `lark_edge`, `lark_http`, `lark_media`, and `lark_vk` (with deterministic test log capture), replacing ad-hoc error string drops.
- **Narrow `std.os.Libc` / `std.Unsafe` scope in `lark_daemon`:** Confine `provide { std.Unsafe, std.os.Libc }` in `lark_daemon/src/main.blood` and `runtime.blood` strictly to the tiny `lark_vk` init and `pkg/watch` wrappers rather than threading `std.os.Libc` across daemon startup functions.

### Phase B3 — Idiomatic Blood Ownership, Typed Arenas, Structured Concurrency & Contracts
- **Typed dense IDs (`std.arena.Arena<Id, T>` + `@derive(std.arena.Ordinal)`):** Adopt typed ordinal IDs (currently 0 uses) for terminal registry slots, active capture/playback handles, `lark_ui` hit-boxes, and `lark_wasm` queue/list indices so bare `u64`/`str` indices can never be mixed across tables.
- **Structured concurrency (`std.tasks.Scope` & linear join handles):** Migrate daemon background loops (`lark_daemon/src/runtime.blood`), `lark_edge` accept/session workers, and parallel media/search fan-outs onto structured `std.tasks.scope` trees (currently only 4 call sites) for guaranteed cancellation and teardown on graceful deploy restarts.
- **First-party `pkg/pool` for hot-path buffers:** Adopt Blood's zero-cap linear-safe `pkg/pool` (`Pool` / `KeyedPool`) for reusable 16 kHz PCM frames and ONNX inference scratch tensors to cut allocator churn during concurrent speech turns.
- **Expand `requires`/`ensures` contracts & `@budget` guards:** Grow checked `ensures` postconditions (currently 7) across `lark_proto` envelope framing, `lark_db` finished-first retention bounds, `lark_ui` dirty-rect clipping, and `lark_media` Range arithmetic; expand `@budget(max_heap_allocs: 0, max_buffer_copies: 0)` wrappers (currently 24) to cover `lark_dsp` resampler/VAD loops, `lark_ui` 60 FPS ticks, and `lark_wasm` hot draw paths.

### Phase B4 — Deterministic Simulation (`std.sim`), `@tag("slow")` Cohorts & Continuous Profiling
- **`@tag("slow")` cohorts & `BLOOD_TEST_VM=1` inner loop:** Tag ONNX parity, live socket, and heavy integration tests with `@tag("slow")` (currently 0) so fast pure-Blood suites execute in milliseconds under `BLOOD_TEST_VM=1` during `lark check --fast`, while `lark check` runs every cohort.
- **Eliminate wall-clock test sleeps with fake effect layers:** Extend `std.sys.Clock.Test`, `std.sys.MemFs`, `std.sys.Env.Test`, `std.sys.Stdio.Capture`, and `http.Client.Stub` across `lark_core` (timers, calendar recurrence, deploy-resume TTL, routine ticks, weather cache), `lark_edge` (keepalive & endpointing clocks), and `lark_http` (rate-limit windows & SSE heartbeats).
- **Deterministic concurrency simulation (`std.sim` + `pkg/verify`):** Build `std.sim` deterministic interleaving tests (currently 0) for multi-terminal voice barge-in, concurrent `/remote` SSE + voice-turn handoff, and graceful deploy-resume crash/restart races.
- **Automated `blood profile` & `blood bench` budgets:** Capture `blood profile --alloc --heap-live --static --save` baselines for `lark_proto`, `lark_dsp`, `lark_ui`, and `lark_onnx`, and run `blood bench --compare` alongside Xtensa binary-size tracking (`liblark_fw.a` `.text` + `lark.bin`).

### Phase B5 — Thin `blood-web` JS Bridge & First-Party Blood Package Consolidation
- **Shrink `assets/remote/remote-hook.js` (920 LOC → < 400 LOC):** Move pure UI state introduced during Phases M2–M3 (sleep-timer countdown state, `<dialog>` open/close state, upload queue/progress state machine, MediaSession metadata formatting, keepalive cadence) into `lark_wasm` (`pkg/web`), leaving `remote-hook.js` strictly for WebAudio, `<audio>`, MediaSession, `EventSource`, and chunked upload I/O.
- **First-party package consolidation:** Replace hand-rolled RSS/date parsing in `lark_core/src/listening.blood` with clean `pkg/xml` streaming + `pkg/time` RFC 2822/3339 helpers; evaluate Blood's first-party `pkg/flac` alongside `korotkoff`.
- **Production-grade TLS readiness:** Track Blood's audited TLS backend (`pkg/tls.awslc` / native TLS 1.2 + 1.3) to retire the third-party `tls12` fallback in `lark_media` and enable optional direct HTTPS termination without OpenTunnel.

### Phase B6 — Embedded Xtensa LX7 (`blood-esp`) Parity, QEMU Benchmarks & Minimal C HAL
- **ESP32-S3 QEMU cycle benchmarks:** Building on `adonm/blood@61ec1b760` (`liblark_fw.a` `.text` −5.02%, `lark.bin` −29.12 KiB → `1,497,536 B`), add automated ESP32-S3 QEMU `-icount shift=0` cycle benchmarks for `lark_ui` 60 FPS partial renders, `MSG_UI_STATE` decode, and `lark_fw` audio/protocol hot loops.
- **Migrate remaining C policy into `firmware/blood_fw/`:** Trim the remaining C state logic in `net_client.c` (715 LOC), `ota_server.c` (379 LOC), and `audio.c` (382 LOC) into pure Xtensa Blood, keeping `firmware/main/` strictly to ESP-IDF hardware driver shims.
- **Full `pkg/abi` coverage & toolchain upgrades:** Expand `@derive(abi.C)` + `lark abi-gen` to cover all C↔Blood firmware structs (not just wire headers), track upstream `anomalyco/blood#3561` and Blood `0.0.29+` upgrades via `blood rewrite`, and complete physical hardware validation of the cordless **Lark KALLSUP Rev K** prototype.

---

## Completed Milestones

### Blood-Native Architecture Foundation (Phases 1–5) — Complete
- **Phase 1 — Workspace Decomposition & Lint Hygiene:** Split the 53k LOC `lark_server` monolith into capability-fenced crates (`lark_edge`, `lark_llm`, `lark_media`, `lark_core`, `lark_http`, `lark_daemon`) enforced by `blood/bandage.toml`; cleared all 107 `blood lint` advice findings; added `@budget(max_heap_allocs: 0)` hot-path checks and `pkg/verify` BFS FSM proofs.
- **Phase 2 — Pure-Blood `/remote` & Zero-Subprocess Runtime:** Migrated `/remote` onto `blood-web` SSR + `lark_wasm` hydration; eliminated `ffmpeg`, `gzip`, `git`, and `opencode` runtime shell-outs via `lark_media` (`korotkoff` + M4A), `pkg/image`, `std.compress.gzip`, `pkg/git`, and native `pkg/http` RFC 8628 OAuth / API-key auth.
- **Phase 3 — Platform Alignment (ABI, OTel, TLS, Docs):** Added `pkg/abi` C11 firmware header generation (`lark abi-gen`), linear `LarkTracer` (`pkg/otel` + `otel.http`), `pkg/semver` auto-OTA, isolated `tls12` in `lark_media`, and automated the [Bloody](https://bloodydocs.com/) docs site + GitHub Pages workflow.
- **Phase 4 — Firmware Blood Expansion, KALLSUP Rev K & Household Polish:** Migrated firmware OTA, power, telemetry, and peripheral FSMs into `firmware/blood_fw/`; parameterized `LARK_BOARD=vocat|kallsup` with the Waveshare `1.85C` V2 BSP (rotary crown, mute switch, 12-LED warm halo); added RFC 5545 `.ics` calendar import and cross-device listening handoff.
- **Phase 5 — Event-Driven `pkg/watch`, Compiled `RouterBuilder` & OpenAPI 3.1:** Added zero-C `inotify`/`epoll` watching in `lark_daemon/src/fs_watch.blood`; replaced catch-all HTTP routing with canonical `lark_http/src/routes.blood` driving `http.RouterBuilder`, live `GET /openapi.json` (119 paths / 130 ops), and synced Bloody API reference pages; adopted `Clock.Test`, `Stdio.Capture`, and `http.Client.Stub` in CLI/daemon tests.

### Media UX, Navigation & Local Audiobook Library (Phases M0–M4) — Complete
- **Phases M0–M1 — Audio Codecs, Voice Ducking & RFC 9110 Proxy:** Fixed M4B/MP3 VoCat decoders, added voice ducking & barge-in pause/resume, RFC 9110 Range proxy caching, podcast episode listing/subscriptions, and listening bookmarks.
- **Phases M2–M3 — 5-Tab `/remote` IA & Pure-Blood Local Audiobook Library:** Reorganized `/remote` into 5 tabs (**Home**, **Listen**, **Watch**, **Plan**, **System**) with persistent mini-player, native `<dialog>` player, and chunked drag-and-drop audiobook upload backed by normalized SQLite tables (`local_audiobooks`, tracks, chapters, bookmarks, subscriptions) and `pkg/watch` auto-indexing.
- **Phase M4 — On-Device Now Playing & Voice Parity:** Added `TerminalMode.Listening` and a dedicated `lark_ui` Now Playing screen on VoCat/KALLSUP with touch controls, rotary crown volume/play-pause mapping, and full zero-LLM voice fast-paths.

### Architecture Streamlining & Unified Media Engine (Phases R0–R5) — Complete
- **Phase R0 — Zero-Interruption Deploy & Media Auto-Resume:** Persists proxy secret, active token table, live TV playback, and VoCat listening sessions across ~1 s `lark deploy` restarts via one-shot `runtime-resume.json`.
- **Phase R1 — Single `lark_ui` Stack:** Retired legacy server-side RGB565 rendering (~8,100 LOC deleted) and legacy wire frames (`0x83`/`0x8E`/`0x8F`), leaving 20 wire v2 message types and moving minimal Pair QR bit-packing into `lark_edge`.
- **Phase R2 — Unified Playback Engine, Up Next Queue & Universal Handoff:** Consolidated Movies/TV, YouTube, podcasts, and audiobooks onto `PlaybackItem`/`PlaybackTarget`/`playback_queue` with 1-tap and voice transfer across Browser, VoCat, and TVs.
- **Phase R3 — Shared `lark_api` DTO Crate & Simplified `/remote` RPC:** Created zero-cap `std`-only `lark_api` eliminating 22 mirrored DTO structs across `lark_wasm` and `lark_cli`, retired the parallel PRG form path, and factored 31 reply decoders into generic `decode_reply<T: std.Json>` (−992 net LOC).
- **Phase R4 — Upstreamed `bloodstream/pkg/bs_proxy` Engine:** Extracted generic Range caching, `WaitFlag` coalescing, seek-gen prefetching, HLS rewriting, and MKV/MP4→fMP4 remuxing into `bloodstream/pkg/bs_proxy`, shrinking `lark_http/src/media_proxy.blood` from 2,960 to ~310 LOC (−4,145 net LOC).
- **Phase R5 & `blood-esp@61ec1b760` — Firmware Policy Migration & 32-Bit Xtensa Lowering:** Migrated display backlight/dim/overlay/dirty-rect and TTS jitter/pacing policy into `firmware/blood_fw/` (5,361 LOC Blood vs 4,515 LOC C HAL), and rebuilt against `adonm/blood@61ec1b760` (32-bit word-range lowering & loop-guard fixes: `liblark_fw.a` `.text` −5.02%, `lark.bin` `1,497,536 B`, 64% free).
