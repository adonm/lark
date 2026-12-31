# Architecture

Lark runs as **one native Blood daemon (`larkd`, managed by `lark.service`)** on a Linux host (`ldd larkd` links only `libc` and `libm`, with optional runtime `dlopen("libvulkan.so.1")` in `lark_vk` for GPU speech acceleration). It owns room stations, hardware terminals, local speech inference, endpointing, shared Braun/TE instrument UI state, live Open-Meteo weather, SQLite WAL v2 storage, direct TLS LLM streaming, TV/YouTube casting and LAN HLS proxying, pure-Blood podcast/audiobook streaming and local audiobook library indexing, a unified playback queue and cross-device handoff engine, a single household Delta Chat bot, HTTP & SSE, timers, calendar, saved routines, intercom, and `/remote`. ESP32-S3 terminals connect over a single TCP port (`:8766`) speaking wire protocol **v2**.

![Lark system map](docs/public/diagrams/system.svg)

## Workspace and code map

The Blood workspace (`blood/workspace.blood`) pins `toolchain: "0.0.28"` across **16 capability-fenced crates** (~89.1k LOC host Blood + ~5.4k LOC Xtensa firmware Blood in `firmware/blood_fw/`, **zero `unsafe`**, **zero `extern "C"`** in host Blood crates, **zero `blood lint` advice findings**, and zero shell scripts in the repository). `lark` CLI handles setup, deploy, firmware builds, flashing, fleet OTA, `pkg/abi` C11 header generation, `pkg/git` repo hygiene, `pkg/xml` SVG checks, Bloody docs checks, and git hooks natively.

| Path | Role |
| --- | --- |
| `blood/crates/lark_api/` | Zero-cap, `std`-only shared API/DTO crate (`MetricsSummary`, `MediaConfigPublic`, `ActiveMediaPlayback`, `ListenPlayback`, `PlaybackItem`, `PlaybackPlayOutcome`, `PlaybackHandoffOutcome`, `ListeningBookmark`, etc.) shared across `lark_db`, `lark_core`, `lark_http`, `lark_wasm`, and `lark_cli`. |
| `blood/crates/lark_parse/` | Zero-cap (`caps: []`, `allow = ["std", "xml"]`) pure parser crate owning RSS 2.0/Atom podcast feeds, RFC 5545 `.ics` & LLM calendar JSON, Howard Hinnant civil-date/time normalization, audio filename/MIME/slug sanitization, and ID3v2 tag decoding. |
| `blood/crates/lark_proto/` | Zero-cap, zero-dependency wire protocol v2 codec (`0x4C` envelope, 20 message types including `MSG_UI_STATE`). |
| `blood/crates/lark_dsp/` | `pkg/audio`-backed WAV & polyphase resampler helpers, adaptive room floor, speech chunking, chime/tune/ambient synth, Phonon voice catalog. |
| `blood/crates/lark_ui/` | Zero-cap `std`-only shared Braun/TE 360 × 360 round instrument engine & baked 11 px `Departure Mono` atlas (`state.blood`, `font_atlas.blood`, `draw.blood`, `render.blood`) compiled for host hit-testing, native Xtensa LX7 on-device rendering, and WebAssembly virtual dials. |
| `blood/crates/lark_wasm/` | Zero-cap freestanding `wasm32-unknown-unknown` `blood-web` island (`vocat.wasm`) compiled from `web.IslandHost`/`web.View`: SSR + in-place hydration for `/remote` (5 tabs: Home, Listen, Watch, Plan, System), persistent mini-player + native `<dialog>` audio player, virtual VoCat dial via `lark_ui` + `BWC2` Canvas 2D dirty-rect blits, 60 FPS ticker, 12-bar WebAudio VU, exact `HitBox` touch routing, Up Next queue, and calendar bulk-paste / `.ics` editor. |
| `blood/crates/lark_onnx/` | Pure-Blood Cohere Transcribe 2.0 Nano Q4 STT (`adonm/blood-stt` / `ears`), plus Silero VAD v6.3, Smart Turn v3.2, and Gradium Phonon 31M EN streaming TTS (32-tap Blackman-sinc 24 → 16 kHz) over `adonm/blood-onnx` (zero C / zero FFI). |
| `blood/crates/lark_vk/` | Optional runtime Vulkan 1.3 compute backend (`onnx.GpuAccel`) compiling WGSL INT8 (`dot4I8Packed`) & F32 tiled GEMM kernels via `Joseluk/bgpu` (`bnaga`) with VRAM weight caching and automatic CPU fallback (`LARK_ONNX_VULKAN=0` to disable, `LARK_VULKAN_IGPU=1` to opt into iGPUs). |
| `blood/crates/lark_db/` | Storage-only (`[.Clock, .Fs, .Random, .Stdio]`) pure-Blood `pkg/bsqlite` WAL v2 household database (18 tables) with periodic and shutdown WAL checkpointing. |
| `blood/crates/lark_edge/` | Capability-fenced TCP `:8766` edge server (no `.Env`, no `.Process`, no `.Stdio`, no FFI): terminal registry, native `MSG_UI_STATE` screen encoding + `adonm/blood-qr` Pair QR bits, capture/VAD/Smart Turn/blood-stt & Phonon TTS streaming, and 15-min opt-in debug audio ring. |
| `blood/crates/lark_llm/` | Capability-fenced direct TLS SSE LLM client (`AuthStore`, 11 in-process tools, `lark_web` Exa/Wikipedia/Gemini search, model failover); touches only `lark_db` and external HTTPS. |
| `blood/crates/lark_media/` | Isolated pure-Blood audio codec & media transport leaf crate (no `.Env`, no `.Stdio`, no FFI): sole consumer of `korotkoff` (MP3/FLAC/WAV/Ogg Vorbis/Opus), M4A/M4B demuxing, and `tls12` upstream TLS 1.2 fallback (`MediaFetcher`). |
| `blood/crates/lark_core/` | Household router, `pkg/metrics`, `pkg/otel` structured voice-turn & proxy tracing, zero-LLM fast-paths (intercom, timers, volume, media, listening/queue/sleep/handoff, routines), weather, calendar (with RFC 5545 `.ics` import), unified `PlaybackItem`/`PlaybackQueue`/`PlaybackTarget` engine (`bloodstream` casting, local audiobook scanner, podcast RSS, VoCat streaming, cross-device handoff), zero-interruption deploy auto-resume (`deploy_resume.blood`), board FSM, and pure-Blood Delta Chat voice/text bot. |
| `blood/crates/lark_http/` | `BoundServer` + compiled `RouterBuilder` HTTP `:8765`, generated OpenAPI 3.1 (`GET /openapi.json`, 119 paths / 130 ops), lock-free `pkg/ratelimit`, thin caching LAN media proxy adapter over `bloodstream/pkg/bs_proxy`, and `blood-web` SSR + SSE `/remote` server. |
| `blood/crates/lark_daemon/` | Thin `larkd` binary entrypoint (`entry: "lark_daemon.main"`): sole server crate importing `lark_vk` & `pkg/watch` (`allow_ffi: true`, 0 C/libs), `pkg/semver` (auto-OTA), `pkg/schedule`, `pkg/config`, `pkg/log`, `otel.http`, `http.Client.Reactor` pool, and mDNS. |
| `blood/crates/lark_cli/` | Native `lark` CLI, `pkg/tui` dashboard, `pkg/abi` C11 firmware header generator (`lark abi-gen`), `pkg/git` repo hygiene/doc-sync, `pkg/xml` SVG validator, Bloody docs gate, and Bloodshot Rev K CAD renderer (`lark puck-render`). |
| `firmware/blood_fw/` | Pure Xtensa LX7 Blood firmware crate (5,361 LOC, `caps: []`, `@budget(max_heap_allocs: 0)` hot paths) linked with shared `lark_ui` via `adonm/blood` (`xtensa-esp32s3` @ `61ec1b760`): owns display backlight/dim/overlay/dirty-rect policy, TTS jitter/pacing & energy accounting, wire codec, touch gestures, OTA HTTP upload/range/app-desc FSM, power/battery policy, telemetry formatting, KALLSUP rotary crown/halo/mute FSM, and main task loops. |
| `firmware/main/` & `firmware/boards/` | Thin ESP-IDF 5.5 hardware driver shim (4,515 LOC C) for ESP-VoCat v1.2 (`v0.38.0`) and KALLSUP Rev K (`LARK_BOARD=vocat\|kallsup`): LCD QSPI, touch I2C, ES7210/ES8311 I2S, Wi-Fi/lwIP, `esp_ota`, and `lark_fw_blood.h` HAL callbacks. |
| `assets/remote/` | Pure-Blood `blood-web` JS runtime bridges (`blood-dom.js`, `blood-canvas2d.js`), browser hardware hook (`remote-hook.js` + `voice-worklet.js` for WebAudio mic/playback, `<audio>`/`<dialog>`, MediaSession, chunked upload, SSE), and theme stylesheet (`page.css`). |
| `docs/` | [Bloody](https://bloodydocs.com/) documentation site (`docs/bloody.json`, `docs/content/`, `docs/public/openapi.json`, `docs/public/diagrams/*.svg`), validated in `lark check` and published to GitHub Pages. |
| `hardware/lark-puck/` | Experimental cordless **Lark KALLSUP Rev K** Bloodshot SDF CAD models, BOM, and studio renders. |

### Capability & Bandage dependency fences (`blood/bandage.toml`)

Every crate declares least-privilege `caps` in `package.blood`, with static boundary enforcement in `blood/bandage.toml` and `blood/blood-lint.json` (`"allow": []`, `"lexicon": true`):

| Crate | Declared `caps` | FFI | Enforced boundaries |
| --- | --- | --- | --- |
| `lark_api` | `[]` | None | `allow = ["std"]`; shared wire DTOs for host and `wasm32` |
| `lark_proto` | `[]` | None | Zero deps, zero I/O |
| `lark_ui` | `[]` | None | `allow = ["std"]`; shared across host, Xtensa LX7, `wasm32` |
| `lark_wasm` | `[]` | `bw_*`, `blood_*` | Freestanding `wasm32-unknown-unknown` island (`lark_api`, `lark_ui`, `web`) |
| `lark_dsp` | `[.Fs]` | None | `pkg/audio` helpers only |
| `lark_onnx` | `[.Fs, .Random, .Scheduler]` | None | Pure-Blood `blood-onnx` only |
| `lark_vk` | `[.Env, .Scheduler]` | `dlopen` (`libvulkan.so.1`) | Sole `bnaga` consumer; only imported by `lark_daemon` |
| `lark_db` | `[.Clock, .Fs, .Random, .Stdio]` | None | Owns `bsqlite` storage (shared only with `lark_llm` read-only auth) |
| `lark_edge` | `[.Clock, .Fs, .Net, .Random, .Scheduler]` | None | Denies `lark_db`, `lark_llm`, `lark_media`, `lark_core`, `lark_http`, `lark_daemon`, `lark_vk`; sole `qr` consumer |
| `lark_llm` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | None | Denies `lark_edge`, `lark_media`, `lark_core`, `lark_http`, `lark_daemon`, `lark_vk`, `lark_onnx` |
| `lark_media` | `[.Clock, .Fs, .Net, .Process, .Random, .Scheduler]` | None | Sole consumer of `korotkoff` + `tls12`; denies all higher crates |
| `lark_core` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | None | Owns `Router`, `pkg/metrics`, `pkg/otel`, `deltachat`, `bloodstream`, `bs_proxy` state; no FFI / `lark_vk` |
| `lark_http` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | None | Owns `BoundServer`, `RouterBuilder`, `ratelimit`, thin `bs_proxy` adapter, `/remote` SSR/SSE |
| `lark_daemon` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | `lark_vk`, `pkg/watch` | Sole server crate with `allow_ffi: true` (`std.Unsafe` confined to `lark_vk`, `std.os.Libc` confined to `FsWatchService.Live`, sole `pkg/log` sink) |
| `lark_cli` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio, .Tty]` | `tui`, `terminal`, `git` | Host operator binary (`pkg/abi`, `pkg/git`, `pkg/xml`, `pkg/image`) |

## One voice turn, end to end

![One voice turn and endpointing clock](docs/public/diagrams/voice-turn.svg)

1. **Tap → mic.** Firmware starts capture on `REC_CTRL(Start)` and streams 20 ms (640 B) 16 kHz mono s16le `REC_PCM` frames strictly FIFO over TCP from a 32-slot PSRAM ring, ending with `REC_END`.
2. **Endpointing.** Silero VAD v6.3 must agree with an adaptive room energy floor before a frame counts as speech. One quiet speculative STT probe launches after **180 ms** of silence; commit fires at **400 ms** when Smart Turn ≥ 0.90 and the transcript is complete, otherwise at the **1.2 s** cap (**2.2 s** for hesitant fragments) or **20 s** monologue cap. After a spoken answer, a guarded 6 s hands-free follow-up window can open with a proximity RMS floor and up to 3 turns. See [Endpointing](docs/content/reference/endpointing.md).
3. **Zero-LLM fast-paths.** 1-tap **Call** intercom, spoken intercom (`"tell <room> ..."` / `"announce ..."`), time, date, weather, timers, volume, TV/listening playback controls (pause/resume/stop, chapter skip, sleep timer, speed, Up Next queue, cross-room handoff), ambient soundscapes, routines, and stop execute locally without touching an LLM.
4. **Model turn.** General speech routes to the shared `"household"` session in `lark_llm`, tagged with the originating station and `owner_name`. Live tool calls update the screen phase (`WEB`, `TIMER`, `NOTE`, `INTERCOM`, `CARD`). An 8 s stall or `429`/`503`/`403` before output retries once on fallback.
5. **Speech & playback.** Streaming sentences go to lock-free `Shared` Phonon TTS (43 ms TTFB, 4× real-time, 32-tap Blackman-sinc 24 → 16 kHz) with 1-ahead sentence prefetch and 250 ms prefill. Outbound wire priority is keepalive > control > PCM interleaved with latest coalesced `UI_STATE`.

## Unified media engine, LAN proxy, and pure-Blood listening

- **Unified playback facade (`lark_core/src/playback.blood`):** Movies/TV (`media.blood`, `router_media.blood`), YouTube (`router_youtube.blood`), podcasts/audiobooks (`listening.blood`, `listen_vocat.blood`), and local uploaded audiobooks (`listen_library.blood`) share `PlaybackItem`, `PlaybackTarget` (`Browser` | `Vocat` | `Tv`), persistent Up Next `playback_queue`, and 1-tap / voice cross-device handoff (including TV-to-TV video transfer).
- **Casting (`bloodstream` + `lark_core.media`):** Resolves movies, TV episodes, and YouTube videos across configured debrid/Stremio providers and LAN-discovered TVs (`DLNA`, `AirPlay` with PIN pairing, `Google Cast`, `YouTube` lounge/device login).
- **Caching LAN media proxy (`bloodstream/pkg/bs_proxy` + thin `lark_http.media_proxy` adapter):** Generic RFC 9110 Range caching, `WaitFlag` in-flight block dedup, seek-gen prefetching, HLS manifest rewriting, local file Range serving, and on-the-fly MKV/MP4 → HLS VOD fMP4 remuxing live in `bloodstream/pkg/bs_proxy` behind a `ProxyFetcher` seam. `lark_http/src/media_proxy.blood` (~310 LOC) wires secret-prefix auth, token eviction sync, `tls12` fallback via `lark_media`, and `pkg/otel` spans.
- **Zero-interruption deploy auto-resume (`lark_core/src/deploy_resume.blood`):** Graceful shutdown atomically persists the active LAN proxy secret, registered proxy tokens, live TV playback state, and active VoCat listening sessions (`runtime-resume.json`, one-shot with TTL). On restart (~1 s), `MediaProxyServer` reuses the persisted secret and token table so TV streams continue seamlessly and VoCat rooms resume playback upon reconnect.
- **Podcasts & audiobooks (pure Blood):** Searches movies/TV, local audiobooks, Open Library / LibriVox audiobooks, and publisher RSS podcasts together (with collision detection). Local M4B/MP3/FLAC/OGG audiobooks uploaded via `/remote` are indexed in pure Blood (with `pkg/watch` auto-scan and chapter/duration/cover extraction) and streamed to `/remote`, LAN TVs, or ESP-VoCat speakers (`korotkoff` + M4A demux).
- **History & checkpoints:** `playback_checkpoints` and `listening_progress` retain up to **2,000** rows each in SQLite with **finished-first pruning**, while UI/SSE snapshots return **50** items and the LLM `lark_listen` history tool returns **25** items. Full resume lookups still search all 2,000 retained rows.

## Wire protocol v2

![Terminal wire protocol v2](docs/public/diagrams/wire.svg)

One TCP connection on `:8766` carries all **20** message types (`10` Terminal → Host, `10` Host → Terminal) inside an 8-byte little-endian envelope (`0x4C`, `type`, `seq`, `length`; max 320 KiB) — zero UDP, zero `RESUME`, zero legacy pixel frames. All display rendering runs on-device via `MSG_UI_STATE` (`0x90`, ~120–350 B) driving shared `lark_ui` (60 FPS animations, 100 Hz VU bars, 0 ms touch press highlights, on-device Now Playing screen). Reconnect sends `HELLO` and atomically replaces any prior session for that terminal ID. Keepalive `PING` runs every **12 s** awake and **30 s** asleep, with a **75 s** read timeout. See [Wire protocol v2](docs/content/reference/protocol.md).

## Data model

![Lark SQLite WAL v2 data model](docs/public/diagrams/data-model.svg)

State lives in `~/.local/share/lark/lark.db` (`pkg/bsqlite` WAL v2, `0700` dir, `0600` file) across **18 tables** (verified by `lark_db.SCHEMA_TABLES` and `lark check-repo --doc-sync-only`):

| Domain | Tables |
| --- | --- |
| Room & hardware | `stations`, `terminals`, `terminal_prefs`, `meta` |
| Conversation & memory | `sessions`, `messages`, `memory` (optimistic-versioned `shared` / `station:<id>`) |
| Scheduling & automation | `timers`, `calendar_events`, `routines` |
| Media, queue & checkpoints | `playback_checkpoints` (2,000-row finished-first cap), `listening_progress` (2,000-row finished-first cap), `playback_queue` (Up Next) |
| Local audiobook library & podcasts | `local_audiobooks`, `local_audiobook_tracks`, `local_audiobook_chapters`, `listening_bookmarks`, `podcast_subscriptions` |

Sibling directories under `~/.local/share/lark/`:
- `deltachat/` — single household pure-Blood Delta Chat store (`blood_dc.db`).
- `audiobooks/` — uploaded local audiobook library watched automatically via `pkg/watch`.
- `stt-models/` — SHA-256-verified Silero VAD, Smart Turn, Cohere Transcribe 2.0 Nano Q4 GGUF, and Phonon 31M EN models + `phonon-voices/`.

## Agent and 11 tools

`lark_llm` runs in-process inside `larkd` with direct tool execution and hot-reloaded `AuthStore` credentials (watched via `pkg/watch`):

| Role | Default model |
| --- | --- |
| Primary (`lark`) | `opencode-go/deepseek-v4.1-flash-fast#max` |
| Fallback | `opencode-go/glm-5.3-fast` |
| Deep subagent (`deep`) | `opencode/gemini-4-neon#high` |

| Tool | Purpose |
| --- | --- |
| `lark_state` | Read household settings, stations (`owner_name`), terminals, timers, calendar, notes, and routines. |
| `lark_patch` | Write/delete shared notes, station settings, calendar events, timers, and saved routines (with optimistic versioning). |
| `lark_web` | Live web search (Exa / Wikipedia / Gemini) and fetched page text with SSRF guard. |
| `lark_emit` | Send intercom announcements or push rich cards / messages to rooms. |
| `lark_audio` | Speak text, play chimes, or run ambient soundscapes on a station. |
| `lark_display` | Update screen brightness, sleep/wake state, or show status cards. |
| `lark_led` | Control hardware LED modes and colors (or KALLSUP warm halo ring). |
| `lark_calc` | Exact unit/math/date calculations without LLM arithmetic drift. |
| `lark_run` | Execute or manage saved multi-step household routines. |
| `lark_media` | Search movies/TV/YouTube, manage Up Next queue, cast to LAN TVs, and control TV playback/volume/transfer. |
| `lark_listen` | Search podcasts, audiobooks, and local library; manage subscriptions/bookmarks/queue; play on Browser, VoCat, or TV; inspect history. |

## Phone `/remote` and Delta Chat

![Pairing, messaging, and remote links](docs/public/diagrams/remote-and-messaging.svg)

- **Pure-Blood `/remote` UI:** Served from `larkd` HTTP `:8765` as a `blood-web` SSR + WASM island (`lark_wasm` → `vocat.wasm`, hydrated via `blood-dom.js` + `blood-canvas2d.js`) over JSON API + SSE (zero parallel PRG forms) with **5 primary tabs**:
  1. **Home** — station cards, virtual VoCat dial/voice, intercom, volume, timers, and quick routines.
  2. **Listen** — unified podcast/audiobook/local library search, subscriptions, drag-and-drop audiobook upload, chapter & bookmark navigation, Up Next queue, persistent mini-player, and native `<dialog>` audio player with sleep timer & speed controls.
  3. **Watch** — movie/TV/YouTube search, debrid sources, LAN TV discovery, AirPlay PIN pairing, Up Next queue, 1-tap TV Transfer, and playback history.
  4. **Plan** — **Calendar** (upcoming schedule, recurrence, bulk-paste / `.ics` import) and **Notes** (shared household memory).
  5. **System** — **Daemon & Voice** (weather, pairing QR, provider auth, latency waterfall, revoke) and **Activity Log**.
- **Single household Delta Chat bot.** One pure-Blood IMAP/SMTP/OpenPGP bot (`"Lark"`) serves every room. Pairing uses the QR code from `lark pair` or `/remote` **System**; unverified senders are ignored.
- **Text-only off-device traffic.** Voice notes decode 100% locally in pure Blood (WAV via `lark_dsp`, M4A/M4B via `lark_media.M4aDecoder`, Ogg Opus/Vorbis/MP3/FLAC via `lark_media.AudioTrack` / `korotkoff`), transcribe locally with **`blood-stt`**, and discard; Lark never sends audio attachments.
- **Scoped `/remote` links.** Sending `/remote` rotates a SHA-256-hashed per-contact token behind an ephemeral OpenTunnel HTTPS subdomain with strict CSP and CSRF headers; `/remote off` or **Revoke** stops the tunnel and invalidates every token.

## Embedded ESP32-S3 firmware (`blood-esp` + ESP-IDF 5.5)

- **Xtensa LX7 Blood core (`firmware/blood_fw/`, 5,361 LOC):** Compiled with `adonm/blood` (`xtensa-esp32s3` @ `61ec1b760`, 32-bit word-range slot lowering & loop-guard fixes) + `esp-clang`, producing `liblark_fw.a` (`.text` `654,314 B`, `0` `.rodata.*.literal`, `0` `.tdata`/`.tbss`, weak hidden `__multi3`) and `lark.bin` (`1,497,536 B`, 64% app partition free).
- **Zero-alloc hot paths & C11 ABI parity:** Real-time display, audio/jitter, and OTA routines carry `@budget(max_heap_allocs: 0)` and checked `ensures` postconditions, verified by `29/29` staged `blood-esp test`, `21/21` host unit/PBT/task-loop tests, C ABI smoke verification, and `pkg/abi` `lark abi-gen` `_Static_assert` headers.

## Blood alignment & next frontiers

See [docs/content/blood-alignment.md](docs/content/blood-alignment.md) for the live Blood `0.0.28` alignment scorecard and package map, and [ROADMAP.md](ROADMAP.md) for the completed milestones (**Phases 1–5**, **M0–M4**, **R0–R5**) and the next **Blood-Native Hardening & Idiomatic Excellence (Phases B1–B6)** roadmap.
