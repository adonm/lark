// Procedural 16 kHz mono s16le synthesis: metronome, tunes (hum/chime/pluck),
// and ambient soundscapes (rain, pink/brown noise, ocean, campfire, lullaby).

import { SAMPLE_RATE, roundToEven } from "./dsp.ts";
import type { AmbientSpec, MetronomeSpec, TuneNote } from "./types.ts";

export const METRONOME_MIN_BPM = 30;
export const METRONOME_MAX_BPM = 240;
export const METRONOME_MIN_BEATS = 1;
export const METRONOME_MAX_BEATS = 12;
export const METRONOME_MIN_SECONDS = 5;
export const METRONOME_MAX_SECONDS = 300;

export const TUNE_MIN_TEMPO = 40;
export const TUNE_MAX_TEMPO = 240;
export const TUNE_MAX_NOTES = 64;
const TUNE_MAX_SECONDS = 30;

export const AMBIENT_MIN_SECONDS = 10;
export const AMBIENT_MAX_SECONDS = 3600;
export const AMBIENT_DEFAULT_SECONDS = 600;

const SIN_TABLE_SIZE = 4096;
const SIN_TABLE = new Float64Array(SIN_TABLE_SIZE + 1);
for (let i = 0; i <= SIN_TABLE_SIZE; i++) {
  SIN_TABLE[i] = Math.sin((2 * Math.PI * i) / SIN_TABLE_SIZE);
}

function fastSin(phase: number): number {
  const p = phase * (SIN_TABLE_SIZE / (2 * Math.PI));
  let idx = Math.trunc(p) % SIN_TABLE_SIZE;
  if (idx < 0) idx += SIN_TABLE_SIZE;
  const frac = p - Math.floor(p);
  return SIN_TABLE[idx]! + (SIN_TABLE[idx + 1]! - SIN_TABLE[idx]!) * frac;
}

function clampSample(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(-0.98, Math.min(0.98, v));
}

function validateMetronomeSpec(spec: MetronomeSpec): MetronomeSpec {
  const bpm = spec.bpm === 0 ? 100 : spec.bpm;
  const beats = spec.beats === 0 ? 4 : spec.beats;
  const durationS = spec.durationS === 0 ? 120 : spec.durationS;

  if (!Number.isInteger(bpm) || bpm < METRONOME_MIN_BPM || bpm > METRONOME_MAX_BPM) {
    throw new Error(`invalid metronome: bpm must be ${METRONOME_MIN_BPM}..${METRONOME_MAX_BPM}`);
  }
  if (!Number.isInteger(beats) || beats < METRONOME_MIN_BEATS || beats > METRONOME_MAX_BEATS) {
    throw new Error(`invalid metronome: beats must be ${METRONOME_MIN_BEATS}..${METRONOME_MAX_BEATS}`);
  }
  if (
    !Number.isInteger(durationS) ||
    durationS < METRONOME_MIN_SECONDS ||
    durationS > METRONOME_MAX_SECONDS
  ) {
    throw new Error(
      `invalid metronome: duration_s must be ${METRONOME_MIN_SECONDS}..${METRONOME_MAX_SECONDS}`,
    );
  }
  return { bpm, beats, durationS };
}

function metronomeClick(accent: boolean): Float64Array {
  const freq = accent ? 1200.0 : 800.0;
  const amp = accent ? 1.0 : 0.52;
  const n = Math.floor((SAMPLE_RATE * 48) / 1000); // 48 ms
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    let env = Math.exp(-t / 0.013);
    if (t < 0.0015) {
      env *= t / 0.0015;
    }
    const v = 0.82 * Math.sin(2 * Math.PI * freq * t) + 0.18 * Math.sin(4 * Math.PI * freq * t);
    out[i] = amp * env * v;
  }
  return out;
}

function* streamPcm(
  total: number,
  chunkSamples: number,
  sampleAt: (pos: number) => number,
): Generator<Buffer> {
  const step = chunkSamples > 0 ? chunkSamples : 2048;
  for (let start = 0; start < total; start += step) {
    const n = Math.min(step, total - start);
    const chunk = Buffer.allocUnsafe(n * 2);
    for (let i = 0; i < n; i++) {
      const v = sampleAt(start + i);
      chunk.writeInt16LE(roundToEven(clampSample(v) * 32767), i * 2);
    }
    yield chunk;
  }
}

/**
 * Generates contiguous 16 kHz mono s16le chunks for a drift-free metronome click track.
 * Validates spec synchronously before returning the generator.
 */
export function metronomeStream(spec: MetronomeSpec, chunkSamples = 2048): Generator<Buffer> {
  const validated = validateMetronomeSpec(spec);
  const period = Math.round((SAMPLE_RATE * 60.0) / validated.bpm);
  const accent = metronomeClick(true);
  const light = metronomeClick(false);
  const total = validated.durationS * SAMPLE_RATE;
  return streamPcm(total, chunkSamples, (pos) => {
    const beat = Math.floor(pos / period);
    const offset = pos - beat * period;
    if (offset >= accent.length) return 0;
    return beat % validated.beats === 0 ? accent[offset]! : light[offset]!;
  });
}

/**
 * Parses a compact note name (e.g. C4, F#4, Bb3, R, rest) into frequency in Hz.
 * Returns 0 for rests; throws on invalid syntax or out-of-range octave.
 */
export function parseNote(s: string): number {
  const raw = s.trim();
  if (raw === "") {
    throw new Error("invalid tune: empty note");
  }
  const lower = raw.toLowerCase();
  if (lower === "r" || lower === "rest") {
    return 0;
  }
  if (raw.length < 2 || raw.length > 4) {
    throw new Error(`invalid tune: bad note "${s}"`);
  }
  let semitones: number;
  switch (raw[0]) {
    case "C":
    case "c":
      semitones = 0;
      break;
    case "D":
    case "d":
      semitones = 2;
      break;
    case "E":
    case "e":
      semitones = 4;
      break;
    case "F":
    case "f":
      semitones = 5;
      break;
    case "G":
    case "g":
      semitones = 7;
      break;
    case "A":
    case "a":
      semitones = 9;
      break;
    case "B":
    case "b":
      semitones = 11;
      break;
    default:
      throw new Error(`invalid tune: bad note "${s}"`);
  }
  let rest = raw.slice(1);
  if (rest.startsWith("#") || rest.startsWith("b")) {
    semitones += rest[0] === "#" ? 1 : -1;
    rest = rest.slice(1);
  }
  if (!/^\d+$/.test(rest)) {
    throw new Error(`invalid tune: bad note "${s}"`);
  }
  const octave = Number.parseInt(rest, 10);
  if (octave < 0 || octave > 8) {
    throw new Error(`invalid tune: bad note "${s}"`);
  }
  const midi = 12 * (octave + 1) + semitones;
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function renderHum(out: Float64Array, freq: number): void {
  const n = out.length;
  const dur = n / SAMPLE_RATE;
  const attack = Math.min(0.025, dur * 0.3);
  const release = Math.min(0.04, dur * 0.3);
  let phase = 0;
  let lfo = 0;
  let lp = 0;
  const alpha = Math.min(1, (2 * Math.PI * Math.min(4000, freq * 3)) / SAMPLE_RATE);
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    let env = 1.0;
    if (t < attack) {
      env = t / attack;
    }
    const remain = dur - t;
    if (remain < release) {
      env = Math.min(env, remain / release);
    }
    lfo += (2 * Math.PI * 5.5) / SAMPLE_RATE;
    phase += (2 * Math.PI * freq * (1 + 0.006 * fastSin(lfo))) / SAMPLE_RATE;
    const u = phase / (2 * Math.PI);
    const tri = 4 * Math.abs(u - Math.floor(u + 0.75) + 0.25) - 1;
    const v = 0.62 * tri + 0.38 * fastSin(phase);
    lp += alpha * (v - lp);
    out[i] = 0.7 * env * lp;
  }
}

function renderChime(out: Float64Array, freq: number): void {
  const ratios = [1, 2, 3, 4.2];
  const amps = [1, 0.42, 0.2, 0.1];
  const steps = [0.62, 0.34, 0.22, 0.14].map((tau) => Math.exp(-1 / (tau * SAMPLE_RATE)));
  for (let i = 0; i < out.length; i++) {
    const t = i / SAMPLE_RATE;
    const attack = t < 0.002 ? t / 0.002 : 1.0;
    let v = 0;
    for (let j = 0; j < 4; j++) {
      const a = amps[j]!;
      v += a * fastSin(2 * Math.PI * freq * ratios[j]! * t);
      amps[j] = a * steps[j]!;
    }
    out[i] = 0.58 * attack * v;
  }
}

function renderPluck(out: Float64Array, freq: number): void {
  const n = out.length;
  const delay = Math.max(2, Math.round(SAMPLE_RATE / freq));
  const line = new Float64Array(delay);
  let seed = (Math.trunc(freq * 1000) & 0x7fffffff) >>> 0;
  for (let i = 0; i < delay; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    line[i] = (seed | 0) / 0x7fffffff;
  }
  const fade = Math.min(n, Math.floor((SAMPLE_RATE * 10) / 1000));
  const attackSamples = Math.floor((SAMPLE_RATE * 2) / 1000);
  let idx = 0;
  for (let i = 0; i < n; i++) {
    const v = line[idx]!;
    const next = line[(idx + 1) % delay]!;
    line[idx] = 0.996 * 0.5 * (v + next);
    idx = (idx + 1) % delay;
    let env = 1.0;
    if (i < attackSamples) {
      env = i / attackSamples;
    }
    if (i >= n - fade) {
      env = Math.min(env, (n - i) / fade);
    }
    out[i] = 0.55 * env * v;
  }
}

/** Synthesizes a validated tune into 16 kHz mono s16le PCM. */
export function synthesizeTune(
  notes: TuneNote[],
  tempo: number,
  style: "hum" | "chime" | "pluck",
): Buffer {
  const effTempo = tempo === 0 ? 100 : tempo;
  const effStyle: string = (style as string) === "" ? "hum" : style;

  if (!Number.isInteger(effTempo) || effTempo < TUNE_MIN_TEMPO || effTempo > TUNE_MAX_TEMPO) {
    throw new Error(`invalid tune: tempo must be ${TUNE_MIN_TEMPO}..${TUNE_MAX_TEMPO}`);
  }
  if (effStyle !== "hum" && effStyle !== "chime" && effStyle !== "pluck") {
    throw new Error("invalid tune: style must be hum, chime, or pluck");
  }
  if (!Array.isArray(notes) || notes.length === 0 || notes.length > TUNE_MAX_NOTES) {
    throw new Error(`invalid tune: notes must contain 1..${TUNE_MAX_NOTES} entries`);
  }

  const secondsPerBeat = 60.0 / effTempo;
  const rendered: Array<{ freq: number; samples: number }> = [];
  let total = 0;
  for (const note of notes) {
    if (!Number.isFinite(note.beats) || note.beats < 0.25 || note.beats > 8) {
      throw new Error("invalid tune: each note needs beats 0.25..8");
    }
    const freq = parseNote(note.note);
    const samples = Math.max(1, Math.round(note.beats * secondsPerBeat * SAMPLE_RATE));
    total += samples;
    if (total > TUNE_MAX_SECONDS * SAMPLE_RATE) {
      throw new Error(`invalid tune: tune exceeds ${TUNE_MAX_SECONDS} seconds`);
    }
    rendered.push({ freq, samples });
  }

  const buf = new Float64Array(total);
  let offset = 0;
  for (const note of rendered) {
    if (note.freq > 0) {
      const region = buf.subarray(offset, offset + note.samples);
      if (effStyle === "hum") {
        renderHum(region, note.freq);
      } else if (effStyle === "chime") {
        renderChime(region, note.freq);
      } else {
        renderPluck(region, note.freq);
      }
    }
    offset += note.samples;
  }

  let peak = 0;
  for (let i = 0; i < total; i++) {
    peak = Math.max(peak, Math.abs(buf[i]!));
  }
  if (peak < 1e-6 || !Number.isFinite(peak)) {
    throw new Error("invalid tune: tune is silent");
  }

  const gain = 0.82 / peak;
  const pcm = Buffer.allocUnsafe(total * 2);
  for (let i = 0; i < total; i++) {
    pcm.writeInt16LE(roundToEven(clampSample(buf[i]! * gain) * 32767), i * 2);
  }
  return pcm;
}

const VALID_AMBIENT_KINDS = new Set<AmbientSpec["kind"]>([
  "rain",
  "pink",
  "brown",
  "ocean",
  "campfire",
  "lullaby",
]);

function validateAmbientSpec(spec: AmbientSpec): AmbientSpec {
  const rawKind = ((spec.kind as string | undefined) ?? "").trim().toLowerCase();
  const kind = (rawKind === "" ? "rain" : rawKind) as AmbientSpec["kind"];
  if (!VALID_AMBIENT_KINDS.has(kind)) {
    throw new Error(
      "invalid ambient: kind must be rain, pink, brown, ocean, campfire, or lullaby",
    );
  }
  const durationS = spec.durationS === 0 ? AMBIENT_DEFAULT_SECONDS : spec.durationS;
  if (
    !Number.isInteger(durationS) ||
    durationS < AMBIENT_MIN_SECONDS ||
    durationS > AMBIENT_MAX_SECONDS
  ) {
    throw new Error(
      `invalid ambient: duration_s must be ${AMBIENT_MIN_SECONDS}..${AMBIENT_MAX_SECONDS}`,
    );
  }
  return { kind, durationS };
}

const MASK64 = 0xffffffffffffffffn;
const XORSHIFT_MULT = 0x2545f4914f6cdd1dn;
const INV_2_53 = 1 / 9007199254740992;

/**
 * Generates contiguous 16 kHz mono s16le chunks for procedural ambient soundscapes
 * with a 2 s fade-in and 6 s fade-out. Validates spec synchronously.
 */
export function ambientStream(spec: AmbientSpec, chunkSamples = 2048): Generator<Buffer> {
  const validated = validateAmbientSpec(spec);
  const total = validated.durationS * SAMPLE_RATE;
  const fadeIn = Math.min(Math.floor(total / 4), 2 * SAMPLE_RATE);
  const fadeOut = Math.min(Math.floor(total / 3), 6 * SAMPLE_RATE);

  const lullabyStep = Math.floor((SAMPLE_RATE * 9) / 10); // 0.9 s per note
  let lullabyNotes: Float64Array[] | null = null;
  if (validated.kind === "lullaby") {
    const names = ["C4", "E4", "G4", "A4", "C5", "A4", "G4", "E4"];
    lullabyNotes = names.map((name) => {
      const freq = parseNote(name);
      const buf = new Float64Array(lullabyStep);
      renderChime(buf, freq);
      return buf;
    });
  }

  let state = 0x9e3779b97f4a7c15n;
  const nextWhite = (): number => {
    state ^= state >> 12n;
    state = (state ^ (state << 25n)) & MASK64;
    state ^= state >> 27n;
    const u = Number(((state * XORSHIFT_MULT) & MASK64) >> 11n);
    return u * INV_2_53 * 2.0 - 1.0;
  };

  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  let brown = 0;
  let lp = 0;
  let dropEnv = 0;
  let dropPhase = 0;
  let popEnv = 0;

  const nextPink = (): number => {
    const w = nextWhite();
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520;
    b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.0168980;
    const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
    return pink;
  };

  const kind = validated.kind;
  return streamPcm(total, chunkSamples, (pos) => {
    let v = 0;
    switch (kind) {
      case "pink":
        v = nextPink() * 0.42;
        break;
      case "brown":
        brown = (brown + 0.025 * nextWhite()) * 0.996;
        v = brown * 1.6;
        break;
      case "rain": {
        const p = nextPink();
        lp += 0.35 * (p - lp);
        if (dropEnv < 0.001 && nextWhite() > 0.9988) {
          dropEnv = 0.22;
          dropPhase = 0;
        }
        let drop = 0;
        if (dropEnv > 0.001) {
          drop = dropEnv * fastSin(dropPhase);
          dropPhase += (2 * Math.PI * 1650) / SAMPLE_RATE;
          dropEnv *= 0.985;
        }
        v = lp * 0.42 + drop * 0.35;
        break;
      }
      case "ocean": {
        const t = pos / SAMPLE_RATE;
        const swell =
          0.28 +
          0.52 * (0.5 + 0.5 * fastSin(2 * Math.PI * 0.11 * t)) +
          0.20 * (0.5 + 0.5 * fastSin(2 * Math.PI * 0.047 * t));
        const p = nextPink();
        const alpha = 0.08 + 0.30 * swell;
        lp += alpha * (p - lp);
        v = lp * swell * 0.55;
        break;
      }
      case "campfire": {
        brown = (brown + 0.03 * nextWhite()) * 0.992;
        if (popEnv < 0.001 && nextWhite() > 0.9992) {
          popEnv = 0.55;
        }
        let crackle = 0;
        if (popEnv > 0.001) {
          crackle = popEnv * nextWhite();
          popEnv *= 0.94;
        }
        v = brown * 1.1 + crackle * 0.45;
        break;
      }
      case "lullaby": {
        const stepIdx = Math.floor(pos / lullabyStep);
        const note = lullabyNotes![stepIdx % lullabyNotes!.length]!;
        v = note[pos % lullabyStep]! * 0.55;
        break;
      }
    }
    let env = 1.0;
    if (fadeIn > 0 && pos < fadeIn) {
      env = pos / fadeIn;
    }
    if (fadeOut > 0 && pos >= total - fadeOut) {
      env = Math.min(env, (total - pos) / fadeOut);
    }
    return v * env;
  });
}
