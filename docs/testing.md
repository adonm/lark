# Testing

`./scripts/check.sh` is the gate: shell checks, TypeScript typecheck (`brain`
and `web/tsconfig.json`), the unified Node suite (brain + in-process edge +
pixel renderer + C↔TS wire fixture and `cross_wire.test.ts` parity), Python
setup tests, host C tests under ASan/UBSan, tracked-file hygiene,
`scripts/lint-shims.sh`, SVG diagram hygiene, Tear regression pins
(`phase_tear_pins`), and auto-discovered fast Tear stateful property models.
Run the gate before every push.

The Node suite includes `brain/src/e2e.test.ts`, which starts the real unified
host (`Edge` TCP `:8766` + `Brain` HTTP `:8765` + SQLite + OpenCode fake + Delta
Chat stub) with deterministic fake speech models and drives a virtual terminal
over real wire protocol **v2**, HTTP API, `/remote`, and CLI. No GPU, model
weights, relay, or installed service is needed.

The Tear gate in `./scripts/check.sh` and CI runs `phase_tear_pins` first to
replay every pinned `tpbt1_` counterexample in `brain/tear.pins.json` (created
via `tear pin`), then automatically discovers and runs every fast `*.tear.ts`
suite under `brain/src/` (excluding the slower live OpenCode suite
`brain/src/opencode_brain.tear.ts`, which runs via `npm run test:tear:deep`). It
defaults to `LARK_TEAR_RUNS=40` runs per model; CI installs Bun and sets
`LARK_REQUIRE_TEAR=1` so the gate fails if Bun or Tear is unavailable, while
local runs skip the phase when Bun is not installed.

Host C tests (`phase_c_host`) auto-detect a working ASan/UBSan C compiler via
`resolve_asan_cc()` (`$CC`, `gcc`, `/home/linuxbrew/.linuxbrew/bin/gcc-16`,
`clang`) by compiling and running a tiny probe binary — no manual `CC=` is
needed on hosts whose default `gcc` lacks `libasan`.

Firmware source is `0.28.0` on both boards. CI (`.github/workflows/check.yml`)
builds both `vocat` and `box3` firmware images on pull requests as well as
pushes to `main`, manual dispatch, and the nightly schedule so firmware compile
breaks never reach `main`. The unified host ships from the checkout through
`lark deploy`.

[hk](https://hk.jdx.dev/) (`hk.pkl`) shifts fast, high-signal checks left onto
`pre-commit` (`hk check`): `tsc`, `web_typecheck` (`web/tsconfig.json` +
`node --check`), `contracts` (`deep_pbt.test.ts`), `tear_pins`
(`phase_tear_pins`), `proto` (`proto_fixtures` + `cross_wire.test.ts` /
`virtual_board.c`), `c_host` (auto-detected ASan/UBSan compiler), `shim_lint`,
`shellcheck`, `actionlint`, Python tests, and diagram hygiene. `pre-push` runs
the full `./scripts/check.sh` gate.

## To change X, run Y

| Area | Smallest meaningful check |
| --- | --- |
| any brain/edge/pixel module | `cd brain && npm run typecheck && npm test` |
| one test file | `cd brain && node --test src/edge/edge.test.ts` |
| cross-layer contracts | `cd brain && node --test src/deep_pbt.test.ts` |
| Tear regression pins | `bash -c 'source scripts/lib/phases.sh && phase_tear_pins'` |
| Tear stateful property models | `./scripts/check.sh` (pins + fast `*.tear.ts`, 40 runs) or `cd brain && npm run test:tear` (200 runs) / `npm run test:tear:deep` |
| shell scripts | `bash -n scripts/*.sh scripts/lib/*.sh scripts/lark && shellcheck -x scripts/*.sh scripts/lib/*.sh scripts/lark` |
| setup Python (`scripts/setup/*.py`) | `python3 -m unittest discover -s scripts/tests` |
| wire protocol v2 (`proto.ts` / `proto.h` / `virtual_board.c`) | `cd brain && node --test --test-name-pattern 'proto_fixtures' src/edge/edge.test.ts && node --test src/edge/cross_wire.test.ts` + `./scripts/check.sh --fast` |
| firmware host logic (`firmware/main/*.c`) | `./scripts/check.sh --fast` (15 host C ASan/UBSan runs, auto-detected CC) |
| firmware image | `./scripts/build.sh vocat` or `./scripts/build.sh box3` (incremental; `--force` rebuilds; also built on CI PRs) |
| remote page (`web/remote/`) | `bash -c 'source scripts/lib/phases.sh && phase_web_typecheck'` or `./scripts/check.sh --remote-ui` (whole gate + headless Chromium DOM suite) |
| diagrams (`docs/diagrams/`) | `./scripts/check.sh --fast` or `./scripts/check.sh` (diagram hygiene) |
| deploy | `~/.local/share/lark/lark deploy` (installs deps, refreshes `lark.service`, restarts, checks `/health`) |
| before push | `./scripts/check.sh` (full gate) |

## `--fast`: the inner loop, not the gate

`./scripts/check.sh --fast [ref]` maps the diff against `ref` to whole areas and
runs only those:

- Base: explicit `ref`, else `LARK_FAST_BASE`, else the commit of the last
  green full gate (`.git/lark-check-green`, written by a bare
  `./scripts/check.sh`), else `origin/main`. The diff runs from the merge base.
- `brain/**` → `phase_brain` (`brain` + `web` typecheck and Node suite),
  `phase_tear_pins`, and fast Tear models (`LARK_TEAR_RUNS=20`).
- `web/**` → `phase_web_typecheck` (`node --check` + `web/tsconfig.json`).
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

- `LARK_PLAYWRIGHT_MODULE` points `--remote-ui` at the Playwright module
  directory.
- `LARK_FAST_BASE` sets the default base for `--fast`.
- `LARK_TEAR_RUNS` overrides the per-suite Tear run count in `./scripts/check.sh`
  (default `40`).
- `LARK_REQUIRE_TEAR=1` requires Bun for the Tear phase in `./scripts/check.sh`
  (set in CI).
- `LARK_BUN_BIN` overrides the Bun executable used by the Tear phase.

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
