---
title: Operations Runbook
description: Day-to-day procedures for onboarding ESP-VoCat stations, push OTA, metrics, auth hot-reload, debug audio ring, and service triage.
tags: [reference]
keywords: [operations, ota, deploy, metrics, debug, auth, systemd, triage]
---

Day-to-day procedures for running, updating, inspecting, and troubleshooting a live Lark household host (`lark.service`) and its ESP-VoCat v1.2 room stations.

## 1. Onboarding a new ESP-VoCat v1.2

1. Ensure `firmware/sdkconfig.local` contains your Wi-Fi credentials, `CONFIG_LARK_URL`, and `CONFIG_LARK_TOKEN` (matching `LARK_TOKEN` in `~/.config/lark/lark.env`).
2. Build and flash over USB:
   ```sh
   lark fw build
   lark fw flash /dev/ttyACM0
   lark fw monitor /dev/ttyACM0
   ```
3. On first TCP `:8766` connection, `larkd` auto-registers the board as `station-<4hex>` (`Station <4HEX>`). Verify it came online and rename or reattach it cleanly:
   ```sh
   lark status
   lark rename station-9f1a Study
   lark owner study Sam
   ```
4. If replacing an existing room's board, reattach the new terminal to the existing station and remove the retired terminal so no duplicate device row remains:
   ```sh
   lark terminals attach vocat-<new> kitchen
   lark terminals rm vocat-<old>
   ```

## 2. Push OTA & rollback verification

OTA is push-only over HTTP `:80` (`/ota/upload`, gated by `LARK_TOKEN`). Firmware marks the newly flashed partition valid only after receiving `WELCOME` on TCP `:8766`; otherwise the ESP32 bootloader rolls back automatically after 45 seconds.

```sh
# 1. Build firmware and inspect embedded ESP-IDF app version
lark fw build
lark ota inspect firmware/build/lark.bin

# 2. Push and verify across one board or the entire VoCat fleet
lark ota push --all
# or target specific IPs:
lark ota push 192.168.1.42
```

For manual step-by-step verification:

```sh
lark ota verify <device-ip> esp-vocat <before_slot> <new_version>
```

## 3. Live telemetry (`pkg/metrics`) & benchmarks

`larkd` records lock-free counters, gauges, and latency histograms via Blood's `pkg/metrics`:

- **JSON summary:** `GET /api/metrics` (authenticated) returns `turns_total`, `fast_path_total`, `timers_fired_total`, `intercom_sent_total`, `terminals_online`, and `avg_ms` / `p50_ms` / `p95_ms` for `llm_turn_ms`, `tts_turn_ms`, and `turn_e2e_ms`.
- **Prometheus exposition:** `GET /api/metrics?format=prometheus` (or `Accept: text/plain`) exports Prometheus `0.0.4` text metrics.
- **Interactive dashboard:** `lark tui` → Tab **3 Timers & Models** shows live telemetry alongside active models and speech readiness.
- **Deterministic evals & microbenchmarks:**
  ```sh
  ./blood/bin/lark eval
  cd blood && unset CC && blood bench crates/lark_proto/ crates/lark_dsp/ crates/lark_pixel/ crates/lark_onnx/
  ```

## 4. LLM auth health & zero-downtime hot-reload

`larkd` watches OpenCode's auth files (`opencode.db`, `-wal`, `auth.json`, and refreshed `auth-cache.json`) and hot-reloads credentials automatically without restarting the daemon.

```sh
# Inspect provider readiness, auth kind, TTL, and refresh capability
lark auth

# Re-authenticate natively via pkg/http RFC 8628 OAuth device-code or --key (larkd picks up new tokens automatically)
lark auth login
```

Active model roles (`primary`, `fallback`, `deep`) can be inspected or swapped live without restart:

```sh
lark models
lark models set --primary opencode-go/deepseek-v4.1-flash-fast#max \
  --fallback opencode-go/glm-5.3-fast \
  --deep opencode/gemini-4-neon#high
```

## 5. Opt-in 15-minute debug audio ring

To diagnose endpointing, VAD, or STT issues without writing audio permanently to disk, enable the RAM-only circular buffer in `~/.config/lark/lark.env`:

```sh
LARK_DEBUG_AUDIO_RING=1
```

Restart `lark.service` (`systemctl --user restart lark.service`), reproduce the turn, and inspect or download the last 15 minutes (~28.8 MiB RAM cap) of captured 16 kHz mono WAV clips:

```sh
source ~/.config/lark/lark.env
curl -fsS -H "Authorization: Bearer $LARK_TOKEN" \
  http://127.0.0.1:8765/api/debug/audio | jq .
curl -fsS -H "Authorization: Bearer $LARK_TOKEN" \
  http://127.0.0.1:8765/api/debug/audio/<clip_id>.wav -o clip.wav
```

Remove `LARK_DEBUG_AUDIO_RING=1` (or set it to `0`) and restart when done.

## 6. Service triage, docs preview & disk hygiene

```sh
# Live daemon health, models, auth, stations, and terminals
lark status

# Recent structured daemon logs
journalctl --user -u lark.service -n 100 --no-pager

# Follow logs live while testing a voice turn
journalctl --user -u lark.service -f

# Rebuild native Blood larkd + lark + vocat.wasm, restart service, and verify readiness
lark deploy

# Preview or validate the in-repo Bloody docs site
(cd docs && bloody dev)
(cd docs && bloody check --strict)

# Reclaim stale Blood compiler cache objects (safe anytime)
blood cache prune --max-gb 4
```

State lives under `~/.local/share/lark/lark.db` (SQLite WAL) and `~/.local/share/lark/deltachat/`. Normal `lark deploy` never wipes either directory.
