# Lark Agent Guide

Unified native Blood host (`lark.service` running `larkd`: HTTP `:8765`, TCP `:8766`, `pkg/bsqlite`, `pkg/http` + `pkg/tls`, `pkg/ui` headless board renderer + pure-Blood TrueType font engine, ONNX VAD/Smart Turn, Delta Chat, LLM) + ESP-VoCat v1.2 firmware (`v0.29.0`) over wire protocol `v2`.

## Verification Gates

- `./scripts/check.sh` — full gate (shell, Blood workspace `load`/`check`/`test` + native builds, web remote syntax, Python setup tests, host C ASan/UBSan, hygiene, diagrams).
- `hk check` (`pre-commit`) — fast shifted-left checks (`blood_check`, `proto`, `web_check`, `c_host`, `shim_lint`, `shellcheck`, `actionlint`, Python tests, diagrams).
- `./scripts/check.sh --fast [ref]` — diff-scoped inner loop (never the push gate).
- `./scripts/check.sh --remote-ui` — full gate + headless Chromium Playwright remote UI suite.

## Host Environment

- ASan/UBSan host C compiler is auto-detected (`CC` -> `gcc` -> `/home/linuxbrew/.linuxbrew/bin/gcc-16` -> `clang`); no manual `CC=` needed.
- `LARK_BLOOD_BIN` / `LARK_REQUIRE_BLOOD=1` — Blood toolchain overrides.
- `LARK_FONT_REGULAR` / `LARK_FONT_BOLD` — override board TrueType `.ttf` fonts (or `dogica` for built-in bitmap fallback).
- `LARK_PLAYWRIGHT_MODULE` — path to `playwright` / `playwright-core` for `--remote-ui`.

## Deploy & Operations

- `~/.local/share/lark/lark deploy` — build native Blood `larkd` + `lark` CLI, refresh `lark.service`, restart, verify `/health`.
- `~/.local/share/lark/lark status` — verify server health, local models, library packs, companions, and online terminals.
- `~/.local/share/lark/lark terminals [list|attach <id> <companion>|rm <id>]` — manage hardware terminals.
- `./scripts/build.sh` & `./scripts/flash-usb.sh [serial-device]` — build and flash ESP-VoCat firmware.

## Policy & Docs

- Zero-shim & breaking-change policy: `.opencode/skills/lark-upgrade/SKILL.md`
- Testing matrix & specs: `docs/testing.md`, `docs/protocol.md`, `docs/endpointing.md`
