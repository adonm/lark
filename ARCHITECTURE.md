# Architecture

Lark runs as **one Node 26 TypeScript process (`lark.service`)** on a Linux host,
owning terminals, local speech models, endpointing, pixel-art rendering,
SQLite, OpenCode, Delta Chat, HTTP, timers, intercom, portraits, and remote
controls. ESP32-S3 terminals connect over a single TCP port (`:8766`) speaking
wire protocol **v2**.

## Process and code map

**`lark.service` — unified host.**
- **In-process Edge (`brain/src/edge/`):** Binds TCP `:8766`, loads local ONNX
  Silero VAD v6.3 and Smart Turn v3.2 directly through `onnxruntime-node`,
  manages embedded local Hex STT (`hex service --embedded`,
  `parakeet_unified_en`) and Gradium Phonon TTS (`ptts-openai-server`,
  `phonon-31m-en` Q8 CPU), owns capture DSP/endpointing, playback pacing &
  prefetch, Dogica pixel-art screen rendering, `sharp` portrait normalization,
  and RGB565-BE / raw LZ4 dirty-rect frame encoding.
- **Brain & State (`brain/src/`):** Owns HTTP `:8765` (admin API and `/remote`),
  household SQLite (`node:sqlite` WAL), one `deltachat-rpc-server` child per
  companion, timers, 3-way zero-LLM Phonon-TTS intercom, per-companion primary
  user name (`owner_name`), offline FTS5 library reader/builder, portraits, and
  embedded `@opencode/sdk`.

**Firmware (`firmware/`).** ESP-IDF 5.5 C (`v0.28.0`) for ESP-VoCat v1.2 and
ESP32-S3-BOX-3. Captures 16 kHz mono PCM (with ES7210 mic gain configured per
board: +30 dB VoCat, +24 dB BOX-3) into an ordered PSRAM SPSC ring drained FIFO
over TCP, plays 16 kHz mono PCM, renders RGB565-BE RAW/LZ4 dirty rects, draws a
local fallback face when offline, reports telemetry, and accepts pushed HTTP OTA
with 45 s rollback confirmation.

| Path | Contents |
| --- | --- |
| `brain/src/edge/` | TCP v2 wire codec & server, Silero/Smart Turn ONNX, Hex STT, Phonon TTS, DSP/resampler, synth, capture & playback schedulers, `Edge` facade. |
| `brain/src/edge/pixel/` | Baked Dogica Regular/Bold fonts, 48-slot atmosphere LUT, pixel sprites, screen renderers, `sharp` portrait normalizer, dirty-rect RGB565-BE / LZ4 encoder. |
| `brain/src/` | HTTP admin & `/remote` APIs, SQLite DB, router (voice, intercom, UI, timers), Delta Chat, OpenCode plugins, offline library reader & FTS5 builder, portraits, CLI, E2E & Tear models. |
| `firmware/main/` | ESP32-S3 board drivers, wire protocol v2 (`proto.h`), TCP transport, media pipeline, display/frame decoder, push OTA server. |
| `web/remote/` | Phone-first `/remote` control page assets served by the host. |
| `web/remote-ui/` | Headless-Chromium Playwright suite for `/remote`. |

`scripts/lark` is the operator CLI (`brain/src/cli.ts`, plus `deploy` running
`scripts/setup-host.sh`).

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
     zero-LLM intercom path (unmatched names fall through to OpenCode).
4. **Model turn.** Normal speech routes to the companion's long-lived OpenCode
   session with `[Speaker: in person (likely <owner_name>, your primary user)]`.
   An 8 s stall or `429`/`503`/`403` before output retries once on fallback.
5. **Speech & playback.** Streaming sentences go straight to local Phonon TTS
   (24 kHz PCM → polyphase Blackman sinc 16 kHz PCM), 1-ahead prefetched, with
   250 ms prefill and `ttsMaxLead` pacing. Outbound wire priority is always
   keepalive > control > PCM interleaved with latest coalesced display frame.

## Wire protocol v2

One TCP connection on `:8766` carries all 17 message types inside an 8-byte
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
| `sessions` | Companion → OpenCode session id, contract hash, last binding write, context cutoff. |
| `messages` | Canonical history (voice, intercom, Delta Chat, timers) with `peer` scoping. |
| `memory` | Versioned key/value notes in `companion:<id>` or `shared` scopes. |
| `timers` | One-shot timers: label, speech, chime, wake-agent flag, fire time, notes. |
| `meta` | Server settings (model overrides, saved `/remote` routes and token hashes). |

On disk under `~/.local/share/lark/`:
- `portraits/` — 4-pose PNG sheets and derived backgrounds.
- `library/` — offline FTS5 packs (`gutenberg.db`, `simple.db`, `enwiki.db`, `books/`, `raw/`).
- `deltachat/` — one RPC account directory per companion.
- `opencode/` — embedded OpenCode session DB (`lark-brain.db`) and credentials.
- `stt-models/`, `bin/` — Silero VAD & Smart Turn ONNX models, `deltachat-rpc-server`, `ptts-openai-server`.
- `debug/` — local opt-in microphone captures and transcripts.

## Agent and tools

Embedded `@opencode/sdk` runs in-process with `lark.context`,
`lark.model-fallback`, and `lark.tools` (`tools.lark.*` in psychoscript Code
Mode):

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

- **Single runtime, zero IPC hop.** Edge and brain share one Node process via
  typed direct calls and `TypedEmitter` events.
- **One session per companion.** Identity and `owner_name` updates refresh the
  `lark.companion` session instruction without rotating conversation history.
- **Audio and control beat frames.** Outbound wire order is keepalive > control
  > PCM interleaved with latest coalesced display frame.
- **Tap to talk.** Capture starts from a tap and ends on Send, Cancel, endpoint
  policy, 6 s no-speech discard, or 60 s cap.
- **OTA is push-only with 45 s rollback.** Firmware marks the new OTA slot valid
  only after receiving `WELCOME` on TCP `:8766`.

See [docs/testing.md](docs/testing.md) for gate phases and test suites.
