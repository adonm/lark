# Endpointing

Lark keeps the mic open through thinking pauses, uses local pure-Blood CPU
Silero VAD v6.3 and Smart Turn v3.2 (`lark_onnx` over `adonm/blood-onnx`)
to gate pauses, and submits normalized clips to in-process pure-Blood Parakeet
STT (`parakeet_unified_en` INT8 via `lark_onnx.ParakeetEngine`) once speech
pauses. **Send** ends recording
immediately; **Cancel** discards it. The unified Blood host owns endpointing;
firmware `v0.29.0` streams raw 16 kHz mono PCM strictly FIFO over TCP `v2`.

## Policy

`lark setup` installs `silero_vad_v6.3.onnx`, `smart-turn-v3.2-gpu.onnx`,
Parakeet Unified EN 0.6B INT8, and Gradium Phonon 31M EN models into
`$XDG_DATA_HOME/lark/stt-models/` (default `~/.local/share/lark/stt-models/`)
and verifies their SHA-256 digests. The server never downloads models at
runtime.

Silero v6.3 runs on CPU with 512-sample windows (plus 64-sample context), a 0.50
speech threshold, 120 ms minimum speech, and a 320 ms silence tail. A frame only
counts as speech when Silero VAD is positive **and** its RMS clears an adaptive
room floor (`blood/crates/lark_dsp/src/dsp.blood`). The floor is the 10th percentile of the
first second of non-speech frames, then tracks upward slowly and downward
instantly during non-speech. Before calling Parakeet STT, `normalize_pcm16_for_stt`
removes DC offset and normalizes quiet clips against `min(overallRMS, p75RMS)`.

| Rule | Default | Behaviour |
| --- | ---: | --- |
| Quiet probe & speculation | 180 ms | Launch one Parakeet STT probe once speech pauses; emit `turn.speculate` on non-filler text; cancel on new voiced speech |
| Quiet commit | 400 ms | Gated silence; Smart Turn ≥ 0.90 and no incomplete trailing word |
| Cap | 1,200 ms | Gated silence; commits regardless of transcript completeness (reuses in-flight quiet probe if it covers the utterance) |
| Hesitation cap | 2,200 ms | Short or incomplete text with Smart Turn below 0.25 waits this long |
| Monologue | 20 s | Continuous gated speech commits even without a pause |
| No-speech discard | 6 s | A tap capture with no gated speech closes without a turn |
| Capture cap | 60 s | Any capture ends at 60 s |

Silence is measured from the last frame that was both VAD-positive and above the
floor. Transcript growth cannot extend it. Probes never run while the user is
actively speaking; at most one quiet probe runs per pause. When the 1,200 ms cap
or **Send** fires while a quiet probe covering the final voiced frame is still in
flight, commit awaits and reuses that request rather than issuing a duplicate
transcription call.

The quiet-commit path refuses to cut a turn that ends in a conjunction, article,
possessive, preposition, auxiliary, copula, filler, or trailing comma (`his,
her, the, a, an, and, but, or, so, because, if, to, of, in, on, at, is, was,
are, um, uh…`), waiting for the cap or the next word. A segment with at least
one second of gated speech but no usable transcript speaks `"I didn't catch
that."`, resets recording/speculation cleanly, and never creates an agent turn.

## Tap to talk and wire flow

- Every voice turn starts from a tap on the Home screen face (or from picking a
  room in 1-tap **Call** / **Intercom**).
- Host sends `REC_CTRL(Start, session)`. Firmware configures ES7210 mic gain
  (+30 dB) and streams 20 ms (640 B) 16 kHz mono s16le
  `REC_PCM` frames strictly FIFO from a 32-slot PSRAM SPSC ring over TCP `:8766`,
  terminating with `REC_END(session, cancelled)` (the last slot is reserved for
  `REC_END`).
- An automatic cut sends `REC_CTRL(Stop, session)`; **Cancel** sends
  `REC_CTRL(Cancel, session)`. The host waits for `REC_END` before reusing the
  mic for a new recording or TTS start. The firmware watchdog enforces the 60 s
  hard cap and closes the mic on Cancel, Stop, or disconnect.
- Playback completion returns to idle; the microphone is never reopened without
  another tap.

`GET /api/diagnostics` reports each terminal's `recording`, `busy`, `speaking`,
and active drawer state.
