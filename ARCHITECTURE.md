# Architecture

Lark runs as **one zero-FFI native Blood daemon (`larkd`, managed by
`lark.service`)** on a Linux host (`ldd larkd` links only `libc` and `libm`).
It owns room stations, hardware terminals, local speech inference, endpointing,
shared Braun/TE instrument UI state, live Open-Meteo weather, SQLite WAL v2
storage, direct TLS LLM streaming, a single household Delta Chat bot, HTTP &
SSE, timers, intercom, and `/remote`. ESP32-S3 terminals connect over a single
TCP port (`:8766`) speaking wire protocol **v2**.

![Lark system map](docs/diagrams/system.svg)

## Workspace and code map

The Blood workspace pins `toolchain: "0.0.25"` across 10 capability-fenced
crates, with zero shell scripts in the repository (`lark` CLI handles setup,
deploy, firmware builds, flashing, OTA verification, repo hygiene, diagrams,
and git hooks natively).

| Path | Role |
| --- | --- |
| `blood/crates/lark_proto/` | Zero-cap wire protocol v2 codec (`0x4C` envelope, 23 message types including `MSG_UI_STATE`, LZ4 frame packing). |
| `blood/crates/lark_dsp/` | `pkg/audio`-backed WAV & polyphase resampler helpers (`[.Fs]` inherited from `pkg/audio`), adaptive room floor, speech chunking, chime/tune/ambient synth, Phonon voice catalog. |
| `blood/crates/lark_ui/` | Zero-cap shared Braun/TE 360 × 360 round instrument engine & baked 11 px `Departure Mono` atlas (`state.blood`, `font_atlas.blood`, `draw.blood`, `render.blood`) compiled for host hit-testing, native Xtensa LX7 on-device rendering, and WebAssembly virtual dials. |
| `blood/crates/lark_wasm/` | Zero-cap freestanding `wasm32-unknown-unknown` blood-web island (`vocat.wasm`) compiled from `web.IslandHost`/`web.View`: SSR + in-place hydration for the `/remote` control surface, virtual VoCat dial via `lark_ui` + `BWC2` Canvas 2D dirty-rect blits, 60 FPS ticker, 12-bar WebAudio VU, exact `HitBox` touch routing, and the calendar bulk-paste editor. |
| `blood/crates/lark_pixel/` | Zero-cap WOFF/TTF/CFF/glyf parser, `fibrin` shaper & rasterizer (`adonm/blood-woff`, `pkg/cache` LRU), monochrome emoji fallback, `BoardUiSession`, RGB565-BE rasterizer, `adonm/blood-qr`, `pkg/lz4` frame compression. |
| `blood/crates/lark_onnx/` | Pure-Blood Silero VAD v6.3, Smart Turn v3.2, Parakeet Unified EN 0.6B INT8 STT, and Gradium Phonon 31M EN streaming TTS (32-tap Blackman-sinc 24 → 16 kHz) over `adonm/blood-onnx` (zero C / zero FFI). |
| `blood/crates/lark_vk/` | Optional runtime Vulkan 1.3 compute backend (`onnx.GpuAccel`) compiling WGSL INT8 (`dot4I8Packed`) & F32 tiled GEMM kernels via `Joseluk/bgpu` (`bnaga`) with VRAM weight caching and automatic CPU fallback (`LARK_ONNX_VULKAN=0` to disable). |
| `blood/crates/lark_db/` | Storage-only (`[.Clock, .Fs, .Stdio]`) pure-Blood `pkg/bsqlite` WAL v2 household database with periodic and shutdown checkpointing. |
| `blood/crates/lark_server/` | Native `larkd` binary (`entry: "lark_daemon.main"`): `src/edge/` (TCP `:8766`, lock-free `Shared` STT/TTS engines, fonts, hardware overlays, 15-min opt-in debug audio ring), `src/llm/` (direct TLS SSE client, `AuthStore`, `lark_web`, 7 tools), `src/core/` (router, `pkg/metrics`, fast-paths, weather, timers, board FSM, Delta Chat, OpenTunnel), `src/http/` (`BoundServer` `:8765`, `pkg/ratelimit`, blood-web SSR `/remote` UI + WASM island, SSE), and `src/daemon/` (optional Vulkan probe via `lark_vk`, staggered model warmup, config, structured lifecycle). |
| `blood/crates/lark_cli/` | `lark` operator CLI (`adonm/blood-qr` pairing, `setup`/`deploy`/`fw`/`ota`/`hooks`, `pkg/xml` SVG validation, `check-repo` hygiene/doc-sync) and `pkg/tui` dashboard (isolates `allow_ffi: true` for termios away from `larkd`). |
| `firmware/blood_fw/` | Native Xtensa LX7 Blood firmware archive (`v0.36.0`, built via `lark fw blood`): shared `lark_ui` renderer, 60 FPS ticker compositor, 100 Hz 12-bar VU DSP, and ESP-IDF HAL bridge. |
| `firmware/main/` | ESP-IDF 5.5 board drivers (ST77916, CST816S, ES7210 +30 dB mic, BQ27220), wire protocol v2 (`proto.h`), TCP transport, PSRAM audio rings, Wi-Fi/DHCP self-healing watchdog, and push OTA server. |
| `hardware/lark-puck/` | Experimental custom-hardware R&D track (100% pure-Bloodshot SDF CAD + OpenPBR GPU studio rendering for the zero-custom-PCB Braun enclosure + off-the-shelf `ESP32-C5` Wi-Fi 6 / ReSpeaker Lite wiring); independent of shipping VoCat software. |

## Voice turn and zero-LLM intercom

![One voice turn and endpointing clock](docs/diagrams/voice-turn.svg)

1. **Tap → mic.** Firmware starts capture on `REC_CTRL(Start)` and streams
   20 ms (640 B) 16 kHz mono s16le `REC_PCM` frames strictly FIFO over TCP from
   a 32-slot PSRAM ring, ending with `REC_END`.
2. **Endpointing.** Silero VAD v6.3 must agree with an adaptive room energy
   floor before a frame counts as speech. One quiet speculative Parakeet STT
   probe launches after **180 ms** of silence; commit fires at **400 ms** when
   Smart Turn ≥ 0.90 and the transcript is complete, otherwise at the **1.2 s**
   cap (**2.2 s** for hesitant fragments) or **20 s** monologue cap. See
   [docs/endpointing.md](docs/endpointing.md).
3. **Zero-LLM fast-paths.** 1-tap **Call** intercom, spoken intercom
   (`"tell <room> ..."` / `"announce ..."`), time, date, weather, timers,
   volume, and stop execute locally without touching an LLM.
4. **Model turn.** General speech routes to the shared `"household"` session in
   `lark_llm`, tagged with the originating station and `owner_name`. Live tool
   calls update the screen phase (`WEB`, `TIMER`, `NOTE`, `INTERCOM`, `CARD`).
   An 8 s stall or `429`/`503`/`403` before output retries once on fallback.
5. **Speech & playback.** Streaming sentences go to lock-free `Shared` Phonon
   TTS (43 ms TTFB, 4× real-time, 32-tap Blackman-sinc 24 → 16 kHz) with
   1-ahead sentence prefetch and 250 ms prefill. Outbound wire priority is
   keepalive > control > PCM interleaved with latest coalesced UI state/frame.

## Wire protocol v2

![Terminal wire protocol v2](docs/diagrams/wire.svg)

One TCP connection on `:8766` carries all **23** message types inside an 8-byte
little-endian envelope (`0x4C`, `type`, `seq`, `length`; max 320 KiB) — zero
UDP, zero `RESUME`. Reconnect sends `HELLO` and atomically replaces any prior
session for that terminal ID. Keepalive `PING` runs every **12 s** awake and
**30 s** asleep, with a **75 s** read timeout. See
[docs/protocol.md](docs/protocol.md).

## Data model

![Lark SQLite WAL v2 data model](docs/diagrams/data-model.svg)

State lives in `~/.local/share/lark/lark.db` (`pkg/bsqlite` WAL v2, `0700` dir,
`0600` file), with sibling directories under `~/.local/share/lark/`:
- `deltachat/` — single household pure-Blood Delta Chat store (`blood_dc.db`).
- `stt-models/` — SHA-256-verified Silero VAD, Smart Turn, Parakeet 0.6B INT8,
  and Phonon 31M EN models + `phonon-voices/`.

## Agent and tools

`lark_llm` runs in-process inside `larkd` with direct tool execution:

| Role | Default model |
| --- | --- |
| Primary (`lark`) | `opencode-go/deepseek-v4.1-flash-fast#max` |
| Fallback | `opencode-go/glm-5.3-fast` |
| Deep subagent (`deep`) | `opencode/gemini-4-neon#high` |

| Tool | Purpose |
| --- | --- |
| `lark_state` | Read household settings, stations (`owner_name`), terminals, messages, timers, and notes. |
| `lark_patch` | Update volume, voice, weather, station fields, optimistic-versioned notes, or timers. |
| `lark_web` | Online lookup: keyless Exa MCP search (with Gemini `googleSearch` fallback), Wikipedia REST (`action="wiki"`), or SSRF-safe HTML fetch (`action="fetch"`), 10-min `pkg/cache` LRU. |
| `lark_emit` | Speak a line on a station or send a room-to-room intercom. |
| `lark_audio` | Sample-exact metronome, chime/tune synth, ambient soundscape, or stop. |
| `lark_display` | Render structured `CustomCard` readouts, adjust brightness, or clear cards. |
| `lark_led` | Drive board status LED patterns and RGB colors. |

## Messaging, remote links, and security

![Pairing, messaging, and remote links](docs/diagrams/remote-and-messaging.svg)

- **Verified Delta Chat contacts only.** Pair via the household QR
  (`lark pair` or `/remote` → **System**).
- **Text-only off-device traffic.** Voice notes decode via `ffmpeg`, transcribe
  locally with **Parakeet**, and discard; Lark never sends audio attachments.
- **Speech stays on-host.** VAD, Smart Turn, Parakeet STT, and Phonon TTS all
  run locally inside `larkd` (staggered startup keeps steady RSS ~915 MB and
  8.5 s capture peak ~1.42 GiB).
- **Scoped, revocable `/remote`.** Each `/remote` rotates the per-contact
  SHA-256 token behind OpenTunnel HTTPS; `/remote off` or revoke tears down the
  tunnel and drops all tokens.
- **Trusted LAN boundary.** `LARK_TOKEN` gates device `HELLO`, admin `/api/`,
  and push OTA `/ota/upload`.

## Invariants

- **Single native Blood process, zero IPC hop.** Edge, UI, DB, weather, LLM,
  router, and HTTP share one `larkd` process with structured concurrency.
- **Shared `lark_ui` layout & touch authority.** Host hit-testing and Xtensa
  LX7 device rendering compile from the same Blood crate — zero hit-box drift.
- **Audio and control beat frames.** Outbound priority is always keepalive >
  control > PCM interleaved with latest coalesced UI state/frame.
- **Tap to talk.** Capture starts only from a tap and ends on Send, Cancel,
  endpoint policy, 6 s no-speech discard, or 60 s cap.
- **Push-only OTA with 45 s rollback.** Firmware validates a new OTA slot only
  after receiving `WELCOME` on TCP `:8766`.

See [docs/testing.md](docs/testing.md) for gate phases and test suites.
