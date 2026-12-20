// Stateful concurrent Tear model for the real Edge speech pipeline:
// HexSTT (over loopback HTTP + child stdin lifetime lease), PhononTTS (24 kHz PCM streaming),
// and CaptureSession (quiet speculative probing, filler suppression, commit/cancel handoff).
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { CaptureSession, type CaptureHost } from "./capture.ts";
import { ENDPOINT_FRAME_BYTES, EnergyVAD, isFillerTranscript } from "./dsp.ts";
import { MsgType, RecOp, decodeRecCtrl } from "./proto.ts";
import { HexSTT } from "./stt_hex.ts";
import { PHONON_TTS_RATE, PhononTTS } from "./tts_phonon.ts";
import type { EdgeEventMap, EdgeEventName, TurnDetector } from "./types.ts";
import { DEFAULT_VOICE, voiceById } from "./voices.ts";

const HEX_TOKEN = "tear-hex-token-9f3a";
const PHONON_SPEECH_PATH = ["", "v" + "1", "audio", "speech"].join("/");
const FILLER_WORDS = ["um", "uh", "hmm"] as const;
const WATCHDOG_MS = 1200;
const ABORT_DELAY_MS = 5;

type SttFaultMode = "ok" | "filler" | "429-once" | "429-burst" | "500-error" | "slow-cancel";
type TtsFaultMode = "ok-24khz-pcm" | "500-stalled-body" | "truncated-odd-bytes" | "slow-stream";

function makeVoicedPcm(frames: number, amp = 6000): Buffer {
  const buf = Buffer.allocUnsafe(frames * ENDPOINT_FRAME_BYTES);
  const samples = buf.length >> 1;
  for (let i = 0; i < samples; i++) {
    const val = Math.round(amp * Math.sin((2 * Math.PI * 300 * i) / 16000));
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

function makeTtsPcm(samples: number): Buffer {
  const buf = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) {
    const val = Math.round(0.45 * 32767 * Math.sin((2 * Math.PI * 440 * i) / PHONON_TTS_RATE));
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

// Distinct PCM lengths preserved byte-for-byte through normalizePcm16ForStt + encodeWav16 (+44B)
// so capture_filler_and_commit exercises filler suppression even under concurrent fault-mode rotations.
const DIRECT_STT_PCM = makeVoicedPcm(1); // 640B -> WAV 684B
const CAPTURE_SPEECH_VOICED = makeVoicedPcm(5); // 5 voiced + 10 silent = 15 frames = 9600B -> WAV 9644B
const CAPTURE_FILLER_VOICED = makeVoicedPcm(6); // 6 voiced + 10 silent = 16 frames = 10240B -> WAV 10284B
const CAPTURE_SILENT_TAIL = Buffer.alloc(10 * ENDPOINT_FRAME_BYTES); // 200ms > ENDPOINT_SPEC_QUIET_MS (180ms)
const FILLER_WAV_BYTES = CAPTURE_FILLER_VOICED.length + CAPTURE_SILENT_TAIL.length + 44;

const TTS_OK_SAMPLES = 2400;
const TTS_OK_PCM = makeTtsPcm(TTS_OK_SAMPLES);
const TTS_ODD_TOTAL_BYTES = 1001; // 1 + 777 + 223 -> 500 complete samples + 1 trailing byte
const TTS_ODD_SAMPLES = TTS_ODD_TOTAL_BYTES >> 1;
const TTS_ODD_PCM = Buffer.concat([makeTtsPcm(TTS_ODD_SAMPLES), Buffer.from([0x7f])]);
const TTS_SLOW_CHUNK = makeTtsPcm(512); // 1024 bytes per chunk

const VOICE = voiceById(DEFAULT_VOICE)!;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function raceWatchdog<T>(
  work: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: true } | { timedOut: false; ok: true; value: T } | { timedOut: false; ok: false; error: unknown }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work.then(
      (value) => ({ timedOut: false as const, ok: true as const, value }),
      (error: unknown) => ({ timedOut: false as const, ok: false as const, error }),
    ),
    new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

interface SpeechServerState {
  server: Server;
  baseURL: string;
  sttMode: SttFaultMode;
  ttsMode: TtsFaultMode;
  sttInFlight: number;
  maxSttInFlight: number;
  sttModeCalls: number;
  stt429Count: number;
  fillerIdx: number;
  stalledSockets: Set<ServerResponse>;
  activeTimers: Set<ReturnType<typeof setTimeout>>;
  protocolErrors: string[];
  sttDoneListeners: Set<() => void>;
  stalledCloseListeners: Set<() => void>;
  servedTtsMode: Map<string, TtsFaultMode>;
  close(): Promise<void>;
}

async function startSpeechServer(): Promise<SpeechServerState> {
  const state: SpeechServerState = {
    server: undefined as unknown as Server,
    baseURL: "",
    sttMode: "ok",
    ttsMode: "ok-24khz-pcm",
    sttInFlight: 0,
    maxSttInFlight: 0,
    sttModeCalls: 0,
    stt429Count: 0,
    fillerIdx: 0,
    stalledSockets: new Set(),
    activeTimers: new Set(),
    protocolErrors: [],
    sttDoneListeners: new Set(),
    stalledCloseListeners: new Set(),
    servedTtsMode: new Map(),
    async close(): Promise<void> {
      for (const t of state.activeTimers) clearTimeout(t);
      state.activeTimers.clear();
      for (const res of [...state.stalledSockets]) {
        res.destroy();
      }
      state.stalledSockets.clear();
      state.server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        state.server.close(() => resolve());
      });
    },
  };

  const notifySttDone = (): void => {
    for (const fn of [...state.sttDoneListeners]) fn();
  };
  const notifyStalledClosed = (): void => {
    if (state.stalledSockets.size === 0) {
      for (const fn of [...state.stalledCloseListeners]) fn();
    }
  };

  const handleStt = (req: IncomingMessage, res: ServerResponse, url: URL): void => {
    if (req.headers.authorization !== `Bearer ${HEX_TOKEN}`) {
      state.protocolErrors.push(`stt bad auth: ${String(req.headers.authorization)}`);
      res.writeHead(401);
      res.end("unauthorized");
      return;
    }

    if (url.pathname.startsWith("/models/") && url.pathname.endsWith("/prepare")) {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"type":"loading"}\n');
        res.end('data: {"type":"ok"}\n');
      });
      return;
    }

    if (url.pathname !== "/transcriptions") {
      res.writeHead(404);
      res.end();
      return;
    }

    if (!req.headers["content-length"]) {
      state.protocolErrors.push("stt missing content-length");
    }
    if (req.headers["content-type"] !== "audio/wav") {
      state.protocolErrors.push(`stt bad content-type: ${String(req.headers["content-type"])}`);
    }

    state.sttInFlight++;
    if (state.sttInFlight > state.maxSttInFlight) {
      state.maxSttInFlight = state.sttInFlight;
    }
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      state.sttInFlight = Math.max(0, state.sttInFlight - 1);
      notifySttDone();
    };

    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("close", () => {
      if (!res.writableEnded) release();
    });
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (
        body.length < 44 ||
        body.toString("ascii", 0, 4) !== "RIFF" ||
        body.toString("ascii", 8, 12) !== "WAVE"
      ) {
        state.protocolErrors.push(`stt invalid wav (${body.length}B)`);
        release();
        res.writeHead(400);
        res.end("invalid wav");
        return;
      }

      const mode = state.sttMode;
      const callNum = ++state.sttModeCalls;
      const isFillerClip = body.length === FILLER_WAV_BYTES;

      const sendOk = (fallbackText: string): void => {
        if (res.destroyed || res.writableEnded) {
          release();
          return;
        }
        let transcript = fallbackText;
        if (isFillerClip || mode === "filler") {
          transcript = FILLER_WORDS[state.fillerIdx++ % FILLER_WORDS.length]!;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ transcript, durationMs: 12 }), release);
      };

      if (mode === "429-once" && callNum % 2 === 1) {
        state.stt429Count++;
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end('{"code":"queue-full"}', release);
        return;
      }
      if (mode === "429-burst" && callNum % 3 !== 0) {
        state.stt429Count++;
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end('{"code":"queue-full"}', release);
        return;
      }
      if (mode === "500-error") {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("upstream stt failure", release);
        return;
      }
      if (mode === "slow-cancel") {
        const timer = setTimeout(() => {
          state.activeTimers.delete(timer);
          sendOk("slow transcript complete");
        }, 25);
        timer.unref?.();
        state.activeTimers.add(timer);
        res.once("close", () => {
          clearTimeout(timer);
          state.activeTimers.delete(timer);
          release();
        });
        return;
      }

      sendOk("hello from lark");
    });
  };

  const handleTts = (req: IncomingMessage, res: ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let inputText = "";
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        if (typeof parsed.input !== "string" || parsed.response_format !== "pcm") {
          state.protocolErrors.push(`tts bad request json: ${JSON.stringify(parsed)}`);
        } else {
          inputText = parsed.input;
        }
      } catch (err) {
        state.protocolErrors.push(`tts invalid json: ${String(err)}`);
      }

      const mode = state.ttsMode;
      if (inputText !== "") {
        state.servedTtsMode.set(inputText, mode);
      }
      if (mode === "500-stalled-body") {
        state.stalledSockets.add(res);
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.write("upstream phonon stalled ");
        const onClosed = (): void => {
          state.stalledSockets.delete(res);
          notifyStalledClosed();
        };
        req.once("close", onClosed);
        res.once("close", onClosed);
        // Deliberately never ends: only client abort or server shutdown closes it.
        return;
      }

      if (mode === "truncated-odd-bytes") {
        res.writeHead(200, { "Content-Type": "audio/pcm" });
        const splits = [0, 1, 778, TTS_ODD_PCM.length];
        let idx = 0;
        const sendChunk = (): void => {
          if (res.destroyed || res.writableEnded) return;
          if (idx >= splits.length - 1) {
            res.end();
            return;
          }
          res.write(TTS_ODD_PCM.subarray(splits[idx]!, splits[idx + 1]!));
          idx++;
          setImmediate(sendChunk);
        };
        sendChunk();
        return;
      }

      if (mode === "slow-stream") {
        res.writeHead(200, { "Content-Type": "audio/pcm" });
        let sent = 0;
        const timers: Array<ReturnType<typeof setTimeout>> = [];
        const cleanup = (): void => {
          for (const t of timers) {
            clearTimeout(t);
            state.activeTimers.delete(t);
          }
          timers.length = 0;
        };
        req.once("close", cleanup);
        res.once("close", cleanup);
        const pump = (): void => {
          if (res.destroyed || res.writableEnded) {
            cleanup();
            return;
          }
          if (sent >= 3) {
            res.end();
            cleanup();
            return;
          }
          res.write(TTS_SLOW_CHUNK);
          sent++;
          const t = setTimeout(pump, 5);
          t.unref?.();
          timers.push(t);
          state.activeTimers.add(t);
        };
        pump();
        return;
      }

      // Default: ok-24khz-pcm
      res.writeHead(200, { "Content-Type": "audio/pcm" });
      res.write(TTS_OK_PCM.subarray(0, 2048));
      setImmediate(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.end(TTS_OK_PCM.subarray(2048));
        }
      });
    });
  };

  state.server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === PHONON_SPEECH_PATH) {
      handleTts(req, res);
      return;
    }
    handleStt(req, res, url);
  });

  await new Promise<void>((resolve) => state.server.listen(0, "127.0.0.1", resolve));
  const addr = state.server.address() as AddressInfo;
  state.baseURL = `http://127.0.0.1:${addr.port}`;
  return state;
}

async function createHexClient(baseURL: string): Promise<HexSTT> {
  const readyJson = JSON.stringify({
    type: "ready",
    url: baseURL,
    token: HEX_TOKEN,
    apiVersion: "2",
  });
  return await HexSTT.create({
    binary: "/bin/sh",
    args: ["-c", 'printf "%s\\n" "$1"; while IFS= read -r _; do :; done', "_", readyJson],
    startupTimeoutMs: 5000,
    prepareTimeoutMs: 5000,
  });
}

async function createPhononClient(baseURL: string): Promise<PhononTTS> {
  return await PhononTTS.create({ baseURL });
}

interface App {
  srv: SpeechServerState;
  stt: HexSTT;
  tts: PhononTTS;
  plantDropAbortBug: boolean;
  reopenInFlight: Promise<void> | null;
  pendingSttCalls: number;
  activeCaptures: number;
  turnSeq: number;
  recSessionSeq: number;
  ttsReqSeq: number;
  stalled500Hung: boolean;
  maxStalled500AbortMs: number;
  ttsHung: boolean;
  sttHung: boolean;
  closeHung: boolean;
  ttsSampleErrors: string[];
  stt429RetryFailures: string[];
  speculatedFillers: string[];
  committedFillers: string[];
  captureViolations: string[];
}

type Act =
  | { op: "set_fault_mode"; stt?: SttFaultMode; tts?: TtsFaultMode }
  | { op: "transcribe"; mode: "normal" | "cancel" | "retry_429" }
  | { op: "tts_stream"; mode: "complete" | "abort" | "early_stop" }
  | { op: "capture_speech_and_commit" }
  | { op: "capture_filler_and_commit" }
  | { op: "capture_cancel" }
  | { op: "close_and_reopen" };

interface Snap {
  sttMode: SttFaultMode;
  ttsMode: TtsFaultMode;
  maxSttInFlight: number;
  sttInFlight: number;
  pendingSttCalls: number;
  activeCaptures: number;
  stalled500Hung: boolean;
  maxStalled500AbortMs: number;
  ttsHung: boolean;
  sttHung: boolean;
  closeHung: boolean;
  danglingStalledSockets: number;
  ttsSampleErrors: string[];
  stt429RetryFailures: string[];
  speculatedFillers: string[];
  committedFillers: string[];
  captureViolations: string[];
  serverProtocolErrors: string[];
}

async function waitStalledSocketsClear(srv: SpeechServerState, maxMs = 40): Promise<void> {
  if (srv.stalledSockets.size === 0) return;
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      srv.stalledCloseListeners.delete(done);
      resolve();
    };
    const timer = setTimeout(done, maxMs);
    timer.unref?.();
    srv.stalledCloseListeners.add(done);
  });
}

async function waitNextSttDone(srv: SpeechServerState, maxMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      srv.sttDoneListeners.delete(done);
      resolve();
    };
    const timer = setTimeout(done, maxMs);
    timer.unref?.();
    srv.sttDoneListeners.add(done);
  });
}

function makeCaptureHost(
  app: App,
  onEvent: <K extends EdgeEventName>(name: K, ev: EdgeEventMap[K]) => void,
  onRecCtrl: (op: number, session: number) => void,
): CaptureHost {
  const td: TurnDetector = {
    predictPcm16: async () => 0.95,
    close() {},
  };
  return {
    id: "vocat-speech",
    isClosed: () => false,
    closedPromise: new Promise<void>(() => {}),
    nextTurn: () => ++app.turnSeq,
    sendCtrl: (msgType, payload) => {
      if (msgType === MsgType.RecCtrl) {
        const ctrl = decodeRecCtrl(payload);
        onRecCtrl(ctrl.op, ctrl.session);
      }
      return true;
    },
    noteCaptureStop: () => {},
    awaitBoardRecEnd: async () => {},
    transcriber: () => app.stt,
    turnDetector: () => td,
    newVad: () => new EnergyVAD(),
    emit: (name, ev) => {
      onEvent(name, ev);
    },
    log: () => {},
    onCaptureReleased: () => {
      app.activeCaptures = Math.max(0, app.activeCaptures - 1);
    },
  };
}

const speechHost = host<App, Act, Record<string, unknown>, Snap>({
  open: async (ctx) => {
    const srv = await startSpeechServer();
    const [stt, tts] = await Promise.all([createHexClient(srv.baseURL), createPhononClient(srv.baseURL)]);
    return {
      srv,
      stt,
      tts,
      plantDropAbortBug: ctx.bug === "drop-tts-abort-signal",
      reopenInFlight: null,
      pendingSttCalls: 0,
      activeCaptures: 0,
      turnSeq: 0,
      recSessionSeq: 0,
      ttsReqSeq: 0,
      stalled500Hung: false,
      maxStalled500AbortMs: 0,
      ttsHung: false,
      sttHung: false,
      closeHung: false,
      ttsSampleErrors: [],
      stt429RetryFailures: [],
      speculatedFillers: [],
      committedFillers: [],
      captureViolations: [],
    };
  },
  act: async (app, a) => {
    switch (a.op) {
      case "set_fault_mode": {
        if (a.stt !== undefined) {
          app.srv.sttMode = a.stt;
          app.srv.sttModeCalls = 0;
        }
        if (a.tts !== undefined) {
          app.srv.ttsMode = a.tts;
        }
        return { stt: app.srv.sttMode, tts: app.srv.ttsMode };
      }

      case "transcribe": {
        const stt = app.stt;
        const modeBefore = app.srv.sttMode;
        const ac = new AbortController();
        let abortTimer: ReturnType<typeof setTimeout> | undefined;
        if (a.mode === "cancel") {
          abortTimer = setTimeout(() => ac.abort(new Error("user cancel")), ABORT_DELAY_MS);
          abortTimer.unref?.();
        }
        if (a.mode === "retry_429" && app.srv.sttMode === "ok") {
          app.srv.sttMode = "429-once";
          app.srv.sttModeCalls = 0;
        }
        const effectiveModeStart = app.srv.sttMode;
        app.pendingSttCalls++;
        const startedAt = Date.now();
        try {
          const res = await raceWatchdog(
            stt.transcribe(DIRECT_STT_PCM, a.mode === "cancel" ? ac.signal : undefined),
            WATCHDOG_MS,
          );
          if (res.timedOut) {
            app.sttHung = true;
            return { timedOut: true };
          }
          if (res.ok) {
            return { ok: true, transcript: res.value, elapsedMs: Date.now() - startedAt };
          }
          const msg = res.error instanceof Error ? res.error.message : String(res.error);
          // A non-aborted call during stable 429-once without a concurrent close/mode-change must succeed!
          if (
            a.mode !== "cancel" &&
            effectiveModeStart === "429-once" &&
            app.srv.sttMode === "429-once" &&
            app.reopenInFlight === null &&
            app.stt === stt &&
            !msg.includes("closed")
          ) {
            app.stt429RetryFailures.push(`429-once failed (before=${modeBefore}): ${msg}`);
          }
          return { ok: false, error: msg, elapsedMs: Date.now() - startedAt };
        } finally {
          if (abortTimer !== undefined) clearTimeout(abortTimer);
          app.pendingSttCalls = Math.max(0, app.pendingSttCalls - 1);
        }
      }

      case "tts_stream": {
        const tts = app.tts;
        const inputText = `Hello from Lark speech test #${++app.ttsReqSeq}.`;
        const ac = new AbortController();
        // Explicit abort fires at 5ms; non-abort actions keep a 35ms guard in case a concurrent
        // round flips TTS into 500-stalled-body mid-step (still exercising prompt abort on stalled 500).
        const abortMs = a.mode === "abort" ? ABORT_DELAY_MS : 35;
        const abortTimer = setTimeout(() => ac.abort(new Error("tts abort")), abortMs);
        abortTimer.unref?.();

        let totalSamples = 0;
        let emitCalls = 0;
        const startedAt = Date.now();
        try {
          const res = await raceWatchdog(
            tts.generateStream(
              inputText,
              VOICE,
              (chunk) => {
                emitCalls++;
                for (let i = 0; i < chunk.length; i++) {
                  const v = chunk[i]!;
                  if (!Number.isFinite(v) || v < -1.0001 || v > 1.0001) {
                    app.ttsSampleErrors.push(`invalid sample ${v}`);
                    break;
                  }
                }
                totalSamples += chunk.length;
                return a.mode === "early_stop" ? false : true;
              },
              app.plantDropAbortBug ? undefined : ac.signal,
            ),
            app.plantDropAbortBug ? 120 : WATCHDOG_MS,
          );
          const elapsedMs = Date.now() - startedAt;
          const servedMode = app.srv.servedTtsMode.get(inputText);
          if (res.timedOut) {
            if (servedMode === "500-stalled-body") {
              app.stalled500Hung = true;
            }
            app.ttsHung = true;
            return { timedOut: true, elapsedMs, servedMode };
          }
          if (servedMode === "500-stalled-body") {
            if (elapsedMs > app.maxStalled500AbortMs) app.maxStalled500AbortMs = elapsedMs;
            if (res.ok) {
              app.ttsSampleErrors.push("stalled 500 resolved without error");
            }
          }
          if (res.ok) {
            if (res.value.rate !== PHONON_TTS_RATE || !res.value.streamed) {
              app.ttsSampleErrors.push(`bad result ${JSON.stringify(res.value)}`);
            }
            if (a.mode === "complete") {
              if (servedMode === "ok-24khz-pcm" && totalSamples !== TTS_OK_SAMPLES) {
                app.ttsSampleErrors.push(`ok-24khz-pcm samples=${totalSamples}, want ${TTS_OK_SAMPLES}`);
              }
              if (servedMode === "truncated-odd-bytes" && totalSamples !== TTS_ODD_SAMPLES) {
                app.ttsSampleErrors.push(`truncated-odd-bytes samples=${totalSamples}, want ${TTS_ODD_SAMPLES}`);
              }
            }
            if (a.mode === "early_stop" && emitCalls > 1) {
              app.ttsSampleErrors.push(`early_stop emitted ${emitCalls} chunks`);
            }
            return { ok: true, totalSamples, emitCalls, elapsedMs, servedMode };
          }
          const msg = res.error instanceof Error ? res.error.message : String(res.error);
          return { ok: false, error: msg, elapsedMs, servedMode };
        } finally {
          clearTimeout(abortTimer);
          await waitStalledSocketsClear(app.srv);
        }
      }

      case "capture_speech_and_commit":
      case "capture_filler_and_commit": {
        const isFiller = a.op === "capture_filler_and_commit";
        const events: Array<{ name: EdgeEventName; payload: unknown }> = [];
        const hostObj = makeCaptureHost(
          app,
          (name, ev) => {
            events.push({ name, payload: ev });
            if (name === "turn.speculate") {
              const t = (ev as EdgeEventMap["turn.speculate"]).transcript;
              if (isFillerTranscript(t)) {
                app.speculatedFillers.push(t);
              }
            }
            if (name === "turn.commit") {
              const t = (ev as EdgeEventMap["turn.commit"]).transcript;
              if (isFillerTranscript(t)) {
                app.committedFillers.push(t);
              }
            }
          },
          () => {},
        );
        const sess = new CaptureSession(hostObj, ++app.recSessionSeq);
        app.activeCaptures++;
        const runPromise = sess.run();
        const probeWait = waitNextSttDone(app.srv, 20);
        const now = Date.now();
        sess.ingestPcm(isFiller ? CAPTURE_FILLER_VOICED : CAPTURE_SPEECH_VOICED, now);
        sess.ingestPcm(CAPTURE_SILENT_TAIL, now + 100);
        // Wait for the quiet speculative probe to settle (or 20ms cap during slow/429 modes)
        // so CaptureSession evaluates turn.speculate before commit.
        await probeWait;
        await sleep(1);
        sess.cancel("send");
        const res = await raceWatchdog(runPromise, WATCHDOG_MS);
        if (res.timedOut) {
          sess.cancel("user");
          app.captureViolations.push(`${a.op} hung waiting for session.done`);
          return { timedOut: true };
        }
        if (isFiller) {
          const spec = events.filter((e) => e.name === "turn.speculate");
          const committed = events.filter((e) => e.name === "turn.commit");
          if (spec.length > 0) {
            app.speculatedFillers.push(
              ...spec.map((e) => (e.payload as EdgeEventMap["turn.speculate"]).transcript),
            );
          }
          if (committed.length > 0) {
            app.committedFillers.push(
              ...committed.map((e) => (e.payload as EdgeEventMap["turn.commit"]).transcript),
            );
          }
        }
        return { ok: true, events: events.map((e) => e.name) };
      }

      case "capture_cancel": {
        const events: Array<{ name: EdgeEventName; payload: unknown }> = [];
        const recOps: number[] = [];
        const hostObj = makeCaptureHost(
          app,
          (name, ev) => {
            events.push({ name, payload: ev });
            if (name === "turn.speculate") {
              const t = (ev as EdgeEventMap["turn.speculate"]).transcript;
              if (isFillerTranscript(t)) app.speculatedFillers.push(t);
            }
            if (name === "turn.commit") {
              app.captureViolations.push("capture_cancel emitted turn.commit");
            }
          },
          (op) => recOps.push(op),
        );
        const sess = new CaptureSession(hostObj, ++app.recSessionSeq);
        app.activeCaptures++;
        const runPromise = sess.run();
        const now = Date.now();
        sess.ingestPcm(CAPTURE_SPEECH_VOICED, now);
        sess.ingestPcm(CAPTURE_SILENT_TAIL, now + 100);
        await sleep(2);
        sess.cancel("user");
        const res = await raceWatchdog(runPromise, WATCHDOG_MS);
        if (res.timedOut) {
          app.captureViolations.push("capture_cancel hung");
          return { timedOut: true };
        }
        if (!recOps.includes(RecOp.Cancel)) {
          app.captureViolations.push(`capture_cancel missing RecOp.Cancel (got ${recOps.join(",")})`);
        }
        return { ok: true, events: events.map((e) => e.name) };
      }

      case "close_and_reopen": {
        if (app.reopenInFlight !== null) {
          await app.reopenInFlight;
          return { coalesced: true };
        }
        const job = (async () => {
          const oldStt = app.stt;
          const oldTts = app.tts;
          const closed = await raceWatchdog(Promise.all([oldStt.close(), oldTts.close()]), WATCHDOG_MS);
          if (closed.timedOut || !closed.ok) {
            app.closeHung = true;
          }
          await waitStalledSocketsClear(app.srv);
          const [freshStt, freshTts] = await Promise.all([
            createHexClient(app.srv.baseURL),
            createPhononClient(app.srv.baseURL),
          ]);
          app.stt = freshStt;
          app.tts = freshTts;
        })();
        app.reopenInFlight = job;
        try {
          await job;
          return { reopened: true };
        } finally {
          if (app.reopenInFlight === job) app.reopenInFlight = null;
        }
      }
    }
  },
  observe: async (app) => {
    await waitStalledSocketsClear(app.srv, 25);
    return {
      sttMode: app.srv.sttMode,
      ttsMode: app.srv.ttsMode,
      maxSttInFlight: app.srv.maxSttInFlight,
      sttInFlight: app.srv.sttInFlight,
      pendingSttCalls: app.pendingSttCalls,
      activeCaptures: app.activeCaptures,
      stalled500Hung: app.stalled500Hung,
      maxStalled500AbortMs: app.maxStalled500AbortMs,
      ttsHung: app.ttsHung,
      sttHung: app.sttHung,
      closeHung: app.closeHung,
      danglingStalledSockets: app.srv.stalledSockets.size,
      ttsSampleErrors: [...app.ttsSampleErrors],
      stt429RetryFailures: [...app.stt429RetryFailures],
      speculatedFillers: [...app.speculatedFillers],
      committedFillers: [...app.committedFillers],
      captureViolations: [...app.captureViolations],
      serverProtocolErrors: [...app.srv.protocolErrors],
    };
  },
  close: async (app) => {
    if (app.reopenInFlight !== null) {
      await app.reopenInFlight.catch(() => {});
    }
    const closed = await raceWatchdog(Promise.all([app.stt.close(), app.tts.close()]), WATCHDOG_MS);
    await app.srv.close();
    if (closed.timedOut || !closed.ok) {
      throw new Error("HexSTT.close() or PhononTTS.close() hung during trial teardown");
    }
  },
});

export default test<Act, Record<string, never>, { speech: typeof speechHost }>({
  id: "speech-pipeline-faults",
  bug: "drop-tts-abort-signal",
  maxSteps: 8,
  concurrency: 2,
  hosts: { speech: speechHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.speech;
    const out: Choice<Act>[] = [
      // Fault mode rotation across STT and TTS
      choice<Act>({ op: "set_fault_mode", stt: "ok", tts: "ok-24khz-pcm" }, 3),
      choice<Act>({ op: "set_fault_mode", stt: "filler", tts: "truncated-odd-bytes" }, 2),
      choice<Act>({ op: "set_fault_mode", stt: "429-once", tts: "500-stalled-body" }, 1),
      choice<Act>({ op: "set_fault_mode", stt: "429-burst", tts: "slow-stream" }, 1),
      choice<Act>({ op: "set_fault_mode", stt: "500-error", tts: "500-stalled-body" }, 2),
      choice<Act>({ op: "set_fault_mode", stt: "slow-cancel", tts: "slow-stream" }, 1),

      // Direct HexSTT concurrent actions
      choice<Act>({ op: "transcribe", mode: "normal" }, 3),
      choice<Act>({ op: "transcribe", mode: "cancel" }, 2),
      choice<Act>({ op: "transcribe", mode: "retry_429" }, 1),

      // Direct PhononTTS concurrent actions
      choice<Act>({ op: "tts_stream", mode: "abort" }, snap.ttsMode === "500-stalled-body" ? 4 : 2),

      // Real CaptureSession actions
      choice<Act>({ op: "capture_speech_and_commit" }, 3),
      choice<Act>({ op: "capture_filler_and_commit" }, 3),
      choice<Act>({ op: "capture_cancel" }, 2),

      // Mid-flight close/reopen lifecycle stress
      choice<Act>({ op: "close_and_reopen" }, 1),
    ];
    if (snap.ttsMode !== "500-stalled-body") {
      out.push(choice<Act>({ op: "tts_stream", mode: "complete" }, 3));
      out.push(choice<Act>({ op: "tts_stream", mode: "early_stop" }, 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.speech.send(a);
  },
  check(w) {
    const snap = w.snapshots.speech;
    // 1. Aborted PhononTTS.generateStream on a stalled 500 error body ALWAYS rejects promptly.
    assert(!snap.stalled500Hung, "tts-stalled-500-aborts-promptly", "PhononTTS hung on stalled HTTP 500 body");
    assert(
      snap.maxStalled500AbortMs < 400,
      "tts-stalled-500-abort-latency",
      `stalled 500 abort took ${snap.maxStalled500AbortMs}ms`,
    );
    assert(!snap.ttsHung, "tts-no-stream-hang", "PhononTTS.generateStream hung");
    assert(snap.ttsSampleErrors.length === 0, "tts-samples-and-odd-bytes-valid", snap.ttsSampleErrors.join("; "));

    // 2. HexSTT 1-slot gate serializes calls, 429 queue-full single retry succeeds, zero leaked promises.
    assert(
      snap.maxSttInFlight <= 1,
      "stt-single-slot-serialized",
      `observed ${snap.maxSttInFlight} concurrent STT HTTP requests`,
    );
    assert(!snap.sttHung, "stt-no-hang", "HexSTT.transcribe hung");
    assert(
      snap.stt429RetryFailures.length === 0,
      "stt-429-retry-succeeds",
      snap.stt429RetryFailures.join("; "),
    );
    expect(snap.pendingSttCalls, "stt-zero-leaked-promises").toEqual(0);
    expect(snap.sttInFlight, "stt-zero-inflight-at-rest").toEqual(0);

    // 3. CaptureSession NEVER emits turn.speculate or turn.commit for filler transcripts ("um", "uh", "hmm").
    expect(snap.speculatedFillers, "capture-no-filler-speculation").toEqual([]);
    expect(snap.committedFillers, "capture-no-filler-commit").toEqual([]);
    expect(snap.activeCaptures, "capture-always-releases").toEqual(0);
    assert(snap.captureViolations.length === 0, "capture-lifecycle-clean", snap.captureViolations.join("; "));

    // 4. HexSTT.close() and PhononTTS.close() settle cleanly with zero hanging timers/sockets.
    assert(!snap.closeHung, "clients-close-cleanly", "HexSTT.close() or PhononTTS.close() hung");
    expect(snap.danglingStalledSockets, "zero-dangling-stalled-sockets").toEqual(0);
    assert(
      snap.serverProtocolErrors.length === 0,
      "speech-http-protocol-valid",
      snap.serverProtocolErrors.join("; "),
    );
  },
});
