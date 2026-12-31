---
title: Blood Alignment
description: Measured Blood 0.0.28 alignment scorecard, capability fences, first-party packages, Bandage rules, linear types, contracts, and next-frontier adoption plan.
keywords: [blood, capabilities, bandage, lint, budget, verify, pkg, abi, otel, semver, ffi, arena, sim]
---

Lark is built as a showcase real-world application for **Blood** (`0.0.28`). This guide documents the concrete invariants enforced today across the **13-crate** host workspace (~77.5k LOC) and `firmware/blood_fw/` (5.4k LOC), alongside the measured gaps driving Phases **B3–B6** on the [Roadmap](./roadmap.md) (**Phases B1–B2** complete).

## 1. Measured Blood alignment scorecard

| Dimension | Current state (verified) | Next target (Phases B1–B6) |
| --- | --- | --- |
| Workspace & firmware crates | **13** host crates (~77.5k LOC, after extracting `blood-voice`, `blood-llm`, `blood-cal`, `blood-net`, and `blood-onnx/onnx_vk`) + `firmware/blood_fw/` (5.4k LOC) | Keep crates modular and domain-focused |
| `unsafe` / `extern "C"` in host crates | **0** `unsafe` blocks, **0** `std.Unsafe`, **0** `extern "C"` declarations in host crates; `std.os.Libc` confined to `FsWatchService.Live` | Maintain `0` |
| `blood lint` (`"allow": []`, `"lexicon": true`) | **0** findings across all 13 crates + `firmware/blood_fw/` | Maintain `0` on every commit |
| Bandage static analysis | **0** errors, **0** warnings (`unused-export = "error"`, `code-duplication = "error"`, **0.2%** duplicated, `threshold = 1.0%`); top 5 hotspots all `<= 25` (**156** remaining > 25) | Continue decomposing secondary complexity hotspots |
| Pure / zero-cap cores & least-privilege | **6** `caps: []` crates; **0** direct `std.sys.Stdio` in library crates & **0** `std.sys.Process` outside `TunnelRunner.Live` (enforced by `lark check-repo`); `lark_edge` drops `.Env`; unified `std.Log` with `pkg/log` confined to `lark_daemon` | Track upstream `pkg/bsqlite` (`.Stdio`) & `pkg/http` (`.Process`) cap splits |
| Linear resource ownership (`linear struct`) & arenas | **23+** linear types incl. `pkg/pool` `PcmFrameLease`/`ScratchLease` + typed `std.arena.Arena` IDs (`HitId`, `QueueIndex`, `TerminalSlotId`) | Maintain zero raw-index cross-table mixing |
| Design-by-contract (`requires` / `ensures`) | Checked `requires`/`ensures` across `lark_proto`, `lark_ui`, `lark_db`, `lark_media`, `blood_fw` (and upstream `blood-voice`) | Expand contracts alongside new hot paths |
| Allocation guards (`@budget`) | **25+** `@budget(max_heap_allocs: 0)` checks covering `lark_proto`, all 4 `lark_ui` 60 FPS anim modes, `lark_wasm`, `lark_edge`, `blood_fw` (plus upstream `blood-voice`) | Enforce zero-alloc regressions via `lark check` |
| Formal, property & simulation verification (`pkg/verify` + `std.sim`) | **72+** `verify.` sites + `std.sim.SimDisk` crash consistency + VM `@tag("sim")` `Tasks.Deterministic` + `SimClock` interleavings + `@tag("slow")` cohorts | Expand fault-injection scenarios |-terminal barge-in & deploy-resume) |
| Typed dense arenas (`std.arena.Arena`) | **0** uses | Adopt `@derive(std.arena.Ordinal)` + `Arena<Id, T>` for terminal registry, sessions, hit-boxes |
| Structured concurrency (`std.tasks.scope`) | **4** call sites (out of 254 `std.tasks` references) | Migrate daemon/edge loops & fan-outs to structured `Scope` trees |
| Test cohorts & fake effect layers | **163** `provide {}` (`MemFs`: 36, `Client.Stub`: 23, `Env.Test`: 10, `Stdio.Capture`: 8, `Clock.Test`: 7); **0** `@tag("slow")` | Tag heavy/ONNX tests with `@tag("slow")` for fast `BLOOD_TEST_VM=1` inner loops; expand `Clock.Test` into `lark_core`/`lark_edge`/`lark_http` |
| Embedded Xtensa LX7 (`blood-esp`) | `adonm/blood@61ec1b760` (32-bit word-range lowering): `liblark_fw.a` `.text` `654,314 B` (−5.02%), `lark.bin` `1,497,536 B` (64% free) | Automated ESP32-S3 QEMU `-icount shift=0` cycle benchmarks + full `pkg/abi` struct coverage |

## 2. Capability least-privilege & FFI containment

Every Blood crate declares its exact capabilities in `package.blood`, and transitive capabilities from git/first-party packages must be granted explicitly in `blood/workspace.blood`.

- **Pure / zero-cap cores (`caps: []`):** `lark_api`, `lark_parse`, `lark_proto`, `lark_ui`, `lark_wasm`, and `firmware/blood_fw` cannot touch the filesystem, network, clock, or processes.
- **13 capability-fenced crates:** `lark_edge`, `lark_llm`, `lark_media`, `lark_core`, `lark_http`, and `lark_daemon` each carry strict `blood/bandage.toml` boundary rules:
  - `lark_api` and `lark_ui` enforce `allow = ["std"]`; `lark_parse` enforces `allow = ["std", "xml", "date", "ics"]`.
  - `blood-onnx/pkg/onnx_vk` (Vulkan 1.3 via C11 dispatch trampolines + `bnaga`), `pkg/watch` (`inotify`/`epoll` via `FsWatchService.Live`, zero C files), and `pkg/log` are confined strictly to `lark_daemon` — the only server crate with `allow_ffi: true`, with zero `std.Unsafe` and `std.os.Libc` confined to `FsWatchService.Live`.
  - `lark_core.TunnelRunner` isolates `opentunnel` subprocess execution behind an injectable shareable service (`TunnelRunner.Live` provided in `lark_daemon`, `TunnelRunner.Disabled` / fake runners in tests); `lark check-repo` rejects any direct `std.sys.Stdio` or `std.sys.Process` in library crates (while upstream `pkg/bsqlite` and `pkg/http` still carry transitive manifest caps).
  - `lark_media` is the sole crate allowed to import `korotkoff` and `tls12`, with no `.Env` and no `.Stdio`.
  - `lark_edge` has no `.Env`, no `.Process`, no `.Stdio`, no FFI, and cannot import `lark_db`, `lark_llm`, `lark_core`, `lark_http`, or `onnx_vk`.
  - `lark_llm` can only touch `lark_db` and external HTTPS.
- **Zero-FFI native binary:** `ldd blood/bin/larkd` links strictly `libc` and `libm` (no Python, no Node, no FFmpeg, no `libonnxruntime`, no OpenSSL, no `libsqlite3`).

## 3. First-party Blood packages & ecosystem adoption

| Concern | Blood implementation | Status |
| --- | --- | --- |
| Storage | `pkg/bsqlite` WAL v2 (`lark_db`, 18 tables) | Adopted |
| HTTP, SSE & rate limits | `pkg/http` `BoundServer` + compiled `RouterBuilder` + `http.openapi` (119 paths / 130 ops) + `Client.Reactor`, `pkg/ratelimit` | Adopted |
| Filesystem watching | `pkg/watch` (`inotify`/`epoll` in `lark_daemon/src/fs_watch.blood`, 0 C/libs) | Adopted |
| Scheduling, config & time | `pkg/schedule`, `pkg/config`, `pkg/time` | Adopted |
| SemVer & auto-OTA | `pkg/semver` (`Version.parse` + `cmp_precedence` in `lark_daemon`) | Adopted |
| Compression, XML, audio & image | `std.compress.gzip`, `pkg/xml`, `pkg/audio`, `pkg/image` (pure-Blood JPEG for `lark puck-render`) | Adopted |
| Observability | `pkg/log`, `pkg/metrics`, linear `LarkTracer` (`pkg/otel` + `otel.http`) | Adopted |
| Verification | `pkg/verify` PBT + BFS FSM proofs, `@budget(max_heap_allocs: 0)`, `requires`/`ensures` | Adopted (expanding in B3–B4) |
| Docs & API reference | [Bloody](https://bloodydocs.com/) (`docs/bloody.json`) with integrated OpenAPI 3.1 pages | Adopted |
| Repo hygiene & diff scope | `pkg/git` in `lark_cli` (`repo_check.blood`, `check_ops.blood`) | Adopted (zero `git` CLI) |
| Firmware C11 ABI headers | `pkg/abi` (`@derive(abi.C)` + `lark abi-gen`) | Adopted (expanding in B6) |
| LAN media proxy & casting | `bloodstream/pkg/bs_proxy` + `bloodstream` (`lark_http` ~310-LOC adapter) | Adopted |
| Resource pooling | `pkg/pool` (`Pool` / `KeyedPool`, zero-cap linear checkout tickets) | Planned (Phase B3) |
| Dense typed IDs | `std.arena.Arena<Id, T>` + `@derive(std.arena.Ordinal)` | Planned (Phase B3) |
| Deterministic simulation | `std.sim` + `std.Tape` deterministic concurrency schedules | Planned (Phase B4) |
| TLS | `pkg/tls` (1.3) + `tls12` (`lark_media`); track `pkg/tls.awslc` for internet-facing prod | Trusted LAN / Tracking `tls.awslc` |

:::warning[Pre-alpha crypto & TLS notice]
Blood's built-in `pkg/tls` and `std.crypto` are unaudited pre-alpha implementations. Lark stays inside a trusted LAN boundary (`LARK_TOKEN`) with OpenTunnel handling external HTTPS termination for `/remote`. For direct internet-facing deployments, track `pkg/tls.awslc` (Phase B5).
:::

## 4. Linear types, contracts & lint discipline

- **Zero lint findings:** `blood/blood-lint.json` enforces `"allow": []` and `"lexicon": true`, with **0** `blood lint` findings across all 13 workspace crates and `firmware/blood_fw/`.
- **Bandage architectural enforcement:** `blood/bandage.toml` enforces dead-code, package cycles, `test-only-definition`, duplication (current threshold `4.0%`, target `1.5%` in Phase B1), and crate dependency fences as errors.
- **Linear resource ownership:** 21 long-lived handles (`Router`, `LarkTracer`, `LarkMetrics`, `HttpServer`, `MediaProxyServer`, `Brain`, etc.) are declared `linear struct` so forgotten `release` / `close` calls fail at compile time.
- **Design-by-contract (`requires` / `ensures`):** Wire framing (`lark_proto`), UI clipping (`lark_ui`), media/DB bounds, and firmware OTA/audio boundary routines (plus upstream `blood-voice`) (`ota_check_range_impl`, `lark_fw_ota_next_chunk_len`, `lark_fw_debug_mic_copy_len`) carry checked `ensures` postconditions.

## 5. Deterministic testing, profiling & zero-alloc budgets

- **Fake effect layers over live I/O:** Tests inject `provide { std.sys.MemFs, std.sys.Clock.Test, std.sys.Env.Test, std.sys.Stdio.Capture, http.Client.Stub(...), ... }` and `std.r#test.TempDir` over real sockets or disk paths. Phase B4 expands `Clock.Test` into `lark_core`, `lark_edge`, and `lark_http` and introduces `@tag("slow")` cohorts so fast pure suites run under `BLOOD_TEST_VM=1`.
- **Hot-path allocation guards:** Wire framing (`lark_proto`), `lark_ui` 60 FPS animation/encoding, MP3/M4A header parsing (`lark_media`), `lark_wasm` hit lookup, and Xtensa firmware OTA/display/audio paths (`firmware/blood_fw`) carry `@budget(max_heap_allocs: 0)` checks (alongside upstream `blood-voice` DSP/VAD budgets).
- **Model checking & profiling:** `pkg/verify` BFS state-space exploration verifies capture/playback/barge-in, board UI FSM, optimistic DB versioning, audiobook multi-file queues, and OAuth refresh monotonicity. Phase B4 adds `blood profile --alloc --heap-live --static --save` baselines and `std.sim` deterministic concurrency tests.

## 6. `blood-web` vs. JavaScript boundary

Lark's `/remote` UI renders on the server via `pkg/web` (`View`/`Document`/`IslandHost`) and hydrates in place from `lark_wasm` (`vocat.wasm`) through two tiny runtime bridges (`blood-dom.js` and `blood-canvas2d.js`) over JSON API + SSE (parallel PRG form routes were retired in Phase R3). `assets/remote/remote-hook.js` is currently **920 LOC** after Phases M2–M3 added `<dialog>` audio player, MediaSession, sleep timer, and chunked upload hooks; **Phase B5** moves the pure state/timer/queue logic back into `lark_wasm` to return `remote-hook.js` under 400 LOC of pure browser hardware I/O.

## 7. Event-driven watching, generated OpenAPI & Xtensa `blood-esp`

- **`pkg/watch` (`inotify`/`epoll`):** `lark_daemon/src/fs_watch.blood` watches credential, `/remote` asset, local audiobook library, and firmware build directories with zero external libraries — eliminating steady-state `stat()` polling and waking auto-OTA and audiobook indexing immediately.
- **Compiled `pkg/http` `RouterBuilder` & generated OpenAPI 3.1:** `lark_http/src/routes.blood` registers every `:8765` route explicitly in `http.RouterBuilder` (zero catch-all `/*rest`) and emits `GET /openapi.json`, `larkd --print-openapi`, and `docs/public/openapi.json` (119 paths / 130 ops, sync-verified in `http_tests.blood`).
- **Native Xtensa LX7 (`adonm/blood@61ec1b760`):** `firmware/blood_fw/` + shared `lark_ui` compile via `blood-esp` with 32-bit word-range slot lowering and loop-guard hoisting (`liblark_fw.a` `.text` −5.02% → `654,314 B`, `lark.bin` `1,497,536 B`, 64% free, `0` `.rodata.*.literal`, `0` `.tdata`/`.tbss`, weak hidden `__multi3`).
