// Local Gradium Phonon TTS streaming client (`ptts-openai-server`).

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { StreamingSynthesizer, Voice } from "./types.ts";
import { DEFAULT_VOICE } from "./voices.ts";

export const PHONON_TTS_RATE = 24000;

const DEFAULT_PHONON_TTS_LANG = "en";
const DEFAULT_PHONON_TTS_QUANT = "q8_0";
const PHONON_TTS_CHUNK_BYTES = 4096; // ~85 ms of 24 kHz s16le mono PCM
const PHONON_DEFAULT_STARTUP_MS = 5 * 60_000;
const PHONON_SHUTDOWN_GRACE_MS = 5_000;
const MAX_PHONON_STDERR_LINES = 10;

export interface PhononTTSConfig {
  binary?: string;
  args?: string[];
  baseURL?: string;
  dataDir?: string;
  model?: string;
  lang?: string;
  quant?: string;
  startupTimeoutMs?: number;
}

function isRegularFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function lookPath(cmd: string): string | null {
  if (cmd.includes(path.sep)) {
    return isExecutableFile(cmd) ? cmd : null;
  }
  const envPath = process.env["PATH"] ?? "";
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, cmd);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function checkBin(p: string): string | null {
  const trimmed = p.trim();
  if (!trimmed) return null;
  if (isRegularFile(trimmed)) return trimmed;
  return lookPath(trimmed);
}

function resolvePhononBinary(explicit?: string, dataDir?: string): string {
  const exp = explicit?.trim() ?? "";
  if (exp !== "") {
    const found = checkBin(exp);
    if (found !== null) return found;
    throw new Error(`phonon binary "${exp}" not found`);
  }
  const envBin = (process.env["LARK_PHONON_BIN"] ?? "").trim();
  if (envBin !== "") {
    const found = checkBin(envBin);
    if (found !== null) return found;
    throw new Error(`LARK_PHONON_BIN "${envBin}" not found`);
  }
  const dir = dataDir?.trim() ?? "";
  if (dir !== "") {
    const found = checkBin(path.join(dir, "bin", "ptts-openai-server"));
    if (found !== null) return found;
  }
  const inPath = lookPath("ptts-openai-server");
  if (inPath !== null) return inPath;
  const home = os.homedir();
  if (home) {
    for (const cand of [
      path.join(home, ".local", "share", "lark", "bin", "ptts-openai-server"),
      path.join(home, ".local", "bin", "ptts-openai-server"),
    ]) {
      const found = checkBin(cand);
      if (found !== null) return found;
    }
  }
  throw new Error(
    "ptts-openai-server binary not found; install via cargo install --git https://github.com/gradium-ai/xn-ptts --tag v0.9.0 ptts-openai-server --root ~/.local/share/lark or set LARK_PHONON_BIN",
  );
}

function pickLoopbackAddr(): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as AddressInfo;
      const result = `127.0.0.1:${addr.port}`;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(result);
      });
    });
  });
}

function abortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.length > 0) return new Error(reason);
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function sleepCancelable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(abortError(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const SPEAKABLE_RE = /[\p{L}\p{N}]/u;

function hasSpeakableText(text: string): boolean {
  return SPEAKABLE_RE.test(text);
}

class PhononChild {
  readonly proc: ChildProcess;
  readonly url: string;
  exited = false;
  exitDesc = "";
  readonly exitPromise: Promise<void>;
  private readonly stderrLines: string[] = [];
  private logsDone: Promise<void> = Promise.resolve();
  private stopPromise: Promise<void> | null = null;

  constructor(proc: ChildProcess, url: string) {
    this.proc = proc;
    this.url = url;
    this.exitPromise = new Promise<void>((resolve) => {
      proc.once("error", (err) => {
        this.exited = true;
        this.exitDesc = err.message;
        resolve();
      });
      proc.once("close", (code, sig) => {
        this.exited = true;
        if (!this.exitDesc) {
          this.exitDesc = sig ? `signal ${sig}` : `exit status ${code ?? 0}`;
        }
        resolve();
      });
    });
  }

  appendLog(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (this.stderrLines.length >= MAX_PHONON_STDERR_LINES) {
      this.stderrLines.shift();
    }
    this.stderrLines.push(trimmed);
  }

  setLogsDone(done: Promise<void>): void {
    this.logsDone = done;
  }

  async waitLogs(): Promise<void> {
    await this.logsDone;
  }

  stderrTail(): string {
    return this.stderrLines.join(" | ");
  }

  alive(): boolean {
    return !this.exited && this.proc.exitCode === null && this.proc.signalCode === null;
  }

  stop(): Promise<void> {
    if (this.stopPromise !== null) return this.stopPromise;
    this.stopPromise = (async () => {
      if (this.alive()) {
        try {
          this.proc.kill("SIGTERM");
        } catch {
          // Already exited.
        }
      }
      if (!this.alive()) {
        await this.exitPromise;
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.exitPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            try {
              this.proc.kill("SIGKILL");
            } catch {
              // Already exited.
            }
            resolve();
          }, PHONON_SHUTDOWN_GRACE_MS);
          timer.unref?.();
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      await this.exitPromise;
    })();
    return this.stopPromise;
  }
}

/**
 * Synthesizes streaming 24 kHz mono PCM via a local `ptts-openai-server`
 * child process (or an explicit baseURL).
 */
export class PhononTTS implements StreamingSynthesizer {
  private readonly bin: string;
  private readonly customArgs: string[];
  private readonly staticURL: string;
  private readonly model: string;
  private readonly lang: string;
  private readonly quant: string;
  private readonly startupTimeoutMs: number;
  private readonly agent: http.Agent;
  private readonly httpsAgent: https.Agent;

  private child: PhononChild | null = null;
  private respawnInFlight: Promise<PhononChild> | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private readonly closeController = new AbortController();

  private constructor(opts: {
    bin: string;
    customArgs: string[];
    staticURL: string;
    model: string;
    lang: string;
    quant: string;
    startupTimeoutMs: number;
  }) {
    this.bin = opts.bin;
    this.customArgs = opts.customArgs;
    this.staticURL = opts.staticURL;
    this.model = opts.model;
    this.lang = opts.lang;
    this.quant = opts.quant;
    this.startupTimeoutMs = opts.startupTimeoutMs;
    this.agent = new http.Agent({ keepAlive: true, maxSockets: 4, keepAliveMsecs: 30_000 });
    this.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 4, keepAliveMsecs: 30_000 });
  }

  static async create(cfg: PhononTTSConfig = {}, signal?: AbortSignal): Promise<PhononTTS> {
    if (signal?.aborted) {
      throw abortError(signal);
    }
    const staticURL = (cfg.baseURL ?? process.env["LARK_PHONON_URL"] ?? "")
      .trim()
      .replace(/\/+$/, "");
    const bin = staticURL === "" ? resolvePhononBinary(cfg.binary, cfg.dataDir) : "";
    const model = (cfg.model ?? process.env["LARK_TTS_MODEL"] ?? "").trim();
    const lang =
      cfg.lang?.trim() ||
      (process.env["LARK_TTS_LANG"] ?? "").trim() ||
      DEFAULT_PHONON_TTS_LANG;
    const quant =
      cfg.quant?.trim() ||
      (process.env["LARK_PHONON_QUANT"] ?? "").trim() ||
      DEFAULT_PHONON_TTS_QUANT;
    const startupTimeoutMs =
      cfg.startupTimeoutMs && cfg.startupTimeoutMs > 0
        ? cfg.startupTimeoutMs
        : PHONON_DEFAULT_STARTUP_MS;

    const tts = new PhononTTS({
      bin,
      customArgs: cfg.args ? [...cfg.args] : [],
      staticURL,
      model,
      lang,
      quant,
      startupTimeoutMs,
    });

    if (staticURL === "") {
      try {
        tts.child = await tts.spawnChild(signal);
      } catch (err) {
        tts.agent.destroy();
        tts.httpsAgent.destroy();
        throw err;
      }
    }
    return tts;
  }

  sampleRate(): number {
    return PHONON_TTS_RATE;
  }

  private combinedSignal(signal?: AbortSignal): AbortSignal {
    if (!signal) return this.closeController.signal;
    return AbortSignal.any([signal, this.closeController.signal]);
  }

  private probeHealth(baseURL: string, signal: AbortSignal): Promise<boolean> {
    const url = new URL(`${baseURL}/health`);
    const mod = url.protocol === "https:" ? https : http;
    const agent = url.protocol === "https:" ? this.httpsAgent : this.agent;
    const probeTimeout = AbortSignal.timeout(500);
    const probeSignal = AbortSignal.any([signal, probeTimeout]);

    return new Promise<boolean>((resolve) => {
      if (probeSignal.aborted) {
        resolve(false);
        return;
      }
      let settled = false;
      const done = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        probeSignal.removeEventListener("abort", onAbort);
        resolve(ok);
      };

      const req = mod.request(url, { method: "GET", agent }, (res) => {
        res.resume();
        res.once("end", () => done(res.statusCode === 200));
        res.once("error", () => done(false));
      });
      const onAbort = (): void => {
        req.destroy();
        done(false);
      };
      probeSignal.addEventListener("abort", onAbort, { once: true });
      req.once("error", () => done(false));
      req.end();
    });
  }

  private async spawnChild(signal?: AbortSignal): Promise<PhononChild> {
    if (signal?.aborted) {
      throw abortError(signal);
    }
    const addr = await pickLoopbackAddr();
    let args: string[];
    if (this.customArgs.length > 0) {
      args = this.customArgs.map((a) => a.replaceAll("{addr}", addr));
    } else {
      args = [
        "--addr",
        addr,
        "--lang",
        this.lang,
        "--quant",
        this.quant,
        "--voice",
        DEFAULT_VOICE,
        "--max-concurrent-requests",
        "2",
        "--ignore-speed",
      ];
      if (this.model) {
        args.push("--model", this.model);
      }
    }

    const proc = spawn(this.bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const child = new PhononChild(proc, `http://${addr}`);

    const outRl = readline.createInterface({ input: proc.stdout });
    outRl.on("line", (line) => child.appendLog(line));
    outRl.on("error", () => {});

    const errRl = readline.createInterface({ input: proc.stderr });
    errRl.on("line", (line) => child.appendLog(line));
    errRl.on("error", () => {});

    child.setLogsDone(
      Promise.all([
        new Promise<void>((resolve) => outRl.once("close", resolve)),
        new Promise<void>((resolve) => errRl.once("close", resolve)),
      ]).then(() => {}),
    );

    const timeoutSignal = AbortSignal.timeout(this.startupTimeoutMs);
    const startSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    for (;;) {
      if (await this.probeHealth(child.url, startSignal)) {
        return child;
      }
      if (!child.alive()) {
        await child.exitPromise;
        await child.waitLogs();
        const tail = child.stderrTail();
        throw new Error(
          tail
            ? `phonon TTS exited before ready: ${child.exitDesc} (${tail})`
            : `phonon TTS exited before ready: ${child.exitDesc}`,
        );
      }
      if (startSignal.aborted) {
        await child.stop();
        await child.waitLogs();
        const tail = child.stderrTail();
        const msg = abortError(startSignal).message;
        throw new Error(
          tail ? `phonon TTS startup: ${msg} (${tail})` : `phonon TTS startup: ${msg}`,
        );
      }
      try {
        await Promise.race([child.exitPromise, sleepCancelable(100, startSignal)]);
      } catch {
        // Re-checked at top of loop.
      }
    }
  }

  private async baseURL(signal: AbortSignal): Promise<string> {
    if (this.staticURL !== "") {
      return this.staticURL;
    }
    if (this.child !== null && this.child.alive()) {
      return this.child.url;
    }
    if (this.closed) {
      throw new Error("phonon TTS is closed");
    }
    if (this.respawnInFlight === null) {
      const p = this.spawnChild(this.closeController.signal)
        .then(async (fresh) => {
          if (this.closed) {
            await fresh.stop();
            throw new Error("phonon TTS is closed");
          }
          this.child = fresh;
          return fresh;
        })
        .finally(() => {
          if (this.respawnInFlight === p) {
            this.respawnInFlight = null;
          }
        });
      this.respawnInFlight = p;
    }
    const fresh = await new Promise<PhononChild>((resolve, reject) => {
      const onAbort = (): void => reject(abortError(signal));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.respawnInFlight!.then(
        (c) => {
          signal.removeEventListener("abort", onAbort);
          resolve(c);
        },
        (err: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
    return fresh.url;
  }

  async generate(
    text: string,
    voice: Voice,
    signal?: AbortSignal,
  ): Promise<{ samples: Float32Array; rate: number }> {
    const chunks: Float32Array[] = [];
    let total = 0;
    const { rate } = await this.generateStream(
      text,
      voice,
      (chunk) => {
        chunks.push(chunk);
        total += chunk.length;
        return true;
      },
      signal,
    );
    const samples = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      samples.set(chunk, offset);
      offset += chunk.length;
    }
    return { samples, rate };
  }

  async generateStream(
    text: string,
    voice: Voice,
    emit: (chunk: Float32Array) => boolean | Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<{ rate: number; streamed: boolean }> {
    if (this.closed) {
      throw new Error("phonon TTS is closed");
    }
    if (signal?.aborted) {
      throw abortError(signal);
    }

    const trimmed = text.trim();
    if (!hasSpeakableText(trimmed)) {
      return { rate: PHONON_TTS_RATE, streamed: true };
    }

    const voiceId = voice.id.trim() || DEFAULT_VOICE;
    const lang = voice.lang.trim() || this.lang;
    const reqSignal = this.combinedSignal(signal);
    const base = await this.baseURL(reqSignal);

    const payload: Record<string, string> = {
      input: trimmed,
      voice: voiceId,
      response_format: "pcm",
    };
    if (lang) {
      payload["language"] = lang;
    }
    const bodyBuf = Buffer.from(JSON.stringify(payload), "utf8");
    const url = new URL(`${base}/v1/audio/speech`);
    const mod = url.protocol === "https:" ? https : http;
    const agent = url.protocol === "https:" ? this.httpsAgent : this.agent;

    const { req, res } = await new Promise<{
      req: http.ClientRequest;
      res: http.IncomingMessage;
    }>((resolve, reject) => {
      if (reqSignal.aborted) {
        reject(abortError(reqSignal));
        return;
      }
      let settled = false;
      const done = (
        err: Error | null,
        pair?: { req: http.ClientRequest; res: http.IncomingMessage },
      ): void => {
        if (settled) return;
        settled = true;
        reqSignal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(pair!);
      };

      const request = mod.request(
        url,
        {
          method: "POST",
          agent,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(bodyBuf.length),
          },
        },
        (response) => done(null, { req: request, res: response }),
      );
      const onAbort = (): void => {
        const err = abortError(reqSignal);
        request.destroy(err);
        done(err);
      };
      reqSignal.addEventListener("abort", onAbort, { once: true });
      request.once("error", (err) => done(new Error(`phonon TTS request: ${err.message}`)));
      request.end(bodyBuf);
    });

    if (reqSignal.aborted) {
      res.destroy();
      req.destroy();
      throw abortError(reqSignal);
    }
    const onStreamAbort = (): void => {
      const err = abortError(reqSignal);
      res.destroy(err);
      req.destroy(err);
    };
    reqSignal.addEventListener("abort", onStreamAbort, { once: true });

    try {
      const status = res.statusCode ?? 0;
      if (status !== 200) {
        const chunks: Buffer[] = [];
        let total = 0;
        try {
          for await (const raw of res) {
            if (reqSignal.aborted) {
              throw abortError(reqSignal);
            }
            const buf = raw as Buffer;
            if (total < 512) {
              const take = Math.min(buf.length, 512 - total);
              chunks.push(buf.subarray(0, take));
              total += take;
            }
          }
        } catch (err) {
          if (reqSignal.aborted) {
            throw abortError(reqSignal);
          }
          // Ignore stream errors on non-200 error body.
        }
        if (reqSignal.aborted) {
          throw abortError(reqSignal);
        }
        const snippet = Buffer.concat(chunks, total).toString("utf8").trim();
        throw new Error(`phonon TTS: HTTP ${status}: ${snippet}`);
      }

      let carry: number | null = null;
      try {
        for await (const raw of res) {
          if (reqSignal.aborted) {
            throw abortError(reqSignal);
          }
          const rawBuf = raw as Buffer;
          const buf: Buffer =
            carry !== null ? Buffer.concat([Buffer.from([carry]), rawBuf]) : rawBuf;
          carry = null;

          if (buf.length < 2) {
            if (buf.length === 1) carry = buf[0]!;
            continue;
          }

          let offset = 0;
          while (offset + 1 < buf.length) {
            const availEven = (buf.length - offset) & ~1;
            const take = Math.min(PHONON_TTS_CHUNK_BYTES, availEven);
            const samples = take >> 1;
            const floats = new Float32Array(samples);
            for (let i = 0; i < samples; i++) {
              floats[i] = buf.readInt16LE(offset + i * 2) / 32768.0;
            }
            offset += take;
            const keepGoing = await emit(floats);
            if (!keepGoing) {
              res.destroy();
              req.destroy();
              return { rate: PHONON_TTS_RATE, streamed: true };
            }
          }
          if (offset < buf.length) {
            carry = buf[offset]!;
          }
        }
        return { rate: PHONON_TTS_RATE, streamed: true };
      } catch (err) {
        if (reqSignal.aborted) {
          throw abortError(reqSignal);
        }
        throw err instanceof Error ? err : new Error(`phonon TTS stream read: ${String(err)}`);
      }
    } finally {
      reqSignal.removeEventListener("abort", onStreamAbort);
    }
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closePromise = (async () => {
      this.closed = true;
      this.closeController.abort(new Error("phonon TTS is closed"));
      if (this.respawnInFlight !== null) {
        await this.respawnInFlight.catch(() => {});
      }
      const child = this.child;
      this.child = null;
      if (child !== null) {
        await child.stop();
      }
      this.agent.destroy();
      this.httpsAgent.destroy();
    })();
    return this.closePromise;
  }
}
