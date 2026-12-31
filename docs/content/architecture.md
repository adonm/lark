---
title: Architecture
description: 16-crate Blood workspace, capability fences, voice pipeline, unified media, 20-message wire v2, 18-table SQLite WAL, and 11 tools.
keywords: [architecture, crates, capabilities, bandage, sqlite, llm, wasm, vocat, otel, bs_proxy]
---

Lark runs as **one native Blood daemon (`larkd`, managed by `lark.service`)** on a Linux host (`ldd larkd` links only `libc` and `libm`, with optional runtime `dlopen("libvulkan.so.1")` in `lark_vk` for Vulkan 1.3 speech acceleration). ESP32-S3 room stations connect over a single LAN TCP port (`:8766`) speaking wire protocol **v2**.

![Lark system map](/lark/diagrams/system.svg)

## Workspace and capability fences

`blood/workspace.blood` pins `toolchain: "0.0.28"` across **16 capability-fenced crates** (~89.1k LOC host Blood + ~5.4k LOC Xtensa firmware Blood in `firmware/blood_fw/`, **zero `unsafe`**, **zero `extern "C"`** in host Blood crates, **zero `blood lint` advice findings**), with static boundary enforcement via `blood/bandage.toml` and `blood/blood-lint.json`.

```mermaid
graph TD
  CLI[lark_cli · HTTP + TUI + pkg/abi] -->|HTTP :8765| HTTP[lark_http · BoundServer + bs_proxy]
  CLI --> API[lark_api · std-only DTOs]
  DAEMON[lark_daemon · larkd + lark_vk + pkg/watch] --> HTTP
  DAEMON --> CORE[lark_core · Router + pkg/otel + pkg/metrics]
  DAEMON --> VK[lark_vk · Vulkan 1.3 FFI]
  HTTP --> CORE
  HTTP --> API
  HTTP --> WASM[lark_wasm · wasm32]
  CORE --> EDGE[lark_edge · TCP :8766 + speech]
  CORE --> LLM[lark_llm · TLS SSE + 11 tools]
  CORE --> MEDIA[lark_media · korotkoff + tls12]
  CORE --> DB[lark_db · bsqlite WAL v2]
  CORE --> API
  CORE --> PARSE[lark_parse · zero-cap parsers]
  DB --> API
  DB --> PARSE
  MEDIA --> PARSE
  LLM --> DB
  LLM --> PARSE
  EDGE --> PROTO[lark_proto · pure]
  EDGE --> DSP[lark_dsp · Fs]
  EDGE --> UI[lark_ui · std-only]
  EDGE --> ONNX[lark_onnx · blood-onnx]
  WASM --> UI
  WASM --> API
  FW[firmware/blood_fw · Xtensa LX7] --> UI
```

| Crate | Declared `caps` | FFI | Role & enforced boundary |
| --- | --- | --- | --- |
| `lark_api` | `[]` | None | `allow = ["std"]`: shared API/DTO types compiled for host and `wasm32`. |
| `lark_parse` | `[]` | None | `allow = ["std", "xml"]`: zero-cap RSS/Atom, ICS/calendar JSON, civil-date, and audio-metadata/ID3v2 parsers. |
| `lark_proto` | `[]` | None | Zero-dep wire protocol v2 codec (`0x4C` envelope, 20 messages). |
| `lark_ui` | `[]` | None | `allow = ["std"]`: shared Braun/TE 360 × 360 instrument UI for host, Xtensa LX7, and WASM. |
| `lark_wasm` | `[]` | `bw_*`, `blood_*` | Freestanding `wasm32-unknown-unknown` `blood-web` `/remote` island (`vocat.wasm`, 5 tabs). |
| `lark_dsp` | `[.Fs]` | None | `pkg/audio` WAV/resampler, adaptive room floor, speech chunking, synth, Phonon catalog. |
| `lark_onnx` | `[.Clock, .Fs, .Random, .Scheduler]` | None | Pure-Blood Cohere Transcribe 2.0 Nano Q4 STT (`blood-stt`), Silero VAD v6.3, Smart Turn v3.2, Phonon 31M TTS (`blood-onnx`). |
| `lark_vk` | `[.Env, .Scheduler]` | `dlopen` (`libvulkan.so.1`) | Sole `bnaga` consumer; WGSL → SPIR-V GPU GEMM accelerator, only imported by `lark_daemon`. |
| `lark_db` | `[.Clock, .Fs, .Random, .Stdio]` | None | Owns 18-table `pkg/bsqlite` WAL v2 store with periodic/shutdown checkpointing. |
| `lark_edge` | `[.Clock, .Fs, .Net, .Random, .Scheduler]` | None | TCP `:8766` terminal registry, `MSG_UI_STATE` + `blood-qr`, VAD/STT/TTS streaming, debug ring. Denies higher crates. |
| `lark_llm` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | None | Direct TLS SSE LLM client, `AuthStore`, 11 tools, `lark_web`. Touches only `lark_db` and HTTPS. |
| `lark_media` | `[.Clock, .Fs, .Net, .Process, .Random, .Scheduler]` | None | Sole consumer of `korotkoff` (MP3/FLAC/WAV/Ogg) + M4A/M4B demux + `tls12` (`MediaFetcher`). |
| `lark_core` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | None | Household `Router`, `pkg/metrics`, `pkg/otel`, fast-paths, unified playback/queue/handoff, `deploy_resume`, `deltachat`, `bloodstream`. |
| `lark_http` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | None | `BoundServer` + `RouterBuilder` + OpenAPI 3.1 (119 paths / 130 ops), `pkg/ratelimit`, thin `bs_proxy` adapter, `/remote` SSR/SSE. |
| `lark_daemon` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | `lark_vk`, `pkg/watch` | Sole server crate with `allow_ffi: true` (0 C/libs): confines `std.Unsafe` to `lark_vk`, `std.os.Libc` to `FsWatchService.Live`, provides `TunnelRunner.Live` & `pkg/log` sink, `pkg/semver` auto-OTA, `pkg/schedule`, `otel.http`, `http.Client.Reactor`, mDNS. |
| `lark_cli` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio, .Tty]` | `tui`, `terminal`, `git` | Native CLI, `pkg/tui`, `pkg/abi` (`lark abi-gen`), `pkg/git` repo hygiene/doc-sync, `pkg/xml` SVG checks, `lark puck-render`. |

## One voice turn, end to end

![One voice turn and endpointing clock](/lark/diagrams/voice-turn.svg)

1. **Tap → mic:** Firmware starts capture on `REC_CTRL(Start)` and streams 20 ms (640 B) 16 kHz mono s16le `REC_PCM` frames strictly FIFO over TCP from a 32-slot PSRAM ring, ending with `REC_END`.
2. **Endpointing:** Silero VAD v6.3 must agree with an adaptive room energy floor before a frame counts as speech. One quiet speculative STT probe launches after **180 ms** of silence; commit fires at **400 ms** when Smart Turn ≥ 0.90 and the transcript is complete, otherwise at **1.2 s** (**2.2 s** for hesitant fragments) or **20 s** monologue cap. See [Endpointing](./reference/endpointing.md).
3. **Zero-LLM fast-paths:** 1-tap **Call** intercom, spoken intercom, time, date, weather, timers, volume, TV/listening playback controls (pause/resume/stop, chapter skip, sleep timer, speed, Up Next queue, room handoff), ambient soundscapes, routines, and stop execute locally without touching an LLM.
4. **Model turn:** General speech routes to the shared `"household"` session in `lark_llm`. Live tool calls update the screen phase (`WEB`, `TIMER`, `NOTE`, `INTERCOM`, `CARD`). An 8 s stall or `429`/`503`/`403` before output retries once on fallback.
5. **Speech & playback:** Streaming sentences go to lock-free `Shared` Phonon TTS (43 ms TTFB, 4× real-time, 32-tap Blackman-sinc 24 → 16 kHz) with 1-ahead sentence prefetch and 250 ms prefill.

## Unified media engine, LAN proxy & pure-Blood listening

- **Unified playback & handoff (`lark_core/src/playback.blood`):** Movies/TV, YouTube, podcasts, and audiobooks share `PlaybackItem`, `PlaybackTarget` (`Browser` | `Vocat` | `Tv`), persistent Up Next `playback_queue`, and 1-tap / voice cross-device transfer.
- **Caching LAN proxy (`bloodstream/pkg/bs_proxy` + `lark_http.media_proxy`):** Generic RFC 9110 Range caching, `WaitFlag` block coalescing, seek-gen prefetching, HLS manifest rewriting, and MKV/MP4 → HLS VOD fMP4 remuxing live in `bloodstream/pkg/bs_proxy`; `lark_http` is a ~310-LOC adapter adding secret-prefix auth, token sync, `tls12` via `lark_media`, and `pkg/otel` spans.
- **Zero-interruption deploy auto-resume (`lark_core/src/deploy_resume.blood`):** Graceful shutdown snapshots the active LAN proxy secret, token table, live TV playback state, and active VoCat listening sessions (`runtime-resume.json`) so ~1 s restarts never drop streams.

See [Media & Listening](./media-and-listening.md) for the full streaming, library upload, and history retention model.

## Wire protocol v2

![Terminal wire protocol v2](/lark/diagrams/wire.svg)

One TCP connection on `:8766` carries all **20** message types (`10` Terminal → Host, `10` Host → Terminal) inside an 8-byte little-endian envelope (`0x4C`, `type`, `seq`, `length`; max 320 KiB) — zero UDP, zero `RESUME`, zero legacy pixel frames. All display rendering runs on-device via `MSG_UI_STATE` (`0x90`, ~120–350 B) driving shared `lark_ui` (60 FPS animations, 100 Hz VU bars, 0 ms press feedback, Now Playing screen). Keepalive `PING` runs every **12 s** awake / **30 s** asleep with a **75 s** read timeout. See [Wire Protocol v2](./reference/protocol.md).

## Data model (18 tables)

![Lark SQLite WAL v2 data model](/lark/diagrams/data-model.svg)

State lives in `~/.local/share/lark/lark.db` (`pkg/bsqlite` WAL v2, `0700` dir, `0600` file) across **18 tables**:

| Domain | Tables |
| --- | --- |
| Room & hardware | `stations`, `terminals`, `terminal_prefs`, `meta` |
| Conversation & memory | `sessions`, `messages`, `memory` (optimistic-versioned `shared` / `station:<id>`) |
| Scheduling & automation | `timers`, `calendar_events`, `routines` |
| Media, queue & checkpoints | `playback_checkpoints` (2,000-row finished-first cap), `listening_progress` (2,000-row finished-first cap), `playback_queue` (Up Next) |
| Local audiobook library & podcasts | `local_audiobooks`, `local_audiobook_tracks`, `local_audiobook_chapters`, `listening_bookmarks`, `podcast_subscriptions` |

## Agent and 11 tools

| Role | Default model |
| --- | --- |
| Primary (`lark`) | `opencode-go/deepseek-v4.1-flash-fast#max` |
| Fallback | `opencode-go/glm-5.3-fast` |
| Deep subagent (`deep`) | `opencode/gemini-4-neon#high` |

| Tool | Purpose |
| --- | --- |
| `lark_state` | Read household settings, stations (`owner_name`), terminals, timers, calendar, notes, and routines. |
| `lark_patch` | Write/delete shared notes, station settings, calendar events, timers, and saved routines. |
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

![Pairing, messaging, and remote links](/lark/diagrams/remote-and-messaging.svg)

- **Pure-Blood `/remote` UI:** Served from `larkd` HTTP `:8765` as a `blood-web` SSR + WASM island (`lark_wasm` → `vocat.wasm`, hydrated via `blood-dom.js` + `blood-canvas2d.js`) over JSON API + SSE with **5 primary tabs**: **Home** (stations, virtual VoCat dial, intercom, volume, timers), **Listen** (podcasts, audiobooks, local library upload, chapters, bookmarks, Up Next queue, mini-player + native `<dialog>` audio player), **Watch** (movies/TV/YouTube, debrid, TV cast/AirPlay PIN, Up Next queue, 1-tap TV transfer, history), **Plan** (Calendar with `.ics` bulk paste & Notes), and **System** (Daemon & Voice settings, pairing QR, auth, latency waterfall, and Activity Log).
- **Single household Delta Chat bot:** Pure-Blood IMAP/SMTP/OpenPGP bot (`"Lark"`); voice notes decode 100% locally in pure Blood (`lark_media` / `korotkoff` + M4A), transcribe locally via `blood-stt`, and reply text-only.
- **Scoped `/remote` links:** `/remote` rotates a SHA-256-hashed per-contact token behind OpenTunnel HTTPS; `/remote off` or **Revoke** stops the tunnel and invalidates every token.

## Embedded ESP32-S3 firmware (`blood-esp` + ESP-IDF 5.5)

- **Xtensa LX7 Blood core (`firmware/blood_fw/`, 5,361 LOC):** Compiled with `adonm/blood` (`xtensa-esp32s3` @ `61ec1b760`, 32-bit word-range slot lowering & loop-guard fixes) + `esp-clang`, yielding `liblark_fw.a` (`.text` `654,314 B`, `0` `.rodata.*.literal`, `0` `.tdata`/`.tbss`, weak hidden `__multi3`) and `lark.bin` (`1,497,536 B`, 64% app partition free).
- **Thin C HAL (`firmware/main/`, 4,515 LOC):** ESP-IDF 5.5 drivers (`lcd`, `touch`, `i2s`, `wifi`, `lwip`, `esp_ota`) bridged via `lark_fw_blood.h` and `pkg/abi` (`lark abi-gen`).

See [Blood Alignment](./blood-alignment.md) for the live Blood `0.0.28` alignment scorecard and [Roadmap](./roadmap.md) for upcoming Phases B1–B6.
