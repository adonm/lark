# Lark

Lark is a Braun / Teenage Engineering-inspired household voice & screen
instrument. A single zero-FFI native **Blood** daemon (`larkd`, managed by
`lark.service`) owns the terminal server, local speech pipeline, pure-Blood
board UI layout & `Departure Mono` WOFF2/TTF rasterizer, live Open-Meteo
weather, shared household assistant brain, and household state. ESP-VoCat v1.2
room stations provide the microphone, speaker, touchscreen, and 360 × 360 round
display.

![Lark system map](docs/diagrams/system.svg)

## Hardware

| Board | Display | Power | Notes |
| --- | --- | --- | --- |
| ESP-VoCat v1.2 | 360 × 360 round touch (ST77916 / CST816S) | Battery (BQ27220) | ES7210 mic gain +30 dB, status LED, buttons |

ESP-VoCat speaks wire protocol **v2** over a single TCP connection on port
`:8766` (16 kHz mono microphone and speaker). The host runs a zero-FFI
pure-Blood UI layout & hit-test session per connected station, renders crisp
pixel-grid typography with bundled `Departure Mono` WOFF2 (`adonm/blood-woff` +
`rockorager.dev/fibrin` + `pkg/cache` LRU) to big-endian RGB565 with `pkg/lz4`
dirty-rect compression, and routes taps directly in pure Blood. Fresh VoCats
auto-register as `station-<4hex>` (`Station <4HEX>`) and can be renamed anytime
by voice, `/remote`, or CLI. An unlinked board draws a local fallback face and
dims after 120 seconds; touch wakes it.

## Quick start

### 1. Host

Install Blood (`~/.blood/bin/blood`), Clang 16+, Podman or Docker
(firmware builds only), `ffmpeg`, `curl`, and `uvx` (USB flashing only). Use a
systemd user session.

```sh
(cd blood && unset CC && blood build lark_cli.main -o bin/lark)
./blood/bin/lark setup
```

Setup verifies and installs Silero VAD v6.3, Smart Turn v3.2, NVIDIA Parakeet
Unified EN 0.6B (INT8), and Gradium Phonon 31M EN ONNX models (plus all 16
curated voice profiles), compiles native Blood `larkd` (with built-in
pure-Blood `blood-mail` / `blood-openpgp` Chatmail client and `blood-onnx`
inference engine) and `lark` binaries, and installs and starts unified
`lark.service`.

Speech runs completely locally in-process in pure Blood (`blood-onnx`, zero C /
zero FFI / zero external speech daemons):
- **STT:** NVIDIA Parakeet Unified EN 0.6B (`parakeet_unified_en`, INT8 RNN-T)
  via pure-Blood `lark_onnx.ParakeetEngine`.
- **TTS:** Gradium Phonon 31M EN (`phonon-31m-en`, default household voice
  `edwin`, configurable household-wide via CLI or `/remote`, 16 curated voices)
  via pure-Blood `lark_onnx.PhononEngine` streaming 24 kHz → 16 kHz PCM.

Optional overrides: `LARK_STT_MODEL` (`parakeet_unified_en`), `LARK_STT_LANG`
(`en`), `LARK_TTS_MODEL`, `LARK_TTS_LANG` (`en`),
`LARK_WEATHER_LOCATION` (default `Perth`), `LARK_FONT_REGULAR`,
`LARK_FONT_BOLD` (defaults to bundled `assets/fonts/DepartureMono-Regular.woff2`;
set `dogica` for the built-in 8×8 bitmap fallback). `LARK_REPO_DIR` locates
`agents/lark.md` and bundled assets; `lark.service` sets it.

Rebuild and restart from the checkout with:

```sh
~/.local/share/lark/lark deploy
```

### 2. Firmware config

```sh
cp firmware/sdkconfig.local.example firmware/sdkconfig.local
chmod 600 firmware/sdkconfig.local
```

Set `CONFIG_LARK_WIFI_SSID`, `CONFIG_LARK_WIFI_PASSWORD`, `CONFIG_LARK_URL`
(`lark://<host>:8766`, `http://<host>:8765`, or bare `<host>[:port]`), and
`CONFIG_LARK_TOKEN` (copy `LARK_TOKEN` from `~/.config/lark/lark.env`). Never
commit it or share the resulting binaries.

### 3. Build and flash

```sh
lark fw build
lark fw flash /dev/ttyACM0
lark fw monitor /dev/ttyACM0
```

Builds run the ESP-IDF 5.5 container through Podman or Docker, keep `ccache` in
`~/.cache/lark-ccache`, and write `firmware/build/lark.bin`. When the
experimental `xtensa-esp32s3` Blood compiler (`blood-esp`) and `esp-clang` are
present on the host, `lark fw build` automatically compiles
`firmware/blood_fw` (`lark fw blood`) to a native Xtensa LX7
staticlib (`LARK_BLOOD_FW=1`) for the 60 FPS ticker compositor, 100 Hz audio VU
DSP, and ESP-IDF HAL bridge. An unchanged build prints `up to date`; `--force`
rebuilds.

The board sets its DHCP hostname to its terminal id (`vocat-…`). Check your
router's lease table for the address.

### 4. Update over the network

Push OTA uploads `firmware/build/lark.bin` directly to the device's HTTP `:80`
`/ota/upload` endpoint (gated by `LARK_TOKEN`). Inspect an image version or
verify an OTA slot flip with:

```sh
~/.local/share/lark/lark ota inspect firmware/build/lark.bin
~/.local/share/lark/lark ota verify <ip|host> esp-vocat <before_slot> <version>
```

Firmware marks the new OTA partition valid only after receiving `WELCOME` on
TCP `:8766` (otherwise rolling back after 45 seconds). OTA is push-only; boards
never pull.

### 5. Pair a Delta Chat contact

Lark provisions a single shared household Delta Chat bot (`Lark`). Get the
pairing QR link from the host CLI (or `/remote` → **System**):

```sh
~/.local/share/lark/lark pair
```

Open or scan the link in Delta Chat on your phone. `/help` lists every command.

### 6. Check the install

```sh
./blood/bin/lark check
```

The gate covers the full 8-crate Blood workspace check, lint (zero suppressed
lints in `blood/blood-lint.json`), tests, and native builds, firmware Blood
tests + C ABI smoke verification, `pkg/xml` SVG diagram checks, doc-sync &
external-dep parity checks, tracked-file hygiene, and `arbitre` workflow checks
when installed. `--fast` runs only areas touched by the current diff, and
`./blood/bin/lark hooks install` installs `pre-commit` and `pre-push` git hooks.
See [docs/testing.md](docs/testing.md) and
[docs/operations.md](docs/operations.md).

## Operator commands

Use `~/.local/share/lark/lark` (or `./blood/bin/lark` from the checkout), or put
`~/.local/share/lark` on `PATH`.

| Command | Purpose |
| --- | --- |
| `lark status` | Health, household voice/weather/DC bot, auth, models, stations, and terminals. |
| `lark auth [status\|login [provider]]` | Inspect LLM provider auth health (TTL, refresh state) or run `opencode auth login` (auto hot-reloaded by `larkd`). |
| `lark stations` | List registered room stations. |
| `lark rename <station> <name...>` | Rename a station (e.g. `lark rename station-33d8 Kitchen`). |
| `lark weather [location...]` | Show live weather or geocode & update the household weather location. |
| `lark pair` | Print the household Delta Chat bot address, pairing link, and scannable terminal QR code. |
| `lark terminals [list\|attach <id> <station>\|rm <id>]` | List, reattach (persisted to SQLite), or disconnect & remove hardware terminals. |
| `lark say <station> <text...>` | Speak text aloud on a station. |
| `lark ask [--station <id>] <text...>` | Ask the shared household assistant a question and print its reply. |
| `lark intercom <target\|all> <message>` | Send a zero-LLM room-to-room intercom spoken in the target station's voice. |
| `lark owner <station> <name>` | Set or update a station's primary user name (`owner_name`). |
| `lark voice <voice> \| <station> <voice\|default>` | Set the household default voice or a per-station override. |
| `lark volume <terminal> <0-100>` | Set a hardware terminal's speaker volume. |
| `lark notes [list\|set\|append\|remove\|delete ...]` | Inspect or edit shared household notes (alias: `lark memory`). |
| `lark timers [list\|add [station] <secs> [label]\|cancel <id>]` | Inspect, add, or cancel household timers. |
| `lark models [get\|set ...\|reset]` | Show or hot-swap primary, fallback, and deep models (persisted in SQLite; also overridable via `LARK_MODEL_*`). |
| `lark ota inspect <firmware.bin>` | Read the ESP-IDF app descriptor version from a built firmware binary. |
| `lark ota verify <host> <board> <slot> <ver>` | Verify device OTA slot flip and connection confirmation. |
| `lark tui` | Launch the interactive Blood TUI dashboard (`pkg/tui`). |
| `lark deploy` | Rebuild native Blood `larkd` + `lark`, refresh systemd unit, restart `lark.service`, and verify readiness. |

## Using Lark

### Instrument face, voice, and 3-way intercom

- **Idle face:** room label + status LED at top, large 5× `Departure Mono` clock,
  live active timer countdown (`04:32 · PASTA` in Signal Orange) or keyless
  Open-Meteo weather (`25° CLEAR` + `TUE 23 DEC`), bottom **Call** and **Menu**.
- **Tap to talk:** tap anywhere on the face, wait for the crisp tone, and speak.
  A symmetrical 12-bar audio equalizer updates at ~12 Hz during both listening
  and speaking; tool execution displays live phase readouts (`THINKING`, `WEB`,
  `TIMER`, `NOTE`, `INTERCOM`, `CARD`). Pause to send automatically, or tap
  **Send**, **Cancel**, or **Stop**. See [docs/endpointing.md](docs/endpointing.md).
- **Instrument-first confirmations:** questions get terse 1–2 sentence spoken
  answers; utility actions (timers, notes, volume, rename, intercom) confirm via
  a crisp tap chime and brief structured card without verbose voice chatter.
- **Timer alerts:** when a timer completes, the station switches to a full-face
  Signal Orange alert (`00:00 · PASTA`); tap anywhere to stop audio and dismiss.

**Room-to-room intercom (zero-LLM, spoken in the target station's Phonon voice):**
- **1-tap screen button:** tap **Call** on the idle face (or **Menu → 01 Intercom**),
  pick `All Rooms` or a room/user, and speak.
- **Voice fast-path:** say `"tell <room/name> <message>"`, `"intercom <room> <message>"`,
  `"announce <message>"`, or `"tell everyone <message>"`.
- **Phone remote:** use the **Intercom** card on `/remote`.

**Ultra-minimal 4-item Menu (fits on one screen, zero pagination):**
- **01 Intercom** — page one room or all rooms.
- **02 Timers** — view active countdowns; tap any timer to cancel.
- **03 Volume** — step speaker level (`-` / `+`).
- **04 Stats** — station, primary user, voice, volume, timers, weather, battery, Wi-Fi RSSI.

### Delta Chat

A single household Chatmail bot (`Lark`) serves all verified contacts. All
off-device traffic is text: incoming voice notes are decoded with `ffmpeg` and
transcribed locally with Hex, and replies are sent as text. Lark never sends an
audio attachment.

| Command | Effect |
| --- | --- |
| `/say <words>` | Speak the words aloud across online stations. |
| `/private <words>` | Reply just to the sender; do not speak in any room. |
| `/remote` | Reply with a scoped household phone control link. |
| `/remote off` | Stop the link and revoke its tokens. |
| `/help` | Show the command list. |

### Phone controls (`/remote`)

`/remote` returns one tappable HTTPS link (via OpenTunnel) rendering a pure-Blood
Braun/TE dark-mode mobile UI with four tabs: **Stations** (intercom, live
station status, volume sliders, room rename, primary user, auto-listen toggle,
active timers), **Notes** (shared household notes/lists), **Log** (searchable
in-person + Delta Chat transcript), and **System** (household default voice,
weather location, single-bot Delta Chat pairing QR, LLM model roles, revoke).

A link is scoped to the household and one verified contact. Each `/remote` mints
a new token and invalidates the previous one; `/remote off` revokes it and stops
the tunnel. See [ARCHITECTURE.md](ARCHITECTURE.md#security-and-privacy).

### Agent and models

`lark_llm` streams directly to OpenCode Go, OpenCode Zen, OpenAI, Anthropic, and
Google AI Plan over Blood's pure `pkg/http` + `pkg/tls` client, executing
`lark_state`, `lark_patch`, `lark_web` (fast keyless Exa MCP web search with
Gemini `googleSearch` and Wikipedia REST fallbacks, plus SSRF-safe HTML-to-text
fetch backed by a 10-minute `pkg/cache` LRU), `lark_emit`, `lark_audio`, `lark_display`, and
`lark_led` tools in-process. Default models:
`opencode-go/deepseek-v4.1-flash-fast#max` (primary),
`opencode-go/glm-5.3-fast` (fallback), and
`opencode/gemini-4-neon#high` (deep subagent). `AuthStore` hot-reloads
`opencode.db` / `auth.json` on change, persists refreshed OAuth tokens to
`~/.local/share/lark/auth-cache.json`, and retries once after reload on HTTP
`401`. Switch models anytime with `lark models set`, `/remote` → **System**, or
`LARK_MODEL_*` in `~/.config/lark/lark.env`.

## Where next

- [ARCHITECTURE.md](ARCHITECTURE.md) — runtime map, voice pipeline, wire
  protocol v2, data model, invariants, and security boundaries.
- [docs/README.md](docs/README.md) — documentation index (including experimental
  `hardware/lark-puck/` R&D track).
- [docs/protocol.md](docs/protocol.md) — terminal wire protocol v2 catalogue.
- [docs/endpointing.md](docs/endpointing.md) — endpoint policy and measurements.
- [docs/testing.md](docs/testing.md) — gate phases, `--fast`, and Blood test suites.

Run Lark on a trusted LAN. Device transport and the admin HTTP API are
unencrypted; keep configs and firmware images private.

## License

Lark's source code is [Apache-2.0](LICENSE). See [NOTICE](NOTICE) for
third-party software, font, and model licenses.
