// Embedded local Hex STT client (`hex service --embedded` over loopback HTTP, API v2).

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { encodeWav16, normalizePcm16ForStt } from "./dsp.ts";
import type { Transcriber } from "./types.ts";

export const DEFAULT_HEX_STT_MODEL = "parakeet_unified_en";
export const DEFAULT_HEX_STT_LANG = "en";

const HEX_DEFAULT_STARTUP_MS = 15_000;
const HEX_DEFAULT_PREPARE_MS = 5 * 60_000;
const HEX_SHUTDOWN_GRACE_MS = 5_000;
const MAX_HEX_RESPONSE_BYTES = 4 << 20;
const MAX_HEX_STDERR_LINES = 8;

export interface HexSTTConfig {
  binary?: string;
  args?: string[];
  model?: string;
  lang?: string;
  startupTimeoutMs?: number;
  prepareTimeoutMs?: number;
}

interface HexReadyMessage {
  type?: string;
  url?: string;
  token?: string;
  apiVersion?: string;
  pid?: number;
}

interface HexPrepareEvent {
  type?: string;
  message?: string;
  error?: string;
  code?: string;
}

interface HexTranscribeResponse {
  transcript?: string;
  durationMs?: number;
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

function resolveHexBinary(explicit?: string): string {
  const exp = explicit?.trim() ?? "";
  if (exp !== "") {
    if (isRegularFile(exp)) return exp;
    const found = lookPath(exp);
    if (found !== null) return found;
    throw new Error(`hex binary "${exp}" not found`);
  }
  const envBin = (process.env["LARK_HEX_BIN"] ?? "").trim();
  if (envBin !== "") {
    if (isRegularFile(envBin)) return envBin;
    const found = lookPath(envBin);
    if (found !== null) return found;
    throw new Error(`LARK_HEX_BIN "${envBin}" not found`);
  }
  const inPath = lookPath("hex");
  if (inPath !== null) return inPath;
  const home = os.homedir();
  if (home) {
    const candidate = path.join(home, ".local", "bin", "hex");
    if (isRegularFile(candidate)) return candidate;
  }
  throw new Error(
    "hex binary not found; install Hex (https://anoma.ly/hex/install-linux.sh) or set LARK_HEX_BIN",
  );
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

class HexChild {
  readonly proc: ChildProcess;
  url = "";
  token = "";
  exited = false;
  readonly exitPromise: Promise<void>;
  private readonly stderrLines: string[] = [];
  private stderrDone: Promise<void> = Promise.resolve();
  private stopPromise: Promise<void> | null = null;

  constructor(proc: ChildProcess) {
    this.proc = proc;
    this.exitPromise = new Promise<void>((resolve) => {
      const done = (): void => {
        this.exited = true;
        resolve();
      };
      proc.once("close", done);
      proc.once("error", done);
    });
    proc.stdin?.on("error", () => {});
  }

  appendStderr(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (this.stderrLines.length >= MAX_HEX_STDERR_LINES) {
      this.stderrLines.shift();
    }
    this.stderrLines.push(trimmed);
  }

  setStderrDone(done: Promise<void>): void {
    this.stderrDone = done;
  }

  async waitStderr(): Promise<void> {
    await this.stderrDone;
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
      try {
        this.proc.stdin?.end();
      } catch {
        // Ignore broken pipe on already-dead child.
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
          }, HEX_SHUTDOWN_GRACE_MS);
          timer.unref?.();
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      await this.exitPromise;
    })();
    return this.stopPromise;
  }
}

interface HttpResult {
  statusCode: number;
  body: Buffer;
}

/**
 * Transcribes 16 kHz mono s16le PCM through a child `hex service --embedded`
 * helper over loopback HTTP (Hex API v2). Calls are serialized through a 1-slot
 * cancelable gate; closing releases the stdin lifetime lease for clean shutdown.
 */
export class HexSTT implements Transcriber {
  private readonly bin: string;
  private readonly args: string[];
  private readonly model: string;
  private readonly lang: string;
  private readonly startupTimeoutMs: number;
  private readonly prepareTimeoutMs: number;
  private readonly agent: http.Agent;
  private readonly httpsAgent: https.Agent;

  private child: HexChild | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private readonly closeController = new AbortController();

  private gateBusy = false;
  private readonly gateWaiters: Array<{
    grant: () => void;
    reject: (err: Error) => void;
  }> = [];

  private constructor(opts: {
    bin: string;
    args: string[];
    model: string;
    lang: string;
    startupTimeoutMs: number;
    prepareTimeoutMs: number;
  }) {
    this.bin = opts.bin;
    this.args = opts.args;
    this.model = opts.model;
    this.lang = opts.lang;
    this.startupTimeoutMs = opts.startupTimeoutMs;
    this.prepareTimeoutMs = opts.prepareTimeoutMs;
    this.agent = new http.Agent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 30_000 });
    this.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 30_000 });
  }

  static async create(cfg: HexSTTConfig = {}, signal?: AbortSignal): Promise<HexSTT> {
    if (signal?.aborted) {
      throw abortError(signal);
    }
    const bin = resolveHexBinary(cfg.binary);
    const args =
      cfg.args && cfg.args.length > 0 ? [...cfg.args] : ["service", "--embedded"];
    const model =
      cfg.model?.trim() ||
      (process.env["LARK_STT_MODEL"] ?? "").trim() ||
      DEFAULT_HEX_STT_MODEL;
    const lang =
      cfg.lang !== undefined
        ? cfg.lang.trim()
        : (process.env["LARK_STT_LANG"] ?? "").trim() || DEFAULT_HEX_STT_LANG;
    const startupTimeoutMs =
      cfg.startupTimeoutMs && cfg.startupTimeoutMs > 0
        ? cfg.startupTimeoutMs
        : HEX_DEFAULT_STARTUP_MS;
    const prepareTimeoutMs =
      cfg.prepareTimeoutMs && cfg.prepareTimeoutMs > 0
        ? cfg.prepareTimeoutMs
        : HEX_DEFAULT_PREPARE_MS;

    const stt = new HexSTT({
      bin,
      args,
      model,
      lang,
      startupTimeoutMs,
      prepareTimeoutMs,
    });

    try {
      stt.child = await stt.startAndPrepare(signal);
      return stt;
    } catch (err) {
      stt.agent.destroy();
      stt.httpsAgent.destroy();
      throw err;
    }
  }

  private combinedSignal(signal?: AbortSignal): AbortSignal {
    if (!signal) return this.closeController.signal;
    return AbortSignal.any([signal, this.closeController.signal]);
  }

  private async startAndPrepare(signal?: AbortSignal): Promise<HexChild> {
    const child = await this.spawnChild(signal);
    const prepTimeout = AbortSignal.timeout(this.prepareTimeoutMs);
    const prepSignal = signal ? AbortSignal.any([signal, prepTimeout]) : prepTimeout;
    try {
      await this.prepareModel(child, prepSignal);
      return child;
    } catch (err) {
      await child.stop();
      throw err;
    }
  }

  private async spawnChild(signal?: AbortSignal): Promise<HexChild> {
    if (signal?.aborted) {
      throw abortError(signal);
    }
    const proc = spawn(this.bin, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const child = new HexChild(proc);

    const stderrRl = readline.createInterface({ input: proc.stderr });
    stderrRl.on("line", (line) => child.appendStderr(line));
    stderrRl.on("error", () => {});
    child.setStderrDone(
      new Promise<void>((resolve) => {
        stderrRl.once("close", resolve);
      }),
    );

    const stdoutRl = readline.createInterface({ input: proc.stdout });
    let readySettled = false;

    const readyPromise = new Promise<HexReadyMessage>((resolve, reject) => {
      const finishOk = (msg: HexReadyMessage): void => {
        if (readySettled) return;
        readySettled = true;
        stdoutRl.close();
        proc.stdout.resume();
        resolve(msg);
      };
      const finishErr = (err: Error): void => {
        if (readySettled) return;
        readySettled = true;
        stdoutRl.close();
        reject(err);
      };

      proc.once("error", (err) => {
        finishErr(new Error(`hex STT start ${this.bin}: ${err.message}`));
      });

      stdoutRl.on("line", (rawLine) => {
        if (readySettled) return;
        const line = rawLine.trim();
        if (!line) return;
        let parsed: HexReadyMessage;
        try {
          parsed = JSON.parse(line) as HexReadyMessage;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          finishErr(new Error(`hex STT ready decode "${line}": ${msg}`));
          return;
        }
        if (parsed.type !== "ready" || !parsed.url || !parsed.token) {
          finishErr(new Error(`hex STT unexpected handshake: ${line}`));
          return;
        }
        finishOk(parsed);
      });

      stdoutRl.once("close", () => {
        if (!readySettled) {
          finishErr(new Error("hex STT exited before ready"));
        }
      });
    });

    const timeoutSignal = AbortSignal.timeout(this.startupTimeoutMs);
    const waitSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    try {
      const msg = await new Promise<HexReadyMessage>((resolve, reject) => {
        const onAbort = (): void => reject(new Error(`hex STT startup: ${abortError(waitSignal).message}`));
        if (waitSignal.aborted) {
          onAbort();
          return;
        }
        waitSignal.addEventListener("abort", onAbort, { once: true });
        readyPromise.then(
          (res) => {
            waitSignal.removeEventListener("abort", onAbort);
            resolve(res);
          },
          (err: unknown) => {
            waitSignal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
      child.url = msg.url!.replace(/\/+$/, "");
      child.token = msg.token!;
      return child;
    } catch (err) {
      await child.stop();
      await child.waitStderr();
      const tail = child.stderrTail();
      const baseMsg = err instanceof Error ? err.message : String(err);
      if (tail) {
        throw new Error(`${baseMsg} (${tail})`);
      }
      throw err instanceof Error ? err : new Error(baseMsg);
    }
  }

  private async prepareModel(child: HexChild, signal: AbortSignal): Promise<void> {
    let endpoint = `${child.url}/models/${encodeURIComponent(this.model)}/prepare`;
    if (this.lang) {
      endpoint += `?language=${encodeURIComponent(this.lang)}`;
    }
    const url = new URL(endpoint);
    const mod = url.protocol === "https:" ? https : http;
    const agent = url.protocol === "https:" ? this.httpsAgent : this.agent;

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error(`hex STT prepare ${this.model}: ${abortError(signal).message}`));
        return;
      }
      let settled = false;
      const done = (err?: Error): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve();
      };

      const req = mod.request(
        url,
        {
          method: "POST",
          agent,
          headers: {
            Authorization: `Bearer ${child.token}`,
            "Content-Length": "0",
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            const chunks: Buffer[] = [];
            let total = 0;
            res.on("data", (chunk: Buffer) => {
              if (total < 512) {
                const take = Math.min(chunk.length, 512 - total);
                chunks.push(chunk.subarray(0, take));
                total += take;
              }
            });
            res.on("end", () => {
              const snippet = Buffer.concat(chunks).toString("utf8").trim();
              done(new Error(`hex STT prepare ${this.model}: HTTP ${status}: ${snippet}`));
            });
            res.on("error", (err) =>
              done(new Error(`hex STT prepare ${this.model}: ${err.message}`)),
            );
            return;
          }

          let sawOk = false;
          let bytesSeen = 0;
          let leftover = "";

          const handleLine = (rawLine: string): boolean => {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) return true;
            const payload = line.slice(5).trim();
            if (!payload) return true;
            let ev: HexPrepareEvent;
            try {
              ev = JSON.parse(payload) as HexPrepareEvent;
            } catch {
              return true;
            }
            if (ev.type === "ok") {
              sawOk = true;
            } else if (ev.type === "error") {
              const msg =
                ev.message?.trim() ||
                ev.error?.trim() ||
                ev.code?.trim() ||
                payload;
              res.destroy();
              done(new Error(`hex STT prepare ${this.model}: ${msg}`));
              return false;
            }
            return true;
          };

          res.on("data", (chunk: Buffer) => {
            if (settled) return;
            const remaining = MAX_HEX_RESPONSE_BYTES - bytesSeen;
            if (remaining <= 0) return;
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            bytesSeen += slice.length;
            leftover += slice.toString("utf8");
            let nl = leftover.indexOf("\n");
            while (nl !== -1) {
              const line = leftover.slice(0, nl);
              leftover = leftover.slice(nl + 1);
              if (!handleLine(line)) return;
              nl = leftover.indexOf("\n");
            }
          });
          res.on("end", () => {
            if (settled) return;
            if (leftover.length > 0 && !handleLine(leftover)) return;
            if (!sawOk) {
              done(new Error(`hex STT prepare ${this.model} ended without ok event`));
              return;
            }
            done();
          });
          res.on("error", (err) => {
            done(new Error(`hex STT prepare ${this.model} read: ${err.message}`));
          });
        },
      );

      const onAbort = (): void => {
        const err = abortError(signal);
        req.destroy(err);
        done(new Error(`hex STT prepare ${this.model}: ${err.message}`));
      };
      signal.addEventListener("abort", onAbort, { once: true });

      req.on("error", (err) => {
        done(new Error(`hex STT prepare ${this.model}: ${err.message}`));
      });
      req.end();
    });
  }

  private acquireGate(signal?: AbortSignal): Promise<() => void> {
    if (this.closed) {
      return Promise.reject(new Error("hex STT is closed"));
    }
    if (signal?.aborted) {
      return Promise.reject(abortError(signal));
    }

    const makeRelease = (): (() => void) => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = this.gateWaiters.shift();
        if (next) {
          next.grant();
        } else {
          this.gateBusy = false;
        }
      };
    };

    if (!this.gateBusy) {
      this.gateBusy = true;
      return Promise.resolve(makeRelease());
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(makeRelease());
        },
        reject: (err: Error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      const onAbort = (): void => {
        const idx = this.gateWaiters.indexOf(waiter);
        if (idx !== -1) this.gateWaiters.splice(idx, 1);
        reject(abortError(signal));
      };
      this.gateWaiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async ensureChild(signal: AbortSignal): Promise<HexChild> {
    if (this.child !== null && this.child.alive()) {
      return this.child;
    }
    if (this.closed) {
      throw new Error("hex STT is closed");
    }
    const fresh = await this.startAndPrepare(signal);
    if (this.closed) {
      await fresh.stop();
      throw new Error("hex STT is closed");
    }
    const old = this.child;
    this.child = fresh;
    if (old !== null && old !== fresh) {
      await old.stop();
    }
    return fresh;
  }

  private postWav(
    endpoint: string,
    token: string,
    wav: Buffer,
    signal: AbortSignal,
  ): Promise<HttpResult> {
    const url = new URL(endpoint);
    const mod = url.protocol === "https:" ? https : http;
    const agent = url.protocol === "https:" ? this.httpsAgent : this.agent;

    return new Promise<HttpResult>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError(signal));
        return;
      }
      let settled = false;
      const done = (err: Error | null, result?: HttpResult): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(result!);
      };

      const req = mod.request(
        url,
        {
          method: "POST",
          agent,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "audio/wav",
            "Content-Length": String(wav.length),
          },
        },
        (res) => {
          const statusCode = res.statusCode ?? 0;
          const cap = statusCode === 200 ? MAX_HEX_RESPONSE_BYTES : 512;
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            if (total < cap) {
              const take = Math.min(chunk.length, cap - total);
              chunks.push(chunk.subarray(0, take));
              total += take;
            }
          });
          res.on("end", () => {
            done(null, { statusCode, body: Buffer.concat(chunks, total) });
          });
          res.on("error", (err) => done(new Error(`hex STT read: ${err.message}`)));
        },
      );

      const onAbort = (): void => {
        const err = abortError(signal);
        req.destroy(err);
        done(err);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      req.on("error", (err) => done(new Error(`hex STT transcribe: ${err.message}`)));
      req.end(wav);
    });
  }

  async transcribe(pcm16: Buffer, signal?: AbortSignal): Promise<string> {
    if (this.closed) {
      throw new Error("hex STT is closed");
    }
    if (signal?.aborted) {
      throw abortError(signal);
    }

    const aligned =
      (pcm16.length & 1) === 1 ? pcm16.subarray(0, pcm16.length - 1) : pcm16;
    const norm = normalizePcm16ForStt(aligned);
    if (norm === null || norm.length === 0) {
      return "";
    }

    const reqSignal = this.combinedSignal(signal);
    const release = await this.acquireGate(reqSignal);
    try {
      if (this.closed) {
        throw new Error("hex STT is closed");
      }
      const child = await this.ensureChild(reqSignal);
      const wav = encodeWav16(norm);
      const params = new URLSearchParams({ model: this.model });
      if (this.lang) {
        params.set("language", this.lang);
      }
      const endpoint = `${child.url}/transcriptions?${params.toString()}`;

      let backoffMs = 40;
      for (;;) {
        const res = await this.postWav(endpoint, child.token, wav, reqSignal);
        if (res.statusCode === 429) {
          await sleepCancelable(backoffMs, reqSignal);
          if (backoffMs < 100) {
            backoffMs = Math.min(100, backoffMs + 20);
          }
          continue;
        }
        if (res.statusCode !== 200) {
          const snippet = res.body.toString("utf8").trim();
          throw new Error(`hex STT: HTTP ${res.statusCode}: ${snippet}`);
        }
        let parsed: HexTranscribeResponse;
        try {
          parsed = JSON.parse(res.body.toString("utf8")) as HexTranscribeResponse;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`hex STT decode: ${msg}`);
        }
        return (parsed.transcript ?? "").trim();
      }
    } finally {
      release();
    }
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closePromise = (async () => {
      this.closed = true;
      const closeErr = new Error("hex STT is closed");
      this.closeController.abort(closeErr);
      while (this.gateWaiters.length > 0) {
        this.gateWaiters.shift()!.reject(closeErr);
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
