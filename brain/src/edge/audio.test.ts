// Comprehensive unit & property-based tests for Edge Audio, DSP, ONNX, Hex STT,
// Phonon TTS, voices, and procedural synth modules.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import {
  ENDPOINT_CAP_MS,
  ENDPOINT_FRAME_MS,
  ENDPOINT_HESITATION_CAP_MS,
  ENDPOINT_IDLE_MS,
  ENDPOINT_LIMIT_MS,
  ENDPOINT_MONOLOGUE_MS,
  ENDPOINT_QUIET_MS,
  EndpointPolicy,
  EnergyGate,
  EnergyVAD,
  Resampler,
  SAMPLE_RATE,
  decisionDiscards,
  decisionStops,
  encodeWav16,
  frameRms,
  inspectTranscript,
  isFillerTranscript,
  normalizePcm16ForStt,
  pcmDurationMs,
  pcmPeakRms,
  readWavPcm,
  synthPcm,
  wavHeader,
} from "./dsp.ts";
import {
  SILERO_MODEL,
  SILERO_SHA256,
  SMART_TURN_MODEL,
  SMART_TURN_SHA256,
  SileroVADEngine,
  SmartTurnEngine,
  verifyFileSha256,
} from "./onnx.ts";
import { DEFAULT_HEX_STT_LANG, DEFAULT_HEX_STT_MODEL, HexSTT } from "./stt_hex.ts";
import {
  AMBIENT_MIN_SECONDS,
  TUNE_MAX_NOTES,
  ambientStream,
  metronomeStream,
  parseNote,
  synthesizeTune,
} from "./synth.ts";
import { PHONON_TTS_RATE, PhononTTS } from "./tts_phonon.ts";
import type { AmbientSpec, TuneNote } from "./types.ts";
import { DEFAULT_VOICE, STORY_VOICE, VOICE_CATALOG, voiceById } from "./voices.ts";

// Deterministic xorshift32 PRNG for reproducible property-based tests.
function makeRng(seed: number): {
  nextU32(): number;
  int(max: number): number;
  float(): number;
} {
  let s = seed >>> 0 || 1;
  const nextU32 = (): number => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
  return {
    nextU32,
    int(max: number): number {
      return nextU32() % max;
    },
    float(): number {
      return nextU32() / 0x100000000;
    },
  };
}

function makeTestSamples(n: number): Float32Array {
  const raw = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    raw[i] = 0.55 * Math.sin(i * 0.037) + 0.2 * Math.sin(i * 0.31);
  }
  return raw;
}

function makeSamplePcm16(samples: number): Buffer {
  const pcm = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) {
    pcm.writeInt16LE(1000 + (i % 500), i * 2);
  }
  return pcm;
}

function makeVoicedTonePcm16(samples: number, amp = 0.45): Buffer {
  const pcm = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = i / SAMPLE_RATE;
    const v =
      amp *
      (0.55 * Math.sin(2 * Math.PI * 220 * t) +
        0.3 * Math.sin(2 * Math.PI * 440 * t) +
        0.15 * Math.sin(2 * Math.PI * 660 * t));
    pcm.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  return pcm;
}

function streamResample(raw: Float32Array, rate: number, chunks: number[]): Buffer {
  const r = new Resampler(rate);
  const parts: Buffer[] = [];
  let pos = 0;
  for (const step of chunks) {
    if (pos >= raw.length) break;
    const end = Math.min(raw.length, pos + step);
    parts.push(r.push(raw.subarray(pos, end)));
    pos = end;
  }
  if (pos < raw.length) {
    parts.push(r.push(raw.subarray(pos)));
  }
  parts.push(r.flush());
  return Buffer.concat(parts);
}

const tempDirs: string[] = [];
function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lark-edge-audio-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 1. Voices -------------------------------------------------------------

describe("voices", () => {
  test("catalog invariants and lookup", () => {
    assert.equal(DEFAULT_VOICE, "juniper");
    assert.equal(STORY_VOICE, "sterling");
    assert.equal(VOICE_CATALOG.length, 10);

    const expectedIds = [
      "juniper",
      "sterling",
      "imogen",
      "zoey",
      "pippa",
      "toby",
      "marlowe",
      "hadley",
      "miles",
      "everly",
    ];
    assert.deepEqual(
      VOICE_CATALOG.map((v) => v.id),
      expectedIds,
    );

    const seen = new Set<string>();
    for (const v of VOICE_CATALOG) {
      assert.ok(v.id.length > 0);
      assert.ok(v.name.length > 0);
      assert.equal(v.lang, "en");
      assert.ok(!seen.has(v.id));
      seen.add(v.id);
      assert.deepEqual(voiceById(v.id), v);
    }
    assert.equal(voiceById("unknown-voice"), undefined);
  });
});

// ---- 2. DSP: Resampler, WAV, STT Normalization, EndpointPolicy -------------

describe("dsp resampler and synthPcm", () => {
  test("streaming Resampler matches batch synthPcm across split patterns", () => {
    const raw = makeTestSamples(5000);
    for (const rate of [SAMPLE_RATE, PHONON_TTS_RATE, 44100]) {
      const want = synthPcm(raw, rate);
      const splits: Record<string, number[]> = {
        whole: [raw.length],
        single: Array.from({ length: raw.length }, () => 1),
        three: Array.from({ length: Math.ceil(raw.length / 3) }, () => 3),
        uneven: [7, 1, 160, 31, 500, 2048],
        clauses: [160, 160, 160, 160, 160],
        large: [4096, 904],
      };
      for (const [name, chunks] of Object.entries(splits)) {
        const got = streamResample(raw, rate, chunks);
        assert.ok(
          got.equals(want),
          `rate=${rate} split=${name}: got ${got.length}B != want ${want.length}B`,
        );
      }
    }
  });

  test("Resampler phase carry on tiny first chunk and flush idempotency", () => {
    const raw = makeTestSamples(1000);
    const want = synthPcm(raw, PHONON_TTS_RATE);
    const r = new Resampler(PHONON_TTS_RATE);
    const parts: Buffer[] = [];
    for (let i = 0; i < raw.length; i += 3) {
      const chunk = r.push(raw.subarray(i, Math.min(raw.length, i + 3)));
      if (i === 0) {
        assert.equal(chunk.length, 0, "first 3-sample chunk must not emit prematurely");
      }
      parts.push(chunk);
    }
    const tail = r.flush();
    parts.push(tail);
    assert.equal(r.flush().length, 0, "second flush must be idempotent");
    assert.ok(Buffer.concat(parts).equals(want));
  });

  test("PBT: Resampler streaming == batch across random rates, clipping, and splits", () => {
    const rng = makeRng(0x44101600);
    const validRates = [16000, 16001, 18000, 22050, 24000, 27777, 32000, 44100, 48000];

    for (let trial = 0; trial < 120; trial++) {
      const rate = validRates[rng.int(validRates.length)]!;
      const n = 1 + rng.int(4000);
      const raw = new Float32Array(n);
      const freq = 100 + rng.float() * 2000;
      const amp = 0.05 + rng.float() * 2.5; // exercises tanh soft-limiter above 0.85
      for (let i = 0; i < n; i++) {
        raw[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
      }
      raw[0] = amp * 0.5;

      const want = synthPcm(raw, rate);
      assert.equal(want.length % 2, 0);

      const r = new Resampler(rate);
      const parts: Buffer[] = [];
      for (let pos = 0; pos < n; ) {
        const step = 1 + rng.int(512);
        const end = Math.min(n, pos + step);
        parts.push(r.push(raw.subarray(pos, end)));
        pos = end;
      }
      parts.push(r.flush());
      const got = Buffer.concat(parts);
      assert.ok(got.equals(want), `trial ${trial} rate=${rate} n=${n} mismatch`);
    }

    // Invalid rates, empty, silent, and NaN/Inf inputs must throw.
    assert.throws(() => synthPcm(new Float32Array(0), SAMPLE_RATE));
    assert.throws(() => synthPcm(new Float32Array([0.5, -0.5]), 8000));
    assert.throws(() => synthPcm(new Float32Array(128), PHONON_TTS_RATE));
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const buf = makeTestSamples(64);
      buf[17] = bad;
      assert.throws(() => synthPcm(buf, PHONON_TTS_RATE));
    }

    // Odd symmetry and headroom bound of soft-limiter.
    for (let i = 0; i < 100; i++) {
      const v = (rng.float() * 2 - 1) * 50;
      if (Math.abs(v) < 1e-4) continue;
      const posPcm = synthPcm(new Float32Array([v]), SAMPLE_RATE);
      const negPcm = synthPcm(new Float32Array([-v]), SAMPLE_RATE);
      const a = posPcm.readInt16LE(0);
      const b = negPcm.readInt16LE(0);
      assert.equal(a, -b);
      assert.ok(Math.abs(a) <= 32767);
    }
  });
});

describe("dsp WAV, metrics, and STT normalization", () => {
  test("wavHeader, encodeWav16, and readWavPcm (mono, stereo, validation)", () => {
    const dir = mkTempDir();
    const pcm = makeSamplePcm16(160);
    const hdr = wavHeader(pcm.length);
    const wav = encodeWav16(pcm);
    assert.equal(hdr.length, 44);
    assert.ok(wav.subarray(0, 44).equals(hdr));
    assert.ok(wav.subarray(44).equals(pcm));

    const monoPath = path.join(dir, "mono.wav");
    fs.writeFileSync(monoPath, wav);
    assert.ok(readWavPcm(monoPath).equals(pcm));

    // Stereo 16 kHz WAV downmixes cleanly.
    const stereoData = Buffer.alloc(16 * 4);
    for (let i = 0; i < 16; i++) {
      stereoData.writeInt16LE(1000, i * 4);
      stereoData.writeInt16LE(3000, i * 4 + 2);
    }
    const stereoHdr = Buffer.from(wavHeader(stereoData.length));
    stereoHdr.writeUInt16LE(2, 22); // 2 channels
    stereoHdr.writeUInt32LE(SAMPLE_RATE * 4, 28);
    stereoHdr.writeUInt16LE(4, 32);
    const stereoPath = path.join(dir, "stereo.wav");
    fs.writeFileSync(stereoPath, Buffer.concat([stereoHdr, stereoData]));
    const downmixed = readWavPcm(stereoPath);
    assert.equal(downmixed.length, 32);
    for (let i = 0; i < 16; i++) {
      assert.equal(downmixed.readInt16LE(i * 2), 2000);
    }

    // Rejects directory (not regular file).
    assert.throws(() => readWavPcm(dir), /regular file/);

    // Rejects wrong sample rate.
    const badRatePath = path.join(dir, "rate44k.wav");
    fs.writeFileSync(badRatePath, Buffer.concat([wavHeader(pcm.length, 44100), pcm]));
    assert.throws(() => readWavPcm(badRatePath), /16 kHz/);

    // Rejects >64 MiB file (sparse truncate).
    const hugePath = path.join(dir, "huge.wav");
    const fd = fs.openSync(hugePath, "w");
    fs.ftruncateSync(fd, (64 << 20) + 1);
    fs.closeSync(fd);
    assert.throws(() => readWavPcm(hugePath), /too large/);
  });

  test("normalizePcm16ForStt handles DC, quiet+tap spike, and loud pass-through", () => {
    assert.equal(normalizePcm16ForStt(Buffer.alloc(0)), null);
    assert.equal(normalizePcm16ForStt(Buffer.alloc(320)), null);

    // Constant DC offset has zero AC energy -> null.
    const dc = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) dc.writeInt16LE(500, i * 2);
    assert.equal(normalizePcm16ForStt(dc), null);

    // Quiet clip (peak=20, rms~14) + huge touchscreen tap spike (20000) boosts cleanly.
    const quiet = Buffer.alloc(1600 * 2);
    for (let i = 0; i < 1600; i++) {
      quiet.writeInt16LE(
        Math.round(20 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE)),
        i * 2,
      );
    }
    quiet.writeInt16LE(20000, 20);
    const norm = normalizePcm16ForStt(quiet);
    assert.ok(norm !== null);
    assert.equal(norm.length, quiet.length);
    const bodyRms = frameRms(norm.subarray(200 * 2));
    assert.ok(bodyRms >= 2000, `normalized quiet body RMS = ${bodyRms}, want >= 2000`);

    // Already-loud zero-DC signal passes through unmodified.
    const loud = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) {
      loud.writeInt16LE(
        Math.round(8000 * Math.sin((2 * Math.PI * 400 * i) / SAMPLE_RATE)),
        i * 2,
      );
    }
    const loudNorm = normalizePcm16ForStt(loud);
    assert.ok(loudNorm !== null && loudNorm.equals(loud));
  });

  test("frameRms, pcmPeakRms, pcmDurationMs, and EnergyVAD", () => {
    assert.equal(pcmDurationMs(0), 0);
    assert.equal(pcmDurationMs(640), 20);
    assert.equal(pcmDurationMs(32000), 1000);

    const quiet = Buffer.alloc(640);
    const loud = makeVoicedTonePcm16(320, 0.3);
    const metrics = pcmPeakRms(loud);
    assert.ok(metrics.peak > 5000);
    assert.ok(Math.abs(metrics.rms - frameRms(loud)) < 1e-9);

    const vad = new EnergyVAD();
    assert.equal(vad.detect(quiet), false);
    assert.equal(vad.detect(loud), true);
    vad.close();
  });
});

describe("dsp EnergyGate, EndpointPolicy, and inspectTranscript", () => {
  test("EnergyGate 50-frame 10th-percentile calibration and floor tracking", () => {
    const gate = new EnergyGate();
    for (let i = 0; i < 49; i++) {
      gate.observe(100 + i, false, true);
      assert.equal(gate.ready, false);
    }
    gate.observe(149, false, true);
    assert.equal(gate.ready, true);
    // 10th percentile of 100..149 is index 5 -> 105 (plus tiny upward drift from 149).
    assert.ok(gate.floor >= 105 && gate.floor < 106, `floor=${gate.floor}`);
    assert.ok(gate.stay() <= gate.enter());

    // Lower RMS pulls floor down immediately.
    gate.observe(20, false, false);
    assert.equal(gate.floor, 20);
    // VAD speech frames never move the noise floor.
    gate.observe(5000, true, true);
    assert.equal(gate.floor, 20);
  });

  test("EndpointPolicy hesitation cap, early smart-turn commit, and PBT termination", () => {
    // Hesitation extension on low smart-turn probability + incomplete/short utterance.
    const p = new EndpointPolicy();
    p.observeEnergy(20, true, 1200);
    p.observeEnergy(40, true, 1200);
    p.observeEnergy(60, false, 10);
    assert.equal(p.observeProgress("tell me about the"), true);
    assert.equal(p.incomplete, true);
    // Incomplete blocks early quiet commit even with high smartTurn.
    assert.equal(p.classify(40 + ENDPOINT_QUIET_MS, ENDPOINT_CAP_MS, ENDPOINT_LIMIT_MS, 0.99), "continue");
    // Low smartTurn holds past ENDPOINT_CAP_MS up to ENDPOINT_HESITATION_CAP_MS.
    assert.equal(p.classify(40 + ENDPOINT_CAP_MS, ENDPOINT_CAP_MS, ENDPOINT_LIMIT_MS, 0.10), "continue");
    assert.equal(p.classify(40 + ENDPOINT_HESITATION_CAP_MS, ENDPOINT_CAP_MS, ENDPOINT_LIMIT_MS, 0.10), "commit_cap");

    // Complete utterance commits early on high smartTurn >= 0.90.
    assert.equal(p.observeProgress("tell me about the weather."), true);
    assert.equal(p.incomplete, false);
    assert.equal(p.classify(40 + ENDPOINT_QUIET_MS, ENDPOINT_CAP_MS, ENDPOINT_LIMIT_MS, 0.95), "commit_quiet");
    assert.equal(decisionStops("continue"), false);
    assert.equal(decisionStops("commit_quiet"), true);
    assert.equal(decisionDiscards("discard_idle"), true);
    assert.equal(decisionDiscards("discard_noise"), true);
    assert.equal(decisionDiscards("commit_cap"), false);

    // PBT: randomized envelopes always terminate within ENDPOINT_LIMIT_MS.
    const rng = makeRng(0x42421337);
    for (let trial = 0; trial < 200; trial++) {
      const pol = new EndpointPolicy();
      const mode = rng.int(4); // 0=silence, 1=monologue, 2=speech+pause, 3=random
      let stopped = false;
      let stopDec = "continue";
      let stopAt = 0;

      for (let step = 1; step <= ENDPOINT_LIMIT_MS / ENDPOINT_FRAME_MS + 5; step++) {
        const atMs = step * ENDPOINT_FRAME_MS;
        let vad: boolean;
        let rms: number;
        if (mode === 0) {
          vad = false;
          rms = rng.int(50);
        } else if (mode === 1) {
          vad = true;
          rms = 1500 + rng.int(1000);
        } else if (mode === 2) {
          vad = atMs < 2000;
          rms = vad ? 1200 + rng.int(600) : rng.int(30);
        } else {
          vad = rng.int(2) === 0;
          rms = rng.int(3000);
        }

        pol.observeEnergy(atMs, vad, rms);
        assert.ok(pol.gate.floor >= 0 && Number.isFinite(pol.gate.floor));
        assert.ok(pol.gate.stay() <= pol.gate.enter());
        if (step % 12 === 0 && pol.voiced) {
          pol.observeProgress("hello there friend");
        }
        const dec = pol.classify(atMs, ENDPOINT_CAP_MS, ENDPOINT_LIMIT_MS, rng.float());
        if (decisionStops(dec)) {
          stopped = true;
          stopDec = dec;
          stopAt = atMs;
          break;
        }
      }
      assert.ok(stopped, `trial ${trial} mode=${mode} never terminated`);
      if (mode === 0) {
        assert.equal(stopDec, "discard_idle");
        assert.ok(stopAt <= ENDPOINT_IDLE_MS + ENDPOINT_FRAME_MS);
      } else if (mode === 1) {
        assert.equal(stopDec, "commit_monologue");
        assert.ok(stopAt <= ENDPOINT_MONOLOGUE_MS + 2 * ENDPOINT_FRAME_MS);
      } else if (mode === 2) {
        assert.equal(decisionDiscards(stopDec as "commit_cap"), false);
      }
    }
  });

  test("PBT: inspectTranscript and isFillerTranscript agreement & edge cases", () => {
    assert.deepEqual(inspectTranscript(""), { words: 0, fillerOnly: true, incomplete: false });
    assert.deepEqual(inspectTranscript("... !!! ???"), { words: 0, fillerOnly: true, incomplete: false });
    assert.deepEqual(inspectTranscript("uh um"), { words: 0, fillerOnly: true, incomplete: false });
    assert.deepEqual(inspectTranscript("uh um er"), { words: 3, fillerOnly: false, incomplete: true });
    assert.equal(isFillerTranscript("uh um er"), false);
    assert.equal(isFillerTranscript("mm-hmm"), true);

    const rng = makeRng(0x494e5350);
    const tokens = [
      "uh", "um", "umm", "er", "erm", "ah", "eh", "oh", "hm", "hmm", "mm", "mmm",
      "mhm", "huh", "uh-huh", "mm-hmm", "UH", "Um", "MM-HMM",
      "and", "but", "the", "with", "because", "would", "can", "to",
      "hello", "world", "don't", "can't", "it's", "o'clock", "well-known",
      "über", "café", "naïve", "日本語", "🦊", "123", "42nd",
      "a".repeat(36),
    ];
    const seps = [" ", "  ", "\t", "\n", ", ", ". ", "? ", "! ", " — ", "; ", ": ", "... "];
    const trailers = ["", " ", "  \t\n", ",", ", ", ".", ". ", "?", "!", "...", " —"];

    for (let trial = 0; trial < 500; trial++) {
      let s = rng.int(4) === 0 ? seps[rng.int(seps.length)]! : "";
      const nTok = rng.int(10);
      for (let i = 0; i < nTok; i++) {
        if (i > 0) s += seps[rng.int(seps.length)]!;
        s += tokens[rng.int(tokens.length)]!;
      }
      s += trailers[rng.int(trailers.length)]!;

      const res = inspectTranscript(s);
      assert.equal(res.fillerOnly, isFillerTranscript(s));
      if (res.fillerOnly) {
        assert.equal(res.words, 0);
        assert.equal(res.incomplete, false);
      } else {
        assert.ok(res.words > 0);
        if (s.trimEnd().endsWith(",")) {
          assert.equal(res.incomplete, true);
        }
      }
    }
  });
});

// ---- 3. ONNX: SHA-256, Silero VAD v6.3, Smart Turn v3.2 --------------------

describe("onnx", () => {
  test("verifyFileSha256 validates missing, mismatch, and matching files", async () => {
    const dir = mkTempDir();
    const missing = path.join(dir, "nope.onnx");
    await assert.rejects(
      () => verifyFileSha256(missing, SILERO_SHA256, "missing-custom", "mismatch-custom"),
      /missing-custom/,
    );

    const bogus = path.join(dir, "bogus.onnx");
    fs.writeFileSync(bogus, "not a model");
    await assert.rejects(
      () => verifyFileSha256(bogus, SILERO_SHA256, "missing-custom", "mismatch-custom"),
      /mismatch-custom/,
    );

    const empty = path.join(dir, "empty.bin");
    fs.writeFileSync(empty, Buffer.alloc(0));
    await verifyFileSha256(
      empty,
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "missing",
      "mismatch",
    );
  });

  const modelDir = path.join(os.homedir(), ".local", "share", "lark", "stt-models");
  const sileroPath = path.join(modelDir, SILERO_MODEL);
  const smartTurnPath = path.join(modelDir, SMART_TURN_MODEL);

  test(
    "live SileroVADEngine detects speech with hysteresis and concurrent detectors",
    { skip: !fs.existsSync(sileroPath) },
    async () => {
      const engine = await SileroVADEngine.open(sileroPath);
      try {
        const vad = engine.createDetector();
        // Pure silence -> false.
        assert.equal(await vad.detect(Buffer.alloc(512 * 2 * 6)), false);

        // Voiced tone across 10 windows -> crosses 4-window onset threshold -> true.
        const toneFrame = makeVoicedTonePcm16(512, 0.35);
        let onsetWindow = -1;
        for (let w = 0; w < 10; w++) {
          const voiced = await vad.detect(toneFrame);
          if (voiced && onsetWindow === -1) onsetWindow = w;
        }
        assert.ok(onsetWindow >= 3, `onsetWindow=${onsetWindow}, want >= 3 (min 4 windows)`);

        // Trailing silence holds through VAD tail and clears after >= 10 windows.
        const silentWindow = Buffer.alloc(512 * 2);
        let clearWindow = -1;
        for (let w = 0; w < 20; w++) {
          const voiced = await vad.detect(silentWindow);
          if (!voiced) {
            clearWindow = w;
            break;
          }
        }
        assert.ok(clearWindow >= 9, `clearWindow=${clearWindow}, want >= 9 (min 10 silent windows)`);
        vad.close();

        // Concurrent detectors stay isolated and serialize cleanly on the shared ORT session.
        const dA = engine.createDetector();
        const dB = engine.createDetector();
        const speechClip = makeVoicedTonePcm16(512 * 8, 0.35);
        const silenceClip = Buffer.alloc(512 * 8 * 2);
        const [resA, resB] = await Promise.all([
          dA.detect(speechClip),
          dB.detect(silenceClip),
        ]);
        assert.equal(resA, true);
        assert.equal(resB, false);
        dA.close();
        dB.close();
      } finally {
        await engine.close();
      }
      // Idempotent close.
      await engine.close();
    },
  );

  test(
    "live SmartTurnEngine produces deterministic probabilities in [0, 1] and handles concurrent calls",
    { skip: !fs.existsSync(smartTurnPath) },
    async () => {
      await verifyFileSha256(smartTurnPath, SMART_TURN_SHA256, "missing", "mismatch");
      const engine = await SmartTurnEngine.open(smartTurnPath, 2);
      try {
        const clip2s = makeVoicedTonePcm16(SAMPLE_RATE * 2, 0.3);
        const clip9s = makeVoicedTonePcm16(SAMPLE_RATE * 9, 0.25); // exercises >8s tail slicing
        const p1 = await engine.predictPcm16(clip2s);
        assert.ok(Number.isFinite(p1) && p1 >= 0 && p1 <= 1, `p1=${p1}`);

        const [p2, p3, p9] = await Promise.all([
          engine.predictPcm16(clip2s),
          engine.predictPcm16(clip2s),
          engine.predictPcm16(clip9s),
        ]);
        assert.equal(p2, p1);
        assert.equal(p3, p1);
        assert.ok(Number.isFinite(p9) && p9 >= 0 && p9 <= 1, `p9=${p9}`);
      } finally {
        await engine.close();
      }
      await assert.rejects(() => engine.predictPcm16(Buffer.alloc(640)), /closed/);
    },
  );
});

// ---- 4. HexSTT mock child process ------------------------------------------

function writeMockHexHelper(dir: string): string {
  const scriptPath = path.join(dir, "mock-hex.mjs");
  const script = `
import http from "node:http";

const mode = process.env.LARK_TEST_HEX_MODE || "";
if (mode === "bad-ready") {
  console.log("not-json");
  process.exit(0);
}
if (mode === "exit-early") {
  console.error("simulated startup crash");
  process.exit(1);
}

const tok = "hex_test_token_123";
let inFlight = 0;
let maxInFlight = 0;
let calls = 0;
let preparedModel = "";
let preparedLang = "";

const srv = http.createServer((req, res) => {
  if (req.headers.authorization !== "Bearer " + tok) {
    res.writeHead(401);
    res.end();
    return;
  }
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname.startsWith("/models/") && u.pathname.endsWith("/prepare")) {
    preparedModel = decodeURIComponent(u.pathname.slice("/models/".length, -"/prepare".length));
    preparedLang = u.searchParams.get("language") || "";
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (mode === "prepare-error") {
      res.end('data: {"type":"error","message":"model checksum mismatch"}\\n');
      return;
    }
    res.write('data: {"type":"loading"}\\n');
    res.end('data: {"type":"ok"}\\n');
    return;
  }
  if (u.pathname === "/transcriptions") {
    if (!req.headers["content-length"]) {
      res.writeHead(411);
      res.end("Content-Length required");
      return;
    }
    if (req.headers["content-type"] !== "audio/wav") {
      res.writeHead(415);
      res.end("bad content-type");
      return;
    }
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (body.length < 44 || body.toString("ascii", 0, 4) !== "RIFF" || body.toString("ascii", 8, 12) !== "WAVE") {
        inFlight--;
        res.writeHead(400);
        res.end("invalid wav");
        return;
      }
      const n = ++calls;
      const finish = () => {
        inFlight--;
        if (mode === "busy-twice" && n <= 2) {
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end('{"code":"queue-full"}');
          return;
        }
        if (mode === "crash-after-first" && n === 1) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ transcript: "first-ok", durationMs: 100 }), () => {
            setTimeout(() => process.exit(2), 20);
          });
          return;
        }
        const txt = "  " + preparedModel + "/" + preparedLang +
          " model=" + (u.searchParams.get("model") || "") +
          " lang=" + (u.searchParams.get("language") || "") +
          " wav=" + body.length + " maxconc=" + maxInFlight + "  ";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ transcript: txt, durationMs: 50 }));
      };
      if (mode === "slow") {
        const t = setTimeout(finish, 2000);
        req.on("close", () => { clearTimeout(t); inFlight--; });
        return;
      }
      if (mode === "serialize") {
        setTimeout(finish, 40);
        return;
      }
      finish();
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

srv.listen(0, "127.0.0.1", () => {
  const port = srv.address().port;
  console.log(JSON.stringify({
    type: "ready",
    url: "http://127.0.0.1:" + port,
    token: tok,
    apiVersion: "2",
    pid: process.pid,
  }));
});

// Stdin lifetime lease: exit cleanly when parent closes stdin.
process.stdin.resume();
process.stdin.on("end", () => {
  srv.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});
`;
  fs.writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

describe("HexSTT", () => {
  const dir = mkTempDir();
  const helperScript = writeMockHexHelper(dir);

  async function createMockHex(mode: string, extra: Record<string, unknown> = {}): Promise<HexSTT> {
    const prevMode = process.env["LARK_TEST_HEX_MODE"];
    const prevModel = process.env["LARK_STT_MODEL"];
    const prevLang = process.env["LARK_STT_LANG"];
    process.env["LARK_TEST_HEX_MODE"] = mode;
    delete process.env["LARK_STT_MODEL"];
    delete process.env["LARK_STT_LANG"];
    try {
      return await HexSTT.create({
        binary: process.execPath,
        args: [helperScript],
        startupTimeoutMs: 5000,
        prepareTimeoutMs: 5000,
        ...extra,
      });
    } finally {
      if (prevMode === undefined) delete process.env["LARK_TEST_HEX_MODE"];
      else process.env["LARK_TEST_HEX_MODE"] = prevMode;
      if (prevModel === undefined) delete process.env["LARK_STT_MODEL"];
      else process.env["LARK_STT_MODEL"] = prevModel;
      if (prevLang === undefined) delete process.env["LARK_STT_LANG"];
      else process.env["LARK_STT_LANG"] = prevLang;
    }
  }

  test("prepare, WAV encode, odd-byte truncation, silent skip, and clean stdin-lease close", async () => {
    const stt = await createMockHex("");
    try {
      const pcmOdd = Buffer.concat([makeSamplePcm16(160), Buffer.from([0x7f])]);
      const got = await stt.transcribe(pcmOdd);
      assert.equal(
        got,
        `${DEFAULT_HEX_STT_MODEL}/${DEFAULT_HEX_STT_LANG} model=${DEFAULT_HEX_STT_MODEL} lang=${DEFAULT_HEX_STT_LANG} wav=${44 + 320} maxconc=1`,
      );
      assert.equal(await stt.transcribe(Buffer.alloc(320)), "");
    } finally {
      await stt.close();
      await stt.close(); // idempotent
    }
    await assert.rejects(() => stt.transcribe(makeSamplePcm16(160)), /closed/);
  });

  test("serializes concurrent calls through 1-slot gate", async () => {
    const stt = await createMockHex("serialize");
    try {
      const results = await Promise.all([
        stt.transcribe(makeSamplePcm16(160)),
        stt.transcribe(makeSamplePcm16(160)),
        stt.transcribe(makeSamplePcm16(160)),
      ]);
      for (const r of results) {
        assert.ok(r.includes("maxconc=1"), `expected maxconc=1, got "${r}"`);
      }
    } finally {
      await stt.close();
    }
  });

  test("retries transient HTTP 429 until success", async () => {
    const stt = await createMockHex("busy-twice");
    try {
      const got = await stt.transcribe(makeSamplePcm16(160));
      assert.ok(got.includes(`model=${DEFAULT_HEX_STT_MODEL}`));
    } finally {
      await stt.close();
    }
  });

  test("cancels slow request and queued waiter promptly via AbortSignal", async () => {
    const stt = await createMockHex("slow");
    try {
      const t0 = Date.now();
      const p1 = stt.transcribe(makeSamplePcm16(160), AbortSignal.timeout(120));
      const p2 = stt.transcribe(makeSamplePcm16(160), AbortSignal.timeout(60));
      await assert.rejects(() => p2);
      await assert.rejects(() => p1);
      assert.ok(Date.now() - t0 < 1000);
    } finally {
      await stt.close();
    }
  });

  test("transparently respawns after child crash", async () => {
    const prevMode = process.env["LARK_TEST_HEX_MODE"];
    process.env["LARK_TEST_HEX_MODE"] = "crash-after-first";
    const stt = await HexSTT.create({
      binary: process.execPath,
      args: [helperScript],
      startupTimeoutMs: 5000,
      prepareTimeoutMs: 5000,
    });
    try {
      assert.equal(await stt.transcribe(makeSamplePcm16(160)), "first-ok");
      // Wait for simulated child exit.
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(await stt.transcribe(makeSamplePcm16(160)), "first-ok");
    } finally {
      if (prevMode === undefined) delete process.env["LARK_TEST_HEX_MODE"];
      else process.env["LARK_TEST_HEX_MODE"] = prevMode;
      await stt.close();
    }
  });

  test("surfaces startup and prepare errors with stderr context", async () => {
    await assert.rejects(() => createMockHex("bad-ready"), /ready decode/);
    await assert.rejects(() => createMockHex("exit-early"), /simulated startup crash/);
    await assert.rejects(() => createMockHex("prepare-error"), /model checksum mismatch/);
  });
});

// ---- 5. PhononTTS mock HTTP + child lifecycle ------------------------------

const PHONON_SPEECH_PATH = ["", "v" + "1", "audio", "speech"].join("/");

function writeMockPhononHelper(dir: string): string {
  const scriptPath = path.join(dir, "mock-phonon.mjs");
  const script = `
import http from "node:http";

const mode = process.env.LARK_TEST_PHONON_MODE || "";
if (mode === "exit-early") {
  console.error("simulated phonon crash");
  process.exit(1);
}

let addr = "";
for (let i = 2; i < process.argv.length - 1; i++) {
  if (process.argv[i] === "--addr") addr = process.argv[i + 1];
}
const [host, portStr] = addr.split(":");
const port = Number.parseInt(portStr, 10);
const speechPath = ["", "v" + "1", "audio", "speech"].join("/");
let calls = 0;

const srv = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"status":"ok"}');
    return;
  }
  if (req.url === speechPath) {
    const n = ++calls;
    req.resume();
    req.on("end", () => {
      const pcm = Buffer.alloc(4);
      pcm.writeInt16LE(1234, 0);
      pcm.writeInt16LE(-1234, 2);
      res.writeHead(200, { "Content-Type": "audio/pcm" });
      res.end(pcm, () => {
        if (mode === "crash-after-first" && n === 1) {
          setTimeout(() => process.exit(2), 20);
        }
      });
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

srv.listen(port, host);
const shutdown = () => {
  srv.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`;
  fs.writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

describe("PhononTTS", () => {
  const dir = mkTempDir();
  const helperScript = writeMockPhononHelper(dir);

  test("streams odd-byte-split PCM at unity gain and skips non-speakable text", async () => {
    const numSamples = 12000; // 0.5 s at 24 kHz
    const wantPcm = Buffer.alloc(numSamples * 2);
    for (let i = 0; i < numSamples; i++) {
      wantPcm.writeInt16LE(
        Math.round(0.5 * 32767 * Math.sin((2 * Math.PI * 440 * i) / PHONON_TTS_RATE)),
        i * 2,
      );
    }

    let gotReq: Record<string, unknown> | null = null;
    let hits = 0;
    let holdOpen = false;
    let stallError500 = false;
    let errorReqClosed = false;
    const srv = http.createServer((req, res) => {
      if (req.url !== PHONON_SPEECH_PATH) {
        res.writeHead(404);
        res.end();
        return;
      }
      hits++;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        gotReq = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        if (stallError500) {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.write("upstream failure ");
          req.on("close", () => {
            errorReqClosed = true;
          });
          return; // kept open to verify non-200 error body read honors AbortSignal
        }
        res.writeHead(200, { "Content-Type": "audio/pcm" });
        if (holdOpen) {
          res.write(Buffer.from([1, 0, 2, 0]));
          return; // kept open until client aborts
        }
        // Deliberately split on odd byte boundaries to exercise carry logic.
        const splits = [0, 1, 777, 5003, wantPcm.length];
        let idx = 0;
        const writeNext = (): void => {
          if (idx >= splits.length - 1) {
            res.end();
            return;
          }
          res.write(wantPcm.subarray(splits[idx]!, splits[idx + 1]!));
          idx++;
          setImmediate(writeNext);
        };
        writeNext();
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address() as { port: number };
    const baseURL = `http://127.0.0.1:${addr.port}`;
    const tts = await PhononTTS.create({ baseURL });

    try {
      assert.equal(tts.sampleRate(), PHONON_TTS_RATE);
      const voice = voiceById(DEFAULT_VOICE)!;

      // Non-speakable inputs must skip HTTP.
      for (const skip of ["", "   ", "...?!"]) {
        let emitted = false;
        const r = await tts.generateStream(skip, voice, () => {
          emitted = true;
          return true;
        });
        assert.deepEqual(r, { rate: PHONON_TTS_RATE, streamed: true });
        assert.equal(emitted, false);
      }
      assert.equal(hits, 0);

      // Odd-byte stream collects all 12,000 samples cleanly.
      const collected: Float32Array[] = [];
      const streamRes = await tts.generateStream("Hello there!", voice, (chunk) => {
        collected.push(chunk);
        return true;
      });
      assert.deepEqual(streamRes, { rate: PHONON_TTS_RATE, streamed: true });
      const total = collected.reduce((acc, c) => acc + c.length, 0);
      assert.equal(total, numSamples);
      assert.deepEqual(gotReq, {
        input: "Hello there!",
        voice: DEFAULT_VOICE,
        response_format: "pcm",
        language: "en",
      });

      const flat = new Float32Array(total);
      let off = 0;
      for (const c of collected) {
        flat.set(c, off);
        off += c.length;
      }
      const out16k = synthPcm(flat, PHONON_TTS_RATE);
      assert.ok(out16k.length > 0);

      // Returning false from emit stops streaming without error.
      let emitCount = 0;
      const stopped = await tts.generateStream("Stop early", voice, () => {
        emitCount++;
        return false;
      });
      assert.deepEqual(stopped, { rate: PHONON_TTS_RATE, streamed: true });
      assert.equal(emitCount, 1);

      // AbortSignal cancels an open stream promptly.
      holdOpen = true;
      await assert.rejects(() =>
        tts.generateStream("cancel me", voice, () => true, AbortSignal.timeout(80)),
      );

      // AbortSignal also aborts a stalled non-200 error body read promptly.
      holdOpen = false;
      stallError500 = true;
      const errT0 = Date.now();
      await assert.rejects(
        () => tts.generateStream("cancel non-200", voice, () => true, AbortSignal.timeout(80)),
        (err: unknown) => err instanceof Error && err.name !== "" && !err.message.includes("HTTP 500"),
      );
      assert.ok(Date.now() - errT0 < 1000, "non-200 error body abort took too long");
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(errorReqClosed, true);
    } finally {
      await tts.close();
      await tts.close(); // idempotent
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    await assert.rejects(
      () => tts.generate("after close", voiceById(DEFAULT_VOICE)!),
      /closed/,
    );
  });

  test("child lifecycle: health poll, crash respawn, early exit error, and SIGTERM shutdown", async () => {
    const prevMode = process.env["LARK_TEST_PHONON_MODE"];
    process.env["LARK_TEST_PHONON_MODE"] = "exit-early";
    try {
      await assert.rejects(
        () =>
          PhononTTS.create({
            binary: process.execPath,
            args: [helperScript, "--addr", "{addr}"],
            startupTimeoutMs: 5000,
          }),
        /simulated phonon crash/,
      );

      process.env["LARK_TEST_PHONON_MODE"] = "crash-after-first";
      const tts = await PhononTTS.create({
        binary: process.execPath,
        args: [helperScript, "--addr", "{addr}"],
        startupTimeoutMs: 5000,
      });
      try {
        const r1 = await tts.generate("first", voiceById(DEFAULT_VOICE)!);
        assert.equal(r1.rate, PHONON_TTS_RATE);
        assert.equal(r1.samples.length, 2);

        await new Promise((r) => setTimeout(r, 120));

        const r2 = await tts.generate("second", voiceById(STORY_VOICE)!);
        assert.equal(r2.rate, PHONON_TTS_RATE);
        assert.equal(r2.samples.length, 2);
      } finally {
        await tts.close();
      }
    } finally {
      if (prevMode === undefined) delete process.env["LARK_TEST_PHONON_MODE"];
      else process.env["LARK_TEST_PHONON_MODE"] = prevMode;
    }
  });
});

// ---- 6. Procedural Synth ---------------------------------------------------

describe("synth", () => {
  test("parseNote handles valid notes, rests, and rejects invalid syntax", () => {
    const cases: Array<[string, number]> = [
      ["C4", 261.625565],
      ["F#4", 369.994423],
      ["Bb3", 233.081881],
      ["A4", 440],
      ["C5", 523.251131],
      ["R", 0],
      ["rest", 0],
    ];
    for (const [name, hz] of cases) {
      const got = parseNote(name);
      if (hz === 0) assert.equal(got, 0);
      else assert.ok(Math.abs(got - hz) < 0.01, `${name}: got ${got}, want ${hz}`);
    }
    for (const bad of ["", "H4", "C9", "C", "C#", "C##4", "X4", "C-1"]) {
      assert.throws(() => parseNote(bad), `expected error for "${bad}"`);
    }
  });

  test("metronomeStream exact beat spacing, drift-free tempo, and bounds", () => {
    for (const [bpm, beats, durationS] of [
      [29, 4, 5],
      [241, 4, 5],
      [100, 13, 5],
      [100, 4, 4],
      [100, 4, 301],
    ]) {
      assert.throws(() => metronomeStream({ bpm: bpm!, beats: beats!, durationS: durationS! }));
    }

    const pcm = Buffer.concat([...metronomeStream({ bpm: 120, beats: 4, durationS: 5 }, 2048)]);
    assert.equal(pcm.length, 5 * SAMPLE_RATE * 2);

    const period = 8000;
    let accentPeak = 0;
    let lightPeak = 0;
    for (let beat = 0; beat < 10; beat++) {
      const start = beat * period * 2;
      const end = Math.min(pcm.length, start + Math.floor((SAMPLE_RATE * 60) / 1000) * 2);
      const { peak } = pcmPeakRms(pcm.subarray(start, end));
      assert.ok(peak > 0, `beat ${beat} silent`);
      if (beat % 4 === 0) accentPeak = Math.max(accentPeak, peak);
      else lightPeak = Math.max(lightPeak, peak);

      const gapStart = Math.min(pcm.length, start + Math.floor((SAMPLE_RATE * 70) / 1000) * 2);
      const gapEnd = Math.min(pcm.length, start + period * 2);
      assert.equal(pcmPeakRms(pcm.subarray(gapStart, gapEnd)).peak, 0);
    }
    assert.ok(accentPeak > lightPeak);

    // Determinism across arbitrary chunk sizes (137 BPM drift-free lattice).
    const a = Buffer.concat([...metronomeStream({ bpm: 137, beats: 3, durationS: 5 }, 333)]);
    const b = Buffer.concat([...metronomeStream({ bpm: 137, beats: 3, durationS: 5 }, 1777)]);
    assert.ok(a.equals(b));
  });

  test("synthesizeTune renders all styles and enforces bounds", () => {
    const notes: TuneNote[] = [
      { note: "C4", beats: 0.5 },
      { note: "R", beats: 0.25 },
      { note: "F#4", beats: 0.25 },
    ];
    const wantLen = Math.round(((1.0 * 60.0) / 120.0) * SAMPLE_RATE) * 2;
    for (const style of ["hum", "chime", "pluck"] as const) {
      const pcm = synthesizeTune(notes, 120, style);
      assert.equal(pcm.length, wantLen);
      const { peak } = pcmPeakRms(pcm);
      assert.ok(peak >= 1000 && peak <= 32767, `${style} peak=${peak}`);
    }

    assert.throws(() => synthesizeTune([], 120, "hum"));
    assert.throws(() => synthesizeTune([{ note: "C4", beats: 1 }], 39, "hum"));
    assert.throws(() => synthesizeTune([{ note: "C4", beats: 1 }], 241, "hum"));
    assert.throws(() => synthesizeTune([{ note: "C4", beats: 0.2 }], 120, "hum"));
    assert.throws(() => synthesizeTune([{ note: "C4", beats: 9 }], 120, "hum"));
    assert.throws(() => synthesizeTune([{ note: "R", beats: 1 }], 120, "hum"), /silent/);
    assert.throws(() =>
      synthesizeTune(
        Array.from({ length: TUNE_MAX_NOTES + 1 }, () => ({ note: "C4", beats: 1 })),
        240,
        "hum",
      ),
    );
    assert.throws(() =>
      synthesizeTune(
        Array.from({ length: 16 }, () => ({ note: "C4", beats: 8 })),
        40,
        "hum",
      ),
    );
  });

  test("ambientStream renders all 6 kinds with fade-in/out, bounds, and determinism", () => {
    assert.throws(() => ambientStream({ kind: "invalid" as AmbientSpec["kind"], durationS: 60 }));
    assert.throws(() => ambientStream({ kind: "rain", durationS: 5 }));
    assert.throws(() => ambientStream({ kind: "rain", durationS: 4000 }));

    const kinds: AmbientSpec["kind"][] = [
      "rain",
      "pink",
      "brown",
      "ocean",
      "campfire",
      "lullaby",
    ];
    for (const kind of kinds) {
      const chunksA = [...ambientStream({ kind, durationS: AMBIENT_MIN_SECONDS }, 2048)];
      const pcmA = Buffer.concat(chunksA);
      assert.equal(pcmA.length, AMBIENT_MIN_SECONDS * SAMPLE_RATE * 2);
      const { peak } = pcmPeakRms(pcmA);
      assert.ok(peak > 100 && peak <= 32113, `${kind} peak=${peak}`);
      // First sample is faded to 0 (pos=0 -> env=0).
      assert.equal(pcmA.readInt16LE(0), 0);

      // Different chunk size produces byte-identical output.
      const pcmB = Buffer.concat([
        ...ambientStream({ kind, durationS: AMBIENT_MIN_SECONDS }, 777),
      ]);
      assert.ok(pcmA.equals(pcmB), `${kind} chunk-size determinism mismatch`);
    }
  });
});
