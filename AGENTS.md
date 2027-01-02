# Lark Agent Guide

Unified native Blood household voice & screen instrument (`lark.service` running `larkd`: 13 capability-fenced Blood crates with zero `unsafe`, `pkg/http` `BoundServer` + `RouterBuilder` HTTP `:8765` with OpenAPI 3.1 + lock-free `pkg/ratelimit` + `bloodstream/pkg/bs_proxy` LAN HLS proxy + `blood-web` (`pkg/web` `View`/`Document`/`IslandHost` + `blood-dom.js` + `blood-canvas2d.js`) + `lark_wasm` 5-tab `/remote` WASM island over JSON API/SSE, daemon-wide pooled `http.Client.Reactor`, TCP `:8766`, 18-table `pkg/bsqlite` WAL v2 with periodic/shutdown WAL checkpointing, `adonm/blood-llm` (`llm`, `llm_auth`, `web_lookup`, `calc`), `adonm/blood-cal` (`date`, `ics`), `adonm/blood-net` (`mdns`, `open_meteo`), native on-device `lark_ui` (`MSG_UI_STATE` + `adonm/blood-qr`), pure-Blood `adonm/blood-stt` (`ears`) Cohere Transcribe 2.0 Nano Q4 STT + `adonm/blood-voice` (`audio_dsp`, `mel`, `vad`, `phonon`) + `adonm/blood-onnx` (`onnx`, `onnx_vk`), `pkg/watch`, `pkg/otel`, `pkg/semver`, `pkg/schedule`, `pkg/config`, `pkg/log`, single household Delta Chat bot) + ESP-VoCat v1.2 firmware (`v0.38.0`, ESP-IDF 5.5 + native Xtensa LX7 Blood `firmware/blood_fw` + shared `lark_ui` via `adonm/blood@61ec1b760`) over wire protocol `v2` (20 messages).

## Verification Gates

- `./blood/bin/lark check` — full gate (`bandage` dead-code/architecture/duplication analysis, 13-crate Blood workspace `load`/`check`/`lint`/`test` + native builds including pure-Blood `/remote` UI and voice pipeline tests, firmware Blood tests + C ABI smoke, `pkg/git` repo hygiene & shim bans, `pkg/xml` SVG diagrams, Bloody docs `bloody check --strict` when installed, and `arbitre` workflow lint when installed).
- `./blood/bin/lark hooks install` — installs native `pre-commit` (`lark check --fast`) and `pre-push` (`lark check`) git hooks into `.git/hooks/` (zero tracked shell scripts).
- `./blood/bin/lark check --fast [ref]` — diff-scoped inner loop (never the push gate).

## Host Environment

- ASan/UBSan host C compiler is auto-detected (`CC` -> `gcc` -> `/home/linuxbrew/.linuxbrew/bin/gcc-16` -> `clang`); no manual `CC=` needed.
- `LARK_BLOOD_BIN` / `LARK_REQUIRE_BLOOD=1` — Blood toolchain overrides.
- `LARK_WEATHER_LOCATION` — default household weather city or `"lat,lon"` (default: `Perth`).
- `LARK_ONNX_VULKAN=0` / `LARK_VULKAN_IGPU=1` — disable optional Vulkan 1.3 GPU compute (`blood-onnx/pkg/onnx_vk` + `bnaga`, auto-enabled on discrete GPUs with silent CPU fallback) or opt in to integrated GPUs.

## Deploy & Operations

- `~/.local/share/lark/lark deploy` — build native Blood `larkd` + `lark` CLI, refresh `lark.service`, restart, verify `/health`.
- `~/.local/share/lark/lark status` — verify server health, household voice/weather/DC bot, auth health, local models, stations, and online terminals.
- `~/.local/share/lark/lark auth [login [provider]]` — inspect non-secret LLM provider auth state or sign in natively via `pkg/http` OAuth device-code / `--key` (hot-reloaded by `larkd` without restart).
- `~/.local/share/lark/lark stations` & `lark rename <station> <name...>` — list and name room stations.
- `~/.local/share/lark/lark pair` — print the household Delta Chat bot address, pairing link, and scannable terminal QR code.
- `~/.local/share/lark/lark remote [peers|pair [name...]|revoke <id>]` — mint a 5-minute P2P remote PWA pairing QR/link (`https://adonm.github.io/lark/remote/#pair=<token>`), list paired browsers, or revoke a device immediately.
- `~/.local/share/lark/lark terminals [list|attach <id> <station>|rm <id>]` — manage hardware terminals.
- `lark fw build` & `lark fw flash [serial-device]` — build and flash ESP-VoCat firmware.

## Policy & Docs

- Zero-shim policy: enforced by `lark check-repo --shims-only` (no compatibility shims or dead fallbacks).
- Docs (Bloody site under `docs/`, preview with `cd docs && bloody dev`, validate with `bloody check --strict`): `ARCHITECTURE.md`, `ROADMAP.md`, `docs/content/blood-alignment.md`, `docs/content/reference/testing.md`, `docs/content/reference/protocol.md`, `docs/content/reference/endpointing.md`.
