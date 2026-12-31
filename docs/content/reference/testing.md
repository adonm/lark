---
title: Testing & Verification
description: The lark check push gate, 16-crate Blood test suites, --fast inner loop, Bloody docs validation, and benchmarks.
tags: [reference]
keywords: [testing, check, bandage, lint, budget, verify, benchmarks, bloody]
---

`./blood/bin/lark check` is the push gate: `bandage` dead-code/architecture/duplication analysis, the full **16-crate** Blood workspace (`load`, `check`, `lint` with zero suppressed lints in `blood/blood-lint.json`, `test`, and native `--opt 3 --lto thin` `larkd`, `lark`, and `vocat.wasm` builds), firmware Blood unit/PBT/task-loop tests + C ABI smoke verification, native `lark check-repo` (hygiene, shim bans, external `.Git` dep parity, doc-sync), `pkg/xml` SVG diagram validation, **Bloody docs validation** (`bloody check --strict` when installed), and `arbitre` workflow lint when installed.

Install native git hooks once per clone with `./blood/bin/lark hooks install`: `pre-commit` runs `lark check --fast` and `pre-push` runs the full `lark check`.

## Blood workspace test coverage (16 crates)

- **`lark_api`** — zero-cap `std`-only shared API/DTO serde round-trip parity across host and `wasm32`.
- **`lark_parse`** — zero-cap (`BLOOD_TEST_VM=1`) RSS/Atom feed, RFC 5545 `.ics`, LLM calendar JSON, civil-date/time, audio filename/MIME/slug, and ID3v2 tag parsing.
- **`lark_proto`** — 20-message wire v2 golden round-trip & property tests (matching `firmware/main/proto.h` & `lark abi-gen`), `@budget(max_heap_allocs: 0)` fixed-frame decode/encode checks, and `blood bench` round-trips.
- **`lark_dsp`** — `pkg/audio` WAV/resampling, room floor, speech chunking, chime/tune/ambient synth, Phonon voice catalog, `@budget(max_heap_allocs: 0)` PCM RMS checks, and benchmarks.
- **`lark_ui`** — shared Braun/TE 360 × 360 round instrument engine, baked 11 px `Departure Mono` atlas, local clock/countdown formatting, compact binary `UI_STATE` (`0x90`) codec, 60 FPS partial ticker/VU rendering, and host/device hit-testing.
- **`lark_wasm`** — freestanding `blood-web` SSR + in-place hydration tests across all 5 `/remote` tabs (**Home**, **Listen**, **Watch**, **Plan** [Calendar/Notes], **System** [Daemon & Voice / Activity Log]), Up Next queue, and `vocat.wasm` build verification.
- **`lark_onnx`** — pure-Blood `blood-onnx` inference parity for Silero VAD v6.3, Smart Turn v3.2, Cohere Transcribe 2.0 Nano Q4 STT (`blood-stt`), and Gradium Phonon 31M EN TTS (including 32-tap Blackman-sinc >40 dB anti-aliasing and live TTS → STT round-trip), plus `@budget(max_heap_allocs: 0)` hot-path checks.
- **`lark_vk`** — `bnaga` WGSL → SPIR-V compilation, tiled GEMM kernel packing, and silent CPU fallback when Vulkan or a discrete GPU is absent.
- **`lark_db`** — 18-table `pkg/bsqlite` WAL v2 schema (`SCHEMA_TABLES` verified against `SCHEMA_STATEMENTS`), stateful `pkg/verify` optimistic-versioning simulation, persistent `playback_queue`, normalized local audiobook library tables, and 2,000-row finished-first retention/pruning tests for `playback_checkpoints` and `listening_progress`.
- **`lark_edge` / `lark_llm` / `lark_media` / `lark_core` / `lark_http` / `lark_daemon`** — exhaustive `pkg/verify` BFS FSM proofs (capture/playback/barge-in and VoCat UI transitions), PBT on HTML stripping & SSRF guard, live TCP v2 edge server, SSE LLM streaming & 11 tools, router/timers/calendar/routines/`pkg/metrics`, unified playback queue & cross-device handoff, zero-interruption deploy auto-resume, `bloodstream` casting & thin `bs_proxy` LAN HLS adapter, pure-Blood podcast/audiobook listening (`korotkoff` MP3/FLAC/WAV/Ogg + M4A), `BoundServer` + `RouterBuilder` + OpenAPI 3.1 parity (`docs/public/openapi.json`) with `pkg/ratelimit`, and end-to-end daemon tests.
- **`lark_cli`** — CLI argument parsing, SVG XML validation, repo hygiene/shim/doc-sync checks, `bloody` docs gate, TUI telemetry cards, and host unit rendering.

Firmware source is `v0.38.0` for ESP-VoCat v1.2 (linking native Xtensa LX7 Blood from `firmware/blood_fw/` + shared `lark_ui` via `adonm/blood@61ec1b760` and `esp-clang`: `29/29` staged `blood-esp test` + `21/21` host unit/PBT/task-loop + C ABI smoke). CI (`.github/workflows/check.yml`) builds the VoCat image on PRs, pushes to `main`, manual dispatch, and nightly.

## To change X, run Y

| Area | Smallest meaningful check |
| --- | --- |
| any Blood crate | `cd blood && unset CC && blood load . && blood check && blood lint crates/ && blood test` |
| one Blood crate | `cd blood && unset CC && blood test --release crates/lark_onnx/` |
| microbenchmarks & profiles | `cd blood && unset CC && blood bench crates/lark_proto/ crates/lark_dsp/ crates/lark_onnx/` and `blood profile <entry> --alloc --static` |
| `/remote` WASM & HTTP/SSE | `cd blood && unset CC && blood test --release crates/lark_wasm/ crates/lark_http/` |
| firmware host & Blood tests | `./blood/bin/lark check --fw` |
| firmware image | `lark fw build` (`--force` rebuilds unconditionally) |
| SVG diagrams | `./blood/bin/lark check-diagrams docs/public/diagrams` |
| Bloody docs site | `./blood/bin/lark check --docs` (or `cd docs && bloody check --strict`) |
| GitHub workflows | `./blood/bin/lark check --workflows` (`arbitre`) |
| deploy to host | `~/.local/share/lark/lark deploy` |
| before push | `./blood/bin/lark check` |

## `--fast`: diff-scoped inner loop

`./blood/bin/lark check --fast [ref]` maps changed files to areas:

- **Base:** explicit `ref`, else `LARK_FAST_BASE`, else last green full gate (`.git/lark-check-green`), else `origin/main`.
- `blood/**` → `bandage` + Blood check, lint, tests, and native builds + repo hygiene.
- `firmware/**` → `bandage` + firmware Blood tests + C ABI smoke verification + repo hygiene.
- `docs/public/diagrams/**` → SVG diagram validation (`lark check-diagrams`) + Bloody docs check.
- `docs/**` → Bloody docs check (`bloody check --strict`) + repo hygiene.
- `.github/**` → `arbitre` workflow check + repo hygiene.
- Any file change → native repo hygiene & shim lint.

Overrides: `LARK_BLOOD_BIN`, `LARK_REQUIRE_BLOOD=1`, `LARK_REQUIRE_BANDAGE=1`, `LARK_REQUIRE_BLOODY=1`, `LARK_FAST_BASE`.
