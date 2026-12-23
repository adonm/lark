# Testing

`./scripts/check.sh` is the gate: shell checks, the full 12-crate Blood
workspace (`blood load . && blood check && blood test` + native `larkd`/`lark`
builds), host C tests under ASan/UBSan, tracked-file hygiene,
`scripts/lint-shims.sh`, and `pkg/xml` SVG diagram hygiene. Run the gate before
every push.

The Blood workspace suite includes:
- `lark_proto` — wire protocol v2 golden fixtures and `pkg/verify` property tests matching `firmware/tests/testdata/proto_fixtures.h`.
- `lark_dsp` — Blackman-sinc resampler, room floor, speech chunking, synth, and voices.
- `lark_pixel` — pure-Blood TrueType (`.ttf`) parser/anti-aliased rasterizer (`pkg/cache` LRU) + Dogica bitmap fallback, ISO/IEC 18004 QR golden vectors, `pkg/lz4` block compression, portrait sheet normalizer, headless `pkg/ui` layout contracts on VoCat (`360×360` round), and `Scene.input_with` touch routing.
- `lark_db` & `lark_library` — `pkg/bsqlite` WAL database, stateful `pkg/verify` memory/versioning simulation, and FTS5 library tests.
- `lark_onnx`, `lark_edge`, `lark_llm`, `lark_core`, `lark_http`, `lark_daemon`, `lark_cli` — pure-Blood `pkg/proto` + `pkg/blas` ONNX inference parity (Silero VAD v6.3 & Smart Turn v3.2), Whisper mel parity, real TCP v2 terminal server, system TrueType font discovery, SSE LLM streaming, router voice/intercom/UI/timer state machines, `pkg/http` `BoundServer` HTTP/SSE & pure-Blood `http.HtmlBuf` `/remote` UI tests (all 4 tabs, XSS escaping, CSRF + Fetch Metadata, PRG actions, revoke), CLI host env/systemd/SVG checks, and full end-to-end daemon tests.

Host C tests (`phase_c_host`) auto-detect a working ASan/UBSan C compiler via
`resolve_asan_cc()` (`$CC`, `gcc`, `/home/linuxbrew/.linuxbrew/bin/gcc-16`,
`clang`) by compiling and running a tiny probe binary — no manual `CC=` is
needed on hosts whose default `gcc` lacks `libasan`.

Firmware source is `0.29.0` for ESP-VoCat v1.2. CI (`.github/workflows/check.yml`)
builds the VoCat firmware image on pull requests as well as pushes to `main`,
manual dispatch, and the nightly schedule so firmware compile breaks never reach
`main`. The unified Blood host ships from the checkout through `lark deploy`.

[hk](https://hk.jdx.dev/) (`hk.pkl`) shifts fast, high-signal checks left onto
`pre-commit` (`hk check`): `blood_check`, `proto` (`lark_proto` tests),
`c_host` (auto-detected ASan/UBSan compiler), `shim_lint`, `shellcheck`,
`actionlint`, and `pkg/xml` diagram hygiene. `pre-push` runs the full
`./scripts/check.sh` gate.

## To change X, run Y

| Area | Smallest meaningful check |
| --- | --- |
| any Blood crate | `cd blood && unset CC && blood load . && blood check && blood test` |
| one Blood crate | `cd blood && unset CC && blood test --release crates/lark_pixel/` |
| `/remote` UI & HTTP/SSE | `cd blood && unset CC && blood test --release crates/lark_http/` |
| shell scripts | `bash -n scripts/*.sh scripts/lib/*.sh scripts/lark && shellcheck -x scripts/*.sh scripts/lib/*.sh scripts/lark` |
| wire protocol v2 (`lark_proto` / `proto.h`) | `cd blood && unset CC && blood test --release crates/lark_proto/` + `./scripts/check.sh --fast` |
| firmware host logic (`firmware/main/*.c`) | `./scripts/check.sh --fast` (host C ASan/UBSan runs, auto-detected CC) |
| firmware image | `./scripts/build.sh` (incremental; `--force` rebuilds; also built on CI PRs) |
| diagrams (`docs/diagrams/`) | `blood/bin/lark check-diagrams docs/diagrams` or `./scripts/check.sh --fast` |
| deploy | `~/.local/share/lark/lark deploy` (builds `larkd` + `lark`, refreshes `lark.service`, restarts, checks `/health`) |
| before push | `./scripts/check.sh` (full gate) |

## `--fast`: the inner loop, not the gate

`./scripts/check.sh --fast [ref]` maps the diff against `ref` to whole areas and
runs only those:

- Base: explicit `ref`, else `LARK_FAST_BASE`, else the commit of the last
  green full gate (`.git/lark-check-green`, written by a bare
  `./scripts/check.sh`), else `origin/main`. The diff runs from the merge base.
- `blood/**` → `phase_blood` (`blood load . && blood check && blood test` + native builds).
- `firmware/**` → `phase_c_host` (auto-detected ASan CC).
- `docs/diagrams/**` → `phase_diagrams` (`lark check-diagrams`).
- `scripts/**` → shell checks.
- Any code, scripts, `agents/**`, or `.github/**` change →
  `./scripts/lint-shims.sh`.
- No diff since the base means no work. CI never uses `--fast`.

## Flags and environment

| Flag | What it adds |
| --- | --- |
| `--fast [ref]` | area-scoped inner loop against a base ref |

- `LARK_BLOOD_BIN` overrides the Blood executable used by `phase_blood`.
- `LARK_REQUIRE_BLOOD=1` requires Blood for `phase_blood` (set in CI).
- `LARK_FAST_BASE` sets the default base for `--fast`.

## CLI inspection

- `lark status` prints health, model states, library packs, companions (with
  primary users), and terminals.
- `lark companions` lists registered companions; `lark terminals [list | attach
  <id> <companion> | rm <id>]` lists, reattaches, or removes hardware terminals.
- `lark owner <companion> <name>` sets a companion's primary user name;
  `lark voice <companion> <voice>` and `lark volume <terminal> <0-100>` update
  voice and volume.
- `lark intercom <target|all> <message>` sends a zero-LLM spoken intercom;
  `lark say` / `lark ask` speak or query a companion directly.
- `lark memory`, `lark timers`, `lark models`, and `lark library search`
  inspect or update household state and offline FTS5 packs.
- `lark ota inspect <firmware.bin>` and `lark ota verify <host> <board> <slot>
  <ver>` verify firmware images and OTA rollouts.
- `lark tui` opens the interactive Blood terminal dashboard.
