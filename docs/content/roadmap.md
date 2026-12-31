---
title: Roadmap
description: Completed Blood-native hardening roadmap (Phases B1–B6) and milestones across the 13-crate workspace, media engine, and Xtensa LX7 firmware.
keywords: [roadmap, blood, bandage, capabilities, arena, structured-concurrency, sim, xtensa, kallsup]
---

Lark is built as a showcase real-world Blood application spanning a native Linux daemon (`larkd`), a `wasm32` `blood-web` UI (`/remote`), an operator CLI/TUI (`lark`), and native Xtensa LX7 ESP32-S3 firmware (`firmware/blood_fw/` + shared `lark_ui`).

The foundation (**Phases 1–5**), Media UX & Local Library (**Phases M0–M4**), Architecture Streamlining (**Phases R0–R5**), and Blood-Native Hardening (**Phases B1–B6**) are **complete** across all **16** workspace crates (0 `unsafe`, 0 `blood lint` findings, 0 Bandage warnings) and `firmware/blood_fw/`.

---

## Ongoing Horizons

- **Physical hardware validation:** Complete bring-up and field validation of the cordless **Lark KALLSUP Rev K** prototype.
- **Upstream Blood `0.0.29+` & audited TLS:** Track `anomalyco/blood#3561`, `pkg/bsqlite`/`pkg/http` cap splits, and stabilization of `pkg/tls.awslc` (currently marked `early` + FFI-only in Blood `0.0.28`) to retire the third-party `tls12` fallback in `lark_media`.

---

## Completed: Blood-Native Hardening & Idiomatic Excellence (Phases B3–B6)

### Phase B3 — Idiomatic Blood Ownership, Typed Arenas, Structured Concurrency & Contracts — Complete
- **Typed dense IDs (`std.arena.Arena<Id, T>` + `@derive(std.arena.Ordinal)`):** Adopted `HitId` in `lark_ui` (`RenderResult.hits` + `hit_test_ui`) and `lark_wasm`, `QueueIndex` in `lark_wasm` Up Next queue, and `TerminalSlotId` in `lark_edge.TerminalTable` with dense free-slot reuse.
- **Structured concurrency (`scope { ... }` & linear `Task` handles):** Parallelized multi-source `Router.listen_search` (Cinemeta, OpenLibrary, LibriVox, Apple Podcasts) inside a structured `scope` tree alongside existing daemon/edge/intercom `scope` workers.
- **First-party `pkg/pool` for hot-path buffers:** Added linear-safe `PcmFramePool` (`pool.Pool<Vec<u8>>`, wired into `MSG_REC_PCM`) in `lark_edge` and size-classed `TensorScratchPool` (`pool.KeyedPool<u64, Vec<f32>>`, wired into `SmartTurnEngine`) in `lark_onnx`.
- **Contracts, `@budget`, and `whisper.blood` lessons:** Expanded checked `requires`/`ensures` across `lark_proto`, `lark_ui.clip_dirty_rect`, `lark_dsp`, `lark_db` pruning bounds, and `lark_media.clamp_byte_range`; expanded `@budget(max_heap_allocs: 0)` across all 4 `lark_ui` 60 FPS anim modes, `Resampler.push_into`, `find_quietest_cut_frame` (integer 10 ms silence-valley cut), and `lark_wasm` hit lookup; added NaN-poisoned `VulkanAccel.self_probe()` at daemon startup.

### Phase B4 — Deterministic Simulation (`std.sim`), `@tag("slow")` Cohorts & Benchmarks — Complete
- **`@tag("slow")` & `@tag("sim")` cohorts + `BLOOD_TEST_VM=1` inner loop:** Tagged heavy ONNX, Vulkan, live-socket, daemon e2e, and streaming resampler PBT suites with `@tag("slow")`; `lark check --fast` runs pure crates via `BLOOD_TEST_VM=1 --skip-tag slow` + VM `@tag("sim")` + fast dev crates, while full `lark check` executes all native release + VM simulation cohorts.
- **Deterministic simulation (`std.sim` + `Tasks.Deterministic` + `SimClock`):** Added 8-seed `std.sim.SimDisk` power-loss crash consistency tests for deploy-resume snapshots and 8-seed VM fiber simulations for voice barge-in, `TtsPacer` virtual clocks, and `/remote` SSE handoff.
- **Fake clocks, adversarial corpora & capability ceilings:** Added zero-sleep `std.sys.Clock.Test` tests (`pkg/ratelimit` GCRA replenishment & timer clocks), `whisper.blood`-inspired adversarial malformed WAV/RSS/ICS/ID3v2 corpora, and manifest zero-cap / no-`.Net` ceiling checks in `lark_cli/src/repo_check.blood`.
- **`blood bench` baselines (-O3):** Added `proto_bench.blood` & `ui_bench.blood` alongside `dsp_bench.blood` & `onnx_bench.blood` (7 benchmarks: `encode_tts_pcm_frame_into` 6.83 ns/iter, `hit_test_home` 26.7 ns/iter, `envelope_roundtrip` 42.1 ns/iter, `rms_pcm16` 174.7 ns/iter, `ui_anim_tick_speaking` 3.02 µs/iter, `resample_24k_to_16k` 28.7 µs/iter, `whisper_mel_1s` 4.24 ms/iter).

### Phase B5 — Thin `blood-web` JS Bridge & First-Party Package Consolidation — Complete
- **Shrank `assets/remote/remote-hook.js` from 920 LOC → 315 LOC (−66%):** Moved sleep-timer countdown + 3 s fade (`REQ_SLEEP_TICK`), 8 s checkpoint cadence, automatic CORS proxy retry, MediaSession metadata formatting, `MediaError` copy, and `<dialog>` state into `lark_wasm`, emitting `data-listen-keepalive` directly from WASM and dropping legacy `ScriptProcessorNode` & dead helpers.
- **First-party package consolidation:** Wired `std.time.parse_rfc3339` into `lark_parse` RSS date parsing and integrated pure-Blood `pkg/flac` into `lark_media.AudioTrack` with lossless encode/decode/seek coverage. Evaluated `pkg/tls.awslc` (still `early` + FFI-only in Blood `0.0.28`, tracked under Ongoing Horizons).

### Phase B6 — Embedded Xtensa LX7 Parity, Full `pkg/abi` & ESP32-S3 QEMU Benchmarks — Complete
- **Automated ESP32-S3 QEMU `-icount shift=0` cycle benchmarks (`lark fw bench`):** Added `firmware/qemu_bench/` + `lark fw bench` running real compiled Xtensa LX7 `liblark_fw.a` (`657,174 B` `.text`, `lark.bin` `1,500,144 B` with 64% flash free) inside ESP-IDF 5.5 QEMU with verified non-zero checksums: `ui_anim_tick_speaking` **14,393 cyc** (0.06 ms @ 240 MHz), `ui_render_home_full` **133,370 cyc** (0.56 ms), `ui_hit_test` **572 cyc** (2.4 µs), `audio_interleave_stereo_20ms` **1,142 cyc** (4.8 µs), `anim_vu_update_20ms` **902 cyc** (3.8 µs), `audio_dual_mic_process_20ms` **84,649 cyc** (0.35 ms).
- **Migrated remaining C policy into `firmware/blood_fw/`:** Moved OTA HTTP status/error strings (`ota_server.c` → `ota.blood`), VU staleness & mono-to-stereo interleaving (`audio.c` → `audio.blood`), and mDNS host detection / non-zero session IDs / chime tone mapping (`net_client.c` → `net_core.blood`) with `@budget(max_heap_allocs: 0)` and unit tests.
- **Full `pkg/abi` coverage:** Expanded `lark abi-gen` (`@derive(abi.C)`) from 6 → **20** C↔Blood wire/UI/touch structs in `firmware/main/lark_proto_abi_gen.h`, included directly by `firmware/main/proto.h` and verified by Xtensa GCC 14.4.0 `_Static_assert`s.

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

### Blood-Native Hardening (Phases B1–B2) — Complete
- **Phase B1 — Zero-Warning Bandage Hygiene, Complexity Decomposition & Zero-Cap `lark_parse`:** Cleared all 34 `unused-export` and 111 `code-duplication` warnings (2.7% → 0.2% duplicated), tightened `blood/bandage.toml` (`unused-export = "error"`, `code-duplication = "error"`, `threshold = 1.0%`), decomposed all 5 top complexity hotspots below 25 (`Router.on_commit`, `parse_podcast_rss`, `Router.tick_vocat_listening`, `Router.remote_vocat_voice`, `scan_book_files`), split `lark_wasm/src/state.blood` (3,295 → 718 LOC) into 5 tab modules, and extracted the zero-cap (`caps: []`) `lark_parse` crate (RSS/Atom, ICS/calendar JSON, civil-date/time, audio metadata/ID3v2) so `lark_core` drops its `xml` dependency.
- **Phase B2 — Tighter Capability Least-Privilege, `TunnelRunner`, `std.Log` Unification & FFI Minimization:** Confined direct `std.sys.Stdio` strictly to `lark_daemon`/`lark_cli` and `std.sys.Process` to binaries + `TunnelRunner.Live` (enforced in `lark check-repo`; dropped `.Env` from `lark_edge`, `.Stdio` from `lark_vk`/`lark_onnx` `test_caps`, and unused `log` from `lark_llm`, while tracking upstream `pkg/bsqlite`/`pkg/http` manifest ceilings); introduced injectable shareable `lark_core.TunnelRunner` service seam; unified structured `std.Log` across `lark_edge`, `lark_http`, `lark_media`, and `lark_vk` with deterministic capture tests and a `bandage.toml` boundary confining `pkg/log` to `lark_daemon`; and confined `std.Unsafe` strictly to `lark_vk` and `std.os.Libc` strictly to `FsWatchService.Live` in `lark_daemon`.
