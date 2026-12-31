# Architecture

Lark runs as **one native Blood daemon (`larkd`, managed by `lark.service`)** on a Linux host (`ldd larkd` links only `libc` and `libm`, with optional runtime `dlopen("libvulkan.so.1")` in `lark_vk` for GPU speech acceleration). It owns room stations, hardware terminals, local speech inference, endpointing, shared Braun/TE instrument UI state, live Open-Meteo weather, SQLite WAL v2 storage, direct TLS LLM streaming, TV/YouTube casting and LAN HLS remuxing, pure-Blood podcast/audiobook streaming, a single household Delta Chat bot, HTTP & SSE, timers, calendar, saved routines, intercom, and `/remote`. ESP32-S3 terminals connect over a single TCP port (`:8766`) speaking wire protocol **v2**.

![Lark system map](docs/public/diagrams/system.svg)

## Workspace and code map

The Blood workspace (`blood/workspace.blood`) pins `toolchain: "0.0.28"` across **14 capability-fenced crates** (~88k LOC of Blood) with **zero `blood lint` advice findings** and zero shell scripts in the repository (`lark` CLI handles setup, deploy, firmware builds, flashing, fleet OTA, `pkg/abi` C11 header generation, `pkg/git` repo hygiene, `pkg/xml` SVG checks, Bloody docs checks, and git hooks natively).

| Path | Role |
| --- | --- |
| `blood/crates/lark_api/` | Zero-cap, zero-dependency shared API/DTO crate (`MetricsSummary`, `MediaConfigPublic`, `ActiveMediaPlayback`, `ListenPlayback`, `PlaybackItem`, `PlaybackPlayOutcome`, `PlaybackHandoffOutcome`) shared across `lark_db`, `lark_core`, `lark_http`, `lark_wasm`, and `lark_cli`. |
| `blood/crates/lark_proto/` | Zero-cap, zero-dependency wire protocol v2 codec (`0x4C` envelope, 20 message types including `MSG_UI_STATE`). |
| `blood/crates/lark_dsp/` | `pkg/audio`-backed WAV & polyphase resampler helpers, adaptive room floor, speech chunking, chime/tune/ambient synth, Phonon voice catalog. |
| `blood/crates/lark_ui/` | Zero-cap `std`-only shared Braun/TE 360 × 360 round instrument engine & baked 11 px `Departure Mono` atlas (`state.blood`, `font_atlas.blood`, `draw.blood`, `render.blood`) compiled for host hit-testing, native Xtensa LX7 on-device rendering, and WebAssembly virtual dials. |
| `blood/crates/lark_wasm/` | Zero-cap freestanding `wasm32-unknown-unknown` `blood-web` island (`vocat.wasm`) compiled from `web.IslandHost`/`web.View`: SSR + in-place hydration for `/remote` (6 tabs), virtual VoCat dial via `lark_ui` + `BWC2` Canvas 2D dirty-rect blits, 60 FPS ticker, 12-bar WebAudio VU, exact `HitBox` touch routing, and calendar bulk-paste editor. |
| `blood/crates/lark_onnx/` | Pure-Blood Silero VAD v6.3, Smart Turn v3.2, Parakeet Unified EN 0.6B INT8 STT, and Gradium Phonon 31M EN streaming TTS (32-tap Blackman-sinc 24 → 16 kHz) over `adonm/blood-onnx` (zero C / zero FFI). |
| `blood/crates/lark_vk/` | Optional runtime Vulkan 1.3 compute backend (`onnx.GpuAccel`) compiling WGSL INT8 (`dot4I8Packed`) & F32 tiled GEMM kernels via `Joseluk/bgpu` (`bnaga`) with VRAM weight caching and automatic CPU fallback (`LARK_ONNX_VULKAN=0` to disable, `LARK_VULKAN_IGPU=1` to opt into iGPUs). |
| `blood/crates/lark_db/` | Storage-only (`[.Clock, .Fs, .Random, .Stdio]`) pure-Blood `pkg/bsqlite` WAL v2 household database (12 tables) with periodic and shutdown WAL checkpointing. |
| `blood/crates/lark_edge/` | Capability-fenced TCP `:8766` edge server (no `.Process`, no `.Stdio`, no FFI): terminal registry, native `MSG_UI_STATE` screen encoding + `adonm/blood-qr` Pair QR bits, capture/VAD/Smart Turn/Parakeet STT & Phonon TTS streaming, and 15-min opt-in debug audio ring. |
| `blood/crates/lark_llm/` | Capability-fenced direct TLS SSE LLM client (`AuthStore`, 11 in-process tools, `lark_web` Exa/Wikipedia/Gemini search, model failover); touches only `lark_db` and external HTTPS. |
| `blood/crates/lark_media/` | Isolated pure-Blood audio codec & media transport leaf crate (no `.Env`, no `.Stdio`, no FFI): sole consumer of `korotkoff` (MP3/FLAC/WAV/Ogg Vorbis/Opus), M4A/M4B demuxing, and `tls12` upstream TLS 1.2 fallback (`MediaFetcher`). |
| `blood/crates/lark_core/` | Household router, `pkg/metrics`, `pkg/otel` structured voice-turn & remux tracing, zero-LLM fast-paths (intercom, timers, volume, media, listening resume, routines), weather, calendar (with RFC 5545 `.ics` import), `bloodstream` casting & cross-device listening handoff, board FSM, and pure-Blood Delta Chat voice/text bot (zero `ffmpeg`). |
| `blood/crates/lark_http/` | `BoundServer` + compiled `RouterBuilder` HTTP `:8765`, generated OpenAPI 3.1 (`GET /openapi.json`), lock-free `pkg/ratelimit`, caching LAN media proxy (sole `bs_remux` consumer), and `blood-web` SSR + SSE `/remote` server. |
| `blood/crates/lark_daemon/` | Thin `larkd` binary entrypoint (`entry: "lark_daemon.main"`): sole server crate importing `lark_vk` & `pkg/watch` (`allow_ffi: true`, 0 C/libs), `pkg/semver` (auto-OTA), `pkg/schedule`, `pkg/config`, and optional `otel.http` OTLP export. |
| `blood/crates/lark_cli/` | `lark` operator CLI (`adonm/blood-qr` pairing, native `pkg/http` OAuth/API-key `auth login`, `pkg/git` repo hygiene & `--fast` diffs, `pkg/image` + `std.compress.gzip` Puck renders, `pkg/abi` C11 header generator `abi-gen`, `pkg/xml` SVG checks, Bloody docs checks) and `pkg/tui` dashboard. |
| `firmware/blood_fw/` | Native Xtensa LX7 Blood firmware archive (`v0.38.0`, 5.4k LOC, built via `lark fw blood`): shared `lark_ui` renderer, 60 FPS ticker compositor, 100 Hz 12-bar VU DSP, pure-Blood OTA HTTP/range/app-desc FSM (`ota.blood`), power/telemetry policy, KALLSUP Seesaw rotary crown + GPIO43 mute + 12-LED SK6812RGBW halo math, and ESP-IDF HAL bridge. |
| `firmware/main/` & `firmware/boards/` | Parameterized ESP-IDF 5.5 board HAL (`LARK_BOARD=vocat|kallsup`: `boards/vocat` ESP-VoCat v1.2 + `boards/kallsup` Waveshare 1.85C Rev K BSP), hardware drivers (ST77916, CST816S, ES7210/ES8311, BQ27220/TCA9554/Seesaw/SK6812RGBW), TCP transport, PSRAM audio rings, Wi-Fi watchdog, and thin OTA flasher. |
| `hardware/lark-puck/` | Experimental cordless **Lark KALLSUP (Rev K)** hardware track: pure-Bloodshot SDF CAD + OpenPBR GPU studio rendering for a matte-white Top-Hat snapping onto an uncut IKEA KALLSUP speaker with Waveshare `ESP32-S3-Touch-LCD-1.85C` V2 + protected 2500 mAh LiPo + I2C crown dial; independent of shipping VoCat software. |
| `docs/` | In-repo [Bloody](https://bloodydocs.com/) static documentation site (`docs/bloody.json`, `docs/content/`, `docs/public/diagrams/`). |

## Capability & FFI fence matrix

Blood enforces effects and capabilities at compile time, and `blood/bandage.toml` enforces module boundaries statically:

| Crate | Declared `caps` | FFI | Enforced boundary (`bandage.toml`) |
| --- | --- | --- | --- |
| `lark_api` | `[]` | None | `allow = ["std"]` (shared across host, CLI, and WASM) |
| `lark_proto` | `[]` | None | Pure zero-dep codec |
| `lark_ui` | `[]` | None | `allow = ["std"]` (shared with Xtensa ESP32-S3 & WASM) |
| `lark_wasm` | `[]` | `bw_*`, `blood_*` (WASM host imports) | Freestanding `wasm32-unknown-unknown` |
| `lark_dsp` | `[.Fs]` (inherited from `pkg/audio`) | None | Pure DSP + WAV/resampling |
| `lark_onnx` | `[.Fs, .Random, .Scheduler]` | None | Pure-Blood ONNX inference (`blood-onnx`) |
| `lark_vk` | `[.Env, .Scheduler]` | `dlopen`/`dlsym` (`libvulkan.so.1`) | Sole consumer of `bnaga`; only imported by `lark_daemon` |
| `lark_db` | `[.Clock, .Fs, .Random, .Stdio]` | None | Owns `bsqlite` (plus read-only OpenCode auth lookup in `lark_llm`) |
| `lark_edge` | `[.Clock, .Env, .Fs, .Net, .Random, .Scheduler]` | None | Denies `lark_db`, `lark_llm`, `lark_media`, `lark_core`, `lark_http`, `lark_daemon`, `lark_vk` |
| `lark_llm` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | None | Denies `lark_edge`, `lark_media`, `lark_core`, `lark_http`, `lark_daemon`, `lark_vk`, `lark_onnx` |
| `lark_media` | `[.Clock, .Fs, .Net, .Process, .Random, .Scheduler]` | None | Sole consumer of `korotkoff` and `tls12`; denies all other server crates |
| `lark_core` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | None | Owns `Router`, `pkg/metrics`, `pkg/otel`, `deltachat`, `bloodstream`; no FFI / `lark_vk` / `bs_remux` |
| `lark_http` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | None | Sole consumer of `bs_remux`; owns `BoundServer`, `ratelimit`, `/remote` SSR/SSE |
| `lark_daemon` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | Delegates `lark_vk` (`allow_ffi: true`) | Sole server crate allowed to import `lark_vk` and `otel.http` |
| `lark_cli` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio, .Tty]` | `tui`/`terminal` (`allow_ffi: true`) | `deny` all server/DB/ONNX/Vulkan crates (HTTP-only client) |

## Voice turn and zero-LLM intercom

![One voice turn and endpointing clock](docs/public/diagrams/voice-turn.svg)

1. **Tap → mic.** Firmware starts capture on `REC_CTRL(Start)` and streams 20 ms (640 B) 16 kHz mono s16le `REC_PCM` frames strictly FIFO over TCP from a 32-slot PSRAM ring, ending with `REC_END`.
2. **Endpointing.** Silero VAD v6.3 must agree with an adaptive room energy floor before a frame counts as speech. One quiet speculative Parakeet STT probe launches after **180 ms** of silence; commit fires at **400 ms** when Smart Turn ≥ 0.90 and the transcript is complete, otherwise at the **1.2 s** cap (**2.2 s** for hesitant fragments) or **20 s** monologue cap. After a spoken answer, a guarded 6 s hands-free follow-up window can open with a proximity RMS floor and up to 3 turns. See [Endpointing](docs/content/reference/endpointing.md).
3. **Zero-LLM fast-paths.** 1-tap **Call** intercom, spoken intercom (`"tell <room> ..."` / `"announce ..."`), time, date, weather, timers, volume, and stop execute locally without touching an LLM.
4. **Model turn.** General speech routes to the shared `"household"` session in `lark_llm`, tagged with the originating station and `owner_name`. Live tool calls update the screen phase (`WEB`, `TIMER`, `NOTE`, `INTERCOM`, `CARD`). An 8 s stall or `429`/`503`/`403` before output retries once on fallback.
5. **Speech & playback.** Streaming sentences go to lock-free `Shared` Phonon TTS (43 ms TTFB, 4× real-time, 32-tap Blackman-sinc 24 → 16 kHz) with 1-ahead sentence prefetch and 250 ms prefill. Outbound wire priority is keepalive > control > PCM interleaved with latest coalesced UI state/frame.

## Media casting, LAN proxy, and pure-Blood listening

- **Casting (`bloodstream` + `lark_core.media`):** Resolves movies, TV episodes, and YouTube videos across configured debrid/Stremio providers and LAN-discovered TVs (`DLNA`, `AirPlay` with PIN pairing, `Google Cast`, `YouTube` lounge/device login).
- **Caching LAN media proxy (`lark_http.media_proxy`):** Serves range-cached media over HTTP `:8765`, negotiates TLS 1.2 upstreams when needed (`tls12`), and performs on-the-fly MKV/MP4 → HLS VOD fMP4 remuxing (`bs_remux`) plus YouTube HLS shaping for TV compatibility.
- **Podcasts & audiobooks (`lark_core.listening`, `listen_vocat`, `mp3stream`, `m4a`):** Searches movies/TV, Open Library / LibriVox audiobooks, and publisher RSS podcasts together (detecting media-type collisions). Plays in the `/remote` browser audio player, on LAN TVs, or directly on ESP-VoCat room speakers via pure-Blood MP3 decoding (`korotkoff`) and M4A demuxing.
- **History & checkpoints:** Video checkpoints (`playback_checkpoints`) and listening progress (`listening_progress`) retain up to **2,000** rows each in SQLite with **finished-first pruning** (completed items evict oldest-first before any in-progress bookmark), while UI/SSE snapshots stay compact at **50** items and the LLM `lark_listen` history tool returns **25** items. Full resume lookups still search all 2,000 retained rows.

## Wire protocol v2

![Terminal wire protocol v2](docs/public/diagrams/wire.svg)

One TCP connection on `:8766` carries all **23** message types inside an 8-byte little-endian envelope (`0x4C`, `type`, `seq`, `length`; max 320 KiB) — zero UDP, zero `RESUME`. Reconnect sends `HELLO` and atomically replaces any prior session for that terminal ID. Keepalive `PING` runs every **12 s** awake and **30 s** asleep, with a **75 s** read timeout. See [Wire protocol v2](docs/content/reference/protocol.md).

## Data model

![Lark SQLite WAL v2 data model](docs/public/diagrams/data-model.svg)

State lives in `~/.local/share/lark/lark.db` (`pkg/bsqlite` WAL v2, `0700` dir, `0600` file) across **12 tables**:

| Domain | Tables |
| --- | --- |
| Room & hardware | `stations`, `terminals`, `terminal_prefs`, `meta` |
| Conversation & memory | `sessions`, `messages`, `memory` (optimistic-versioned `shared` / `station:<id>`) |
| Scheduling & automation | `timers`, `calendar_events`, `routines` |
| Media & listening | `playback_checkpoints` (2,000-row finished-first cap), `listening_progress` (2,000-row finished-first cap) |

Sibling directories under `~/.local/share/lark/`:
- `deltachat/` — single household pure-Blood Delta Chat store (`blood_dc.db`).
- `stt-models/` — SHA-256-verified Silero VAD, Smart Turn, Parakeet 0.6B INT8, and Phonon 31M EN models + `phonon-voices/`.

## Agent and 11 tools

`lark_llm` runs in-process inside `larkd` with direct tool execution and hot-reloaded `AuthStore` credentials:

| Role | Default model |
| --- | --- |
| Primary (`lark`) | `opencode-go/deepseek-v4.1-flash-fast#max` |
| Fallback | `opencode-go/glm-5.3-fast` |
| Deep subagent (`deep`) | `opencode/gemini-4-neon#high` |

| Tool | Purpose |
| --- | --- |
| `lark_state` | Read household settings, stations (`owner_name`), terminals, messages, timers, calendar, routines, media, and notes. |
| `lark_patch` | Update volume, voice, weather, station fields, optimistic-versioned notes, timers, or calendar events. |
| `lark_web` | Online lookup: keyless Exa MCP search (with Gemini `googleSearch` fallback), Wikipedia REST (`action="wiki"`), or SSRF-safe HTML fetch (`action="fetch"`), 10-min `pkg/cache` LRU. |
| `lark_emit` | Speak a line on a station or send a room-to-room intercom. |
| `lark_audio` | Sample-exact metronome, chime/tune synth, ambient soundscape, or stop. |
| `lark_display` | Render structured `CustomCard` readouts, adjust brightness, or clear cards. |
| `lark_led` | Drive board status LED patterns and RGB colors. |
| `lark_calc` | Deterministic arithmetic, unit conversions, date math, and household calculations without LLM hallucination. |
| `lark_run` | Create, list, delete, and execute saved multi-step household routines (`routines` table). |
| `lark_media` | Search movies/TV/YouTube, resolve streams via debrid/YouTube, cast to LAN TVs (DLNA/AirPlay/Cast/YouTube), discover TVs, and control playback. |
| `lark_listen` | Unified movie/TV/audiobook/podcast search (with collision detection), podcast RSS & audiobook playback/resume on TVs or VoCat speakers, control, and listening history. |

## `/remote` web control surface

Served from `larkd` HTTP `:8765` as a `blood-web` SSR + WASM island (`lark_wasm` compiled to `vocat.wasm`, hydrated via `blood-dom.js` + `blood-canvas2d.js`) with **6 tabs**: **Stations** (virtual VoCat dial/voice, intercom, volume, rename, timers), **Calendar** (upcoming schedule, recurrence, bulk-paste editor), **Notes**, **Log**, **Media** (debrid sources, LAN discovery, AirPlay PIN pairing, YouTube login/feeds, casting, playback history, and listening), and **System** (weather, pairing QR, provider auth, latency waterfall, revoke).

## Messaging, remote links, and security

![Pairing, messaging, and remote links](docs/public/diagrams/remote-and-messaging.svg)

- **Verified Delta Chat contacts only.** Pair via the household QR (`lark pair` or `/remote` → **System**).
- **Text-only off-device traffic.** Voice notes decode 100% locally in pure Blood (WAV via `lark_dsp`, M4A/M4B via `lark_media.M4aDecoder`, Ogg Opus/Vorbis/MP3/FLAC via `lark_media.AudioTrack` / `korotkoff`, zero `ffmpeg`), transcribe with **Parakeet**, and discard; Lark never sends audio attachments.
- **Speech stays on-host.** VAD, Smart Turn, Parakeet STT, and Phonon TTS all run locally inside `larkd` (staggered startup keeps steady RSS ~915 MB and 8.5 s capture peak ~1.42 GiB).
- **Scoped, revocable `/remote`.** Each `/remote` rotates the per-contact SHA-256 token behind OpenTunnel HTTPS; `/remote off` or revoke tears down the tunnel and drops all tokens.
- **Trusted LAN boundary.** `LARK_TOKEN` gates device `HELLO`, admin `/api/`, and push OTA `/ota/upload`.

## Invariants

- **Single native Blood process, zero IPC hop.** Edge, UI, DB, weather, media, listening, LLM, router, and HTTP share one `larkd` process with structured concurrency.
- **Shared `lark_ui` layout & touch authority.** Host hit-testing, `/remote` WASM dial, and Xtensa LX7 device rendering compile from the same Blood crate — zero hit-box drift.
- **Audio and control beat frames.** Outbound priority is always keepalive > control > PCM interleaved with latest coalesced UI state/frame.
- **Tap to talk (with guarded follow-up).** Capture starts from a tap (or a bounded, proximity-gated 6 s hands-free follow-up) and ends automatically via Silero VAD + Smart Turn (or manual Send/Cancel).
- **Pure-Blood verification gate.** `./blood/bin/lark check` validates `bandage`, all 14 Blood crates (with `0` `blood lint` findings), firmware Blood tests + C ABI smoke, `pkg/git` repo hygiene/doc-sync, `pkg/xml` SVG diagrams, Bloody docs (`bloody check --strict`), and workflows with zero tracked shell scripts.

## Blood alignment status

All four phases of [ROADMAP.md](ROADMAP.md) are shipped on Blood `0.0.28`:
1. **15 capability-fenced crates & zero lint advice:** `lark_edge`, `lark_llm`, `lark_media`, `lark_core`, `lark_http`, and `lark_daemon` enforce least-privilege via `package.blood` + `bandage.toml`, with `0` `blood lint` findings, expanded `@budget(max_heap_allocs: 0)` checks, and exhaustive `pkg/verify` proofs.
2. **Pure-Blood `/remote` & zero-shell-out runtime:** Listen UI migrated into `lark_wasm` (`remote-hook.js` shrunk to a 564-LOC browser hardware bridge); `ffmpeg`, `gzip`, `git`, and `opencode` shell-outs eliminated via `lark_media`, `pkg/image`, `std.compress.gzip`, `pkg/git`, and native `pkg/http` OAuth/API-key auth.
3. **Platform alignment:** `pkg/abi` (`lark abi-gen`) emits C11 firmware wire headers with `_Static_assert` checks; `pkg/otel` + `otel.http` trace voice turns & HLS remux sessions; `.github/workflows/docs.yml` publishes Bloody docs + OpenAPI 3.1 (`docs/public/openapi.json`) to GitHub Pages.
4. **Firmware & KALLSUP Rev K:** Pure-Blood OTA/power/telemetry/peripherals in `firmware/blood_fw` (5,420 LOC), parameterized `LARK_BOARD=vocat|kallsup` with `firmware/boards/kallsup/` Rev K BSP, RFC 5545 ICS calendar import, cross-device listening handoff, and zero-LLM `ListenResume` fast-paths.

See [Testing](docs/content/reference/testing.md) for gate phases and test suites, and [ROADMAP.md](ROADMAP.md) for full prioritization.
