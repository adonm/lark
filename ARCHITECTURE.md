# Architecture

Lark runs as **one native Blood daemon (`larkd`, managed by `lark.service`)** on
a Linux host, owning terminals, local speech models, endpointing, headless
`pkg/ui` board UI & pixel-art rasterization, pure-Blood SQLite (`pkg/bsqlite`),
pure-Blood HTTPS/TLS LLM streaming (`pkg/http` + `pkg/tls`), Delta Chat, HTTP &
SSE, timers, intercom, portraits, and remote controls. ESP32-S3 terminals
connect over a single TCP port (`:8766`) speaking wire protocol **v2**.

## Process and code map

**`lark.service` (`larkd`) — unified native Blood host.**
- **Protocol, DSP, Pixel UI & Edge (`blood/crates/lark_{proto,dsp,pixel,onnx,edge}`):**
  Binds TCP `:8766`, runs local CPU Silero VAD v6.3 and Smart Turn v3.2 in pure
  Blood (`pkg/proto` ONNX protobuf decoder + `pkg/blas` cache-blocked `sgemm`,
  zero C / zero `libonnxruntime`), manages embedded local Hex STT
  (`hex service --embedded`, `parakeet_unified_en`) and Gradium Phonon TTS
  (`ptts-openai-server`, `phonon-31m-en` Q8 CPU), owns capture DSP/endpointing,
  playback pacing & prefetch, headless `pkg/ui` scenes (`BoardUiSession`) with
  a zero-allocation pure-Blood TrueType (`.ttf`) font engine (`ttf.blood`,
  analytical scanline anti-aliasing, `pkg/cache` LRU glyph cache, Dogica 8×8
  fallback), pure-Blood `FrameBuffers` RGB565-BE software rasterization,
  `pkg/image` portrait normalization, and `pkg/lz4` dirty-rect frame encoding.
- **Database, Library, LLM, Core & HTTP (`blood/crates/lark_{db,library,llm,core,http,daemon,cli}`):**
  Owns HTTP `:8765` built directly on `pkg/http` `BoundServer` (admin API,
  pure-Blood server-rendered `/remote` UI via `http.HtmlBuf`, and live SSE),
  household SQLite (`pkg/bsqlite` WAL), structured logging (`pkg/log`),
  dotenv config (`pkg/config`), one `deltachat-rpc-server` child per companion,
  timers, 3-way zero-LLM Phonon-TTS intercom, per-companion primary user name
  (`owner_name`), offline FTS5 library reader/builder, portraits, direct LLM
  tool-calling client, and the `lark` CLI / Blood TUI (`pkg/tui`, `pkg/xml` SVG
  checker, and systemd/env host setup helpers).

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
| `blood/crates/lark_pixel/` | Pure-Blood TrueType (`.ttf`) parser/anti-aliased rasterizer (`ttf.blood`, `pkg/cache` LRU, Dogica fallback), headless `pkg/ui` `BoardUiSession`, RGB565-BE software rasterizer, pixel sprites, 48-slot atmosphere LUT, QR encoder, `pkg/lz4` frame compression, portrait normalizer. |
| `blood/crates/lark_onnx/` | Pure-Blood ONNX protobuf parser (`pkg/proto`) + cache-blocked `pkg/blas` tensor executor + Whisper mel spectrogram extractor for Silero VAD v6.3 and Smart Turn v3.2 (zero C / zero FFI). |
| `blood/crates/lark_edge/` | Concurrent TCP `:8766` terminal server, `BoardUiSession` touch routing, system/custom `.ttf` font discovery (`fonts.blood`), Hex STT, Phonon TTS, capture & playback schedulers. |
| `blood/crates/lark_db/` | Pure-Blood `pkg/bsqlite` WAL household database (companions, terminals, messages, versioned memory, timers, meta). |
| `blood/crates/lark_library/` | Offline FTS5 library planner, Gutenberg/Wikipedia builder, and search/read engine. |
| `blood/crates/lark_llm/` | Direct SSE LLM client (`pkg/http` + `pkg/tls`), credential resolution, model overrides, companion tool executor. |
| `blood/crates/lark_core/` | Companion router, zero-LLM voice/intercom fast-paths, board UI state machine, timers, Delta Chat RPC, portraits, OpenTunnel remote manager. |
| `blood/crates/lark_http/` | `pkg/http` `BoundServer` HTTP `:8765` admin API, pure-Blood `http.HtmlBuf` server-rendered `/remote` mobile UI (zero Node/CDN), CSRF-hardened `/remote/api/*`, live SSE streams, push OTA uploader. |
| `blood/crates/lark_daemon/` | `larkd` single-binary entry point (`pkg/config`, `pkg/log`) and structured task lifecycle orchestrator. |
| `blood/crates/lark_cli/` | `lark` operator CLI, interactive `pkg/tui` dashboard, `pkg/xml` diagram checker, and host env/systemd setup helpers. |
| `firmware/main/` | ESP32-S3 board drivers, wire protocol v2 (`proto.h`), TCP transport, media pipeline, display/frame decoder, push OTA server. |

`scripts/lark` invokes the native Blood CLI (`blood/bin/lark` or
`~/.local/share/lark/bin/lark`, plus `deploy` running `scripts/setup-host.sh`).

## Voice turn and zero-LLM intercom

1. **Tap → mic.** Firmware starts capture on `REC_CTRL(Start)` and streams 20 ms
   (640 B) 16 kHz mono s16le `REC_PCM` frames strictly FIFO over TCP, ending
   with `REC_END`.
2. **Endpointing.** Silero VAD must agree with an adaptive room energy gate
   before a frame counts as speech. Silence is measured from the last gated
   voice frame. Commit fires after **400 ms** of gated silence when Smart Turn
   ≥ 0.90 and the transcript is complete; otherwise at the **1.2 s** cap
   (extended to **2.2 s** for hesitant fragments) or **20 s** monologue cap. One
   quiet speculative Hex STT probe runs after **180 ms** of silence; commit
   reuses it if still in flight. See [docs/endpointing.md](docs/endpointing.md).
3. **Zero-LLM fast-paths (intercom, timers, volume, stop).**
   - 1-tap Home **Call** (or **Menu → Intercom**) picks a room or `"All rooms"`,
     records speech, transcribes with Hex STT (~200 ms), and immediately chimes
     and speaks on target room(s) in each target companion's Phonon TTS voice
     (~35 ms) — zero LLM call.
   - Voice commands like `"tell <name/owner> <msg>"`, `"intercom ..."`, or
     `"announce ..."` resolve matching companions/owners and take the same
     zero-LLM intercom path (unmatched names fall through to the companion LLM).
4. **Model turn.** Normal speech routes to `lark_llm` with
   `[Speaker: in person (likely <owner_name>, your primary user)]`. An 8 s stall
   or `429`/`503`/`403` before output retries once on fallback.
5. **Speech & playback.** Streaming sentences go straight to local Phonon TTS
   (24 kHz PCM → polyphase Blackman sinc 16 kHz PCM), 1-ahead prefetched, with
   250 ms prefill and `TTS_MAX_LEAD_MS` pacing. Outbound wire priority is always
   keepalive > control > PCM interleaved with latest coalesced display frame.

## Wire protocol v2

One TCP connection on `:8766` carries all 20 message types inside an 8-byte
little-endian envelope (`0x4C`, `type`, `seq`, `length`; max 320 KiB). No UDP,
no RTP, no `RESUME`. Reconnect simply sends `HELLO` and atomically replaces any
prior session for that terminal ID. Keepalive `PING` runs every **12 s** awake
and **30 s** asleep, with a **75 s** read timeout. See
[docs/protocol.md](docs/protocol.md).

## Data model

`~/.local/share/lark/lark.db`, SQLite WAL (`0700` dir, `0600` file).

| Table | Purpose |
| --- | --- |
| `companions` | Name, `owner_name`, setup state, personality, voice, form, portrait id, Delta Chat account id, identity sync state. |
| `terminals` | Connected board id, kind, attached companion, last IP/port, last-seen time. |
| `terminal_prefs` | Per-terminal volume level. |
| `sessions` | Companion conversation session state, contract hash, context cutoff. |
| `messages` | Canonical history (voice, intercom, Delta Chat, timers) with `peer` scoping. |
| `memory` | Versioned key/value notes in `companion:<id>` or `shared` scopes. |
| `timers` | One-shot timers: label, speech, chime, wake-agent flag, fire time, notes. |
| `meta` | Server settings (model overrides, saved `/remote` routes and token hashes). |

On disk under `~/.local/share/lark/`:
- `portraits/` — 4-pose PNG sheets (`pixel_{idle,blink,talk,think}.png`) and habitat backgrounds (`bg.png`).
- `library/` — offline FTS5 packs (`gutenberg.db`, `simple.db`, `enwiki.db`, `books/`, `raw/`).
- `deltachat/` — one RPC account directory per companion.
- `stt-models/`, `bin/` — Silero VAD & Smart Turn ONNX models, `larkd`, `lark`, `deltachat-rpc-server`, `ptts-openai-server`.
- `debug/` — local opt-in microphone captures and transcripts.

## Agent and tools

`lark_llm` runs in-process inside `larkd` with direct tool execution:

| Role | Default model |
| --- | --- |
| Companion (`lark`) | `opencode-go/deepseek-v4.1-flash-fast#max` |
| Fallback | `opencode-go/claude-haiku-5-5` |
| Deep subagent (`deep`) | `google-ai-plan/gemini-4-hydrogen#high` |

| Tool | Purpose |
| --- | --- |
| `lark_state` | Read companions (including `owner_name`), terminals, messages, timers, and memory. |
| `lark_patch` | Update terminal volume, companion fields (`name`, `owner_name`, `personality`, `voice`), atomic versioned memory, or timers. |
| `lark_library` | Search, read, list, or import from the local offline FTS5 library. |
| `lark_emit` | Speak a line on a terminal or send a room-to-room intercom. |
| `lark_audio` | Sample-exact metronome, short hum/chime/pluck tune, ambient soundscape, or stop. |
| `lark_board` | Render custom cards/canvases or drive board LED/brightness/HAL peripherals. |

## Security and privacy

- **Pairing only through the device QR.** Only verified Delta Chat contacts
  reach a companion.
- **Delta Chat is text-only.** Voice notes are decoded via `ffmpeg` and
  transcribed locally with Hex, then discarded.
- **Speech stays on the LAN/host.** Endpointing (Silero + Smart Turn), STT
  (Hex), and TTS (Phonon) all run locally on the host.
- **Remote links are scoped and revocable.** Each `/remote` mints a fresh token
  for one companion + one contact; `/remote off` or revoke tears down the tunnel
  and invalidates all tokens.
- **Transport assumes a trusted LAN.** `LARK_TOKEN` gates device `HELLO`, admin
  `/api/`, and device HTTP OTA `/ota/upload`. `/remote` uses OpenTunnel HTTPS.

## Invariants

- **Single native Blood process, zero IPC hop.** Edge, pixel UI, DB, LLM,
  router, and HTTP share one `larkd` process with structured Blood concurrency.
- **Headless `pkg/ui` layout & touch authority.** Every board screen lays out
  and routes taps through `pkg/ui`'s `Scene` — eliminating manual hit-box drift.
- **Audio and control beat frames.** Outbound wire order is keepalive > control
  > PCM interleaved with latest coalesced single-packet display frame.
- **Tap to talk.** Capture starts from a tap and ends on Send, Cancel, endpoint
  policy, 6 s no-speech discard, or 60 s cap.
- **OTA is push-only with 45 s rollback.** Firmware marks the new OTA slot valid
  only after receiving `WELCOME` on TCP `:8766`.

See [docs/testing.md](docs/testing.md) for gate phases and test suites.
