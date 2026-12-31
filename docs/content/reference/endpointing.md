---
title: Endpointing
description: Pure-Blood Silero VAD v6.3, Smart Turn v3.2, speculative blood-stt transcription, and guarded hands-free follow-up policy.
tags: [reference]
keywords: [vad, silero, smart-turn, blood-stt, cohere, endpointing, follow-up, speech]
---

Lark keeps the mic open through natural thinking pauses, gates speech locally in pure Blood with Silero VAD v6.3 + Smart Turn v3.2 (`lark_onnx` over `blood-onnx`), and transcribes normalized clips in-process with Cohere Transcribe 2.0 Nano Q4 (`blood-stt` / `ears`). Tap **Send** to commit immediately or **Cancel** to discard. Firmware `v0.38.0` streams raw 16 kHz mono PCM strictly FIFO over TCP `v2`; the host owns all endpoint decisions.

![One voice turn and endpointing clock](/lark/diagrams/voice-turn.svg)

## Policy

`lark setup` installs and SHA-256-verifies `silero_vad_v6.3.onnx`, `smart-turn-v3.2-gpu.onnx`, `cohere-transcribe-2.0-nano-Q4_K_M.gguf`, and Gradium Phonon 31M EN under `$XDG_DATA_HOME/lark/stt-models/` (default `~/.local/share/lark/stt-models/`). `larkd` never downloads models at runtime.

Silero v6.3 runs on 512-sample windows (+64-sample context) with a `0.50` speech threshold, `120 ms` minimum speech, and `320 ms` silence tail. A frame counts as speech only when Silero is positive **and** its RMS clears an adaptive room floor (`blood/crates/lark_dsp/src/dsp.blood`, anchored to the 10th percentile of the first second of non-speech, rising slowly and dropping instantly during silence). Before STT runs, `normalize_pcm16_for_stt` strips DC offset and normalizes quiet clips against `min(overallRMS, p75RMS)`.

| Rule | Default | Behaviour |
| --- | ---: | --- |
| Quiet probe & speculation | 180 ms | Launch one speculative STT probe on silence; emit `turn.speculate` on non-filler text; cancel if speech resumes |
| Quiet commit | 400 ms | Gated silence; Smart Turn ≥ 0.90 and complete trailing word |
| Standard cap | 1,200 ms | Gated silence; commits regardless of completeness (reuses in-flight quiet probe if current) |
| Hesitation cap | 2,200 ms | Short or incomplete text with Smart Turn < 0.25 waits this long |
| Monologue cap | 20 s | Continuous gated speech commits without waiting for a pause |
| No-speech discard | 6 s | Tap capture with no gated speech closes cleanly without a turn |
| Hard capture cap | 60 s | Any capture terminates at 60 s |

Silence is measured strictly from the last gated voice frame; transcript growth cannot extend it. Probes never run while the user is speaking (at most one quiet probe per pause), and commit awaits and reuses any in-flight probe that covers the final voiced frame.

Quiet commit waits rather than cutting a turn ending in a conjunction, article, possessive, preposition, auxiliary, copula, filler, or trailing comma (`his, her, the, a, an, and, but, or, so, because, if, to, of, in, on, at, is, was, are, um, uh…`). A clip with ≥ 1 s of gated speech but no usable transcript speaks `"I didn't catch that."` and resets without creating an assistant turn.

## Tap to talk and wire flow

- Every voice turn starts from a screen tap (idle face or 1-tap **Call**).
- Host sends `REC_CTRL(Start, session)`. Firmware configures ES7210 mic gain (+30 dB) and drains 20 ms (640 B) 16 kHz mono s16le `REC_PCM` frames FIFO from a 32-slot PSRAM SPSC ring over TCP `:8766`, finishing with `REC_END(session, cancelled)` (final slot reserved).
- Automatic commit sends `REC_CTRL(Stop, session)`; **Cancel** sends `REC_CTRL(Cancel, session)`. The host waits for `REC_END` before starting playback or a new recording. The firmware watchdog enforces the 60 s cap and closes the mic on Stop, Cancel, or disconnect.
- After a spoken LLM answer (unless the station disabled `auto_listen`, the terminal is muted, the reply ended with `[done]` or a closing phrase, or the 3-turn hands-free follow-up cap is reached), Lark waits `280 ms` for acoustic settle and opens a guarded 6 s hands-free follow-up window without a chime. Follow-up applies a proximity RMS floor (`max(min(last_tap_rms * 0.16, 260), room_floor * 1.5)`), disables preemptive speculation, drops tiny fragments/backchannels/stop-speaking phrases before the LLM, tags the prompt with `[hands-free follow-up]`, and silently discards `[silent]` replies without persisting them to history.

`GET /api/diagnostics` reports each terminal's `recording`, `busy`, `speaking`, and active screen state.
