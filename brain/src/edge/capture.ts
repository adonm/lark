// Microphone capture, Silero/Energy VAD endpointing, async Smart Turn v3.2,
// quiet speculative STT probing, RecOpStop/MsgRecEnd handoff, and diagnostic WAV capture.

import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  ENDPOINT_CAP_MS,
  ENDPOINT_FRAME_BYTES,
  ENDPOINT_FRAME_MS,
  ENDPOINT_LIMIT_MS,
  ENDPOINT_SPEC_QUIET_MS,
  EndpointPolicy,
  EnergyVAD,
  SAMPLE_RATE,
  decisionDiscards,
  decisionStops,
  frameRms,
  isFillerTranscript,
  pcmDurationMs,
  pcmPeakRms,
  wavHeader,
} from "./dsp.ts";
import { MsgType, RecOp, encodeRecCtrl } from "./proto.ts";
import type {
  EdgeEventMap,
  EdgeEventName,
  Transcriber,
  TurnDetector,
  VAD,
} from "./types.ts";

export type CancelReason = "send" | "user" | "supersede";

// Bounds how long a new capture waits for the previous capture to emit RecOpStop/Cancel.
export const CAPTURE_STOP_WAIT_MS = 1000;
// Bounds the wait for the board to acknowledge a stop with MsgRecEnd before RecOpStart/TTSOpStart.
export const CAPTURE_REC_END_WAIT_MS = 200;
// Stops older than this are ignored: the board's audio task has already exited.
export const CAPTURE_REC_END_FRESH_MS = 350;

const SMART_TURN_WINDOW_BYTES = SAMPLE_RATE * 2 * 8;
const SMART_TURN_MIN_BYTES = (SAMPLE_RATE / 2) * 2;
const STT_TIMEOUT_MS = 10_000;
const PACKET_QUEUE_CAP = 256;
const INITIAL_PCM_CAP = 65_536;

interface MicPacket {
  pcm: Buffer;
  atMs: number;
}

interface ProbeResult {
  atMs: number;
  voicedAtMs: number;
  n: number;
  text: string;
  err: unknown;
}

interface SmartTurnResult {
  atMs: number;
  prob: number;
}

/**
 * Tracks the board's MsgRecEnd acknowledgement for the most recently stopped
 * capture session so RecOpStart and TTSOpStart never race the firmware audio task.
 */
export class RecEndTracker {
  #stopSeq = 0;
  #stopAtMs = 0;
  #ackSeq = 0;
  #waiters: Array<() => void> = [];

  noteCaptureStop(session: number): void {
    this.#stopSeq = session & 0xffff;
    this.#stopAtMs = Date.now();
  }

  /**
   * Must be called immediately on the TCP reader path upon receiving MsgRecEnd
   * before any async dispatch, advancing ackSeq monotonically via signed 16-bit delta.
   */
  noteBoardRecEnd(session: number): void {
    const s = session & 0xffff;
    if (this.#ackSeq === 0 || (((s - this.#ackSeq) << 16) >> 16) > 0) {
      this.#ackSeq = s;
    }
    this.#wakeAll();
  }

  hasFreshUnackedStop(): boolean {
    if (this.#stopSeq === 0) return false;
    if (Date.now() - this.#stopAtMs > CAPTURE_REC_END_FRESH_MS) return false;
    if (this.#ackSeq === 0) return true;
    return (((this.#ackSeq - this.#stopSeq) << 16) >> 16) < 0;
  }

  async awaitBoardRecEnd(closedPromise: Promise<void>, isClosed: () => boolean): Promise<void> {
    if (!this.hasFreshUnackedStop() || isClosed()) return;
    const deadline = Date.now() + CAPTURE_REC_END_WAIT_MS;
    while (this.hasFreshUnackedStop() && !isClosed()) {
      const waitMs = deadline - Date.now();
      if (waitMs <= 0) return;
      let wakeFn: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        closedPromise,
        new Promise<void>((resolve) => {
          wakeFn = resolve;
          this.#waiters.push(resolve);
          timer = setTimeout(resolve, waitMs);
          timer.unref();
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (wakeFn !== undefined) {
        const idx = this.#waiters.indexOf(wakeFn);
        if (idx >= 0) this.#waiters.splice(idx, 1);
      }
    }
  }

  close(): void {
    this.#wakeAll();
  }

  #wakeAll(): void {
    const list = this.#waiters.splice(0);
    for (const wake of list) {
      wake();
    }
  }
}

export interface CaptureHost {
  readonly id: string;
  isClosed(): boolean;
  readonly closedPromise: Promise<void>;
  nextTurn(): number;
  sendCtrl(msgType: number, payload: Buffer): boolean;
  noteCaptureStop(session: number): void;
  awaitBoardRecEnd(): Promise<void>;
  transcriber(): Transcriber | undefined;
  turnDetector(): TurnDetector | undefined;
  newVad(): VAD | undefined;
  emit<K extends EdgeEventName>(name: K, event: EdgeEventMap[K]): void;
  log(msg: string): void;
  onCaptureReleased(session: CaptureSession): void;
}

export interface DeviceCaptureOptions {
  captureId: string;
  outPath: string;
  seconds: number;
}

function isAllZero(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function combineSignals(parent: AbortSignal, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onAbort = (): void => {
    controller.abort(parent.reason);
  };
  if (parent.aborted) {
    controller.abort(parent.reason);
  } else {
    parent.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new Error("STT timed out"));
  }, timeoutMs);
  timer.unref();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", onAbort);
    },
  };
}

export async function writeWavAtomic(outPath: string, pcm: Buffer): Promise<void> {
  await mkdir(dirname(outPath), { recursive: true, mode: 0o700 });
  const header = wavHeader(pcm.length);
  const tmp = `${outPath}.tmp.${process.pid}.${Date.now()}`;
  const full = Buffer.concat([header, pcm]);
  try {
    await writeFile(tmp, full, { mode: 0o600 });
    await rename(tmp, outPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export class CaptureSession {
  readonly session: number;
  readonly done: Promise<void>;
  readonly #host: CaptureHost;
  readonly #limitMs: number;
  readonly #device: DeviceCaptureOptions | undefined;
  readonly #controller = new AbortController();
  readonly #packets: MicPacket[] = [];

  #resolveDone!: () => void;
  #cancelReason: CancelReason | null = null;
  #boardStopped = false;
  #released = false;
  #wakeFn: (() => void) | null = null;
  #woken = false;

  constructor(host: CaptureHost, session: number, limitMs = ENDPOINT_LIMIT_MS, device?: DeviceCaptureOptions) {
    this.#host = host;
    this.session = session & 0xffff;
    this.#limitMs = limitMs;
    this.#device = device;
    this.done = new Promise<void>((resolve) => {
      this.#resolveDone = resolve;
    });
  }

  ingestPcm(pcm: Buffer, atMs: number): void {
    if (this.#boardStopped || this.#controller.signal.aborted) return;
    if (this.#packets.length >= PACKET_QUEUE_CAP) return;
    this.#packets.push({ pcm, atMs });
    this.#wake();
  }

  cancel(reason: CancelReason): void {
    // Preserve user/supersede over send, and allow user/supersede to preempt an in-flight send commit.
    if (this.#cancelReason === null || reason === "user" || reason === "supersede") {
      this.#cancelReason = reason;
    }
    if (reason === "user" || reason === "supersede") {
      this.#controller.abort();
    }
    this.#wake();
  }

  stopBoard(): void {
    if (this.#boardStopped) return;
    this.#boardStopped = true;
    const op =
      this.#cancelReason === "user" || this.#cancelReason === "supersede"
        ? RecOp.Cancel
        : RecOp.Stop;
    this.#host.sendCtrl(MsgType.RecCtrl, encodeRecCtrl({ op, session: this.session }));
    this.#host.noteCaptureStop(this.session);
  }

  #releaseActive(): void {
    if (this.#released) return;
    this.#released = true;
    this.#host.onCaptureReleased(this);
  }

  #wake(): void {
    if (this.#wakeFn !== null) {
      const fn = this.#wakeFn;
      this.#wakeFn = null;
      this.#woken = false;
      fn();
    } else {
      this.#woken = true;
    }
  }

  async #waitEvent(): Promise<void> {
    if (this.#woken) {
      this.#woken = false;
      return;
    }
    await new Promise<void>((resolve) => {
      this.#wakeFn = resolve;
    });
  }

  async run(): Promise<void> {
    try {
      if (this.#device !== undefined) {
        await this.#runDevice(this.#device);
      } else {
        await this.#runVoice();
      }
    } finally {
      this.stopBoard();
      this.#releaseActive();
      this.#controller.abort();
      this.#resolveDone();
    }
  }

  async #transcribe(pcm: Buffer, signal: AbortSignal): Promise<string> {
    const stt = this.#host.transcriber();
    if (stt === undefined) {
      throw new Error("STT unavailable");
    }
    const { signal: timedSignal, cleanup } = combineSignals(signal, STT_TIMEOUT_MS);
    try {
      return await stt.transcribe(pcm, timedSignal);
    } finally {
      cleanup();
    }
  }

  #emitCancel(seq: number, reason: "user" | "speech" | "noise"): void {
    if (reason === "speech" && seq === 0) return;
    this.#host.emit("turn.cancel", {
      terminal_id: this.#host.id,
      seq,
      reason,
    });
  }

  async #runVoice(): Promise<void> {
    const vad: VAD = this.#host.newVad() ?? new EnergyVAD();
    let vadClosed = false;
    const closeVad = (): void => {
      if (vadClosed) return;
      vadClosed = true;
      vad.close();
    };
    const policy = new EndpointPolicy();
    const maxBytes = Math.max(ENDPOINT_FRAME_BYTES, Math.floor((SAMPLE_RATE * 2 * this.#limitMs) / 1000));
    let pcmBuf = Buffer.allocUnsafe(Math.min(INITIAL_PCM_CAP, maxBytes));
    let pcmLen = 0;
    let scan = 0;

    const appendPcm = (chunk: Buffer): void => {
      const room = maxBytes - pcmLen;
      if (room <= 0 || chunk.length === 0) return;
      const take = Math.min(chunk.length, room);
      if (pcmLen + take > pcmBuf.length) {
        let nextCap = pcmBuf.length * 2;
        while (nextCap < pcmLen + take) nextCap *= 2;
        nextCap = Math.min(nextCap, maxBytes);
        const grown = Buffer.allocUnsafe(nextCap);
        pcmBuf.copy(grown, 0, 0, pcmLen);
        pcmBuf = grown;
      }
      chunk.copy(pcmBuf, pcmLen, 0, take);
      pcmLen += take;
    };

    const probeController = new AbortController();
    const onMainAbort = (): void => probeController.abort();
    this.#controller.signal.addEventListener("abort", onMainAbort, { once: true });

    let probeInFlight: Promise<ProbeResult> | null = null;
    const asyncState: {
      probeResult: ProbeResult | null;
      smartResult: SmartTurnResult | null;
    } = {
      probeResult: null,
      smartResult: null,
    };
    let probeVoicedAtMs = -1;
    let probeLaunchVoicedAtMs = -1;
    let probeText = "";
    let specSeq = 0;
    let specVoicedAtMs = -1;
    let specLive = false;
    let specCount = 0;

    let smartProb = -1;
    let smartProbAtMs = -1;
    let smartBusy = false;

    let speechAtMs = 0;
    let lastTickMs = 0;
    let pollDue = false;

    const pollTimer = setInterval(() => {
      pollDue = true;
      this.#wake();
    }, ENDPOINT_FRAME_MS);
    pollTimer.unref();

    const launchProbe = (n: number, atMs: number, voicedAtMs: number): void => {
      const clip = Buffer.from(pcmBuf.subarray(0, n));
      probeLaunchVoicedAtMs = voicedAtMs;
      const p: Promise<ProbeResult> = this.#transcribe(clip, probeController.signal).then(
        (text): ProbeResult => ({ atMs, voicedAtMs, n, text, err: null }),
        (err): ProbeResult => ({ atMs, voicedAtMs, n, text: "", err }),
      );
      probeInFlight = p;
      void p.then((res) => {
        if (probeInFlight === p) {
          probeInFlight = null;
          asyncState.probeResult = res;
          this.#wake();
        }
      });
    };

    const maybeLaunchQuietProbe = (atMs: number): void => {
      if (probeInFlight !== null || pcmLen === 0 || !policy.voiced || policy.inVoice) {
        return;
      }
      if (atMs - policy.lastVoicedAtMs < ENDPOINT_SPEC_QUIET_MS) {
        return;
      }
      if (probeVoicedAtMs >= policy.lastVoicedAtMs || probeLaunchVoicedAtMs >= policy.lastVoicedAtMs) {
        return;
      }
      launchProbe(pcmLen, atMs, policy.lastVoicedAtMs);
    };

    const requestSmartTurn = (): void => {
      if (smartBusy) return;
      const reqAtMs = policy.lastVoicedAtMs;
      const td = this.#host.turnDetector();
      if (td === undefined || pcmLen < SMART_TURN_MIN_BYTES) {
        smartProbAtMs = reqAtMs;
        smartProb = -1;
        return;
      }
      const start = Math.max(0, pcmLen - SMART_TURN_WINDOW_BYTES);
      const tail = Buffer.from(pcmBuf.subarray(start, pcmLen));
      smartBusy = true;
      void td.predictPcm16(tail).then(
        (prob) => {
          if (this.#controller.signal.aborted) return;
          asyncState.smartResult = { atMs: reqAtMs, prob };
          this.#wake();
        },
        () => {
          if (this.#controller.signal.aborted) return;
          asyncState.smartResult = { atMs: reqAtMs, prob: -1 };
          this.#wake();
        },
      );
    };

    const classify = (atMs: number): ReturnType<EndpointPolicy["classify"]> => {
      if (policy.voiced && !policy.inVoice) {
        const silenceMs = atMs - policy.lastVoicedAtMs;
        if (silenceMs >= ENDPOINT_SPEC_QUIET_MS && smartProbAtMs !== policy.lastVoicedAtMs) {
          requestSmartTurn();
        }
      }
      const prob = smartProbAtMs === policy.lastVoicedAtMs ? smartProb : -1;
      return policy.classify(atMs, ENDPOINT_CAP_MS, this.#limitMs, prob);
    };

    const commitCapture = async (): Promise<void> => {
      closeVad();
      const reuse = probeText !== "" && policy.voiced && probeVoicedAtMs === policy.lastVoicedAtMs;
      let inFlight: Promise<ProbeResult> | null = null;
      if (!reuse && probeInFlight !== null && policy.voiced && probeLaunchVoicedAtMs === policy.lastVoicedAtMs) {
        inFlight = probeInFlight;
      } else {
        probeController.abort();
      }
      await this.#commit(
        pcmBuf.subarray(0, pcmLen),
        policy.voiced,
        probeText,
        reuse,
        inFlight,
        speechAtMs,
        specSeq,
        specCount,
      );
    };

    const finishIfStopped = async (atMs: number): Promise<boolean> => {
      const d = classify(atMs);
      if (!decisionStops(d)) return false;
      if (decisionDiscards(d)) {
        this.stopBoard();
        this.#releaseActive();
        this.#emitCancel(specSeq, "noise");
      } else {
        await commitCapture();
      }
      return true;
    };

    try {
      while (true) {
        if (this.#controller.signal.aborted) {
          if (this.#cancelReason === "user") {
            this.stopBoard();
            this.#releaseActive();
            this.#emitCancel(specSeq, "user");
          }
          return;
        }

        if (this.#cancelReason !== null) {
          const reason = this.#cancelReason;
          if (reason === "user") {
            this.stopBoard();
            this.#releaseActive();
            this.#emitCancel(specSeq, "user");
            return;
          }
          if (reason === "supersede") {
            return;
          }
          await commitCapture();
          return;
        }

        if (asyncState.smartResult !== null) {
          const res = asyncState.smartResult;
          asyncState.smartResult = null;
          smartBusy = false;
          smartProbAtMs = res.atMs;
          smartProb = res.prob;
          if (this.#packets.length === 0) {
            const clockMs = pcmDurationMs(pcmLen);
            const atMs = lastTickMs > 0 ? clockMs + Math.max(0, Date.now() - lastTickMs) : clockMs;
            if (await finishIfStopped(atMs)) return;
          }
          continue;
        }

        if (asyncState.probeResult !== null) {
          const res = asyncState.probeResult;
          asyncState.probeResult = null;
          if (res.err === null && res.text !== "") {
            probeVoicedAtMs = res.voicedAtMs;
            probeText = res.text;
            policy.observeProgress(res.text);
            const atMs = Math.max(pcmDurationMs(pcmLen), res.atMs);
            if (
              !specLive &&
              !isFillerTranscript(res.text) &&
              policy.voiced &&
              !policy.inVoice &&
              res.voicedAtMs === policy.lastVoicedAtMs &&
              atMs - policy.lastVoicedAtMs >= ENDPOINT_SPEC_QUIET_MS
            ) {
              specSeq = this.#host.nextTurn();
              specVoicedAtMs = policy.lastVoicedAtMs;
              specLive = true;
              specCount++;
              this.#host.emit("turn.speculate", {
                terminal_id: this.#host.id,
                seq: specSeq,
                transcript: res.text,
                speech_at_ms: speechAtMs,
              });
            }
          }
          continue;
        }

        if (this.#packets.length > 0) {
          const pkt = this.#packets.shift()!;
          appendPcm(pkt.pcm);
          while (scan + ENDPOINT_FRAME_BYTES <= pcmLen) {
            const frame = pcmBuf.subarray(scan, scan + ENDPOINT_FRAME_BYTES);
            scan += ENDPOINT_FRAME_BYTES;
            const speech = await vad.detect(frame);
            if (this.#controller.signal.aborted || this.#cancelReason !== null) {
              break;
            }
            policy.observeEnergy(pcmDurationMs(scan), speech, frameRms(frame));
          }
          if (this.#controller.signal.aborted || this.#cancelReason !== null) {
            continue;
          }
          if (speechAtMs === 0 && policy.inVoice) {
            speechAtMs = pkt.atMs;
          }
          const atMs = pcmDurationMs(pcmLen);
          maybeLaunchQuietProbe(atMs);
          if (specLive && policy.inVoice && policy.lastVoicedAtMs > specVoicedAtMs) {
            this.#emitCancel(specSeq, "speech");
            specLive = false;
          }
          if (await finishIfStopped(atMs)) return;
          lastTickMs = pkt.atMs;
          continue;
        }

        if (pollDue) {
          pollDue = false;
          const now = Date.now();
          if (lastTickMs === 0) lastTickMs = now;
          const atMs = pcmDurationMs(pcmLen) + Math.max(0, now - lastTickMs);
          if (policy.inVoice && atMs - policy.lastVoicedAtMs >= ENDPOINT_FRAME_MS) {
            policy.inVoice = false;
          }
          maybeLaunchQuietProbe(atMs);
          if (await finishIfStopped(atMs)) return;
          continue;
        }

        await this.#waitEvent();
      }
    } finally {
      clearInterval(pollTimer);
      this.#controller.signal.removeEventListener("abort", onMainAbort);
      probeController.abort();
      closeVad();
    }
  }

  async #commit(
    pcm: Buffer,
    voiced: boolean,
    cached: string,
    reuse: boolean,
    inFlight: Promise<ProbeResult> | null,
    speechAtMs: number,
    specSeq: number,
    specCount: number,
  ): Promise<void> {
    // Stop board recording immediately so I2S closes and MsgRecEnd travels in parallel with STT.
    this.stopBoard();

    let text = cached;
    let sttMs = 0;
    if (!reuse || text === "") {
      const start = Date.now();
      if (inFlight !== null) {
        const res = await this.#awaitWithAbort(inFlight);
        if (res !== null && res.err === null && res.text !== "") {
          text = res.text;
        }
      }
      if (text === "" && !this.#controller.signal.aborted) {
        const clip = isAllZero(pcm) ? Buffer.alloc(0) : Buffer.from(pcm);
        try {
          text = await this.#transcribe(clip, this.#controller.signal);
        } catch (err) {
          if (!this.#controller.signal.aborted) {
            const msg = err instanceof Error ? err.message : String(err);
            this.#host.log(`stt.error terminal=${this.#host.id} err=${msg}`);
          }
          text = "";
        }
      }
      sttMs = Date.now() - start;
    }

    if (this.#controller.signal.aborted) {
      if (this.#cancelReason === "user") {
        this.#releaseActive();
        this.#emitCancel(specSeq, "user");
      }
      return;
    }

    const audioMs = Math.round(pcmDurationMs(pcm.length));
    const { peak, rms } = pcmPeakRms(pcm);
    if (isFillerTranscript(text)) {
      this.#host.log(
        `turn.not_caught terminal=${this.#host.id} audio_ms=${audioMs} voiced=${voiced} peak=${peak} rms=${Math.round(rms)} stt_ms=${sttMs} text=${JSON.stringify(text)}`,
      );
      this.#releaseActive();
      this.#host.emit("turn.not_caught", { terminal_id: this.#host.id });
      return;
    }

    // Ensure the board has finished closing its recording session before the
    // caller can react to turn.commit with an immediate TTSOp.Start.
    await this.#host.awaitBoardRecEnd();
    if (this.#controller.signal.aborted) {
      if (this.#cancelReason === "user") {
        this.#releaseActive();
        this.#emitCancel(specSeq, "user");
      }
      return;
    }

    const seq = specSeq !== 0 ? specSeq : this.#host.nextTurn();
    this.#host.log(
      `turn.commit terminal=${this.#host.id} audio_ms=${audioMs} voiced=${voiced} peak=${peak} rms=${Math.round(rms)} spec=${specCount} stt_ms=${sttMs}`,
    );
    this.#releaseActive();
    this.#host.emit("turn.commit", {
      terminal_id: this.#host.id,
      seq,
      transcript: text,
      speech_at_ms: speechAtMs,
      audio_ms: audioMs,
    });
  }

  async #awaitWithAbort<T>(promise: Promise<T>): Promise<T | null> {
    if (this.#controller.signal.aborted) return null;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<null>((resolve) => {
          onAbort = () => resolve(null);
          this.#controller.signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort !== undefined) {
        this.#controller.signal.removeEventListener("abort", onAbort);
      }
    }
  }

  async #runDevice(opts: DeviceCaptureOptions): Promise<void> {
    const chunks: Buffer[] = [];
    const startMs = Date.now();
    const limitMs = Math.max(1, opts.seconds) * 1000;
    let deadlineReached = false;

    const deadlineTimer = setTimeout(() => {
      deadlineReached = true;
      this.#wake();
    }, limitMs);
    deadlineTimer.unref();

    const progressTimer = setInterval(() => {
      const remaining = Math.max(0, opts.seconds - Math.floor((Date.now() - startMs) / 1000));
      this.#host.emit("capture.progress", {
        terminal_id: this.#host.id,
        capture_id: opts.captureId,
        remaining_s: remaining,
      });
    }, 1000);
    progressTimer.unref();

    this.#host.emit("capture.progress", {
      terminal_id: this.#host.id,
      capture_id: opts.captureId,
      remaining_s: opts.seconds,
    });

    try {
      while (true) {
        if (this.#cancelReason === "supersede") {
          return;
        }
        if (this.#controller.signal.aborted || this.#cancelReason !== null || deadlineReached) {
          break;
        }
        if (this.#packets.length > 0) {
          const pkt = this.#packets.shift()!;
          chunks.push(pkt.pcm);
          if (Date.now() - startMs >= limitMs) {
            break;
          }
          continue;
        }
        await this.#waitEvent();
      }
    } finally {
      clearTimeout(deadlineTimer);
      clearInterval(progressTimer);
    }

    if ((this.#cancelReason as CancelReason | null) === "supersede") {
      return;
    }

    this.stopBoard();
    const pcm = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
    let errMsg: string | undefined;
    try {
      await writeWavAtomic(opts.outPath, pcm);
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    this.#releaseActive();
    this.#host.emit("capture.done", {
      terminal_id: this.#host.id,
      capture_id: opts.captureId,
      path: opts.outPath,
      seconds: pcmDurationMs(pcm.length) / 1000,
      ...(errMsg !== undefined ? { error: errMsg } : {}),
    });
  }
}
