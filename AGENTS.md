# Lark Agent Guide

Unified Node 26 host (`lark.service`: HTTP `:8765`, TCP `:8766`, SQLite, OpenCode, Delta Chat) + ESP32-S3 firmware (`v0.28.0`) over wire protocol `v2`.

## Verification Gates

- `./scripts/check.sh` — full gate (shell, `tsc`, Node suite, Python, host C ASan/UBSan, hygiene, diagrams, Tear models).
- `./scripts/check.sh --fast [ref]` — diff-scoped inner loop (never the push gate).
- `./scripts/check.sh --remote-ui` — full gate + headless Chromium Playwright remote UI suite.
- `cd brain && npm run test:tear && npm run test:tear:deep` — full-depth 200-run Tear + live OpenCode Tear.

## Host Environment

- `CC=/home/linuxbrew/.linuxbrew/bin/gcc-16` — use if host `gcc` lacks `libasan`.
- `CCACHE_DISABLE=1` — bypass ccache for host C ASan/UBSan builds when needed.
- `LARK_PLAYWRIGHT_MODULE` — path to `playwright` / `playwright-core` for `--remote-ui`.
- `LARK_BUN_BIN` / `LARK_TEAR_RUNS` / `LARK_REQUIRE_TEAR=1` — Tear runtime overrides.

## Deploy & Operations

- `~/.local/share/lark/lark deploy` — install deps, refresh `lark.service`, restart, verify `/health`.
- `~/.local/share/lark/lark ota [--no-build] [--board vocat|box3] <ip>` — build/push ESP32-S3 OTA.
- `~/.local/share/lark/lark doctor` — verify API, local speech models, Delta Chat, and accounts.

## Policy & Docs

- Zero-shim & breaking-change policy: `.opencode/skills/lark-upgrade/SKILL.md`
- Testing matrix & specs: `docs/testing.md`, `docs/protocol.md`, `docs/endpointing.md`
