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

**`lark.service` (`larkd`) — unified native Blood host.**
- **Protocol, DSP, Pixel UI & Edge (`blood/crates/lark_{proto,dsp,pixel,onnx,edge}`):**
  Binds TCP `:8766`, runs local CPU Silero VAD v6.3 and Smart Turn v3.2 in pure
  Blood (`pkg/proto` ONNX protobuf decoder + `pkg/blas` cache-blocked `sgemm`,
  zero C / zero `libonnxruntime`), manages embedded local Hex STT
  (`hex service --embedded`, `parakeet_unified_en`) and Gradium Phonon TTS
  (`ptts-openai-server`, `phonon-31m-en` Q8 CPU), owns capture DSP/endpointing,
  playback pacing & prefetch, ~12 Hz live mic/TTS equalizer bar emission,
  zero-FFI pure-Blood `UiView` scenes (`BoardUiSession`) with bundled
  `Departure Mono` WOFF2 (`adonm/blood-woff` + `rockorager.dev/fibrin` shaping
  + analytical scanline anti-aliasing + `pkg/cache` LRU), pure-Blood
  `Framebuffer` RGB565-BE software rasterization, and `pkg/lz4` dirty-rect
  frame encoding.
- **Database, LLM, Core & HTTP (`blood/crates/lark_{db,llm,core,http,daemon,cli}`):**
  Owns HTTP `:8765` built directly on `pkg/http` `BoundServer` with lock-free
  `pkg/ratelimit` guards (admin API, pure-Blood server-rendered `/remote` UI via
  `http.HtmlBuf`, and live SSE), household SQLite (`pkg/bsqlite` WAL, schema
  v2), structured logging (`pkg/log`), dotenv config (`pkg/config`), jittered
  `pkg/schedule` retry/refresh loops, lock-free `pkg/metrics` telemetry
  (`/api/metrics` JSON + Prometheus export), a single household
  `deltachat-rpc-server` bot (`Lark`), 15-minute Open-Meteo weather loop, shared
  timers (restored on boot with `wake_agent` support), 3-way zero-LLM Phonon-TTS
  intercom, direct LLM tool-calling client with live auth hot-reload and
  pure-Blood `lark_web` online search (Exa MCP primary, Gemini `googleSearch`
  and Wikipedia REST fallbacks, `pkg/cache` 10-minute TTL LRU), and the `lark`
  CLI / Blood TUI (`pkg/tui`, `adonm/blood-qr` terminal QR pairing, `pkg/xml`
  SVG checker, and systemd/env host setup helpers).

**Firmware (`firmware/`).** ESP-IDF 5.5 C (`v0.29.0`) for ESP-VoCat v1.2
(360 × 360 round ST77916 display, CST816S touch, BQ27220 battery gauge, status
LED, and buttons). Captures 16 kHz mono PCM (ES7210 mic gain +30 dB) into an
ordered PSRAM SPSC ring drained FIFO over TCP, plays 16 kHz mono PCM, renders
RGB565-BE RAW/LZ4 dirty rects, draws a local fallback face when offline, reports
telemetry and sensors, and accepts pushed HTTP OTA with 45 s rollback
confirmation.

| Path | Contents |
| --- | --- |
| `blood/crates/lark_proto/` | Wire protocol v2 codec (`0x4C` envelope, 20 message types, LZ4 frame packing). |
| `blood/crates/lark_dsp/` | Polyphase Blackman-sinc resampler, adaptive room floor, speech chunking, chime/tune/ambient synth, Phonon voice catalog. |
| `blood/crates/lark_pixel/` | Zero-FFI pure-Blood WOFF/TTF/CFF/glyf parser, `fibrin` shaper & analytical rasterizer (`ttf.blood`, `ttf_{glyf,cff,raster}.blood`, `adonm/blood-woff`, `pkg/cache` LRU), pure-Blood `UiView` Braun/TE `BoardUiSession`, RGB565-BE software rasterizer, `adonm/blood-qr` QR rendering, `pkg/lz4` frame compression. |
| `blood/crates/lark_onnx/` | Pure-Blood ONNX protobuf parser (`pkg/proto`) + cache-blocked `pkg/blas` tensor executor (`onnx_{blas,compile,ops}.blood`, `engine.blood`) + Whisper mel spectrogram extractor for Silero VAD v6.3 and Smart Turn v3.2 (zero C / zero FFI). |
| `blood/crates/lark_edge/` | Concurrent TCP `:8766` terminal server (`terminal_{registry,protocol,server,capture_jobs}.blood`), `BoardUiSession` touch routing, bundled `Departure Mono` WOFF2 font loader (`fonts.blood`), Hex STT, Phonon TTS, ~12 Hz mic/TTS `AudioLevel` bar metering, opt-in 15-min RAM debug audio ring. |
| `blood/crates/lark_db/` | Pure-Blood `pkg/bsqlite` WAL household database v2 (`stations`, `terminals`, `terminal_prefs`, `sessions`, `messages`, versioned `memory`, `timers`, `meta`). |
| `blood/crates/lark_llm/` | Direct SSE LLM client (`pkg/http` + `pkg/tls`), live-reloading `AuthStore`, model overrides, `lark_web` online lookup (Exa MCP primary, Gemini `googleSearch` grounding, Wikipedia REST, SSRF-safe HTML-to-text fetch, `pkg/cache` TTL LRU), modular household & station tool executor (`tools.blood`, `tool_{state,patch,schemas}.blood`). |
| `blood/crates/lark_core/` | Household & station router, lock-free `pkg/metrics` telemetry (`metrics.blood`), zero-LLM voice/weather/intercom fast-paths, keyless Open-Meteo client, board UI state machine (4-item Menu, Timers cancel, TimerAlert), shared timers (boot restore + `wake_agent`), single-bot Delta Chat RPC (`dc_rpc.blood`, `deltachat.blood`), OpenTunnel remote manager. |
| `blood/crates/lark_http/` | `pkg/http` `BoundServer` HTTP `:8765` admin API (`/api/household/*`, `/api/stations/*`, `/api/auth`, `/api/metrics`) with lock-free `pkg/ratelimit` guards, pure-Blood `http.HtmlBuf` server-rendered `/remote` Braun/TE UI (`remote_{assets,ui,actions}.blood`, zero Node/CDN), CSRF-hardened `/remote/api/*`, live SSE streams, push OTA uploader. |
| `blood/crates/lark_daemon/` | `larkd` single-binary entry point (`pkg/config`, `pkg/log`, `pkg/schedule`) and structured task lifecycle orchestrator (edge, HTTP, weather loop, timer/clock tick loop, single DC bot). |
| `blood/crates/lark_cli/` | `lark` operator CLI (`adonm/blood-qr` terminal QR pairing), interactive `pkg/tui` dashboard, native `setup` / `deploy` / `auth login` (`pkg/http` + `std.crypto.sha256`), `pkg/xml` SVG checker, and `check-repo` policy/hygiene/doc-sync verifier. |
| `firmware/main/` | ESP32-S3 board drivers, wire protocol v2 (`proto.h`), TCP transport, media pipeline, display/frame decoder, push OTA server. |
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
   quiet speculative Hex STT probe runs after **180 ms** of silence; commit
   reuses it if still in flight. See [docs/endpointing.md](docs/endpointing.md).
3. **Zero-LLM fast-paths (clock, date, weather, timers, volume, stop, intercom).**
   - 1-tap Home **Call** (or **Menu → 01 Intercom**) picks `All Rooms` or a
     station/user, records speech, transcribes with Hex STT (~200 ms), and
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
- `deltachat/` — single household RPC account directory (`Lark`).
- `stt-models/`, `bin/` — Silero VAD & Smart Turn ONNX models, `larkd`, `lark`, `deltachat-rpc-server`, `ptts-openai-server`.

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
