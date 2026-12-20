// Edge audio DSP: polyphase Blackman-windowed sinc resampling, WAV encoding/decoding,
// STT loudness normalization, room noise-floor gating, and turn endpoint policy.

import fs from "node:fs";
import type { VAD } from "./types.ts";

export const SAMPLE_RATE = 16000;
export const ENDPOINT_FRAME_MS = 20;
export const ENDPOINT_FRAME_BYTES = 640; // SAMPLE_RATE / 50 * 2
export const SILERO_WINDOW = 512;
export const ENDPOINT_LIMIT_MS = 60000;
export const ENDPOINT_IDLE_MS = 6000;
export const ENDPOINT_QUIET_MS = 400;
export const ENDPOINT_SPEC_QUIET_MS = 180;
export const ENDPOINT_CAP_MS = 1200;
export const ENDPOINT_HESITATION_CAP_MS = 2200;
export const ENDPOINT_MONOLOGUE_MS = 20000;
export const VAD_TAIL_MS = 320;
export const SMART_TURN_THRESHOLD = 0.90;
export const SMART_TURN_HESITATION_THRESHOLD = 0.25;

const MAX_PCM_BYTES = 4 << 20;
const MAX_WAV_FILE_BYTES = 64 << 20;

const SINC_RADIUS = 24;
const SINC_TAPS = 2 * SINC_RADIUS + 1;
const SINC_PHASES = 256;

const PCM_KNEE = 0.85;
const PCM_HEADROOM = 0.98 - PCM_KNEE; // 0.13

const STT_NORM_TARGET_RMS = 3000.0; // ~-20 dBFS speech target so low-gain MEMS mics clear Hex's VAD
const STT_NORM_MAX_GAIN = 512.0;
const STT_NORM_KNEE = 27850.0; // linear up to ~-1.4 dBFS; soft-clips stray tap spikes above

const SPEECH_ENERGY_RATIO = 0.12;
const GATE_MARGIN = 5.0;
const GATE_CALIB_FRAMES = 50;

/** IEEE-754 round-half-to-even, matching Go math.RoundToEven. */
export function roundToEven(x: number): number {
  if (!Number.isFinite(x)) return 0;
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** Round-half-away-from-zero, matching Go math.Round. */
function roundHalfAway(x: number): number {
  return x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5);
}

/**
 * Converts one float sample at unity (1.0x) gain to soft-limited signed 16-bit PCM.
 * Both the batch and streaming resamplers use it so their output is byte-identical.
 */
function sampleToInt16(v: number): number {
  const mag0 = Math.abs(v);
  const mag =
    mag0 > PCM_KNEE
      ? PCM_KNEE + PCM_HEADROOM * Math.tanh((mag0 - PCM_KNEE) / PCM_HEADROOM)
      : mag0;
  const signed = v < 0 ? -mag : mag;
  const rounded = roundToEven(signed * 32767);
  if (rounded > 32767) return 32767;
  if (rounded < -32768) return -32768;
  return rounded;
}

const sincCache = new Map<number, Float32Array>();

function sincForRate(inRate: number): Float32Array {
  const cached = sincCache.get(inRate);
  if (cached !== undefined) return cached;

  const tbl = new Float32Array(SINC_PHASES * SINC_TAPS);
  let cutoff = (0.90 * SAMPLE_RATE) / inRate;
  if (cutoff > 0.98) cutoff = 0.98;

  const raw = new Float64Array(SINC_TAPS);
  for (let p = 0; p < SINC_PHASES; p++) {
    const frac = p / SINC_PHASES;
    let sum = 0;
    for (let i = 0; i < SINC_TAPS; i++) {
      const x = i - SINC_RADIUS - frac;
      const y = (Math.PI * x) / (SINC_RADIUS + 1);
      const window = 0.42 + 0.5 * Math.cos(y) + 0.08 * Math.cos(2 * y);
      const v = x === 0 ? cutoff : Math.sin(Math.PI * cutoff * x) / (Math.PI * x);
      const w = v * window;
      raw[i] = w;
      sum += w;
    }
    const base = p * SINC_TAPS;
    for (let i = 0; i < SINC_TAPS; i++) {
      tbl[base + i] = raw[i]! / sum;
    }
  }
  sincCache.set(inRate, tbl);
  return tbl;
}

function resampleCount(n: number, inRate: number): number {
  return Math.floor((n * SAMPLE_RATE + inRate - 1) / inRate);
}

/**
 * Polyphase Blackman-windowed sinc resampler converting high-rate float samples
 * (inRate >= 16000 Hz) to 16 kHz mono s16le PCM incrementally. Carrying filter
 * phase and input history across push() calls keeps streaming output byte-for-byte
 * identical to batch synthPcm().
 */
export class Resampler {
  private readonly rate: number;
  private readonly tbl: Float32Array | null;
  private histBuf: Float32Array;
  private histLen: number;
  private base: number;
  private nextOut: number;
  private consumed: number;
  private peakVal: number;
  private started: boolean;
  private done: boolean;

  constructor(inRate: number) {
    this.rate = inRate;
    this.tbl = inRate > SAMPLE_RATE ? sincForRate(inRate) : null;
    this.histBuf = new Float32Array(0);
    this.histLen = 0;
    this.base = 0;
    this.nextOut = 0;
    this.consumed = 0;
    this.peakVal = 0;
    this.started = false;
    this.done = false;
  }

  get peak(): number {
    return this.peakVal;
  }

  private ensureHistCapacity(needed: number): void {
    if (this.histBuf.length >= needed) return;
    let cap = this.histBuf.length > 0 ? this.histBuf.length : 256;
    while (cap < needed) cap *= 2;
    const next = new Float32Array(cap);
    if (this.histLen > 0) {
      next.set(this.histBuf.subarray(0, this.histLen), 0);
    }
    this.histBuf = next;
  }

  /** Emits 16 kHz s16le PCM for every output sample whose filter window is complete. */
  push(samples: Float32Array): Buffer {
    if (this.done || samples.length === 0) {
      return Buffer.alloc(0);
    }
    if (this.rate <= SAMPLE_RATE) {
      const out = Buffer.allocUnsafe(samples.length * 2);
      for (let i = 0; i < samples.length; i++) {
        const v = samples[i]!;
        this.peakVal = Math.max(this.peakVal, Math.abs(v));
        out.writeInt16LE(sampleToInt16(v), i * 2);
      }
      return out;
    }

    if (!this.started) {
      this.started = true;
      this.base = -SINC_RADIUS;
      this.ensureHistCapacity(SINC_RADIUS + samples.length);
      this.histBuf.fill(0, 0, SINC_RADIUS);
      this.histLen = SINC_RADIUS;
    } else {
      this.ensureHistCapacity(this.histLen + samples.length);
    }

    this.histBuf.set(samples, this.histLen);
    this.histLen += samples.length;
    this.consumed += samples.length;

    const out = this.resample();

    const keep = 2 * SINC_RADIUS + Math.floor(this.rate / SAMPLE_RATE) + 4;
    if (this.histLen > keep) {
      const cut = this.histLen - keep;
      this.histBuf.copyWithin(0, cut, this.histLen);
      this.histLen = keep;
      this.base += cut;
    }
    return out;
  }

  /** Pads trailing zeros to match batch synthesis and emits remaining samples. Idempotent. */
  flush(): Buffer {
    if (this.done) {
      return Buffer.alloc(0);
    }
    this.done = true;
    if (this.rate <= SAMPLE_RATE || !this.started) {
      return Buffer.alloc(0);
    }
    const tailPad = SINC_RADIUS + Math.floor(this.rate / SAMPLE_RATE) + 2;
    this.ensureHistCapacity(this.histLen + tailPad);
    this.histBuf.fill(0, this.histLen, this.histLen + tailPad);
    this.histLen += tailPad;
    return this.resample();
  }

  private resample(): Buffer {
    const tbl = this.tbl;
    if (this.rate <= SAMPLE_RATE || tbl === null) {
      return Buffer.alloc(0);
    }
    const count = resampleCount(this.consumed, this.rate);
    const maxOut = count - this.nextOut;
    if (maxOut <= 0) {
      return Buffer.alloc(0);
    }

    const out = Buffer.allocUnsafe(maxOut * 2);
    let written = 0;
    const hist = this.histBuf;
    const histLen = this.histLen;
    const rate = this.rate;
    const base = this.base;

    for (; this.nextOut < count; this.nextOut++) {
      const num = this.nextOut * rate;
      let center = Math.floor(num / SAMPLE_RATE);
      const rem = num - center * SAMPLE_RATE;
      let phase = Math.floor((rem * SINC_PHASES + SAMPLE_RATE / 2) / SAMPLE_RATE);
      if (phase >= SINC_PHASES) {
        center++;
        phase = 0;
      }
      const local = center - base;
      if (local < SINC_RADIUS || local + SINC_RADIUS >= histLen) {
        break;
      }
      let v = 0;
      const sampleStart = local - SINC_RADIUS;
      const weightStart = phase * SINC_TAPS;
      for (let j = 0; j < SINC_TAPS; j++) {
        v = Math.fround(v + Math.fround(hist[sampleStart + j]! * tbl[weightStart + j]!));
      }
      this.peakVal = Math.max(this.peakVal, Math.abs(v));
      out.writeInt16LE(sampleToInt16(v), written * 2);
      written++;
    }
    return written === maxOut ? out : out.subarray(0, written * 2);
  }
}

/** Batch-converts float samples at rate >= 16 kHz into soft-limited 16 kHz s16le PCM. */
export function synthPcm(samples: Float32Array, rate: number): Buffer {
  if (samples.length === 0 || rate < SAMPLE_RATE) {
    throw new Error("invalid synthesized audio");
  }
  const count = rate === SAMPLE_RATE ? samples.length : resampleCount(samples.length, rate);
  if (count > MAX_PCM_BYTES / 2) {
    throw new Error("invalid synthesized audio");
  }
  for (let i = 0; i < samples.length; i++) {
    if (!Number.isFinite(samples[i]!)) {
      throw new Error("invalid synthesized audio");
    }
  }
  const r = new Resampler(rate);
  const head = r.push(samples);
  const tail = r.flush();
  if (r.peak < 1e-5 || !Number.isFinite(r.peak)) {
    throw new Error("invalid synthesized audio");
  }
  if (tail.length === 0) return head;
  if (head.length === 0) return tail;
  return Buffer.concat([head, tail]);
}

/** Builds a 44-byte RIFF/WAVE header for 16-bit mono PCM. */
export function wavHeader(pcmBytes: number, sampleRate = SAMPLE_RATE): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE((36 + pcmBytes) >>> 0, 4);
  h.write("WAVEfmt ", 8, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate >>> 0, 24);
  h.writeUInt32LE((sampleRate * 2) >>> 0, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(pcmBytes >>> 0, 40);
  return h;
}

/** Wraps 16 kHz mono s16le PCM in a RIFF/WAVE container. */
export function encodeWav16(pcm: Buffer): Buffer {
  return Buffer.concat([wavHeader(pcm.length, SAMPLE_RATE), pcm]);
}

/**
 * Decodes a RIFF/WAVE regular file (<= 64 MiB) into 16 kHz mono s16le PCM.
 * Accepts 16-bit PCM at 16 kHz mono or stereo (downmixed to mono).
 */
export function readWavPcm(filePath: string): Buffer {
  const info = fs.statSync(filePath);
  if (!info.isFile()) {
    throw new Error("WAV path must be a regular file");
  }
  if (info.size > MAX_WAV_FILE_BYTES) {
    throw new Error("WAV file too large");
  }

  const fd = fs.openSync(filePath, "r");
  let raw: Buffer;
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(65536);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_WAV_FILE_BYTES) {
        throw new Error("WAV file too large");
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    raw = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }

  if (
    raw.length < 44 ||
    raw.toString("ascii", 0, 4) !== "RIFF" ||
    raw.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error("not a WAV file");
  }

  let channels = 0;
  let rate = 0;
  let data: Buffer | null = null;
  let foundFmt = false;
  let foundData = false;

  for (let off = 12; off + 8 <= raw.length; ) {
    const id = raw.toString("ascii", off, off + 4);
    let size = raw.readUInt32LE(off + 4);
    const body = off + 8;
    if (body + size > raw.length) {
      size = raw.length - body;
    }
    if (id === "fmt ") {
      if (size < 16) {
        throw new Error("short WAV fmt chunk");
      }
      const format = raw.readUInt16LE(body);
      channels = raw.readUInt16LE(body + 2);
      rate = raw.readUInt32LE(body + 4);
      const bits = raw.readUInt16LE(body + 14);
      if (format !== 1 || bits !== 16) {
        throw new Error("only 16-bit PCM WAV is supported");
      }
      foundFmt = true;
    } else if (id === "data") {
      data = raw.subarray(body, body + size);
      foundData = true;
    }
    off = body + size + (size & 1);
  }

  if (!foundFmt || !foundData || data === null) {
    throw new Error("WAV missing fmt or data chunk");
  }
  if (rate !== SAMPLE_RATE) {
    throw new Error("WAV must be 16 kHz");
  }
  if (channels === 1) {
    return Buffer.from(data);
  }
  if (channels !== 2) {
    throw new Error("WAV must be mono or stereo");
  }

  const samples = Math.floor(data.length / 4);
  const mono = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) {
    const l = data.readInt16LE(4 * i);
    const r = data.readInt16LE(4 * i + 2);
    mono.writeInt16LE(Math.trunc((l + r) / 2), 2 * i);
  }
  return mono;
}

/**
 * Removes DC offset and boosts quiet 16 kHz s16le clips up to 3000 RMS with a
 * smooth tanh soft-clip knee at 27850 so low-gain hardware mics clear STT VAD.
 * Returns null for silence / constant-DC clips.
 */
export function normalizePcm16ForStt(pcm: Buffer): Buffer | null {
  const n = pcm.length >> 1;
  if (n === 0) return null;

  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += pcm.readInt16LE(i * 2);
  }
  const mean = sum / n;

  let sqSum = 0;
  for (let i = 0; i < n; i++) {
    const s = pcm.readInt16LE(i * 2) - mean;
    sqSum += s * s;
  }
  const rms = Math.sqrt(sqSum / n);
  if (rms < 1e-6) {
    return null;
  }
  if (rms >= STT_NORM_TARGET_RMS && Math.abs(mean) < 32) {
    return pcm.subarray(0, n * 2);
  }

  let refRms = rms;
  const frameSamples = SAMPLE_RATE / 50; // 320 samples (20 ms)
  const frames = Math.floor(n / frameSamples);
  if (frames >= 4) {
    const perFrame = new Float64Array(frames);
    for (let f = 0; f < frames; f++) {
      let fsq = 0;
      const base = f * frameSamples;
      for (let j = 0; j < frameSamples; j++) {
        const s = pcm.readInt16LE((base + j) * 2) - mean;
        fsq += s * s;
      }
      perFrame[f] = Math.sqrt(fsq / frameSamples);
    }
    perFrame.sort();
    const p75 = perFrame[Math.floor(((frames - 1) * 75) / 100)]!;
    if (p75 > 1e-6 && p75 < refRms) {
      refRms = p75;
    }
  }

  let gain = 1.0;
  if (refRms < STT_NORM_TARGET_RMS) {
    gain = Math.min(STT_NORM_MAX_GAIN, STT_NORM_TARGET_RMS / refRms);
  }
  const head = 32767.0 - STT_NORM_KNEE;
  const out = Buffer.allocUnsafe(n * 2);
  for (let i = 0; i < n; i++) {
    let v = (pcm.readInt16LE(i * 2) - mean) * gain;
    if (v > STT_NORM_KNEE) {
      v = STT_NORM_KNEE + head * Math.tanh((v - STT_NORM_KNEE) / head);
    } else if (v < -STT_NORM_KNEE) {
      v = -STT_NORM_KNEE - head * Math.tanh((-v - STT_NORM_KNEE) / head);
    }
    if (v > 32767) v = 32767;
    else if (v < -32768) v = -32768;
    out.writeInt16LE(roundHalfAway(v), i * 2);
  }
  return out;
}

/** Computes root-mean-square amplitude of s16le PCM samples. */
export function frameRms(pcm: Buffer): number {
  const n = pcm.length >> 1;
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = pcm.readInt16LE(i * 2);
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

/** Computes peak absolute amplitude and RMS of s16le PCM samples. */
export function pcmPeakRms(pcm: Buffer): { peak: number; rms: number } {
  const n = pcm.length >> 1;
  if (n === 0) return { peak: 0, rms: 0 };
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = pcm.readInt16LE(i * 2);
    const a = s < 0 ? -s : s;
    if (a > peak) peak = a;
    sum += s * s;
  }
  return { peak, rms: Math.sqrt(sum / n) };
}

/** Converts 16 kHz mono s16le PCM byte length to integer milliseconds. */
export function pcmDurationMs(bytes: number): number {
  if (bytes <= 0) return 0;
  return Math.floor(((bytes >> 1) * 1000) / SAMPLE_RATE);
}

/**
 * Learns the room noise floor over a 50-frame calibration window (10th percentile)
 * and slowly tracks it during non-speech.
 */
export class EnergyGate {
  private readonly buf = new Float64Array(GATE_CALIB_FRAMES);
  private n = 0;
  private next = 0;
  floor = 0;
  ready = false;

  observe(rms: number, vad: boolean, calibrate: boolean): void {
    if (vad) return;
    if (calibrate) {
      this.buf[this.next] = rms;
      this.next = (this.next + 1) % GATE_CALIB_FRAMES;
      if (this.n < GATE_CALIB_FRAMES) {
        this.n++;
      }
      if (!this.ready && this.n === GATE_CALIB_FRAMES) {
        const ordered = Float64Array.from(this.buf).sort();
        this.floor = ordered[Math.floor(ordered.length / 10)]!;
        this.ready = true;
      }
    }
    if (!this.ready) return;
    if (rms < this.floor) {
      this.floor = rms;
    } else {
      this.floor += (rms - this.floor) * 0.002;
    }
  }

  enter(): number {
    return this.floor + Math.max(GATE_MARGIN, this.floor);
  }

  stay(): number {
    return this.floor + Math.max(GATE_MARGIN * 0.6, this.floor * 0.5);
  }
}

export type EndpointDecision =
  | "continue"
  | "commit_quiet"
  | "commit_cap"
  | "commit_monologue"
  | "commit_no_words"
  | "discard_idle"
  | "discard_noise";

export function decisionStops(d: EndpointDecision): boolean {
  return d !== "continue";
}

export function decisionDiscards(d: EndpointDecision): boolean {
  return d === "discard_idle" || d === "discard_noise";
}

/** Tracks voice activity, noise floor, and transcript progress to decide turn endpointing. */
export class EndpointPolicy {
  voiced = false;
  inVoice = false;
  firstVoicedAtMs = 0;
  lastVoicedAtMs = 0;
  speechFrames = 0;
  speechRms = 0;
  hasWords = false;
  wordCount = 0;
  incomplete = false;
  readonly gate = new EnergyGate();

  observeEnergy(atMs: number, vadSpeech: boolean, rms: number): void {
    if (!vadSpeech) {
      this.gate.observe(rms, false, !this.voiced || atMs - this.lastVoicedAtMs >= 1000);
      this.inVoice = false;
      return;
    }
    if (this.voiced && rms < this.speechRms * SPEECH_ENERGY_RATIO) {
      this.gate.observe(rms, false, false);
      this.inVoice = false;
      return;
    }
    this.gate.observe(rms, true, false);
    const limit = !this.voiced || !this.inVoice ? this.gate.enter() : this.gate.stay();
    if (rms < limit) {
      this.inVoice = false;
      return;
    }
    if (!this.voiced) {
      this.voiced = true;
      this.firstVoicedAtMs = atMs;
      this.speechRms = rms;
    }
    this.inVoice = true;
    this.lastVoicedAtMs = atMs;
    this.speechFrames++;
    if (rms > this.speechRms) {
      this.speechRms = this.speechRms * 0.85 + rms * 0.15;
    } else if (rms > 0) {
      this.speechRms = this.speechRms * 0.95 + rms * 0.05;
    }
  }

  observeProgress(text: string): boolean {
    const { words, fillerOnly, incomplete } = inspectTranscript(text);
    if (fillerOnly || words === 0) {
      return false;
    }
    this.incomplete = incomplete;
    if (!this.hasWords || words >= this.wordCount) {
      this.hasWords = true;
      this.wordCount = words;
      return true;
    }
    return false;
  }

  classify(
    atMs: number,
    capMs: number,
    limitMs: number,
    smartTurnProb: number,
  ): EndpointDecision {
    if (atMs >= limitMs) {
      return this.speechFrames > 0 ? "commit_cap" : "discard_noise";
    }
    if (!this.voiced) {
      return atMs >= ENDPOINT_IDLE_MS ? "discard_idle" : "continue";
    }
    if (this.inVoice) {
      return this.lastVoicedAtMs - this.firstVoicedAtMs >= ENDPOINT_MONOLOGUE_MS
        ? "commit_monologue"
        : "continue";
    }
    const silence = atMs - this.lastVoicedAtMs;
    if (!this.hasWords) {
      return silence >= capMs ? "commit_no_words" : "continue";
    }
    if (silence >= capMs) {
      if (
        smartTurnProb >= 0 &&
        smartTurnProb < SMART_TURN_HESITATION_THRESHOLD &&
        (this.wordCount <= 5 || this.incomplete) &&
        silence < ENDPOINT_HESITATION_CAP_MS
      ) {
        return "continue";
      }
      return "commit_cap";
    }
    if (
      silence >= ENDPOINT_QUIET_MS &&
      smartTurnProb >= SMART_TURN_THRESHOLD &&
      !this.incomplete
    ) {
      return "commit_quiet";
    }
    return "continue";
  }
}

const FILLER_WORDS = new Set([
  "uh", "um", "umm", "er", "erm",
  "ah", "eh", "oh", "hm", "hmm",
  "mm", "mmm", "mhm", "huh",
  "uh-huh", "mm-hmm",
]);

const INCOMPLETE_WORDS = new Set([
  "and", "but", "or", "nor", "so", "because", "if", "when", "while", "until",
  "although", "though", "unless", "than", "that", "then",
  "a", "an", "the", "this", "these", "those", "my", "your", "his", "her",
  "its", "our", "their", "some", "any", "every", "each", "no",
  "to", "of", "in", "on", "at", "for", "from", "with", "by", "as", "into",
  "about", "over", "under", "after", "before", "between", "through",
  "is", "am", "are", "was", "were", "be", "been", "being", "do", "does",
  "did", "have", "has", "had", "will", "would", "can", "could", "should",
  "shall", "may", "might", "must",
  "um", "umm", "uh", "uhh", "er", "erm", "ah", "eh",
]);

const TOKEN_RE = /[\p{L}\p{Nd}'-]+/gu;

/** Inspects a partial or final transcript for word count, filler-only noise, and trailing incompleteness. */
export function inspectTranscript(text: string): {
  words: number;
  fillerOnly: boolean;
  incomplete: boolean;
} {
  const trimmed = text.trim();
  if (trimmed === "") {
    return { words: 0, fillerOnly: true, incomplete: false };
  }
  const toks = trimmed.toLowerCase().match(TOKEN_RE);
  if (toks === null || toks.length === 0) {
    return { words: 0, fillerOnly: true, incomplete: false };
  }
  if (toks.length <= 2) {
    let allFiller = true;
    for (const w of toks) {
      if (!FILLER_WORDS.has(w)) {
        allFiller = false;
        break;
      }
    }
    if (allFiller) {
      return { words: 0, fillerOnly: true, incomplete: false };
    }
  }
  const lastChar = trimmed[trimmed.length - 1]!;
  const lastWord = toks[toks.length - 1]!;
  const incompleteComma = lastChar === ",";
  const terminated =
    lastChar === "." || lastChar === "," || lastChar === "?" || lastChar === "!";
  return {
    words: toks.length,
    fillerOnly: false,
    incomplete:
      incompleteComma ||
      FILLER_WORDS.has(lastWord) ||
      (!terminated && INCOMPLETE_WORDS.has(lastWord)),
  };
}

/** Returns true when a transcript is empty, punctuation-only, or 1-2 pure filler words. */
export function isFillerTranscript(text: string): boolean {
  return inspectTranscript(text).fillerOnly;
}

/** Energy-only fallback VAD used when Silero is unavailable. */
export class EnergyVAD implements VAD {
  private speech = false;

  detect(pcm16: Buffer): boolean {
    this.speech = frameRms(pcm16) >= 350;
    return this.speech;
  }

  close(): void {}
}
