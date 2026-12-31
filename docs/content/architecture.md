---
title: Architecture
description: System map, 10-crate Blood workspace, capability fences, voice pipeline, media/listening, wire protocol v2, data model, and 11 LLM tools.
keywords: [architecture, crates, capabilities, bandage, sqlite, llm, wasm, vocat]
---

Lark runs as **one native Blood daemon (`larkd`, managed by `lark.service`)** on a Linux host (`ldd larkd` links only `libc` and `libm`, with optional runtime `dlopen("libvulkan.so.1")` in `lark_vk` for Vulkan 1.3 speech acceleration). ESP32-S3 room stations connect over a single LAN TCP port (`:8766`) speaking wire protocol **v2**.

![Lark system map](/lark/diagrams/system.svg)

## Workspace and capability fences

`blood/workspace.blood` pins `toolchain: "0.0.28"` across **10 capability-fenced crates** (~93k LOC of Blood), enforced statically by `blood/bandage.toml` and `blood/blood-lint.json`.

```mermaid
graph TD
  CLI[lark_cli · HTTP + TUI] -->|HTTP :8765| SRV[lark_daemon · lark_http + lark_core]
  SRV --> PROTO[lark_proto · pure]
  SRV --> DSP[lark_dsp · Fs]
  SRV --> UI[lark_ui · std-only]
  SRV --> PIXEL[lark_pixel · pure]
  SRV --> WASM[lark_wasm · wasm32]
  SRV --> ONNX[lark_onnx · blood-onnx]
  SRV --> VK[lark_vk · Vulkan 1.3 FFI]
  SRV --> DB[lark_db · bsqlite WAL v2]
  WASM --> UI
  FW[firmware/blood_fw · Xtensa LX7] --> UI
```

| Crate | Declared `caps` | FFI | Role & enforced boundary |
| --- | --- | --- | --- |
| `lark_proto` | `[]` | None | Wire protocol v2 codec (`0x4C` envelope, 23 messages, `pkg/lz4`). |
| `lark_ui` | `[]` | None | `allow = ["std"]`: shared Braun/TE 360 × 360 instrument UI for host, Xtensa LX7, and WASM. |
| `lark_pixel` | `[]` | None | WOFF2 (`blood-woff`), `fibrin` shaping, `pkg/image`, `blood-qr`, RGB565-BE + `pkg/lz4`. |
| `lark_wasm` | `[]` | `bw_*`, `blood_*` | Freestanding `wasm32-unknown-unknown` `blood-web` `/remote` island (`vocat.wasm`). |
| `lark_dsp` | `[.Fs]` | None | `pkg/audio` WAV/resampler, adaptive room floor, speech chunking, synth, Phonon catalog. |
| `lark_onnx` | `[.Fs, .Random, .Scheduler]` | None | Pure-Blood Silero VAD v6.3, Smart Turn v3.2, Parakeet 0.6B INT8 STT, Phonon 31M TTS. |
| `lark_vk` | `[.Env, .Scheduler]` | `dlopen` (`libvulkan.so.1`) | Sole `bnaga` consumer; WGSL → SPIR-V GPU GEMM accelerator, only imported by `lark_daemon`. |
| `lark_db` | `[.Clock, .Fs, .Random, .Stdio]` | None | Owns 12-table `pkg/bsqlite` WAL v2 store with periodic/shutdown checkpointing. |
| `lark_server` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]` | `lark_vk` (`allow_ffi`) | Unified `larkd` (`lark_edge`, `lark_llm`, `lark_core`, `lark_http`, `lark_daemon`). Planned for Phase 1 split. |
| `lark_cli` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio, .Tty]` | `tui`/`terminal` (`allow_ffi`) | `deny` all server/DB/ONNX/Vulkan crates; operator CLI, `lark check`, and TUI. |

## Voice turn & zero-LLM fast-paths

![One voice turn and endpointing clock](/lark/diagrams/voice-turn.svg)

1. **Tap → mic:** `REC_CTRL(Start)` streams 20 ms (640 B) 16 kHz mono s16le `REC_PCM` frames strictly FIFO over TCP `:8766` from a 32-slot PSRAM ring, closing with `REC_END`.
2. **Endpointing:** Silero VAD v6.3 + adaptive room energy floor gate speech. A single quiet Parakeet STT probe runs after **180 ms** silence; commit fires at **400 ms** when Smart Turn ≥ 0.90 and the utterance is complete, else **1.2 s** (**2.2 s** for hesitations) or **20 s** monologue cap. Guarded 6 s hands-free follow-up supports up to 3 turns with a proximity RMS floor. See [Endpointing](./reference/endpointing.md).
3. **Zero-LLM fast-paths:** 1-tap **Call** intercom, spoken intercom (`"tell <room> ..."` / `"announce ..."`), time, date, weather, timers, volume, and stop execute locally.
4. **Model turn:** General speech routes to the shared `"household"` session in `lark_llm` (`AuthStore` hot-reload, fallback retry on 8 s stall or `429`/`503`/`403`).
5. **Speech & playback:** Lock-free `Shared` Phonon TTS (~43 ms TTFB, 4× real-time, 32-tap Blackman-sinc 24 → 16 kHz) with 1-ahead sentence prefetch and 250 ms prefill. Outbound priority: keepalive > control > PCM interleaved with latest coalesced `UI_STATE`.

## Wire protocol v2

![Terminal wire protocol v2](/lark/diagrams/wire.svg)

All **23** message types flow over one TCP `:8766` socket inside an 8-byte little-endian envelope (`0x4C`, `type`, `seq`, `length`; max 320 KiB). Reconnect sends `HELLO` and atomically replaces any prior session. See [Wire protocol v2](./reference/protocol.md).

## Data model (12 SQLite WAL v2 tables)

![Lark SQLite WAL v2 data model](/lark/diagrams/data-model.svg)

State lives in `~/.local/share/lark/lark.db` (`pkg/bsqlite` WAL v2, `0700` dir, `0600` file):

| Domain | Tables |
| --- | --- |
| Room & hardware | `stations`, `terminals`, `terminal_prefs`, `meta` |
| Conversation & memory | `sessions`, `messages`, `memory` (optimistic-versioned `shared` / `station:<id>`) |
| Scheduling & automation | `timers`, `calendar_events`, `routines` |
| Media & listening | `playback_checkpoints` (2,000-row finished-first cap), `listening_progress` (2,000-row finished-first cap) |

## Agent & 11 tools

| Role | Default model |
| --- | --- |
| Primary (`lark`) | `opencode-go/deepseek-v4.1-flash-fast#max` |
| Fallback | `opencode-go/glm-5.3-fast` |
| Deep subagent (`deep`) | `opencode/gemini-4-neon#high` |

| Tool | Purpose |
| --- | --- |
| `lark_state` | Read stations, household settings, terminals, messages, notes, timers, calendar, routines, and media state. |
| `lark_patch` | Update stations, weather, volume, optimistic-versioned notes, timers, and calendar events. |
| `lark_web` | Exa MCP search (with Gemini fallback), Wikipedia REST, or SSRF-safe HTML fetch (`pkg/cache` LRU). |
| `lark_emit` | Speak a line on a station or send room-to-room intercom. |
| `lark_audio` | Sample-exact metronome, chime/tune synth, ambient soundscape, or stop. |
| `lark_display` | Render structured `CustomCard` readouts, adjust brightness, or clear cards. |
| `lark_led` | Drive board status LED patterns and RGB colors. |
| `lark_calc` | Deterministic arithmetic, unit conversions, and date math. |
| `lark_run` | Create, list, delete, and execute saved multi-step routines (`routines` table). |
| `lark_media` | Search movies/TV/YouTube, resolve debrid/YouTube streams, discover LAN TVs, cast, and control playback. |
| `lark_listen` | Unified search with media-type collision detection, podcast RSS & audiobook playback on TV/VoCat, and listening history. |

## Messaging, `/remote`, and security

![Pairing, messaging, and remote links](/lark/diagrams/remote-and-messaging.svg)

- **Verified Delta Chat contacts only**, text-only off-device traffic (incoming voice notes transcribe locally and discard).
- **`/remote` blood-web island** (`lark_wasm`): 6 tabs (**Stations**, **Calendar**, **Notes**, **Log**, **Media**, **System**), scoped per-contact SHA-256 tokens behind OpenTunnel HTTPS.
- **Trusted LAN boundary:** `LARK_TOKEN` gates device `HELLO`, admin `/api/`, and push OTA `/ota/upload`.

See [Blood Alignment](./blood-alignment.md) and [Roadmap](./roadmap.md) for active architectural improvements.
