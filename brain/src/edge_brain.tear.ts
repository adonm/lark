// Cross-process Tear model driving the REAL Go lark-edge binary (-fake-models),
// real TCP binary terminal protocol, real Unix-socket EdgeClient, and real
// Node Router + CaptureStore under concurrency: 2.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { CaptureStore } from "./capture.ts";
import { LarkDb } from "./db.ts";
import { EdgeClient } from "./edge_client.ts";
import { Router } from "./router.ts";
import { FakeBrain } from "./testfakes.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const EDGE_TOKEN = "tear-edge-token";
const TERMINAL_ID = "vocat-tear";

const MSG_HELLO = 0x01;
const MSG_RESUME = 0x02;
const MSG_TELEMETRY = 0x03;
const MSG_POINTER = 0x04;
const MSG_TTS_ACK = 0x08;
const MSG_PING = 0x0f;
const MSG_PONG = 0x10;
const MSG_WELCOME = 0x81;
const MSG_REJECT = 0x82;
const MSG_FRAME = 0x83;
const MSG_TTS_CTRL = 0x87;
const MSG_TTS_PCM = 0x88;
const TTS_START = 1;
const TTS_END = 2;
const TTS_STOP = 3;
// Mirror firmware/main/media.c: 12 s ring buffer at 16 kHz mono s16le (32,000 B/s).
const BOARD_RING_BYTES = 12 * 16_000 * 2;
const BOARD_BYTES_PER_MS = 32;

const cachedEdgeBinDir = join(tmpdir(), "lark-tear-edge-bin");
let cachedEdgeBin: string | undefined;
function ensureEdgeBinary(): string {
  if (cachedEdgeBin !== undefined && existsSync(cachedEdgeBin)) return cachedEdgeBin;
  mkdirSync(cachedEdgeBinDir, { recursive: true });
  const bin = join(cachedEdgeBinDir, "lark-edge-race");
  execFileSync("go", ["build", "-race", "-o", bin, "./cmd/lark-edge"], { cwd: join(REPO_ROOT, "lark"), stdio: "pipe" });
  cachedEdgeBin = bin;
  return bin;
}

function pack(type: number, seq: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header[0] = 76;
  header[1] = type;
  header.writeUInt16LE(seq & 0xffff, 2);
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function encodeHello(terminalId: string): Buffer {
  const terminal = Buffer.from(terminalId);
  const companion = Buffer.from("greg");
  const board = Buffer.from("esp-vocat");
  const firmware = Buffer.from("0.27.0");
  const token = Buffer.from(EDGE_TOKEN);
  const payload = Buffer.alloc(21 + terminal.length + companion.length + board.length + firmware.length + token.length);
  payload[0] = 1;
  payload[1] = 0;
  payload.writeUInt32LE(0b1110001, 2); // CapBattery | CapDrag | CapPointerRev | CapEdgeEndpoint
  payload[6] = 1;
  payload[7] = 15;
  payload.writeUInt16LE(360, 8);
  payload.writeUInt16LE(360, 10);
  payload[12] = 0;
  payload[13] = 0;
  payload.writeUInt16LE(40000, 14);
  payload[16] = terminal.length;
  payload[17] = companion.length;
  payload[18] = board.length;
  payload[19] = firmware.length;
  payload[20] = token.length;
  let off = 21;
  for (const part of [terminal, companion, board, firmware, token]) {
    part.copy(payload, off);
    off += part.length;
  }
  return payload;
}

function encodeResume(terminalId: string, token: Buffer): Buffer {
  const tid = Buffer.from(terminalId);
  const payload = Buffer.alloc(22 + tid.length);
  payload[0] = 1;
  token.copy(payload, 1, 0, 16);
  payload.writeUInt32LE(0, 17);
  payload[21] = tid.length;
  tid.copy(payload, 22);
  return payload;
}

function encodeTelemetry(batteryPct: number, charging: boolean, rssi: number, sleeping: boolean): Buffer {
  const b = Buffer.alloc(16);
  b.writeInt16LE(rssi, 0);
  b.writeInt16LE(batteryPct, 2);
  b[4] = charging ? 1 : 0;
  b[5] = 20;
  b[6] = sleeping ? 1 : 0;
  b[7] = 0;
  b.writeUInt32LE(120_000, 8);
  b.writeUInt32LE(42, 12);
  return b;
}

interface WireFrame {
  type: number;
  seq: number;
  payload: Buffer;
}

class WireTerminal {
  readonly socket: Socket;
  #buf = Buffer.alloc(0);
  #seq = 0;
  #closed = false;
  revLo = 0;
  framesSeen = 0;
  lastAudioId = 0;
  pcmBytes = 0;
  oddPcmChunks = 0;
  audioDrops = 0;
  #ringBytes = 0;
  #ringLastMs = 0;
  #ttsOpen = false;
  resumeToken: Buffer = Buffer.alloc(16);
  readonly #waiters: Array<{ type?: number; resolve: (f: WireFrame) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];
  readonly #queue: WireFrame[] = [];

  constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.#feed(chunk));
    socket.on("close", () => {
      this.#closed = true;
      for (const w of this.#waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error("socket closed"));
      }
    });
    socket.on("error", () => undefined);
  }

  get closed(): boolean {
    return this.#closed;
  }

  static async dial(address: string): Promise<WireTerminal> {
    const [hostStr, portStr] = address.split(":");
    const socket = await new Promise<Socket>((res, rej) => {
      const s = createConnection({ host: hostStr ?? "127.0.0.1", port: Number(portStr) });
      s.once("connect", () => res(s));
      s.once("error", rej);
    });
    return new WireTerminal(socket);
  }

  static async connectHello(address: string, terminalId: string): Promise<WireTerminal> {
    const term = await WireTerminal.dial(address);
    term.send(MSG_HELLO, encodeHello(terminalId));
    const welcome = await term.next(MSG_WELCOME, 4000);
    term.resumeToken = Buffer.from(welcome.payload.subarray(20, 36));
    return term;
  }

  #feed(chunk: Buffer): void {
    this.#buf = Buffer.concat([this.#buf, chunk]);
    for (;;) {
      if (this.#buf.length < 8) return;
      if (this.#buf[0] !== 76) return;
      const type = this.#buf[1] ?? 0;
      const seq = this.#buf.readUInt16LE(2);
      const len = this.#buf.readUInt32LE(4);
      if (this.#buf.length < 8 + len) return;
      const payload = Buffer.from(this.#buf.subarray(8, 8 + len));
      this.#buf = this.#buf.subarray(8 + len);
      if (type === MSG_PING) {
        this.send(MSG_PONG, payload.subarray(0, 4));
        continue;
      }
      if (type === MSG_FRAME && payload.length >= 12) {
        this.revLo = payload.readUInt16LE(10);
        this.framesSeen++;
      }
      if (type === MSG_TTS_CTRL && payload.length >= 9) {
        const op = payload[0] ?? 0;
        const id = Number(payload.readBigUInt64LE(1));
        if (op === TTS_START) {
          this.lastAudioId = id;
          this.#ttsOpen = true;
          this.#ringBytes = 0;
          this.#ringLastMs = Date.now();
        }
        if (op === TTS_END && id === this.lastAudioId) {
          this.#ttsOpen = false;
          this.#ringBytes = 0;
          this.sendTtsAck(id, false);
        }
        if (op === TTS_STOP) {
          this.#ttsOpen = false;
          this.#ringBytes = 0;
        }
      }
      if (type === MSG_TTS_PCM && this.#ttsOpen) {
        if ((payload.length & 1) !== 0) this.oddPcmChunks++;
        this.pcmBytes += payload.length;
        const now = Date.now();
        const elapsed = Math.max(0, now - this.#ringLastMs);
        this.#ringLastMs = now;
        this.#ringBytes = Math.max(0, this.#ringBytes - elapsed * BOARD_BYTES_PER_MS);
        if (this.#ringBytes + payload.length > BOARD_RING_BYTES) {
          this.audioDrops++;
        } else {
          this.#ringBytes += payload.length;
        }
      }
      const idx = this.#waiters.findIndex((w) => w.type === undefined || w.type === type);
      if (idx >= 0) {
        const [w] = this.#waiters.splice(idx, 1);
        if (w !== undefined) {
          clearTimeout(w.timer);
          w.resolve({ type, seq, payload });
        }
      } else {
        if (this.#queue.length > 64) this.#queue.shift();
        this.#queue.push({ type, seq, payload });
      }
    }
  }

  send(type: number, payload: Buffer): void {
    if (!this.#closed) this.socket.write(pack(type, this.#seq++, payload));
  }

  next(type?: number, timeoutMs = 3000): Promise<WireFrame> {
    const qIdx = this.#queue.findIndex((f) => type === undefined || f.type === type);
    if (qIdx >= 0) {
      const [f] = this.#queue.splice(qIdx, 1);
      if (f !== undefined) return Promise.resolve(f);
    }
    if (this.#closed) return Promise.reject(new Error("socket closed"));
    return new Promise((resolveFrame, rejectFrame) => {
      const timer = setTimeout(() => {
        const i = this.#waiters.findIndex((w) => w.timer === timer);
        if (i >= 0) this.#waiters.splice(i, 1);
        rejectFrame(new Error(`timeout waiting for 0x${(type ?? 0).toString(16)}`));
      }, timeoutMs);
      this.#waiters.push({ ...(type === undefined ? {} : { type }), resolve: resolveFrame, reject: rejectFrame, timer });
    });
  }

  tap(x: number, y: number, revLo: number): void {
    const p = Buffer.alloc(8);
    p[0] = 0;
    p.writeUInt16LE(Math.round(x), 2);
    p.writeUInt16LE(Math.round(y), 4);
    p.writeUInt16LE(revLo & 0xffff, 6);
    this.send(MSG_POINTER, p);
  }

  sendTtsAck(audioId: number, aborted: boolean): void {
    const ack = Buffer.alloc(9);
    ack[0] = aborted ? 1 : 0;
    ack.writeBigUInt64LE(BigInt(audioId), 1);
    this.send(MSG_TTS_ACK, ack);
  }

  async ping(bytes: [number, number, number, number]): Promise<boolean> {
    const payload = Buffer.from(bytes);
    this.send(MSG_PING, payload);
    const pong = await this.next(MSG_PONG, 2000);
    return pong.payload.subarray(0, 4).equals(payload);
  }

  close(): void {
    this.socket.destroy();
  }
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

interface EdgeBrainApp {
  dir: string;
  sock: string;
  edgeProc: ChildProcess;
  edgeLogs: string[];
  terminalAddr: string;
  db: LarkDb;
  edge: EdgeClient;
  brain: FakeBrain;
  router: Router;
  captures: CaptureStore;
  hw: WireTerminal;
  connectedEvents: number;
  disconnectedEvents: number;
  duplicateDisconnect: boolean;
  lastLifecycle: "connected" | "disconnected" | "none";
  stalePointerTriggered: boolean;
  invalidResumeAccepted: boolean;
  pointerSeq: number;
  pingFailed: boolean;
}

type EdgeAction =
  | { op: "tap_menu" }
  | { op: "tap_back" }
  | { op: "tap_stale_rev" }
  | { op: "hello_takeover" }
  | { op: "drop_and_resume_valid" }
  | { op: "resume_invalid_token" }
  | { op: "telemetry"; battery: number; charging: boolean }
  | { op: "say_now" }
  | { op: "say_long" }
  | { op: "metronome_and_stop" }
  | { op: "capture_start_and_stop" }
  | { op: "reconnect_ipc" }
  | { op: "ping" };

interface EdgeSnap {
  edgeExited: boolean;
  edgePanic: boolean;
  duplicateDisconnect: boolean;
  stalePointerTriggered: boolean;
  invalidResumeAccepted: boolean;
  pingFailed: boolean;
  oddPcmChunks: number;
  audioDrops: number;
  onlineCount: number;
  routerDrawer: string;
}

const edgeBrainHost = host<EdgeBrainApp, EdgeAction, Record<string, unknown>, EdgeSnap>({
  async open() {
    const bin = ensureEdgeBinary();
    const dir = mkdtempSync(join(tmpdir(), "lark-tear-edge-"));
    const sock = join(dir, "edge.sock");
    const db = new LarkDb(join(dir, "lark.db"));
    db.upsertCompanion({ id: "greg", name: "Greg", form: "chameleon", personality: "dry", voice: "f2", configured: true });
    db.upsertTerminal({
      id: TERMINAL_ID,
      kind: "esp-vocat",
      companionId: "greg",
      ip: "127.0.0.1",
      port: 0,
      lastSeen: Date.now(),
      createdAt: new Date().toISOString(),
    });

    const edgeLogs: string[] = [];
    const edgeProc = spawn(bin, ["-addr", "127.0.0.1:0", "-sock", sock, "-fake-models"], {
      env: { ...process.env, LARK_TOKEN: EDGE_TOKEN, LARK_EDGE_FAKE_STT: "hello greg" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    edgeProc.stdout?.on("data", (c: Buffer) => edgeLogs.push(c.toString()));
    edgeProc.stderr?.on("data", (c: Buffer) => edgeLogs.push(c.toString()));

    const ready = await waitUntil(() => edgeLogs.some((l) => l.includes("terminal=")), 6000);
    if (!ready) throw new Error(`lark-edge did not start: ${edgeLogs.join("")}`);
    const line = edgeLogs.find((l) => l.includes("terminal=")) ?? "";
    const m = /terminal=([0-9.]+:\d+)/.exec(line);
    if (m?.[1] === undefined) throw new Error(`no terminal addr in ${line}`);
    const terminalAddr = m[1];

    const edge = new EdgeClient({ socketPath: sock, minBackoffMs: 40, maxBackoffMs: 150 });
    const brain = new FakeBrain();
    const router = new Router({ db, edge, brain, dataDir: dir, log: () => undefined });
    const captures = new CaptureStore({
      dir: join(dir, "captures"),
      edge,
      terminalForCompanion: (cid) => router.terminalForCompanion(cid),
      companionForTerminal: (tid) => router.companionForTerminal(tid)?.id,
      log: () => undefined,
    });

    const app: EdgeBrainApp = {
      dir,
      sock,
      edgeProc,
      edgeLogs,
      terminalAddr,
      db,
      edge,
      brain,
      router,
      captures,
      hw: undefined as unknown as WireTerminal,
      connectedEvents: 0,
      disconnectedEvents: 0,
      duplicateDisconnect: false,
      lastLifecycle: "none",
      stalePointerTriggered: false,
      invalidResumeAccepted: false,
      pointerSeq: 0,
      pingFailed: false,
    };

    edge.on("terminal.connected", (ev) => {
      if (ev.terminal_id !== TERMINAL_ID) return;
      app.connectedEvents++;
      app.lastLifecycle = "connected";
    });
    edge.on("terminal.disconnected", (ev) => {
      if (ev.terminal_id !== TERMINAL_ID) return;
      if (app.lastLifecycle === "disconnected") app.duplicateDisconnect = true;
      app.disconnectedEvents++;
      app.lastLifecycle = "disconnected";
    });
    edge.on("pointer.action", (ev) => {
      if (ev.terminal_id === TERMINAL_ID) {
        app.pointerSeq++;
        if (ev.action === "listen") app.stalePointerTriggered = true;
      }
    });

    edge.start();
    await edge.waitReady(4000);
    app.hw = await WireTerminal.connectHello(terminalAddr, TERMINAL_ID);
    await waitUntil(() => router.onlineTerminals().some((t) => t.id === TERMINAL_ID) && app.hw.framesSeen > 0, 4000);
    return app;
  },

  async close(app) {
    app.hw?.close();
    await app.router.close();
    app.edge.close();
    app.db.close();
    if (app.edgeProc.exitCode === null && app.edgeProc.signalCode === null) {
      app.edgeProc.kill("SIGTERM");
      await waitUntil(() => app.edgeProc.exitCode !== null || app.edgeProc.signalCode !== null, 3000);
    }
    rmSync(app.dir, { recursive: true, force: true });
  },

  async act(app, action) {
    try {
      switch (action.op) {
        case "tap_menu": {
          const reply = await app.edge.hits(TERMINAL_ID);
          const hit = reply.hits.find((h) => h.ID === "menu");
          if (hit === undefined) return { skipped: "no-menu-hit" };
          app.hw.tap((hit.X1 + hit.X2) / 2, (hit.Y1 + hit.Y2) / 2, app.hw.revLo);
          await waitUntil(async () => (await app.edge.hits(TERMINAL_ID)).screen === "menu", 1000);
          return { screen: (await app.edge.hits(TERMINAL_ID)).screen };
        }
        case "tap_back": {
          const reply = await app.edge.hits(TERMINAL_ID);
          const hit = reply.hits.find((h) => h.ID === "menu-back");
          if (hit === undefined) return { skipped: "no-back-hit" };
          app.hw.tap((hit.X1 + hit.X2) / 2, (hit.Y1 + hit.Y2) / 2, app.hw.revLo);
          await new Promise((r) => setTimeout(r, 80));
          return { screen: (await app.edge.hits(TERMINAL_ID)).screen };
        }
        case "tap_stale_rev": {
          const reply = await app.edge.hits(TERMINAL_ID);
          const hit = reply.hits.find((h) => h.ID === "listen");
          if (hit === undefined) return { skipped: true };
          const staleRev = (app.hw.revLo - 1) & 0xffff;
          app.hw.tap((hit.X1 + hit.X2) / 2, (hit.Y1 + hit.Y2) / 2, staleRev);
          await new Promise((r) => setTimeout(r, 80));
          return { ignored: !app.stalePointerTriggered };
        }
        case "hello_takeover": {
          const oldHw = app.hw;
          const nextHw = await WireTerminal.connectHello(app.terminalAddr, TERMINAL_ID);
          app.hw = nextHw;
          await waitUntil(() => oldHw.closed, 1500);
          await new Promise((r) => setTimeout(r, 80));
          return { tookOver: true, oldClosed: oldHw.closed };
        }
        case "drop_and_resume_valid": {
          const token = Buffer.from(app.hw.resumeToken);
          app.hw.close();
          await new Promise((r) => setTimeout(r, 50));
          const nextHw = await WireTerminal.dial(app.terminalAddr);
          nextHw.send(MSG_RESUME, encodeResume(TERMINAL_ID, token));
          const resp = await nextHw.next(undefined, 3000);
          if (resp.type === MSG_WELCOME) {
            nextHw.resumeToken = Buffer.from(resp.payload.subarray(20, 36));
            app.hw = nextHw;
            await waitUntil(() => nextHw.framesSeen > 0, 1500);
            return { resumed: true };
          }
          nextHw.close();
          // Fallback to fresh HELLO so trial can continue cleanly
          app.hw = await WireTerminal.connectHello(app.terminalAddr, TERMINAL_ID);
          await waitUntil(() => app.hw.framesSeen > 0, 1500);
          return { resumed: false, respType: resp.type };
        }
        case "resume_invalid_token": {
          const rogue = await WireTerminal.dial(app.terminalAddr);
          rogue.send(MSG_RESUME, encodeResume(TERMINAL_ID, Buffer.alloc(16, 0xaa)));
          const resp = await rogue.next(undefined, 2000);
          rogue.close();
          if (resp.type !== MSG_REJECT) app.invalidResumeAccepted = true;
          return { rejected: resp.type === MSG_REJECT };
        }
        case "telemetry": {
          app.hw.send(MSG_TELEMETRY, encodeTelemetry(action.battery, action.charging, -55, false));
          await new Promise((r) => setTimeout(r, 60));
          return { sent: true };
        }
        case "say_now": {
          await app.router.sayNow("greg", "Hello room.");
          await new Promise((r) => setTimeout(r, 120));
          return { said: true };
        }
        case "say_long": {
          const longReply = [
            "Try Printables, MakerWorld, or Thingiverse for 3D-printable models; MakerWorld often has ready-to-slice 3MF files.",
            "Orca Slicer can also open STL and 3MF files—what kind of model are you looking for?",
            "Once upon a time, on a sunny green hill above the sea, lived a curious pterodactyl named Pip.",
            "Pip collected shiny pebbles, smooth shells, and tiny gears after big storms.",
            "Inside the glowing cliff cave, clockwork owls charted the constellations all night long.",
          ].join(" ");
          await app.router.sayNow("greg", longReply);
          await new Promise((r) => setTimeout(r, 200));
          return { saidLong: true, pcmBytes: app.hw.pcmBytes };
        }
        case "metronome_and_stop": {
          await app.router.audioMetronome("greg", 100, 4, 4);
          await new Promise((r) => setTimeout(r, 40));
          await app.router.audioStop("greg");
          return { stopped: true };
        }
        case "capture_start_and_stop": {
          await app.captures.start("greg", 2);
          await new Promise((r) => setTimeout(r, 40));
          await app.edge.captureStop(TERMINAL_ID);
          await new Promise((r) => setTimeout(r, 40));
          return { captured: true };
        }
        case "reconnect_ipc": {
          // Close the EdgeClient socket and reconnect while hardware stays alive!
          app.edge.close();
          await new Promise((r) => setTimeout(r, 80));
          const okPingDuring = await app.hw.ping([9, 8, 7, 6]);
          if (!okPingDuring) app.pingFailed = true;
          app.edge.start();
          await app.edge.waitReady(4000);
          await waitUntil(() => app.router.onlineTerminals().some((t) => t.id === TERMINAL_ID), 3000);
          return { pingDuring: okPingDuring };
        }
        case "ping": {
          const ok = await app.hw.ping([1, 2, 3, 4]);
          if (!ok) app.pingFailed = true;
          return { ok };
        }
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  },

  observe(app) {
    const logs = app.edgeLogs.join("");
    const term = app.router.onlineTerminals().find((t) => t.id === TERMINAL_ID);
    return {
      edgeExited: app.edgeProc.exitCode !== null || app.edgeProc.signalCode !== null,
      edgePanic: /panic:|DATA RACE/i.test(logs),
      duplicateDisconnect: app.duplicateDisconnect,
      stalePointerTriggered: app.stalePointerTriggered,
      invalidResumeAccepted: app.invalidResumeAccepted,
      pingFailed: app.pingFailed,
      oddPcmChunks: app.hw?.oddPcmChunks ?? 0,
      audioDrops: app.hw?.audioDrops ?? 0,
      onlineCount: app.router.onlineTerminals().length,
      routerDrawer: term?.drawer ?? "",
    };
  },
});

export default test<EdgeAction, undefined, { edge: typeof edgeBrainHost }>({
  id: "edge-brain-wire-protocol",
  concurrency: 2,
  maxSteps: 8,
  hosts: { edge: edgeBrainHost },
  choices(): Choice<EdgeAction>[] {
    return [
      choice({ op: "tap_menu" }, 2),
      choice({ op: "tap_back" }, 2),
      choice({ op: "tap_stale_rev" }, 2),
      choice({ op: "hello_takeover" }),
      choice({ op: "drop_and_resume_valid" }),
      choice({ op: "resume_invalid_token" }),
      choice({ op: "telemetry", battery: 75, charging: false }),
      choice({ op: "say_now" }, 2),
      choice({ op: "say_long" }, 2),
      choice({ op: "metronome_and_stop" }),
      choice({ op: "capture_start_and_stop" }),
      choice({ op: "reconnect_ipc" }),
      choice({ op: "ping" }),
    ];
  },
  act(w, a) {
    w.hosts.edge.send(a);
  },
  check(w) {
    const snap = w.snapshots.edge;
    expect(snap.edgeExited, "go-edge-never-crashes").toEqual(false);
    expect(snap.edgePanic, "go-edge-no-panic-or-race").toEqual(false);
    expect(snap.duplicateDisconnect, "no-duplicate-terminal-disconnected").toEqual(false);
    expect(snap.stalePointerTriggered, "stale-revlo-taps-ignored").toEqual(false);
    expect(snap.invalidResumeAccepted, "invalid-resume-token-rejected").toEqual(false);
    expect(snap.pingFailed, "hardware-tcp-survives-ipc-reconnect").toEqual(false);
    expect(snap.oddPcmChunks, "tts-pcm-always-sample-aligned").toEqual(0);
    expect(snap.audioDrops, "board-12s-ring-never-overflows").toEqual(0);
    assert(snap.onlineCount <= 1, "no-ghost-terminals", `expected <=1 online terminals, got ${snap.onlineCount}`);
  },
});
