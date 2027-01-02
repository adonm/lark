# Lark

Lark is a Braun / Teenage Engineering-inspired household voice & screen
instrument. One native **Blood** daemon (`larkd`) owns every room station,
runs speech recognition and synthesis 100% locally in-process, casts TV/YouTube
media and streams podcasts & audiobooks, and talks to round 360 × 360
**ESP-VoCat v1.2** touchscreens over a single LAN TCP connection.

![Lark round voice and screen instruments](docs/public/diagrams/lark-hero.jpg)

## Why Lark

- **100% local speech, zero external daemons.** Silero VAD v6.3, Smart Turn
  v3.2, Cohere Transcribe 2.0 Nano Q4 (`blood-stt`), and Gradium Phonon 31M EN
  (streaming TTS with 32-tap Blackman-sinc resampling) all run inside `larkd`
  via pure-Blood `blood-onnx` (~915 MB steady RAM, ~43 ms TTS time-to-first-audio),
  with optional Vulkan 1.3 GPU acceleration (`blood-onnx/pkg/onnx_vk` + `bnaga`).
- **One native Blood binary.** `ldd larkd` links only `libc` and `libm`
  (optional runtime `dlopen("libvulkan.so.1")` in `blood-onnx/pkg/onnx_vk`) and runs the TCP
  terminal server, shared `lark_ui` state engine, 18-table SQLite WAL v2 store,
  direct TLS LLM streaming, unified playback queue & cross-device handoff,
  `bloodstream` casting & `bs_proxy` HLS proxy, pure-Blood podcast/audiobook
  listening & local audiobook library, Open-Meteo weather, timers, calendar,
  routines, Delta Chat bot, and `/remote` web UI in one process.
- **Instrument-first room faces.** ESP-VoCat v1.2 renders the Braun/TE face
  locally at 60 FPS (`lark_ui` compiled to Xtensa LX7 Blood) from ~250 B
  `UI_STATE` updates — instant touch highlights, 100 Hz audio VU bars, full-face
  Signal Orange timer alerts, and offline clock fallback.
- **Zero-LLM fast paths & 3-way intercom.** Time, date, weather, timers, volume,
  and room-to-room intercom execute locally without calling an LLM.
- **Private phone control.** One household Delta Chat bot serves verified
  contacts (text-only replies; voice notes transcribe locally and discard) and
  mints revocable `/remote` HTTPS links.

## How it fits together

![Lark system map](docs/public/diagrams/system.svg)

Fresh ESP-VoCat boards connect over TCP `:8766` (wire protocol **v2**),
auto-register as `station-<4hex>`, and can be renamed anytime by voice,
`/remote`, or CLI. Unlinked boards draw an offline clock face and dim after
120 s (touch wakes).

## Quick start

### 1. Install the host (`larkd`)

Requires **Blood** (`~/.blood/bin/blood`), Clang 16+, and a
systemd user session. Podman/Docker and `uvx` are only needed for building and
USB-flashing firmware.

```sh
(cd blood && unset CC && blood build lark_cli.main -o bin/lark)
./blood/bin/lark setup
```

`lark setup` downloads and SHA-256-verifies all 4 ONNX speech models (plus 16
Phonon voices), builds native `larkd` and `lark`, and starts `lark.service`.
Rebuild and restart anytime with:

```sh
~/.local/share/lark/lark deploy
```

<details>
<summary>Optional environment overrides (<code>~/.config/lark/lark.env</code>)</summary>

| Variable | Default | Purpose |
| --- | --- | --- |
| `LARK_WEATHER_LOCATION` | `Perth` | Household weather city or `"lat,lon"`. |
| `LARK_STT_MODEL` / `LARK_STT_LANG` | `cohere-transcribe-2.0-nano-q4` / `en` | In-process `blood-stt` STT configuration. |
| `LARK_TTS_MODEL` / `LARK_TTS_LANG` | `phonon-31m-en` / `en` | In-process Phonon TTS configuration (default voice `edwin`). |
| `LARK_MODEL_PRIMARY` / `FALLBACK` / `DEEP` | See [Models](#models) | Override LLM model roles (also hot-swappable via `lark models set`). |
| `LARK_REPO_DIR` | Set by `lark.service` | Locates `agents/lark.md` and bundled assets. |

</details>

### 2. Configure and flash an ESP-VoCat v1.2

```sh
cp firmware/sdkconfig.local.example firmware/sdkconfig.local
chmod 600 firmware/sdkconfig.local
```

Set `CONFIG_LARK_WIFI_SSID`, `CONFIG_LARK_WIFI_PASSWORD`, `CONFIG_LARK_URL`
(`lark://<host>:8766` or bare `<host>`), and `CONFIG_LARK_TOKEN` (from
`~/.config/lark/lark.env`). Keep `sdkconfig.local` and built images private.

```sh
lark fw build
lark fw bench
lark fw flash /dev/ttyACM0
lark fw monitor /dev/ttyACM0
```

`lark fw build` runs ESP-IDF 5.5 in Podman/Docker (with `ccache` in
`~/.cache/lark-ccache`) and compiles `firmware/blood_fw` to Xtensa LX7 Blood
automatically when `blood-esp` and `esp-clang` are present. Use `--force` to
rebuild unconditionally.

### 3. Push OTA updates

OTA is push-only over device HTTP `:80` (`/ota/upload`, gated by `LARK_TOKEN`).
Firmware commits the new partition only after completing `WELCOME` on TCP
`:8766`; otherwise it rolls back automatically after 45 seconds.

```sh
~/.local/share/lark/lark ota inspect firmware/build/lark.bin
~/.local/share/lark/lark ota verify <ip|host> esp-vocat <before_slot> <version>
```

### 4. Pair your phone (Delta Chat + `/remote`)

```sh
~/.local/share/lark/lark pair
```

Scan or open the QR link in **Delta Chat** to become a verified household
contact. Send `/help` to list commands or `/remote` for a scoped HTTPS control
link.

### 5. Run the verification gate

```sh
./blood/bin/lark check
./blood/bin/lark hooks install
```

Runs `bandage`, the full **13-crate** Blood check/lint/test/build suite (zero lint advice),
firmware tests + C ABI smoke, repo hygiene & doc-sync, SVG diagram validation,
in-repo Bloody docs validation (`bloody check --strict` when installed), and
`arbitre` workflow lint when installed. See
[Testing & Verification](docs/content/reference/testing.md).

## Using Lark

### On the room station

- **Idle face:** room name + status LED, large `Departure Mono` clock, active
  timer countdown (`04:32 · PASTA` in Signal Orange) or live Open-Meteo weather,
  and bottom **Call** / **Menu** buttons.
- **Tap to talk:** tap anywhere on the face, wait for the chime, and speak.
  Pause to send automatically (gated by Silero VAD + Smart Turn), or tap
  **Send**, **Cancel**, or **Stop**. See [Endpointing](docs/content/reference/endpointing.md).
- **Quiet confirmations:** questions get terse 1–2 sentence spoken replies;
  utility actions (timers, notes, volume, rename, intercom) confirm with a crisp
  chime and structured card.
- **4-item Menu (no pagination):** `01 Intercom`, `02 Timers` (tap to cancel),
  `03 Volume`, `04 Stats`.
- **3-way intercom (zero-LLM):** tap **Call** on the face, say
  `"tell <room/name> <message>"` or `"announce <message>"`, or use `/remote`.

### From Delta Chat & `/remote`

All off-device traffic stays text-only: incoming voice notes are decoded
100% locally in pure Blood (`lark_media`/`smear` WAV/MP4/MKV/Ogg/AAC/Opus/Vorbis/MP3/FLAC/AC-3/DTS + polyphase resampling), transcribed
locally with **`blood-stt`**, and discarded. Lark never sends audio attachments.

| Command | Effect |
| --- | --- |
| `/say <words>` | Speak the words aloud across online stations. |
| `/private <words>` | Reply only to the sender; stay silent in rooms. |
| `/remote` | Mint a 5-minute single-use P2P pairing link for the hosted remote PWA. |
| `/remote off` | Revoke your paired remote devices and local tokens. |
| `/help` | List available commands. |

The `/remote` mobile UI is a **blood-web** island (server-rendered
`web.View`/`web.Document`, hydrated in place from a zero-import WASM module via
`blood-dom.js` + `blood-canvas2d.js`) with **six tabs** — **Stations** (virtual
VoCat dial/voice, intercom, volume, rename, timers), **Calendar** (upcoming
schedule, recurrence, bulk-paste editor), **Notes**, **Log** (in-person + your
own Delta Chat history), **Media** (multi-debrid sources, LAN TV discovery,
AirPlay PIN pairing, YouTube login/feeds, casting, podcast/audiobook listening,
and playback history), and **System** (weather location, pairing QR, provider
auth, latency waterfall, revoke).

### Models

`lark_llm` streams directly over Blood's pure `pkg/http` + `pkg/tls` client to
OpenCode Go/Zen, OpenAI, Anthropic, and Google AI Plan with **11 in-process
tools** (`lark_state`, `lark_patch`, `lark_web`, `lark_emit`, `lark_audio`,
`lark_display`, `lark_led`, `lark_calc`, `lark_run`, `lark_media`,
`lark_listen`). `AuthStore` hot-reloads credentials without restarting
`larkd`.

| Role | Default |
| --- | --- |
| Primary (`lark`) | `opencode-go/deepseek-v4.1-flash-fast#max` |
| Fallback | `opencode-go/glm-5.3-fast` |
| Deep subagent (`deep`) | `opencode/gemini-4-neon#high` |

## Operator commands

Use `~/.local/share/lark/lark` (or `./blood/bin/lark` from the checkout).

| Command | Purpose |
| --- | --- |
| `lark status` | Health, household voice/weather/DC bot, auth, models, stations, and terminals. |
| `lark auth [status\|login [provider]]` | Inspect LLM provider auth health or sign in natively via `pkg/http` OAuth / `--key` (auto hot-reloaded). |
| `lark stations` | List registered room stations. |
| `lark rename <station> <name...>` | Rename a station (e.g. `lark rename station-33d8 Kitchen`). |
| `lark weather [location...]` | Show live weather or geocode and update the household weather location. |
| `lark pair` | Print the household Delta Chat bot address, pairing link, and terminal QR code. |
| `lark terminals [list\|attach <id> <station>\|rm <id>]` | List, reattach, or disconnect and remove hardware terminals. |
| `lark say <station> <text...>` | Speak text aloud on a station. |
| `lark ask [--station <id>] <text...>` | Ask the shared household assistant a question and print its reply. |
| `lark intercom <target\|all> <message>` | Send a zero-LLM room-to-room intercom spoken in the target station's voice. |
| `lark owner <station> <name>` | Set or update a station's primary user name (`owner_name`). |
| `lark voice <voice> \| <station> <voice\|default>` | Set the household default voice or a per-station override. |
| `lark volume <terminal> <0-100>` | Set a hardware terminal's speaker volume. |
| `lark notes [list\|set\|append\|remove\|delete ...]` | Inspect or edit shared household notes (alias: `lark memory`). |
| `lark timers [list\|add [station] <secs> [label]\|cancel <id>]` | Inspect, add, or cancel household timers. |
| `lark models [get\|set ...\|reset]` | Show or hot-swap primary, fallback, and deep models. |
| `lark ota inspect <firmware.bin>` | Read the ESP-IDF app descriptor version from a built firmware binary. |
| `lark ota verify <host> <board> <slot> <ver>` | Verify device OTA slot flip and `WELCOME` confirmation. |
| `lark ota push [--bin <fw.bin>] [--all \| <ip...>]` | Upload & verify firmware OTA across the VoCat fleet. |
| `lark eval` | Run deterministic DSP, protocol, asset, and live latency eval suite. |
| `lark tui` | Launch the interactive Blood TUI dashboard (`pkg/tui`). |
| `lark deploy` | Rebuild native Blood `larkd` + `lark` + `vocat.wasm`, refresh systemd unit, restart, and verify `/health`. |

## Documentation

In-repo docs under `docs/` are built with **[Bloody](https://bloodydocs.com/)**
(a zero-Node static docs generator written in Blood):

```sh
cd docs
bloody dev            # live preview at http://localhost:3000
bloody check --strict # validate links, images, components, and config
bloody build          # write static site + search + llms.txt to docs/out/
```

- [ARCHITECTURE.md](ARCHITECTURE.md) — 13-crate workspace (0 `unsafe`), capability fences, voice pipeline, unified media/listening, 20-message wire v2, 18-table data model, and invariants.
- [ROADMAP.md](ROADMAP.md) — active Blood-native hardening roadmap (Phases B1–B6) and completed milestones (Phases 1–5, M0–M4, R0–R5).
- [docs/content/blood-alignment.md](docs/content/blood-alignment.md) — measured Blood `0.0.28` alignment scorecard, package map, FFI fences, lint discipline, and next-frontier targets.
- [docs/content/media-and-listening.md](docs/content/media-and-listening.md) — unified playback/queue/handoff, `bloodstream`/`bs_proxy` HLS remuxing, local audiobook library, and deploy auto-resume.
- [docs/content/reference/operations.md](docs/content/reference/operations.md) — onboarding, push OTA, `pkg/metrics`, debug audio ring, and triage.
- [docs/content/reference/endpointing.md](docs/content/reference/endpointing.md) — VAD, Smart Turn policy, and tap-to-talk flow.
- [docs/content/reference/protocol.md](docs/content/reference/protocol.md) — terminal wire protocol v2 specification (20 messages).
- [docs/content/reference/testing.md](docs/content/reference/testing.md) — check gate, `--fast`, benchmarks, and Blood test suites.
- [docs/content/reference/hardware.md](docs/content/reference/hardware.md) — ESP-VoCat v1.2 and experimental Lark KALLSUP Rev K hardware.

> Run Lark on a trusted LAN. Device transport (`:8766`) and the admin HTTP API
> (`:8765`) are unencrypted; keep configs and firmware images private.

## License

Lark's source code is [Apache-2.0](LICENSE). See [NOTICE](NOTICE) for
third-party software, font, and model licenses.
