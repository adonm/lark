// Shared in-process edge types, screen descriptors, speech interfaces, and events.
// Single source of truth used by both the hardware/media edge and the router/brain.

export type ModelStateValue = "loading" | "ready" | "error" | "disabled";

export interface ModelStatus {
  state: ModelStateValue;
  error?: string;
}

export type ModelName = "stt" | "tts" | "smart_turn" | "silero";

export type ModelsSnapshot = Record<ModelName, ModelStatus>;

export interface Voice {
  readonly id: string;
  readonly name: string;
  readonly lang: string;
}

export interface ScreenItem {
  id: string;
  label: string;
  detail?: string;
  icon?: string;
}

export interface ScreenVoice {
  id: string;
  label: string;
}

export type ScreenKind =
  | ""
  | "home"
  | "caption"
  | "menu"
  | "list"
  | "voice"
  | "volume"
  | "pair_qr"
  | "stats"
  | "detail";

export interface Screen {
  kind: ScreenKind;
  asset_dir?: string;
  companion_name?: string;
  status?: "" | "idle" | "recording" | "thinking" | "speaking";
  caption?: string;
  title?: string;
  heading?: string;
  body?: string;
  invite?: string;
  items?: ScreenItem[];
  voices?: ScreenVoice[];
  current?: string;
  level?: number;
  page?: number;
  grade?: number;
  /** When true, show the 1-tap Intercom shortcut on Home (default true on idle Home). */
  show_intercom?: boolean;
}

export const STATIC_HIT_IDS = [
  "listen",
  "stop",
  "intercom",
  "menu",
  "menu-back",
  "menu-prev",
  "menu-next",
  "rec-cancel",
  "rec-send",
  "vol-up",
  "vol-down",
  "pair-close",
] as const;

export type StaticHitId = (typeof STATIC_HIT_IDS)[number];

export type MenuDrawerId =
  | "intercom"
  | "memories"
  | "voice"
  | "volume"
  | "pair"
  | "unpair"
  | "stats";

export type DynamicHitId =
  | `intercom-${string}`
  | `memory-${string}`
  | `voice-${string}`
  | `unpair-${string}`
  | `menu-${MenuDrawerId}`
  | `stat-${string}`;

export type HitId = StaticHitId | DynamicHitId;

const STATIC_HIT_ID_SET: ReadonlySet<string> = new Set(STATIC_HIT_IDS);

export function isStaticHitId(id: string): id is StaticHitId {
  return STATIC_HIT_ID_SET.has(id);
}

export interface HitBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PointerActionMapping {
  kind: string;
  value?: string;
}

export interface TuneNote {
  note: string;
  beats: number;
}

export interface AmbientSpec {
  kind: "rain" | "pink" | "brown" | "ocean" | "campfire" | "lullaby";
  durationS: number;
}

export interface MetronomeSpec {
  bpm: number;
  beats: number;
  durationS: number;
}

export interface TerminalConnectedEvent {
  terminal_id: string;
  board: string;
  firmware: string;
  width: number;
  height: number;
  shape: "round" | "rect";
  ip: string;
  reconnects: number;
}

export interface TerminalDisconnectedEvent {
  terminal_id: string;
}

export interface TerminalTelemetryEvent {
  terminal_id: string;
  wifi_rssi: number;
  battery_pct: number;
  charging: boolean;
  sleeping: boolean;
  cpu_pct: number;
  free_heap: number;
  uptime_s: number;
}

export interface TurnSpeculateEvent {
  terminal_id: string;
  seq: number;
  transcript: string;
  speech_at_ms: number;
}

export interface TurnCommitEvent {
  terminal_id: string;
  seq: number;
  transcript: string;
  speech_at_ms: number;
  audio_ms: number;
}

export interface TurnCancelEvent {
  terminal_id: string;
  seq: number;
  reason: "user" | "speech" | "noise" | "supersede";
}

export interface TurnNotCaughtEvent {
  terminal_id: string;
}

export interface PointerActionEvent {
  terminal_id: string;
  action: string;
  value: string;
}

export interface PlaybackDoneEvent {
  terminal_id: string;
  stream_id: number;
  aborted: boolean;
  underruns_delta: number;
}

export interface CaptureProgressEvent {
  terminal_id: string;
  capture_id: string;
  remaining_s: number;
}

export interface CaptureDoneEvent {
  terminal_id: string;
  capture_id: string;
  path: string;
  seconds: number;
  error?: string;
}

export interface EdgeEventMap {
  ready: { models: ModelsSnapshot };
  "terminal.connected": TerminalConnectedEvent;
  "terminal.disconnected": TerminalDisconnectedEvent;
  "terminal.telemetry": TerminalTelemetryEvent;
  "turn.speculate": TurnSpeculateEvent;
  "turn.commit": TurnCommitEvent;
  "turn.cancel": TurnCancelEvent;
  "turn.not_caught": TurnNotCaughtEvent;
  "pointer.action": PointerActionEvent;
  "playback.done": PlaybackDoneEvent;
  "capture.progress": CaptureProgressEvent;
  "capture.done": CaptureDoneEvent;
}

export type EdgeEventName = keyof EdgeEventMap;

export interface EdgeHealth {
  ok: boolean;
  models: ModelsSnapshot;
  terminals: number;
}

// ---- Speech & DSP backend interfaces (for production & test injection) -----

export interface Transcriber {
  transcribe(pcm16: Buffer, signal?: AbortSignal): Promise<string>;
  close(): Promise<void> | void;
}

export interface Synthesizer {
  generate(text: string, voice: Voice, signal?: AbortSignal): Promise<{ samples: Float32Array; rate: number }>;
  close(): Promise<void> | void;
}

export interface StreamingSynthesizer extends Synthesizer {
  sampleRate(): number;
  generateStream(
    text: string,
    voice: Voice,
    emit: (chunk: Float32Array) => boolean | Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<{ rate: number; streamed: boolean }>;
}

export interface TurnDetector {
  predictPcm16(pcm16: Buffer): Promise<number>;
  close(): Promise<void> | void;
}

export interface VAD {
  detect(pcm16: Buffer): Promise<boolean> | boolean;
  close(): void;
}

export type VADFactory = () => VAD;

// ---- Unified in-process Edge API consumed directly by Router / HTTP / DC ---

export interface EdgeApi {
  on<K extends EdgeEventName>(name: K, listener: (event: EdgeEventMap[K]) => void): () => void;
  health(): EdgeHealth;
  nextStreamId(): number;
  render(terminalId: string, screen: Screen, full?: boolean): void;
  speakStart(terminalId: string, streamId: number, voice: string): void;
  speakChunk(terminalId: string, streamId: number, text: string): void;
  speakEnd(terminalId: string, streamId: number): void;
  filler(terminalId: string, voice: string): void;
  previewVoice(terminalId: string, voice: string): void;
  stopAudio(terminalId: string): void;
  chime(terminalId: string, kind: "tap" | "think" | "cancel" | "intercom" | "celebrate" | "ring"): void;
  power(terminalId: string, level: number): void;
  volume(terminalId: string, level: number): void;
  metronome(terminalId: string, spec: MetronomeSpec, streamId?: number): number;
  playTune(terminalId: string, notes: TuneNote[], tempo: number, style: "hum" | "chime" | "pluck", streamId?: number): number;
  ambient(terminalId: string, spec: AmbientSpec, streamId?: number): number;
  startRec(terminalId: string): void;
  cancelRec(terminalId: string): void;
  hits(terminalId: string): HitBox[];
  transcribeFile(wavPath: string, signal?: AbortSignal): Promise<string>;
  ttsWav(voice: string, text: string, outPath: string, signal?: AbortSignal): Promise<void>;
  normalizePortrait(dir: string): Promise<void>;
  captureStart(terminalId: string, captureId: string, outPath: string, seconds: number): void;
  captureStop(terminalId: string): void;
}
