// Local ONNX inference engines for Silero VAD v6.3 and Smart Turn v3.2.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import * as ort from "onnxruntime-node";
import { SAMPLE_RATE, SILERO_WINDOW } from "./dsp.ts";
import type { TurnDetector, VAD } from "./types.ts";

export const SILERO_MODEL = "silero_vad_v6.3.onnx";
export const SILERO_SHA256 =
  "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31";

export const SMART_TURN_MODEL = "smart-turn-v3.2-gpu.onnx";
export const SMART_TURN_SHA256 =
  "ab8dc64b88713f90b571c15b714bd1330e6c883cad8763dacf65c9376dc539be";

/** Verifies a model file exists and matches its pinned SHA-256 hex digest. */
export async function verifyFileSha256(
  filePath: string,
  expectedHex: string,
  missingMsg: string,
  mismatchMsg: string,
): Promise<void> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(filePath, "r");
  } catch {
    throw new Error(missingMsg);
  }
  try {
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(65536);
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
    const actual = hash.digest("hex");
    if (actual !== expectedHex.toLowerCase()) {
      throw new Error(mismatchMsg);
    }
  } catch (err) {
    if (err instanceof Error && err.message === mismatchMsg) {
      throw err;
    }
    throw new Error(mismatchMsg);
  } finally {
    await handle.close();
  }
}

// ---- Silero VAD v6.3 -------------------------------------------------------

const SILERO_CONTEXT = 64;
const SILERO_INPUT_LEN = SILERO_CONTEXT + SILERO_WINDOW; // 576
const SILERO_STATE_LEN = 2 * 1 * 128; // [2, 1, 128]
const SILERO_THRESHOLD = 0.5;
const SILERO_MIN_SPEECH_WINDOWS = 4; // >= 120 ms (4 * 32 ms = 128 ms)
const SILERO_MIN_SILENCE_WINDOWS = 10; // >= 320 ms (10 * 32 ms = 320 ms)
const SILERO_MAX_SPEECH_WINDOWS = Math.floor(60000 / 32); // 60 s (1875 windows)

/**
 * Shared Silero VAD v6.3 ONNX runtime session. Each capture creates a lightweight
 * stateful detector via createDetector(); inference calls serialize safely over a
 * promise queue so concurrent captures never corrupt ORT state.
 */
export class SileroVADEngine {
  private readonly session: ort.InferenceSession;
  private readonly srTensor: ort.Tensor;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  private constructor(session: ort.InferenceSession) {
    this.session = session;
    this.srTensor = new ort.Tensor("int64", BigInt64Array.from([BigInt(SAMPLE_RATE)]), []);
  }

  static async open(modelPath: string): Promise<SileroVADEngine> {
    await verifyFileSha256(
      modelPath,
      SILERO_SHA256,
      "cannot read Silero v6.3 model; run scripts/setup-host.sh",
      "Silero model does not match the pinned Silero v6.3 ONNX",
    );
    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ["cpu"],
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      graphOptimizationLevel: "all",
    });
    return new SileroVADEngine(session);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Runs a single 576-sample (64 context + 512 window) step, updating state in place. */
  inferWindow(input576: Float32Array, state: Float32Array): Promise<number> {
    return this.enqueue(async () => {
      if (this.closed) return 0;
      const inputTensor = new ort.Tensor("float32", input576, [1, SILERO_INPUT_LEN]);
      const stateTensor = new ort.Tensor("float32", state, [2, 1, 128]);
      let outTensor: ort.Tensor | undefined;
      let stateNTensor: ort.Tensor | undefined;
      try {
        const outputs = await this.session.run({
          input: inputTensor,
          state: stateTensor,
          sr: this.srTensor,
        });
        outTensor = outputs["output"];
        stateNTensor = outputs["stateN"];
        if (!outTensor || !stateNTensor) {
          throw new Error("silero_vad_v6.3 missing output or stateN tensor");
        }
        const prob = (outTensor.data as Float32Array)[0] ?? 0;
        state.set(stateNTensor.data as Float32Array);
        return prob;
      } finally {
        outTensor?.dispose();
        stateNTensor?.dispose();
        inputTensor.dispose();
        stateTensor.dispose();
      }
    });
  }

  createDetector(): VAD {
    return new SileroDetector(this);
  }

  async close(): Promise<void> {
    await this.enqueue(async () => {
      if (this.closed) return;
      this.closed = true;
      this.srTensor.dispose();
      await this.session.release();
    });
  }
}

class SileroDetector implements VAD {
  private readonly engine: SileroVADEngine;
  private readonly context = new Float32Array(SILERO_CONTEXT);
  private readonly state = new Float32Array(SILERO_STATE_LEN);
  private readonly window = new Float32Array(SILERO_WINDOW);
  private windowPos = 0;
  private voiced = false;
  private speechWindows = 0;
  private silenceWindows = 0;
  private segmentWindows = 0;
  private closed = false;

  constructor(engine: SileroVADEngine) {
    this.engine = engine;
  }

  async detect(pcm16: Buffer): Promise<boolean> {
    if (this.closed) return false;
    for (let i = 0; i + 1 < pcm16.length; i += 2) {
      this.window[this.windowPos] = pcm16.readInt16LE(i) / 32768;
      this.windowPos++;
      if (this.windowPos === SILERO_WINDOW) {
        const input576 = new Float32Array(SILERO_INPUT_LEN);
        input576.set(this.context, 0);
        input576.set(this.window, SILERO_CONTEXT);
        this.context.set(this.window.subarray(SILERO_WINDOW - SILERO_CONTEXT));
        this.windowPos = 0;

        const prob = await this.engine.inferWindow(input576, this.state);
        if (this.closed) return false;
        this.stepHysteresis(prob >= SILERO_THRESHOLD);
      }
    }
    return this.voiced;
  }

  private stepHysteresis(isSpeech: boolean): void {
    if (!this.voiced) {
      if (isSpeech) {
        this.speechWindows++;
        if (this.speechWindows >= SILERO_MIN_SPEECH_WINDOWS) {
          this.voiced = true;
          this.silenceWindows = 0;
          this.segmentWindows = this.speechWindows;
        }
      } else {
        this.speechWindows = 0;
      }
      return;
    }

    this.segmentWindows++;
    if (isSpeech) {
      this.silenceWindows = 0;
    } else {
      this.silenceWindows++;
      if (this.silenceWindows >= SILERO_MIN_SILENCE_WINDOWS) {
        this.voiced = false;
        this.speechWindows = 0;
        this.silenceWindows = 0;
        this.segmentWindows = 0;
        return;
      }
    }
    if (this.segmentWindows >= SILERO_MAX_SPEECH_WINDOWS) {
      this.voiced = false;
      this.speechWindows = 0;
      this.silenceWindows = 0;
      this.segmentWindows = 0;
    }
  }

  close(): void {
    this.closed = true;
    this.voiced = false;
    this.windowPos = 0;
    this.speechWindows = 0;
    this.silenceWindows = 0;
    this.segmentWindows = 0;
    this.context.fill(0);
    this.state.fill(0);
  }
}

// ---- Smart Turn v3.2 & Whisper 80x800 log-mel extractor --------------------

const SMART_TURN_SAMPLE_RATE = 16000;
const SMART_TURN_SECONDS = 8;
const SMART_TURN_SAMPLES = SMART_TURN_SAMPLE_RATE * SMART_TURN_SECONDS; // 128000
const SMART_TURN_NFFT = 400;
const SMART_TURN_HOP = 160;
const SMART_TURN_BINS = SMART_TURN_NFFT / 2 + 1; // 201
const SMART_TURN_MELS = 80;
const SMART_TURN_FRAMES = SMART_TURN_SAMPLES / SMART_TURN_HOP; // 800
const SMART_TURN_PAD = SMART_TURN_NFFT / 2; // 200

interface WhisperMelTables {
  readonly hann: Float64Array;
  readonly melBank: Float64Array;
  readonly tw400Re: Float64Array;
  readonly tw400Im: Float64Array;
  readonly tw25Re: Float64Array;
  readonly tw25Im: Float64Array;
}

const FFT16_PERM = new Int32Array([0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15]);
const FFT16_TW_RE = new Float64Array(15);
const FFT16_TW_IM = new Float64Array(15);
for (let size = 2; size <= 16; size <<= 1) {
  const half = size >> 1;
  const step = (-2.0 * Math.PI) / size;
  for (let k = 0; k < half; k++) {
    const ang = step * k;
    FFT16_TW_RE[half - 1 + k] = Math.cos(ang);
    FFT16_TW_IM[half - 1 + k] = Math.sin(ang);
  }
}

function hzToMelSlaney(hz: number): number {
  const minLogHz = 1000.0;
  const minLogMel = 15.0; // 1000 * 3 / 200
  const logStep = 0.06875177742094912; // ln(6.4) / 27
  if (hz >= minLogHz) {
    return minLogMel + Math.log(hz / minLogHz) / logStep;
  }
  return (3.0 * hz) / 200.0;
}

function melToHzSlaney(mel: number): number {
  const minLogHz = 1000.0;
  const minLogMel = 15.0;
  const logStep = 0.06875177742094912;
  if (mel >= minLogMel) {
    return minLogHz * Math.exp(logStep * (mel - minLogMel));
  }
  return (200.0 * mel) / 3.0;
}

function buildSlaneyMelBank(
  nMels: number,
  nFFT: number,
  sampleRate: number,
  fMin: number,
  fMax: number,
): Float64Array {
  const nBins = nFFT / 2 + 1;
  const out = new Float64Array(nMels * nBins);
  const melMin = hzToMelSlaney(fMin);
  const melMax = hzToMelSlaney(fMax);
  const pts = new Float64Array(nMels + 2);
  for (let i = 0; i < pts.length; i++) {
    const m = melMin + ((melMax - melMin) * i) / (nMels + 1);
    pts[i] = melToHzSlaney(m);
  }
  const fftFreqs = new Float64Array(nBins);
  for (let i = 0; i < nBins; i++) {
    fftFreqs[i] = (i * sampleRate) / nFFT;
  }
  for (let m = 0; m < nMels; m++) {
    const fLeft = pts[m]!;
    const fCenter = pts[m + 1]!;
    const fRight = pts[m + 2]!;
    const enorm = 2.0 / (fRight - fLeft);
    const rowBase = m * nBins;
    for (let k = 0; k < nBins; k++) {
      const f = fftFreqs[k]!;
      let w = 0;
      if (f >= fLeft && f <= fCenter) {
        w = (f - fLeft) / (fCenter - fLeft);
      } else if (f > fCenter && f <= fRight) {
        w = (fRight - f) / (fRight - fCenter);
      }
      if (w > 0) {
        out[rowBase + k] = w * enorm;
      }
    }
  }
  return out;
}

let cachedMelTables: WhisperMelTables | null = null;

function getWhisperMelTables(): WhisperMelTables {
  if (cachedMelTables !== null) return cachedMelTables;
  const hann = new Float64Array(SMART_TURN_NFFT);
  for (let i = 0; i < SMART_TURN_NFFT; i++) {
    hann[i] = 0.5 * (1.0 - Math.cos((2.0 * Math.PI * i) / SMART_TURN_NFFT));
  }
  const melBank = buildSlaneyMelBank(
    SMART_TURN_MELS,
    SMART_TURN_NFFT,
    SMART_TURN_SAMPLE_RATE,
    0,
    8000,
  );
  const tw400Re = new Float64Array(SMART_TURN_NFFT);
  const tw400Im = new Float64Array(SMART_TURN_NFFT);
  for (let k = 0; k < SMART_TURN_NFFT; k++) {
    const ang = (-2.0 * Math.PI * k) / SMART_TURN_NFFT;
    tw400Re[k] = Math.cos(ang);
    tw400Im[k] = Math.sin(ang);
  }
  const tw25Re = new Float64Array(25 * 25);
  const tw25Im = new Float64Array(25 * 25);
  for (let k = 0; k < 25; k++) {
    for (let n = 0; n < 25; n++) {
      const ang = (-2.0 * Math.PI * k * n) / 25.0;
      tw25Re[k * 25 + n] = Math.cos(ang);
      tw25Im[k * 25 + n] = Math.sin(ang);
    }
  }
  cachedMelTables = { hann, melBank, tw400Re, tw400Im, tw25Re, tw25Im };
  return cachedMelTables;
}

class WhisperMelExtractor {
  private readonly wave = new Float64Array(SMART_TURN_SAMPLES);
  private readonly padded = new Float64Array(SMART_TURN_SAMPLES + 2 * SMART_TURN_PAD);
  private readonly frame = new Float64Array(SMART_TURN_NFFT);
  private readonly power = new Float64Array(SMART_TURN_BINS);
  private readonly fft16Re = new Float64Array(16);
  private readonly fft16Im = new Float64Array(16);
  private readonly tmp16Re = new Float64Array(16);
  private readonly tmp16Im = new Float64Array(16);
  private readonly gridRe = new Float64Array(25 * 16);
  private readonly gridIm = new Float64Array(25 * 16);

  extractPcm16(pcm: Buffer, out: Float32Array): void {
    const totalSamples = pcm.length >> 1;
    const startSample = Math.max(0, totalSamples - SMART_TURN_SAMPLES);
    const nAvail = totalSamples - startSample;
    const padSamples = SMART_TURN_SAMPLES - nAvail;

    const wave = this.wave;
    if (padSamples > 0) {
      wave.fill(0, 0, padSamples);
    }
    for (let i = 0; i < nAvail; i++) {
      wave[padSamples + i] = pcm.readInt16LE((startSample + i) * 2) / 32768.0;
    }

    // Zero-mean, unit-variance normalization across the 128000-sample window
    // (matches WhisperFeatureExtractor(..., do_normalize=True)).
    let sum = 0;
    for (let i = 0; i < SMART_TURN_SAMPLES; i++) {
      sum += wave[i]!;
    }
    const mean = sum / SMART_TURN_SAMPLES;
    let sq = 0;
    for (let i = 0; i < SMART_TURN_SAMPLES; i++) {
      const d = wave[i]! - mean;
      sq += d * d;
    }
    const invStd = 1.0 / Math.sqrt(sq / SMART_TURN_SAMPLES + 1e-7);
    for (let i = 0; i < SMART_TURN_SAMPLES; i++) {
      wave[i] = (wave[i]! - mean) * invStd;
    }

    // Reflect-pad 200 samples on each side (center=True STFT).
    const padded = this.padded;
    padded.set(wave, SMART_TURN_PAD);
    for (let i = 0; i < SMART_TURN_PAD; i++) {
      padded[SMART_TURN_PAD - 1 - i] = wave[i + 1]!;
      padded[SMART_TURN_PAD + SMART_TURN_SAMPLES + i] = wave[SMART_TURN_SAMPLES - 2 - i]!;
    }

    const tbl = getWhisperMelTables();
    const hann = tbl.hann;
    const melBank = tbl.melBank;
    const frame = this.frame;
    const power = this.power;
    let maxLog = -Number.MAX_VALUE;

    for (let t = 0; t < SMART_TURN_FRAMES; t++) {
      const start = t * SMART_TURN_HOP;
      for (let i = 0; i < SMART_TURN_NFFT; i++) {
        frame[i] = padded[start + i]! * hann[i]!;
      }
      this.fft400Power(tbl);
      for (let mel = 0; mel < SMART_TURN_MELS; mel++) {
        const rowBase = mel * SMART_TURN_BINS;
        let energy = 0;
        for (let k = 0; k < SMART_TURN_BINS; k++) {
          energy += melBank[rowBase + k]! * power[k]!;
        }
        if (energy < 1e-10) {
          energy = 1e-10;
        }
        const lg = Math.log10(energy);
        if (lg > maxLog) {
          maxLog = lg;
        }
        out[mel * SMART_TURN_FRAMES + t] = lg;
      }
    }

    const floor = Math.fround(maxLog - 8.0);
    for (let i = 0; i < out.length; i++) {
      let v = out[i]!;
      if (v < floor) v = floor;
      out[i] = (v + 4.0) * 0.25;
    }
  }

  /** Computes |DFT(frame)|^2 for bins 0..200 using 16x25 Cooley-Tukey FFT. */
  private fft400Power(tbl: WhisperMelTables): void {
    const frame = this.frame;
    const fft16Re = this.fft16Re;
    const fft16Im = this.fft16Im;
    const gridRe = this.gridRe;
    const gridIm = this.gridIm;
    const tw400Re = tbl.tw400Re;
    const tw400Im = tbl.tw400Im;
    const tw25Re = tbl.tw25Re;
    const tw25Im = tbl.tw25Im;
    const power = this.power;

    for (let n2 = 0; n2 < 25; n2++) {
      for (let n1 = 0; n1 < 16; n1++) {
        fft16Re[n1] = frame[25 * n1 + n2]!;
        fft16Im[n1] = 0;
      }
      this.fft16InPlace();
      const gBase = n2 * 16;
      for (let k1 = 0; k1 < 16; k1++) {
        const twIdx = (k1 * n2) % 400;
        const ar = fft16Re[k1]!;
        const ai = fft16Im[k1]!;
        const tr = tw400Re[twIdx]!;
        const ti = tw400Im[twIdx]!;
        gridRe[gBase + k1] = ar * tr - ai * ti;
        gridIm[gBase + k1] = ar * ti + ai * tr;
      }
    }

    for (let k1 = 0; k1 < 16; k1++) {
      for (let k2 = 0; k2 < 25; k2++) {
        const k = k1 + 16 * k2;
        if (k >= SMART_TURN_BINS) continue;
        let accRe = 0;
        let accIm = 0;
        const twBase = k2 * 25;
        for (let n2 = 0; n2 < 25; n2++) {
          const gIdx = n2 * 16 + k1;
          const gr = gridRe[gIdx]!;
          const gi = gridIm[gIdx]!;
          const tr = tw25Re[twBase + n2]!;
          const ti = tw25Im[twBase + n2]!;
          accRe += gr * tr - gi * ti;
          accIm += gr * ti + gi * tr;
        }
        power[k] = accRe * accRe + accIm * accIm;
      }
    }
  }

  private fft16InPlace(): void {
    const xRe = this.fft16Re;
    const xIm = this.fft16Im;
    const tmpRe = this.tmp16Re;
    const tmpIm = this.tmp16Im;

    for (let i = 0; i < 16; i++) {
      const p = FFT16_PERM[i]!;
      tmpRe[i] = xRe[p]!;
      tmpIm[i] = xIm[p]!;
    }
    xRe.set(tmpRe);
    xIm.set(tmpIm);

    for (let size = 2; size <= 16; size <<= 1) {
      const half = size >> 1;
      const base = half - 1;
      for (let start = 0; start < 16; start += size) {
        for (let k = 0; k < half; k++) {
          const wr = FFT16_TW_RE[base + k]!;
          const wi = FFT16_TW_IM[base + k]!;
          const idx2 = start + k + half;
          const xr = xRe[idx2]!;
          const xi = xIm[idx2]!;
          const tr = wr * xr - wi * xi;
          const ti = wr * xi + wi * xr;
          const idx1 = start + k;
          const ur = xRe[idx1]!;
          const ui = xIm[idx1]!;
          xRe[idx1] = ur + tr;
          xIm[idx1] = ui + ti;
          xRe[idx2] = ur - tr;
          xIm[idx2] = ui - ti;
        }
      }
    }
  }
}

/**
 * Smart Turn v3.2 semantic end-of-turn detector over ONNX Runtime.
 * Extracts exact 80x800 Whisper log-mel features and returns the model's
 * sigmoided completion probability directly from logits[0].
 */
export class SmartTurnEngine implements TurnDetector {
  private readonly session: ort.InferenceSession;
  private readonly inName: string;
  private readonly outName: string;
  private readonly extractor = new WhisperMelExtractor();
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  private constructor(session: ort.InferenceSession, inName: string, outName: string) {
    this.session = session;
    this.inName = inName;
    this.outName = outName;
  }

  static async open(modelPath: string, threads?: number): Promise<SmartTurnEngine> {
    await verifyFileSha256(
      modelPath,
      SMART_TURN_SHA256,
      "cannot read Smart Turn v3.2 model; run scripts/setup-host.sh",
      "Smart Turn model does not match the pinned smart-turn-v3.2-gpu.onnx",
    );
    const intraOpNumThreads =
      threads !== undefined && threads > 0
        ? threads
        : Math.max(1, Math.min(4, os.availableParallelism()));
    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ["cpu"],
      intraOpNumThreads,
      interOpNumThreads: 1,
      graphOptimizationLevel: "all",
    });
    const inName = session.inputNames[0];
    const outName = session.outputNames[0];
    if (!inName || !outName) {
      await session.release();
      throw new Error("smart-turn model has no inputs or outputs");
    }
    return new SmartTurnEngine(session, inName, outName);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  predictPcm16(pcm: Buffer): Promise<number> {
    if (this.closed) {
      return Promise.reject(new Error("smart-turn closed"));
    }
    const features = new Float32Array(SMART_TURN_MELS * SMART_TURN_FRAMES);
    this.extractor.extractPcm16(pcm, features);

    return this.enqueue(async () => {
      if (this.closed) {
        throw new Error("smart-turn closed");
      }
      const inTensor = new ort.Tensor("float32", features, [
        1,
        SMART_TURN_MELS,
        SMART_TURN_FRAMES,
      ]);
      let outTensor: ort.Tensor | undefined;
      try {
        const res = await this.session.run({ [this.inName]: inTensor });
        outTensor = res[this.outName];
        if (!outTensor) {
          throw new Error(`smart-turn missing output tensor "${this.outName}"`);
        }
        return (outTensor.data as Float32Array)[0] ?? 0;
      } finally {
        outTensor?.dispose();
        inTensor.dispose();
      }
    });
  }

  async close(): Promise<void> {
    await this.enqueue(async () => {
      if (this.closed) return;
      this.closed = true;
      await this.session.release();
    });
  }
}
