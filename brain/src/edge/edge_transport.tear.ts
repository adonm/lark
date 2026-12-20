// Stateful concurrent Tear model for the real unified TS Edge over TCP v2:
// TerminalServer + NativeConn + FrameEncoder (RAW/LZ4) + CaptureController + PlaybackController.
// Verifies hardware-side framebuffer integrity, strict TTS FIFO & audio_id ordering,
// capture handshake discipline, and authoritative reconnect takeover.
import { createConnection, type Socket } from "node:net";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { Edge } from "./edge.ts";
import { frameRms } from "./dsp.ts";
import { AssetCache, rgbaToRgb565BE } from "./pixel/index.ts";
import {
  EnvelopeDecoder,
  FrameCodec,
  HelloFlag,
  MsgType,
  PROTO_VERSION,
  RecOp,
  Shape,
  TTSOp,
  decodeFrame,
  decodeRecCtrl,
  decodeTTSCtrl,
  encodeEnvelope,
  encodeHello,
  encodeRecEnd,
  encodeRecPCM,
  encodeTTSAck,
  encodeTap,
  type WireEnvelope,
} from "./proto.ts";
import type { Screen, StreamingSynthesizer, Transcriber, TurnDetector, VAD } from "./types.ts";

const TOKEN = "tear-edge-secret";
const W = 360;
const H = 360;

/** Strict hardware-mirroring LZ4 raw block decompressor (mirrors firmware/main/frame.c). */
function lz4DecompressStrict(src: Uint8Array, expectedLen: number): Uint8Array {
  const dst = new Uint8Array(expectedLen);
  let ip = 0;
  let op = 0;
  const iend = src.length;
  while (ip < iend) {
    const token = src[ip++]!;
    let litLen = token >>> 4;
    if (litLen === 15) {
      let s: number;
      do {
        if (ip >= iend) throw new Error("truncated LZ4 lit len");
        s = src[ip++]!;
        litLen += s;
      } while (s === 255);
    }
    if (ip + litLen > iend || op + litLen > expectedLen) throw new Error("LZ4 lit overflow");
    if (litLen > 0) {
      dst.set(src.subarray(ip, ip + litLen), op);
      ip += litLen;
      op += litLen;
    }
    if (ip === iend) {
      if ((token & 0x0f) !== 0) throw new Error("nonzero match nibble at LZ4 end");
      break;
    }
    if (ip + 2 > iend) throw new Error("truncated LZ4 offset");
    const offset = src[ip]! | (src[ip + 1]! << 8);
    ip += 2;
    if (offset <= 0 || offset > op) throw new Error(`bad LZ4 offset ${offset} at ${op}`);
    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let s: number;
      do {
        if (ip >= iend) throw new Error("truncated LZ4 match len");
        s = src[ip++]!;
        matchLen += s;
      } while (s === 255);
    }
    if (op + matchLen > expectedLen) throw new Error("LZ4 match overflow");
    let pos = op - offset;
    for (let i = 0; i < matchLen; i++) dst[op++] = dst[pos++]!;
  }
  if (op !== expectedLen) throw new Error(`LZ4 decoded ${op}, want ${expectedLen}`);
  return dst;
}

class VirtualBoard {
  readonly socket: Socket;
  readonly #decoder = new EnvelopeDecoder();
  readonly fb = new Uint8Array(W * H * 2);
  #seq = 0;
  closed = false;
  welcomed = false;
  revLo = 0;
  frameCount = 0;
  frameErrors: string[] = [];
  ttsViolations: string[] = [];
  activeAudioId = 0;
  seenEndedIds = new Set<number>();
  recActive = false;
  recSession = 0;
  readonly recOps: Array<{ op: number; session: number }> = [];
  readonly ttsCtrls: Array<{ op: number; audioId: number }> = [];
  readonly #waiters = new Set<() => void>();

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      try {
        this.#decoder.push(chunk, (env) => this.#onEnv(env));
      } catch (err) {
        this.frameErrors.push(`wire decode error: ${String(err)}`);
      }
      this.#notify();
    });
    socket.on("close", () => {
      this.closed = true;
      this.#notify();
    });
    socket.on("error", () => {
      this.closed = true;
      this.#notify();
    });
  }

  #notify(): void {
    for (const wake of [...this.#waiters]) wake();
  }

  waitUntil(pred: () => boolean, timeoutMs = 40): Promise<boolean> {
    if (pred()) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const done = (ok: boolean): void => {
        clearTimeout(timer);
        this.#waiters.delete(check);
        resolve(ok);
      };
      const check = (): void => {
        if (pred()) done(true);
      };
      const timer = setTimeout(() => done(pred()), timeoutMs);
      timer.unref?.();
      this.#waiters.add(check);
    });
  }

  static async dial(port: number, id: string): Promise<VirtualBoard> {
    const socket = createConnection({ host: "127.0.0.1", port });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.setNoDelay(true);
    const b = new VirtualBoard(socket);
    b.send(
      MsgType.Hello,
      encodeHello({
        protoVersion: PROTO_VERSION,
        flags: HelloFlag.Battery | HelloFlag.Audio,
        width: W,
        height: H,
        shape: Shape.Round,
        id,
        board: "esp-vocat",
        firmware: "0.28.0",
        token: TOKEN,
      }),
    );
    await b.waitUntil(() => b.welcomed || b.closed, 2000);
    return b;
  }

  #onEnv(env: WireEnvelope): void {
    switch (env.type) {
      case MsgType.Ping:
        this.send(MsgType.Pong, env.payload);
        return;
      case MsgType.Welcome:
        this.welcomed = true;
        return;
      case MsgType.Frame: {
        const f = decodeFrame(env.payload);
        if (f.w === 0 || f.h === 0 || f.x + f.w > W || f.y + f.h > H) {
          this.frameErrors.push(`OOB frame ${f.x},${f.y} ${f.w}x${f.h}`);
          return;
        }
        const need = f.w * f.h * 2;
        let pixels: Uint8Array;
        try {
          if (f.codec === FrameCodec.Raw) {
            if (f.data.length !== need) throw new Error(`raw len ${f.data.length} != ${need}`);
            pixels = f.data;
          } else if (f.codec === FrameCodec.LZ4) {
            pixels = lz4DecompressStrict(f.data, need);
          } else {
            throw new Error(`unknown codec ${f.codec}`);
          }
        } catch (err) {
          this.frameErrors.push(`frame decode error rev=${f.revLo}: ${String(err)}`);
          return;
        }
        for (let row = 0; row < f.h; row++) {
          const dstOff = ((f.y + row) * W + f.x) * 2;
          const srcOff = row * f.w * 2;
          this.fb.set(pixels.subarray(srcOff, srcOff + f.w * 2), dstOff);
        }
        this.revLo = f.revLo;
        this.frameCount++;
        return;
      }
      case MsgType.RecCtrl: {
        const ctrl = decodeRecCtrl(env.payload);
        this.recOps.push(ctrl);
        if (ctrl.op === RecOp.Start) {
          this.recActive = true;
          this.recSession = ctrl.session;
        } else {
          if (this.recActive && ctrl.session === this.recSession) {
            this.recActive = false;
            this.send(MsgType.RecEnd, encodeRecEnd({ session: ctrl.session, cancelled: ctrl.op === RecOp.Cancel }));
          }
        }
        return;
      }
      case MsgType.TTSCtrl: {
        const ctrl = decodeTTSCtrl(env.payload);
        this.ttsCtrls.push(ctrl);
        if (ctrl.op === TTSOp.Start) {
          this.activeAudioId = ctrl.audioId;
        } else if (ctrl.op === TTSOp.End) {
          if (this.activeAudioId !== 0 && ctrl.audioId !== this.activeAudioId) {
            // Check FIFO inversion: an older stream's END must NEVER arrive after a newer stream's START.
            this.ttsViolations.push(`FIFO inversion: END(${ctrl.audioId}) arrived during active START(${this.activeAudioId})`);
          }
          this.seenEndedIds.add(ctrl.audioId);
        } else if (ctrl.op === TTSOp.Stop) {
          if (ctrl.audioId === 0 || ctrl.audioId === this.activeAudioId) {
            this.activeAudioId = 0;
          }
        }
        return;
      }
    }
  }

  send(type: number, payload: Buffer): void {
    if (this.closed) return;
    const seq = this.#seq;
    this.#seq = (this.#seq + 1) & 0xffff;
    this.socket.write(encodeEnvelope(type, seq, payload));
  }

  destroy(): void {
    this.closed = true;
    this.socket.destroy();
  }
}

function makeSpeechPcm(frames = 4): Buffer {
  const buf = Buffer.allocUnsafe(frames * 640);
  for (let i = 0; i < buf.length / 2; i++) {
    buf.writeInt16LE(i % 2 === 0 ? -4000 : 4000, i * 2);
  }
  return buf;
}

interface App {
  edge: Edge;
  board: VirtualBoard | null;
  routerStreamSeq: number;
  activeRouterStream: number;
  events: Array<{ name: string; payload: unknown }>;
  sttTranscript: string;
  lastRenderedScreen: Screen | null;
  refAssets: AssetCache;
  ref565Cache: Map<string, Uint8Array>;
  eventWaiters: Set<() => void>;
}

type Act =
  | { op: "render_home"; status: "idle" | "recording" | "speaking"; caption: string }
  | { op: "render_burst" }
  | { op: "tap_valid" }
  | { op: "tap_stale" }
  | { op: "tap_rec_cancel" }
  | { op: "start_rec" }
  | { op: "send_pcm_and_end"; cancelled: boolean; filler: boolean }
  | { op: "cancel_rec" }
  | { op: "speak_stream"; text: string }
  | { op: "preview_voice" }
  | { op: "play_tune" }
  | { op: "stop_audio" }
  | { op: "send_tts_ack"; aborted: boolean; stale: boolean }
  | { op: "reconnect_takeover" };

interface Snap {
  connected: boolean;
  frameErrors: string[];
  fbMismatch: string;
  ttsViolations: string[];
  activeAudioId: number;
  recActive: boolean;
  frameCount: number;
  lastPlayedIds: number[];
  speculatedFillers: string[];
}

interface State {
  seenStreamIds: number[];
}

const SPEECH_PCM = makeSpeechPcm(4);
const FILLERS = new Set(["um", "uh", "hmm"]);

const edgeHost = host<App, Act, Record<string, unknown>, Snap>({
  open: async () => {
    const app: App = {
      edge: undefined as unknown as Edge,
      board: null,
      routerStreamSeq: 0,
      activeRouterStream: 0,
      events: [],
      sttTranscript: "hello world",
      lastRenderedScreen: null,
      refAssets: new AssetCache(8),
      ref565Cache: new Map(),
      eventWaiters: new Set(),
    };
    const stt: Transcriber = {
      async transcribe(_pcm, signal) {
        await new Promise((r) => setTimeout(r, 1));
        if (signal?.aborted) throw new Error("aborted");
        return app.sttTranscript;
      },
      close() {},
    };
    const tts: StreamingSynthesizer = {
      sampleRate: () => 24000,
      async generate() {
        return { samples: new Float32Array(2400), rate: 24000 };
      },
      async generateStream(_t, _v, emit, signal) {
        if (signal?.aborted) throw new Error("aborted");
        await emit(new Float32Array(2400));
        return { rate: 24000, streamed: true };
      },
      close() {},
    };
    const td: TurnDetector = {
      predictPcm16: async () => 0.95,
      close() {},
    };
    const vadFactory = (): VAD => ({
      detect: (pcm) => frameRms(pcm) > 500,
      close() {},
    });

    app.edge = await Edge.create({
      host: "127.0.0.1",
      port: 0,
      token: TOKEN,
      transcriber: stt,
      synthesizer: tts,
      turnDetector: td,
      vadFactory,
      disableModels: true,
      log: () => undefined,
    });
    for (const name of [
      "terminal.connected",
      "terminal.disconnected",
      "pointer.action",
      "turn.speculate",
      "turn.commit",
      "turn.cancel",
      "turn.not_caught",
      "playback.done",
    ] as const) {
      app.edge.on(name, (payload) => {
        app.events.push({ name, payload });
        for (const wake of [...app.eventWaiters]) wake();
      });
    }
    app.board = await VirtualBoard.dial(app.edge.port, "vocat-tear");
    await new Promise((r) => setImmediate(r));
    return app;
  },
  act: async (app, a) => {
    const id = "vocat-tear";
    const b = app.board;
    const waitEvent = (pred: () => boolean, maxMs = 20): Promise<void> => {
      if (pred()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          app.eventWaiters.delete(check);
          resolve();
        };
        const check = (): void => {
          if (pred()) done();
        };
        const timer = setTimeout(done, maxMs);
        timer.unref?.();
        app.eventWaiters.add(check);
      });
    };
    switch (a.op) {
      case "render_home": {
        const before = b?.frameCount ?? 0;
        const scr: Screen = { kind: "home", status: a.status, caption: a.caption, show_intercom: true };
        app.lastRenderedScreen = scr;
        app.edge.render(id, scr);
        if (b !== null) await b.waitUntil(() => b.frameCount > before, 15);
        return { ok: true };
      }
      case "render_burst": {
        const before = b?.frameCount ?? 0;
        app.edge.render(id, { kind: "home", status: "idle", caption: "Burst 1", show_intercom: true });
        app.edge.render(id, { kind: "home", status: "idle", caption: "Burst 2", show_intercom: true });
        app.edge.render(id, { kind: "menu", page: 0 });
        const finalScr: Screen = { kind: "home", status: "idle", caption: "", show_intercom: true };
        app.lastRenderedScreen = finalScr;
        app.edge.render(id, finalScr);
        if (b !== null) await b.waitUntil(() => b.frameCount > before, 20);
        return { ok: true };
      }
      case "tap_valid": {
        if (b !== null) b.send(MsgType.Tap, encodeTap({ x: 180, y: 180, revLo: b.revLo }));
        await new Promise((r) => setTimeout(r, 2));
        return { ok: true };
      }
      case "tap_stale": {
        if (b !== null) b.send(MsgType.Tap, encodeTap({ x: 180, y: 180, revLo: (b.revLo + 99) & 0xffff }));
        await new Promise((r) => setTimeout(r, 1));
        return { ok: true };
      }
      case "tap_rec_cancel": {
        const hits = app.edge.hits(id);
        const cancelHit = hits.find((h) => h.id === "rec-cancel");
        if (b !== null && cancelHit !== undefined) {
          b.send(
            MsgType.Tap,
            encodeTap({
              x: cancelHit.x + Math.trunc(cancelHit.w / 2),
              y: cancelHit.y + Math.trunc(cancelHit.h / 2),
              revLo: b.revLo,
            }),
          );
          await b.waitUntil(() => !b.recActive, 10);
        } else {
          await new Promise((r) => setImmediate(r));
        }
        return { ok: true };
      }
      case "start_rec": {
        const beforeOps = b?.recOps.length ?? 0;
        app.edge.startRec(id);
        if (b !== null) await b.waitUntil(() => b.recOps.length > beforeOps, 12);
        return { ok: true };
      }
      case "send_pcm_and_end": {
        app.sttTranscript = a.filler ? "um" : "hello world";
        const beforeEvents = app.events.length;
        if (b !== null && b.recActive) {
          const sess = b.recSession;
          for (let off = 0; off < SPEECH_PCM.length; off += 640) {
            b.send(MsgType.RecPCM, encodeRecPCM({ session: sess, pcm: SPEECH_PCM.subarray(off, off + 640) }));
          }
          b.recActive = false;
          b.send(MsgType.RecEnd, encodeRecEnd({ session: sess, cancelled: a.cancelled }));
          await waitEvent(() => app.events.length > beforeEvents, 15);
        }
        return { ok: true };
      }
      case "cancel_rec": {
        const beforeOps = b?.recOps.length ?? 0;
        app.edge.cancelRec(id);
        if (b !== null) await b.waitUntil(() => !b.recActive || b.recOps.length > beforeOps, 8);
        return { ok: true };
      }
      case "speak_stream": {
        const beforeCtrls = b?.ttsCtrls.length ?? 0;
        const sid = ++app.routerStreamSeq;
        app.activeRouterStream = sid;
        app.edge.speakStart(id, sid, "juniper");
        app.edge.speakChunk(id, sid, a.text);
        app.edge.speakEnd(id, sid);
        if (b !== null) await b.waitUntil(() => b.ttsCtrls.length > beforeCtrls, 12);
        return { streamId: sid };
      }
      case "preview_voice": {
        const beforeCtrls = b?.ttsCtrls.length ?? 0;
        app.edge.previewVoice(id, "imogen");
        if (b !== null) await b.waitUntil(() => b.ttsCtrls.length > beforeCtrls, 12);
        return { ok: true };
      }
      case "play_tune": {
        const beforeCtrls = b?.ttsCtrls.length ?? 0;
        const sid = ++app.routerStreamSeq;
        app.activeRouterStream = sid;
        app.edge.playTune(id, [{ note: "C5", beats: 0.25 }], 120, "chime", sid);
        if (b !== null) await b.waitUntil(() => b.ttsCtrls.length > beforeCtrls, 12);
        return { streamId: sid };
      }
      case "stop_audio": {
        const beforeCtrls = b?.ttsCtrls.length ?? 0;
        app.edge.stopAudio(id);
        if (b !== null) await b.waitUntil(() => b.activeAudioId === 0 || b.ttsCtrls.length > beforeCtrls, 6);
        return { ok: true };
      }
      case "send_tts_ack": {
        const beforeEvents = app.events.length;
        if (b !== null) {
          const targetId = a.stale ? 999_999 : b.activeAudioId || app.activeRouterStream || 1;
          if (!a.stale) b.activeAudioId = 0;
          b.send(MsgType.TTSAck, encodeTTSAck({ audioId: targetId, aborted: a.aborted }));
        }
        await waitEvent(() => app.events.length > beforeEvents, a.stale ? 2 : 8);
        return { ok: true };
      }
      case "reconnect_takeover": {
        const oldBoard = app.board;
        const fresh = await VirtualBoard.dial(app.edge.port, id);
        app.board = fresh;
        app.lastRenderedScreen = null;
        if (oldBoard !== null) {
          await oldBoard.waitUntil(() => oldBoard.closed, 100);
        }
        const oldClosed = oldBoard?.closed ?? true;
        oldBoard?.destroy();
        return { welcomed: fresh.welcomed, oldClosed };
      }
    }
  },
  observe: async (app) => {
    const b = app.board;
    let fbMismatch = "";
    if (b !== null && app.lastRenderedScreen !== null && b.frameCount > 0) {
      const key = JSON.stringify(app.lastRenderedScreen);
      let want565 = app.ref565Cache.get(key);
      if (want565 === undefined) {
        const ref = await app.refAssets.renderScreen(app.lastRenderedScreen, W, H, "round");
        want565 = rgbaToRgb565BE(ref.rgba);
        app.ref565Cache.set(key, want565);
      }
      // Event-driven convergence: zero wait when framebuffer already matches,
      // and patient async wait if a coalesced render/TCP frame is still in flight.
      await b.waitUntil(() => Buffer.compare(b.fb, want565) === 0, 150);
      if (Buffer.compare(b.fb, want565) !== 0) {
        let diffBytes = 0;
        for (let i = 0; i < want565.length; i++) {
          if (b.fb[i] !== want565[i]) diffBytes++;
        }
        fbMismatch = `board framebuffer diverged from reference by ${diffBytes}/${want565.length} bytes after rev=${b.revLo}`;
      }
    }
    const speculatedFillers = app.events
      .filter((e) => e.name === "turn.speculate")
      .map((e) => String((e.payload as { transcript?: string }).transcript ?? "").trim().toLowerCase())
      .filter((t) => FILLERS.has(t));
    const lastPlayedIds = app.events
      .filter((e) => e.name === "playback.done")
      .map((e) => Number((e.payload as { stream_id?: number }).stream_id ?? 0));
    return {
      connected: b !== null && b.welcomed && !b.closed,
      frameErrors: b?.frameErrors ?? [],
      fbMismatch,
      ttsViolations: b?.ttsViolations ?? [],
      activeAudioId: b?.activeAudioId ?? 0,
      recActive: b?.recActive ?? false,
      frameCount: b?.frameCount ?? 0,
      lastPlayedIds,
      speculatedFillers,
    };
  },
  close: async (app) => {
    app.board?.destroy();
    await app.edge.close();
  },
});

export default test<Act, State, { edge: typeof edgeHost }>({
  id: "edge-tcp-v2-transport",
  maxSteps: 16,
  concurrency: 2,
  hosts: { edge: edgeHost },
  state: () => ({ seenStreamIds: [] }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.edge;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "render_home", status: "idle", caption: "" }, 2),
      choice<Act>({ op: "render_home", status: "idle", caption: "Timer · 4m" }, 2),
      choice<Act>({ op: "render_home", status: "recording", caption: "To Leo…" }, 2),
      choice<Act>({ op: "render_burst" }, 3),
      choice<Act>({ op: "tap_valid" }, 2),
      choice<Act>({ op: "tap_stale" }, 1),
      choice<Act>({ op: "tap_rec_cancel" }, 2),
      choice<Act>({ op: "start_rec" }, 2),
      choice<Act>({ op: "cancel_rec" }, 2),
      choice<Act>({ op: "speak_stream", text: "Hello there." }, 3),
      choice<Act>({ op: "preview_voice" }, 2),
      choice<Act>({ op: "play_tune" }, 2),
      choice<Act>({ op: "stop_audio" }, 2),
      choice<Act>({ op: "send_tts_ack", aborted: false, stale: false }, 3),
      choice<Act>({ op: "send_tts_ack", aborted: true, stale: false }, 2),
      choice<Act>({ op: "send_tts_ack", aborted: false, stale: true }, 1),
      choice<Act>({ op: "reconnect_takeover" }, 1),
    ];
    if (snap.recActive) {
      out.push(choice<Act>({ op: "send_pcm_and_end", cancelled: false, filler: false }, 3));
      out.push(choice<Act>({ op: "send_pcm_and_end", cancelled: false, filler: true }, 2));
      out.push(choice<Act>({ op: "send_pcm_and_end", cancelled: true, filler: false }, 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.edge.send(a);
  },
  reply(_w, sent, reply) {
    const r = reply as Record<string, unknown>;
    if (sent.action.op === "reconnect_takeover") {
      expect(r.welcomed, "reconnect-welcomed").toEqual(true);
      expect(r.oldClosed, "reconnect-replaces-old-socket").toEqual(true);
    }
  },
  check(w) {
    const snap = w.snapshots.edge;
    // 1. Every wire frame decoded strictly (valid geometry + RAW/LZ4 decompress).
    assert(snap.frameErrors.length === 0, "wire-frames-valid", snap.frameErrors.join("; "));
    // 1b. Board framebuffer matches reference full-screen render byte-for-byte (zero lost deltas).
    assert(snap.fbMismatch === "", "board-framebuffer-exact", snap.fbMismatch);
    // 2. Strict TTS FIFO ordering: no older END arriving after newer START.
    assert(snap.ttsViolations.length === 0, "tts-fifo-order", snap.ttsViolations.join("; "));
    // 3. No filler transcript may ever emit turn.speculate.
    assert(snap.speculatedFillers.length === 0, "no-filler-speculation", snap.speculatedFillers.join(","));
    // 4. Board remains connected after reconnect/normal operations.
    assert(snap.connected, "board-connected", "virtual board lost connection unexpectedly");
  },
});
