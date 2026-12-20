import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createConnection, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import sharp from "sharp";
import { RecEndTracker } from "./capture.ts";
import { SAMPLE_RATE, frameRms, readWavPcm, synthPcm, wavHeader } from "./dsp.ts";
import { Edge, type EdgeConfig } from "./edge.ts";
import {
  ClipCache,
  PlaybackController,
  TTS_PREFILL_BYTES,
  TtsPacer,
  TtsStream,
  clipKey,
  type PlaybackHost,
} from "./playback.ts";
import {
  ChimeKind,
  EnvelopeDecoder,
  FrameCodec,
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
  TTSOp,
  TelemetryFlag,
  decodeFrame,
  decodeHello,
  decodeInput,
  decodeLed,
  decodePingPong,
  decodeRecCtrl,
  decodeRecEnd,
  decodeRecPCM,
  decodeReject,
  decodeSensors,
  decodeTTSAck,
  decodeTTSCtrl,
  decodeTap,
  decodeTelemetry,
  decodeWelcome,
  encodeChime,
  encodeEnvelope,
  encodeFrame,
  encodeHello,
  encodeInput,
  encodeLed,
  encodePingPong,
  encodePower,
  encodeRecCtrl,
  encodeRecEnd,
  encodeRecPCM,
  encodeReject,
  encodeSensors,
  encodeTTSAck,
  encodeTTSCtrl,
  encodeTap,
  encodeTelemetry,
  encodeVolume,
  encodeWelcome,
  type WireEnvelope,
} from "./proto.ts";
import {
  NativeConn,
  Terminal,
  type RenderedSurface,
  type TerminalServerHost,
} from "./terminal_server.ts";
import { PHONON_TTS_RATE, PhononTTS } from "./tts_phonon.ts";
import type {
  EdgeEventMap,
  EdgeEventName,
  HitBox,
  StreamingSynthesizer,
  Synthesizer,
  Transcriber,
  TurnDetector,
  VAD,
  Voice,
} from "./types.ts";

const TEST_TOKEN = "lark-test-secret-token";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeTonePcm(samples: number, amp = 4000): Buffer {
  const buf = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(i % 2 === 0 ? -amp : amp, i * 2);
  }
  return buf;
}

class FakeSTT implements Transcriber {
  text: string;
  delayMs: number;
  calls = 0;
  abortedCalls = 0;

  constructor(text = "hello there", delayMs = 0) {
    this.text = text;
    this.delayMs = delayMs;
  }

  async transcribe(_pcm16: Buffer, signal?: AbortSignal): Promise<string> {
    this.calls++;
    if (this.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          this.abortedCalls++;
          reject(new Error("aborted"));
          return;
        }
        const onAbort = (): void => {
          clearTimeout(timer);
          this.abortedCalls++;
          reject(new Error("aborted"));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, this.delayMs);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    return this.text;
  }

  close(): void {}
}

class FakeTTS implements Synthesizer {
  calls = 0;

  async generate(_text: string, _voice: Voice): Promise<{ samples: Float32Array; rate: number }> {
    this.calls++;
    const samples = new Float32Array(1600);
    samples.fill(0.2);
    return { samples, rate: SAMPLE_RATE };
  }

  close(): void {}
}

class FakeTurnDetector implements TurnDetector {
  prob = 0.99;

  async predictPcm16(pcm16: Buffer): Promise<number> {
    return pcm16.length >= SAMPLE_RATE ? this.prob : 0.1;
  }

  close(): void {}
}

class FakeVAD implements VAD {
  closed = false;

  detect(pcm16: Buffer): boolean {
    return frameRms(pcm16) > 500;
  }

  close(): void {
    this.closed = true;
  }
}

/** Fake TCP v2 ESP32 hardware client for end-to-end tests. */
class FakeBoard {
  readonly socket: Socket;
  readonly #decoder = new EnvelopeDecoder();
  readonly #inbox: WireEnvelope[] = [];
  readonly #waiters: Array<() => void> = [];
  #closed = false;
  #seq = 0;
  revLo = 0;

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.#decoder.push(chunk, (env) => {
        if (env.type === MsgType.Ping) {
          this.send(MsgType.Pong, env.payload);
          return;
        }
        if (env.type === MsgType.Frame && env.payload.length >= 11) {
          this.revLo = decodeFrame(env.payload).revLo;
        }
        this.#inbox.push(env);
        this.#wake();
      });
    });
    socket.on("close", () => {
      this.#closed = true;
      this.#wake();
    });
    socket.on("error", () => {
      this.#closed = true;
      this.#wake();
    });
  }

  static async connect(port: number): Promise<FakeBoard> {
    const socket = createConnection({ host: "127.0.0.1", port });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.setNoDelay(true);
    return new FakeBoard(socket);
  }

  static async dialHello(
    port: number,
    id: string,
    opts?: {
      token?: string;
      protoVersion?: number;
      flags?: number;
      width?: number;
      height?: number;
      shape?: number;
      board?: string;
      firmware?: string;
    },
  ): Promise<{ board: FakeBoard; reply: WireEnvelope }> {
    const board = await FakeBoard.connect(port);
    board.send(
      MsgType.Hello,
      encodeHello({
        protoVersion: opts?.protoVersion ?? PROTO_VERSION,
        flags: opts?.flags ?? (HelloFlag.Battery | HelloFlag.Audio),
        width: opts?.width ?? 360,
        height: opts?.height ?? 360,
        shape: opts?.shape ?? Shape.Round,
        id,
        board: opts?.board ?? "esp-vocat",
        firmware: opts?.firmware ?? "0.28.0",
        token: opts?.token ?? TEST_TOKEN,
      }),
    );
    const reply = await board.nextEnvelope(3000);
    return { board, reply };
  }

  get closed(): boolean {
    return this.#closed;
  }

  send(type: number, payload: Buffer): void {
    const seq = this.#seq;
    this.#seq = (this.#seq + 1) & 0xffff;
    this.socket.write(encodeEnvelope(type, seq, payload));
  }

  sendTap(x: number, y: number, revLo = this.revLo): void {
    this.send(MsgType.Tap, encodeTap({ x, y, revLo }));
  }

  sendRecPcm(session: number, pcm: Buffer, chunkBytes = 640): void {
    for (let off = 0; off < pcm.length; off += chunkBytes) {
      const slice = pcm.subarray(off, Math.min(off + chunkBytes, pcm.length));
      this.send(MsgType.RecPCM, encodeRecPCM({ session, pcm: slice }));
    }
  }

  sendRecEnd(session: number, cancelled = false): void {
    this.send(MsgType.RecEnd, encodeRecEnd({ session, cancelled }));
  }

  sendTTSAck(audioId: number, aborted = false): void {
    this.send(MsgType.TTSAck, encodeTTSAck({ audioId, aborted }));
  }

  close(): void {
    this.socket.destroy();
  }

  async waitClosed(timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.#closed) {
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error("timed out waiting for board socket close");
      await this.#waitSignal(rem);
    }
  }

  async nextEnvelope(timeoutMs = 3000): Promise<WireEnvelope> {
    const deadline = Date.now() + timeoutMs;
    while (this.#inbox.length === 0) {
      if (this.#closed) throw new Error("board socket closed while waiting for envelope");
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error("timed out waiting for wire envelope");
      await this.#waitSignal(rem);
    }
    return this.#inbox.shift()!;
  }

  async waitForType(type: number, timeoutMs = 3000): Promise<WireEnvelope> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error(`timed out waiting for msg type 0x${type.toString(16)}`);
      }
      const env = await this.nextEnvelope(rem);
      if (env.type === type) return env;
    }
  }

  async expectQuiet(ms = 120): Promise<void> {
    await sleep(ms);
    if (this.#inbox.length > 0) {
      throw new Error(
        `expected quiet wire but got msg 0x${this.#inbox[0]!.type.toString(16)}`,
      );
    }
  }

  #wake(): void {
    const list = this.#waiters.splice(0);
    for (const fn of list) fn();
  }

  #waitSignal(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.#waiters.indexOf(wake);
        if (idx >= 0) this.#waiters.splice(idx, 1);
        resolve();
      }, ms);
      const wake = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.#waiters.push(wake);
    });
  }
}

class EventCollector {
  readonly events: Array<{ name: EdgeEventName; payload: unknown }> = [];
  readonly #waiters: Array<() => void> = [];
  readonly #unsubs: Array<() => void> = [];

  constructor(edge: Edge) {
    const names: EdgeEventName[] = [
      "ready",
      "terminal.connected",
      "terminal.disconnected",
      "terminal.telemetry",
      "terminal.input",
      "terminal.sensors",
      "turn.speculate",
      "turn.commit",
      "turn.cancel",
      "turn.not_caught",
      "pointer.action",
      "playback.done",
      "capture.progress",
      "capture.done",
    ];
    for (const name of names) {
      this.#unsubs.push(
        edge.on(name, (payload) => {
          this.events.push({ name, payload });
          const list = this.#waiters.splice(0);
          for (const fn of list) fn();
        }),
      );
    }
  }

  async waitFor<K extends EdgeEventName>(
    name: K,
    predicate: (ev: EdgeEventMap[K]) => boolean = () => true,
    timeoutMs = 3000,
  ): Promise<EdgeEventMap[K]> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      for (let i = 0; i < this.events.length; i++) {
        const entry = this.events[i]!;
        if (entry.name === name && predicate(entry.payload as EdgeEventMap[K])) {
          this.events.splice(i, 1);
          return entry.payload as EdgeEventMap[K];
        }
      }
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error(`timed out waiting for event "${name}"`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const idx = this.#waiters.indexOf(wake);
          if (idx >= 0) this.#waiters.splice(idx, 1);
          resolve();
        }, rem);
        const wake = (): void => {
          clearTimeout(timer);
          resolve();
        };
        this.#waiters.push(wake);
      });
    }
  }

  count(name: EdgeEventName): number {
    return this.events.filter((e) => e.name === name).length;
  }

  clear(): void {
    this.events.length = 0;
  }

  dispose(): void {
    for (const unsub of this.#unsubs) unsub();
    this.#unsubs.length = 0;
  }
}

async function startTestEdge(overrides: EdgeConfig = {}): Promise<{
  edge: Edge;
  events: EventCollector;
  stt: FakeSTT;
  tts: FakeTTS;
  turn: FakeTurnDetector;
  vads: FakeVAD[];
}> {
  const stt = new FakeSTT();
  const tts = new FakeTTS();
  const turn = new FakeTurnDetector();
  const vads: FakeVAD[] = [];
  const edge = new Edge({
    host: "127.0.0.1",
    port: 0,
    token: TEST_TOKEN,
    disableModels: true,
    transcriber: stt,
    synthesizer: tts,
    turnDetector: turn,
    vadFactory: () => {
      const v = new FakeVAD();
      vads.push(v);
      return v;
    },
    log: () => undefined,
    ...overrides,
  });
  const events = new EventCollector(edge);
  await edge.start();
  return { edge, events, stt, tts, turn, vads };
}

function centerOf(hits: readonly HitBox[], id: string): { x: number; y: number } {
  const h = hits.find((item) => item.id === id);
  assert.ok(h !== undefined, `hit box "${id}" not found in ${hits.map((x) => x.id).join(", ")}`);
  return { x: Math.floor(h.x + h.w / 2), y: Math.floor(h.y + h.h / 2) };
}

describe("Proto v2 codecs & EnvelopeDecoder cross-check", () => {
  it("round-trips every v2 message type and fragmented envelopes", () => {
    const hello = {
      protoVersion: PROTO_VERSION,
      flags: HelloFlag.Battery | HelloFlag.Audio,
      width: 360,
      height: 360,
      shape: Shape.Round,
      id: "vocat-33d8",
      board: "esp-vocat",
      firmware: "0.28.0",
      token: "secret",
    };
    assert.deepEqual(decodeHello(encodeHello(hello)), hello);
    assert.deepEqual(decodeWelcome(encodeWelcome(PROTO_VERSION)), { protoVersion: PROTO_VERSION });
    assert.deepEqual(decodeReject(encodeReject({ reason: RejectReason.BadToken, msg: "nope" })), {
      reason: RejectReason.BadToken,
      msg: "nope",
    });

    const telem = {
      wifiRssi: -55,
      batteryPct: 84,
      cpuPct: 19,
      flags: TelemetryFlag.Charging | TelemetryFlag.Sleeping,
      freeHeap: 215040,
      uptimeS: 4201,
    };
    assert.deepEqual(decodeTelemetry(encodeTelemetry(telem)), telem);
    assert.deepEqual(decodeTap(encodeTap({ x: 180, y: 240, revLo: 0x1234 })), {
      x: 180,
      y: 240,
      revLo: 0x1234,
    });

    const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
    const recPcm = decodeRecPCM(encodeRecPCM({ session: 7, pcm }));
    assert.equal(recPcm.session, 7);
    assert.deepEqual(recPcm.pcm, pcm);

    assert.deepEqual(decodeRecEnd(encodeRecEnd({ session: 9, cancelled: true })), {
      session: 9,
      cancelled: true,
    });
    assert.deepEqual(decodeTTSAck(encodeTTSAck({ aborted: false, audioId: 99 })), {
      aborted: false,
      audioId: 99,
    });
    assert.equal(decodePingPong(encodePingPong(0xdeadbeef)), 0xdeadbeef);

    const frame = {
      x: 10,
      y: 20,
      w: 40,
      h: 30,
      revLo: 5,
      codec: FrameCodec.LZ4,
      data: Buffer.from([0xaa, 0xbb, 0xcc]),
    };
    assert.deepEqual(decodeFrame(encodeFrame(frame)), frame);
    assert.deepEqual(decodeRecCtrl(encodeRecCtrl({ op: RecOp.Start, session: 12 })), {
      op: RecOp.Start,
      session: 12,
    });
    assert.deepEqual(decodeTTSCtrl(encodeTTSCtrl({ op: TTSOp.End, audioId: 12345 })), {
      op: TTSOp.End,
      audioId: 12345,
    });
    assert.deepEqual(encodeChime(ChimeKind.Intercom), Buffer.from([ChimeKind.Intercom]));
    assert.deepEqual(encodePower(150), Buffer.from([100]));
    assert.deepEqual(encodeVolume(-5), Buffer.from([0]));
    assert.deepEqual(decodeInput(encodeInput({ kind: InputKind.ImuShake, id: 2, value: 9 })), {
      kind: InputKind.ImuShake,
      id: 2,
      value: 9,
    });
    assert.deepEqual(
      decodeSensors(
        encodeSensors({
          tempCX100: 2345,
          humidityX100: 5120,
          batteryMv: 4120,
          flags: SensorFlag.EnvValid | SensorFlag.ImuValid,
        }),
      ),
      {
        tempCX100: 2345,
        humidityX100: 5120,
        batteryMv: 4120,
        flags: SensorFlag.EnvValid | SensorFlag.ImuValid,
        reserved: 0,
      },
    );
    assert.deepEqual(
      decodeLed(
        encodeLed({
          mode: LedModeCode.BlinkFast,
          r: 0x52,
          g: 0xd1,
          b: 0xa0,
          periodMs: 500,
        }),
      ),
      {
        mode: LedModeCode.BlinkFast,
        r: 0x52,
        g: 0xd1,
        b: 0xa0,
        periodMs: 500,
      },
    );

    // Fragmented + coalesced envelope stream decode
    const wire = Buffer.concat([
      encodeEnvelope(MsgType.Ping, 1, encodePingPong(111)),
      encodeEnvelope(MsgType.Pong, 2, encodePingPong(222)),
    ]);
    const dec = new EnvelopeDecoder();
    const got: WireEnvelope[] = [];
    for (let i = 0; i < wire.length; i += 3) {
      dec.push(wire.subarray(i, Math.min(i + 3, wire.length)), (m) => got.push(m));
    }
    assert.equal(got.length, 2);
    assert.equal(got[0]!.type, MsgType.Ping);
    assert.equal(decodePingPong(got[0]!.payload), 111);
    assert.equal(got[1]!.type, MsgType.Pong);
    assert.equal(decodePingPong(got[1]!.payload), 222);

    assert.throws(() => new EnvelopeDecoder().push(Buffer.alloc(8, 0x00), () => undefined));
  });
});

describe("TerminalServer TCP v2 handshake, replacement, and write scheduler", () => {
  it("handles HELLO/WELCOME, rejects bad token, empty token, bad version, and authoritative reconnect", async () => {
    const { edge, events } = await startTestEdge();
    try {
      await events.waitFor("ready");
      const health0 = edge.health();
      assert.equal(health0.ok, true);
      assert.equal(health0.models.stt.state, "ready");
      assert.equal(health0.terminals, 0);

      // Bad token -> RejectReason.BadToken
      const badTok = await FakeBoard.dialHello(edge.port, "vocat-bad", { token: "wrong" });
      assert.equal(badTok.reply.type, MsgType.Reject);
      assert.equal(decodeReject(badTok.reply.payload).reason, RejectReason.BadToken);
      badTok.board.close();

      // Bad protocol version -> RejectReason.BadVersion
      const badVer = await FakeBoard.dialHello(edge.port, "vocat-badver", { protoVersion: 99 });
      assert.equal(badVer.reply.type, MsgType.Reject);
      assert.equal(decodeReject(badVer.reply.payload).reason, RejectReason.BadVersion);
      badVer.board.close();

      // Bad dimensions -> RejectReason.BadHello
      const badDims = await FakeBoard.dialHello(edge.port, "vocat-dims", { width: 0 });
      assert.equal(badDims.reply.type, MsgType.Reject);
      assert.equal(decodeReject(badDims.reply.payload).reason, RejectReason.BadHello);
      badDims.board.close();

      // Valid HELLO -> WELCOME(2) + terminal.connected
      const first = await FakeBoard.dialHello(edge.port, "vocat-1");
      assert.equal(first.reply.type, MsgType.Welcome);
      assert.equal(decodeWelcome(first.reply.payload).protoVersion, PROTO_VERSION);
      const conn1 = await events.waitFor("terminal.connected");
      assert.equal(conn1.terminal_id, "vocat-1");
      assert.equal(conn1.shape, "round");
      assert.equal(conn1.reconnects, 0);
      assert.equal(edge.health().terminals, 1);

      // Telemetry updates asleep flag & emits terminal.telemetry
      first.board.send(
        MsgType.Telemetry,
        encodeTelemetry({
          wifiRssi: -60,
          batteryPct: 90,
          cpuPct: 12,
          flags: TelemetryFlag.Sleeping | TelemetryFlag.Charging,
          freeHeap: 180000,
          uptimeS: 50,
        }),
      );
      const telem = await events.waitFor("terminal.telemetry");
      assert.equal(telem.sleeping, true);
      assert.equal(telem.charging, true);
      assert.equal(edge.terminal("vocat-1")?.asleep, true);

      // Authoritative reconnect with same id while first socket is still open:
      // must close old socket and NEVER emit a stale terminal.disconnected!
      const second = await FakeBoard.dialHello(edge.port, "vocat-1");
      assert.equal(second.reply.type, MsgType.Welcome);
      const conn2 = await events.waitFor("terminal.connected");
      assert.equal(conn2.terminal_id, "vocat-1");
      assert.equal(conn2.reconnects, 1);
      await first.board.waitClosed();
      await sleep(80);
      assert.equal(events.count("terminal.disconnected"), 0);

      // Replacement connection responds to Ping -> Pong
      second.board.send(MsgType.Ping, encodePingPong(0x11223344));
      const pong = await second.board.waitForType(MsgType.Pong);
      assert.equal(decodePingPong(pong.payload), 0x11223344);

      // Clean disconnect emits single terminal.disconnected
      second.board.close();
      const disc = await events.waitFor("terminal.disconnected");
      assert.equal(disc.terminal_id, "vocat-1");
      await sleep(60);
      assert.equal(events.count("terminal.disconnected"), 0);
    } finally {
      events.dispose();
      await edge.close();
    }
  });

  it("rejects all connections when LARK_TOKEN is empty", async () => {
    const { edge, events } = await startTestEdge({ token: "" });
    try {
      const attempt = await FakeBoard.dialHello(edge.port, "vocat-empty", { token: "" });
      assert.equal(attempt.reply.type, MsgType.Reject);
      assert.equal(decodeReject(attempt.reply.payload).reason, RejectReason.BadToken);
      attempt.board.close();
    } finally {
      events.dispose();
      await edge.close();
    }
  });

  it("schedules ctrl > pcm+interleaved frame with strict FIFO reserved tail slot and reports frame overwrite", () => {
    const nc = new NativeConn({ socket: null, remoteIp: "127.0.0.1", pcmCap: 2 });
    assert.equal(nc.enqueuePcm(Buffer.from([1, 2])), true);
    assert.equal(nc.enqueuePcm(Buffer.from([3, 4])), true);
    // pcmOut is at pcmCap (2/2): normal enqueueOrdered rejects, while enqueueOrderedEnd
    // uses the reserved +1 tail slot directly in pcmOut so FIFO order cannot invert.
    assert.equal(nc.enqueuePcm(Buffer.from([9, 9])), false);
    const endPayload = encodeTTSCtrl({ op: TTSOp.End, audioId: 99 });
    assert.equal(nc.enqueueOrderedEnd(MsgType.TTSCtrl, endPayload), true);
    assert.equal(nc.pcmQueueLength, 3);
    // Tail slot is now occupied (pcmCap + 1): a second end rejects cleanly.
    assert.equal(nc.enqueueOrderedEnd(MsgType.TTSCtrl, endPayload), false);

    // First enqueueFrame reports overwrote=false; overwriting an unsent frame reports overwrote=true.
    assert.equal(nc.enqueueFrame(Buffer.from([8, 8])), false);
    assert.equal(nc.enqueueFrame(Buffer.from([9, 9])), true);
    assert.equal(nc.enqueueCtrl(MsgType.Pong, encodePingPong(42)), true);

    // 1. Ctrl wins first.
    const m1 = nc.nextMsg();
    assert.equal(m1?.msg.msgType, MsgType.Pong);
    // 2. First PCM packet.
    const m2 = nc.nextMsg();
    assert.equal(m2?.msg.msgType, MsgType.TTSPCM);
    assert.deepEqual(m2?.msg.payload, Buffer.from([1, 2]));
    // 3. Pending frame (latest-wins [9, 9]) is interleaved right after PCM packet!
    const m3 = nc.nextMsg();
    assert.equal(m3?.msg.msgType, MsgType.Frame);
    assert.deepEqual(m3?.msg.payload, Buffer.from([9, 9]));
    // 4. Second PCM packet (queue now has [endPayload], length 1 < pcmCap).
    const m4 = nc.nextMsg();
    assert.equal(m4?.msg.msgType, MsgType.TTSPCM);
    assert.deepEqual(m4?.msg.payload, Buffer.from([3, 4]));
    // 5. Enqueuing the next stream's Start while endPayload is still queued must stay strictly AFTER endPayload!
    const startNextPayload = encodeTTSCtrl({ op: TTSOp.Start, audioId: 100 });
    assert.equal(nc.enqueueOrdered(MsgType.TTSCtrl, startNextPayload), true);
    const m5 = nc.nextMsg();
    assert.equal(m5?.msg.msgType, MsgType.TTSCtrl);
    assert.deepEqual(m5?.msg.payload, endPayload);
    const m6 = nc.nextMsg();
    assert.equal(m6?.msg.msgType, MsgType.TTSCtrl);
    assert.deepEqual(m6?.msg.payload, startNextPayload);
    assert.equal(nc.nextMsg(), null);

    // drainPcm clears all queued PCM and the reserved tail end slot.
    assert.equal(nc.enqueuePcm(Buffer.from([5, 6])), true);
    assert.equal(nc.enqueuePcm(Buffer.from([7, 8])), true);
    assert.equal(nc.enqueueOrderedEnd(MsgType.TTSCtrl, endPayload), true);
    nc.drainPcm();
    assert.equal(nc.pcmQueueLength, 0);
    assert.equal(nc.nextMsg(), null);
    nc.close();
  });
});

describe("Rendering, dirty rects, tap hit layering, and revLo staleness", () => {
  it("layers Home intercom/menu over listen, deduplicates frames, and drops stale revLo taps", async () => {
    const { edge, events } = await startTestEdge();
    try {
      const { board } = await FakeBoard.dialHello(edge.port, "vocat-ui");
      try {
        await events.waitFor("terminal.connected");

        // First Home render with show_intercom=true sends full 360x360 frame.
        edge.render("vocat-ui", {
          kind: "home",
          status: "idle",
          caption: "Hello",
          show_intercom: true,
        });
        const f1Env = await board.waitForType(MsgType.Frame);
        const f1 = decodeFrame(f1Env.payload);
        assert.equal(f1.w, 360);
        assert.equal(f1.h, 360);
        assert.ok(f1.codec === FrameCodec.Raw || f1.codec === FrameCodec.LZ4);
        const rev1 = f1.revLo;

        // Identical render is deduplicated (no wire frame).
        edge.render("vocat-ui", {
          kind: "home",
          status: "idle",
          caption: "Hello",
          show_intercom: true,
        });
        await board.expectQuiet(120);

        // Caption-only update emits a smaller dirty-rect sub-frame.
        edge.render("vocat-ui", {
          kind: "home",
          status: "idle",
          caption: "Updated",
          show_intercom: true,
        });
        const f2Env = await board.waitForType(MsgType.Frame);
        const f2 = decodeFrame(f2Env.payload);
        assert.ok(f2.w * f2.h < 360 * 360, `expected dirty rect, got ${f2.w}x${f2.h}`);

        // Render idle Home with no caption so the 1-tap Intercom and Menu chrome
        // buttons sit layered over the full-screen listen hit box!
        edge.render("vocat-ui", {
          kind: "home",
          status: "idle",
          caption: "",
          show_intercom: true,
        });
        await board.waitForType(MsgType.Frame);

        const homeHits = edge.hits("vocat-ui");
        const intercomPt = centerOf(homeHits, "intercom");
        const menuPt = centerOf(homeHits, "menu");
        const listenBox = homeHits.find((h) => h.id === "listen");
        assert.ok(listenBox !== undefined, "expected listen hit box on idle Home");

        board.sendTap(intercomPt.x, intercomPt.y);
        const evIntercom = await events.waitFor("pointer.action");
        assert.equal(evIntercom.action, "intercom");
        assert.equal(evIntercom.value, "intercom");

        board.sendTap(menuPt.x, menuPt.y);
        const evMenu = await events.waitFor("pointer.action");
        assert.equal(evMenu.action, "menu");
        assert.equal(evMenu.value, "menu");

        // Tap center of screen (inside listen, outside top/bottom buttons) triggers listen + RecOp.Start.
        board.sendTap(180, 180);
        const evListen = await events.waitFor("pointer.action");
        assert.equal(evListen.action, "listen");
        const recStartEnv = await board.waitForType(MsgType.RecCtrl);
        assert.equal(decodeRecCtrl(recStartEnv.payload).op, RecOp.Start);
        edge.cancelRec("vocat-ui");
        const recCancelEnv = await board.waitForType(MsgType.RecCtrl);
        const cancelCtrl = decodeRecCtrl(recCancelEnv.payload);
        assert.equal(cancelCtrl.op, RecOp.Cancel);
        board.sendRecEnd(cancelCtrl.session, true);
        await events.waitFor("turn.cancel");

        // Render menu -> rev advances; stale tap stamped with rev1 must be dropped!
        edge.render("vocat-ui", { kind: "menu", page: 0 });
        const f3Env = await board.waitForType(MsgType.Frame);
        const revMenu = decodeFrame(f3Env.payload).revLo;
        assert.notEqual(revMenu, rev1);

        const menuHits = edge.hits("vocat-ui");
        const backPt = centerOf(menuHits, "menu-back");

        // Stale revLo -> dropped!
        board.sendTap(backPt.x, backPt.y, rev1);
        await sleep(120);
        assert.equal(events.count("pointer.action"), 0);

        // Current revLo -> delivered!
        board.sendTap(backPt.x, backPt.y, revMenu);
        const evBack = await events.waitFor("pointer.action");
        assert.equal(evBack.action, "menu-back");
      } finally {
        board.close();
      }
    } finally {
      events.dispose();
      await edge.close();
    }
  });

  it("never mutates FrameEncoder for superseded renders and re-encodes full frame on partial overwrite", async () => {
    const W = 16;
    const H = 16;
    const makeSurface = (pixels: Array<[number, number, number, number, number]>): RenderedSurface => {
      const rgba = new Uint8Array(W * H * 4);
      for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
      for (const [x, y, r, g, b] of pixels) {
        const off = (y * W + x) * 4;
        rgba[off] = r;
        rgba[off + 1] = g;
        rgba[off + 2] = b;
      }
      return { width: W, height: H, rgba, grade: 0, hits: [], actions: new Map() };
    };

    const gates = new Map<string, { promise: Promise<void>; release: () => void }>();
    const armGate = (caption: string): void => {
      let release!: () => void;
      const promise = new Promise<void>((r) => {
        release = r;
      });
      gates.set(caption, { promise, release });
    };
    const surfaces = new Map<string, RenderedSurface>([
      ["f0", makeSurface([])],
      ["f1", makeSurface([[2, 2, 255, 0, 0]])],
      [
        "f2",
        makeSurface([
          [2, 2, 255, 0, 0],
          [8, 8, 0, 255, 0],
        ]),
      ],
      [
        "f3",
        makeSurface([
          [2, 2, 255, 0, 0],
          [8, 8, 0, 255, 0],
          [12, 12, 0, 0, 255],
        ]),
      ],
    ]);

    const host: TerminalServerHost = {
      token: TEST_TOKEN,
      clipCache: new ClipCache(),
      installTerminal: () => undefined,
      unregisterTerminal: () => undefined,
      nextStreamId: () => 0x8000_0001,
      transcriber: () => undefined,
      synthesizer: () => undefined,
      turnDetector: () => undefined,
      newVad: () => undefined,
      async renderScreen(_t, screen) {
        const key = screen.caption ?? "f0";
        const g = gates.get(key);
        if (g !== undefined) {
          await g.promise;
        }
        return surfaces.get(key) ?? null;
      },
      emit: () => undefined,
      log: () => undefined,
    };

    const term = new Terminal(
      host,
      {
        protoVersion: PROTO_VERSION,
        flags: HelloFlag.Audio,
        width: W,
        height: H,
        shape: Shape.Rect,
        id: "delta-test",
        board: "esp-box3",
        firmware: "0.28.0",
        token: TEST_TOKEN,
      },
      "127.0.0.1",
      0,
    );
    const conn = new NativeConn({ socket: null, remoteIp: "127.0.0.1" });
    term.attachConn(conn);

    try {
      // 1. Render baseline f0 (full frame) and drain it so #pendingFrame is empty.
      term.render({ kind: "home", caption: "f0" });
      await sleep(20);
      const m0 = conn.nextMsg();
      assert.ok(m0 !== null);
      const f0 = decodeFrame(m0.msg.payload);
      assert.equal(f0.w, W);
      assert.equal(f0.h, H);
      assert.equal(conn.nextMsg(), null);

      // 2. Start async f1 (mutates pixel (2,2)), then supersede with f2 (keeps (2,2) AND adds (8,8)).
      // Because encoder.encode() is NOT called for superseded f1, f2 must diff against f0 and cover BOTH (2,2) and (8,8)!
      armGate("f1");
      term.render({ kind: "home", caption: "f1" });
      await sleep(10);
      term.render({ kind: "home", caption: "f2" });
      gates.get("f1")!.release();
      await sleep(30);

      const m2 = conn.nextMsg();
      assert.ok(m2 !== null);
      const f2 = decodeFrame(m2.msg.payload);
      assert.ok(f2.x <= 2 && f2.x + f2.w >= 10, `superseded f1 corrupted encoder prev: x=${f2.x} w=${f2.w}`);
      assert.ok(f2.y <= 2 && f2.y + f2.h >= 9, `superseded f1 corrupted encoder prev: y=${f2.y} h=${f2.h}`);
      assert.equal(f2.revLo, term.nativeRev);

      // 3. Partial overwrite recovery: enqueue partial f1 (changes (8,8) back to black) WITHOUT draining conn,
      // then enqueue partial f3 (changes (8,8) and (12,12)). Overwriting the unsent partial frame MUST reset
      // the encoder and re-encode a full WxH frame so no delta is ever dropped!
      term.render({ kind: "home", caption: "f1" });
      await sleep(20);
      term.render({ kind: "home", caption: "f3" });
      await sleep(20);

      const m3 = conn.nextMsg();
      assert.ok(m3 !== null);
      const f3 = decodeFrame(m3.msg.payload);
      assert.equal(f3.x, 0);
      assert.equal(f3.y, 0);
      assert.equal(f3.w, W);
      assert.equal(f3.h, H);
      assert.equal(f3.revLo, term.nativeRev);
    } finally {
      term.close();
    }
  });
});

describe("Capture, RecOpStop/MsgRecEnd handshake, speculative STT, cancel, and device capture", () => {
  it("enforces RecOpCancel -> MsgRecEnd -> RecOpStart handoff order and ignores stale RecEnd", async () => {
    const tracker = new RecEndTracker();
    tracker.noteCaptureStop(0xffff);
    assert.equal(tracker.hasFreshUnackedStop(), true);
    // Monotonic 16-bit wraparound ack: session 1 > 65535 mod 2^16.
    tracker.noteBoardRecEnd(1);
    assert.equal(tracker.hasFreshUnackedStop(), false);

    const { edge, events } = await startTestEdge();
    try {
      const { board } = await FakeBoard.dialHello(edge.port, "vocat-handoff");
      try {
        await events.waitFor("terminal.connected");

        edge.startRec("vocat-handoff");
        const start1 = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(start1.op, RecOp.Start);
        assert.equal(start1.session, 1);

        // Start a second capture while session 1 is active: Cancel(1) must precede Start(2),
        // and Start(2) must wait for MsgRecEnd(1).
        edge.startRec("vocat-handoff");
        const cancel1 = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(cancel1.op, RecOp.Cancel);
        assert.equal(cancel1.session, 1);
        await board.expectQuiet(60);

        board.sendRecEnd(1, false);
        const start2 = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(start2.op, RecOp.Start);
        assert.equal(start2.session, 2);

        // Stale duplicate RecEnd for session 1 must NOT end session 2;
        // mismatched RecPCM session must also be ignored.
        board.sendRecEnd(1, true);
        board.sendRecPcm(999, makeTonePcm(SAMPLE_RATE / 2));
        board.sendRecPcm(2, makeTonePcm(SAMPLE_RATE));
        board.sendRecPcm(2, Buffer.alloc(SAMPLE_RATE * 2 * 0.5));
        const stop2 = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(stop2.op, RecOp.Stop);
        assert.equal(stop2.session, 2);
        board.sendRecEnd(2, false);

        const commit = await events.waitFor("turn.commit");
        assert.equal(commit.transcript, "hello there");
        assert.equal(events.count("turn.cancel"), 0);
      } finally {
        board.close();
      }
    } finally {
      events.dispose();
      await edge.close();
    }
  });

  it("runs single quiet speculative STT probe, reuses on commit, handles not_caught, and aborts on user cancel", async () => {
    const { edge, events, stt, vads } = await startTestEdge();
    try {
      stt.delayMs = 30;
      const { board } = await FakeBoard.dialHello(edge.port, "vocat-spec");
      try {
        await events.waitFor("terminal.connected");

        // 1. Quiet speculative probe + reuse on commit.
        edge.startRec("vocat-spec");
        const s1 = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload).session;
        board.sendRecPcm(s1, makeTonePcm(SAMPLE_RATE));
        // 200ms silence triggers quiet probe (180ms threshold) -> turn.speculate.
        board.sendRecPcm(s1, Buffer.alloc(SAMPLE_RATE * 2 * 0.2));
        const spec = await events.waitFor("turn.speculate");
        assert.equal(spec.transcript, "hello there");
        assert.equal(stt.calls, 1);

        // 300ms more silence hits SmartTurn >= 0.90 + >= 400ms quiet -> Stop + commit.
        board.sendRecPcm(s1, Buffer.alloc(SAMPLE_RATE * 2 * 0.3));
        const stop1 = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(stop1.op, RecOp.Stop);
        board.sendRecEnd(s1, false);
        const commit = await events.waitFor("turn.commit");
        assert.equal(commit.transcript, "hello there");
        assert.equal(commit.seq, spec.seq);
        // Probe transcript was reused without a second STT call!
        assert.equal(stt.calls, 1);
        assert.equal(vads.every((v) => v.closed), true);

        // 2. Filler transcript -> turn.not_caught.
        stt.text = "um hmm";
        stt.delayMs = 0;
        edge.startRec("vocat-spec");
        const s2Ctrl = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(s2Ctrl.op, RecOp.Start);
        const s2 = s2Ctrl.session;
        board.sendRecPcm(s2, makeTonePcm(SAMPLE_RATE / 2));
        board.sendRecEnd(s2, false);
        const stop2Ctrl = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(stop2Ctrl.op, RecOp.Stop);
        assert.equal(stop2Ctrl.session, s2);
        const ncEv = await events.waitFor("turn.not_caught");
        assert.equal(ncEv.terminal_id, "vocat-spec");

        // 3. User cancel aborts in-flight 5-second STT immediately!
        stt.text = "slow reply";
        stt.delayMs = 5000;
        const callsBefore = stt.calls;
        edge.startRec("vocat-spec");
        const s3Ctrl = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(s3Ctrl.op, RecOp.Start);
        const s3 = s3Ctrl.session;
        board.sendRecPcm(s3, makeTonePcm(SAMPLE_RATE / 2));
        // Trigger send so commit() enters slow STT.
        board.sendRecEnd(s3, false);
        const stop3Ctrl = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(stop3Ctrl.op, RecOp.Stop);
        assert.equal(stop3Ctrl.session, s3);
        const deadline = Date.now() + 2000;
        while (stt.calls === callsBefore && Date.now() < deadline) {
          await sleep(10);
        }
        assert.ok(stt.calls > callsBefore, "expected in-flight STT to start");

        const cancelStart = Date.now();
        edge.cancelRec("vocat-spec");
        const cancelEv = await events.waitFor("turn.cancel");
        assert.equal(cancelEv.reason, "user");
        assert.ok(Date.now() - cancelStart < 500, "user cancel must abort STT immediately");
        assert.ok(stt.abortedCalls >= 1);

        // 4. New speech after speculation cancels with reason="speech", then wall-clock stall commits!
        stt.text = "first part";
        stt.delayMs = 15;
        edge.startRec("vocat-spec");
        const s4Ctrl = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(s4Ctrl.op, RecOp.Start);
        const s4 = s4Ctrl.session;
        board.sendRecPcm(s4, makeTonePcm(SAMPLE_RATE));
        board.sendRecPcm(s4, Buffer.alloc(SAMPLE_RATE * 2 * 0.2));
        const spec4 = await events.waitFor("turn.speculate");
        assert.equal(spec4.transcript, "first part");

        // Resume speaking -> cancels speculation with reason="speech", then stop sending PCM
        // so the 20ms wall-clock stall timer drives endpointing to commit!
        stt.text = "first part and more";
        board.sendRecPcm(s4, makeTonePcm(SAMPLE_RATE / 2));
        const speechCancel = await events.waitFor("turn.cancel");
        assert.equal(speechCancel.reason, "speech");
        assert.equal(speechCancel.seq, spec4.seq);

        const stop4Ctrl = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(stop4Ctrl.op, RecOp.Stop);
        board.sendRecEnd(s4, false);
        const commit4 = await events.waitFor("turn.commit");
        assert.equal(commit4.transcript, "first part and more");

        // 5. Filler transcript in quiet probe must NOT emit turn.speculate, and still emits turn.not_caught on commit.
        stt.text = "um hmm";
        stt.delayMs = 20;
        const fillerCallsBefore = stt.calls;
        events.clear();
        edge.startRec("vocat-spec");
        const s5Ctrl = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(s5Ctrl.op, RecOp.Start);
        const s5 = s5Ctrl.session;
        board.sendRecPcm(s5, makeTonePcm(SAMPLE_RATE));
        board.sendRecPcm(s5, Buffer.alloc(SAMPLE_RATE * 2 * 0.2));
        await sleep(80);
        assert.equal(events.count("turn.speculate"), 0, "filler probe must not emit turn.speculate");
        board.sendRecPcm(s5, Buffer.alloc(SAMPLE_RATE * 2 * 0.3));
        const stop5Ctrl = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(stop5Ctrl.op, RecOp.Stop);
        board.sendRecEnd(s5, false);
        const nc5 = await events.waitFor("turn.not_caught");
        assert.equal(nc5.terminal_id, "vocat-spec");
        assert.equal(events.count("turn.speculate"), 0);
        assert.equal(stt.calls, fillerCallsBefore + 1);

        // 6. Late MsgRecEnd(cancelled=true) arriving after stopBoard() during #commit() must NOT abort commit.
        stt.text = "keep this commit";
        stt.delayMs = 150;
        events.clear();
        edge.startRec("vocat-spec");
        const s6Ctrl = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(s6Ctrl.op, RecOp.Start);
        const s6 = s6Ctrl.session;
        board.sendRecPcm(s6, makeTonePcm(SAMPLE_RATE));
        board.sendRecPcm(s6, Buffer.alloc(SAMPLE_RATE * 2 * 0.5));
        const stop6Ctrl = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(stop6Ctrl.op, RecOp.Stop);
        assert.equal(stop6Ctrl.session, s6);
        // Send late RecEnd with cancelled=true while #commit() is running slow STT!
        board.sendRecEnd(s6, true);
        const commit6 = await events.waitFor("turn.commit");
        assert.equal(commit6.transcript, "keep this commit");
        assert.equal(events.count("turn.cancel"), 0);

        // 7. rec-cancel tap when #activeCapture === null (stale UI or pending #openCapture wait)
        // aborts any pending open and emits turn.cancel(reason="user") so router recovers cleanly.
        events.clear();
        edge.render("vocat-spec", { kind: "home", status: "recording" });
        await board.waitForType(MsgType.Frame);
        const recCancelPt = centerOf(edge.hits("vocat-spec"), "rec-cancel");

        // 7a. Stale recording UI with no active capture:
        board.sendTap(recCancelPt.x, recCancelPt.y);
        const staleCancel = await events.waitFor("turn.cancel");
        assert.equal(staleCancel.terminal_id, "vocat-spec");
        assert.equal(staleCancel.reason, "user");
        await events.waitFor("pointer.action");

        // 7b. Pending #openCapture waiting on awaitBoardRecEnd():
        stt.delayMs = 0;
        edge.startRec("vocat-spec");
        const s7Start = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(s7Start.op, RecOp.Start);
        edge.cancelRec("vocat-spec");
        const s7Cancel = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(s7Cancel.op, RecOp.Cancel);
        await events.waitFor("turn.cancel");
        // Do NOT send MsgRecEnd(s7) yet; startRec queues behind awaitBoardRecEnd() with #activeCapture === null.
        edge.startRec("vocat-spec");
        await board.expectQuiet(40);
        // Now tap rec-cancel while #openCapture is awaiting MsgRecEnd:
        board.sendTap(recCancelPt.x, recCancelPt.y);
        const pendingCancel = await events.waitFor("turn.cancel");
        assert.equal(pendingCancel.terminal_id, "vocat-spec");
        assert.equal(pendingCancel.reason, "user");
        // Completing the old RecEnd must NOT start a new recording because the pending open was aborted!
        board.sendRecEnd(s7Start.session, true);
        await board.expectQuiet(100);
      } finally {
        board.close();
      }
    } finally {
      events.dispose();
      await edge.close();
    }
  });

  it("runs diagnostic captureStart/captureStop, transcribeFile, ttsWav, and normalizePortrait", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lark-edge-test-"));
    const { edge, events } = await startTestEdge();
    try {
      const { board } = await FakeBoard.dialHello(edge.port, "vocat-diag");
      try {
        await events.waitFor("terminal.connected");
        const wavOut = join(dir, "diag.wav");
        edge.captureStart("vocat-diag", "cap-1", wavOut, 2);
        const progress = await events.waitFor("capture.progress");
        assert.equal(progress.capture_id, "cap-1");
        const recStart = decodeRecCtrl((await board.waitForType(MsgType.RecCtrl)).payload);
        assert.equal(recStart.op, RecOp.Start);

        board.sendRecPcm(recStart.session, makeTonePcm(SAMPLE_RATE / 2));
        // Allow loopback TCP packets to reach the server before synchronous captureStop.
        await sleep(50);
        edge.captureStop("vocat-diag");
        const done = await events.waitFor("capture.done");
        assert.equal(done.capture_id, "cap-1");
        assert.equal(done.error, undefined);
        assert.ok(done.seconds > 0);
        const decoded = readWavPcm(wavOut);
        assert.ok(decoded.length > 0);

        // transcribeFile
        const transcript = await edge.transcribeFile(wavOut);
        assert.equal(transcript, "hello there");

        // ttsWav
        const ttsOut = join(dir, "spoken.wav");
        await edge.ttsWav("juniper", "hello world", ttsOut);
        const info = await stat(ttsOut);
        assert.ok(info.size > 44);

        // normalizePortrait on synthetic 1024x1024 4-quadrant sheet + asset cache eviction
        const portraitDir = join(dir, "portrait");
        await mkdtemp(join(dir, "p-")); // ensure parent exists
        const rawSheet = Buffer.alloc(1024 * 1024 * 4, 255);
        for (let q = 0; q < 4; q++) {
          const x0 = (q % 2) * 512;
          const y0 = Math.floor(q / 2) * 512;
          for (let y = 0; y < 512; y++) {
            for (let x = 0; x < 512; x++) {
              const off = ((y0 + y) * 1024 + (x0 + x)) * 4;
              const fg = x >= 150 && x < 380 && y >= 150 && y < 380;
              rawSheet[off] = fg ? 220 : 20 + q * 10;
              rawSheet[off + 1] = fg ? 180 - q * 20 : 20;
              rawSheet[off + 2] = fg ? 150 : 30;
              rawSheet[off + 3] = 255;
            }
          }
        }
        const { mkdir } = await import("node:fs/promises");
        await mkdir(portraitDir, { recursive: true });
        await sharp(rawSheet, { raw: { width: 1024, height: 1024, channels: 4 } })
          .png()
          .toFile(join(portraitDir, "sheet.png"));

        edge.render("vocat-diag", { kind: "home", asset_dir: portraitDir });
        await board.waitForType(MsgType.Frame);
        assert.equal(edge.assetCache.size, 1);

        await edge.normalizePortrait(portraitDir);
        assert.equal(edge.assetCache.size, 0);
        const idlePose = await stat(join(portraitDir, "pixel_idle.png"));
        assert.ok(idlePose.size > 0);
      } finally {
        board.close();
      }
    } finally {
      events.dispose();
      await edge.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Playback: 1-ahead prefetch, pacing, HTTP TTS cancel, deferred TTS behind PCM, pinned LRU", () => {
  it("enforces TTS_PREFILL_BYTES=8000 and ClipCache pinned LRU + overwrite accounting", () => {
    assert.equal(TTS_PREFILL_BYTES, 8000);

    const cache = new ClipCache(500);
    cache.put(clipKey("juniper", "Mm-hmm."), Buffer.alloc(100, 1), true);
    cache.put("k1", Buffer.alloc(100, 2), false);
    assert.equal(cache.size, 200);

    // Overwrite k1 with larger clip -> size updates accurately.
    cache.put("k1", Buffer.alloc(300, 3), false);
    assert.equal(cache.size, 400);

    // Adding k2 (250 bytes) exceeds 500 -> evicts unpinned k1, NEVER evicts pinned filler!
    cache.put("k2", Buffer.alloc(250, 4), false);
    assert.equal(cache.size, 350);
    assert.equal(cache.get("k1"), undefined);
    assert.ok(cache.get(clipKey("juniper", "Mm-hmm.")) !== undefined);
    assert.ok(cache.get("k2") !== undefined);
  });

  it("prefetches sentence 2 while sentence 1 streams and preserves strict FIFO PCM order", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let markSecondStarted!: () => void;
    const secondStarted = new Promise<void>((r) => {
      markSecondStarted = r;
    });

    const synth: StreamingSynthesizer = {
      sampleRate: () => PHONON_TTS_RATE,
      async generate() {
        return { samples: new Float32Array(0), rate: PHONON_TTS_RATE };
      },
      async generateStream(text, _voice, emit, signal) {
        const isFirst = text === "First sentence.";
        const chunk = new Float32Array(7200).fill(isFirst ? 0.2 : 0.4);
        if (!(await emit(chunk))) {
          return { rate: PHONON_TTS_RATE, streamed: true };
        }
        if (isFirst) {
          await Promise.race([
            firstGate,
            new Promise<void>((r) => signal?.addEventListener("abort", () => r(), { once: true })),
          ]);
        } else {
          markSecondStarted();
        }
        return { rate: PHONON_TTS_RATE, streamed: true };
      },
      close() {},
    };

    const emitted: Buffer[] = [];
    const host: PlaybackHost = {
      id: "t-prefetch",
      isClosed: () => false,
      nextStreamId: () => 1,
      synthesizer: () => synth,
      clipCache: new ClipCache(),
      hasActiveCapture: () => false,
      hasFreshUnackedStop: () => false,
      awaitBoardRecEnd: async () => undefined,
      sendCtrl: () => true,
      enqueueOrdered: () => true,
      enqueueOrderedEnd: () => true,
      enqueuePcmBlocking: async (payload) => {
        emitted.push(payload);
        return true;
      },
      drainPcm: () => undefined,
      setSpeakingMode: () => undefined,
      emit: () => undefined,
      log: () => undefined,
    };

    const stream = new TtsStream(host, 1, { id: "juniper", name: "Juniper", lang: "en" });
    const runPromise = stream.run();
    stream.push("First sentence.");
    stream.push("Second sentence.");
    stream.endInput();

    // Sentence 2 must begin prefetching while sentence 1 is still gated open!
    await Promise.race([
      secondStarted,
      sleep(2000).then(() => {
        throw new Error("sentence 2 did not prefetch while sentence 1 was streaming");
      }),
    ]);

    releaseFirst();
    await runPromise;

    const all = Buffer.concat(emitted);
    assert.ok(all.length >= 16_000, `expected both sentences PCM, got ${all.length} bytes`);
    const firstSample = all.readInt16LE(200);
    const lastSample = all.readInt16LE(all.length - 200);
    assert.ok(
      lastSample > firstSample,
      `PCM out of order: first=${firstSample}, last=${lastSample}`,
    );
  });

  it("paces long speech via ttsMaxLead and unblocks immediately on cancel", async () => {
    // Deterministic pacer clock test: idle gap resets playUntil to now (no burst credit).
    let nowMs = 1000;
    const sleeps: number[] = [];
    const pacer = new TtsPacer(200, {
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        nowMs += ms;
        return true;
      },
    });
    const ac = new AbortController();
    // 250ms chunk (8000 bytes): playUntil becomes 1250 (lead 250 <= 200 after next chunk).
    assert.equal(await pacer.wait(ac.signal, 8000), true);
    assert.equal(sleeps.length, 0);
    // Another 250ms chunk at t=1000 -> playUntil-now-maxLead = 250-200 = 50ms sleep!
    assert.equal(await pacer.wait(ac.signal, 8000), true);
    assert.deepEqual(sleeps, [50]);
    // Idle gap of 5s: playUntil clamps to now (6050), no burst credit!
    nowMs += 5000;
    assert.equal(await pacer.wait(ac.signal, 8000), true);
    assert.equal(sleeps.length, 1);

    // Real-time stream pacing + immediate cancel unblock.
    const synth: StreamingSynthesizer = {
      sampleRate: () => PHONON_TTS_RATE,
      async generate() {
        return { samples: new Float32Array(0), rate: PHONON_TTS_RATE };
      },
      async generateStream(_t, _v, emit, signal) {
        const chunk = new Float32Array(12000).fill(0.25); // 500ms @ 24kHz
        for (let i = 0; i < 16; i++) {
          if (signal?.aborted) break;
          if (!(await emit(chunk))) break;
        }
        return { rate: PHONON_TTS_RATE, streamed: true };
      },
      close() {},
    };

    let firstPacket!: () => void;
    const gotFirst = new Promise<void>((r) => {
      firstPacket = r;
    });
    const host: PlaybackHost = {
      id: "t-pace",
      isClosed: () => false,
      nextStreamId: () => 1,
      synthesizer: () => synth,
      clipCache: new ClipCache(),
      hasActiveCapture: () => false,
      hasFreshUnackedStop: () => false,
      awaitBoardRecEnd: async () => undefined,
      sendCtrl: () => true,
      enqueueOrdered: () => true,
      enqueueOrderedEnd: () => true,
      enqueuePcmBlocking: async () => {
        firstPacket();
        return true;
      },
      drainPcm: () => undefined,
      setSpeakingMode: () => undefined,
      emit: () => undefined,
      log: () => undefined,
    };

    const stream = new TtsStream(host, 1, { id: "juniper", name: "Juniper", lang: "en" });
    stream.maxLeadMs = 100;
    const done = stream.run();
    stream.push("very long paced utterance");
    await gotFirst;
    const t0 = Date.now();
    stream.cancel();
    await done;
    assert.ok(Date.now() - t0 < 250, "cancel did not unblock pacing promptly");
  });

  it("streams real PhononTTS HTTP 24kHz PCM immediately and aborts HTTP request on cancel", async () => {
    // 600ms of 24kHz s16le PCM exceeds 250ms prefill so first packet flushes while server stays open.
    const chunkPcm = Buffer.alloc((PHONON_TTS_RATE * 6) / 10 * 2);
    for (let i = 0; i < chunkPcm.length; i += 2) {
      chunkPcm.writeInt16LE(6000, i);
    }

    let markAborted!: () => void;
    const serverAborted = new Promise<void>((r) => {
      markAborted = r;
    });
    const httpSrv = createHttpServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200);
        res.end("ok");
        return;
      }
      res.writeHead(200, { "Content-Type": "audio/pcm" });
      res.write(chunkPcm);
      req.on("close", () => markAborted());
    });
    await new Promise<void>((resolve) => httpSrv.listen(0, "127.0.0.1", resolve));
    const addr = httpSrv.address() as AddressInfo;
    const tts = await PhononTTS.create({ baseURL: `http://127.0.0.1:${addr.port}` });

    try {
      const received: Buffer[] = [];
      let gotFirst!: () => void;
      const firstReady = new Promise<void>((r) => {
        gotFirst = r;
      });
      const host: PlaybackHost = {
        id: "t-http-tts",
        isClosed: () => false,
        nextStreamId: () => 1,
        synthesizer: () => tts,
        clipCache: new ClipCache(),
        hasActiveCapture: () => false,
        hasFreshUnackedStop: () => false,
        awaitBoardRecEnd: async () => undefined,
        sendCtrl: () => true,
        enqueueOrdered: () => true,
        enqueueOrderedEnd: () => true,
        enqueuePcmBlocking: async (payload) => {
          received.push(payload);
          gotFirst();
          return true;
        },
        drainPcm: () => undefined,
        setSpeakingMode: () => undefined,
        emit: () => undefined,
        log: () => undefined,
      };

      const stream = new TtsStream(host, 1, { id: "juniper", name: "Juniper", lang: "en" });
      const runPromise = stream.run();
      stream.push("hello phonon streaming");

      await Promise.race([
        firstReady,
        sleep(2000).then(() => {
          throw new Error("timed out waiting for streamed PCM from PhononTTS");
        }),
      ]);
      assert.ok(received.length > 0 && received[0]!.length > 0);

      stream.cancel();
      await Promise.race([
        serverAborted,
        sleep(2000).then(() => {
          throw new Error("cancel did not abort in-flight PhononTTS HTTP request");
        }),
      ]);
      await runPromise;
    } finally {
      await tts.close();
      await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
    }
  });

  it("defers TTS behind active tune PCM, promotes on tune TTSAck, and cancels deferred TTS on stopAudio", async () => {
    const { edge, events } = await startTestEdge();
    try {
      const { board } = await FakeBoard.dialHello(edge.port, "vocat-defer");
      try {
        await events.waitFor("terminal.connected");

        // 1. Start a tune; speakStart arrives while tune owns the channel.
        // Edge owns one strictly positive monotonic stream ID sequence (1..0x7fffffff)
        // shared across edge.nextStreamId() and internal tune/filler/preview streams.
        const seenIds = new Set<number>();
        const recordStreamId = (id: number, prev: number): number => {
          assert.ok(id >= 1 && id <= 0x7fff_ffff, `expected positive streamId in 1..0x7fffffff, got ${id}`);
          assert.ok(id > prev, `expected monotonic streamId > ${prev}, got ${id}`);
          assert.equal(seenIds.has(id), false, `duplicate streamId ${id}`);
          seenIds.add(id);
          return id;
        };

        const tuneId = recordStreamId(
          edge.playTune(
            "vocat-defer",
            [
              { note: "C4", beats: 1 },
              { note: "D4", beats: 1 },
            ],
            120,
            "hum",
          ),
          0,
        );

        const tuneStart = decodeTTSCtrl((await board.waitForType(MsgType.TTSCtrl)).payload);
        assert.equal(tuneStart.op, TTSOp.Start);
        assert.equal(tuneStart.audioId, tuneId);
        await board.waitForType(MsgType.TTSPCM);

        const speechId1 = recordStreamId(edge.nextStreamId(), tuneId);
        edge.speakStart("vocat-defer", speechId1, "juniper");
        edge.speakChunk("vocat-defer", speechId1, "Short reply.");
        edge.speakEnd("vocat-defer", speechId1);

        // Only tune traffic reaches wire until tune ends!
        while (true) {
          const env = await board.nextEnvelope(3000);
          if (env.type === MsgType.TTSPCM) continue;
          assert.equal(env.type, MsgType.TTSCtrl);
          const ctrl = decodeTTSCtrl(env.payload);
          assert.equal(ctrl.audioId, tuneId, "speech reached wire while tune was active");
          if (ctrl.op === TTSOp.End) break;
        }
        await board.expectQuiet(120);

        // Board acks tune -> deferred speech promotes immediately!
        board.sendTTSAck(tuneId, false);
        const speechStart = decodeTTSCtrl((await board.waitForType(MsgType.TTSCtrl)).payload);
        assert.equal(speechStart.op, TTSOp.Start);
        assert.equal(speechStart.audioId, speechId1);
        await board.waitForType(MsgType.TTSPCM);
        const speechEnd = decodeTTSCtrl((await board.waitForType(MsgType.TTSCtrl)).payload);
        assert.equal(speechEnd.op, TTSOp.End);
        assert.equal(speechEnd.audioId, speechId1);

        // Tune's playback.done is held until deferred speech is acked.
        await sleep(100);
        assert.equal(events.count("playback.done"), 0);

        board.sendTTSAck(speechId1, false);
        const done1 = await events.waitFor("playback.done");
        const done2 = await events.waitFor("playback.done");
        assert.equal(done1.stream_id, tuneId);
        assert.equal(done1.aborted, false);
        assert.equal(done2.stream_id, speechId1);
        assert.equal(done2.aborted, false);

        // 2. stopAudio while tune active + speech deferred drops deferred speech cleanly.
        const tune2 = recordStreamId(
          edge.playTune(
            "vocat-defer",
            [
              { note: "C4", beats: 1 },
              { note: "E4", beats: 1 },
              { note: "G4", beats: 1 },
            ],
            120,
            "chime",
          ),
          speechId1,
        );
        await board.waitForType(MsgType.TTSCtrl);
        await board.waitForType(MsgType.TTSPCM);
        const speechId2 = recordStreamId(edge.nextStreamId(), tune2);
        edge.speakStart("vocat-defer", speechId2, "juniper");
        edge.speakChunk("vocat-defer", speechId2, "Must not play.");
        edge.speakEnd("vocat-defer", speechId2);

        edge.stopAudio("vocat-defer");
        while (true) {
          const env = await board.nextEnvelope(3000);
          if (env.type === MsgType.TTSPCM) continue;
          const ctrl = decodeTTSCtrl(env.payload);
          assert.notEqual(ctrl.audioId, speechId2, "cancelled deferred speech reached wire");
          if (ctrl.op === TTSOp.Stop && ctrl.audioId === tune2) break;
        }
        const stopDone = await events.waitFor("playback.done");
        assert.equal(stopDone.stream_id, tune2);
        assert.equal(stopDone.aborted, true);

        // Late tune ack must not resurrect cancelled deferred speech.
        board.sendTTSAck(tune2, true);
        await board.expectQuiet(120);
        assert.equal(events.count("playback.done"), 0);

        // 3. Invalid metronome bounds throw synchronously before touching wire.
        assert.throws(() =>
          edge.metronome("vocat-defer", { bpm: 999, beats: 4, durationS: 10 }),
        );

        // 4. Pinned filler caches on first play and reuses clipCache on second play;
        // internal filler/preview stream IDs share the single monotonic counter with zero collisions.
        const callsBeforeFiller = edge.clipCache.size;
        edge.filler("vocat-defer", "juniper");
        const fStart1 = decodeTTSCtrl((await board.waitForType(MsgType.TTSCtrl)).payload);
        assert.equal(fStart1.op, TTSOp.Start);
        recordStreamId(fStart1.audioId, speechId2);
        await board.waitForType(MsgType.TTSPCM);
        const fEnd1 = decodeTTSCtrl((await board.waitForType(MsgType.TTSCtrl)).payload);
        assert.equal(fEnd1.op, TTSOp.End);
        board.sendTTSAck(fStart1.audioId, false);
        const fDone1 = await events.waitFor("playback.done");
        assert.equal(fDone1.stream_id, fStart1.audioId);
        assert.equal(fDone1.aborted, false);
        assert.ok(edge.clipCache.size > callsBeforeFiller);

        edge.filler("vocat-defer", "juniper");
        const fStart2 = decodeTTSCtrl((await board.waitForType(MsgType.TTSCtrl)).payload);
        assert.equal(fStart2.op, TTSOp.Start);
        recordStreamId(fStart2.audioId, fStart1.audioId);
        await board.waitForType(MsgType.TTSPCM);
        const fEnd2 = decodeTTSCtrl((await board.waitForType(MsgType.TTSCtrl)).payload);
        assert.equal(fEnd2.op, TTSOp.End);
        board.sendTTSAck(fStart2.audioId, false);
        const fDone2 = await events.waitFor("playback.done");
        assert.equal(fDone2.stream_id, fStart2.audioId);
        assert.equal(fDone2.aborted, false);

        edge.previewVoice("vocat-defer", "juniper");
        const fStart3 = decodeTTSCtrl((await board.waitForType(MsgType.TTSCtrl)).payload);
        assert.equal(fStart3.op, TTSOp.Start);
        recordStreamId(fStart3.audioId, fStart2.audioId);
        await board.waitForType(MsgType.TTSPCM);
        const fEnd3 = decodeTTSCtrl((await board.waitForType(MsgType.TTSCtrl)).payload);
        assert.equal(fEnd3.op, TTSOp.End);
        board.sendTTSAck(fStart3.audioId, false);
        const fDone3 = await events.waitFor("playback.done");
        assert.equal(fDone3.stream_id, fStart3.audioId);
        assert.equal(fDone3.aborted, false);

        // Next caller-requested streamId advances past internal filler/preview streams with zero collision.
        recordStreamId(edge.nextStreamId(), fStart3.audioId);
      } finally {
        board.close();
      }
    } finally {
      events.dispose();
      await edge.close();
    }
  });

  it("PlaybackController drains PCM on TTSAck and settles aborted=true when enqueueOrdered(Start) fails", async () => {
    const trace: string[] = [];
    const doneEvents: Array<{ stream_id: number; aborted: boolean }> = [];
    let allowStart = true;
    let nextId = 0x8000_0001;

    const host: PlaybackHost = {
      id: "t-ctrl",
      isClosed: () => false,
      nextStreamId: () => nextId++,
      synthesizer: () => new FakeTTS(),
      clipCache: new ClipCache(),
      hasActiveCapture: () => false,
      hasFreshUnackedStop: () => false,
      awaitBoardRecEnd: async () => undefined,
      sendCtrl: () => true,
      enqueueOrdered: (_type, payload) => {
        const ctrl = decodeTTSCtrl(payload);
        trace.push(`start:${ctrl.audioId}:${allowStart}`);
        return allowStart;
      },
      enqueueOrderedEnd: (_type, payload) => {
        const ctrl = decodeTTSCtrl(payload);
        trace.push(`end:${ctrl.audioId}`);
        return true;
      },
      enqueuePcmBlocking: async () => true,
      drainPcm: () => {
        trace.push("drainPcm");
      },
      setSpeakingMode: () => undefined,
      emit: (name, ev) => {
        if (name === "playback.done") {
          const pd = ev as EdgeEventMap["playback.done"];
          trace.push(`done:${pd.stream_id}:${pd.aborted}`);
          doneEvents.push({ stream_id: pd.stream_id, aborted: pd.aborted });
        }
      },
      log: () => undefined,
    };

    const ctrl = new PlaybackController(host);

    // 1. enqueueOrdered(TTSOp.Start) failure in startPcmStream settles immediately with aborted=true.
    allowStart = false;
    const failedPcmId = ctrl.startPcmStream(10, [Buffer.alloc(320)]);
    assert.equal(failedPcmId, 10);
    assert.equal(ctrl.isActive(), false);
    assert.deepEqual(doneEvents.splice(0), [{ stream_id: 10, aborted: true }]);

    // 2. enqueueOrdered(TTSOp.Start) failure in #startTTS settles immediately with aborted=true.
    const failedTtsId = ctrl.speakStart(11, "juniper");
    assert.equal(failedTtsId, 11);
    assert.equal(ctrl.isActive(), false);
    assert.deepEqual(doneEvents.splice(0), [{ stream_id: 11, aborted: true }]);

    // 3. handleTTSAck drains PCM BEFORE promoting deferred TTS and BEFORE settling!
    allowStart = true;
    trace.length = 0;
    ctrl.startPcmStream(20, [Buffer.alloc(320)]);
    ctrl.speakStart(21, "juniper");
    ctrl.speakChunk(21, "Hello after pcm.");
    ctrl.speakEnd(21);
    await sleep(30); // let PCM stream finish and enter #awaitAck = 20

    trace.length = 0;
    ctrl.handleTTSAck({ audioId: 20, aborted: false });
    // drainPcm MUST happen before deferred TTS's Start(21)!
    assert.equal(trace[0], "drainPcm");
    assert.equal(trace[1], "start:21:true");

    await sleep(30); // let deferred TTS finish and enter #awaitAck = 21
    trace.length = 0;
    ctrl.handleTTSAck({ audioId: 21, aborted: false });
    // drainPcm MUST happen before playback.done emissions!
    assert.equal(trace[0], "drainPcm");
    assert.equal(trace[1], "done:20:false");
    assert.equal(trace[2], "done:21:false");
    assert.equal(ctrl.isActive(), false);

    // 4. Early abort ack while PCM stream is still running also calls drainPcm before settling.
    trace.length = 0;
    doneEvents.length = 0;
    let releaseChunk!: () => void;
    const waitChunk = new Promise<void>((r) => {
      releaseChunk = r;
    });
    async function* slowChunks(): AsyncGenerator<Buffer> {
      yield Buffer.alloc(320);
      await waitChunk;
    }
    ctrl.startPcmStream(30, slowChunks());
    await sleep(10);
    trace.length = 0;
    ctrl.handleTTSAck({ audioId: 30, aborted: true });
    assert.equal(trace[0], "drainPcm");
    assert.equal(trace[1], "done:30:true");
    assert.equal(ctrl.isActive(), false);
    releaseChunk();
    await sleep(10);
  });

  it("streaming resampled PCM matches batch synthPcm byte-for-byte", async () => {
    const chunk = new Float32Array(7200);
    for (let i = 0; i < chunk.length; i++) {
      chunk[i] = 0.3 * ((1 + (i % 7)) / 7);
    }
    const synth: StreamingSynthesizer = {
      sampleRate: () => PHONON_TTS_RATE,
      async generate() {
        return { samples: new Float32Array(0), rate: PHONON_TTS_RATE };
      },
      async generateStream(_t, _v, emit) {
        for (let i = 0; i < 3; i++) {
          if (!(await emit(chunk))) break;
        }
        return { rate: PHONON_TTS_RATE, streamed: true };
      },
      close() {},
    };
    const emitted: Buffer[] = [];
    const host: PlaybackHost = {
      id: "t-exact",
      isClosed: () => false,
      nextStreamId: () => 1,
      synthesizer: () => synth,
      clipCache: new ClipCache(),
      hasActiveCapture: () => false,
      hasFreshUnackedStop: () => false,
      awaitBoardRecEnd: async () => undefined,
      sendCtrl: () => true,
      enqueueOrdered: () => true,
      enqueueOrderedEnd: () => true,
      enqueuePcmBlocking: async (payload) => {
        emitted.push(payload);
        return true;
      },
      drainPcm: () => undefined,
      setSpeakingMode: () => undefined,
      emit: () => undefined,
      log: () => undefined,
    };
    const stream = new TtsStream(host, 1, { id: "juniper", name: "Juniper", lang: "en" });
    const done = stream.run();
    stream.push("exact match check");
    stream.endInput();
    await done;

    const allRaw = new Float32Array(chunk.length * 3);
    allRaw.set(chunk, 0);
    allRaw.set(chunk, chunk.length);
    allRaw.set(chunk, chunk.length * 2);
    const want = synthPcm(allRaw, PHONON_TTS_RATE);
    assert.deepEqual(Buffer.concat(emitted), want);

    // Also verify wavHeader helper round-trip
    const tmpDir = await mkdtemp(join(tmpdir(), "lark-wav-"));
    try {
      const p = join(tmpDir, "check.wav");
      await writeFile(p, Buffer.concat([wavHeader(want.length), want]));
      assert.deepEqual(readWavPcm(p), want);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("C firmware proto_fixtures.h byte-parity contract", () => {
  it("matches every v2 wire fixture in firmware/tests/testdata/proto_fixtures.h byte-for-byte", async () => {
    const headerPath = resolve(import.meta.dirname, "../../../firmware/tests/testdata/proto_fixtures.h");
    const src = await readFile(headerPath, "utf8");

    const fixtures = new Map<string, Buffer>();
    const arrayRe = /static const uint8_t proto_fixture_(\w+)\[\]\s*=\s*\{([^}]*)\};/g;
    for (const match of src.matchAll(arrayRe)) {
      const name = match[1]!;
      const bytes = [...match[2]!.matchAll(/0x([0-9A-Fa-f]{2})/g)].map((m) => Number.parseInt(m[1]!, 16));
      fixtures.set(name, Buffer.from(bytes));
    }

    const expected: Record<string, Buffer> = {
      envelope_tap: encodeEnvelope(
        MsgType.Tap,
        0x1234,
        encodeTap({ x: 123, y: 234, revLo: 5678 }),
      ),
      hello: encodeHello({
        protoVersion: PROTO_VERSION,
        flags: HelloFlag.Battery | HelloFlag.Audio,
        width: 360,
        height: 360,
        shape: Shape.Round,
        id: "vocat-33d8",
        board: "esp-vocat",
        firmware: "0.28.0",
        token: "token",
      }),
      telemetry: encodeTelemetry({
        wifiRssi: -52,
        batteryPct: 87,
        cpuPct: 42,
        flags: TelemetryFlag.Charging,
        freeHeap: 123456,
        uptimeS: 789,
      }),
      tap: encodeTap({ x: 123, y: 234, revLo: 5678 }),
      rec_pcm: encodeRecPCM({
        session: 7,
        pcm: Buffer.from([0x01, 0x80, 0xff, 0x7f, 0x34, 0x12]),
      }),
      rec_end: encodeRecEnd({ session: 7, cancelled: true }),
      tts_ack: encodeTTSAck({ aborted: true, audioId: 0x01020304 }),
      ping: encodePingPong(0xddccbbaa),
      pong: encodePingPong(0xddccbbaa),
      welcome: encodeWelcome(PROTO_VERSION),
      reject: encodeReject({ reason: RejectReason.BadToken, msg: "bad token" }),
      frame: encodeFrame({
        x: 10,
        y: 20,
        w: 2,
        h: 1,
        revLo: 0xab3e,
        codec: FrameCodec.Raw,
        data: Buffer.from([0xf8, 0x00, 0x00, 0x1f]),
      }),
      rec_ctrl: encodeRecCtrl({ op: RecOp.Start, session: 7 }),
      tts_ctrl: encodeTTSCtrl({ op: TTSOp.Start, audioId: 0x01020304 }),
      chime: encodeChime(ChimeKind.Intercom),
      power: encodePower(85),
      volume: encodeVolume(60),
      input: encodeInput({ kind: InputKind.ButtonClick, id: 1, value: 1 }),
      sensors: encodeSensors({
        tempCX100: 2345,
        humidityX100: 5120,
        batteryMv: 4120,
        flags: SensorFlag.EnvValid | SensorFlag.ImuValid,
      }),
      led: encodeLed({
        mode: LedModeCode.BlinkFast,
        r: 0x52,
        g: 0xd1,
        b: 0xa0,
        periodMs: 500,
      }),
    };

    assert.equal(fixtures.size, 20);
    assert.deepEqual([...fixtures.keys()].sort(), Object.keys(expected).sort());
    for (const [name, want] of Object.entries(expected)) {
      const got = fixtures.get(name);
      assert.ok(got !== undefined, `missing fixture ${name}`);
      assert.deepEqual(want, got, `TS encode vs C fixture mismatch for ${name}`);
    }

    // Verify TS decoders agree with the C fixture bytes too.
    const envDec = new EnvelopeDecoder();
    const envs: WireEnvelope[] = [];
    envDec.push(fixtures.get("envelope_tap")!, (msg) => envs.push(msg));
    assert.equal(envs.length, 1);
    assert.equal(envs[0]!.type, MsgType.Tap);
    assert.equal(envs[0]!.seq, 0x1234);
    assert.deepEqual(decodeTap(envs[0]!.payload), { x: 123, y: 234, revLo: 5678 });
    assert.equal(decodeHello(fixtures.get("hello")!).firmware, "0.28.0");
    assert.equal(decodeTelemetry(fixtures.get("telemetry")!).wifiRssi, -52);
    assert.equal(decodeRecPCM(fixtures.get("rec_pcm")!).session, 7);
    assert.equal(decodeRecEnd(fixtures.get("rec_end")!).cancelled, true);
    assert.equal(decodeTTSAck(fixtures.get("tts_ack")!).audioId, 0x01020304);
    assert.equal(decodePingPong(fixtures.get("ping")!), 0xddccbbaa);
    assert.equal(decodeWelcome(fixtures.get("welcome")!).protoVersion, PROTO_VERSION);
    assert.equal(decodeReject(fixtures.get("reject")!).msg, "bad token");
    assert.equal(decodeFrame(fixtures.get("frame")!).revLo, 0xab3e);
    assert.equal(decodeRecCtrl(fixtures.get("rec_ctrl")!).op, RecOp.Start);
    assert.equal(decodeTTSCtrl(fixtures.get("tts_ctrl")!).audioId, 0x01020304);
    assert.deepEqual(decodeInput(fixtures.get("input")!), {
      kind: InputKind.ButtonClick,
      id: 1,
      value: 1,
    });
    assert.deepEqual(decodeSensors(fixtures.get("sensors")!), {
      tempCX100: 2345,
      humidityX100: 5120,
      batteryMv: 4120,
      flags: SensorFlag.EnvValid | SensorFlag.ImuValid,
      reserved: 0,
    });
    assert.deepEqual(decodeLed(fixtures.get("led")!), {
      mode: LedModeCode.BlinkFast,
      r: 0x52,
      g: 0xd1,
      b: 0xa0,
      periodMs: 500,
    });
  });
});

describe("Edge HAL: capabilities, INPUT, SENSORS, and LED wire commands", () => {
  it("parses HELLO.flags into capabilities, emits terminal.input and terminal.sensors, and encodes edge.led()", async () => {
    const { edge, events } = await startTestEdge();
    try {
      // 1. Partial flags -> only matching capabilities are true
      const partial = await FakeBoard.dialHello(edge.port, "hal-partial", {
        flags: HelloFlag.Battery | HelloFlag.Audio | HelloFlag.Buttons,
      });
      try {
        const connPartial = await events.waitFor("terminal.connected");
        assert.deepEqual(connPartial.capabilities, {
          battery: true,
          audio: true,
          led: false,
          buttons: true,
          imu: false,
          env_sensor: false,
          mute_switch: false,
        });
      } finally {
        partial.board.close();
        await events.waitFor("terminal.disconnected");
      }

      // 2. Full 7-flag board -> all capabilities true
      const allFlags =
        HelloFlag.Battery |
        HelloFlag.Audio |
        HelloFlag.Led |
        HelloFlag.Buttons |
        HelloFlag.Imu |
        HelloFlag.EnvSensor |
        HelloFlag.MuteSwitch;
      const { board } = await FakeBoard.dialHello(edge.port, "hal-full", { flags: allFlags });
      try {
        const connFull = await events.waitFor("terminal.connected");
        assert.deepEqual(connFull.capabilities, {
          battery: true,
          audio: true,
          led: true,
          buttons: true,
          imu: true,
          env_sensor: true,
          mute_switch: true,
        });

        // 3. INPUT messages map InputKind 0..4 to string kinds and ignore unknown kind codes gracefully
        const inputCases = [
          { code: InputKind.ButtonClick, kind: "button_click", id: 1, value: 1 },
          { code: InputKind.ButtonLong, kind: "button_long", id: 2, value: 0 },
          { code: InputKind.MuteChanged, kind: "mute_changed", id: 0, value: 1 },
          { code: InputKind.ImuShake, kind: "imu_shake", id: 0, value: 3 },
          { code: InputKind.ImuFlip, kind: "imu_flip", id: 0, value: 1 },
        ] as const;

        for (const tc of inputCases) {
          board.send(MsgType.Input, encodeInput({ kind: tc.code, id: tc.id, value: tc.value }));
          const ev = await events.waitFor("terminal.input");
          assert.deepEqual(ev, {
            terminal_id: "hal-full",
            kind: tc.kind,
            id: tc.id,
            value: tc.value,
          });
        }

        // Unknown input kind and truncated input payload are silently ignored
        board.send(MsgType.Input, encodeInput({ kind: 99, id: 1, value: 1 }));
        board.send(MsgType.Input, Buffer.from([0x00]));
        await sleep(60);
        assert.equal(events.count("terminal.input"), 0);

        // 4. SENSORS: populated readings
        board.send(
          MsgType.Sensors,
          encodeSensors({
            tempCX100: 2345,
            humidityX100: 5120,
            batteryMv: 4120,
            flags: SensorFlag.EnvValid | SensorFlag.ImuValid,
          }),
        );
        const sPop = await events.waitFor("terminal.sensors");
        assert.deepEqual(sPop, {
          terminal_id: "hal-full",
          temp_c: 23.45,
          humidity_pct: 51.2,
          battery_mv: 4120,
          muted: false,
          env_valid: true,
          imu_valid: true,
        });

        // SENSORS: absent sentinels & zero batteryMv omit optional properties strictly
        board.send(
          MsgType.Sensors,
          encodeSensors({
            tempCX100: SENSOR_TEMP_ABSENT,
            humidityX100: SENSOR_HUMIDITY_ABSENT,
            batteryMv: 0,
            flags: SensorFlag.Muted | SensorFlag.EnvValid,
          }),
        );
        const sAbsent = await events.waitFor("terminal.sensors");
        assert.deepEqual(sAbsent, {
          terminal_id: "hal-full",
          muted: true,
          env_valid: true,
          imu_valid: false,
        });
        assert.equal(Object.hasOwn(sAbsent, "temp_c"), false);
        assert.equal(Object.hasOwn(sAbsent, "humidity_pct"), false);
        assert.equal(Object.hasOwn(sAbsent, "battery_mv"), false);

        // SENSORS: env_valid=false omits temp_c and humidity_pct even if raw values are non-sentinel
        board.send(
          MsgType.Sensors,
          encodeSensors({
            tempCX100: 2100,
            humidityX100: 4500,
            batteryMv: 3890,
            flags: 0,
          }),
        );
        const sNoEnv = await events.waitFor("terminal.sensors");
        assert.deepEqual(sNoEnv, {
          terminal_id: "hal-full",
          battery_mv: 3890,
          muted: false,
          env_valid: false,
          imu_valid: false,
        });
        assert.equal(Object.hasOwn(sNoEnv, "temp_c"), false);
        assert.equal(Object.hasOwn(sNoEnv, "humidity_pct"), false);

        // 5. edge.led() encodes exact MsgType.Led wire bytes & RGB defaults
        edge.led("hal-full", {
          mode: "blink_fast",
          r: 0x52,
          g: 0xd1,
          b: 0xa0,
          period_ms: 500,
        });
        const led1 = await board.waitForType(MsgType.Led);
        assert.deepEqual(led1.payload, Buffer.from([0x03, 0x52, 0xd1, 0xa0, 0xf4, 0x01]));

        edge.led("hal-full", { mode: "off" });
        const ledOff = await board.waitForType(MsgType.Led);
        assert.deepEqual(decodeLed(ledOff.payload), {
          mode: LedModeCode.Off,
          r: 0,
          g: 0,
          b: 0,
          periodMs: 0,
        });

        edge.led("hal-full", { mode: "pulse" });
        const ledPulse = await board.waitForType(MsgType.Led);
        assert.deepEqual(decodeLed(ledPulse.payload), {
          mode: LedModeCode.Pulse,
          r: 255,
          g: 255,
          b: 255,
          periodMs: 0,
        });

        edge.led("hal-full", { mode: "on", r: 0, g: 128 });
        const ledOn = await board.waitForType(MsgType.Led);
        assert.deepEqual(decodeLed(ledOn.payload), {
          mode: LedModeCode.On,
          r: 0,
          g: 128,
          b: 255,
          periodMs: 0,
        });

        edge.led("hal-full", { mode: "blink_slow", period_ms: 1200 });
        const ledSlow = await board.waitForType(MsgType.Led);
        assert.deepEqual(decodeLed(ledSlow.payload), {
          mode: LedModeCode.BlinkSlow,
          r: 255,
          g: 255,
          b: 255,
          periodMs: 1200,
        });
      } finally {
        board.close();
      }
    } finally {
      events.dispose();
      await edge.close();
    }
  });
});
