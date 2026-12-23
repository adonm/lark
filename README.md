# Lark

Lark is a tap-to-talk companion for a child's room. A single native **Blood**
daemon (`larkd`, run by `lark.service`) owns the terminal server, local speech
pipeline, headless `pkg/ui` board UI & pixel-art rasterizer, conversation
engine, and household state; ESP32-S3 terminals provide the microphone, speaker,
touchscreen, and display. Companions keep memories, run timers and soundscapes,
pass instant room-to-room intercoms, exchange Delta Chat messages, and can be
controlled from a phone.

![Lark system map](docs/diagrams/system.svg)

## Hardware

| Board | Display | Power | Notes |
| --- | --- | --- | --- |
| ESP-VoCat v1.2 | 360 × 360 round touch | Battery | `BOARD=vocat` (default), ES7210 mic gain +30 dB |
| ESP32-S3-BOX-3 | 320 × 240 rectangular touch | USB | `BOARD=box3`, no battery gauge, ES7210 mic gain +24 dB |

Both boards are ESP32-S3 with a 16 kHz mono microphone and speaker, speaking
wire protocol **v2** over a single TCP connection on port `:8766`. The host
runs a headless `pkg/ui` scene per connected board (`120 × 120 @ 3x` on VoCat,
`160 × 120 @ 2x` on BOX-3), software-rasterizes to big-endian RGB565 with LZ4
dirty-rect compression, and routes board taps directly through `pkg/ui`. An
unlinked board draws a local fallback face and dims after 120 seconds; touch
wakes it.

## Quick start

### 1. Host

Install Blood (`~/.blood/bin/blood`), Clang 16+, Python 3, Podman or Docker
(firmware builds only), `ffmpeg`, `curl`, and `uvx` (USB flashing only). Use a
systemd user session.

```sh
./scripts/setup-host.sh
```

Setup verifies and installs Silero VAD v6.3 and Smart Turn v3.2 FP32 ONNX
models, downloads `deltachat-rpc-server`, compiles native Blood `larkd` and
`lark` binaries, and installs and starts unified `lark.service`.

Speech runs completely locally on the host:
- **STT:** Hex (`hex service --embedded`, default model `parakeet_unified_en`),
  installed via `curl -fsSL https://anoma.ly/hex/install-linux.sh | sh` (or set
  `LARK_HEX_BIN`).
- **TTS:** Gradium Phonon (`ptts-openai-server`, default `phonon-31m-en` Q8 on
  CPU, default voice `juniper`, storytelling voice `sterling`, 10 curated voices),
  installed into `~/.local/share/lark/bin/ptts-openai-server` (or set
  `LARK_PHONON_BIN` / `LARK_PHONON_URL`).

Optional overrides: `LARK_HEX_BIN`, `LARK_STT_MODEL` (`parakeet_unified_en`),
`LARK_STT_LANG` (`en`), `LARK_PHONON_BIN`, `LARK_PHONON_URL`,
`LARK_PHONON_QUANT` (`q8_0`), `LARK_TTS_MODEL`, `LARK_TTS_LANG` (`en`),
`LARK_ORT_LIB`, `LARK_FONT_REGULAR`, `LARK_FONT_BOLD` (pure-Blood TrueType
`.ttf` font paths; set `dogica` for the built-in 8×8 bitmap fallback).
`LARK_REPO_DIR` locates the agent prompt and remote assets when the checkout
moves; `lark.service` sets it.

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
`CONFIG_LARK_TOKEN` (copy `LARK_TOKEN` from `~/.config/lark/lark.env`). Both
board builds read the same file. Never commit it or share the resulting
binaries.

### 3. Build and flash

```sh
./scripts/build.sh vocat
./scripts/flash-usb.sh /dev/ttyACM0
./scripts/monitor.sh /dev/ttyACM0
```

BOX-3:

```sh
./scripts/build.sh box3
BOARD=box3 ./scripts/flash-usb.sh /dev/ttyACM0
```

Builds run the ESP-IDF 5.5 container through Podman or Docker, keep `ccache` in
`~/.cache/lark-ccache`, and write `firmware/build/` or `firmware/build-box3/`.
An unchanged board prints `up to date`; `--force` rebuilds.

The board sets its DHCP hostname to its terminal id (`vocat-…` or `box3-…`).
Check your router's lease table for the address.

### 4. Update over the network

```sh
~/.local/share/lark/lark ota <ip|host>
BOARD=box3 ~/.local/share/lark/lark ota <ip|host>
```

`--no-build` reuses the current image and `--board box3` selects the board.
The command refuses a board mismatch, uploads the image, and waits for the
device to boot the new version on the other OTA partition and reconnect. OTA is
push-only; boards never pull.

### 5. Pair a contact

On the companion: **Menu → Pair**. Scan the QR code with Delta Chat on the
phone. The QR is the only pairing path; there is no host-side pairing form.
`/help` lists every command.

### 6. Check the install

```sh
./scripts/check.sh
```

The gate covers shell checks, the full 12-crate Blood workspace check and test
suite (including wire protocol, `pkg/ui` board layout & touch routing, `bsqlite`
stateful verification, DSP, HTTP/SSE, and end-to-end daemon tests), web remote
syntax checks, Python setup tests, host C tests for both boards under
ASan/UBSan, diagram hygiene, and tracked-file hygiene. `--remote-ui` adds the
headless-Chromium remote-page tests. `--fast` runs only areas touched by the
current diff. See [docs/testing.md](docs/testing.md).

## Operator commands

Use `~/.local/share/lark/lark`, or put that directory on `PATH`.

| Command | Purpose |
| --- | --- |
| `lark status` | Health, model states, library plan, companions (with owners), and terminals. |
| `lark doctor` | HTTP API, local speech & ONNX model states, Delta Chat readiness, and orphaned accounts. Exits non-zero on failure. |
| `lark owner <companion> <name>` | Set or update a companion's primary user name (`owner_name`). |
| `lark intercom <target\|all> <message>` | Send a zero-LLM room-to-room intercom spoken in the target companion's voice. |
| `lark models [set ...\|reset]` | Show or hot-swap primary, fallback, and deep companion models (persisted in SQLite; also overridable via `LARK_MODEL_*`). |
| `lark deploy` | Rebuild native Blood `larkd` + `lark`, refresh systemd unit, restart `lark.service`, and verify readiness. |
| `lark ota <ip\|host>` | Build and push firmware; `--no-build`, `--board box3`. |
| `lark tunnels [stop <companion>]` | List or stop saved `/remote` tunnels. |
| `lark capture <companion> [seconds]` | Record the voice-owner mic to a local 16 kHz WAV. |
| `lark library [--plan\|--status]` | Show the disk-aware library plan. |
| `lark library --download --build` | Download and build offline FTS5 library packs. |
| `lark companions [add <name> <form>\|rm <id>]` | List or edit companions. |
| `lark terminals [attach\|detach\|rm]` | List or edit terminals. |

Captures live under `~/.local/share/lark/debug/` (directory `0700`, files
`0600`) and are pruned after 14 days or 1 GiB. They stay on disk and are never
used as fixtures; only the host or a scoped `/remote` link holder can play,
delete, or transcribe them with local Hex STT.

## Using Lark

### Voice, touch, and 3-way intercom

Tap the face, wait for the tone, and speak. Pause to send automatically, or tap
**Send** to finish early, **Cancel** to discard, and **Stop** to interrupt a
reply. The host owns endpointing: it keeps the mic open through thinking pauses
and commits on gated silence. See [docs/endpointing.md](docs/endpointing.md).

**Room-to-room intercom (zero-LLM, spoken in the target companion's Phonon voice):**
- **1-tap screen button:** tap **Call** on the Home screen (or **Menu → Intercom**),
  pick `"All rooms"` or `"<Owner> (<Companion>)"`, and speak.
- **Voice fast-path:** say `"tell <name> <message>"`, `"intercom <name> <message>"`,
  `"announce <message>"`, or `"tell everyone <message>"`.
- **Phone remote:** use the **Intercom** card on `/remote`.

**Primary user (`owner_name`):** each companion stores its primary user's name
(set by voice, `/remote`, or `lark owner <companion> <name>`). The companion
assumes in-person speech is from its primary user unless someone else introduces
themselves, and uses the name as an intercom target.

Tap **Menu**:

- **Intercom** picks a room or `"All rooms"` to page.
- **Memories** lists saved memories.
- **Voice** pages through ten curated Phonon voices and previews each on the device.
- **Volume**, **Pair**, **Unpair**, and **Stats**.

**Stats** shows the companion, primary user, voice, board, firmware, volume,
timers, battery, and Wi-Fi signal. `GET /api/diagnostics` returns live router
state, and firmware reports CPU, heap, RSSI, battery, and uptime every 5 seconds
(15 seconds while the panel sleeps).

### Delta Chat

Each companion has its own Chatmail account and talks to verified contacts. All
off-device traffic is text: incoming voice notes are decoded with `ffmpeg` and
transcribed locally with Hex, and replies are sent as text. Lark never sends an
audio attachment.

| Command | Effect |
| --- | --- |
| `/say <words>` | Speak the words aloud exactly. |
| `/private <words>` | Reply just to the sender; do not speak in the room. |
| `/remote` | Reply with a scoped phone control link. |
| `/remote off` | Stop the link and revoke its tokens. |
| `/help` | Show the command list. |

### Phone controls

`/remote` returns one tappable link. It opens a phone-first page over an
OpenTunnel HTTPS subdomain with four tabs: **Status** (live state, **Say**,
1-tap **Intercom**, per-terminal volume, active timers, household overview),
**Memories**, **History**, and **Settings** (primary user name, voice preview,
model switcher, and Diagnostics for opt-in 15/30/60-second room captures with
playback and local transcription). It installs to a home screen with the
companion's name and portrait.

A link is scoped to one companion and one Delta Chat contact. Each `/remote`
mints a new token and invalidates the previous one; `/remote off` revokes it and
stops the tunnel. See [ARCHITECTURE.md](ARCHITECTURE.md#security-and-privacy).

### Agent and models

`lark_llm` streams directly to OpenCode Go, OpenCode Zen, OpenAI, Anthropic, and
Google AI Plan over Blood's pure `pkg/http` + `pkg/tls` client, executing
`lark_state`, `lark_patch`, `lark_library`, `lark_emit`, `lark_audio`, and
`lark_board` tools in-process. The default companion model is
`opencode-go/deepseek-v4.1-flash-fast#max`, with one fallback retry on
`opencode-go/claude-haiku-5-5` and a `deep` subagent on
`google-ai-plan/gemini-4-hydrogen#high`. Switch models anytime with
`lark models set primary <provider/model[#variant]>`, the `/remote` Settings
tab, or `LARK_MODEL_PRIMARY` / `LARK_MODEL_FALLBACK` / `LARK_MODEL_DEEP` in
`~/.config/lark/lark.env`.

## Where next

- [ARCHITECTURE.md](ARCHITECTURE.md) — runtime map, voice pipeline, wire
  protocol v2, data model, invariants, and security boundaries.
- [docs/README.md](docs/README.md) — documentation index.
- [docs/protocol.md](docs/protocol.md) — terminal wire protocol v2 catalogue.
- [docs/endpointing.md](docs/endpointing.md) — endpoint policy and measurements.
- [docs/testing.md](docs/testing.md) — gate phases, `--fast`, and Blood test suites.

Run Lark on a trusted LAN. Device transport and the admin HTTP API are
unencrypted; keep configs and firmware images private.

## License

Lark's source code is [Apache-2.0](LICENSE). See [NOTICE](NOTICE) for
third-party software and model licenses.
