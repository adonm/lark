---
name: lark-upgrade
description: Upgrade existing Lark installations, companions, SQLite databases, and OpenCode sessions via the Lark server using changelog-style upgrade notes, or record new breaking changes.
---

# Lark Upgrade

## Policy

Lark carries **zero runtime migrations and zero backwards-compatibility shims**
in the codebase.

- Breaking changes append a dated entry to `references/changelog.md`.
- OpenCode agents execute upgrades directly on the host and through the live Lark server using those changelog entries.
- Never reintroduce runtime schema migrations, alias routes, or legacy fallbacks into TypeScript, JS, or firmware.
- Mark an entry whose features were later deleted with a bold
  `**Superseded — no action.**` lead. Retired names may appear inside such an
  entry; keep them out of live instructions.

## Upgrade an Installation

1. **Identify starting state and back up before mutating anything**
   - Inspect the running service (`systemctl --user status lark.service`), config (`~/.config/lark/lark.env`), and DB (`~/.local/share/lark/lark.db`).
   - Stop the service before copying or editing SQLite files:
     `systemctl --user stop lark.service`.
   - Back up the database (`sqlite3 ~/.local/share/lark/lark.db ".backup '<backup-path>'"`) and copy `lark.env` and `~/.local/share/lark/opencode/lark-brain.db`.

2. **Read `references/changelog.md` newest first, apply bottom-up**
   - Entries are ordered newest first; apply them from the oldest applicable entry up to the newest.
   - Do not skip intermediate entries unless the entry leads with
     `Superseded — no action.`

3. **Apply offline host, config, systemd, and SQLite steps**
   - Apply the changelog's filesystem renames, `lark.env` key updates, systemd unit updates, and SQLite schema/data SQL.
   - Run `./scripts/setup-host.sh` (or `~/.local/share/lark/lark deploy`), then confirm `lark.service` is active and `/health` reports ready.

4. **Upgrade companions and memory through the live server**
   - Authenticate HTTP requests with `X-Lark-Token: <LARK_TOKEN>` (from `lark.env`), or use the native `tools.lark.*` tools (`state`, `patch`, `library`, `emit`, `audio`).
   - Inspect live state:
     - `GET /health`
     - `GET /api/companions`
     - `GET /api/companions/<id>`
     - `GET /api/terminals`
     - `GET /api/diagnostics`
     - `GET /api/library`
     - `GET /api/remote/tunnels`
   - Companion changes use `patch` (or `PATCH /api/companions/<id>`): `name`, `owner_name`, `form` (regenerates the background), `personality`, `voice`, `portrait`, and `memory` entries. Preserve user-chosen values unless a changelog entry explicitly replaces them.
   - OpenCode sessions live in `~/.local/share/lark/opencode/lark-brain.db` inside `lark.service`. A stale session binding is replaced on the next user turn that needs the model.
   - Delete companions with `DELETE /api/companions/<id>`; detach or remove their terminals first (`DELETE /api/terminals/<id>`). Deletion removes history, timers, memory scope, Delta Chat welcome state, remote links, and the portrait directory.

5. **Verify**
   - Confirm `GET /health` reports `"ok": true`, `"opencode": true`, `"stt": true`, `"tts": true`, `"smart_turn": true`, `"models_ready": true`.
   - Confirm `~/.local/share/lark/lark doctor` exits `0` and `~/.local/share/lark/lark status` shows all expected companions, owners, and terminals online.
   - After an OpenCode upgrade, confirm `PUT /api/experimental/session/<sid>/instructions/entries/lark.companion` returns `204`.
   - Note any firmware OTA step (`~/.local/share/lark/lark ota [--board box3] <ip>`).

## Record a New Breaking Change

Append a dated section at the **top** of `references/changelog.md` (newest first) using this exact structure:

```markdown
## YYYY-MM-DD — <Short Title> (<commit-or-range>)

### Affects
- Host / Config / Systemd / SQLite / Lark API & tools / Web / Firmware (list what applies)

### Breaking Changes
- Bullet list of removed shims, renamed tables/columns/routes/env keys, or changed contracts.

### How to Detect
- Concrete commands, SQL queries, or HTTP checks that identify an un-upgraded installation.

### Upgrade Steps
1. Exact offline host/config/SQLite commands (after backing up).
2. Exact live-server HTTP (`X-Lark-Token`) or `lark_*` tool steps.

### Verification
- Exact checks (`GET /health`, `GET /api/companions`, `sqlite3` queries, firmware checks) confirming the upgrade succeeded.
```
