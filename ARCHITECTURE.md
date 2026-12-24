# Architecture

Lark runs as **one zero-FFI native Blood daemon (`larkd`, managed by
`lark.service`)** on a Linux host (`ldd larkd` links only `libc` and `libm`),
owning room stations, hardware terminals, local speech models, endpointing,
pure-Blood Braun/Teenage Engineering board UI layout & `Departure Mono`
WOFF2/TTF rasterization, live Open-Meteo weather, pure-Blood SQLite
(`pkg/bsqlite`), pure-Blood HTTPS/TLS LLM streaming (`pkg/http` + `pkg/tls`), a
single household Delta Chat bot, HTTP & SSE, timers, intercom, and remote
controls. ESP32-S3 terminals connect over a single TCP port (`:8766`) speaking
wire protocol **v2**.

## Process and code map

**`lark.service` (`larkd`) — unified native Blood host (8-crate capability-fenced workspace, `toolchain: "0.0.22"`).**
- **Pure compute & storage crates (`blood/crates/lark_{proto,dsp,pixel,ui,onnx,db}`):**
  Zero-cap wire protocol v2 codec (`lark_proto`), audio DSP/resampling/voices
  (`lark_dsp`), shared native Braun/TE 360 × 360 round instrument UI engine &
  baked 11 px `Departure Mono` bitmap atlas compiled for both host hit-testing
  and ESP32-S3 Xtensa LX7 rendering (`lark_ui`), pure-Blood WOFF2/TTF +
  monochrome emoji shaper (`lark_pixel`), pure-Blood `adonm/blood-onnx`
  Silero VAD v6.3, Smart Turn v3.2, Parakeet Unified EN 0.6B STT, & Gradium
  Phonon 31M EN TTS inference (`lark_onnx`, zero C / zero FFI),
  and the isolated `[.Clock, .Fs, .Stdio]` household SQLite WAL database
  (`lark_db`, `pkg/bsqlite` schema v2 with periodic/shutdown WAL checkpointing).
- **Zero-FFI server binary (`blood/crates/lark_server/src/{edge,llm,core,http,daemon}/`):**
  Single zero-FFI daemon crate (`entry: "lark_daemon.main"`) combining the
  concurrent TCP `:8766` terminal server (`src/edge/`, in-process Parakeet STT
  & Phonon TTS,
  bundled `Departure Mono` WOFF2 + monochrome emoji loader, hardware 60 FPS
  ticker/VU overlays, 15-min opt-in RAM debug audio ring), direct SSE LLM &
  `lark_web` client (`src/llm/`, `pkg/http` + `pkg/tls`, Exa MCP primary +
  Gemini `googleSearch` & Wikipedia fallbacks, live auth hot-reload), household
  router/timers/weather/intercom/Delta Chat/OpenTunnel (`src/core/`,
  `pkg/metrics`), HTTP `:8765` admin API & pure-Blood `http.HtmlBuf` `/remote`
  UI (`src/http/`, `pkg/ratelimit`), and structured task orchestrator
  (`src/daemon/`, `pkg/config`, `pkg/log`, `pkg/schedule`).
- **Operator CLI & TUI (`blood/crates/lark_cli/`):**
  Isolates `pkg/tui` (`allow_ffi: true` for termios) away from `larkd`, adding
  `adonm/blood-qr` terminal QR pairing, `pkg/xml` SVG validation, native
  `setup` / `deploy` / `auth login`, and `check-repo` hygiene/doc-sync/dep-parity.

**Firmware (`firmware/`).** ESP-IDF 5.5 + native Xtensa LX7 Blood (`v0.32.0`)
for ESP-VoCat v1.2 (360 × 360 round ST77916 display, CST816S touch, BQ27220
battery gauge, status LED, and buttons). Captures 16 kHz mono PCM (ES7210 mic
gain +30 dB) into an ordered PSRAM SPSC ring drained FIFO over TCP, plays 16 kHz
mono PCM, renders the full Braun/TE instrument UI locally via the shared
`lark_ui` Blood crate (`MSG_UI_STATE` ~250–600 B state deltas, 1 Hz local clock
& timer countdowns, 60 FPS UTF-8 ticker scrolling, 100 Hz audio-synced VU bars,
0 ms local touch press highlights, and full offline Braun/TE clock face),
self-heals dropped DHCP/Wi-Fi links (`STA_LOST_IP` reconnect + 2 min Wi-Fi
cycle / 5 min reboot watchdog), reports telemetry and sensors, and accepts
pushed HTTP OTA with 45 s rollback confirmation.

| Path | Contents |
| --- | --- |
| `blood/crates/lark_proto/` | Zero-cap wire protocol v2 codec (`0x4C` envelope, 23 message types including `MSG_UI_STATE`, LZ4 frame packing). |
| `blood/crates/lark_dsp/` | Zero-cap polyphase Blackman-sinc resampler, adaptive room floor, speech chunking, chime/tune/ambient synth, Phonon voice catalog. |
| `blood/crates/lark_ui/` | Zero-cap shared Braun/TE 360 × 360 round instrument UI engine & baked 11 px `Departure Mono` atlas (`state.blood`, `font_atlas.blood`, `draw.blood`, `render.blood`) compiled for both host hit-testing and native Xtensa LX7 on-device rendering. |
| `blood/crates/lark_pixel/` | Zero-cap pure-Blood WOFF/TTF/CFF/glyf parser, `fibrin` shaper & analytical rasterizer (`ttf.blood`, `ttf_{glyf,cff,raster}.blood`, `adonm/blood-woff`, `pkg/cache` LRU), monochrome emoji fallback, pure-Blood `UiView` Braun/TE `BoardUiSession`, RGB565-BE software rasterizer, `adonm/blood-qr` QR rendering, `pkg/lz4` frame compression. |
| `blood/crates/lark_onnx/` | Pure-Blood Silero VAD v6.3, Smart Turn v3.2, Parakeet Unified EN 0.6B INT8 STT, and Gradium Phonon 31M EN streaming TTS engines backed by `adonm/blood-onnx` (`pkg/proto` + `pkg/blas`, zero C / zero FFI). |
| `blood/crates/lark_db/` | Storage-only (`[.Clock, .Fs, .Stdio]`) pure-Blood `pkg/bsqlite` WAL household database v2 (`stations`, `terminals`, `terminal_prefs`, `sessions`, `messages`, versioned `memory`, `timers`, `meta`). |
| `blood/crates/lark_server/` | Zero-FFI `larkd` server binary (`entry: "lark_daemon.main"`) organized by subsystem namespaces: `src/edge/` (TCP `:8766`, in-process Parakeet STT & Phonon TTS, fonts, hardware ticker/VU overlays, debug audio ring), `src/llm/` (SSE LLM client, `AuthStore`, `lark_web`, 7 native tools), `src/core/` (router, `pkg/metrics`, fast-paths, weather, timers, board UI FSM, Delta Chat, OpenTunnel), `src/http/` (`BoundServer` `:8765`, `pkg/ratelimit`, pure-Blood `/remote` UI, SSE, OTA), and `src/daemon/` (config, logging, structured lifecycle). |
| `blood/crates/lark_cli/` | `lark` operator CLI (`adonm/blood-qr` terminal QR pairing), interactive `pkg/tui` dashboard (isolates `allow_ffi: true`), native `setup` / `deploy` / `auth login`, `pkg/xml` SVG checker, and `check-repo` policy/hygiene/doc-sync/dep-parity verifier. |
| `firmware/blood_fw/` | Native Xtensa LX7 Blood firmware crate (`--target xtensa-esp32s3 --emit staticlib`, built via `./scripts/build-fw-blood.sh`): 60 FPS ticker scroll/RGB565 compositor, 100 Hz 12-bar perceptual audio VU DSP/renderer, and bidirectional ESP-IDF HAL `extern service` bridge. |
| `firmware/main/` | ESP32-S3 board drivers, wire protocol v2 (`proto.h`), TCP transport, media pipeline, display/frame/ticker/VU overlay renderer, push OTA server. |
| `hardware/lark-puck/` | Experimental custom-hardware R&D track (OpenSCAD enclosure, KiCad PCB, JLCPCB BOM/CPL) — independent of the shipping VoCat software. |

`scripts/lark` is a thin checkout bootstrapper into the native Blood CLI
(`blood/bin/lark` or `~/.local/share/lark/bin/lark`); `lark deploy`, `lark setup`,
`lark auth login`, `lark check-diagrams`, and `lark check-repo` all execute
natively in Blood.

## Voice turn and zero-LLM intercom

1. **Tap → mic.** Firmware starts capture on `REC_CTRL(Start)` and streams 20 ms
   (640 B) 16 kHz mono s16le `REC_PCM` frames strictly FIFO over TCP, ending
   with `REC_END`. `lark_edge` computes 12-bar RMS levels at ~12 Hz and updates
   the live Listening equalizer on the station display.
2. **Endpointing.** Silero VAD must agree with an adaptive room energy gate
   before a frame counts as speech. Silence is measured from the last gated
   voice frame. Commit fires after **400 ms** of gated silence when Smart Turn
   ≥ 0.90 and the transcript is complete; otherwise at the **1.2 s** cap
   (extended to **2.2 s** for hesitant fragments) or **20 s** monologue cap. One
   quiet speculative Parakeet STT probe runs after **180 ms** of silence; commit
   reuses it if still in flight. See [docs/endpointing.md](docs/endpointing.md).
3. **Zero-LLM fast-paths (clock, date, weather, timers, volume, stop, intercom).**
   - 1-tap Home **Call** (or **Menu → 01 Intercom**) picks `All Rooms` or a
     station/user, records speech, transcribes with in-process Parakeet STT (~350 ms), and
     immediately chimes and speaks on target room(s) in each target station's
     effective Phonon TTS voice (~35 ms) — zero LLM call.
   - Voice commands for time, date, local Open-Meteo weather, active timers,
     volume, sleep/wake, stop, and intercom execute locally with zero LLM call.
4. **Model turn.** Normal speech routes to the shared `"household"` conversation
   in `lark_llm` tagged with the originating station and optional primary user
   (`owner_name`). Live tool calls update the screen phase (`WEB`, `TIMER`,
   `NOTE`, `INTERCOM`, `CARD`). Utility confirmations marked `[confirm]` chime
   and display a brief `CustomCard` without verbose TTS. An 8 s stall or
   `429`/`503`/`403` before output retries once on fallback.
5. **Speech & playback.** Streaming sentences go straight to local Phonon TTS
   (24 kHz PCM → polyphase Blackman sinc 16 kHz PCM), 1-ahead prefetched, with
   250 ms prefill, `TTS_MAX_LEAD_MS` pacing, and ~12 Hz outbound equalizer bar
   updates. Outbound wire priority is always keepalive > control > PCM
   interleaved with latest coalesced display frame.

## Wire protocol v2

One TCP connection on `:8766` carries all 20 message types inside an 8-byte
little-endian envelope (`0x4C`, `type`, `seq`, `length`; max 320 KiB). No UDP,
no RTP, no `RESUME`. Reconnect simply sends `HELLO` and atomically replaces any
prior session for that terminal ID. Keepalive `PING` runs every **12 s** awake
and **30 s** asleep, with a **75 s** read timeout. See
[docs/protocol.md](docs/protocol.md).

## Data model

`~/.local/share/lark/lark.db`, SQLite WAL (`0700` dir, `0600` file, schema v2).

| Table | Purpose |
| --- | --- |
| `stations` | Room station id, display `name`, optional `voice` override, `owner_name`, `auto_listen`, `updated_at`. |
| `terminals` | Connected board id, kind, attached `station_id`, last IP/port, last-seen time. |
| `terminal_prefs` | Per-terminal volume level. |
| `sessions` | Shared `"household"` conversation session state, contract hash, context cutoff. |
| `messages` | Canonical history (voice, intercom, Delta Chat, timers) tagged with `station_id` and `peer`. |
| `memory` | Versioned key/value household notes in `shared` (or optional `station:<id>`) scopes. |
| `timers` | Household timers (`station_id`, label, speech, chime, wake-agent flag, fire time, recurrence, notes). |
| `meta` | Household settings (`household_voice`, `weather_location/lat/lon`, `household_dc_account_id`, `dc_address`, `dc_pairing_qr`, model overrides, OpenTunnel routes, token hashes). |

On disk under `~/.local/share/lark/`:
- `deltachat/` — single household pure-Blood Delta Chat store (`blood_dc.db`, auto-migrated from legacy `dc.db`) and voice blobs (`Lark`).
- `stt-models/`, `bin/` — Silero VAD, Smart Turn, Parakeet Unified EN 0.6B INT8, and Gradium Phonon 31M EN ONNX models + voices (`phonon-voices/`), `larkd`, `lark`.

## Agent and tools

`lark_llm` runs in-process inside `larkd` with direct tool execution:

| Role | Default model |
| --- | --- |
| Primary (`lark`) | `opencode-go/deepseek-v4.1-flash-fast#max` |
| Fallback | `opencode-go/glm-5.3-fast` |
| Deep subagent (`deep`) | `opencode/gemini-4-neon#high` |

| Tool | Purpose |
| --- | --- |
| `lark_state` | Read household settings, stations (including `owner_name`), terminals, messages, timers, and notes. |
| `lark_patch` | Update terminal volume, household voice/weather, station fields (`name`, `owner_name`, `voice`, `auto_listen`), atomic versioned notes, or timers. |
| `lark_web` | Fast online lookup: keyless Exa MCP live web search (~350 ms, with Gemini `googleSearch` fallback), Wikipedia REST Summary + OpenSearch (`action="wiki"`), or SSRF-safe HTML-to-text fetch (`action="fetch"`), cached in `pkg/cache` (10 min TTL). |
| `lark_emit` | Speak a line on a station or send a room-to-room intercom. |
| `lark_audio` | Sample-exact metronome, short hum/chime/pluck tune, ambient soundscape, or stop. |
| `lark_display` | Render structured `CustomCard` readouts, adjust brightness, or clear custom cards. |
| `lark_led` | Drive board status LED patterns and colors. |

## Security and privacy

- **Verified Delta Chat contacts only.** Pairing uses the single household bot
  QR (`lark pair` or `/remote` → **System**).
- **Delta Chat is text-only.** Voice notes are decoded via `ffmpeg` and
  transcribed locally with Hex, then discarded.
- **Speech stays on the LAN/host.** Endpointing (Silero + Smart Turn), STT
  (Hex), and TTS (Phonon) all run locally on the host.
- **Remote links are scoped and revocable.** Each `/remote` mints a fresh token
  for one verified contact; `/remote off` or revoke tears down the tunnel and
  invalidates all tokens.
- **Transport assumes a trusted LAN.** `LARK_TOKEN` gates device `HELLO`, admin
  `/api/`, and device HTTP OTA `/ota/upload`. `/remote` uses OpenTunnel HTTPS.

## Invariants

- **Single native Blood process, zero IPC hop.** Edge, pixel UI, DB, weather,
  LLM, router, and HTTP share one `larkd` process with structured Blood concurrency.
- **Headless `pkg/ui` layout & touch authority.** Every board screen lays out
  and routes taps through `pkg/ui`'s `Scene` — eliminating manual hit-box drift.
- **Audio and control beat frames.** Outbound wire order is keepalive > control
  > PCM interleaved with latest coalesced single-packet display frame.
- **Tap to talk.** Capture starts from a tap and ends on Send, Cancel, endpoint
  policy, 6 s no-speech discard, or 60 s cap.
- **OTA is push-only with 45 s rollback.** Firmware marks the new OTA slot valid
  only after receiving `WELCOME` on TCP `:8766`.

See [docs/testing.md](docs/testing.md) for gate phases and test suites.
