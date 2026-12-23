# Testing

`./scripts/check.sh` is the gate: shell checks, the full 12-crate Blood
workspace (`blood load . && blood check && blood test`), remote page JS syntax
checks, Python setup tests, host C tests under ASan/UBSan, tracked-file
hygiene, `scripts/lint-shims.sh`, and SVG diagram hygiene. Run the gate before
every push.

The Blood workspace suite includes:
- `lark_proto` — wire protocol v2 golden fixtures and `pkg/verify` property tests matching `firmware/tests/testdata/proto_fixtures.h`.
- `lark_dsp` — Blackman-sinc resampler, room floor, speech chunking, synth, and voices.
- `lark_pixel` — pure-Blood TrueType (`.ttf`) parser/anti-aliased rasterizer + Dogica bitmap fallback, ISO/IEC 18004 QR golden vectors, LZ4 block compression, portrait sheet normalizer, headless `pkg/ui` layout contracts on VoCat (`360×360` round) and BOX-3 (`320×240` rect), and `Scene.input_with` touch routing.
- `lark_db` & `lark_library` — `pkg/bsqlite` WAL database, stateful `pkg/verify` memory/versioning simulation, and FTS5 library tests.
- `lark_onnx`, `lark_edge`, `lark_llm`, `lark_core`, `lark_http`, `lark_daemon`, `lark_cli` — Whisper mel parity, real TCP v2 terminal server, SSE LLM streaming, router voice/intercom/UI/timer state machines, HTTP/SSE server, and full end-to-end daemon tests.

Host C tests (`phase_c_host`) auto-detect a working ASan/UBSan C compiler via
`resolve_asan_cc()` (`$CC`, `gcc`, `/home/linuxbrew/.linuxbrew/bin/gcc-16`,
`clang`) by compiling and running a tiny probe binary — no manual `CC=` is
needed on hosts whose default `gcc` lacks `libasan`.

Firmware source is `0.29.0` on both boards. CI (`.github/workflows/check.yml`)
builds both `vocat` and `box3` firmware images on pull requests as well as
pushes to `main`, manual dispatch, and the nightly schedule so firmware compile
breaks never reach `main`. The unified Blood host ships from the checkout
through `lark deploy`.

[hk](https://hk.jdx.dev/) (`hk.pkl`) shifts fast, high-signal checks left onto
`pre-commit` (`hk check`): `blood_check`, `proto` (`lark_proto` tests),
`web_check`, `c_host` (auto-detected ASan/UBSan compiler), `shim_lint`,
`shellcheck`, `actionlint`, Python tests, and diagram hygiene. `pre-push` runs
the full `./scripts/check.sh` gate.

## To change X, run Y

| Area | Smallest meaningful check |
| --- | --- |
| any Blood crate | `cd blood && unset CC && blood load . && blood check && blood test` |
| one Blood crate | `cd blood && unset CC && blood test crates/lark_pixel/` |
| shell scripts | `bash -n scripts/*.sh scripts/lib/*.sh scripts/lark && shellcheck -x scripts/*.sh scripts/lib/*.sh scripts/lark` |
| setup Python (`scripts/setup/*.py`) | `python3 -m unittest discover -s scripts/tests` |
| wire protocol v2 (`lark_proto` / `proto.h`) | `cd blood && unset CC && blood test --release crates/lark_proto/` + `./scripts/check.sh --fast` |
| firmware host logic (`firmware/main/*.c`) | `./scripts/check.sh --fast` (host C ASan/UBSan runs, auto-detected CC) |
| firmware image | `./scripts/build.sh vocat` or `./scripts/build.sh box3` (incremental; `--force` rebuilds; also built on CI PRs) |
| remote page (`web/remote/`) | `bash -c 'source scripts/lib/phases.sh && phase_web_check'` or `./scripts/check.sh --remote-ui` (whole gate + headless Chromium DOM suite) |
| diagrams (`docs/diagrams/`) | `./scripts/check.sh --fast` or `./scripts/check.sh` (diagram hygiene) |
| deploy | `~/.local/share/lark/lark deploy` (builds `larkd` + `lark`, refreshes `lark.service`, restarts, checks `/health`) |
| before push | `./scripts/check.sh` (full gate) |

## `--fast`: the inner loop, not the gate

`./scripts/check.sh --fast [ref]` maps the diff against `ref` to whole areas and
runs only those:

- Base: explicit `ref`, else `LARK_FAST_BASE`, else the commit of the last
  green full gate (`.git/lark-check-green`, written by a bare
  `./scripts/check.sh`), else `origin/main`. The diff runs from the merge base.
- `blood/**` → `phase_blood` (`blood load . && blood check && blood test`).
- `web/**` → `phase_web_check` (`node --check`).
- `firmware/**` → `phase_c_host` for both boards (auto-detected ASan CC).
- `docs/diagrams/**` → `phase_diagrams`.
- `scripts/**` → shell checks and Python setup tests.
- Any code, scripts, web, `agents/**`, or `.github/**` change →
  `./scripts/lint-shims.sh`.
- No diff since the base means no work. CI never uses `--fast`.

## Flags and environment

| Flag | What it adds |
| --- | --- |
| `--remote-ui` | headless-Chromium DOM tests for the remote page (11 tests) |
| `--fast [ref]` | area-scoped inner loop against a base ref |

- `LARK_BLOOD_BIN` overrides the Blood executable used by `phase_blood`.
- `LARK_REQUIRE_BLOOD=1` requires Blood for `phase_blood` (set in CI).
- `LARK_PLAYWRIGHT_MODULE` points `--remote-ui` at the Playwright module
  directory.
- `LARK_FAST_BASE` sets the default base for `--fast`.

## CLI inspection

- `lark status` prints health, model states, the library plan, companions (with
  primary users), and terminals.
- `lark doctor` checks the HTTP API, local STT/TTS/VAD/Smart Turn model states,
  Delta Chat readiness, and orphaned accounts; exits non-zero on failures.
- `lark owner <companion> <name>` sets a companion's primary user name.
- `lark intercom <target|all> <message>` sends a zero-LLM spoken intercom.
- `lark companions [add <name> <form> | rm <id>]`, `lark terminals [attach |
  detach | rm]`, and `lark tunnels [stop <companion>]` drive the admin API.
- `lark capture <companion> [seconds]` records the voice-owner microphone into a
  16 kHz mono WAV under `~/.local/share/lark/debug/` (`0700` dir, `0600` file).
- `lark library --plan` prints the disk-aware plan as JSON;
  `lark library --download --build` downloads and builds local FTS5 packs.
- `lark ota <ip|host>` builds and pushes firmware; add `--no-build` to reuse the
  current image.
