# Lark Upgrade Changelog

Newest first; apply bottom-up (oldest entry to the newest) from the installation's starting state. Always back up `lark.db` and `lark.env` before mutating anything.

Entries below the v2 cutover were pruned once v2 installs no longer needed
them; the v1 record stays in git history.

---

## 2026-12-23 — Zero-Python, zero-Node, zero-C host: pure-Blood ONNX (`pkg/proto` + `pkg/blas`), `pkg/http` `BoundServer` + `http.HtmlBuf` `/remote` UI, and built-in Blood packages

### Affects
- Host / ONNX (`lark_onnx`): Replaces `blood/crates/lark_onnx/c/lark_onnx_shim.c` and the `libonnxruntime.so.1` runtime dependency with a 100% pure-Blood ONNX protobuf parser (`pkg/proto`) and cache-blocked `pkg/blas` tensor executor for Silero VAD v6.3 and Smart Turn v3.2. Removes `LARK_ORT_LIB` from `lark.service` and `allow_ffi` for `lark_onnx` across the workspace.
- HTTP & `/remote` (`lark_http`): Replaces the hand-rolled HTTP/1.1 socket reactor with Blood's `pkg/http` (`BoundServer`, `Exchange`, `Outcome.Pull`, `sse_event`, `sse_keepalive`, `Ticker`), replaces `web/remote/` (`app.js`, `index.html`, `page.css`, CDN `oat.min.css`) and `web/remote-ui/remote.test.mjs` (Node 26 + Playwright) with a pure-Blood server-rendered `/remote` UI (`http.HtmlBuf` / `http.SafeHtml`) + CSRF/Fetch-Metadata-hardened `POST /remote/action` form handler, and keeps all `/remote/api/*`, `/remote/events` SSE, and `/remote/pwa/*` endpoints intact.
- Built-in Blood packages & zero Python: Adopts `pkg/lz4` (`lark_pixel` canvas), `pkg/cache` LRU (`ttf.blood` glyph cache), `std.enc` percent codecs (`lark_http`/`lark_cli`), `@derive(std.Json)` (`lark_cli`), `pkg/config` dotenv parser (`lark_daemon`/`lark_cli`), `pkg/log` structured stderr logger (`lark_daemon`), and `pkg/xml` SVG validation (`lark check-diagrams`). Deletes `scripts/setup/lark_env.py`, `scripts/setup/systemd_units.py`, and `scripts/tests/test_setup_host_helpers.py` in favor of `lark host env|units` and `lark check-diagrams`.

### Breaking Changes
- `web/remote/`, `web/remote-ui/`, `scripts/setup/*.py`, `scripts/tests/`, and `blood/crates/lark_onnx/c/lark_onnx_shim.c` are removed; `./scripts/check.sh --remote-ui` and `LARK_ORT_LIB` / `LARK_REMOTE_DIR` are removed.

### How to Detect
- `systemctl --user cat lark.service` still contains `LARK_ORT_LIB=...`.

### Upgrade Steps
1. Run `./scripts/setup-host.sh` (or `~/.local/share/lark/lark deploy`) to rebuild `larkd`/`lark`, refresh `lark.service`, and restart the daemon.
2. Optional cleanup: remove unused `~/.local/share/lark/lib/libonnxruntime.so.1` if nothing else uses it.

### Verification
- `curl -s http://127.0.0.1:8765/health` reports `"ok": true`, `"stt": true`, `"tts": true`, `"smart_turn": true`.
- `~/.local/share/lark/lark status` shows `silero: ready`, `smart_turn: ready`, `stt: ready`, `tts: ready`, and all VoCat terminals online.

---

## 2026-12-23 — Pure-Blood host (`larkd`), pure-Blood TrueType fonts, and ESP-VoCat-only firmware

### Affects
- Host / Systemd / CLI: Native Blood daemon (`larkd`) and CLI/TUI (`lark`) replace the Node 26 TypeScript host (`brain/`). `larkd` runs headless `pkg/ui` board screens with a pure-Blood TrueType (`.ttf`) rasterizer (`LARK_FONT_REGULAR` / `LARK_FONT_BOLD`, Dogica fallback), `pkg/bsqlite` WAL, and direct `pkg/http` + `pkg/tls` LLM streaming.
- API & CLI: Adds `DELETE /api/terminals/:id`, SQLite persistence for `POST /api/terminals/:id/attach`, and `lark terminals [list|attach <id> <companion>|rm <id>]`.
- Firmware & Build: Drops ESP32-S3-BOX-3 (`firmware/boards/box3/`, `LARK_BOX3`, `scripts/board.sh`, `box3_spec`); ESP-VoCat v1.2 (`360×360` round, battery, +30 dB mic) is the sole supported firmware target.

### Breaking Changes
- `brain/` (Node/TypeScript host) and `firmware/boards/box3/` (`BOARD=box3` / `lark_box3.bin`) are removed.
- `scripts/build.sh` and `scripts/flash-usb.sh` target ESP-VoCat only.

### How to Detect
- `lark terminals` lists any `box3-*` terminal row.
- `systemctl --user cat lark.service` points `ExecStart` at Node/tsx instead of `~/.local/share/lark/bin/larkd`.

### Upgrade Steps
1. Unplug any retired BOX-3 board, run `./scripts/setup-host.sh` (or `~/.local/share/lark/lark deploy`), and confirm `lark.service` starts `larkd`.
2. Remove retired BOX-3 terminal rows:
   ```sh
   ~/.local/share/lark/lark terminals rm box3-<id>
   ```

### Verification
- `curl -s http://127.0.0.1:8765/health` reports `"ok": true`, `"stt": true`, `"tts": true`, `"smart_turn": true`.
- `~/.local/share/lark/lark status` lists only active `vocat-*` terminals online.

---

## 2026-12-20 — Unified Node 26 runtime (`lark.service`), wire protocol v2 (`0.28.0`), local Hex/Phonon speech, 3-way intercom, and `owner_name` (`4eb6821`)

### Affects
- Host / Systemd: Go `lark-edge` + Unix IPC (`edge.sock`) + `lark-brain` collapsed into one Node 26 service (`lark.service`); `lark-edge.service` and `lark-brain.service` removed.
- Speech: Local Hex STT (`hex service --embedded`, `parakeet_unified_en`) and local Gradium Phonon TTS (`ptts-openai-server`, `phonon-31m-en`, 10 curated voices) replace OpenCode Console Whisper/Grok.
- SQLite: Adds `companions.owner_name` and `timers.recur`; drops `stories` and `story_progress`.
- API / Tools / Web: Deletes Twee stories and Shazam (`shazamio-core`); adds `owner_name`, 3-way zero-LLM Phonon-TTS intercom (`/remote/api/intercom`, `lark intercom`, 1-tap Home `Call`, voice fast-path), and enforces `X-Lark-Remote-Token` header + JSON `Content-Type` CSRF protection on `/remote/api/*` mutations.
- Firmware: `v0.28.0` switches to TCP-only wire protocol `v2` (drops UDP/RTP, `RESUME`, `vad.c`, `RLE565`/`JPEG`) and configures ES7210 mic gain (+30 dB VoCat, +24 dB BOX-3).

### Breaking Changes
- Go `lark/` codebase, `lark-edge`, `lark-library`, `lark-ops`, `edge.sock`, and split systemd units are removed; `scripts/setup-host.sh` installs unified `lark.service` only.
- Wire protocol `v2` is incompatible with firmware `<= 0.27.0`; `lark.service` rejects v1 `HELLO` frames on `:8766` while boards remain reachable on HTTP `:80/ota/upload`.
- `stories` and `story_progress` SQLite tables, `/remote/api/story/*`, `lark_story`, `/story`, `/stories`, and `lark_audio.identify` (Shazam) are removed.
- Companion voices use the 10 curated Phonon voices (`juniper` default, `sterling` storytelling, `imogen`, `elise`, `zoey`, `aria`, `gideon`, `noah`, `troy`, `callum`).

### How to Detect
- `systemctl --user list-unit-files lark-edge.service lark-brain.service` lists old split units.
- `sqlite3 "file:$HOME/.local/share/lark/lark.db?mode=ro" "PRAGMA table_info(companions);"` lacks `owner_name`, or `sqlite_master` still contains `stories`/`story_progress`.
- `curl -s http://<board-ip>/status` reports `firmware` older than `0.28.0`.

### Upgrade Steps
1. Stop old split units and back up `lark.db`:
   ```sh
   systemctl --user stop lark-brain.service lark-edge.service
   systemctl --user disable lark-brain.service lark-edge.service
   rm -f ~/.config/systemd/user/lark-brain.service ~/.config/systemd/user/lark-edge.service
   rm -rf ~/.local/share/lark/{lark-edge,lark-library,lark-ops,edge.sock,lib,tts-models}
   rm -f ~/.local/share/lark/stt-models/{cohere-transcribe-2.0-nano-Q8_0.gguf,silero_vad_v5.onnx,smart-turn-v3.2-cpu.onnx}
   sqlite3 ~/.local/share/lark/lark.db ".backup '$HOME/.local/share/lark/lark.db.pre-v2.bak'"
   ```
2. Update `lark.db` schema and voices offline:
   ```sql
   ALTER TABLE companions ADD COLUMN owner_name TEXT NOT NULL DEFAULT '';
   ALTER TABLE timers ADD COLUMN recur TEXT NOT NULL DEFAULT '';
   DROP TABLE IF EXISTS story_progress;
   DROP TABLE IF EXISTS stories;
   UPDATE companions SET voice = 'juniper'
   WHERE voice NOT IN ('', 'juniper', 'sterling', 'imogen', 'elise', 'zoey', 'aria', 'gideon', 'noah', 'troy', 'callum');
   PRAGMA integrity_check;
   ```
3. Ensure `hex` (`~/.local/bin/hex`) and `ptts-openai-server` (`~/.local/share/lark/bin/ptts-openai-server`) are installed, then run `./scripts/setup-host.sh` and wait for `lark.service` to report `models_ready: true` and listen on TCP `:8766`.
4. Build and push `v0.28.0` to each board (`lark.service` must already be listening on `:8766` so `WELCOME` confirms OTA within 45 s):
   ```sh
   ./scripts/build.sh vocat && ./scripts/build.sh box3
   ~/.local/share/lark/lark ota --no-build --board vocat <vocat-ip>
   ~/.local/share/lark/lark ota --no-build --board box3 <box3-ip>
   ```

### Verification
- `~/.local/share/lark/lark doctor` prints `Doctor: all checks passed`.
- `~/.local/share/lark/lark status` shows `models_ready` (`stt=ready tts=ready smart_turn=ready silero=ready`) and all boards online with `fw=0.28.0`.
- `curl -s http://<board-ip>/status` reports `"firmware":"0.28.0"`, `"connected":true`, `"ota_pending":false`.

---

## 2026-12-17 — OpenCode Console Whisper STT and Grok TTS; remove local Parakeet/Supertonic GPU stack

**Superseded — no action.** Replaced by the 2026-12-20 local Hex STT + Gradium Phonon TTS unified runtime entry above.

### Affects
- Host: `lark-edge` and `lark-brain` rebuild; Vulkan/GPU build and runtime dependencies removed; local Silero VAD v6.3 and Smart Turn v3.2 remain on CPU.
- Config: `~/.config/lark/lark.env` (`GGML_VK_VISIBLE_DEVICES` and `TTS_MODEL_DIR` retired; optional `OPENCODE_API_KEY` or existing OpenCode OAuth login used for Console speech).
- SQLite: `companions.voice` values in `~/.local/share/lark/lark.db`.
- API/CLI: `GET /health` model map keys renamed from `parakeet`/`supertonic` to `stt`/`tts`; `lark status` prints `stt`/`tts`; voice IDs replaced across `/api/companions`, `lark_patch`, and voice menus.
- Web/Remote: `/remote` voice buttons show the 10 Grok voices and Diagnostics privacy copy reflects OpenCode Console transcription.

### Breaking Changes
- Local Parakeet STT (Vulkan GPU, `transcribe.cpp`/GGML) and local Supertonic 3 TTS (CPU ONNX) are removed. `scripts/build-parakeet.sh`, `scripts/lib/spirv.sh`, `setup-host.sh --gpu-index`, and `docs/stt-speed.md` are gone.
- Speech recognition now calls OpenCode Console Whisper (`whisper-large-v3-turbo`) and speech synthesis streams 24 kHz PCM from OpenCode Console Grok TTS (`grok-voice-tts-1.0`) over HTTPS (`https://opencode.ai/inference/openai/v1`). Voice turns and clicked Diagnostics transcriptions now send speech audio to OpenCode Console; local debug WAV captures still remain on disk under `~/.local/share/lark/debug/` unless transcribed.
- The 10 Supertonic voice IDs (`f1`–`f5`, `m1`–`m5`) are replaced with 10 curated Grok voices: `eve` (default), `orion` (storytelling), `ara`, `rex`, `sal`, `leo`, `luna`, `cosmo`, `rigel`, `sirius`.
- Edge model health keys are renamed from `parakeet` and `supertonic` to `stt` and `tts` (`GET /health` still exposes top-level booleans `stt` and `tts`).
- `lark-edge` authenticates to OpenCode Console via `OPENCODE_API_KEY` if set, otherwise read-only from active `opencode` OAuth credentials in `~/.local/share/lark/opencode/lark-brain.db` or `~/.local/share/opencode/opencode.db`. Missing credentials report `stt`/`tts` as `error` at startup.

### How to Detect
- `sqlite3 "file:$HOME/.local/share/lark/lark.db?mode=ro" "SELECT id, voice FROM companions WHERE voice NOT IN ('', 'eve', 'orion', 'ara', 'rex', 'sal', 'leo', 'luna', 'cosmo', 'rigel', 'sirius');"` returns rows (`f1`–`f5`/`m1`–`m5`).
- `grep -E '^(GGML_VK_VISIBLE_DEVICES|TTS_MODEL_DIR)=' ~/.config/lark/lark.env` matches obsolete keys.
- `curl -s http://127.0.0.1:8765/health` still lists `parakeet` or `supertonic` inside `models`.

### Upgrade Steps
1. Stop both services and back up `lark.db` and `lark.env`:
   ```sh
   systemctl --user stop lark-brain.service lark-edge.service
   cp -a ~/.config/lark/lark.env ~/.config/lark/lark.env.bak
   sqlite3 ~/.local/share/lark/lark.db ".backup '$HOME/.local/share/lark/lark.db.bak'"
   ```
2. Remap old Supertonic voice IDs in `~/.local/share/lark/lark.db` while the brain is stopped:
   ```sql
   UPDATE companions
   SET voice = CASE voice
     WHEN 'f2' THEN 'eve'
     WHEN 'f1' THEN 'eve'
     WHEN 'f3' THEN 'eve'
     WHEN 'f4' THEN 'eve'
     WHEN 'm5' THEN 'orion'
     WHEN 'f5' THEN 'luna'
     WHEN 'm4' THEN 'ara'
     WHEN 'm1' THEN 'sirius'
     WHEN 'm2' THEN 'leo'
     WHEN 'm3' THEN 'rex'
     ELSE 'eve'
   END
   WHERE voice NOT IN ('eve', 'orion', 'ara', 'rex', 'sal', 'leo', 'luna', 'cosmo', 'rigel', 'sirius');
   PRAGMA integrity_check;
   ```
   Require `integrity_check` to return `ok`.
3. Edit `~/.config/lark/lark.env`: remove `GGML_VK_VISIBLE_DEVICES` and `TTS_MODEL_DIR` if present. Optionally add `OPENCODE_API_KEY=<key>` (or rely on an active signed-in OpenCode OAuth credential in `~/.local/share/lark/opencode/lark-brain.db` or `~/.local/share/opencode/opencode.db`). Optional overrides: `LARK_CONSOLE_BASE_URL`, `LARK_STT_MODEL`, `LARK_STT_LANG`, `LARK_STT_PROMPT`, `LARK_TTS_MODEL`, `LARK_TTS_LANG`, `LARK_TTS_SPEED`.
4. Rebuild and deploy both host services (no `--gpu-index` flag):
   ```sh
   ./scripts/setup-host.sh
   ```
5. Optional disk cleanup after verification (frees local Parakeet + Supertonic weights and Vulkan build cache; keep `silero_vad_v6.3.onnx` and `smart-turn-v3.2-gpu.onnx` inside `~/.local/share/lark/stt-models/`):
   ```sh
   rm -rf ~/.local/share/lark/tts-models \
          ~/.cache/lark/parakeet-native \
          ~/.local/share/lark/stt-models/parakeet-unified-en-0.6b-Q8_0.gguf
   ```

### Verification
- `curl -s http://127.0.0.1:8765/health` reports `"ok": true`, `"stt": true`, `"tts": true`, `"smart_turn": true`, and `models` keys `stt`, `tts`, `smart_turn`, `silero` all `"ready"`.
- `~/.local/share/lark/lark doctor` prints `Doctor: all checks passed` and exits `0`.
- `sqlite3 "file:$HOME/.local/share/lark/lark.db?mode=ro" "SELECT id, name, voice FROM companions;"` shows only valid Grok voice IDs.
- A tap-to-talk voice turn transcribes via Console Whisper and replies smoothly via streamed Console Grok TTS.

---

## 2026-11-29 — firmware 0.26.0: tap-to-talk only; listening mode removed

### Affects
- Devices: firmware `0.26.0` on vocat and box3.
- Host: `lark-edge` and `lark-brain` rebuild; one SQLite column drop.
- Remote: `/remote` page, `/remote/api/listen`, and companion API/tool payloads.

### Breaking Changes
- Listening mode is gone. Every voice turn starts with a tap on the home screen; a capture ends on Send, Cancel, endpointing, the 6 s no-speech discard, or the 60 s cap. Playback never reopens the microphone, there is no 30 s window, follow-up grace, or companion-name matching.
- `companions.listening` is removed from the schema and from `/api/companions`, `PATCH /api/companions/<id>`, `lark_patch`, `/api/diagnostics`, and remote snapshots. The `/remote` page loses its listening toggle.
- `POST /remote/api/listen` is removed and returns `404`.
- Edge `turn.commit` no longer sends `listen_window`; `terminal.rec_start` no longer accepts `listen_window`, `window_s`, `follow_up_grace_ms`, or `companion_name`.
- Wire values are retired, not renumbered: status `1` is now `LARK_STATE_RESERVED1` and recording target bit 6 is now `LARK_REC_TARGET_RESERVED6`. The protocol version and message layouts are unchanged.
- Firmware removes the listen recording mode, `AUDIO_LISTEN_MAX_SECONDS`, and the 305 s cap. The ordinary 60 s device cap remains.

### How to Detect
- A board reports `firmware` below `0.26.0`.
- `PRAGMA table_info(companions);` still lists `listening`.
- `POST /remote/api/listen` returns `200` instead of `404`.
- `/api/companions` still includes `listening`.

### Upgrade Steps
1. Stop `lark-brain` and `lark-edge`, back up `lark.db` and `lark.env`.
2. Apply the offline schema change while the brain is stopped:
   ```sql
   ALTER TABLE companions DROP COLUMN listening;
   PRAGMA integrity_check;
   ```
   Require `integrity_check` to return `ok`. `DROP COLUMN` needs SQLite 3.35 or newer; if the executor is older, rebuild `companions` without `listening` and copy every remaining column unchanged.
3. Rebuild and deploy both host binaries.
4. OTA each board, canary one vocat first: `./scripts/lark ota <ip>`, then the rest and any BOX-3.

### Verification
- `/status` reports `firmware: "0.26.0"`, `connected: true`, `ota_pending: false`.
- `GET /api/companions` has no `listening` key and `POST /remote/api/listen` returns `404`.
- A tap opens Cancel/Send, Send commits one turn, Cancel discards it, and playback ends on idle without reopening the mic.
- `PRAGMA table_info(companions);` has no `listening`; `lark doctor` and `./scripts/check.sh` stay clean.

---

## 2026-11-27 — firmware 0.25.0: edge naming, strict RESUME token, narrower URL schemes

### Affects
- Devices: firmware `0.25.0` on vocat and box3.
- Host: `lark-edge` from this commit; protocol bytes and message layouts are unchanged.

### Breaking Changes
- The `bridge` protocol vocabulary is now `edge`: `LARK_WELCOME_FLAG_EDGE_EP`, `LARK_CAP_EDGE_ENDPOINT`, and `LARK_REC_TARGET_EDGE_EP` keep their original bit values, so 0.24.0 boards interoperate in both directions.
- `RESUME` now requires the 16-byte token issued in `WELCOME`; a mismatch is rejected as unknown-terminal and falls back to a fresh `HELLO`. Firmware has sent this token since 0.12.0, so no board behaviour changes.
- `CONFIG_LARK_URL` accepts only `lark://host[:port]`, `http://host[:port]` and bare `host[:port]`. `https://`, `ws://` and `wss://` are rejected at boot.
- Retired wire fields are named `reserved*` in the generated headers and `docs/protocol.md`; offsets and values are unchanged.

### How to Detect
- `GET /status` reports `firmware` below `0.25.0`.
- A board built with an `https://`, `ws://` or `wss://` URL never reaches `connected: true`.

### Upgrade Steps
1. If `firmware/sdkconfig.local` uses `https://`, `ws://` or `wss://`, rewrite `CONFIG_LARK_URL` as `http://<host>:8765` or `lark://<host>:8766`.
2. Rebuild and OTA: canary one vocat, then the remaining boards.
3. No host, config, database or API step.

### Verification
- `/status` reports `firmware: "0.25.0"`, `connected: true`, `ota_pending: false`, `reset_reason: "sw"`.
- A forced reconnect resumes without a fresh `HELLO` rejection; frames, touch, TTS and `lark doctor` stay clean.

---

## 2026-11-27 — firmware 0.24.0: push-only OTA and a smaller image

### Affects
- Devices: firmware `0.24.0` on vocat and box3.
- Host: no change. `lark ota` already pushes to `POST /ota/upload`.

### Breaking Changes
- The device's `POST /ota` pull route is gone; a recovery flow must use `POST /ota/upload` or USB.
- The firmware no longer links the HTTPS client, `esp_https_ota`, the Mozilla certificate bundle or the TLS stack. Plain-HTTP `esp_http_server` still serves `/status`, `/ota/upload` and `/reboot`.
- IPv6, mDNS queries and softAP/DHCP-server support are disabled; the boards are STA-only IPv4.

### How to Detect
- `GET /status` reports `firmware` below `0.24.0`, or `POST /ota` still returns `200`/`502` instead of `404`.

### Upgrade Steps
1. Push each board: `./scripts/lark ota --no-build <ip>` (add `--board box3` for a BOX-3). Canary a vocat first.
2. No host, config or database step.

### Verification
- `/status` reports `firmware: "0.24.0"`, `connected: true`, `ota_pending: false`, `reset_reason: "sw"`.
- Frames, touch, TTS and `lark doctor` remain clean.

---

## 2026-11-27 — firmware 0.23.0: transport split and mDNS removal

### Affects
- Devices: firmware `0.23.0` on vocat and box3.
- Host: no change. Protocol, wire bytes and `/status` fields are unchanged.

### Breaking Changes
- None. Boards still register their IP in `HELLO`; nothing resolved `<device-id>.local`, and the unused mDNS responder is gone.
- `net_client.c` is now session logic only; socket setup, TCP framing, the wake pipe and RTP uplink live in `net_transport.c`. No external interface changed.

### Upgrade Steps
1. OTA both board types as usual (canary vocat first, then box3).

### Verification
- `/status` reports `firmware: "0.23.0"`, `connected: true`, `ota_pending: false`.
- Frames, touch input and TTS still work; `lark doctor` reports all checks passed.

---

## 2026-11-27 — separate library provisioner and one-time v2 metadata normalization

### Affects
- Host: `lark-edge`, new `lark-library`, and `~/.local/share/lark/lark.db` meta rows.
- Devices: no firmware change.

### Breaking Changes
- `lark-edge library` is gone. `lark library --download|--build` now runs the separate `lark-library` binary that `lark deploy` installs next to the edge.
- The brain no longer reads v1 metadata shapes. Before starting it against an old database, convert every `remote_route:*` row to camelCase (`companionId`, `routeName`, `url`, `localPort`, `profile`, `createdAt`) and every `remote_token:*` row to `{"hash": "<unchanged sha256>", "name": "<display name>"}`. Preserve hashes and URLs verbatim so issued `/remote` links keep working.
- Delta Chat history rows must carry the contact address in `messages.peer`; rows without it stay hidden rather than guessing from a display name.

### Upgrade Steps
1. Back up `lark.db`, then normalize the rows above while the brain is stopped.
2. Run `PRAGMA integrity_check;` and require `ok`.
3. Run `lark deploy` to install both binaries.

### Verification
- `lark library --plan` works and `ls ~/.local/share/lark/lark-library` exists.
- Restored `/remote` links authorize, and history shows both sides of the scoped chat.

---

## 2026-11-26 — firmware 0.22.0: instant reconnect and link reliability

### Affects
- Devices: firmware `0.22.0` on vocat and box3.
- Host: `lark-edge` and `lark-brain` rebuild. No config, database or wire-format change.

### Breaking Changes
- None. The protocol version and every wire byte are unchanged; `/status` only gains fields.

### How to Detect
- `GET /status` lacks `reset_reason`, `wifi_disconnects`, `reconnects` or `last_net_errno`, or reports firmware below `0.22.0`.
- After a board reboot, `lark doctor` takes 30–105 s to show it online and `journalctl --user -u lark-edge` reports `RejectOccupied`.

### Upgrade Steps
1. Deploy the server: `lark deploy`.
2. OTA each board with `lark ota --no-build <ip>`; add `--board box3` for a BOX-3.

### Verification
- `/status` reports `firmware: "0.22.0"`, `reset_reason`, `wifi_disconnects`, `reconnects`, `last_net_errno`, `connected: true` and `ota_pending: false`.
- A board reset reconnects in about 1 s with `terminal.connected ... reconnects=N` in the edge journal and no `RejectOccupied`.
- A sleeping board sends telemetry every 15 s; awake boards keep 5 s.

---

## 2026-11-26 — v2: Go edge + TypeScript brain

### Affects
- Host: systemd units, `~/.config/lark/lark.env`, `~/.local/share/lark/`, and the operator CLI.
- Devices: no firmware change. The v1 terminal protocol and wire bytes are unchanged.

### Breaking Changes
- The single `lark` server binary is gone. `lark-edge.service` (Go) owns terminals, speech models, capture DSP, OTA push, and bulk library builds; `lark-brain.service` (Node 26) owns HTTP, SQLite, Delta Chat, stories, timers, and embedded OpenCode.
- `lark-opencode.service` is removed. OpenCode runs in-process inside the brain through `@opencode/sdk`; there is no loopback `:49375` API, Basic-auth password, or `LARK_OPENCODE_URL`/`LARK_OPENCODE_PASSWORD` setting.
- OpenCode models are code defaults in `brain/src/opencode.ts`; the generated `opencode.jsonc`, `config/opencode/` plugins, and `setup-opencode-config.py` no longer exist. The brain imports the user's active `opencode` provider credential once, from `auth.json` or from the OpenCode SQLite store when the OAuth login lives only there.
- The local library no longer provisions itself on server launch. `lark library --plan` reads the plan; `lark library --download --build` provisions through `lark-edge`.
- Removed CLI commands: `serve`, `mcp`, `sim`, `device`, `stt-bench`. Kept: `status`, `doctor`, `companions`, `terminals`, `tunnels`, `capture`, `library`, `ota`, `deploy`.
- The Go live/QA/bench suites and their stub/fixture harness are removed. The gate now runs the TypeScript brain, including a real Go-edge ↔ TS-brain cross-process test.

### How to Detect
- `systemctl --user status lark.service lark-opencode.service` shows the v1 units, or `lark --help` lists `serve`/`mcp`.
- `~/.local/share/lark/lark` is an ELF binary rather than the CLI wrapper symlink.

### Upgrade Steps
1. Back up `lark.db` and `lark.env`.
2. Stop and disable the v1 units:
   ```sh
   systemctl --user disable --now lark.service lark-opencode.service
   ```
3. From the updated checkout, run:
   ```sh
   ./scripts/setup-host.sh
   ```
   It builds and installs `lark-edge`, runs `npm ci` for the brain, installs the `lark` CLI wrapper, renders and starts `lark-edge.service` and `lark-brain.service`, removes the retired unit files, and strips the old OpenCode password/URL keys from `lark.env`.
4. No database migration and no firmware flash. The brain creates the same schema the v1 server used and opens the existing `lark.db`; stale v1 OpenCode session ids are replaced on the next turn.
5. If you kept a custom `lark.env`, recheck it: `LARK_OPENCODE_*` and `OPENCODE_SERVER_PASSWORD` are ignored and removed; `LARK_DATA_DIR`, `LARK_EDGE_SOCK`, `LARK_DC_RPC_BIN`, and `LARK_REPO_DIR` are set by the units.

### Verification
- `systemctl --user is-active lark-edge.service lark-brain.service` both print `active`; `lark.service` and `lark-opencode.service` are gone.
- `lark doctor` reports all checks passed, including the edge socket and each model.
- `lark status` lists companions and terminals from the existing database; a paired terminal reconnects without re-pairing.
- `lark library --plan` reports the previously installed packs as `installed`.
- `./scripts/check.sh` and `./scripts/check.sh --remote-ui` pass.

---

## 2026-11-23 — Delta Chat Status-Update Wire Log Purge and QA Account Prune

### Affects
- Host / SQLite (`dc.db`) and `~/.local/share/lark/deltachat/` account dirs

### Breaking Changes
- None; one-time housekeeping. Do not remove trash tombstones.

### How to Detect
```sh
DB=~/.local/share/lark/deltachat/216ef3f6-f7b0-4e73-9cdc-c952af9ec643/dc.db
sqlite3 "file:$DB?mode=ro" "SELECT name, SUM(pgsize)/1048576 AS mb FROM dbstat GROUP BY name ORDER BY mb DESC LIMIT 5;"
sqlite3 "file:$DB?mode=ro" "SELECT COUNT(*), SUM(LENGTH(param))/1048576, SUM(state=20) FROM msgs WHERE param LIKE '%S=30%';"
```
A healthy account has single-digit `S=30` rows. Thousands means a panel echo or a stalled `smtp` queue.

### Upgrade Steps
1. Stop `lark-brain.service` and `lark-edge.service`. Reflink-backup the account dir (`cp -a --reflink=always`).
2. Delete the stale wire log and its queue, then vacuum:
   ```sql
   DELETE FROM smtp WHERE msg_id IN (SELECT id FROM msgs WHERE param LIKE '%S=30%');
   DELETE FROM smtp WHERE msg_id NOT IN (SELECT id FROM msgs);
   DELETE FROM msgs WHERE param LIKE '%S=30%';
   VACUUM;
   PRAGMA integrity_check;
   ```
   The `delete_messages` RPC only trashes rows (zeroed tombstones), so direct SQL is required to reclaim space.
3. Prune unreferenced accounts with a one-off `RemoveAccount` client (`DC_ACCOUNTS_PATH` must point at `~/.local/share/lark/deltachat`, service stopped). Keep the `dc_account_id`s still present in `companions`; remove QA companions first (`lark companions rm <id>`), then restart both services.

### Verification
- `PRAGMA integrity_check` returns `ok`; the `S=30` count is single-digit and `smtp` drains to 0.
- `lark status` lists the household companions.
