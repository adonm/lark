// Automated cross-language loopback integration test: compiles the real C
// firmware modules (frame.c LZ4/RAW decoder, touch_gesture.c, display_logic.h,
// net_logic.h, audio_logic.h, proto.h) under ASan/UBSan and runs live TCP v2
// sessions for both VoCat (360x360 round) and BOX-3 (320x240 rect) against Edge.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SAMPLE_RATE, frameRms } from "./dsp.ts";
import { Edge } from "./edge.ts";
import { AssetCache, GradeDay, rgbaToRgb565BE } from "./pixel/index.ts";
import { MsgType, TTSOp, encodeTTSCtrl } from "./proto.ts";
import type {
  EdgeEventMap,
  EdgeEventName,
  Screen,
  Synthesizer,
  Transcriber,
  TurnDetector,
  VAD,
  Voice,
} from "./types.ts";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TEST_TOKEN = "lark-cross-wire-secret-token";
const TTS_SAMPLES = 4800; // 300 ms @ 16 kHz -> 9600 bytes (> 8000 B prefill, 3 wire chunks)
const REC_CHUNKS = 8;
const REC_CHUNK_BYTES = 640;

interface CompilerConfig {
  readonly cc: string;
  readonly sanitized: boolean;
  readonly flags: readonly string[];
}

interface BoardScenario {
  readonly name: "vocat" | "box3";
  readonly board: "esp-vocat" | "esp-box-3";
  readonly terminalId: string;
  readonly width: number;
  readonly height: number;
  readonly shape: "round" | "rect";
  readonly tapX: number;
  readonly tapY: number;
  readonly defines: readonly string[];
}

interface VirtualBoardReport {
  ok: boolean;
  board: string;
  width: number;
  height: number;
  frames: number;
  partial_frames: number;
  shown_rev: number;
  rec_sent: number;
  tts_audio_id: number;
  tts_bytes: number;
  tts_ignored: number;
  fb_fnv64: string;
}

const SCENARIOS: readonly BoardScenario[] = [
  {
    name: "vocat",
    board: "esp-vocat",
    terminalId: "vocat-cross-wire",
    width: 360,
    height: 360,
    shape: "round",
    tapX: 180,
    tapY: 180,
    defines: [],
  },
  {
    name: "box3",
    board: "esp-box-3",
    terminalId: "box3-cross-wire",
    width: 320,
    height: 240,
    shape: "rect",
    tapX: 160,
    tapY: 120,
    defines: ["-DLARK_BOX3=1"],
  },
];

const SANITIZER_FLAGS = [
  "-fsanitize=address,undefined",
  "-fno-sanitize-recover=all",
  "-fno-pie",
  "-no-pie",
] as const;

const BASE_CFLAGS = [
  "-std=c11",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-I",
  join(REPO_ROOT, "firmware/main"),
] as const;

function fnv1a64Hex(buf: Uint8Array): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < buf.length; i++) {
    h ^= BigInt(buf[i]!);
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, "0");
}

async function detectCompiler(workDir: string): Promise<CompilerConfig> {
  const rawCandidates = [
    process.env["CC"],
    "/home/linuxbrew/.linuxbrew/bin/gcc-16",
    "gcc",
    "clang",
  ];
  const candidates: string[] = [];
  for (const c of rawCandidates) {
    if (c !== undefined && c !== "" && !candidates.includes(c)) {
      candidates.push(c);
    }
  }

  const probeSrc = join(workDir, "probe.c");
  const probeBin = join(workDir, "probe");
  await writeFile(probeSrc, "int main(void) { return 0; }\n", "utf8");

  const tryCompile = (cc: string, extraFlags: readonly string[]): boolean => {
    try {
      execFileSync(
        cc,
        ["-std=c11", "-Wall", "-Wextra", "-Werror", ...extraFlags, probeSrc, "-o", probeBin],
        { stdio: "pipe" },
      );
      execFileSync(probeBin, [], { stdio: "pipe" });
      return true;
    } catch {
      return false;
    }
  };

  for (const cc of candidates) {
    if (tryCompile(cc, SANITIZER_FLAGS)) {
      return { cc, sanitized: true, flags: SANITIZER_FLAGS };
    }
  }
  for (const cc of candidates) {
    if (tryCompile(cc, [])) {
      return { cc, sanitized: false, flags: [] };
    }
  }
  throw new Error(`no usable C11 compiler found among: ${candidates.join(", ")}`);
}

function compileVirtualBoard(
  compiler: CompilerConfig,
  scenario: BoardScenario,
  outBin: string,
): void {
  const sources = [
    join(REPO_ROOT, "firmware/tests/virtual_board.c"),
    join(REPO_ROOT, "firmware/main/frame.c"),
    join(REPO_ROOT, "firmware/main/touch_gesture.c"),
  ];
  execFileSync(
    compiler.cc,
    [...BASE_CFLAGS, ...compiler.flags, ...scenario.defines, ...sources, "-o", outBin],
    { stdio: "pipe" },
  );
}

class FakeSTT implements Transcriber {
  calls = 0;
  lastPcmLength = 0;
  readonly #text: string;

  constructor(text = "set a five minute pasta timer") {
    this.#text = text;
  }

  async transcribe(pcm16: Buffer): Promise<string> {
    this.calls++;
    this.lastPcmLength = pcm16.length;
    return this.#text;
  }

  close(): void {}
}

class FakeTTS implements Synthesizer {
  calls = 0;

  async generate(_text: string, _voice: Voice): Promise<{ samples: Float32Array; rate: number }> {
    this.calls++;
    const samples = new Float32Array(TTS_SAMPLES);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = i % 2 === 0 ? 0.25 : -0.25;
    }
    return { samples, rate: SAMPLE_RATE };
  }

  close(): void {}
}

class FakeTurnDetector implements TurnDetector {
  async predictPcm16(pcm16: Buffer): Promise<number> {
    return pcm16.length >= SAMPLE_RATE ? 0.99 : 0.1;
  }

  close(): void {}
}

class FakeVAD implements VAD {
  detect(pcm16: Buffer): boolean {
    return frameRms(pcm16) > 500;
  }

  close(): void {}
}

class EventQueue {
  readonly #events: Array<{ name: EdgeEventName; payload: unknown }> = [];
  readonly #waiters: Array<() => void> = [];
  readonly #unsubs: Array<() => void> = [];

  constructor(edge: Edge) {
    const names: readonly EdgeEventName[] = [
      "terminal.connected",
      "terminal.disconnected",
      "terminal.input",
      "terminal.sensors",
      "pointer.action",
      "turn.commit",
      "turn.cancel",
      "turn.not_caught",
      "playback.done",
    ];
    for (const name of names) {
      this.#unsubs.push(
        edge.on(name, (payload) => {
          this.#events.push({ name, payload });
          for (const wake of this.#waiters.splice(0)) wake();
        }),
      );
    }
  }

  async waitFor<K extends EdgeEventName>(name: K, timeoutMs = 8000): Promise<EdgeEventMap[K]> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const idx = this.#events.findIndex((e) => e.name === name);
      if (idx >= 0) {
        const [ev] = this.#events.splice(idx, 1);
        return ev!.payload as EdgeEventMap[K];
      }
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error(`timed out waiting for edge event "${name}"`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const wIdx = this.#waiters.indexOf(wake);
          if (wIdx >= 0) this.#waiters.splice(wIdx, 1);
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

  close(): void {
    for (const unsub of this.#unsubs.splice(0)) unsub();
  }
}

async function waitForRev(edge: Edge, terminalId: string, minRev: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rev = edge.terminal(terminalId)?.rev ?? 0;
    if (rev >= minRev) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for terminal ${terminalId} rev >= ${minRev}`);
}

async function runBoardScenario(
  compiler: CompilerConfig,
  workDir: string,
  scenario: BoardScenario,
): Promise<void> {
  const binPath = join(workDir, `virtual_board_${scenario.name}`);
  const fbDumpPath = join(workDir, `fb_${scenario.name}.rgb565`);
  compileVirtualBoard(compiler, scenario, binPath);

  const stt = new FakeSTT();
  const tts = new FakeTTS();
  const turnDetector = new FakeTurnDetector();

  const edge = await Edge.create({
    host: "127.0.0.1",
    port: 0,
    token: TEST_TOKEN,
    disableModels: true,
    transcriber: stt,
    synthesizer: tts,
    turnDetector,
    vadFactory: () => new FakeVAD(),
    log: () => undefined,
  });
  const events = new EventQueue(edge);

  let childStdout = "";
  let childStderr = "";
  const child = spawn(
    binPath,
    [
      String(edge.port),
      scenario.terminalId,
      TEST_TOKEN,
      String(scenario.tapX),
      String(scenario.tapY),
      fbDumpPath,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(compiler.sanitized ? { ASAN_OPTIONS: "detect_leaks=1:halt_on_error=1" } : {}),
      },
    },
  );
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    childStdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    childStderr += chunk;
  });

  const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    },
  );

  try {
    const connected = await events.waitFor("terminal.connected");
    assert.equal(connected.terminal_id, scenario.terminalId);
    assert.equal(connected.board, scenario.board);
    assert.equal(connected.width, scenario.width);
    assert.equal(connected.height, scenario.height);
    assert.equal(connected.shape, scenario.shape);
    assert.equal(connected.firmware, "0.28.0");
    assert.deepEqual(connected.capabilities, {
      battery: true,
      audio: true,
      led: true,
      buttons: true,
      imu: true,
      env_sensor: true,
      mute_switch: true,
    });

    // Initial SENSORS telemetry packet sent by virtual_board right after WELCOME
    const sensors = await events.waitFor("terminal.sensors");
    assert.equal(sensors.terminal_id, scenario.terminalId);
    assert.equal(sensors.temp_c, 23.45);
    assert.equal(sensors.humidity_pct, 51.2);
    assert.equal(sensors.battery_mv, 4120);
    assert.equal(sensors.muted, false);
    assert.equal(sensors.env_valid, true);
    assert.equal(sensors.imu_valid, true);

    // LED command round-trip: virtual_board acknowledges MsgType.Led by emitting INPUT
    edge.led(scenario.terminalId, {
      mode: "blink_fast",
      r: 0x52,
      g: 0xd1,
      b: 0xa0,
      period_ms: 500,
    });
    const input = await events.waitFor("terminal.input");
    assert.equal(input.terminal_id, scenario.terminalId);
    assert.equal(input.kind, "button_click");
    assert.equal(input.id, 3);
    assert.equal(input.value, 0x52);

    // Frame #1: full-screen Home idle (LZ4 compressed)
    const screen1: Screen = { kind: "home", status: "idle", caption: "", grade: GradeDay };
    edge.render(scenario.terminalId, screen1, true);
    await waitForRev(edge, scenario.terminalId, 1);

    // Frame #2: dirty-rect Home caption update (partial LZ4/RAW delta)
    const screen2: Screen = {
      kind: "home",
      status: "idle",
      caption: "Pasta · 5m",
      grade: GradeDay,
    };
    edge.render(scenario.terminalId, screen2, false);
    await waitForRev(edge, scenario.terminalId, 2);

    // Real C touch_gesture_update press + release debounce -> LARK_MSG_TAP(shown_rev=2)
    const pointer = await events.waitFor("pointer.action");
    assert.equal(pointer.terminal_id, scenario.terminalId);
    assert.equal(pointer.action, "listen");

    // Real C net_logic rec_tx_ring 8x640 B speech PCM + REC_END -> turn.commit
    const commit = await events.waitFor("turn.commit");
    assert.equal(commit.terminal_id, scenario.terminalId);
    assert.equal(commit.transcript, "set a five minute pasta timer");
    assert.equal(commit.audio_ms, 160);
    assert.equal(stt.calls, 1);
    assert.equal(stt.lastPcmLength, REC_CHUNKS * REC_CHUNK_BYTES);

    // Stream TTS back + inject one mismatched TTS_CTRL(End) to exercise C audio_tts_id_matches
    const streamId = edge.nextStreamId();
    edge.speakStart(scenario.terminalId, streamId, "juniper");
    const terminal = edge.terminal(scenario.terminalId);
    assert.ok(terminal !== undefined);
    terminal.enqueueOrdered(
      MsgType.TTSCtrl,
      encodeTTSCtrl({ op: TTSOp.End, audioId: streamId + 999 }),
    );
    edge.speakChunk(scenario.terminalId, streamId, "Pasta timer set for five minutes.");
    edge.speakEnd(scenario.terminalId, streamId);

    // Real C TTS_ACK(aborted=false, streamId) -> playback.done
    const done = await events.waitFor("playback.done");
    assert.equal(done.terminal_id, scenario.terminalId);
    assert.equal(done.stream_id, streamId);
    assert.equal(done.aborted, false);

    // Wait for C virtual_board binary to exit cleanly (0 ASan/UBSan/LSan errors)
    const exit = await childExit;
    assert.equal(
      exit.signal,
      null,
      `virtual_board (${scenario.name}) killed by signal ${String(exit.signal)}: ${childStderr}`,
    );
    assert.equal(
      exit.code,
      0,
      `virtual_board (${scenario.name}) exited ${String(exit.code)}: ${childStderr}`,
    );

    const report = JSON.parse(childStdout.trim()) as VirtualBoardReport;
    assert.equal(report.ok, true);
    assert.equal(report.board, scenario.board);
    assert.equal(report.width, scenario.width);
    assert.equal(report.height, scenario.height);
    assert.equal(report.frames, 2);
    assert.ok(report.partial_frames >= 1, `expected partial dirty-rect frame on ${scenario.name}`);
    assert.equal(report.shown_rev, 2);
    assert.equal(report.rec_sent, REC_CHUNKS);
    assert.equal(report.tts_audio_id, streamId);
    assert.equal(report.tts_bytes, TTS_SAMPLES * 2);
    assert.equal(report.tts_ignored, 1);

    // Byte-for-byte framebuffer comparison: C frame.c LZ4+dirty-rect decode === TS rgbaToRgb565BE
    const expectedCache = new AssetCache(4);
    const expectedRendered = await expectedCache.renderScreen(
      screen2,
      scenario.width,
      scenario.height,
      scenario.shape,
    );
    const expectedRgb565 = Buffer.from(rgbaToRgb565BE(expectedRendered.rgba));
    const actualRgb565 = await readFile(fbDumpPath);

    assert.equal(actualRgb565.length, scenario.width * scenario.height * 2);
    assert.equal(
      Buffer.compare(actualRgb565, expectedRgb565),
      0,
      `framebuffer pixel mismatch on ${scenario.name}`,
    );
    assert.equal(report.fb_fnv64, fnv1a64Hex(expectedRgb565));
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await childExit.catch(() => undefined);
    }
    events.close();
    await edge.close();
  }
}

describe("cross-wire C firmware <-> Node Edge TCP v2 loopback", () => {
  for (const scenario of SCENARIOS) {
    it(`${scenario.name} (${scenario.width}x${scenario.height} ${scenario.shape}) full lifecycle + pixel-exact framebuffer`, async () => {
      const workDir = await mkdtemp(join(tmpdir(), `lark-cross-wire-${scenario.name}-`));
      try {
        const compiler = await detectCompiler(workDir);
        await runBoardScenario(compiler, workDir, scenario);
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    });
  }
});
