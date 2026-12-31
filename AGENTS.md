# Lark Agent Guide

Unified native Blood household voice & screen instrument (`lark.service` running `larkd`: `pkg/http` `BoundServer` HTTP `:8765` with lock-free `pkg/ratelimit` + blood-web (`pkg/web` `View`/`Document`/`IslandHost` + `blood-dom.js` + `blood-canvas2d.js`) + `lark_wasm` `/remote` WASM island (SSR + in-place hydration, virtual VoCat, calendar bulk paste) over JSON API/SSE, daemon-wide pooled `http.Client.Reactor`, TCP `:8766`, `pkg/bsqlite` v2 with periodic/shutdown WAL checkpointing, `pkg/http` + `pkg/tls` LLM & `lark_web` online lookup + Open-Meteo weather, `lark_pixel` headless board renderer (`pkg/image` + bundled `Departure Mono` WOFF2 via `adonm/blood-woff` & `rockorager.dev/fibrin` + `adonm/blood-qr` + `pkg/lz4` + `pkg/cache`), pure-Blood `adonm/blood-onnx` Silero VAD / Smart Turn / Parakeet Unified EN 0.6B STT / Gradium Phonon 31M EN TTS, `pkg/watch`, `pkg/otel`, `pkg/semver`, `pkg/schedule`, `pkg/config`, `pkg/log`, single household Delta Chat bot) + ESP-VoCat v1.2 firmware (`v0.38.0`, ESP-IDF 5.5 + native Xtensa LX7 Blood `firmware/blood_fw` + shared `lark_ui`) over wire protocol `v2`.

## Verification Gates

- `./blood/bin/lark check` — full gate (`bandage` dead-code/architecture/duplication analysis, 15-crate Blood workspace `load`/`check`/`lint`/`test` + native builds including pure-Blood `/remote` UI and ONNX parity tests, firmware Blood tests + C ABI smoke, `pkg/git` repo hygiene & shim bans, `pkg/xml` SVG diagrams, Bloody docs `bloody check --strict` when installed, and `arbitre` workflow lint when installed).
- `./blood/bin/lark hooks install` — installs native `pre-commit` (`lark check --fast`) and `pre-push` (`lark check`) git hooks into `.git/hooks/` (zero tracked shell scripts).
- `./blood/bin/lark check --fast [ref]` — diff-scoped inner loop (never the push gate).

## Host Environment

- ASan/UBSan host C compiler is auto-detected (`CC` -> `gcc` -> `/home/linuxbrew/.linuxbrew/bin/gcc-16` -> `clang`); no manual `CC=` needed.
- `LARK_BLOOD_BIN` / `LARK_REQUIRE_BLOOD=1` — Blood toolchain overrides.
- `LARK_WEATHER_LOCATION` — default household weather city or `"lat,lon"` (default: `Perth`).
- `LARK_FONT_REGULAR` / `LARK_FONT_BOLD` — override board font (defaults to bundled `assets/fonts/DepartureMono-Regular.woff2`; set `dogica` for 8×8 bitmap fallback).
- `LARK_ONNX_VULKAN=0` / `LARK_VULKAN_IGPU=1` — disable optional Vulkan 1.3 GPU compute (`lark_vk` + `bnaga`, auto-enabled on discrete GPUs with silent CPU fallback) or opt in to integrated GPUs.

## Deploy & Operations

- `~/.local/share/lark/lark deploy` — build native Blood `larkd` + `lark` CLI, refresh `lark.service`, restart, verify `/health`.
- `~/.local/share/lark/lark status` — verify server health, household voice/weather/DC bot, auth health, local models, stations, and online terminals.
- `~/.local/share/lark/lark auth [login [provider]]` — inspect non-secret LLM provider auth state or sign in natively via `pkg/http` OAuth device-code / `--key` (hot-reloaded by `larkd` without restart).
- `~/.local/share/lark/lark stations` & `lark rename <station> <name...>` — list and name room stations.
- `~/.local/share/lark/lark pair` — print the household Delta Chat bot address, pairing link, and scannable terminal QR code.
- `~/.local/share/lark/lark terminals [list|attach <id> <station>|rm <id>]` — manage hardware terminals.
- `lark fw build` & `lark fw flash [serial-device]` — build and flash ESP-VoCat firmware.

## Policy & Docs

- Zero-shim policy: enforced by `lark check-repo --shims-only` (no compatibility shims or dead fallbacks).
- Docs (Bloody site under `docs/`, preview with `cd docs && bloody dev`, validate with `bloody check --strict`): `ARCHITECTURE.md`, `ROADMAP.md`, `docs/content/blood-alignment.md`, `docs/content/reference/testing.md`, `docs/content/reference/protocol.md`, `docs/content/reference/endpointing.md`.
