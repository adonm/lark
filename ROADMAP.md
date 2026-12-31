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
