# Endpointing

Lark keeps the mic open through thinking pauses, uses local CPU Silero VAD v6.3
and Smart Turn v3.2 to gate pauses, and submits clips to local Hex STT
(`parakeet_unified_en` via `hex service --embedded`) once speech pauses. **Send** ends recording
now; **Cancel** discards it. Firmware advertises `caps.edge_endpoint` when
audio is ready, so the edge owns endpointing rather than the board.

## Policy

`scripts/setup-host.sh` installs `silero_vad_v6.3.onnx` from the official
`snakers4/silero-vad` `v6.3` release at `$XDG_DATA_HOME/lark/stt-models/`
(default `~/.local/share/lark/stt-models/`). Setup and server startup verify
SHA-256 `f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31`.
The server does not download models at runtime.

Silero v6.3 runs on CPU with 512-sample windows, a 0.50 speech threshold, 120 ms
minimum speech, and a 320 ms silence tail. A frame only counts as speech when
VAD is positive **and** its RMS clears an adaptive room floor. The floor is the
10th percentile of the first second of non-speech frames, then tracks upward
slowly and downward instantly during non-speech. VAD owns the speech decision;
the floor only vetoes noise, including VAD false positives and its silence tail.

| Rule | Default | Behaviour |
| --- | ---: | --- |
| Quiet probe & speculation | 180 ms | Launch one Hex STT probe once speech pauses; emit `turn.speculate` on non-empty text; cancel on new voiced speech |
| Quiet commit | 400 ms | Gated silence; Smart Turn ≥ 0.90 and no incomplete trailing word |
| Cap | 1,200 ms | Gated silence; commits regardless of transcript completeness (awaits in-flight quiet probe if it already covers the utterance) |
| Hesitation cap | 2,200 ms | Short or incomplete text with Smart Turn below 0.25 waits this long |
| Monologue | 20 s | Continuous gated speech commits even without a pause |
| No-speech discard | 6 s | A tap capture with no gated speech closes without a turn |
| Capture cap | 60 s | Any capture ends at 60 s |

Silence is measured from the last frame that was both VAD-positive and above
the floor. Transcript growth cannot extend it. Probes never run while the user
is actively speaking; at most one quiet probe runs per pause, and high
`no_speech_prob` (`>= 0.85` across all Whisper segments) is filtered to empty.
When the 1,200 ms cap or Send fires while a quiet probe covering the final
voiced frame is still in flight, commit awaits that in-flight request instead
of issuing a duplicate transcription call.

The quiet-commit path refuses to cut a turn that ends in a conjunction, article,
possessive, preposition, auxiliary, copula, filler, or trailing comma:
`his, her, the, a, an, and, but, or, so, because, if, to, of, in, on, at, is,
was, are, um, uh…` all wait for the cap or the next word. A segment with at least
one second of gated speech but no usable transcript speaks one short cached line
("I didn't catch that.", "Sorry, what was that?", "Say that again?") and never
creates an agent turn. A cough or a door does not trigger it.

## Tap to talk

Every voice turn starts with a tap. The home screen's whole face is the **Listen**
target; tapping it opens one capture and shows **Cancel** and **Send**. The
capture ends on Send, Cancel, the endpoint policy, the 6 s no-speech discard, or
the 60 s cap. Playback completion always returns to idle; the microphone is
never reopened without another tap.

`GET /api/diagnostics` reports each terminal's `recording`, `busy`, `speaking`,
and current drawer state.

## Wire behavior

- Firmware that advertises `caps.edge_endpoint: true` in `hello` uses the
  edge-owned endpoint path for tap-to-talk.
- Microphone audio is RTP over UDP: payload type 96, 320 samples of 16 kHz mono
  s16le per packet, 20 ms apart. The edge consumes it between `rec_start` and
  `rec_end`.
- An automatic cut sends `rec stop`. A terminal Send or its watchdog also ends
  the capture; `cancelled:true` discards it. The server discards a capture with
  no gated speech after 6 s of audio and caps any capture at 60 s. The firmware
  watchdog sends at 8 s of silence or 60 s and closes the mic on Cancel, server
  stop, or disconnect. The mic is never silently reopened.
- **Say more** holds unpublished audio while the mic is open. It queues one
  normal follow-up behind the active reply, without interrupting or replaying
  the original prompt. Explicit **Stop** discards the queued follow-up. Lark does
  not use provider-side steering or auto-replay prompts after audio or tools;
  the queued follow-up is the only path.

## Measured policy

Forty generated Kokoro clips (Bella, Heart, Puck), with no recordings of
children or other real speakers: 17 uninterrupted short requests and questions,
15 paused turns (0.7–4 s gaps), three trailing-filler turns, and five
multi-clause stories. The last audible 10 ms block is the estimated true end.
Percentiles are nearest-rank and include observed Vulkan decode time before a
decision, not network or device acknowledgement.

| Replay path | Premature commits | End → commit p50 / p95 | Short turns p50 / p95 |
| --- | ---: | ---: | ---: |
| Silero + tuned local decode | 0/40 | 3,360 / 4,560 ms | 2,130 / 3,380 ms |

No test turn was missed. The policy keeps the fastest tier narrow and spends
2.1 s on other apparently complete text. The run used 72 pause decodes across
the 40 fixtures (one per detected pause ≥ 600 ms). Results are synthetic, not a
field benchmark.
