// Unix-socket NDJSON client for the Go media edge. The edge owns hardware,
// DSP and playback timing; this client only forwards declarative screens,
// speech streams, recordings and RPCs, and reconnects transparently after an
// edge restart. A new connection receives `ready` plus a `terminal.connected`
// snapshot for every live board, so a brain restart never drops hardware.
import { createConnection, type Socket } from "node:net";
import { existsSync } from "node:fs";
import type {
  EdgeEventMap,
  EdgeHealthReply,
  EdgeHit,
  EdgeHitsReply,
  EdgeModelState,
  EdgeReady,
  Screen,
  TuneNote,
} from "./edge_types_gen.ts";

export type {
  EdgeCancel,
  EdgeCaptureDone,
  EdgeCaptureProgress,
  EdgeCommit,
  EdgeEventMap,
  EdgeHealthReply,
  EdgeHit,
  EdgeHitsReply,
  EdgeModelState,
  EdgePlayback,
  EdgePointer,
  EdgeReady,
  EdgeSpeculate,
  EdgeTelemetry,
  EdgeTerminal,
  Screen,
  ScreenChoice,
  ScreenItem,
  ScreenRow,
  ScreenVoice,
  TuneNote,
} from "./edge_types_gen.ts";

type Listener<T> = (value: T) => void;

class TypedEmitter<Events extends object> {
  readonly #listeners = new Map<keyof Events, Set<Listener<unknown>>>();

  on<K extends keyof Events>(name: K, listener: Listener<Events[K]>): () => void {
    let set = this.#listeners.get(name);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(name, set);
    }
    set.add(listener as Listener<unknown>);
    return () => this.off(name, listener);
  }

  off<K extends keyof Events>(name: K, listener: Listener<Events[K]>): void {
    this.#listeners.get(name)?.delete(listener as Listener<unknown>);
  }

  emit<K extends keyof Events>(name: K, value: Events[K]): void {
    const set = this.#listeners.get(name);
    if (set === undefined) return;
    for (const listener of [...set]) {
      try {
        (listener as Listener<Events[K]>)(value);
      } catch {
        // A listener bug must not tear down the socket reader.
      }
    }
  }

  removeAll(): void {
    this.#listeners.clear();
  }
}

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const EVENT_TYPES = new Set<string>([
  "ready",
  "terminal.connected",
  "terminal.disconnected",
  "terminal.telemetry",
  "turn.speculate",
  "turn.commit",
  "turn.cancel",
  "turn.not_caught",
  "pointer.action",
  "playback.done",
  "capture.progress",
  "capture.done",
]);

export class EdgeRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EdgeRpcError";
  }
}

export interface EdgeClientOptions {
  socketPath: string;
  /** Reconnect delay bounds; tests shorten them. */
  minBackoffMs?: number;
  maxBackoffMs?: number;
  rpcTimeoutMs?: number;
  log?: (line: string) => void;
  /** Test hook; production connects to the Unix socket. */
  connect?: (path: string) => Socket;
}

export class EdgeClient extends TypedEmitter<EdgeEventMap> {
  readonly socketPath: string;
  readonly #minBackoff: number;
  readonly #maxBackoff: number;
  readonly #rpcTimeout: number;
  readonly #log: (line: string) => void;
  readonly #connect: (path: string) => Socket;
  readonly #pending = new Map<string, Pending>();

  #socket: Socket | undefined;
  #buffer = "";
  #seq = 0;
  #backoff: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #stopped = false;
  #started = false;
  #connected = false;

  constructor(options: EdgeClientOptions) {
    super();
    this.socketPath = options.socketPath;
    this.#minBackoff = options.minBackoffMs ?? 200;
    this.#maxBackoff = options.maxBackoffMs ?? 5000;
    this.#rpcTimeout = options.rpcTimeoutMs ?? 5000;
    this.#backoff = this.#minBackoff;
    this.#log = options.log ?? (() => undefined);
    this.#connect = options.connect ?? ((path) => createConnection(path));
  }

  get connected(): boolean {
    return this.#connected;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#stopped = false;
    this.#open();
  }

  async close(): Promise<void> {
    this.#stopped = true;
    this.#started = false;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const socket = this.#socket;
    this.#socket = undefined;
    this.#connected = false;
    this.#failPending("edge client closed");
    if (socket !== undefined) {
      socket.removeAllListeners();
      socket.destroy();
    }
    this.removeAll();
  }

  #open(): void {
    if (this.#stopped) return;
    const socket = this.#connect(this.socketPath);
    this.#socket = socket;
    this.#buffer = "";
    socket.setEncoding("utf8");
    socket.setNoDelay(true);
    socket.on("connect", () => {
      this.#connected = true;
      this.#backoff = this.#minBackoff;
    });
    socket.on("data", (chunk: string) => this.#feed(chunk));
    socket.on("error", (error: Error) => {
      this.#log(`edge socket: ${error.message}`);
    });
    socket.on("close", () => {
      if (this.#socket !== socket) return;
      this.#connected = false;
      this.#socket = undefined;
      this.#failPending("edge disconnected");
      this.emit("disconnected", { reason: "edge socket closed" });
      this.#schedule();
    });
  }

  #schedule(): void {
    if (this.#stopped || this.#timer !== undefined) return;
    const delay = this.#backoff;
    this.#backoff = Math.min(this.#maxBackoff, Math.round(this.#backoff * 1.7));
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#open();
    }, delay);
    this.#timer.unref();
  }

  #feed(chunk: string): void {
    this.#buffer += chunk;
    for (;;) {
      const index = this.#buffer.indexOf("\n");
      if (index < 0) return;
      const line = this.#buffer.slice(0, index).trim();
      this.#buffer = this.#buffer.slice(index + 1);
      if (line === "") continue;
      this.#handleLine(line);
    }
  }

  #handleLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.#log("edge sent malformed JSON");
      return;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) return;
    const message = value as Record<string, unknown>;
    const id = typeof message.id === "string" ? message.id : "";
    if (id !== "") {
      const pending = this.#pending.get(id);
      if (pending === undefined) return;
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      if (message.ok === false) {
        pending.reject(new EdgeRpcError(typeof message.error === "string" ? message.error : "edge request failed"));
      } else {
        pending.resolve(message);
      }
      return;
    }
    const kind = typeof message.type === "string" ? message.type : "";
    if (!EVENT_TYPES.has(kind)) return;
    this.emit(kind as keyof EdgeEventMap, message as unknown as EdgeEventMap[keyof EdgeEventMap]);
  }

  #failPending(reason: string): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(new EdgeRpcError(reason));
      this.#pending.delete(id);
    }
  }

  #write(message: Record<string, unknown>): boolean {
    const socket = this.#socket;
    if (socket === undefined || !this.#connected) return false;
    try {
      socket.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  #send(command: Record<string, unknown>): void {
    // Fire-and-forget streaming commands intentionally have no reply.
    this.#write({ ...command, id: "" });
  }

  #request(command: Record<string, unknown>, timeoutMs = this.#rpcTimeout): Promise<Record<string, unknown>> {
    const id = `b${++this.#seq}`;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      if (!this.#write({ ...command, id })) {
        reject(new EdgeRpcError("edge is not connected"));
        return;
      }
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new EdgeRpcError(`edge request ${String(command.cmd)} timed out`));
      }, timeoutMs);
      timer.unref();
      this.#pending.set(id, { resolve, reject, timer });
    });
  }

  // ---- terminal commands --------------------------------------------------

  async render(terminalId: string, screen: Screen): Promise<void> {
    await this.#request({ cmd: "terminal.render", terminal_id: terminalId, screen });
  }

  async speakStart(terminalId: string, streamId: number, voice: string): Promise<void> {
    await this.#request({ cmd: "terminal.speak_start", terminal_id: terminalId, stream_id: streamId, voice });
  }

  speakChunk(terminalId: string, streamId: number, text: string): void {
    this.#send({ cmd: "terminal.speak_chunk", terminal_id: terminalId, stream_id: streamId, text });
  }

  speakEnd(terminalId: string, streamId: number): void {
    this.#send({ cmd: "terminal.speak_end", terminal_id: terminalId, stream_id: streamId });
  }

  async stopAudio(terminalId: string): Promise<void> {
    await this.#request({ cmd: "terminal.stop_audio", terminal_id: terminalId });
  }

  previewVoice(terminalId: string, voice: string): void {
    this.#send({ cmd: "terminal.preview_voice", terminal_id: terminalId, voice });
  }

  chime(terminalId: string, kind: string): void {
    this.#send({ cmd: "terminal.chime", terminal_id: terminalId, kind });
  }

  async metronome(terminalId: string, bpm: number, beats: number, durationS: number): Promise<number> {
    const reply = await this.#request({
      cmd: "terminal.metronome",
      terminal_id: terminalId,
      bpm,
      beats,
      duration_s: durationS,
    });
    return typeof reply.stream_id === "number" ? reply.stream_id : 0;
  }

  async playTune(terminalId: string, tempo: number, style: string, notes: TuneNote[]): Promise<number> {
    const reply = await this.#request({ cmd: "terminal.play_tune", terminal_id: terminalId, tempo, style, notes });
    return typeof reply.stream_id === "number" ? reply.stream_id : 0;
  }

  async ambient(terminalId: string, kind: string, durationS: number): Promise<number> {
    const reply = await this.#request({
      cmd: "terminal.ambient",
      terminal_id: terminalId,
      kind,
      duration_s: durationS,
    });
    return typeof reply.stream_id === "number" ? reply.stream_id : 0;
  }

  async playWav(terminalId: string, path: string, chime?: string): Promise<number> {
    const reply = await this.#request({
      cmd: "terminal.play_wav",
      terminal_id: terminalId,
      path,
      ...(chime === undefined ? {} : { kind: chime }),
    });
    return typeof reply.stream_id === "number" ? reply.stream_id : 0;
  }

  power(terminalId: string, brightness: number): void {
    this.#send({ cmd: "terminal.power", terminal_id: terminalId, brightness });
  }

  volume(terminalId: string, level: number): void {
    this.#send({ cmd: "terminal.volume", terminal_id: terminalId, level });
  }

  async recStart(terminalId: string): Promise<void> {
    await this.#request({ cmd: "terminal.rec_start", terminal_id: terminalId });
  }

  async recCancel(terminalId: string): Promise<void> {
    await this.#request({ cmd: "terminal.rec_cancel", terminal_id: terminalId });
  }

  async hits(terminalId: string): Promise<EdgeHitsReply> {
    const reply = await this.#request({ cmd: "terminal.hits", terminal_id: terminalId }, 3000);
    return {
      rev: typeof reply.rev === "number" ? reply.rev : 0,
      screen: typeof reply.screen === "string" ? reply.screen : "",
      mode: typeof reply.mode === "string" ? reply.mode : "",
      hits: Array.isArray(reply.hits) ? (reply.hits as EdgeHit[]) : [],
    };
  }

  // ---- shared RPCs --------------------------------------------------------

  async transcribe(path: string): Promise<string> {
    const reply = await this.#request({ cmd: "stt.transcribe", path }, 30_000);
    if (typeof reply.text !== "string") throw new EdgeRpcError("stt.transcribe returned no text");
    return reply.text;
  }

  async normalizePortrait(dir: string): Promise<number> {
    const reply = await this.#request({ cmd: "portrait.normalize", dir }, 60_000);
    return typeof reply.colors === "number" ? reply.colors : 0;
  }

  async captureStart(terminalId: string, outPath: string, seconds: number): Promise<void> {
    await this.#request({ cmd: "capture.start", terminal_id: terminalId, out_path: outPath, seconds });
  }

  async captureStop(terminalId: string): Promise<void> {
    await this.#request({ cmd: "capture.stop", terminal_id: terminalId });
  }

  async health(): Promise<EdgeHealthReply> {
    const reply = await this.#request({ cmd: "health" });
    const models =
      reply.models !== null && typeof reply.models === "object" && !Array.isArray(reply.models)
        ? (reply.models as Record<string, EdgeModelState>)
        : {};
    return { models, terminals: typeof reply.terminals === "number" ? reply.terminals : 0 };
  }

  /** Wait for the initial ready event, bounded by `timeoutMs`. */
  async waitReady(timeoutMs = 5000): Promise<EdgeReady> {
    return await new Promise<EdgeReady>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error("edge ready timed out"));
      }, timeoutMs);
      timer.unref();
      const off = this.on("ready", (ready) => {
        clearTimeout(timer);
        off();
        resolve(ready);
      });
      if (!this.#started) this.start();
    });
  }

  static socketExists(path: string): boolean {
    return existsSync(path);
  }
}
