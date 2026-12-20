// Deterministic in-process doubles for router, HTTP, capture, and portrait
// tests. FakeEdge implements EdgeApi directly with zero sockets.
import type {
  AmbientSpec,
  CaptureDoneEvent,
  CaptureProgressEvent,
  EdgeApi,
  EdgeEventMap,
  EdgeEventName,
  EdgeHealth,
  HitBox,
  LedCommand,
  MetronomeSpec,
  Screen,
  TuneNote,
} from "./edge/types.ts";
import type { CompanionInstruction } from "./opencode.ts";
import type { TurnBrain, TurnDelta, TurnHandle, TurnResult } from "./router.ts";

type Listener = (event: unknown) => void;

export class FakeEdge implements EdgeApi {
  readonly #listeners = new Map<string, Set<Listener>>();
  #streamSeq = 0;
  readonly screens: Array<{ terminalId: string; screen: Screen; full?: boolean }> = [];
  readonly spoken: Array<{ terminalId: string; streamId: number; text: string }> = [];
  readonly starts: Array<{ terminalId: string; streamId: number; voice: string }> = [];
  readonly ends: Array<{ terminalId: string; streamId: number }> = [];
  readonly fillers: Array<{ terminalId: string; voice: string }> = [];
  readonly volumes: Array<{ terminalId: string; level: number }> = [];
  readonly previews: Array<{ terminalId: string; voice: string }> = [];
  readonly powers: Array<{ terminalId: string; brightness: number }> = [];
  readonly chimes: Array<{ terminalId: string; kind: string }> = [];
  readonly leds: Array<{ terminalId: string; cmd: LedCommand }> = [];
  readonly hitsReply: HitBox[] = [];
  readonly metronomes: Array<{ terminalId: string; bpm: number; beats: number; durationS: number }> = [];
  readonly tunes: Array<{ terminalId: string; tempo: number; style: string; notes: TuneNote[] }> = [];
  readonly ambients: Array<{ terminalId: string; kind: string; durationS: number }> = [];
  readonly recStarts: string[] = [];
  readonly recCancels: string[] = [];
  readonly stopAudios: string[] = [];
  readonly captures: Array<{ terminalId: string; captureId: string; path: string; seconds: number }> = [];
  captureStops = 0;
  transcribeText = "";
  normalizeCalls: string[] = [];
  healthReply: EdgeHealth = {
    ok: true,
    models: {
      stt: { state: "ready" },
      tts: { state: "ready" },
      smart_turn: { state: "ready" },
      silero: { state: "ready" },
    },
    terminals: 0,
  };

  on<K extends EdgeEventName>(name: K, listener: (event: EdgeEventMap[K]) => void): () => void {
    let set = this.#listeners.get(name);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(name, set);
    }
    set.add(listener as Listener);
    return () => set?.delete(listener as Listener);
  }

  emit<K extends EdgeEventName>(name: K, event: EdgeEventMap[K]): void {
    for (const listener of [...(this.#listeners.get(name) ?? [])]) listener(event);
  }

  health(): EdgeHealth {
    return this.healthReply;
  }

  nextStreamId(): number {
    let next = (this.#streamSeq + 1) & 0x7fff_ffff;
    if (next === 0) next = 1;
    this.#streamSeq = next;
    return next;
  }

  render(terminalId: string, screen: Screen, full?: boolean): void {
    this.screens.push({ terminalId, screen, ...(full === undefined ? {} : { full }) });
  }

  speakStart(terminalId: string, streamId: number, voice: string): void {
    this.starts.push({ terminalId, streamId, voice });
  }

  speakChunk(terminalId: string, streamId: number, text: string): void {
    this.spoken.push({ terminalId, streamId, text });
  }

  speakEnd(terminalId: string, streamId: number): void {
    this.ends.push({ terminalId, streamId });
  }

  filler(terminalId: string, voice: string): void {
    this.fillers.push({ terminalId, voice });
  }

  stopAudio(terminalId: string): void {
    this.stopAudios.push(terminalId);
  }

  chime(terminalId: string, kind: "tap" | "think" | "cancel" | "intercom" | "celebrate" | "ring"): void {
    this.chimes.push({ terminalId, kind });
  }

  power(terminalId: string, brightness: number): void {
    this.powers.push({ terminalId, brightness });
  }

  volume(terminalId: string, level: number): void {
    this.volumes.push({ terminalId, level });
  }

  led(terminalId: string, cmd: LedCommand): void {
    this.leds.push({ terminalId, cmd });
  }

  previewVoice(terminalId: string, voice: string): void {
    this.previews.push({ terminalId, voice });
  }

  startRec(terminalId: string): void {
    this.recStarts.push(terminalId);
  }

  cancelRec(terminalId: string): void {
    this.recCancels.push(terminalId);
  }

  captureStart(terminalId: string, captureId: string, outPath: string, seconds: number): void {
    this.captures.push({ terminalId, captureId, path: outPath, seconds });
  }

  captureStop(_terminalId: string): void {
    this.captureStops++;
  }

  metronome(terminalId: string, spec: MetronomeSpec, streamId?: number): number {
    this.metronomes.push({ terminalId, bpm: spec.bpm, beats: spec.beats, durationS: spec.durationS });
    return streamId ?? this.nextStreamId();
  }

  playTune(
    terminalId: string,
    notes: TuneNote[],
    tempo: number,
    style: "hum" | "chime" | "pluck",
    streamId?: number,
  ): number {
    this.tunes.push({ terminalId, tempo, style, notes });
    return streamId ?? this.nextStreamId();
  }

  ambient(terminalId: string, spec: AmbientSpec, streamId?: number): number {
    this.ambients.push({ terminalId, kind: spec.kind, durationS: spec.durationS });
    return streamId ?? this.nextStreamId();
  }

  async normalizePortrait(dir: string): Promise<void> {
    this.normalizeCalls.push(dir);
  }

  hits(_terminalId: string): HitBox[] {
    return this.hitsReply;
  }

  async transcribeFile(_wavPath: string): Promise<string> {
    return this.transcribeText;
  }

  async ttsWav(_voice: string, _text: string, _outPath: string): Promise<void> {}

  emitCaptureDone(event: CaptureDoneEvent): void {
    this.emit("capture.done", event);
  }

  emitCaptureProgress(event: CaptureProgressEvent): void {
    this.emit("capture.progress", event);
  }

  lastScreen(terminalId?: string): Screen | undefined {
    if (terminalId === undefined) return this.screens.at(-1)?.screen;
    for (let i = this.screens.length - 1; i >= 0; i--) {
      const entry = this.screens[i];
      if (entry?.terminalId === terminalId) return entry.screen;
    }
    return undefined;
  }
}

export interface FakeTurn {
  deltas: string[];
  text: string;
  delay?: number;
}

export class FakeBrain implements TurnBrain {
  readonly sessions: CompanionInstruction[] = [];
  readonly companionUpdates: Array<{ sessionID: string; companion: CompanionInstruction }> = [];
  readonly inputs: Array<{ sessionID: string; text: string }> = [];
  readonly turns: FakeTurn[] = [];
  speculated: Array<TurnHandle & { transcript: string }> = [];
  readonly promoted: string[] = [];
  readonly aborted: string[] = [];
  readonly missingSessions = new Set<string>();
  readonly speculationErrors: Error[] = [];

  nextTurn(text: string, deltas?: string[]): void {
    this.turns.push({ deltas: deltas ?? [text], text });
  }

  async createSession(companion: CompanionInstruction): Promise<string> {
    this.sessions.push(companion);
    return `sess-${companion.id}`;
  }

  async setCompanion(sessionID: string, companion: CompanionInstruction): Promise<void> {
    this.companionUpdates.push({ sessionID, companion });
  }

  async *runTurn(input: { sessionID: string; text: string }): AsyncGenerator<TurnDelta, TurnResult> {
    this.inputs.push(input);
    if (this.missingSessions.has(input.sessionID)) throw new Error("session not found");
    const turn = this.turns.shift() ?? { deltas: ["Okay."], text: "Okay." };
    for (const delta of turn.deltas) yield { type: "delta", text: delta };
    return { sessionID: input.sessionID, text: turn.text, model: { providerID: "fake", id: "fake" }, llmFirstMs: 0, llmTotalMs: 0 };
  }

  startSpeculate(
    input: { sessionID: string; text: string },
    onDelta?: (delta: string) => void,
  ): TurnHandle {
    const turn = this.turns.shift() ?? { deltas: ["Okay."], text: "Okay." };
    this.inputs.push(input);
    const result = Promise.withResolvers<TurnResult>();
    let aborted = false;
    queueMicrotask(() => {
      const failure = this.speculationErrors.shift();
      if (failure !== undefined) {
        result.reject(failure);
        return;
      }
      if (this.missingSessions.has(input.sessionID)) {
        result.reject(new Error("session not found"));
        return;
      }
      for (const delta of turn.deltas) onDelta?.(delta);
      if (aborted) return;
      result.resolve({ sessionID: input.sessionID, text: turn.text, model: { providerID: "fake", id: "fake" }, llmFirstMs: 0, llmTotalMs: 0 });
    });
    const handle: TurnHandle & { transcript: string } = {
      sessionID: input.sessionID,
      transcript: input.text,
      result: result.promise,
      promote: () => {
        this.promoted.push(input.text);
      },
      abort: (reason?: Error) => {
        aborted = true;
        this.aborted.push(input.text);
        result.reject(reason ?? new Error("aborted"));
      },
    };
    this.speculated.push(handle);
    return handle;
  }
}

/** Wait for queued promise continuations inside the router. */
export async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}
