// End-to-end test: real in-process TS Edge (TCP v2) + two real v2 TCP fake
// boards + Router + embedded OpenCode Brain + stub Delta Chat + HTTP + CLI.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createConnection, createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { test } from "node:test";
import { LarkDb } from "./db.ts";
import { SAMPLE_RATE } from "./edge/dsp.ts";
import {
  ChimeKind,
  EnvelopeDecoder,
  HelloFlag,
  MsgType,
  PROTO_VERSION,
  RecOp,
  Shape,
  TTSOp,
  decodeFrame,
  decodeRecCtrl,
  decodeTTSCtrl,
  decodeWelcome,
  encodeEnvelope,
  encodeHello,
  encodePingPong,
  encodeRecEnd,
  encodeRecPCM,
  encodeTTSAck,
  encodeTap,
  type WireEnvelope,
} from "./edge/proto.ts";
import type { HitBox, Synthesizer, Transcriber, TurnDetector, VAD, VADFactory, Voice } from "./edge/types.ts";
import { startRuntime, type Runtime } from "./main.ts";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, "../..");
const brainDir = resolve(import.meta.dirname, "..");
const ADMIN_TOKEN = "e2e-admin-token";
const TIMER_STT = "set a timer for one minute";

// ---- v2 fake hardware board over real TCP ----------------------------------

class FakeBoard {
  readonly id: string;
  readonly socket: Socket;
  readonly #decoder = new EnvelopeDecoder();
  readonly #queue: WireEnvelope[] = [];
  readonly #waiters: Array<{
    resolve: (env: WireEnvelope) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    type?: number;
  }> = [];
  readonly chimes: number[] = [];
  #closed = false;
  #seq = 0;
  #revLo = 0;
  lastRecSession = 0;

  constructor(id: string, socket: Socket) {
    this.id = id;
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.#decoder.push(chunk, (env) => this.#deliver(env));
    });
    socket.on("close", () => {
      this.#closed = true;
      for (const w of this.#waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error(`${this.id} socket closed`));
      }
    });
    socket.on("error", () => undefined);
  }

  static async connect(port: number, id: string): Promise<FakeBoard> {
    const socket = await new Promise<Socket>((resolveConnect, rejectConnect) => {
      const s = createConnection({ host: "127.0.0.1", port });
      s.once("connect", () => resolveConnect(s));
      s.once("error", rejectConnect);
    });
    const board = new FakeBoard(id, socket);
    board.send(
      MsgType.Hello,
      encodeHello({
        protoVersion: PROTO_VERSION,
        flags: HelloFlag.Battery | HelloFlag.Audio,
        width: 360,
        height: 360,
        shape: Shape.Round,
        id,
        board: "esp-vocat",
        firmware: "0.30.0",
        token: ADMIN_TOKEN,
      }),
    );
    const welcome = decodeWelcome((await board.next(MsgType.Welcome, 5000)).payload);
    assert.equal(welcome.protoVersion, PROTO_VERSION);
    return board;
  }

  #deliver(env: WireEnvelope): void {
    if (env.type === MsgType.Frame) {
      this.#revLo = decodeFrame(env.payload).revLo;
    } else if (env.type === MsgType.RecCtrl) {
      const rc = decodeRecCtrl(env.payload);
      if (rc.op === RecOp.Start) this.lastRecSession = rc.session;
    } else if (env.type === MsgType.Chime) {
      if (env.payload.length >= 1) this.chimes.push(env.payload[0]!);
    } else if (env.type === MsgType.Ping) {
      this.send(MsgType.Pong, env.payload.subarray(0, 4));
      return;
    }
    const idx = this.#waiters.findIndex((w) => w.type === undefined || w.type === env.type);
    if (idx >= 0) {
      const [w] = this.#waiters.splice(idx, 1);
      if (w !== undefined) {
        clearTimeout(w.timer);
        w.resolve(env);
      }
      return;
    }
    this.#queue.push(env);
  }

  send(type: number, payload: Buffer): void {
    this.socket.write(encodeEnvelope(type, this.#seq++, payload));
  }

  next(type?: number, timeoutMs = 5000): Promise<WireEnvelope> {
    for (let i = 0; i < this.#queue.length; i++) {
      const env = this.#queue[i];
      if (env !== undefined && (type === undefined || env.type === type)) {
        this.#queue.splice(i, 1);
        return Promise.resolve(env);
      }
    }
    if (this.#closed) return Promise.reject(new Error(`${this.id} closed`));
    return new Promise<WireEnvelope>((resolveEnv, rejectEnv) => {
      const timer = setTimeout(() => {
        const at = this.#waiters.findIndex((entry) => entry.timer === timer);
        if (at >= 0) this.#waiters.splice(at, 1);
        rejectEnv(new Error(`${this.id} timed out waiting for 0x${(type ?? 0).toString(16)}`));
      }, timeoutMs);
      this.#waiters.push({ resolve: resolveEnv, reject: rejectEnv, timer, ...(type === undefined ? {} : { type }) });
    });
  }

  tap(x: number, y: number): void {
    this.send(MsgType.Tap, encodeTap({ x: Math.round(x), y: Math.round(y), revLo: this.#revLo }));
  }

  async ping(): Promise<void> {
    this.send(MsgType.Ping, encodePingPong(42));
    await this.next(MsgType.Pong, 3000);
  }

  async speakPcm(session: number): Promise<void> {
    const pcm = Buffer.alloc(16_000 * 2);
    for (let i = 0; i < 16_000; i++) pcm.writeInt16LE(i % 2 === 0 ? 4000 : -4000, i * 2);
    for (let off = 0; off < pcm.length; off += 640) {
      this.send(MsgType.RecPCM, encodeRecPCM({ session, pcm: pcm.subarray(off, off + 640) }));
    }
    this.send(MsgType.RecEnd, encodeRecEnd({ session, cancelled: false }));
  }

  async readTts(timeoutMs = 15_000): Promise<{ audioId: number; bytes: number }> {
    const deadline = Date.now() + timeoutMs;
    let audioId = 0;
    let bytes = 0;
    for (;;) {
      const env = await this.next(undefined, Math.max(1, deadline - Date.now()));
      if (env.type === MsgType.TTSCtrl) {
        const ctrl = decodeTTSCtrl(env.payload);
        if (ctrl.op === TTSOp.Start) {
          audioId = ctrl.audioId;
        } else if (ctrl.op === TTSOp.End && ctrl.audioId === audioId) {
          this.send(MsgType.TTSAck, encodeTTSAck({ aborted: false, audioId }));
          return { audioId, bytes };
        }
      } else if (env.type === MsgType.TTSPCM) {
        bytes += env.payload.length;
      }
    }
  }

  async drainTts(windowMs = 600): Promise<void> {
    const deadline = Date.now() + windowMs;
    let audioId = 0;
    while (Date.now() < deadline) {
      let env: WireEnvelope;
      try {
        env = await this.next(undefined, Math.max(1, deadline - Date.now()));
      } catch {
        return;
      }
      if (env.type === MsgType.TTSCtrl) {
        const ctrl = decodeTTSCtrl(env.payload);
        if (ctrl.op === TTSOp.Start) audioId = ctrl.audioId;
        if (ctrl.op === TTSOp.End && ctrl.audioId === audioId) {
          this.send(MsgType.TTSAck, encodeTTSAck({ aborted: false, audioId }));
        }
      }
    }
  }

  close(): void {
    this.socket.destroy();
  }
}

// ---- deterministic speech doubles for in-process Edge ----------------------

class ScriptedSTT implements Transcriber {
  nextText = TIMER_STT;
  async transcribe(): Promise<string> {
    return this.nextText;
  }
  close(): void {}
}

class RecordingTTS implements Synthesizer {
  readonly calls: Array<{ text: string; voice: string }> = [];
  async generate(text: string, voice: Voice): Promise<{ samples: Float32Array; rate: number }> {
    this.calls.push({ text, voice: voice.id });
    const samples = new Float32Array(1600);
    samples.fill(0.15);
    return { samples, rate: SAMPLE_RATE };
  }
  close(): void {}
}

class AlwaysSpeechVAD implements VAD {
  detect(): boolean {
    return true;
  }
  close(): void {}
}

const fakeVadFactory: VADFactory = () => new AlwaysSpeechVAD();
const fakeTurnDetector: TurnDetector = {
  predictPcm16: async () => 1.0,
  close: () => undefined,
};

// ---- mock OpenAI-compatible model ------------------------------------------

interface WireMessage {
  role: string;
  content?: string | Array<{ type: string; text?: string }>;
}

interface WireRequest {
  model?: string;
  messages?: WireMessage[];
  tools?: Array<{ function?: { name?: string } }>;
}

function textOf(message: WireMessage | undefined): string {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) return message.content.map((p) => (p.type === "text" ? p.text ?? "" : "")).join("");
  return "";
}

function lastUserIndex(request: WireRequest): number {
  const messages = request.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    if (textOf(message).startsWith("<system-update>")) continue;
    return i;
  }
  return -1;
}

function hasToolResult(request: WireRequest): boolean {
  const messages = request.messages ?? [];
  return messages.slice(lastUserIndex(request) + 1).some((m) => m.role === "tool");
}

class MockModel {
  readonly requests: WireRequest[] = [];
  baseURL = "";
  readonly #server: http.Server;

  constructor() {
    this.#server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        let body: WireRequest = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as WireRequest;
        } catch {
          body = {};
        }
        this.requests.push(body);
        response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
        const base = { id: "chatcmpl-e2e", object: "chat.completion.chunk", created: 1, model: body.model ?? "mock" };
        const send = (delta: unknown, finish: string | null = null): void => {
          response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
        };
        const finish = (): void => {
          send({}, "stop");
          response.write("data: [DONE]\n\n");
          response.end();
        };
        if ((body.tools ?? []).length === 0) {
          send({ content: "Lark" });
          finish();
          return;
        }
        const prompt = textOf((body.messages ?? [])[lastUserIndex(body)]);
        const toolResult = hasToolResult(body);
        if (prompt.includes(TIMER_STT) && !toolResult) {
          send({
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_e2e_${this.requests.length}`,
                type: "function",
                function: {
                  name: "lark_patch",
                  arguments: JSON.stringify({
                    companion_id: "greg",
                    timer: { in_seconds: 60, label: "tea", say: "Tea is ready.", chime: "tap" },
                  }),
                },
              },
            ],
          });
          send({}, "tool_calls");
          response.write("data: [DONE]\n\n");
          response.end();
          return;
        }
        if (prompt.includes(TIMER_STT) && toolResult) {
          send({ content: "I set a timer for one minute." });
          finish();
          return;
        }
        if (prompt.includes("via Delta Chat")) {
          send({ content: "Hello Sam. Nice to hear from you." });
          finish();
          return;
        }
        send({ content: "Okay." });
        finish();
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolveListen) => this.#server.listen(0, "127.0.0.1", resolveListen));
    const address = this.#server.address();
    if (address === null || typeof address === "string") throw new Error("mock model has no port");
    this.baseURL = `http://127.0.0.1:${address.port}/v1`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolveClose) => this.#server.close(() => resolveClose()));
  }

  toolNames(): string[] {
    const names = new Set<string>();
    for (const r of this.requests) {
      for (const t of r.tools ?? []) if (t.function?.name !== undefined) names.add(t.function.name);
    }
    return [...names];
  }
}

async function freePort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const addr = s.address();
  const port = addr !== null && typeof addr === "object" ? addr.port : 0;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(30);
  }
}

// ---- end-to-end test -------------------------------------------------------

test("in-process TS Edge + v2 TCP boards + Router + OpenCode + Intercom + Delta Chat + Remote + CLI", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lark-e2e-"));
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(dataDir, "library"), { recursive: true });
  const dbPath = join(dataDir, "lark.db");
  const seed = new LarkDb(dbPath);
  seed.upsertCompanion({
    id: "greg",
    name: "Greg",
    ownerName: "Sam",
    form: "an old chameleon",
    personality: "dry",
    voice: "juniper",
    configured: true,
  });
  seed.upsertCompanion({
    id: "mint",
    name: "Mint",
    ownerName: "Leo",
    form: "a moss frog",
    personality: "sunny",
    voice: "sterling",
    configured: true,
  });
  seed.upsertTerminal({ id: "vocat-greg", kind: "esp-vocat", companionId: "greg", ip: "127.0.0.1", port: 0, lastSeen: Date.now(), createdAt: new Date().toISOString() });
  seed.upsertTerminal({ id: "vocat-mint", kind: "esp-vocat", companionId: "mint", ip: "127.0.0.1", port: 0, lastSeen: Date.now(), createdAt: new Date().toISOString() });
  seed.close();

  const mock = new MockModel();
  await mock.start();
  const dcPort = await freePort();
  const stubPath = join(dir, "stub-dc.mjs");
  copyFileSync(join(brainDir, "test/stub-dc.mjs"), stubPath);
  chmodSync(stubPath, 0o755);
  const tunnelPath = join(dir, "opentunnel");
  writeFileSync(tunnelPath, `#!/bin/sh\necho "https://greg-e2e.opentunnel.test"\n`);
  chmodSync(tunnelPath, 0o755);

  const stt = new ScriptedSTT();
  const tts = new RecordingTTS();
  const prevDcStubPort = process.env.LARK_DC_STUB_PORT;
  process.env.LARK_DC_STUB_PORT = String(dcPort);

  let runtime: Runtime | undefined;
  let gregBoard: FakeBoard | undefined;
  let mintBoard: FakeBoard | undefined;
  try {
    runtime = await startRuntime({
      config: {
        directory: repoRoot,
        dataDir,
        dbPath,
        adminToken: ADMIN_TOKEN,
        host: "127.0.0.1",
        port: 0,
        edgeHost: "127.0.0.1",
        edgePort: 0,
        relay: "nine.testrun.org",
        dcBin: stubPath,
        llmBaseURL: mock.baseURL,
        llmModel: "mock",
        agentFile: join(repoRoot, "agents/lark.md"),
        libraryDir: join(dataDir, "library"),
        tunnelBin: tunnelPath,
        opencodeDataDir: join(dataDir, "opencode"),
      },
      edge: {
        transcriber: stt,
        synthesizer: tts,
        turnDetector: fakeTurnDetector,
        vadFactory: fakeVadFactory,
        disableModels: true,
        log: () => undefined,
      },
      log: () => undefined,
    });
    const rt = runtime;
    const base = `http://127.0.0.1:${rt.http.port}`;

    // Connect two real v2 TCP boards.
    gregBoard = await FakeBoard.connect(rt.edge.port, "vocat-greg");
    mintBoard = await FakeBoard.connect(rt.edge.port, "vocat-mint");
    await gregBoard.next(MsgType.Frame, 5000);
    await mintBoard.next(MsgType.Frame, 5000);
    await gregBoard.ping();
    await mintBoard.ping();

    const waitHit = async (terminalId: string, id: string): Promise<HitBox> => {
      let found: HitBox | undefined;
      await waitUntil(() => {
        found = rt.edge.hits(terminalId).find((h) => h.id === id);
        return found !== undefined;
      }, 5000, `hit ${terminalId}:${id}`);
      return found!;
    };
    const tapHit = async (board: FakeBoard, id: string): Promise<void> => {
      const hit = await waitHit(board.id, id);
      board.tap(hit.x + hit.w / 2, hit.y + hit.h / 2);
    };

    // 1. Menu navigation: Home -> Menu -> Intercom -> Menu -> Home.
    await tapHit(gregBoard, "menu");
    await waitHit("vocat-greg", "menu-intercom");
    await tapHit(gregBoard, "menu-intercom");
    await waitHit("vocat-greg", "intercom-mint");
    await tapHit(gregBoard, "menu-back");
    await waitHit("vocat-greg", "menu-intercom");
    await tapHit(gregBoard, "menu-back");
    await waitHit("vocat-greg", "listen");

    // 2. Entry 1: 1-tap Screen Intercom directly from Home's intercom button -> Leo (Mint), zero LLM calls.
    const llmCallsBeforeIntercom = mock.requests.length;
    stt.nextText = "Dinner is ready";
    await tapHit(gregBoard, "intercom");
    await tapHit(gregBoard, "intercom-mint");
    await waitUntil(() => gregBoard!.lastRecSession > 0, 5000, "intercom RecCtrl Start");
    const rec1 = gregBoard.lastRecSession;
    await gregBoard.speakPcm(rec1);
    const [mintAudio, gregConfirm] = await Promise.all([
      mintBoard.readTts(15_000),
      gregBoard.readTts(15_000),
    ]);
    assert.ok(mintAudio.bytes > 0);
    assert.ok(gregConfirm.bytes > 0);
    assert.equal(mock.requests.length, llmCallsBeforeIntercom, "screen intercom must make zero LLM calls");
    assert.ok(mintBoard.chimes.includes(ChimeKind.Intercom), "Mint received Intercom chime");
    assert.ok(
      tts.calls.some((c) => c.voice === "sterling" && c.text.includes("Sam says: Dinner is ready")),
      "Mint spoke intercom in Mint's Phonon voice (sterling)",
    );

    // 3. Entry 2: Voice fast-path Intercom ("Tell Leo movie night"), zero LLM calls.
    stt.nextText = "Tell Leo movie night";
    await tapHit(gregBoard, "listen");
    await waitUntil(() => gregBoard!.lastRecSession > rec1, 5000, "fast-path RecCtrl Start");
    const rec2 = gregBoard.lastRecSession;
    await gregBoard.speakPcm(rec2);
    const [mintFast, gregFastConfirm] = await Promise.all([
      mintBoard.readTts(15_000),
      gregBoard.readTts(15_000),
    ]);
    assert.ok(mintFast.bytes > 0 && gregFastConfirm.bytes > 0);
    assert.equal(mock.requests.length, llmCallsBeforeIntercom, "fast-path intercom must make zero LLM calls");
    assert.ok(
      tts.calls.some((c) => c.voice === "sterling" && c.text.includes("Sam says: movie night")),
      "Mint spoke fast-path intercom in Mint's voice",
    );

    // 4. Voice turn with native lark_patch timer + streamed TTS + TTS_ACK.
    stt.nextText = TIMER_STT;
    await tapHit(gregBoard, "listen");
    await waitUntil(() => gregBoard!.lastRecSession > rec2, 5000, "RecCtrl Start");
    await gregBoard.speakPcm(gregBoard.lastRecSession);
    const tts1 = await gregBoard.readTts(15_000);
    assert.ok(tts1.bytes > 0, "Greg received synthesized TTS PCM");
    assert.equal(rt.db.countTimers("greg"), 1, "native lark_patch created timer");
    assert.ok(mock.toolNames().includes("execute"));

    // 5. Delta Chat round trip + /remote link + SSE + scoped history + owner + intercom.
    const dcUrl = `http://127.0.0.1:${dcPort}`;
    await waitUntil(async () => {
      try {
        const body = (await (await fetch(`${dcUrl}/state`)).json()) as { accounts: Array<{ address: string }> };
        return body.accounts.some((a) => a.address.endsWith("@nine.testrun.org"));
      } catch {
        return false;
      }
    }, 15_000, "Delta Chat account");
    await fetch(`${dcUrl}/inject`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sender: "Sam", address: "sam@example.org", text: "hello Greg" }),
    });
    await waitUntil(async () => {
      const body = (await (await fetch(`${dcUrl}/sent`)).json()) as { sent: Array<{ data?: { text?: string } }> };
      return body.sent.some((e) => e.data?.text === "Hello Sam. Nice to hear from you.");
    }, 15_000, "Delta Chat reply");
    await gregBoard.drainTts(500);

    await fetch(`${dcUrl}/inject`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sender: "Alex", address: "alex@example.org", text: "hi from alex" }),
    });
    await sleep(250);
    await fetch(`${dcUrl}/inject`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sender: "Sam", address: "sam@example.org", text: "/remote" }),
    });
    let remoteLink = "";
    await waitUntil(async () => {
      const body = (await (await fetch(`${dcUrl}/sent`)).json()) as { sent: Array<{ data?: { text?: string } }> };
      const found = body.sent.map((e) => e.data?.text ?? "").find((t) => t.includes("/remote?token="));
      if (found !== undefined) remoteLink = found;
      return found !== undefined;
    }, 15_000, "/remote link");
    const remoteToken = new URL(remoteLink).searchParams.get("token") ?? "";
    assert.ok(remoteToken.length > 10);

    const page = await fetch(`${base}/remote?token=${encodeURIComponent(remoteToken)}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Greg/);

    const events = await fetch(`${base}/remote/events?token=${encodeURIComponent(remoteToken)}`);
    assert.equal(events.status, 200);
    const reader = events.body?.getReader();
    assert.ok(reader !== undefined);
    let sse = "";
    while (!sse.includes("event: state")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      sse += new TextDecoder().decode(chunk.value);
    }
    assert.match(sse, /"owner_name":"Sam"/);
    await reader.cancel();

    const history = (await (
      await fetch(`${base}/remote/api/history?channel=all&limit=50`, { headers: { "x-lark-remote-token": remoteToken } })
    ).json()) as { items: Array<{ text: string }> };
    const texts = history.items.map((i) => i.text);
    assert.ok(texts.includes("hello Greg"));
    assert.ok(texts.includes(TIMER_STT));
    assert.ok(!texts.some((t) => t.includes("hi from alex")));

    // Remote /owner + /intercom.
    const ownerRes = await fetch(`${base}/remote/api/owner`, {
      method: "POST",
      headers: { "x-lark-remote-token": remoteToken, "content-type": "application/json" },
      body: JSON.stringify({ owner_name: "Sammy" }),
    });
    assert.equal(ownerRes.status, 200);
    assert.equal(rt.db.getCompanion("greg")?.ownerName, "Sammy");

    const remoteIntercom = fetch(`${base}/remote/api/intercom`, {
      method: "POST",
      headers: { "x-lark-remote-token": remoteToken, "content-type": "application/json" },
      body: JSON.stringify({ to: "mint", text: "From remote web" }),
    });
    const mintRemoteAudio = await mintBoard.readTts(10_000);
    assert.ok(mintRemoteAudio.bytes > 0);
    assert.equal((await remoteIntercom).status, 200);

    // 6. CLI commands: status, owner, intercom, doctor.
    const cliEnv = { ...process.env, LARK_URL: base, LARK_TOKEN: ADMIN_TOKEN };
    const statusOut = await execFileAsync(process.execPath, ["src/cli.ts", "status"], { cwd: brainDir, env: cliEnv });
    assert.match(statusOut.stdout, /Server: ok=true/);
    assert.match(statusOut.stdout, /greg\tGreg/);

    const ownerCli = await execFileAsync(process.execPath, ["src/cli.ts", "owner", "greg", "Sam"], { cwd: brainDir, env: cliEnv });
    assert.match(ownerCli.stdout, /owner=Sam/);
    assert.equal(rt.db.getCompanion("greg")?.ownerName, "Sam");

    const intercomCli = execFileAsync(process.execPath, ["src/cli.ts", "intercom", "Leo", "CLI hello"], { cwd: brainDir, env: cliEnv });
    const mintCliAudio = await mintBoard.readTts(10_000);
    assert.ok(mintCliAudio.bytes > 0);
    assert.match((await intercomCli).stdout, /Intercom sent to Leo/);

    const doctorOut = await execFileAsync(process.execPath, ["src/cli.ts", "doctor"], { cwd: brainDir, env: cliEnv });
    assert.match(doctorOut.stdout, /Doctor: all checks passed/);
  } finally {
    if (prevDcStubPort === undefined) delete process.env.LARK_DC_STUB_PORT;
    else process.env.LARK_DC_STUB_PORT = prevDcStubPort;
    gregBoard?.close();
    mintBoard?.close();
    await runtime?.close();
    await mock.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
