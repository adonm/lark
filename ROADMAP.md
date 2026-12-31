# Roadmap

Lark's Blood-native architecture roadmap — pushing compile-time capability least-privilege, zero-shell-out execution, shared Blood UI/ABI boundaries, first-party observability, event-driven watching, compiled HTTP routing, and KALLSUP Rev K hardware support — is **100% complete across Phases 1–5** on Blood `0.0.28`.

The browsable documentation site lives under `docs/` (`cd docs && bloody dev`) and publishes automatically to GitHub Pages via `.github/workflows/docs.yml`.

## Completed Milestones (Blood `0.0.28`)

### Phase 1 — Blood workspace decomposition & zero-advice hygiene ✅
- **15 capability-fenced workspace crates:** Split the former 53k LOC `lark_server` monolith into `lark_edge`, `lark_llm`, `lark_media`, `lark_core`, `lark_http`, and `lark_daemon`, confining `allow_ffi: true` (`lark_vk`) exclusively to `lark_daemon`, `korotkoff` + `tls12` exclusively to `lark_media`, and `bs_remux` exclusively to `lark_http` (enforced in `blood/bandage.toml`).
- **Zero `blood lint` findings:** Cleared all 107 lint advice items (`needless_clone`, `unused_needs`, `bool_param_flag`, `swappable_str_params`, `unmarked_copy`) with `"allow": []` in `blood/blood-lint.json`.
- **Zero-alloc `@budget` & `pkg/verify` proofs:** Added zero-allocation `@budget(max_heap_allocs: 0)` hot-path verification for `lark_ui` (`encode_ui_state_into` + zero-alloc `put_str16`), `lark_proto` (`REC_PCM` / `TTS_PCM` chunk framing), and `lark_media` (MP3 frame & M4A box header parsing), plus exhaustive BFS `verify.Model` proofs for media proxy cache/HLS eviction, audiobook multi-file queue transitions, and `AuthStore` OAuth refresh monotonicity.

### Phase 2 — Pure-Blood `/remote` frontend & zero-shell-out runtime ✅
- **Pure-Blood Listen UI in `lark_wasm`:** Migrated podcast/audiobook search, collision alerts, overlay dialog, multi-file queue controls, and history actions into `lark_wasm` (`listen.blood` + `draw_listen.blood` over `blood-web`), shrinking `assets/remote/remote-hook.js` from 951 LOC → **564 LOC** (minimal hardware/WebAudio/`<audio>`/`pagehide` bridge).
- **Zero `ffmpeg`, `gzip`, `git`, or `opencode` runtime shell-outs:**
  - `lark_cli/src/puck_render.blood`: pure-Blood `pkg/image` JPEG encoding + `std.compress.gzip` compression.
  - `lark_cli/src/{repo_check,check_ops,fw_ops}.blood`: pure-Blood `pkg/git` index, rev-parse, merge-base, tree-diff, and worktree status (dropping `.Process` from `run_repo_checks`).
  - `lark_core/src/dc_rpc.blood`: 100% pure-Blood voice-note decoding across WAV (`lark_dsp`), M4A/M4B (`lark_media.M4aDecoder`), and Ogg Opus/Vorbis/MP3/FLAC (`lark_media.AudioTrack` / `korotkoff`), dropping `.Process` and `.Random` from Delta Chat voice decoding.
  - `lark_cli/src/deploy_ops.blood`: native `pkg/http` RFC 8628 OAuth 2.0 device-code & `--key` API-key login persisted atomically into `~/.local/share/lark/auth-cache.json`.

### Phase 3 — Blood platform alignment (ABI, observability, TLS, docs) ✅
- **C11 firmware ABI header generation (`pkg/abi`):** Added `lark abi-gen [out.h]` (`lark_cli/src/abi_gen.blood`) using `@repr(C)` + `@derive(abi.C)` + `abi.c_header` with compile-time `_Static_assert` layout verification (`gcc -std=c11 -Wall -Wextra -Werror`).
- **Structured OpenTelemetry tracing (`pkg/otel` + `otel.http`):** Added `LarkTracer` (`lark_core/src/tracing.blood`) recording parent/child voice-turn span trees (`vad` → `endpoint` → `stt` → `llm.ttft` → `tts.ttfb` → `playback`) and media remux spans, with optional OTLP/HTTP export in `lark_daemon` when `OTEL_EXPORTER_OTLP_ENDPOINT` or `LARK_OTEL_ENDPOINT` is set.
- **Automated Bloody GitHub Pages & OpenAPI 3.1:** Added `.github/workflows/docs.yml` (`bloody check --strict` + `bloody build` → Pages) and `docs/public/openapi.json` documenting the `:8765` HTTP/SSE/media APIs.
- **TLS isolation:** Isolated `tls12` solely inside `lark_media` behind `MediaFetcher`, keeping `larkd` link-pure (`libc` + `libm`) while preserving an opt-in path for `pkg/tls.awslc` for internet-facing deployments.

### Phase 4 — Firmware Blood expansion, KALLSUP Rev K & household polish ✅
- **Firmware Blood expansion (`firmware/blood_fw/` → 5,420 LOC):** Migrated OTA HTTP header/range/app-desc validation & upload FSM (`ota.blood`), power/battery/sleep policy, telemetry formatting, and peripheral state machines into `firmware/blood_fw` (`0` `bandage --fail-on warn` findings, `18/18` unit/PBT tests, C11 ABI smoke verified).
- **Lark KALLSUP Rev K board target (`firmware/boards/kallsup/`):** Parameterized `firmware/CMakeLists.txt` (`LARK_BOARD=vocat|kallsup`) and added the Waveshare `ESP32-S3-Touch-LCD-1.85C` V2 BSP (`TCA9554`, `ST77916` QSPI, `CST816S`, `ES8311`/`ES7210`/`NS4150B`, Seesaw `0x36` rotary crown wired to `INPUT_KIND_ROTARY_DELTA = 6`, `GPIO43` mute switch, and `GPIO44` 12-LED `SK6812RGBW` warm halo rendered in pure Blood).
- **Household experience & multi-room polish:** Added RFC 5545 `.ics` calendar import (`parse_ics_calendar`, `Router.import_calendar_ics`, `POST /remote/api/calendar/import_ics`, auto-detected in `/remote` bulk paste), seamless cross-device listening handoff (`Router.listen_handoff`, `POST /remote/api/listen/handoff`), and zero-LLM `ListenResume` local voice fast-paths (`"resume my podcast"`, `"continue my audiobook"`).

### Phase 5 — Event-driven `pkg/watch`, compiled `RouterBuilder` + OpenAPI, and deterministic test layers ✅
- **Event-driven `pkg/watch` (`inotify`/`epoll`):** Added `lark_daemon/src/fs_watch.blood` (confined to `lark_daemon` in `blood/bandage.toml`, zero external libs) replacing steady-state `stat()` mtime polling in `AuthStore` and `RemoteAssetCache` and waking background auto-OTA immediately on firmware image writes.
- **Compiled `pkg/http` `RouterBuilder` & generated OpenAPI 3.1:** Replaced catch-all `/*rest` routing in `lark_http/src/server.blood` with the canonical `lark_http/src/routes.blood` table driving `http.RouterBuilder`, `GET /openapi.json`, `larkd --print-openapi`, and `docs/public/openapi.json` (verified in CI and published on GitHub Pages via Bloody).
- **Deterministic test layers & CLI parser hygiene:** Adopted `std.sys.Clock.Test`, `std.sys.Stdio.Capture`, and `http.Client.Stub` in `lark_cli` and `lark_daemon` test suites, and decomposed `lark_cli/src/main.blood` parsers to zero Bandage cognitive-complexity warnings.

## Media UX, Navigation & Local Audiobook Library Roadmap

### Phase M0 — Critical Bug & Data-Safety Fixes (Complete)
- **HTTP routes & API contracts:** Register missing `POST /remote/api/media/history/{resume,restart,remove}` routes, propagate `target`/`station_id` and `listen_history` in `remote_listen.blood`, and redact userinfo/query strings in `mask_endpoint_url`.
- **State & data integrity:** Clear `listening_queues` on `media_play`/`youtube_play`, preserve YouTube Lounge credentials in `upsert_cast_target`, fail loudly on corrupt `media_config` JSON, filter `youtube` targets appropriately in `select_saved_target`, pass `season`/`episode` in Quick Play, and guard empty `work_key` collisions.
- **Voice & VoCat hotfixes:** Stop `ListenResume` from killing its own stream with `speak_phrase`, wire VoCat `volume`/`volume_delta`/`mute`/`unmute`/`play` controls to `Router.set_volume`.
- **Browser audio & CSS hotfixes:** Fix light-mode invisible text (`--text` → `--fg`), eliminate book-switch checkpoint clobbering, keep finished books marked finished on close, harden resume seeking (`canplay` + `seekable`), and fix direct-URL history resume via `/remote/api/listen/handoff`.

### Phase M1 — Core Audio Engine, Decoders & Proxy Reliability (Complete)
- **Pure-Blood M4B/MP3 decoder fixes (`lark_media`):** Fix `M4aDecoder.open_stream` non-faststart `moov` scanning, 256 KB chunk-boundary AAC frames, `ES_Descriptor` flag bitmask, and add pure-Blood MP4/M4B chapter parsing (`chpl` / `chap`); fix `Mp3Stream` >256 KB ID3 tag skipping and Xing/VBRI duration + seeking.
- **VoCat streaming & handoff (`lark_core`):** Replace 200 ms single-slice pacing with burst catch-up buffer pacing; make `listen_handoff` cleanly stop playback on the prior room/TV; preserve/pause `VocatListenSession` during voice interruptions and auto-resume after non-media answers; wire `on_terminal_disconnected` and `audio_stop` cleanup.
- **Media proxy & RSS/Atom (`lark_http`, `lark_core`):** Fix RFC 9110 `200 OK` vs `206` handling and non-Range >4 MiB streaming, add authenticated `/remote/api/listen/stream` & `/remote/api/listen/cover` proxy endpoints for browser playback + artwork, fix AB-BA mutex ordering, and upgrade RSS parsing to support Atom `<entry>`, multiple `<enclosure>` tags, ISO 8601 dates, and episode listing (`GET /remote/api/listen/episodes`).

### Phase M2 — Logical Navigation Redesign & Modern Audiobook Player (`/remote`) (Complete)
- **Logical 5-tab top-level IA:** Reorganize `/remote` around daily task frequency — **Home** (rooms, timers, routines), **Listen** (promoted to first-class tab), **Watch** (Movies/TV + YouTube), **Plan** (Calendar + Notes sub-tabs), and **System** (Media Setup, Activity Log, Daemon & Voice) — with canonical `?tab=home|listen|watch|plan|system` URLs and compact Virtual VoCat dock by default.
- **Unified Output Selector & One-Tap Handoff:** Single device picker (`This Browser` · specific TVs · specific VoCat rooms) replacing three overlapping pickers, plus 1-tap transfer between browser, VoCat, and TV.
- **Persistent Cross-Tab Mini-Player & Native `<dialog>` Full Player:** Sticky bottom mini-player across every tab + accessible native `<dialog>` full player sheet (`closedby="any"`, `overscroll-behavior: contain`, ≥44px mobile touch targets) with dual chapter/book scrubber, `-15s`/`+30s` skip + smart pause rewind, speed (`0.75×`–`2.5×`), sleep timer (`15m`/`30m`/`60m`/end of chapter), Chapters/Tracks drawer, Bookmarks, Podcast Episode Browser, Media Session API lockscreen controls, and keyboard shortcuts.

### Phase M3 — Normalized Library DB, Local Audiobook Folder & Web Upload UI (Complete)
- **Normalized SQLite schema (`lark_db`):** Add dedicated tables for `local_audiobooks`, `local_audiobook_tracks`, `local_audiobook_chapters`, `listening_bookmarks`, and `podcast_subscriptions` alongside indexed `listening_progress` (supporting per-scope/per-station playback state, speed, and never pruning in-progress books).
- **Local Audiobook Folder & Pure-Blood Scanner (`LARK_AUDIOBOOK_DIR`):** Store unencumbered `.m4b`/`.mp3`/`.m4a` audiobooks in a local household folder (default `~/.local/share/lark/audiobooks`), automatically indexed via `pkg/watch` with pure-Blood chapter/tag/duration/cover extraction and HTTP Range 206 streaming to Browser, VoCat, and TV Cast.
- **Web Upload UI:** Drag-and-drop and multi-file upload inside the `Listen` tab (`POST /remote/api/listen/upload`) with title/author grouping, progress feedback, and zero external servers to maintain.

### Phase M4 — VoCat / KALLSUP On-Device Now Playing & Complete Voice Parity (Complete)
- **On-device Now Playing screen (`lark_ui`, `lark_pixel`, `lark_core`):** Add `TerminalMode.Listening` and a dedicated Now Playing screen showing title, chapter, progress ring/bar, and touch Play/Pause/`±15s`/Stop controls.
- **Physical hardware controls & voice parity:** Map KALLSUP rotary crown (twist = volume + overlay, click = Play/Pause) and VoCat buttons during listening; add zero-LLM voice fast-paths for audiobook/podcast pause/resume/stop, chapter skip, sleep timer, speed, and room handoff; align Virtual VoCat fast-paths and `lark_listen` LLM tools.

---

## Architecture Streamlining & Unified Media Engine (Phases R0–R5)

High-leverage consolidation cutting >14,000 LOC of legacy/duplicate code while adding zero-interruption deploys, universal media queues & handoff, compile-time API contracts, and thinner firmware HALs.

### Phase R0 — Zero-Interruption Deploy & Media Auto-Resume (Complete)
- **Graceful deploy snapshot (`lark_core/src/deploy_resume.blood`, `lark_http`, `lark_daemon`):** Atomically persists the active LAN media proxy secret, registered proxy tokens, live TV playback state, and active VoCat listening sessions (`runtime-resume.json`, one-shot with TTL) on graceful shutdown.
- **Seamless restart continuity:** `MediaProxyServer.start` reuses the persisted proxy secret and restores active token entries before accepting traffic so TV Range/HLS/remux streams continue across ~1s restarts without dropping; VoCat listening sessions auto-resume from their saved position as soon as the terminal reconnects.

### Phase R1 — Retire Legacy Server-Side RGB565 Renderer (`lark_pixel` & legacy wire frames) (Complete)
- **Single UI stack (`lark_ui`):** Delete `blood/crates/lark_pixel/` (~8,100 LOC), `lark_edge/src/fonts.blood`, and server-side RGB565/LZ4 strip/ticker/VU rendering branches now that all hardware runs native `lark_ui` over `MSG_UI_STATE` (`v0.32.0+`, deployed `v0.38.0`).
- **Keep QR encoding minimal:** Move `pack_qr_bits_hex` (`blood-qr`) directly into `lark_edge`, dropping `blood-woff`, `fibrin`, and frame `lz4` dependencies from `larkd`.
- **Firmware cleanup:** Remove obsolete `MSG_FRAME`/`MSG_TICKER`/`MSG_VU` handlers and strip-decoder C/Blood paths from `firmware/main/` and `firmware/blood_fw/`.

### Phase R2 — Unified Playback Session, Queue & Cross-Device Handoff Engine (Complete)
- **Unified media core (`lark_core`):** Consolidate Movies/TV (`media.blood`, `router_media.blood`), YouTube (`router_youtube.blood`), and Podcasts/Audiobooks (`listening.blood`, `listen_vocat.blood`) onto a shared `PlaybackItem` + `PlaybackQueue` + `PlaybackTarget` (`Browser` | `Vocat` | `Tv`) + unified `PlaybackHistory` facade.
- **Up Next queues & universal handoff:** Add persistent Up Next queue management and 1-tap / voice cross-device transfer across Browser, VoCat/KALLSUP rooms, and household TVs for all media types.

### Phase R3 — Shared `lark_api` DTO Crate & Simplified `/remote` RPC Layer (Complete)
- **Compile-time shared DTOs (`blood/crates/lark_api/`):** Introduce a zero-cap `lark_api` crate shared by `lark_core`, `lark_http`, `lark_wasm`, and `lark_cli`, eliminating manual JSON struct mirroring in `lark_wasm/src/types.blood` and `lark_cli/src/client.blood`.
- **Drop parallel PRG form path & shrink RPC boilerplate:** Remove `lark_http/src/remote_actions.blood` (`POST /remote/action`) and redundant `hidden_fields` form wrappers in `lark_wasm`, and factor repetitive `handle_*_reply` handlers in `lark_wasm/src/state.blood`.

### Phase R4 — Extract Generic Range/HLS/Remux Proxy Engine into `bloodstream` (Complete)
- **Upstream `bs_proxy` server/cache engine:** Move generic RFC 9110 Range caching, in-flight block dedup, seek-generation prefetching, HLS manifest rewriting, and MKV/MP4→fMP4 remux serving from `lark_http/src/media_proxy.blood` into `bloodstream/pkg/bs_proxy`.
- **Thin `lark_http` adapter:** Shrink `lark_http/src/media_proxy.blood` to secret-prefix auth, token eviction sync, and OTel wiring, and share the Range helpers across local audiobooks and podcasts.

### Phase R5 — Complete Firmware Display & Media Policy Migration into `firmware/blood_fw` (Complete)
- **Pure Xtensa Blood policy (`firmware/blood_fw`):** Move remaining display overlay/backlight/dirty-rect policy and media playback/jitter pacing state out of `firmware/main/display.c` and `firmware/main/media.c` into `firmware/blood_fw` with host PBT, `@budget(max_heap_allocs: 0)` checks, and regenerated `pkg/abi` C11 headers.
