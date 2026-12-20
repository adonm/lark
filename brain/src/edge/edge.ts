// Unified in-process media Edge: binds the TCP v2 terminal server, loads
// speech/VAD/turn models concurrently in the background, renders pixel frames,
// and implements EdgeApi directly for the in-process router and HTTP layer.

import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeWavAtomic } from "./capture.ts";
import { readWavPcm, synthPcm } from "./dsp.ts";
import {
  SILERO_MODEL,
  SMART_TURN_MODEL,
  SileroVADEngine,
  SmartTurnEngine,
} from "./onnx.ts";
import { AssetCache, normalizePortraitDir } from "./pixel/index.ts";
import { CLIP_CACHE_MAX_BYTES, ClipCache, chunkPcm, resolveVoice } from "./playback.ts";
import { DEFAULT_DEVICE_PORT } from "./proto.ts";
import { HexSTT } from "./stt_hex.ts";
import { ambientStream, metronomeStream, synthesizeTune } from "./synth.ts";
import {
  Terminal,
  TerminalServer,
  type ChimeName,
  type RenderedSurface,
  type TerminalMode,
  type TerminalServerHost,
} from "./terminal_server.ts";
import { PhononTTS } from "./tts_phonon.ts";
import type {
  AmbientSpec,
  EdgeApi,
  EdgeEventMap,
  EdgeEventName,
  EdgeHealth,
  HitBox,
  LedCommand,
  MetronomeSpec,
  ModelName,
  ModelStatus,
  ModelsSnapshot,
  Screen,
  Synthesizer,
  Transcriber,
  TuneNote,
  TurnDetector,
  VADFactory,
} from "./types.ts";
import { VOICE_CATALOG } from "./voices.ts";

const MODEL_NAMES: readonly ModelName[] = ["stt", "tts", "smart_turn", "silero"];

export interface EdgeConfig {
  host?: string;
  port?: number;
  token?: string;
  dataDir?: string;
  transcriber?: Transcriber;
  synthesizer?: Synthesizer;
  turnDetector?: TurnDetector;
  vadFactory?: VADFactory;
  disableModels?: boolean;
  log?: (msg: string) => void;
}

function defaultDataDir(): string {
  const fromEnv = process.env["LARK_DATA_DIR"];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const home = homedir();
  return home !== "" ? join(home, ".local", "share", "lark") : ".lark";
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type EventListener<T> = (event: T) => void;

export class Edge implements EdgeApi {
  readonly #token: string;
  readonly #dataDir: string;
  readonly #disableModels: boolean;
  readonly #log: (msg: string) => void;

  readonly #clipCache = new ClipCache(CLIP_CACHE_MAX_BYTES);
  readonly #assets = new AssetCache(32);
  readonly #terminals = new Map<string, Terminal>();
  readonly #listeners = new Map<EdgeEventName, Set<EventListener<unknown>>>();
  readonly #lifeController = new AbortController();
  readonly #server: TerminalServer;

  #stt: Transcriber | undefined;
  #tts: Synthesizer | undefined;
  #turnDetector: TurnDetector | undefined;
  #vadFactory: VADFactory | undefined;
  #sileroEngine: SileroVADEngine | undefined;
  readonly #modelStatus: Record<ModelName, ModelStatus>;

  #streamSeq = 0;
  #started = false;
  #startPromise: Promise<void> | null = null;
  #closed = false;
  #closePromise: Promise<void> | null = null;
  readonly #modelLoadPromises: Array<Promise<void>> = [];

  constructor(cfg: EdgeConfig = {}) {
    this.#token = cfg.token !== undefined ? cfg.token : (process.env["LARK_TOKEN"] ?? "");
    this.#dataDir = cfg.dataDir !== undefined && cfg.dataDir !== "" ? cfg.dataDir : defaultDataDir();
    this.#disableModels = cfg.disableModels === true;
    this.#log = cfg.log ?? ((msg: string) => console.error(msg));

    this.#stt = cfg.transcriber;
    this.#tts = cfg.synthesizer;
    this.#turnDetector = cfg.turnDetector;
    this.#vadFactory = cfg.vadFactory;

    const initial = (present: boolean): ModelStatus =>
      present ? { state: "ready" } : this.#disableModels ? { state: "disabled" } : { state: "loading" };

    this.#modelStatus = {
      stt: initial(this.#stt !== undefined),
      tts: initial(this.#tts !== undefined),
      smart_turn: initial(this.#turnDetector !== undefined),
      silero: initial(this.#vadFactory !== undefined),
    };

    const serverHost: TerminalServerHost = {
      token: this.#token,
      clipCache: this.#clipCache,
      installTerminal: (t) => this.#installTerminal(t),
      unregisterTerminal: (t) => this.#unregisterTerminal(t),
      nextStreamId: () => this.nextStreamId(),
      transcriber: () => this.#stt,
      synthesizer: () => this.#tts,
      turnDetector: () => this.#turnDetector,
      newVad: () => this.#vadFactory?.(),
      renderScreen: (t, screen, mode) => this.#renderScreen(t, screen, mode),
      emit: (name, ev) => this.#emit(name, ev),
      log: (msg) => this.#log(msg),
    };

    this.#server = new TerminalServer(serverHost, {
      ...(cfg.host !== undefined ? { host: cfg.host } : {}),
      port: cfg.port !== undefined ? cfg.port : DEFAULT_DEVICE_PORT,
    });
  }

  static async create(cfg: EdgeConfig = {}): Promise<Edge> {
    const edge = new Edge(cfg);
    await edge.start();
    return edge;
  }

  get port(): number {
    return this.#server.port;
  }

  address(): AddressInfo | null {
    return this.#server.address();
  }

  get clipCache(): ClipCache {
    return this.#clipCache;
  }

  get assetCache(): AssetCache {
    return this.#assets;
  }

  terminal(id: string): Terminal | undefined {
    return this.#terminals.get(id);
  }

  terminals(): Terminal[] {
    return [...this.#terminals.values()];
  }

  /** Binds the TCP terminal server, emits initial ready, and launches background model loading. */
  start(): Promise<void> {
    if (this.#startPromise !== null) return this.#startPromise;
    this.#started = true;
    this.#startPromise = (async () => {
      await this.#server.listen();
      if (this.#closed) return;
      this.#emitReady();
      if (!this.#disableModels) {
        this.#startModelLoads();
      }
    })();
    return this.#startPromise;
  }

  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    this.#lifeController.abort();

    this.#closePromise = (async () => {
      for (const t of [...this.#terminals.values()]) {
        t.close();
      }
      this.#terminals.clear();

      await this.#server.close();

      // Wait briefly for in-flight model loaders triggered by abort to settle.
      if (this.#modelLoadPromises.length > 0) {
        await Promise.allSettled(this.#modelLoadPromises);
      }

      const stt = this.#stt;
      const tts = this.#tts;
      const td = this.#turnDetector;
      const silero = this.#sileroEngine;
      this.#stt = undefined;
      this.#tts = undefined;
      this.#turnDetector = undefined;
      this.#vadFactory = undefined;
      this.#sileroEngine = undefined;

      await Promise.allSettled([
        Promise.resolve(stt?.close()),
        Promise.resolve(tts?.close()),
        Promise.resolve(td?.close()),
        Promise.resolve(silero?.close()),
      ]);
      this.#listeners.clear();
    })();

    return this.#closePromise;
  }

  // ---- Events --------------------------------------------------------------

  on<K extends EdgeEventName>(
    name: K,
    listener: (event: EdgeEventMap[K]) => void,
  ): () => void {
    let set = this.#listeners.get(name);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(name, set);
    }
    const wrapped = listener as EventListener<unknown>;
    set.add(wrapped);
    return () => {
      set.delete(wrapped);
    };
  }

  #emit<K extends EdgeEventName>(name: K, event: EdgeEventMap[K]): void {
    const set = this.#listeners.get(name);
    if (set === undefined || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        (listener as EventListener<EdgeEventMap[K]>)(event);
      } catch (err) {
        this.#log(`edge: listener error on ${name}: ${errMessage(err)}`);
      }
    }
  }

  #modelsSnapshot(): ModelsSnapshot {
    return {
      stt: { ...this.#modelStatus.stt },
      tts: { ...this.#modelStatus.tts },
      smart_turn: { ...this.#modelStatus.smart_turn },
      silero: { ...this.#modelStatus.silero },
    };
  }

  #emitReady(): void {
    this.#emit("ready", { models: this.#modelsSnapshot() });
  }

  // ---- Background model loading -------------------------------------------

  #startModelLoads(): void {
    for (const name of MODEL_NAMES) {
      if (this.#modelStatus[name].state !== "loading") continue;
      const task = this.#loadModel(name)
        .then(() => {
          if (this.#closed) return;
          this.#modelStatus[name] = { state: "ready" };
          this.#emitReady();
        })
        .catch((err: unknown) => {
          if (this.#closed) return;
          const msg = errMessage(err);
          this.#modelStatus[name] = { state: "error", error: msg };
          this.#log(`edge: ${name}: ${msg}`);
          this.#emitReady();
        });
      this.#modelLoadPromises.push(task);
    }
  }

  async #loadModel(name: ModelName): Promise<void> {
    const signal = this.#lifeController.signal;
    switch (name) {
      case "stt": {
        if (this.#stt !== undefined) return;
        const stt = await HexSTT.create({}, signal);
        if (this.#closed || this.#stt !== undefined) {
          await stt.close();
          return;
        }
        this.#stt = stt;
        return;
      }
      case "tts": {
        if (this.#tts !== undefined) return;
        const tts = await PhononTTS.create({ dataDir: this.#dataDir }, signal);
        if (this.#closed || this.#tts !== undefined) {
          await tts.close();
          return;
        }
        this.#tts = tts;
        return;
      }
      case "smart_turn": {
        if (this.#turnDetector !== undefined) return;
        const modelPath = join(this.#dataDir, "stt-models", SMART_TURN_MODEL);
        const engine = await SmartTurnEngine.open(modelPath);
        if (this.#closed || this.#turnDetector !== undefined) {
          await engine.close();
          return;
        }
        this.#turnDetector = engine;
        return;
      }
      case "silero": {
        if (this.#vadFactory !== undefined) return;
        const modelPath = join(this.#dataDir, "stt-models", SILERO_MODEL);
        const engine = await SileroVADEngine.open(modelPath);
        if (this.#closed || this.#vadFactory !== undefined) {
          await engine.close();
          return;
        }
        this.#sileroEngine = engine;
        this.#vadFactory = () => engine.createDetector();
        return;
      }
    }
  }

  // ---- Terminal registry & rendering --------------------------------------

  #installTerminal(t: Terminal): Terminal | undefined {
    const old = this.#terminals.get(t.id);
    if (old !== undefined) {
      old.markReplaced();
    }
    this.#terminals.set(t.id, t);
    return old;
  }

  #unregisterTerminal(t: Terminal): void {
    if (this.#terminals.get(t.id) === t) {
      this.#terminals.delete(t.id);
      if (!t.isReplaced()) {
        t.emitDisconnectedOnce();
      }
    }
  }

  async #renderScreen(
    terminal: Terminal,
    screen: Screen,
    mode: TerminalMode,
  ): Promise<RenderedSurface | null> {
    let effectiveScreen = screen;
    if (
      (screen.status === undefined || screen.status === "") &&
      (mode === "idle" || mode === "recording" || mode === "speaking")
    ) {
      effectiveScreen = { ...effectiveScreen, status: mode };
    }
    if (
      effectiveScreen.kind === "voice" &&
      (effectiveScreen.voices === undefined || effectiveScreen.voices.length === 0)
    ) {
      effectiveScreen = {
        ...effectiveScreen,
        voices: VOICE_CATALOG.map((v) => ({ id: v.id, label: v.name })),
      };
    }

    const rendered = await this.#assets.renderScreen(
      effectiveScreen,
      terminal.width,
      terminal.height,
      terminal.shape,
    );

    return {
      width: rendered.width,
      height: rendered.height,
      rgba: rendered.rgba,
      grade: rendered.grade,
      hits: rendered.hits,
      actions: new Map(Object.entries(rendered.actions)),
    };
  }

  // ---- EdgeApi implementation ---------------------------------------------

  health(): EdgeHealth {
    return {
      ok: !this.#closed && this.#started,
      models: this.#modelsSnapshot(),
      terminals: this.#terminals.size,
    };
  }

  nextStreamId(): number {
    let next = (this.#streamSeq + 1) & 0x7fff_ffff;
    if (next === 0) next = 1;
    this.#streamSeq = next;
    return next;
  }

  render(terminalId: string, screen: Screen, full = false): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.render(screen, full);
  }

  speakStart(terminalId: string, streamId: number, voice: string): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.speakStart(streamId, voice);
  }

  speakChunk(terminalId: string, streamId: number, text: string): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.speakChunk(streamId, text);
  }

  speakEnd(terminalId: string, streamId: number): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.speakEnd(streamId);
  }

  filler(terminalId: string, voice: string): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.filler(voice);
  }

  previewVoice(terminalId: string, voice: string): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.previewVoice(voice);
  }

  stopAudio(terminalId: string): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.stopAudio(true);
  }

  chime(terminalId: string, kind: ChimeName): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.chime(kind);
  }

  power(terminalId: string, level: number): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.power(level);
  }

  volume(terminalId: string, level: number): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.volume(level);
  }

  led(terminalId: string, cmd: LedCommand): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.led(cmd);
  }

  metronome(terminalId: string, spec: MetronomeSpec, streamId?: number): number {
    // Validate bounds synchronously before touching hardware.
    const stream = metronomeStream(spec);
    if (this.#closed) return 0;
    const t = this.#terminals.get(terminalId);
    if (t === undefined) return 0;
    return t.startPcmStream(streamId ?? 0, stream);
  }

  playTune(
    terminalId: string,
    notes: TuneNote[],
    tempo: number,
    style: "hum" | "chime" | "pluck",
    streamId?: number,
  ): number {
    // Validate and synthesize synchronously before touching hardware.
    const pcm = synthesizeTune(notes, tempo, style);
    if (this.#closed) return 0;
    const t = this.#terminals.get(terminalId);
    if (t === undefined) return 0;
    return t.startPcmStream(streamId ?? 0, chunkPcm(pcm));
  }

  ambient(terminalId: string, spec: AmbientSpec, streamId?: number): number {
    // Validate bounds synchronously before touching hardware.
    const stream = ambientStream(spec);
    if (this.#closed) return 0;
    const t = this.#terminals.get(terminalId);
    if (t === undefined) return 0;
    return t.startPcmStream(streamId ?? 0, stream);
  }

  startRec(terminalId: string): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.beginCapture();
  }

  cancelRec(terminalId: string): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.cancelCapture("user");
  }

  hits(terminalId: string): HitBox[] {
    return this.#terminals.get(terminalId)?.hits() ?? [];
  }

  async transcribeFile(wavPath: string, signal?: AbortSignal): Promise<string> {
    if (this.#closed) throw new Error("edge closed");
    if (wavPath === "") throw new Error("path required");
    const pcm = readWavPcm(wavPath);
    const stt = this.#stt;
    if (stt === undefined) throw new Error("STT unavailable");

    const signals: AbortSignal[] = [this.#lifeController.signal, AbortSignal.timeout(15_000)];
    if (signal !== undefined) signals.push(signal);
    const combined = AbortSignal.any(signals);
    return await stt.transcribe(pcm, combined);
  }

  async ttsWav(
    voice: string,
    text: string,
    outPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.#closed) throw new Error("edge closed");
    if (text === "" || outPath === "") throw new Error("ttsWav needs text and outPath");
    const tts = this.#tts;
    if (tts === undefined) throw new Error("TTS unavailable");

    const resolvedVoice = resolveVoice(voice);
    const signals: AbortSignal[] = [this.#lifeController.signal, AbortSignal.timeout(30_000)];
    if (signal !== undefined) signals.push(signal);
    const combined = AbortSignal.any(signals);

    const { samples, rate } = await tts.generate(text, resolvedVoice, combined);
    const pcm = synthPcm(samples, rate);
    await writeWavAtomic(outPath, pcm);
  }

  async normalizePortrait(dir: string): Promise<void> {
    if (this.#closed) throw new Error("edge closed");
    if (dir === "") throw new Error("dir required");
    await normalizePortraitDir(dir);
    this.#assets.evict(dir);
  }

  captureStart(
    terminalId: string,
    captureId: string,
    outPath: string,
    seconds: number,
  ): void {
    if (this.#closed) return;
    if (outPath === "" || seconds <= 0) {
      throw new Error("captureStart needs outPath and positive seconds");
    }
    this.#terminals.get(terminalId)?.startDeviceCapture({ captureId, outPath, seconds });
  }

  captureStop(terminalId: string): void {
    if (this.#closed) return;
    this.#terminals.get(terminalId)?.cancelCapture("user");
  }
}
