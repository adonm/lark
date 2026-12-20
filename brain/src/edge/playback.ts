// TTS & procedural PCM playback: 250ms prefill, 1-ahead streaming prefetch,
// real-time pacing, 24 MiB pinned LRU clip cache, and deferred speech behind PCM.

import { Resampler, SAMPLE_RATE, synthPcm } from "./dsp.ts";
import { MsgType, TTSOp, type TTSAckMsg, encodeTTSCtrl } from "./proto.ts";
import type {
  EdgeEventMap,
  EdgeEventName,
  StreamingSynthesizer,
  Synthesizer,
  Voice,
} from "./types.ts";
import { DEFAULT_VOICE, voiceById } from "./voices.ts";

export const PCM_PACKET_BYTES = 4096;
export const TTS_PREFILL_MS = 250;
export const TTS_PREFILL_BYTES = (SAMPLE_RATE * 2 * TTS_PREFILL_MS) / 1000; // 8000 bytes
// Keep at most 6 s of synthesized PCM ahead of real-time playback so the
// board's 12 s ring buffer always has headroom while replies <= 6 s stream unthrottled.
export const TTS_MAX_LEAD_MS = 6000;
export const PCM_STREAM_MAX_LEAD_MS = 200;
export const CLIP_CACHE_MAX_BYTES = 24 * 1024 * 1024;

export const FILLER_TEXT = "Mm-hmm.";
export const PREVIEW_TEXT = "Hi, this is how I sound.";

export function clipKey(voiceId: string, text: string): string {
  return `${voiceId}\0${text}`;
}

export function resolveVoice(voiceId: string): Voice {
  return (
    voiceById(voiceId) ??
    voiceById(DEFAULT_VOICE) ?? { id: DEFAULT_VOICE, name: "Juniper", lang: "en" }
  );
}

export function isStreamingSynthesizer(
  synth: Synthesizer | undefined,
): synth is StreamingSynthesizer {
  return (
    synth !== undefined &&
    typeof (synth as Partial<StreamingSynthesizer>).generateStream === "function" &&
    typeof (synth as Partial<StreamingSynthesizer>).sampleRate === "function"
  );
}

interface ClipEntry {
  pcm: Buffer;
  pinned: boolean;
}

/**
 * Bounded LRU cache of synthesized 16 kHz s16le PCM clips keyed by voice+text.
 * Pinned entries (fillers, previews) are never evicted.
 */
export class ClipCache {
  readonly #maxBytes: number;
  readonly #items = new Map<string, ClipEntry>();
  #size = 0;

  constructor(maxBytes = CLIP_CACHE_MAX_BYTES) {
    this.#maxBytes = maxBytes;
  }

  get size(): number {
    return this.#size;
  }

  get(key: string): Buffer | undefined {
    const entry = this.#items.get(key);
    if (entry === undefined) return undefined;
    // Promote to most-recently-used.
    this.#items.delete(key);
    this.#items.set(key, entry);
    return entry.pcm;
  }

  put(key: string, pcm: Buffer, pinned = false): void {
    if (pcm.length === 0 || pcm.length > this.#maxBytes) return;
    const existing = this.#items.get(key);
    if (existing !== undefined) {
      this.#size += pcm.length - existing.pcm.length;
      const keepPinned = existing.pinned || pinned;
      this.#items.delete(key);
      this.#items.set(key, { pcm, pinned: keepPinned });
    } else {
      this.#items.set(key, { pcm, pinned });
      this.#size += pcm.length;
    }
    while (this.#size > this.#maxBytes) {
      let evicted = false;
      for (const [k, v] of this.#items) {
        if (!v.pinned) {
          this.#items.delete(k);
          this.#size -= v.pcm.length;
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface PacerHooks {
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<boolean>;
}

/**
 * Caps how far synthesized PCM can run ahead of real-time speaker playback.
 * Gaps between sentences clamp playUntil to now so idle pauses never accrue burst credit.
 */
export class TtsPacer {
  readonly #maxLeadMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<boolean>;
  #playUntilMs = 0;

  constructor(maxLeadMs: number, hooks?: PacerHooks) {
    this.#maxLeadMs = maxLeadMs;
    this.#now = hooks?.now ?? Date.now;
    this.#sleep = hooks?.sleep ?? abortableSleep;
  }

  async wait(signal: AbortSignal, bytes: number): Promise<boolean> {
    if (this.#maxLeadMs <= 0 || bytes <= 0) {
      return !signal.aborted;
    }
    let now = this.#now();
    if (this.#playUntilMs < now) {
      this.#playUntilMs = now;
    }
    const delayMs = this.#playUntilMs - now - this.#maxLeadMs;
    if (delayMs > 0) {
      const ok = await this.#sleep(delayMs, signal);
      if (!ok || signal.aborted) return false;
      now = this.#now();
      if (this.#playUntilMs < now) {
        this.#playUntilMs = now;
      }
    }
    this.#playUntilMs += ((bytes >> 1) * 1000) / SAMPLE_RATE;
    return !signal.aborted;
  }
}

interface PutWaiter<T> {
  item: T;
  resolve: (ok: boolean) => void;
  cleanup: () => void;
}

type GetResult<T> = { value: T; done: false } | { value: undefined; done: true };

/** Bounded FIFO async channel supporting AbortSignal on put and direct handoff to waiting consumers. */
class AsyncChannel<T> {
  readonly #cap: number;
  readonly #buf: T[] = [];
  readonly #putWaiters: Array<PutWaiter<T>> = [];
  readonly #getWaiters: Array<(res: GetResult<T>) => void> = [];
  #closed = false;

  constructor(cap: number) {
    this.#cap = Math.max(0, cap);
  }

  put(item: T, signal?: AbortSignal): Promise<boolean> {
    if (this.#closed || signal?.aborted) {
      return Promise.resolve(false);
    }
    if (this.#getWaiters.length > 0) {
      const getter = this.#getWaiters.shift()!;
      getter({ value: item, done: false });
      return Promise.resolve(true);
    }
    if (this.#buf.length < this.#cap) {
      this.#buf.push(item);
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: PutWaiter<T> = {
        item,
        resolve,
        cleanup: () => {
          if (signal !== undefined) {
            signal.removeEventListener("abort", onAbort);
          }
        },
      };
      const onAbort = (): void => {
        const idx = this.#putWaiters.indexOf(waiter);
        if (idx >= 0) {
          this.#putWaiters.splice(idx, 1);
          resolve(false);
        }
      };
      if (signal !== undefined) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.#putWaiters.push(waiter);
    });
  }

  get(): Promise<GetResult<T>> {
    if (this.#buf.length > 0) {
      const value = this.#buf.shift()!;
      if (this.#putWaiters.length > 0) {
        const waiter = this.#putWaiters.shift()!;
        waiter.cleanup();
        this.#buf.push(waiter.item);
        waiter.resolve(true);
      }
      return Promise.resolve({ value, done: false });
    }
    if (this.#putWaiters.length > 0) {
      const waiter = this.#putWaiters.shift()!;
      waiter.cleanup();
      waiter.resolve(true);
      return Promise.resolve({ value: waiter.item, done: false });
    }
    if (this.#closed) {
      return Promise.resolve({ value: undefined, done: true });
    }
    return new Promise<GetResult<T>>((resolve) => {
      this.#getWaiters.push(resolve);
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const putters = this.#putWaiters.splice(0);
    for (const w of putters) {
      w.cleanup();
      w.resolve(false);
    }
    const getters = this.#getWaiters.splice(0);
    for (const g of getters) {
      g({ value: undefined, done: true });
    }
  }
}

export interface PlaybackHost {
  readonly id: string;
  isClosed(): boolean;
  nextStreamId(): number;
  synthesizer(): Synthesizer | undefined;
  readonly clipCache: ClipCache;
  hasActiveCapture(): boolean;
  hasFreshUnackedStop(): boolean;
  awaitBoardRecEnd(): Promise<void>;
  sendCtrl(msgType: number, payload: Buffer): boolean;
  enqueueOrdered(msgType: number, payload: Buffer): boolean;
  enqueueOrderedEnd(msgType: number, payload: Buffer): boolean;
  enqueuePcmBlocking(payload: Buffer, signal: AbortSignal): Promise<boolean>;
  drainPcm(): void;
  setSpeakingMode(speaking: boolean): void;
  emit<K extends EdgeEventName>(name: K, event: EdgeEventMap[K]): void;
  log(msg: string): void;
}

export class TtsStream {
  readonly id: number;
  readonly voice: Voice;
  readonly done: Promise<void>;
  pin = false;
  maxLeadMs = TTS_MAX_LEAD_MS;
  started = false;

  readonly #host: PlaybackHost;
  readonly #onDone: (stream: TtsStream, aborted: boolean) => void;
  readonly #controller = new AbortController();
  readonly #texts: string[] = [];
  #ended = false;
  #finished = false;
  #wakeFn: (() => void) | null = null;
  #resolveDone!: () => void;

  constructor(
    host: PlaybackHost,
    id: number,
    voice: Voice,
    onDone: (stream: TtsStream, aborted: boolean) => void = () => undefined,
  ) {
    this.#host = host;
    this.id = id >>> 0;
    this.voice = voice;
    this.#onDone = onDone;
    this.done = new Promise<void>((resolve) => {
      this.#resolveDone = resolve;
    });
  }

  get aborted(): boolean {
    return this.#controller.signal.aborted;
  }

  push(text: string): void {
    if (text === "" || this.#controller.signal.aborted || this.#finished) return;
    this.#texts.push(text);
    this.#wake();
  }

  endInput(): void {
    this.#ended = true;
    this.#wake();
  }

  cancel(): void {
    this.#controller.abort();
    this.#wake();
  }

  #wake(): void {
    if (this.#wakeFn !== null) {
      const fn = this.#wakeFn;
      this.#wakeFn = null;
      fn();
    }
  }

  async #waitInput(): Promise<void> {
    if (this.#texts.length > 0 || this.#ended || this.#controller.signal.aborted) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.#wakeFn = resolve;
    });
  }

  #take(): { text: string; ended: boolean; ok: boolean } {
    if (this.#texts.length > 0) {
      const text = this.#texts.shift()!;
      return { text, ended: false, ok: true };
    }
    return { text: "", ended: this.#ended, ok: this.#ended };
  }

  async run(): Promise<void> {
    const signal = this.#controller.signal;
    let completed = false;
    try {
      if (signal.aborted) return;

      const pacer = new TtsPacer(this.maxLeadMs);
      let pending: Buffer = Buffer.alloc(0);
      let sent = false;

      const flush = async (): Promise<boolean> => {
        while (pending.length > 0) {
          const n = Math.min(PCM_PACKET_BYTES, pending.length);
          if (!(await pacer.wait(signal, n))) {
            this.cancel();
            return false;
          }
          const chunk = Buffer.from(pending.subarray(0, n));
          if (!(await this.#host.enqueuePcmBlocking(chunk, signal))) {
            this.cancel();
            return false;
          }
          sent = true;
          pending = pending.subarray(n);
        }
        pending = Buffer.alloc(0);
        return true;
      };

      const send = async (pcm: Buffer): Promise<boolean> => {
        if (pcm.length === 0) return true;
        if (signal.aborted) return false;
        pending = pending.length === 0 ? pcm : Buffer.concat([pending, pcm]);
        if (sent || pending.length >= TTS_PREFILL_BYTES) {
          return await flush();
        }
        return true;
      };

      // Pipeline 1-ahead prefetch for streaming synthesizers (local Phonon TTS)
      // so the next sentence synthesizes while the current sentence plays on the board.
      if (isStreamingSynthesizer(this.#host.synthesizer())) {
        const jobs = new AsyncChannel<AsyncChannel<Buffer>>(1);
        const workers: Array<Promise<void>> = [];

        const producer = (async (): Promise<void> => {
          try {
            while (!signal.aborted) {
              await this.#waitInput();
              if (signal.aborted) return;
              while (!signal.aborted) {
                const { text, ended, ok } = this.#take();
                if (!ok) break;
                if (ended) return;

                const chunks = new AsyncChannel<Buffer>(64);
                const accepted = await jobs.put(chunks, signal);
                if (!accepted) {
                  chunks.close();
                  return;
                }
                const worker = (async (): Promise<void> => {
                  try {
                    await this.#synthesize(text, async (pcm) => {
                      if (pcm.length === 0) return true;
                      return await chunks.put(Buffer.from(pcm), signal);
                    });
                  } finally {
                    chunks.close();
                  }
                })();
                workers.push(worker);
              }
            }
          } finally {
            jobs.close();
          }
        })();

        try {
          while (true) {
            const jobRes = await jobs.get();
            if (jobRes.done) break;
            const chunks = jobRes.value;
            while (true) {
              const chunkRes = await chunks.get();
              if (chunkRes.done) break;
              if (!(await send(chunkRes.value))) {
                this.cancel();
                break;
              }
            }
            if (signal.aborted) break;
          }
        } finally {
          if (signal.aborted) {
            jobs.close();
          }
          await producer;
          await Promise.allSettled(workers);
        }

        if (signal.aborted) return;
        if (!(await flush())) return;
        completed = true;
        return;
      }

      // Sequential path for batch synthesizers.
      while (!signal.aborted) {
        await this.#waitInput();
        if (signal.aborted) return;
        while (!signal.aborted) {
          const { text, ended, ok } = this.#take();
          if (!ok) break;
          if (ended) {
            if (!(await flush())) return;
            completed = true;
            return;
          }
          await this.#synthesize(text, send);
          if (signal.aborted) return;
        }
      }
    } finally {
      this.#finished = true;
      this.#resolveDone();
      this.#onDone(this, !completed);
    }
  }

  async #synthesize(
    text: string,
    emit: (pcm: Buffer) => boolean | Promise<boolean>,
  ): Promise<void> {
    const signal = this.#controller.signal;
    const key = clipKey(this.voice.id, text);
    const cached = this.#host.clipCache.get(key);
    if (cached !== undefined) {
      if (cached.length > 0) {
        await emit(cached);
      }
      return;
    }

    const tts = this.#host.synthesizer();
    if (tts === undefined) return;

    if (isStreamingSynthesizer(tts)) {
      const inRate = Math.max(SAMPLE_RATE, tts.sampleRate());
      const resampler = new Resampler(inRate);
      const collected: Buffer[] = [];
      let streamed = false;
      let rate = 0;
      try {
        const res = await tts.generateStream(
          text,
          this.voice,
          async (raw: Float32Array) => {
            if (signal.aborted) return false;
            const buf = resampler.push(raw);
            if (buf.length === 0) return true;
            collected.push(buf);
            return await emit(buf);
          },
          signal,
        );
        rate = res.rate;
        streamed = res.streamed;
      } catch (err) {
        if (!signal.aborted) {
          const msg = err instanceof Error ? err.message : String(err);
          this.#host.log(`tts: synthesis failed (voice=${this.voice.id}): ${msg}`);
        }
        return;
      }

      if (streamed) {
        if (signal.aborted) return;
        const tail = resampler.flush();
        if (tail.length > 0) {
          collected.push(tail);
          if (!(await emit(tail))) return;
        }
        if (rate !== inRate || collected.length === 0) return;
        const full = collected.length === 1 ? collected[0]! : Buffer.concat(collected);
        this.#host.clipCache.put(key, full, this.pin);
        return;
      }
      if (signal.aborted) return;
    }

    let samples: Float32Array;
    let rate: number;
    try {
      const res = await tts.generate(text, this.voice, signal);
      samples = res.samples;
      rate = res.rate;
    } catch (err) {
      if (!signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        this.#host.log(`tts: synthesis failed (voice=${this.voice.id}): ${msg}`);
      }
      return;
    }
    if (samples.length === 0 || signal.aborted) return;

    let pcm: Buffer;
    try {
      pcm = synthPcm(samples, rate);
    } catch {
      return;
    }
    if (pcm.length === 0) return;
    this.#host.clipCache.put(key, pcm, this.pin);
    await emit(pcm);
  }
}

export function* chunkPcm(pcm: Buffer, chunkSamples = 2048): Generator<Buffer> {
  const stepBytes = (chunkSamples > 0 ? chunkSamples : 2048) * 2;
  for (let off = 0; off < pcm.length; off += stepBytes) {
    yield pcm.subarray(off, Math.min(off + stepBytes, pcm.length));
  }
}

export class PcmStream {
  readonly id: number;
  readonly done: Promise<void>;
  readonly #host: PlaybackHost;
  readonly #onDone: (stream: PcmStream, aborted: boolean) => void;
  readonly #controller = new AbortController();
  #resolveDone!: () => void;

  constructor(
    host: PlaybackHost,
    id: number,
    onDone: (stream: PcmStream, aborted: boolean) => void = () => undefined,
  ) {
    this.#host = host;
    this.id = id >>> 0;
    this.#onDone = onDone;
    this.done = new Promise<void>((resolve) => {
      this.#resolveDone = resolve;
    });
  }

  get aborted(): boolean {
    return this.#controller.signal.aborted;
  }

  cancel(): void {
    this.#controller.abort();
  }

  async run(chunks: Iterable<Buffer> | AsyncIterable<Buffer>): Promise<void> {
    const signal = this.#controller.signal;
    let completed = false;
    try {
      const pacer = new TtsPacer(PCM_STREAM_MAX_LEAD_MS);
      for await (const chunk of chunks) {
        if (signal.aborted) return;
        if (chunk.length === 0) continue;
        if (
          !(await pacer.wait(signal, chunk.length)) ||
          !(await this.#host.enqueuePcmBlocking(chunk, signal))
        ) {
          this.cancel();
          return;
        }
      }
      if (!signal.aborted) {
        completed = true;
      }
    } catch (err) {
      if (!signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        this.#host.log(`pcm: stream ${this.id} failed: ${msg}`);
      }
    } finally {
      this.#resolveDone();
      this.#onDone(this, !completed);
    }
  }
}

/**
 * Owns one terminal's playback state machine: active/deferred TTS, active PCM
 * streams (metronome/tune/ambient), TTSAck tracking, and held completion events.
 */
export class PlaybackController {
  readonly #host: PlaybackHost;
  #tts: TtsStream | null = null;
  #pcm: PcmStream | null = null;
  #awaitAck = 0;
  #awaitPcm = false;
  #heldDone = 0;
  #heldAborted = false;

  constructor(host: PlaybackHost) {
    this.#host = host;
  }

  isActive(): boolean {
    return this.#awaitAck !== 0 || this.#tts !== null || this.#pcm !== null;
  }

  speakStart(streamId: number, voiceId: string): number {
    const voice = resolveVoice(voiceId);
    const id = streamId !== 0 ? streamId >>> 0 : this.#host.nextStreamId();
    const stream = new TtsStream(this.#host, id, voice, (s, aborted) => {
      if (this.#tts === s) {
        this.#tts = null;
        this.#finishStream(s.id, false, aborted);
      }
    });

    if (this.#pcm !== null || this.#awaitPcm) {
      // Firmware rejects a second stream while a tune/metronome/ambient still owns
      // the playback channel. Buffer the reply until the channel is acknowledged free.
      this.#cancelDeferredTTS();
      const owner = this.#pcm !== null ? this.#pcm.id : this.#awaitAck;
      this.#host.log(`tts: stream ${stream.id} deferred behind pcm ${owner}`);
      this.#tts = stream;
      return id;
    }

    if (this.#tts !== null || this.#awaitAck !== 0 || this.#heldDone !== 0) {
      this.stopAudio(true);
    }
    this.#startTTS(stream);
    return id;
  }

  speakChunk(streamId: number, text: string): void {
    if (this.#tts === null) return;
    if (streamId !== 0 && this.#tts.id !== (streamId >>> 0)) return;
    this.#tts.push(text);
  }

  speakEnd(streamId: number): void {
    if (this.#tts === null) return;
    if (streamId !== 0 && this.#tts.id !== (streamId >>> 0)) return;
    this.#tts.endInput();
  }

  speakOnce(voiceId: string, text: string, pin: boolean): number {
    this.stopAudio(true);
    const id = this.#host.nextStreamId();
    const stream = new TtsStream(this.#host, id, resolveVoice(voiceId), (s, aborted) => {
      if (this.#tts === s) {
        this.#tts = null;
        this.#finishStream(s.id, false, aborted);
      }
    });
    stream.pin = pin;
    stream.push(text);
    stream.endInput();
    this.#startTTS(stream);
    return id;
  }

  startPcmStream(
    streamId: number,
    chunks: Iterable<Buffer> | AsyncIterable<Buffer>,
  ): number {
    if (
      this.#tts !== null ||
      this.#pcm !== null ||
      this.#awaitAck !== 0 ||
      this.#heldDone !== 0
    ) {
      this.stopAudio(true);
    }
    const id = streamId !== 0 ? streamId >>> 0 : this.#host.nextStreamId();
    const stream = new PcmStream(this.#host, id, (s, aborted) => {
      if (this.#pcm === s) {
        this.#pcm = null;
        this.#finishStream(s.id, true, aborted);
      }
    });
    this.#pcm = stream;
    this.#awaitAck = 0;
    this.#awaitPcm = false;
    this.#host.setSpeakingMode(true);

    const launch = (): void => {
      if (this.#pcm !== stream || stream.aborted || this.#host.isClosed()) return;
      const queued = this.#host.enqueueOrdered(
        MsgType.TTSCtrl,
        encodeTTSCtrl({ op: TTSOp.Start, audioId: id }),
      );
      if (!queued) {
        this.#pcm = null;
        stream.cancel();
        this.#cancelDeferredTTS();
        this.#settlePlayback(id, true);
        return;
      }
      void stream.run(chunks);
    };

    if (this.#host.hasFreshUnackedStop()) {
      void this.#host.awaitBoardRecEnd().then(launch);
    } else {
      launch();
    }
    return id;
  }

  handleTTSAck(msg: TTSAckMsg): void {
    const audioId = msg.audioId >>> 0;
    if (this.#awaitAck === 0 || audioId !== this.#awaitAck) {
      // Firmware interrupted a stream that is still open (e.g. record start or link loss).
      if (msg.aborted && this.#pcm !== null && this.#pcm.id === audioId) {
        const s = this.#pcm;
        this.#pcm = null;
        s.cancel();
        this.#awaitAck = 0;
        this.#awaitPcm = false;
        this.#cancelDeferredTTS();
        this.#host.drainPcm();
        this.#settlePlayback(audioId, true);
        return;
      }
      if (msg.aborted && this.#tts !== null && this.#tts.started && this.#tts.id === audioId) {
        this.#host.log(
          `tts: stream ${audioId} aborted before its end (awaiting ${this.#awaitAck})`,
        );
        const s = this.#tts;
        this.#tts = null;
        s.cancel();
        this.#awaitAck = 0;
        this.#awaitPcm = false;
        this.#host.drainPcm();
        this.#settlePlayback(audioId, true);
        return;
      }
      return;
    }

    const id = this.#awaitAck;
    const wasPcm = this.#awaitPcm;
    this.#awaitAck = 0;
    this.#awaitPcm = false;
    this.#host.drainPcm();

    if (wasPcm && this.#tts !== null && !this.#tts.started) {
      const deferred = this.#tts;
      if (this.#host.hasActiveCapture()) {
        this.#cancelDeferredTTS();
        this.#settlePlayback(id, true);
        return;
      }
      // Hold PCM's playback.done until deferred speech finishes so callers stay speaking.
      this.#heldDone = id;
      this.#heldAborted = msg.aborted;
      this.#host.log(`tts: stream ${deferred.id} promoted after pcm ${id} ack`);
      this.#startTTS(deferred);
      return;
    }

    this.#settlePlayback(id, msg.aborted);
  }

  stopAudio(aborted: boolean): void {
    let ttsId = 0;
    if (this.#tts !== null) {
      if (this.#tts.started) {
        ttsId = this.#tts.id;
      }
      const s = this.#tts;
      this.#tts = null;
      s.cancel();
    }
    let pcmId = 0;
    if (this.#pcm !== null) {
      pcmId = this.#pcm.id;
      const s = this.#pcm;
      this.#pcm = null;
      s.cancel();
    }
    const ackId = this.#awaitAck;
    this.#awaitAck = 0;
    this.#awaitPcm = false;
    this.#host.setSpeakingMode(false);
    this.#host.drainPcm();

    for (const sid of [ttsId, pcmId, ackId]) {
      if (sid !== 0) {
        this.#host.sendCtrl(
          MsgType.TTSCtrl,
          encodeTTSCtrl({ op: TTSOp.Stop, audioId: sid }),
        );
        this.#emitPlaybackDone(sid, aborted);
      }
    }
    if (this.#heldDone !== 0) {
      const held = this.#heldDone;
      this.#heldDone = 0;
      this.#heldAborted = false;
      this.#emitPlaybackDone(held, aborted);
    }
  }

  close(): void {
    if (this.#tts !== null) {
      const s = this.#tts;
      this.#tts = null;
      s.cancel();
    }
    if (this.#pcm !== null) {
      const s = this.#pcm;
      this.#pcm = null;
      s.cancel();
    }
    this.#awaitAck = 0;
    this.#awaitPcm = false;
    this.#heldDone = 0;
    this.#heldAborted = false;
  }

  #startTTS(stream: TtsStream): void {
    stream.started = true;
    this.#tts = stream;
    this.#awaitAck = 0;
    this.#awaitPcm = false;
    this.#host.setSpeakingMode(true);

    const launch = (): void => {
      if (this.#tts !== stream || stream.aborted || this.#host.isClosed()) return;
      const queued = this.#host.enqueueOrdered(
        MsgType.TTSCtrl,
        encodeTTSCtrl({ op: TTSOp.Start, audioId: stream.id }),
      );
      if (!queued) {
        this.#tts = null;
        stream.cancel();
        this.#settlePlayback(stream.id, true);
        return;
      }
      void stream.run();
    };

    if (this.#host.hasFreshUnackedStop()) {
      void this.#host.awaitBoardRecEnd().then(launch);
    } else {
      launch();
    }
  }

  #cancelDeferredTTS(): void {
    if (this.#tts !== null && !this.#tts.started) {
      const s = this.#tts;
      this.#tts = null;
      s.cancel();
    }
  }

  #finishStream(id: number, isPcm: boolean, aborted: boolean): void {
    if (aborted) {
      if (isPcm) {
        this.#cancelDeferredTTS();
      }
      this.#settlePlayback(id, true);
      return;
    }
    this.#awaitAck = id;
    this.#awaitPcm = isPcm;
    this.#host.setSpeakingMode(true);
    const queued = this.#host.enqueueOrderedEnd(
      MsgType.TTSCtrl,
      encodeTTSCtrl({ op: TTSOp.End, audioId: id }),
    );
    if (!queued) {
      this.#awaitAck = 0;
      this.#awaitPcm = false;
      if (isPcm) {
        this.#cancelDeferredTTS();
      }
      this.#settlePlayback(id, true);
    }
  }

  #settlePlayback(id: number, aborted: boolean): void {
    this.#host.setSpeakingMode(false);
    if (this.#heldDone !== 0) {
      const held = this.#heldDone;
      const heldAborted = this.#heldAborted;
      this.#heldDone = 0;
      this.#heldAborted = false;
      this.#emitPlaybackDone(held, aborted || heldAborted);
    }
    this.#emitPlaybackDone(id, aborted);
  }

  #emitPlaybackDone(streamId: number, aborted: boolean): void {
    this.#host.emit("playback.done", {
      terminal_id: this.#host.id,
      stream_id: streamId,
      aborted,
      underruns_delta: 0,
    });
  }
}
