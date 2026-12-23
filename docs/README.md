# Lark documentation

Start with the [README](../README.md) for setup and operator commands. Read
[ARCHITECTURE.md](../ARCHITECTURE.md) for the single-process native Blood
runtime, voice pipeline, wire protocol v2, data model, and invariants.

| Document | Contents |
| --- | --- |
| [operations.md](operations.md) | Day-to-day runbook: VoCat onboarding, push OTA & rollback, `pkg/metrics`, debug audio ring, auth hot-reload, triage. |
| [protocol.md](protocol.md) | Terminal wire protocol v2 catalogue (`blood/crates/lark_proto` ↔ `firmware/main/proto.h`). |
| [endpointing.md](endpointing.md) | Host endpoint policy, Smart Turn gating, tap-to-talk, and replay measurements. |
| [testing.md](testing.md) | Gate phases, `--fast`, Blood workspace tests, and per-area checks. |
| [diagrams/](diagrams/) | Hand-authored SVG diagrams used by the README and architecture. |
| [../hardware/lark-puck/README.md](../hardware/lark-puck/README.md) | Experimental custom-hardware R&D track (OpenSCAD enclosure + KiCad PCB); independent of the shipping VoCat software. |

Keep a fact in one place and link to it. Diagrams use one palette and one font
stack, carry `<title>` and `<desc>`, and must pass the diagram hygiene phase in
`./scripts/check.sh`.
