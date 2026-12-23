# Lark Agent Guide

Unified native Blood host (`lark.service` running `larkd`: `pkg/http` `BoundServer` HTTP `:8765` + pure-Blood `http.HtmlBuf` `/remote` UI, TCP `:8766`, `pkg/bsqlite`, `pkg/http` + `pkg/tls`, `pkg/ui` headless board renderer + pure-Blood TrueType font engine + `pkg/lz4` + `pkg/cache`, pure-Blood `pkg/proto` + `pkg/blas` ONNX VAD/Smart Turn, `pkg/config`, `pkg/log`, Delta Chat, LLM) + ESP-VoCat v1.2 firmware (`v0.29.0`) over wire protocol `v2`.

## Verification Gates

- `./scripts/check.sh` — full gate (shell, Blood workspace `load`/`check`/`test` + native builds including pure-Blood `/remote` UI and ONNX parity tests, host C ASan/UBSan, hygiene, `pkg/xml` SVG diagrams).
- `hk check` (`pre-commit`) — fast shifted-left checks (`blood_check`, `proto`, `c_host`, `shim_lint`, `shellcheck`, `actionlint`, diagrams).
- `./scripts/check.sh --fast [ref]` — diff-scoped inner loop (never the push gate).

## Host Environment

- ASan/UBSan host C compiler is auto-detected (`CC` -> `gcc` -> `/home/linuxbrew/.linuxbrew/bin/gcc-16` -> `clang`); no manual `CC=` needed.
- `LARK_BLOOD_BIN` / `LARK_REQUIRE_BLOOD=1` — Blood toolchain overrides.
- `LARK_FONT_REGULAR` / `LARK_FONT_BOLD` — override board TrueType `.ttf` fonts (or `dogica` for built-in bitmap fallback).

## Deploy & Operations

- `~/.local/share/lark/lark deploy` — build native Blood `larkd` + `lark` CLI, refresh `lark.service`, restart, verify `/health`.
- `~/.local/share/lark/lark status` — verify server health, local models, library packs, companions, and online terminals.
- `~/.local/share/lark/lark terminals [list|attach <id> <companion>|rm <id>]` — manage hardware terminals.
- `./scripts/build.sh` & `./scripts/flash-usb.sh [serial-device]` — build and flash ESP-VoCat firmware.

## Policy & Docs

- Zero-shim & breaking-change policy: `.opencode/skills/lark-upgrade/SKILL.md`
- Testing matrix & specs: `docs/testing.md`, `docs/protocol.md`, `docs/endpointing.md`
