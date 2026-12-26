# Lark documentation

Start with [README.md](../README.md) for a visual overview, quick start, and
operator commands, then [ARCHITECTURE.md](../ARCHITECTURE.md) for the
single-process native Blood runtime and system invariants.

| Document | Contents |
| --- | --- |
| [operations.md](operations.md) | Day-to-day runbook: VoCat onboarding, push OTA & rollback, `pkg/metrics`, debug audio ring, auth hot-reload, triage. |
| [protocol.md](protocol.md) | Terminal wire protocol v2 specification (23 messages: `lark_proto` ↔ `firmware/main/proto.h`). |
| [endpointing.md](endpointing.md) | Host endpoint policy, Silero VAD + Smart Turn gating, tap-to-talk, and timeouts. |
| [testing.md](testing.md) | `lark check` gate phases, `--fast`, benchmarks, and Blood test suites. |
| [diagrams/](diagrams/) | Studio README hero (`lark-hero.jpg`) and 5 light/dark Braun/TE architecture SVGs (`system`, `voice-turn`, `wire`, `data-model`, `remote-and-messaging`). |
| [../hardware/lark-puck/README.md](../hardware/lark-puck/README.md) | Experimental custom-hardware R&D track (Lark KALLSUP Rev K: matte-white 22° Bloodshot Top-Hat on uncut IKEA KALLSUP + Waveshare `ESP32-S3-Touch-LCD-1.85C` V2 + cordless `2500 mAh` LiPo). |

Keep each fact in one place and link to it. Every SVG uses the shared light/dark
Braun/TE palette, carries `<title>` and `<desc>`, and is validated by
`lark check-diagrams` (`pkg/xml`).
