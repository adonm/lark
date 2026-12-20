// Pure TCP v2 terminal server, 3-priority per-connection write scheduler,
// tap hit testing with revLo staleness rejection, and Terminal lifecycle.

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import {
  CAPTURE_STOP_WAIT_MS,
  CaptureSession,
  RecEndTracker,
  type CancelReason,
  type CaptureHost,
  type DeviceCaptureOptions,
} from "./capture.ts";
import { ENDPOINT_LIMIT_MS } from "./dsp.ts";
import { FrameEncoder } from "./pixel/encode.ts";
import {
  ClipCache,
  FILLER_TEXT,
  PREVIEW_TEXT,
  PlaybackController,
  type PlaybackHost,
} from "./playback.ts";
import {
  ChimeKind,
  DEFAULT_DEVICE_PORT,
  EnvelopeDecoder,
  HelloFlag,
  InputKind,
  LedModeCode,
  MsgType,
  PROTO_VERSION,
  RecOp,
  RejectReason,
  SENSOR_HUMIDITY_ABSENT,
  SENSOR_TEMP_ABSENT,
  SensorFlag,
  Shape,
  TelemetryFlag,
  decodeHello,
  decodeInput,
  decodeRecEnd,
  decodeRecPCM,
  decodeSensors,
  decodeTTSAck,
  decodeTap,
  decodeTelemetry,
  encodeChime,
  encodeEnvelope,
  encodeFrame,
  encodeLed,
  encodePingPong,
  encodePower,
  encodeRecCtrl,
  encodeReject,
  encodeVolume,
  encodeWelcome,
  type HelloMsg,
  type RecEndMsg,
  type TapMsg,
  type WireEnvelope,
} from "./proto.ts";
import type {
  EdgeEventMap,
  EdgeEventName,
  HitBox,
  LedCommand,
  LedMode,
  PointerActionMapping,
  Screen,
  Synthesizer,
  TerminalCapabilities,
  TerminalInputKind,
  TerminalSensorsEvent,
  Transcriber,
  TurnDetector,
  VAD,
} from "./types.ts";

export const HANDSHAKE_LIMIT = 32;
export const HANDSHAKE_TIMEOUT_MS = 5000;
export const READ_IDLE_TIMEOUT_MS = 75_000;
export const PING_AWAKE_MS = 12_000;
export const PING_ASLEEP_MS = 30_000;
export const CTRL_QUEUE_CAP = 64;
export const PCM_QUEUE_CAP = 192;
const WRITE_TIMEOUT_MS = 10_000;

export type TerminalMode = "idle" | "recording" | "speaking" | "menu";
export type TerminalShape = "round" | "rect";
export type ChimeName = "tap" | "think" | "cancel" | "intercom" | "celebrate" | "ring";

export interface OutMsg {
  msgType: number;
  payload: Buffer;
}

export interface RenderedSurface {
  width: number;
  height: number;
  rgba: Uint8Array;
  grade: number;
  hits: HitBox[];
  actions: ReadonlyMap<string, PointerActionMapping>;
}

export interface TerminalServerHost {
  readonly token: string;
  readonly clipCache: ClipCache;
  installTerminal(terminal: Terminal): Terminal | undefined;
  unregisterTerminal(terminal: Terminal): void;
  nextStreamId(): number;
  transcriber(): Transcriber | undefined;
  synthesizer(): Synthesizer | undefined;
  turnDetector(): TurnDetector | undefined;
  newVad(): VAD | undefined;
  renderScreen(
    terminal: Terminal,
    screen: Screen,
    mode: TerminalMode,
  ): Promise<RenderedSurface | null>;
  emit<K extends EdgeEventName>(name: K, event: EdgeEventMap[K]): void;
  log(msg: string): void;
}

function constantTimeTokenMatch(got: string, expected: string): boolean {
  if (expected.length === 0) return false;
  const a = createHash("sha256").update(got, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function unmapIp(raw: string | undefined): string {
  if (raw === undefined) return "";
  return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
}

function chimeCode(kind: ChimeName): number {
  switch (kind) {
    case "tap":
      return ChimeKind.Tap;
    case "think":
      return ChimeKind.Think;
    case "cancel":
      return ChimeKind.Cancel;
    case "intercom":
    case "celebrate":
      return ChimeKind.Intercom;
    case "ring":
      return ChimeKind.Ring;
  }
}

function parseCapabilities(flags: number): TerminalCapabilities {
  return {
    battery: (flags & HelloFlag.Battery) !== 0,
    audio: (flags & HelloFlag.Audio) !== 0,
    led: (flags & HelloFlag.Led) !== 0,
    buttons: (flags & HelloFlag.Buttons) !== 0,
    imu: (flags & HelloFlag.Imu) !== 0,
    env_sensor: (flags & HelloFlag.EnvSensor) !== 0,
    mute_switch: (flags & HelloFlag.MuteSwitch) !== 0,
  };
}

function inputKindName(code: number): TerminalInputKind | undefined {
  switch (code) {
    case InputKind.ButtonClick:
      return "button_click";
    case InputKind.ButtonLong:
      return "button_long";
    case InputKind.MuteChanged:
      return "mute_changed";
    case InputKind.ImuShake:
      return "imu_shake";
    case InputKind.ImuFlip:
      return "imu_flip";
    default:
      return undefined;
  }
}

function ledModeCode(mode: LedMode): number {
  switch (mode) {
    case "off":
      return LedModeCode.Off;
    case "on":
      return LedModeCode.On;
    case "blink_slow":
      return LedModeCode.BlinkSlow;
    case "blink_fast":
      return LedModeCode.BlinkFast;
    case "pulse":
      return LedModeCode.Pulse;
  }
}

function msgName(msgType: number): string {
  switch (msgType) {
    case MsgType.Hello:
      return "hello";
    case MsgType.Telemetry:
      return "telemetry";
    case MsgType.Tap:
      return "tap";
    case MsgType.RecPCM:
      return "rec_pcm";
    case MsgType.RecEnd:
      return "rec_end";
    case MsgType.TTSAck:
      return "tts_ack";
    case MsgType.Input:
      return "input";
    case MsgType.Sensors:
      return "sensors";
    case MsgType.Ping:
      return "ping";
    case MsgType.Pong:
      return "pong";
    default:
      return `0x${msgType.toString(16).padStart(2, "0")}`;
  }
}

export function hitTest(hits: readonly HitBox[], x: number, y: number): string {
  // Reverse-scan so the top-most rendered button wins when boxes overlap.
  for (let i = hits.length - 1; i >= 0; i--) {
    const h = hits[i]!;
    if (x >= h.x && x < h.x + h.w && y >= h.y && y < h.y + h.h) {
      return h.id;
    }
  }
  return "";
}

export interface NativeConnOptions {
  socket: Socket | null;
  remoteIp: string;
  ctrlCap?: number;
  pcmCap?: number;
  pingIntervalMs?: () => number;
  onClose?: (conn: NativeConn) => void;
}

/**
 * One TCP session with a 3-priority write scheduler:
 *   1. Ping timer (12s awake / 30s asleep) checked first so PCM never starves pings.
 *   2. ctrlOut FIFO queue (cap 64).
 *   3. pcmOut FIFO queue (cap 192, async backpressured) with 1 reserved tail slot
 *      (up to cap + 1) so TTSOp.End always appends strictly FIFO behind PCM.
 *   4. pendingFrame 1-slot latest-wins coalesced frame, interleaved immediately
 *      after each pcmOut packet so heavy TTS never starves screen renders.
 */
export class NativeConn {
  readonly remoteIp: string;
  readonly startedMs: number;
  readonly #socket: Socket | null;
  readonly #ctrlCap: number;
  readonly #pcmCap: number;
  readonly #pingIntervalMs: () => number;
  readonly #onClose: ((conn: NativeConn) => void) | undefined;

  readonly #ctrlOut: OutMsg[] = [];
  readonly #pcmOut: OutMsg[] = [];
  readonly #pcmWaiters: Array<() => void> = [];
  #pendingFrame: OutMsg | null = null;

  #txSeq = 0;
  #drops = 0;
  #lastMsg = 0;
  #reason = "";
  #closed = false;
  #pumping = false;
  #waitingDrain = false;
  #interleaveFrame = false;
  #pingDue = false;
  #pingTimer: ReturnType<typeof setTimeout> | null = null;
  #writeTimer: ReturnType<typeof setTimeout> | null = null;
  #onDrainBound: (() => void) | null = null;

  constructor(opts: NativeConnOptions) {
    this.#socket = opts.socket;
    this.remoteIp = opts.remoteIp;
    this.startedMs = Date.now();
    this.#ctrlCap = opts.ctrlCap ?? CTRL_QUEUE_CAP;
    this.#pcmCap = opts.pcmCap ?? PCM_QUEUE_CAP;
    this.#pingIntervalMs = opts.pingIntervalMs ?? (() => PING_AWAKE_MS);
    this.#onClose = opts.onClose;

    if (this.#socket !== null) {
      this.#onDrainBound = () => {
        this.#clearWriteTimeout();
        this.#waitingDrain = false;
        this.#pump();
      };
      this.#socket.on("drain", this.#onDrainBound);
    }
  }

  get closed(): boolean {
    return this.#closed;
  }

  get drops(): number {
    return this.#drops;
  }

  get pcmQueueLength(): number {
    return this.#pcmOut.length;
  }

  setReason(reason: string): void {
    if (this.#reason === "" && reason !== "") {
      this.#reason = reason;
    }
  }

  sessionReason(): string {
    return this.#reason === "" ? "closed" : this.#reason;
  }

  noteMsg(msgType: number): void {
    this.#lastMsg = (msgType & 0xff) + 1;
  }

  lastMsgName(): string {
    return this.#lastMsg === 0 ? "-" : msgName(this.#lastMsg - 1);
  }

  startPinging(): void {
    if (this.#closed || this.#socket === null) return;
    this.#schedulePing();
  }

  refreshPingCadence(): void {
    if (this.#closed || this.#socket === null || this.#pingTimer === null) return;
    this.#schedulePing();
  }

  /** Synchronously writes a single handshake frame (WELCOME) before starting the scheduler. */
  writeDirect(msgType: number, payload: Buffer): boolean {
    return this.#writePacket(msgType, payload);
  }

  enqueueCtrl(msgType: number, payload: Buffer): boolean {
    if (this.#closed) return false;
    if (this.#ctrlOut.length >= this.#ctrlCap) {
      this.#drops++;
      return false;
    }
    this.#ctrlOut.push({ msgType, payload });
    this.#pump();
    return true;
  }

  enqueueOrdered(msgType: number, payload: Buffer): boolean {
    if (this.#closed) return false;
    if (this.#pcmOut.length >= this.#pcmCap) {
      this.#drops++;
      return false;
    }
    this.#pcmOut.push({ msgType, payload });
    this.#pump();
    return true;
  }

  enqueuePcm(payload: Buffer): boolean {
    return this.enqueueOrdered(MsgType.TTSPCM, payload);
  }

  async enqueuePcmBlocking(payload: Buffer, signal: AbortSignal): Promise<boolean> {
    while (!this.#closed && !signal.aborted) {
      if (this.#pcmOut.length < this.#pcmCap) {
        this.#pcmOut.push({ msgType: MsgType.TTSPCM, payload });
        this.#pump();
        return true;
      }
      await new Promise<void>((resolve) => {
        const onAbort = (): void => {
          const idx = this.#pcmWaiters.indexOf(wake);
          if (idx >= 0) this.#pcmWaiters.splice(idx, 1);
          resolve();
        };
        const wake = (): void => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        this.#pcmWaiters.push(wake);
      });
    }
    return false;
  }

  enqueueOrderedEnd(msgType: number, payload: Buffer): boolean {
    if (this.#closed) return false;
    if (this.#pcmOut.length >= this.#pcmCap + 1) {
      this.#drops++;
      return false;
    }
    this.#pcmOut.push({ msgType, payload });
    this.#pump();
    return true;
  }

  drainPcm(): void {
    this.#pcmOut.length = 0;
    this.#interleaveFrame = false;
    this.#notifyAllPcmWaiters();
  }

  /**
   * Schedules a latest-wins frame for transmission.
   * Returns `true` if a prior unsent `#pendingFrame` was overwritten.
   */
  enqueueFrame(payload: Buffer): boolean {
    if (this.#closed) return false;
    const overwrote = this.#pendingFrame !== null;
    this.#pendingFrame = { msgType: MsgType.Frame, payload };
    this.#pump();
    return overwrote;
  }

  /** Pulls the next scheduled message in strict priority order (used by unit tests & scheduler). */
  nextMsg(): { msg: OutMsg; isPcm: boolean } | null {
    if (this.#ctrlOut.length > 0) {
      return { msg: this.#ctrlOut.shift()!, isPcm: false };
    }
    if (this.#interleaveFrame) {
      this.#interleaveFrame = false;
      if (this.#pendingFrame !== null) {
        const frame = this.#pendingFrame;
        this.#pendingFrame = null;
        return { msg: frame, isPcm: false };
      }
    }
    if (this.#pcmOut.length > 0) {
      const msg = this.#pcmOut.shift()!;
      this.#interleaveFrame = true;
      if (this.#pcmOut.length < this.#pcmCap) {
        this.#notifyOnePcmWaiter();
      }
      return { msg, isPcm: true };
    }
    if (this.#pendingFrame !== null) {
      const msg = this.#pendingFrame;
      this.#pendingFrame = null;
      return { msg, isPcm: false };
    }
    return null;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearPingTimer();
    this.#clearWriteTimeout();
    this.#ctrlOut.length = 0;
    this.#pcmOut.length = 0;
    this.#pendingFrame = null;
    this.#interleaveFrame = false;
    this.#notifyAllPcmWaiters();

    if (this.#socket !== null) {
      if (this.#onDrainBound !== null) {
        this.#socket.off("drain", this.#onDrainBound);
        this.#onDrainBound = null;
      }
      if (!this.#socket.destroyed) {
        this.#socket.destroy();
      }
    }
    this.#onClose?.(this);
  }

  #schedulePing(): void {
    this.#clearPingTimer();
    if (this.#closed) return;
    const ms = Math.max(50, this.#pingIntervalMs());
    this.#pingTimer = setTimeout(() => {
      this.#pingTimer = null;
      if (this.#closed) return;
      this.#pingDue = true;
      this.#pump();
    }, ms);
    this.#pingTimer.unref();
  }

  #clearPingTimer(): void {
    if (this.#pingTimer !== null) {
      clearTimeout(this.#pingTimer);
      this.#pingTimer = null;
    }
  }

  #armWriteTimeout(): void {
    if (this.#writeTimer !== null) return;
    this.#writeTimer = setTimeout(() => {
      this.#writeTimer = null;
      if (this.#closed || !this.#waitingDrain) return;
      this.setReason("write timeout");
      this.close();
    }, WRITE_TIMEOUT_MS);
    this.#writeTimer.unref();
  }

  #clearWriteTimeout(): void {
    if (this.#writeTimer !== null) {
      clearTimeout(this.#writeTimer);
      this.#writeTimer = null;
    }
  }

  #notifyOnePcmWaiter(): void {
    if (this.#pcmWaiters.length > 0) {
      const wake = this.#pcmWaiters.shift()!;
      wake();
    }
  }

  #notifyAllPcmWaiters(): void {
    const list = this.#pcmWaiters.splice(0);
    for (const wake of list) {
      wake();
    }
  }

  #writePacket(msgType: number, payload: Buffer): boolean {
    const socket = this.#socket;
    if (this.#closed || socket === null || socket.destroyed) {
      return false;
    }
    const seq = this.#txSeq;
    this.#txSeq = (this.#txSeq + 1) & 0xffff;
    const wire = encodeEnvelope(msgType, seq, payload);
    try {
      const ok = socket.write(wire);
      if (!ok) {
        this.#waitingDrain = true;
        this.#armWriteTimeout();
      }
      return ok;
    } catch (err) {
      this.setReason(`write: ${err instanceof Error ? err.message : String(err)}`);
      this.close();
      return false;
    }
  }

  #pump(): void {
    if (this.#closed || this.#pumping || this.#waitingDrain || this.#socket === null) {
      return;
    }
    this.#pumping = true;
    try {
      while (!this.#closed && !this.#waitingDrain) {
        if (this.#pingDue) {
          this.#pingDue = false;
          const ok = this.#writePacket(MsgType.Ping, encodePingPong(Date.now() >>> 0));
          this.#schedulePing();
          if (!ok) break;
          continue;
        }
        const next = this.nextMsg();
        if (next === null) break;
        if (!this.#writePacket(next.msg.msgType, next.msg.payload)) {
          break;
        }
      }
    } finally {
      this.#pumping = false;
    }
  }
}

interface PendingRenderJob {
  gen: number;
  screen: Screen;
  mode: TerminalMode;
  full: boolean;
}

/**
 * One connected hardware terminal. Owns capture handoff, playback state machine,
 * latest-wins screen rendering, hit boxes, and TCP connection lifecycle.
 */
export class Terminal {
  readonly id: string;
  readonly board: string;
  readonly firmware: string;
  readonly width: number;
  readonly height: number;
  readonly shape: TerminalShape;
  readonly flags: number;
  readonly capabilities: TerminalCapabilities;
  readonly ip: string;
  readonly reconnects: number;
  readonly closedPromise: Promise<void>;

  readonly #host: TerminalServerHost;
  readonly #recEnd = new RecEndTracker();
  readonly #playback: PlaybackController;

  #conn: NativeConn | null = null;
  #closed = false;
  #replaced = false;
  #disconnectedEmitted = false;
  #asleep = false;
  #mode: TerminalMode = "idle";
  #turnSeq = 0;

  #activeCapture: CaptureSession | null = null;
  #pendingCapture: CaptureSession | null = null;
  #captureOpenGen = 0;

  #rev = 0;
  #nativeRev = 0;
  #actionRev = 0;
  #hasActionRev = false;
  #hits: HitBox[] = [];
  #actions: ReadonlyMap<string, PointerActionMapping> = new Map();
  #renderGen = 0;
  #pendingRender: PendingRenderJob | null = null;
  #rendering = false;
  #encoder: FrameEncoder | null = null;

  #resolveClosed!: () => void;

  constructor(
    host: TerminalServerHost,
    hello: HelloMsg,
    remoteIp: string,
    reconnects: number,
  ) {
    this.#host = host;
    this.id = hello.id;
    this.board = hello.board;
    this.firmware = hello.firmware;
    this.width = hello.width;
    this.height = hello.height;
    this.shape =
      hello.shape === Shape.Rect || hello.width !== hello.height ? "rect" : "round";
    this.flags = hello.flags;
    this.capabilities = parseCapabilities(hello.flags);
    this.ip = remoteIp;
    this.reconnects = reconnects;
    this.closedPromise = new Promise<void>((resolve) => {
      this.#resolveClosed = resolve;
    });

    const playbackHost: PlaybackHost = {
      id: this.id,
      isClosed: () => this.#closed,
      nextStreamId: () => this.#host.nextStreamId(),
      synthesizer: () => this.#host.synthesizer(),
      clipCache: this.#host.clipCache,
      hasActiveCapture: () => this.#activeCapture !== null,
      hasFreshUnackedStop: () => this.#recEnd.hasFreshUnackedStop(),
      awaitBoardRecEnd: () => this.awaitBoardRecEnd(),
      sendCtrl: (msgType, payload) => this.sendCtrl(msgType, payload),
      enqueueOrdered: (msgType, payload) => this.enqueueOrdered(msgType, payload),
      enqueueOrderedEnd: (msgType, payload) => this.enqueueOrderedEnd(msgType, payload),
      enqueuePcmBlocking: (payload, signal) => this.enqueuePcmBlocking(payload, signal),
      drainPcm: () => this.#conn?.drainPcm(),
      setSpeakingMode: (speaking) => {
        if (speaking) {
          this.#mode = "speaking";
        } else if (this.#mode === "speaking") {
          this.#mode = this.#activeCapture !== null ? "recording" : "idle";
        }
      },
      emit: (name, ev) => this.#host.emit(name, ev),
      log: (msg) => this.#host.log(msg),
    };
    this.#playback = new PlaybackController(playbackHost);
  }

  get conn(): NativeConn | null {
    return this.#conn;
  }

  get mode(): TerminalMode {
    return this.#mode;
  }

  get rev(): number {
    return this.#rev;
  }

  get nativeRev(): number {
    return this.#nativeRev;
  }

  get asleep(): boolean {
    return this.#asleep;
  }

  isClosed(): boolean {
    return this.#closed;
  }

  isReplaced(): boolean {
    return this.#replaced;
  }

  markReplaced(): void {
    this.#replaced = true;
  }

  attachConn(conn: NativeConn): void {
    this.#conn = conn;
  }

  pingIntervalMs(): number {
    return this.#asleep ? PING_ASLEEP_MS : PING_AWAKE_MS;
  }

  setAsleep(sleeping: boolean): void {
    if (this.#asleep === sleeping) return;
    this.#asleep = sleeping;
    this.#conn?.refreshPingCadence();
  }

  nextTurn(): number {
    this.#turnSeq += 1;
    return this.#turnSeq;
  }

  #nextRecSession(): number {
    let seq = this.nextTurn() & 0xffff;
    if (seq === 0) {
      seq = this.nextTurn() & 0xffff;
      if (seq === 0) seq = 1;
    }
    return seq;
  }

  connectedEvent(): EdgeEventMap["terminal.connected"] {
    return {
      terminal_id: this.id,
      board: this.board,
      firmware: this.firmware,
      width: this.width,
      height: this.height,
      shape: this.shape,
      ip: this.ip,
      reconnects: this.reconnects,
      capabilities: { ...this.capabilities },
    };
  }

  hits(): HitBox[] {
    return [...this.#hits];
  }

  sendCtrl(msgType: number, payload: Buffer): boolean {
    return this.#conn !== null && this.#conn.enqueueCtrl(msgType, payload);
  }

  enqueueOrdered(msgType: number, payload: Buffer): boolean {
    return this.#conn !== null && this.#conn.enqueueOrdered(msgType, payload);
  }

  enqueueOrderedEnd(msgType: number, payload: Buffer): boolean {
    return this.#conn !== null && this.#conn.enqueueOrderedEnd(msgType, payload);
  }

  enqueuePcmBlocking(payload: Buffer, signal: AbortSignal): Promise<boolean> {
    if (this.#conn === null) return Promise.resolve(false);
    return this.#conn.enqueuePcmBlocking(payload, signal);
  }

  // ---- Screen rendering ----------------------------------------------------

  render(screen: Screen, full = false): void {
    if (this.#closed || screen.kind === "") return;
    this.#setModeFromScreen(screen);
    const gen = ++this.#renderGen;
    const needFull = full || (this.#pendingRender?.full === true);
    this.#pendingRender = { gen, screen, mode: this.#mode, full: needFull };
    if (!this.#rendering) {
      void this.#drainRenders();
    }
  }

  #setModeFromScreen(screen: Screen): void {
    if (this.#playback.isActive()) {
      this.#mode = "speaking";
    } else if (this.#activeCapture !== null) {
      this.#mode = "recording";
    } else if (screen.kind === "menu" || screen.kind === "list") {
      this.#mode = "menu";
    } else {
      this.#mode = "idle";
    }
  }

  async #drainRenders(): Promise<void> {
    this.#rendering = true;
    try {
      while (this.#pendingRender !== null && !this.#closed) {
        const job = this.#pendingRender;
        this.#pendingRender = null;
        let rendered: RenderedSurface | null = null;
        try {
          rendered = await this.#host.renderScreen(this, job.screen, job.mode);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.#host.log(`edge: render ${this.id}: ${msg}`);
          continue;
        }
        if (rendered === null || job.gen !== this.#renderGen || this.#closed || this.#conn === null) {
          if (job.full) {
            this.#markPendingFull();
          }
          continue;
        }
        let encoder = this.#encoder;
        if (
          encoder === null ||
          encoder.width !== rendered.width ||
          encoder.height !== rendered.height
        ) {
          encoder = new FrameEncoder(rendered.width, rendered.height);
          this.#encoder = encoder;
        }
        let frameMsg = encoder.encode(rendered.rgba, {
          full: job.full,
          grade: rendered.grade,
        });
        if (frameMsg === null) {
          continue;
        }
        const isPartial = frameMsg.w !== rendered.width || frameMsg.h !== rendered.height;
        const overwrote = this.#conn.enqueueFrame(encodeFrame(frameMsg));
        if (overwrote && isPartial) {
          encoder.reset();
          const fullMsg = encoder.encode(rendered.rgba, {
            full: true,
            grade: rendered.grade,
          });
          if (fullMsg !== null) {
            frameMsg = fullMsg;
            this.#conn.enqueueFrame(encodeFrame(frameMsg));
          }
        }
        this.#rev = encoder.rev;
        this.#nativeRev = encoder.rev & 0xffff;
        this.#hits = rendered.hits;
        this.#actions = rendered.actions;
        this.#actionRev = this.#nativeRev;
        this.#hasActionRev = true;
      }
    } finally {
      this.#rendering = false;
    }
  }

  #markPendingFull(): void {
    if (this.#pendingRender !== null) {
      this.#pendingRender.full = true;
    }
  }

  // ---- Tap input -----------------------------------------------------------

  handleTap(tap: TapMsg): void {
    if (this.#closed || this.#hits.length === 0) return;
    if (this.#hasActionRev && tap.revLo !== this.#actionRev) {
      return;
    }
    const id = hitTest(this.#hits, tap.x, tap.y);
    if (id === "") return;
    const mapping = this.#actions.get(id);
    const kind = mapping !== undefined && mapping.kind !== "" ? mapping.kind : id;
    const value = mapping?.value ?? "";

    switch (kind) {
      case "listen":
        this.beginCapture();
        break;
      case "rec-send":
        this.cancelCapture("send");
        break;
      case "rec-cancel": {
        const hadActive = this.#activeCapture !== null;
        this.cancelCapture("user");
        if (!hadActive) {
          if (this.#mode === "recording") {
            this.#mode = "idle";
          }
          this.#host.emit("turn.cancel", {
            terminal_id: this.id,
            seq: 0,
            reason: "user",
          });
        }
        break;
      }
      case "stop":
        this.stopAudio(true);
        break;
    }

    this.#host.emit("pointer.action", {
      terminal_id: this.id,
      action: id,
      value,
    });
  }

  // ---- Capture & RecEnd handshake -----------------------------------------

  noteBoardRecEnd(session: number): void {
    this.#recEnd.noteBoardRecEnd(session);
  }

  awaitBoardRecEnd(): Promise<void> {
    return this.#recEnd.awaitBoardRecEnd(this.closedPromise, () => this.#closed);
  }

  ingestPcm(session: number, pcm: Buffer, atMs: number): void {
    const cap = this.#pendingCapture;
    if (cap === null || cap.session !== (session & 0xffff)) return;
    cap.ingestPcm(pcm, atMs);
  }

  handleRecEnd(msg: RecEndMsg): void {
    this.noteBoardRecEnd(msg.session);
    const pending = this.#pendingCapture;
    if (pending === null || pending.session !== (msg.session & 0xffff)) {
      return;
    }
    if (msg.cancelled) {
      this.#host.log(`rec.end terminal=${this.id} session=${msg.session} cancelled=1`);
      pending.cancel("user");
    } else {
      pending.cancel("send");
    }
  }

  beginCapture(): void {
    this.#openCapture(ENDPOINT_LIMIT_MS, undefined);
  }

  startDeviceCapture(opts: DeviceCaptureOptions): void {
    this.#openCapture(Math.max(1, opts.seconds) * 1000, opts);
  }

  cancelCapture(reason: CancelReason): void {
    this.#captureOpenGen++;
    const active = this.#activeCapture;
    if (active !== null) {
      active.cancel(reason);
    }
  }

  #openCapture(limitMs: number, device: DeviceCaptureOptions | undefined): void {
    if (this.#closed) return;
    const gen = ++this.#captureOpenGen;
    const old = this.#activeCapture;
    if (old !== null) {
      old.cancel("supersede");
    }

    const startNow = (): void => {
      if (this.#closed || this.#captureOpenGen !== gen) return;
      const session = this.#nextRecSession();
      const captureHost: CaptureHost = {
        id: this.id,
        isClosed: () => this.#closed,
        closedPromise: this.closedPromise,
        nextTurn: () => this.nextTurn(),
        sendCtrl: (msgType, payload) => this.sendCtrl(msgType, payload),
        noteCaptureStop: (s) => {
          this.#recEnd.noteCaptureStop(s);
          if (this.#pendingCapture !== null && this.#pendingCapture.session === (s & 0xffff)) {
            this.#pendingCapture = null;
          }
        },
        awaitBoardRecEnd: () => this.awaitBoardRecEnd(),
        transcriber: () => this.#host.transcriber(),
        turnDetector: () => this.#host.turnDetector(),
        newVad: () => this.#host.newVad(),
        emit: (name, ev) => this.#host.emit(name, ev),
        log: (msg) => this.#host.log(msg),
        onCaptureReleased: (cap) => {
          if (this.#pendingCapture === cap) {
            this.#pendingCapture = null;
          }
          if (this.#activeCapture === cap) {
            this.#activeCapture = null;
            if (this.#mode === "recording") {
              this.#mode = "idle";
            }
          }
        },
      };
      const cap = new CaptureSession(captureHost, session, limitMs, device);
      this.sendCtrl(MsgType.RecCtrl, encodeRecCtrl({ op: RecOp.Start, session: cap.session }));
      this.#activeCapture = cap;
      this.#pendingCapture = cap;
      this.#mode = "recording";
      void cap.run();
    };

    if (old === null && !this.#recEnd.hasFreshUnackedStop()) {
      startNow();
      return;
    }

    void (async () => {
      if (old !== null) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          old.done,
          this.closedPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, CAPTURE_STOP_WAIT_MS);
            timer.unref();
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
      }
      if (this.#closed || this.#captureOpenGen !== gen) return;
      await this.awaitBoardRecEnd();
      startNow();
    })();
  }

  // ---- Playback & device controls -----------------------------------------

  speakStart(streamId: number, voice: string): number {
    return this.#playback.speakStart(streamId, voice);
  }

  speakChunk(streamId: number, text: string): void {
    this.#playback.speakChunk(streamId, text);
  }

  speakEnd(streamId: number): void {
    this.#playback.speakEnd(streamId);
  }

  filler(voice: string): number {
    return this.#playback.speakOnce(voice, FILLER_TEXT, true);
  }

  previewVoice(voice: string): number {
    return this.#playback.speakOnce(voice, PREVIEW_TEXT, true);
  }

  startPcmStream(
    streamId: number,
    chunks: Iterable<Buffer> | AsyncIterable<Buffer>,
  ): number {
    return this.#playback.startPcmStream(streamId, chunks);
  }

  stopAudio(aborted: boolean): void {
    this.#playback.stopAudio(aborted);
  }

  handleTTSAck(msg: { aborted: boolean; audioId: number }): void {
    this.#playback.handleTTSAck(msg);
  }

  chime(kind: ChimeName): void {
    this.sendCtrl(MsgType.Chime, encodeChime(chimeCode(kind)));
  }

  power(level: number): void {
    const clamped = Math.max(0, Math.min(100, Math.round(level)));
    this.setAsleep(clamped === 0);
    this.sendCtrl(MsgType.Power, encodePower(clamped));
  }

  volume(level: number): void {
    const clamped = Math.max(0, Math.min(100, Math.round(level)));
    this.sendCtrl(MsgType.Volume, encodeVolume(clamped));
  }

  led(cmd: LedCommand): void {
    const def = cmd.mode === "off" ? 0 : 255;
    this.sendCtrl(
      MsgType.Led,
      encodeLed({
        mode: ledModeCode(cmd.mode),
        r: cmd.r ?? def,
        g: cmd.g ?? def,
        b: cmd.b ?? def,
        periodMs: cmd.period_ms ?? 0,
      }),
    );
  }

  // ---- Lifecycle -----------------------------------------------------------

  emitDisconnectedOnce(): void {
    if (this.#replaced || this.#disconnectedEmitted) return;
    this.#disconnectedEmitted = true;
    this.#host.emit("terminal.disconnected", { terminal_id: this.id });
  }

  detach(conn: NativeConn): void {
    if (this.#conn !== conn) return;
    this.#conn = null;
    const durationMs = Date.now() - conn.startedMs;
    this.#host.log(
      `terminal.disconnected id=${this.id} ip=${conn.remoteIp} reason=${conn.sessionReason()} last_msg=${conn.lastMsgName()} duration=${durationMs}ms reconnects=${this.reconnects}`,
    );
    if (!this.#closed && !this.#replaced) {
      this.emitDisconnectedOnce();
    }
    this.close();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#captureOpenGen++;
    this.#pendingRender = null;
    this.#recEnd.close();
    this.#resolveClosed();

    const active = this.#activeCapture;
    this.#activeCapture = null;
    this.#pendingCapture = null;
    if (active !== null) {
      active.cancel("user");
    }

    this.#playback.close();

    const conn = this.#conn;
    this.#conn = null;
    if (conn !== null) {
      conn.close();
    }

    this.#host.unregisterTerminal(this);
  }
}

export interface TerminalServerOptions {
  host?: string;
  port?: number;
  handshakeLimit?: number;
  handshakeTimeoutMs?: number;
  readIdleTimeoutMs?: number;
}

/**
 * Pure TCP v2 server accepting hardware connections, validating HELLO handshakes,
 * tracking per-device reconnect counts, and routing binary envelopes to Terminals.
 */
export class TerminalServer {
  readonly #host: TerminalServerHost;
  readonly #bindHost: string | undefined;
  readonly #bindPort: number;
  readonly #handshakeLimit: number;
  readonly #handshakeTimeoutMs: number;
  readonly #readIdleTimeoutMs: number;

  readonly #known = new Set<string>();
  readonly #reconnects = new Map<string, number>();
  readonly #sockets = new Set<Socket>();

  #server: Server | null = null;
  #activeHandshakes = 0;
  #closed = false;

  constructor(host: TerminalServerHost, opts: TerminalServerOptions = {}) {
    this.#host = host;
    this.#bindHost = opts.host;
    this.#bindPort = opts.port !== undefined ? opts.port : DEFAULT_DEVICE_PORT;
    this.#handshakeLimit = opts.handshakeLimit ?? HANDSHAKE_LIMIT;
    this.#handshakeTimeoutMs = opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.#readIdleTimeoutMs = opts.readIdleTimeoutMs ?? READ_IDLE_TIMEOUT_MS;
  }

  address(): AddressInfo | null {
    const addr = this.#server?.address();
    if (addr === null || addr === undefined || typeof addr === "string") return null;
    return addr;
  }

  get port(): number {
    return this.address()?.port ?? 0;
  }

  reconnectsFor(id: string): number {
    return this.#reconnects.get(id) ?? 0;
  }

  async listen(): Promise<AddressInfo> {
    if (this.#server !== null) {
      const addr = this.address();
      if (addr !== null) return addr;
    }
    const server = createServer((socket) => {
      this.#accept(socket);
    });
    this.#server = server;

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error): void => {
        server.off("listening", onListen);
        reject(err);
      };
      const onListen = (): void => {
        server.off("error", onErr);
        resolve();
      };
      server.once("error", onErr);
      server.once("listening", onListen);
      if (this.#bindHost !== undefined && this.#bindHost !== "") {
        server.listen(this.#bindPort, this.#bindHost);
      } else {
        server.listen(this.#bindPort);
      }
    });

    server.on("error", (err) => {
      if (!this.#closed) {
        this.#host.log(`terminal.server error=${err.message}`);
      }
    });

    const addr = this.address();
    if (addr === null) {
      throw new Error("terminal server failed to bind address");
    }
    return addr;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const sock of [...this.#sockets]) {
      sock.destroy();
    }
    this.#sockets.clear();
    const server = this.#server;
    this.#server = null;
    if (server !== null) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }

  #trackConnect(id: string): number {
    if (this.#known.has(id)) {
      const next = (this.#reconnects.get(id) ?? 0) + 1;
      this.#reconnects.set(id, next);
      return next;
    }
    this.#known.add(id);
    return this.#reconnects.get(id) ?? 0;
  }

  #writeReject(socket: Socket, remote: string, reason: number, msg: string): void {
    this.#host.log(`terminal.reject remote=${remote} reason=${reason} msg=${msg}`);
    try {
      const wire = encodeEnvelope(MsgType.Reject, 0, encodeReject({ reason, msg }));
      socket.end(wire);
    } catch {
      socket.destroy();
    }
  }

  #accept(socket: Socket): void {
    const remote = `${unmapIp(socket.remoteAddress)}:${socket.remotePort ?? 0}`;
    if (this.#closed || this.#activeHandshakes >= this.#handshakeLimit) {
      this.#host.log(`terminal.reject remote=${remote} reason=busy msg=handshake limit reached`);
      socket.destroy();
      return;
    }

    this.#sockets.add(socket);
    this.#activeHandshakes++;
    let handshakeHeld = true;
    const releaseHandshake = (): void => {
      if (!handshakeHeld) return;
      handshakeHeld = false;
      this.#activeHandshakes = Math.max(0, this.#activeHandshakes - 1);
    };

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15_000);

    const decoder = new EnvelopeDecoder();
    let terminal: Terminal | null = null;
    let conn: NativeConn | null = null;
    let failed = false;

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const clearIdleTimer = (): void => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const armIdleTimer = (ms: number, reason: string): void => {
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (conn !== null) {
          conn.setReason(reason);
          conn.close();
        } else {
          failed = true;
          socket.destroy();
        }
      }, ms);
      idleTimer.unref();
    };

    armIdleTimer(this.#handshakeTimeoutMs, "handshake timeout");

    const handleHandshake = (env: WireEnvelope): void => {
      if (env.type !== MsgType.Hello) {
        failed = true;
        this.#writeReject(socket, remote, RejectReason.BadHello, "expected hello");
        return;
      }
      let hello: HelloMsg;
      try {
        hello = decodeHello(env.payload);
      } catch {
        failed = true;
        this.#writeReject(socket, remote, RejectReason.BadHello, "invalid hello");
        return;
      }
      if (hello.protoVersion !== PROTO_VERSION) {
        failed = true;
        this.#writeReject(socket, remote, RejectReason.BadVersion, "protocol version mismatch");
        return;
      }
      if (!constantTimeTokenMatch(hello.token, this.#host.token)) {
        failed = true;
        this.#writeReject(socket, remote, RejectReason.BadToken, "invalid token");
        return;
      }
      if (hello.id.trim().length === 0 || hello.width <= 0 || hello.height <= 0) {
        failed = true;
        this.#writeReject(socket, remote, RejectReason.BadHello, "invalid hello dimensions or id");
        return;
      }

      const remoteIp = unmapIp(socket.remoteAddress);
      const reconnects = this.#trackConnect(hello.id);
      const t = new Terminal(this.#host, hello, remoteIp, reconnects);
      const nc = new NativeConn({
        socket,
        remoteIp,
        pingIntervalMs: () => t.pingIntervalMs(),
        onClose: (closedConn) => {
          clearIdleTimer();
          t.detach(closedConn);
        },
      });
      t.attachConn(nc);

      // Authoritative HELLO: installTerminal marks the prior terminal replaced
      // BEFORE we close it so old detach/unregister never emits terminal.disconnected.
      const old = this.#host.installTerminal(t);
      if (old !== undefined) {
        old.conn?.setReason("replaced");
        old.close();
      }

      terminal = t;
      conn = nc;
      releaseHandshake();

      if (!nc.writeDirect(MsgType.Welcome, encodeWelcome(PROTO_VERSION))) {
        if (nc.closed) {
          failed = true;
          return;
        }
      }
      nc.startPinging();
      armIdleTimer(this.#readIdleTimeoutMs, "i/o timeout");

      this.#host.log(
        `terminal.connected id=${t.id} ip=${remoteIp} board=${t.board} fw=${t.firmware} reconnects=${reconnects}`,
      );
      this.#host.emit("terminal.connected", t.connectedEvent());
    };

    socket.on("data", (chunk: Buffer) => {
      if (failed) return;
      try {
        decoder.push(chunk, (env) => {
          if (failed) return;
          if (terminal === null || conn === null) {
            handleHandshake(env);
            return;
          }
          if (terminal.isClosed()) {
            conn.setReason("replaced");
            conn.close();
            failed = true;
            return;
          }
          armIdleTimer(this.#readIdleTimeoutMs, "i/o timeout");
          conn.noteMsg(env.type);
          this.#handleMessage(terminal, conn, env);
        });
      } catch (err) {
        failed = true;
        const msg = err instanceof Error ? err.message : String(err);
        if (conn !== null) {
          conn.setReason(`frame: ${msg}`);
          conn.close();
        } else {
          socket.destroy();
        }
      }
    });

    socket.on("error", (err) => {
      if (conn !== null) {
        conn.setReason(terminal?.isReplaced() ? "replaced" : err.message);
      }
    });

    socket.on("end", () => {
      if (conn !== null) {
        conn.setReason(terminal?.isReplaced() ? "replaced" : "EOF");
      }
    });

    socket.on("close", () => {
      clearIdleTimer();
      releaseHandshake();
      this.#sockets.delete(socket);
      if (conn !== null) {
        conn.setReason(terminal?.isReplaced() ? "replaced" : "EOF");
        conn.close();
      }
    });
  }

  #handleMessage(t: Terminal, nc: NativeConn, env: WireEnvelope): void {
    switch (env.type) {
      case MsgType.Ping:
        if (env.payload.length === 4) {
          nc.enqueueCtrl(MsgType.Pong, env.payload);
        }
        break;
      case MsgType.Pong:
        break;
      case MsgType.Telemetry: {
        try {
          const m = decodeTelemetry(env.payload);
          const sleeping = (m.flags & TelemetryFlag.Sleeping) !== 0;
          const charging = (m.flags & TelemetryFlag.Charging) !== 0;
          t.setAsleep(sleeping);
          this.#host.emit("terminal.telemetry", {
            terminal_id: t.id,
            wifi_rssi: m.wifiRssi,
            battery_pct: m.batteryPct,
            charging,
            sleeping,
            cpu_pct: m.cpuPct,
            free_heap: m.freeHeap,
            uptime_s: m.uptimeS,
          });
        } catch {
          // Ignore malformed telemetry payload.
        }
        break;
      }
      case MsgType.Tap: {
        try {
          const m = decodeTap(env.payload);
          t.handleTap(m);
        } catch {
          // Ignore malformed tap payload.
        }
        break;
      }
      case MsgType.RecPCM: {
        try {
          const m = decodeRecPCM(env.payload);
          t.ingestPcm(m.session, m.pcm, Date.now());
        } catch {
          // Ignore malformed RecPCM payload.
        }
        break;
      }
      case MsgType.RecEnd: {
        try {
          const m = decodeRecEnd(env.payload);
          // Immediate ack tracking on TCP reader path before any async dispatch.
          t.noteBoardRecEnd(m.session);
          t.handleRecEnd(m);
        } catch {
          // Ignore malformed RecEnd payload.
        }
        break;
      }
      case MsgType.TTSAck: {
        try {
          const m = decodeTTSAck(env.payload);
          t.handleTTSAck(m);
        } catch {
          // Ignore malformed TTSAck payload.
        }
        break;
      }
      case MsgType.Input: {
        try {
          const m = decodeInput(env.payload);
          const kind = inputKindName(m.kind);
          if (kind !== undefined) {
            this.#host.emit("terminal.input", {
              terminal_id: t.id,
              kind,
              id: m.id,
              value: m.value,
            });
          }
        } catch {
          // Ignore malformed input payload.
        }
        break;
      }
      case MsgType.Sensors: {
        try {
          const m = decodeSensors(env.payload);
          const envValid = (m.flags & SensorFlag.EnvValid) !== 0;
          const ev: TerminalSensorsEvent = {
            terminal_id: t.id,
            muted: (m.flags & SensorFlag.Muted) !== 0,
            env_valid: envValid,
            imu_valid: (m.flags & SensorFlag.ImuValid) !== 0,
            ...(envValid && m.tempCX100 !== SENSOR_TEMP_ABSENT
              ? { temp_c: Math.round(m.tempCX100) / 100 }
              : {}),
            ...(envValid && m.humidityX100 !== SENSOR_HUMIDITY_ABSENT
              ? { humidity_pct: Math.round(m.humidityX100) / 100 }
              : {}),
            ...(m.batteryMv > 0 ? { battery_mv: m.batteryMv } : {}),
          };
          this.#host.emit("terminal.sensors", ev);
        } catch {
          // Ignore malformed sensors payload.
        }
        break;
      }
      default:
        // Unknown device messages are ignored so firmware may extend message kinds.
        break;
    }
  }
}
