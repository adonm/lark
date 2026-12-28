# Testing

`./blood/bin/lark check` is the push gate: full 8-crate Blood workspace
(`load`, `check`, `lint` with zero suppressed lints in `blood/blood-lint.json`,
`test`, and native `--opt 3 --lto thin` `larkd` + `lark` builds), firmware
Blood unit/PBT/task-loop tests + C ABI smoke verification, native
`lark check-repo` (hygiene, shim bans, external `.Git` dep parity, doc-sync),
`pkg/xml` SVG diagram validation, and `arbitre` workflow lint when installed.

Install native git hooks once per clone with `./blood/bin/lark hooks install`:
`pre-commit` runs `lark check --fast` and `pre-push` runs the full `lark check`.

## Blood workspace test coverage

- **`lark_proto`** — wire v2 golden fixtures matching `firmware/tests/testdata/proto_fixtures.h`, `pkg/verify` property tests, `@budget(max_heap_allocs: 0)` fixed-frame decode checks, and `blood bench` round-trips.
- **`lark_dsp`** — room floor, speech chunking, chime/tune/ambient synth, Phonon voice catalog, `@budget(max_heap_allocs: 0)` PCM RMS checks, and benchmarks.
- **`lark_ui`** — shared Braun/TE 360 × 360 round instrument engine, baked 11 px `Departure Mono` atlas, local clock/countdown formatting, compact binary `UiState` (`0x90`) codec, 60 FPS partial ticker/VU rendering, and host/device hit-testing.
- **`lark_pixel`** — pure-Blood WOFF/TTF/CFF/glyf parser & `fibrin` shaper (`adonm/blood-woff`, `pkg/cache` LRU), `adonm/blood-qr`, `pkg/lz4`, `@budget(max_heap_allocs: 0)` framebuffer/dirty-rect checks, and `BoardUiSession` layout contracts.
- **`lark_onnx`** — pure-Blood `blood-onnx` inference parity for Silero VAD v6.3, Smart Turn v3.2, Parakeet Unified EN 0.6B INT8 STT, and Gradium Phonon 31M EN TTS (including 32-tap Blackman-sinc >40 dB anti-aliasing and live TTS → STT round-trip), plus `@budget(max_heap_allocs: 0)` hot-path checks.
- **`lark_db`** — `pkg/bsqlite` WAL v2 schema and stateful `pkg/verify` optimistic-versioning simulation.
- **`lark_server` & `lark_cli`** — exhaustive `pkg/verify` BFS FSM proofs (capture/playback/barge-in and VoCat UI transitions), PBT on HTML stripping & SSRF guard, live TCP v2 edge server, SSE LLM streaming & `lark_web`, router/timers/`pkg/metrics`, `BoundServer` HTTP/SSE with `pkg/ratelimit` and the blood-web `/remote` island, SVG/repo-hygiene/doc-sync checks, TUI telemetry cards, and end-to-end daemon tests.

Firmware source is `v0.36.0` for ESP-VoCat v1.2 (linking native Xtensa LX7
Blood from `firmware/blood_fw/` + shared `lark_ui` when `blood-esp` and
`esp-clang` are present, with a clean C fallback on stock CI runners). CI
(`.github/workflows/check.yml`) builds the VoCat image on PRs, pushes to
`main`, manual dispatch, and nightly.

## To change X, run Y

| Area | Smallest meaningful check |
| --- | --- |
| any Blood crate | `cd blood && unset CC && blood load . && blood check && blood lint crates/ && blood test` |
| one Blood crate | `cd blood && unset CC && blood test --release crates/lark_onnx/` |
| microbenchmarks | `cd blood && unset CC && blood bench crates/lark_proto/ crates/lark_dsp/ crates/lark_pixel/ crates/lark_onnx/` |
| `/remote` UI & HTTP/SSE | `cd blood && unset CC && blood test --release crates/lark_server/src/http/` |
| firmware host & Blood tests | `./blood/bin/lark check --fw` |
| firmware image | `lark fw build` (`--force` rebuilds unconditionally) |
| SVG diagrams | `./blood/bin/lark check-diagrams docs/diagrams` |
| GitHub workflows | `./blood/bin/lark check --workflows` (`arbitre`) |
| deploy to host | `~/.local/share/lark/lark deploy` |
| before push | `./blood/bin/lark check` |

## `--fast`: diff-scoped inner loop

`./blood/bin/lark check --fast [ref]` maps changed files to areas:

- **Base:** explicit `ref`, else `LARK_FAST_BASE`, else last green full gate
  (`.git/lark-check-green`), else `origin/main`.
- `blood/**` → Blood check, lint, tests, and native builds.
- `firmware/**` → firmware Blood tests + C ABI smoke verification.
- `docs/diagrams/**` → SVG diagram validation (`lark check-diagrams`).
- `.github/**` → `arbitre` workflow check + repo hygiene.
- Any file change → native repo hygiene & shim lint.

Overrides: `LARK_BLOOD_BIN`, `LARK_REQUIRE_BLOOD=1`, `LARK_FAST_BASE`.
