# Testing

`./scripts/check.sh` is the gate: shell checks, the full 8-crate Blood
workspace (`blood load . && blood check && blood lint` with zero suppressed
lints in `blood/blood-lint.json` + `blood test` + native zero-FFI `larkd`
`--opt 3 --lto thin` / `lark` builds), host C tests under ASan/UBSan,
pure-Blood `lark check-repo` (tracked-file hygiene, shim bans, external `.Git`
dep pin parity, and doc-sync), and `pkg/xml` SVG diagram hygiene. Run the gate
before every push.

The Blood workspace suite includes:
- `lark_proto` — wire protocol v2 golden fixtures, `pkg/verify` property tests matching `firmware/tests/testdata/proto_fixtures.h`, `@budget(max_heap_allocs: 0)` fixed-frame decode tests, and `blood bench` round-trip benchmarks.
- `lark_dsp` — Blackman-sinc resampler, room floor, speech chunking, synth, Phonon voices, `@budget(max_heap_allocs: 0)` hot-path PCM RMS verification, and `blood bench` DSP benchmarks.
- `lark_pixel` — zero-FFI pure-Blood WOFF/TTF/CFF/glyf parser & `fibrin` shaper (`adonm/blood-woff`, `pkg/cache` LRU), `adonm/blood-qr` QR matrix & `draw_qr` verification, `pkg/lz4` block compression, `@budget(max_heap_allocs: 0)` framebuffer/dirty-rect verification, `blood bench` VoCat render + LZ4 benchmarks, pure-Blood `UiView` Braun/TE layout contracts & round-bezel (`360×360`) visual assertions on Departure Mono, and direct `HitTarget` touch routing.
- `lark_ui` — shared zero-cap Braun/TE 360 × 360 round instrument UI engine, baked 11 px `Departure Mono` bitmap atlas, local clock/date/countdown formatting, `UiState` JSON wire round-trip, 60 FPS partial ticker/VU rendering, and synchronized host/device hit-testing across all 8 screens.
- `lark_db` — `pkg/bsqlite` WAL v2 database (`stations` + household `meta`) and stateful `pkg/verify` memory/versioning simulation.
- `lark_onnx`, `lark_server` (`src/{edge,llm,core,http,daemon}/`), `lark_cli` — pure-Blood `pkg/proto` + `pkg/blas` ONNX inference parity (Silero VAD v6.3 & Smart Turn v3.2), `@budget(max_heap_allocs: 0)` VAD/mel & audio-bar hot-path checks, `blood bench` Whisper mel benchmark, exhaustive `pkg/verify` BFS model proofs (Edge capture/playback/barge-in FSM and VoCat UI mode & `transition_mode` effects), `verify.property` PBT on HTML stripping & SSRF guard, real TCP v2 terminal server with hardware ticker/VU overlays, bundled Departure Mono + NotoEmoji font loader, Open-Meteo weather parser, SSE LLM streaming & `lark_web` online search/Wikipedia/SSRF-safe fetch + `pkg/cache` TTL tests, household/station router with timer restore + `pkg/metrics` JSON/Prometheus telemetry, `pkg/http` `BoundServer` HTTP/SSE with lock-free `pkg/ratelimit` `429` enforcement & `/api/metrics` + `/api/auth` + `/remote` UI tests, `adonm/blood-qr` terminal QR pairing, CLI host env/systemd/SVG/dep-parity checks, TUI telemetry card rendering, and full end-to-end daemon tests.

Host C tests (`phase_c_host`) auto-detect a working ASan/UBSan C compiler via
`resolve_asan_cc()` (`$CC`, `gcc`, `/home/linuxbrew/.linuxbrew/bin/gcc-16`,
`clang`) by compiling and running a tiny probe binary — no manual `CC=` is
needed on hosts whose default `gcc` lacks `libasan`.

Firmware source is `0.32.0` for ESP-VoCat v1.2 (linking native Xtensa LX7
Blood from `firmware/blood_fw/` + shared `blood/crates/lark_ui/` when `blood-esp`
and `esp-clang` are installed, with a clean C fallback on stock CI runners). CI (`.github/workflows/check.yml`)
builds the VoCat firmware image on pull requests as well as pushes to `main`,
manual dispatch, and the nightly schedule so firmware compile breaks never reach
`main`. The unified Blood host ships from the checkout through `lark deploy`.

Git hooks live in `.githooks/` (enable once per clone with
`git config core.hooksPath .githooks`): `pre-commit` runs
`./scripts/lark check --fast` (diff-scoped Blood, firmware, shell `bash -n`,
native repo hygiene including whitespace/newlines/conflicts/private keys/broken
symlinks/shim bans, SVG diagrams, and `arbitre` workflow checks when
installed). `pre-push` runs the full `./scripts/check.sh` gate.

## To change X, run Y

| Area | Smallest meaningful check |
| --- | --- |
| any Blood crate | `cd blood && unset CC && blood load . && blood check && blood lint crates/ && blood test` |
| microbenchmarks | `cd blood && unset CC && blood bench crates/lark_proto/ crates/lark_dsp/ crates/lark_pixel/ crates/lark_onnx/` |
| one Blood crate | `cd blood && unset CC && blood test --release crates/lark_pixel/` |
| `/remote` UI & HTTP/SSE | `cd blood && unset CC && blood test --release crates/lark_server/src/http/` |
| shell wrappers | `./scripts/lark check --shell` (`bash -n` on `scripts/` and `.githooks/`) |
| GitHub workflows | `./scripts/lark check --workflows` (`arbitre` on `.github/workflows/*.yml`) |
| wire protocol v2 (`lark_proto` / `proto.h`) | `cd blood && unset CC && blood test --release crates/lark_proto/` + `./scripts/check.sh --fast` |
| firmware host logic (`firmware/main/*.c`) | `./scripts/check.sh --fast` (host C ASan/UBSan runs, auto-detected CC) |
| firmware image | `./scripts/build.sh` (incremental; auto-runs `./scripts/build-fw-blood.sh` when `blood-esp` + `esp-clang` are present; `--force` rebuilds; also built on CI PRs) |
| diagrams (`docs/diagrams/`) | `blood/bin/lark check-diagrams docs/diagrams` or `./scripts/check.sh --fast` |
| deploy | `~/.local/share/lark/lark deploy` (builds `larkd` + `lark`, refreshes `lark.service`, restarts, checks `/health`) |
| before push | `./scripts/check.sh` (full gate) |

## `--fast`: the inner loop, not the gate

`./scripts/check.sh --fast [ref]` maps the diff against `ref` to whole areas and
runs only those:

- Base: explicit `ref`, else `LARK_FAST_BASE`, else the commit of the last
  green full gate (`.git/lark-check-green`, written by a bare
  `./scripts/check.sh`), else `origin/main`. The diff runs from the merge base.
- `blood/**` → `phase_blood` (`blood load . && blood check && blood lint` + tests + native builds).
- `firmware/**` → `phase_c_host` (auto-detected ASan CC).
- `docs/diagrams/**` → `phase_diagrams` (`lark check-diagrams`).
- `scripts/**` → shell checks.
- Any code, scripts, `agents/**`, or `.github/**` change →
  `phase_shims` (`lark check-repo --shims-only .`).
- No diff since the base means no work. CI never uses `--fast`.

## Flags and environment

| Flag | What it adds |
| --- | --- |
| `--fast [ref]` | area-scoped inner loop against a base ref |

- `LARK_BLOOD_BIN` overrides the Blood executable used by `phase_blood`.
- `LARK_REQUIRE_BLOOD=1` requires Blood for `phase_blood` (set in CI).
- `LARK_FAST_BASE` sets the default base for `--fast`.

## CLI inspection

- `lark status` prints health, household voice/weather/Delta Chat bot, model
  states, stations, and terminals.
- `lark stations` lists registered stations; `lark rename <station> <name...>`
  renames a station; `lark weather [location...]` inspects or updates household
  weather; `lark pair` prints the household Delta Chat pairing link and terminal
  QR code.
- `lark terminals [list | attach <id> <station> | rm <id>]` lists, reattaches,
  or removes hardware terminals.
- `lark owner <station> <name>` sets a station's primary user name;
  `lark voice <voice>` / `lark voice <station> <voice|default>` and
  `lark volume <terminal> <0-100>` update voice and volume.
- `lark intercom <target|all> <message>` sends a zero-LLM spoken intercom;
  `lark say` / `lark ask` speak on a station or query the household assistant.
- `lark notes` (`lark memory`), `lark timers`, and `lark models` inspect or
  update household state and active LLM model roles.
- `lark ota inspect <firmware.bin>` and `lark ota verify <host> <board> <slot>
  <ver>` verify firmware images and OTA rollouts.
- `lark tui` opens the interactive Blood terminal dashboard.
