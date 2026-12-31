---
title: Blood Alignment
description: Architectural guide to aligning Lark with Blood 0.0.28 capabilities, first-party packages, Bandage boundaries, lint discipline, and verification.
keywords: [blood, capabilities, bandage, lint, budget, verify, pkg, abi, otel, ffi]
---

Lark is a showcase real-world application for **Blood** (`0.0.28`). This guide documents the concrete patterns we follow today and the highest-leverage opportunities to align even more closely with Blood's language model and first-party package ecosystem.

## 1. Capability least-privilege & FFI containment

Every Blood crate declares its exact capabilities in `package.blood`, and transitive capabilities from git/first-party packages must be granted explicitly in `blood/workspace.blood`.

- **Pure / zero-cap cores (`caps: []`):** `lark_proto`, `lark_ui`, `lark_pixel`, and `lark_wasm` cannot touch the filesystem, network, clock, or processes.
- **Isolated FFI:** only two workspace crates opt into native FFI:
  - `lark_vk` dynamically loads `libvulkan.so.1` via `dlopen`/`dlsym` and compiles WGSL shaders in pure Blood via `bnaga`, with silent CPU fallback.
  - `lark_cli` isolates `pkg/tui` / `pkg/terminal` termios FFI completely away from `larkd` (`bandage.toml` forbids `lark_cli` from importing any server crate).
- **15 capability-fenced crates:** The former `lark_server` monolith is now decomposed into `lark_edge`, `lark_llm`, `lark_media`, `lark_core`, `lark_http`, and `lark_daemon`, isolating `lark_vk` FFI strictly in `lark_daemon`, `korotkoff` + `tls12` in `lark_media`, `bs_remux` in `lark_http`, and stripping `.Process`/`.Stdio` from `lark_edge` and `dc_rpc.blood`.

## 2. First-party Blood `0.0.28` package alignment

| Area | Current implementation | Blood `0.0.28` alignment target | Status |
| --- | --- | --- | --- |
| Storage | `pkg/bsqlite` WAL v2 (`lark_db`) | Pure-Blood SQLite WAL v2 | Adopted |
| HTTP & SSE | `pkg/http` `BoundServer` + `Client.Reactor`, `pkg/ratelimit` | Pure-Blood HTTP/1.1 + SSE + OpenAPI | Adopted (OpenAPI next) |
| Scheduling & caching | `pkg/schedule`, `pkg/cache`, `pkg/config`, `pkg/time` | First-party std/pkg stack | Adopted |
| Compression & XML | `pkg/lz4`, `pkg/xml`, `pkg/audio`, `pkg/image` (`lark_pixel`) | Pure-Blood codecs | Adopted |
| Observability | `pkg/log`, `pkg/metrics` | Add `pkg/otel` / `otel.http` for voice-turn traces | Phase 3 |
| Verification | `pkg/verify` PBT + BFS FSM proofs, `@budget` | Expand to media proxy, listening queues, OAuth | Ongoing |
| Docs | [Bloody](https://bloodydocs.com/) (`docs/bloody.json`) | Add `bloody.reference` & `bloody.openapi` on toolchain sync | Adopted (API ref Phase 3) |
| Puck JPEG encode | `ffmpeg` subprocess in `lark_cli/src/puck_render.blood` | `pkg/image` (zero subprocesses) | Phase 2 |
| Repo / diff checks | `git` subprocess in `lark_cli` | `pkg/git` + `pkg/walk` | Phase 2 |
| Firmware C headers | Hand-synced `firmware/main/proto.h` & `blood_gen/*.h` | `pkg/abi` header generation from Blood structs | Phase 3 |
| TLS | `pkg/tls` (1.3) + external `tls12` | Upstream `pkg/tls` + opt-in `pkg/tls.awslc` for audited prod | Phase 3 |

:::warning[Pre-alpha crypto & TLS notice]
Blood's built-in `pkg/tls` and `std.crypto` are unaudited pre-alpha implementations. Lark stays inside a trusted LAN boundary (`LARK_TOKEN`) with OpenTunnel handling external HTTPS termination for `/remote`. For direct internet-facing deployments, track `pkg/tls.awslc` in Phase 3.
:::

## 3. Blood idiom & lint discipline

`blood/blood-lint.json` maintains `"allow": []` and `"lexicon": true` (zero suppressed lint warnings), and `blood/bandage.toml` enforces dead-code, cycle, duplication (threshold `4.0`), and architectural boundary errors.

An audit of `blood lint crates/` identified **107 non-fatal advice items** to clear in Phase 1:

| Advice rule | Count | Blood idiom fix |
| --- | ---: | --- |
| `needless_clone` | 78 | Parameters borrow by default in Blood — pass values directly instead of `.clone()`. |
| `unused_needs` | 21 | Trim redundant `needs { ... }` clauses to tighten effect signatures. |
| `bool_param_flag` | 4 | Replace positional `bool` switches with explicit enums (e.g., `RestartMode.Resume \| .FromStart`). |
| `swappable_str_params` | 3 | Group adjacent `str` arguments (e.g., `save_checkpoint_record`, `persist_voice_exchange`) into named structs. |
| `unmarked_copy` | 1 | Add `@derive(Copy)` to pure value types like `Mp3FrameInfo`. |

## 4. Deterministic effect testing & zero-alloc budgets

- **Fake effect layers over live I/O:** prefer `provide { std.sys.MemFs, std.sys.Clock.Fixed, http.Client.Stub(.empty()) }` and `std.r#test.TempDir` over real sockets or disk paths.
- **Hot-path allocation guards:** wrap real-time audio, wire decoding, framebuffer blitting, and ONNX pre-processing tests in `@budget(max_heap_allocs: 0)` so accidental allocations fail the build.
- **Model checking:** use `pkg/verify` BFS state-space exploration on every concurrent state machine (capture/playback/barge-in, board UI FSM, optimistic DB versioning, and upcoming media/listening queues).

## 5. `blood-web` vs. JavaScript boundary

Lark's `/remote` UI renders on the server via `pkg/web` (`View`/`Document`/`IslandHost`) and hydrates in place from `lark_wasm` (`vocat.wasm`) through two tiny runtime bridges (`blood-dom.js` at 30 LOC and `blood-canvas2d.js` at 1 LOC). Keeping all UI state, layout, and API dispatch inside `lark_wasm` — and migrating the remaining ~550 LOC of Listen overlay DOM code out of `assets/remote/remote-hook.js` — keeps `/remote` type-checked, SSR-consistent, and testable in `blood test crates/lark_wasm/`.
