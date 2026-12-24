# Lark Agent Guide

Unified native Blood household voice & screen instrument (`lark.service` running `larkd`: `pkg/http` `BoundServer` HTTP `:8765` with lock-free `pkg/ratelimit` + pure-Blood `http.HtmlBuf` Braun/TE `/remote` UI, daemon-wide pooled `http.Client.Reactor`, TCP `:8766`, `pkg/bsqlite` v2 with periodic/shutdown WAL checkpointing, `pkg/http` + `pkg/tls` LLM & `lark_web` online lookup + Open-Meteo weather, `pkg/ui` headless board renderer + bundled `Departure Mono` WOFF2 via `adonm/blood-woff` & `rockorager.dev/fibrin` + `adonm/blood-qr` + `pkg/lz4` + `pkg/cache`, pure-Blood `adonm/blood-onnx` Silero VAD / Smart Turn / Parakeet Unified EN 0.6B STT / Gradium Phonon 31M EN TTS, `pkg/schedule`, `pkg/config`, `pkg/log`, single household Delta Chat bot) + ESP-VoCat v1.2 firmware (`v0.36.0`, ESP-IDF 5.5 + native Xtensa LX7 Blood `firmware/blood_fw` + shared `lark_ui`) over wire protocol `v2`.

## Verification Gates

- `./scripts/check.sh` — full gate (shell, Blood workspace `load`/`check`/`lint`/`test` + native builds including pure-Blood `/remote` UI and ONNX parity tests, host C ASan/UBSan, hygiene, `pkg/xml` SVG diagrams).
- `hk check` (`pre-commit`) — fast shifted-left checks (`blood_check`, `blood_lint`, `proto`, `c_host`, `shim_lint`, `shellcheck`, `actionlint`, diagrams).
- `./scripts/check.sh --fast [ref]` — diff-scoped inner loop (never the push gate).

## Host Environment

- ASan/UBSan host C compiler is auto-detected (`CC` -> `gcc` -> `/home/linuxbrew/.linuxbrew/bin/gcc-16` -> `clang`); no manual `CC=` needed.
- `LARK_BLOOD_BIN` / `LARK_REQUIRE_BLOOD=1` — Blood toolchain overrides.
- `LARK_WEATHER_LOCATION` — default household weather city or `"lat,lon"` (default: `Perth`).
- `LARK_FONT_REGULAR` / `LARK_FONT_BOLD` — override board font (defaults to bundled `assets/fonts/DepartureMono-Regular.woff2`; set `dogica` for 8×8 bitmap fallback).

## Deploy & Operations

- `~/.local/share/lark/lark deploy` — build native Blood `larkd` + `lark` CLI, refresh `lark.service`, restart, verify `/health`.
- `~/.local/share/lark/lark status` — verify server health, household voice/weather/DC bot, auth health, local models, stations, and online terminals.
- `~/.local/share/lark/lark auth [login [provider]]` — inspect non-secret LLM provider auth state or sign in via `opencode auth login` (hot-reloaded by `larkd` without restart).
- `~/.local/share/lark/lark stations` & `lark rename <station> <name...>` — list and name room stations.
- `~/.local/share/lark/lark pair` — print the household Delta Chat bot address, pairing link, and scannable terminal QR code.
- `~/.local/share/lark/lark terminals [list|attach <id> <station>|rm <id>]` — manage hardware terminals.
- `./scripts/build.sh` & `./scripts/flash-usb.sh [serial-device]` — build and flash ESP-VoCat firmware.

## Policy & Docs

- Zero-shim policy: enforced by `lark check-repo --shims-only` (no compatibility shims or dead fallbacks).
- Testing matrix & specs: `docs/testing.md`, `docs/protocol.md`, `docs/endpointing.md`
