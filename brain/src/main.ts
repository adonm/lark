// Unified Lark host entry point: compose the in-process Edge (TCP v2 terminal
// server + Hex STT + Phonon TTS + Silero/SmartTurn + pixel renderer), embedded
// OpenCode Brain, Router, Delta Chat, Portraits, Remote Controls, Timers, and
// HTTP server in one Node 26 process, shutting everything down in reverse order.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LarkDb } from "./db.ts";
import { Edge, type EdgeConfig } from "./edge/edge.ts";
import { DEFAULT_DEVICE_PORT } from "./edge/proto.ts";
import { Brain } from "./opencode.ts";
import { Library } from "./library.ts";
import { CHIMES, TIMER_TUNE_TEMPO, TimerScheduler, timerNotesToTune, type Chime, type Timer } from "./timers.ts";
import { DcService } from "./deltachat.ts";
import { PortraitManager } from "./portraits.ts";
import { CaptureStore } from "./capture.ts";
import { RemoteManager, resolveTunnelBin } from "./remote.ts";
import { Router, resolveCompanionTarget } from "./router.ts";
import { startHttp, type RunningHttp } from "./http.ts";
import type { AudioOps, DisplayOps, LedOps } from "./tools.ts";
import { errMessage } from "./util.ts";

export interface RuntimeConfig {
  directory: string;
  dataDir: string;
  dbPath: string;
  adminToken: string;
  host: string;
  port: number;
  edgeHost: string;
  edgePort: number;
  relay: string;
  dcBin: string | undefined;
  llmBaseURL: string | undefined;
  llmModel: string;
  modelPrimary?: string;
  modelFallback?: string;
  modelDeep?: string;
  agentFile: string;
  libraryDir: string;
  tunnelBin: string | undefined;
  opencodeDataDir: string;
}

export interface RuntimeOptions {
  config: RuntimeConfig;
  log?: (line: string) => void;
  /** Optional overrides passed directly to the in-process Edge (e.g. test doubles). */
  edge?: Partial<EdgeConfig>;
}

export interface Runtime {
  config: RuntimeConfig;
  db: LarkDb;
  edge: Edge;
  brain: Brain;
  router: Router;
  timers: TimerScheduler;
  dc: DcService | undefined;
  portraits: PortraitManager;
  remote: RemoteManager;
  captures: CaptureStore;
  http: RunningHttp;
  close(): Promise<void>;
}

function env(name: string, fallback = ""): string {
  const value = process.env[name];
  return value === undefined ? fallback : value;
}

function bool(name: string): boolean {
  return /^(1|true|yes|on)$/i.test(env(name));
}

export function defaultDataDir(): string {
  return env("LARK_DATA_DIR", join(homedir(), ".local", "share", "lark"));
}

function loadToken(dataDir: string): string {
  const fromEnv = env("LARK_TOKEN");
  if (fromEnv !== "") return fromEnv;
  const path = join(dataDir, "token");
  try {
    const stored = readFileSync(path, "utf8").trim();
    if (stored !== "") return stored;
  } catch {
    // First start creates a token below.
  }
  const token = randomBytes(24).toString("hex");
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  return token;
}

export function configFromEnv(): RuntimeConfig {
  const dataDir = resolve(defaultDataDir());
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const directory = resolve(env("LARK_DIRECTORY", process.cwd()));
  const port = Number.parseInt(env("LARK_PORT", "8765"), 10);
  const rawEdgePort = env("LARK_DEVICE_PORT") || env("LARK_EDGE_PORT") || String(DEFAULT_DEVICE_PORT);
  const edgePort = Number.parseInt(rawEdgePort, 10);
  const dcBin =
    env("LARK_DC_RPC_BIN") ||
    (existsSync("/usr/local/bin/deltachat-rpc-server") ? "/usr/local/bin/deltachat-rpc-server" : "deltachat-rpc-server");
  const tunnelBin = resolveTunnelBin();
  return {
    directory,
    dataDir,
    dbPath: env("LARK_DB_PATH", join(dataDir, "lark.db")),
    adminToken: loadToken(dataDir),
    host: env("LARK_HOST", "127.0.0.1"),
    port: Number.isInteger(port) && port >= 0 ? port : 8765,
    edgeHost: env("LARK_EDGE_HOST", "0.0.0.0"),
    edgePort: Number.isInteger(edgePort) && edgePort >= 0 ? edgePort : DEFAULT_DEVICE_PORT,
    relay: env("LARK_CHATMAIL_RELAY", "nine.testrun.org"),
    dcBin: bool("LARK_DISABLE_DC") ? undefined : dcBin,
    llmBaseURL: env("LARK_LLM_BASE_URL") || undefined,
    llmModel: env("LARK_LLM_MODEL", "mock"),
    ...(env("LARK_MODEL_PRIMARY") === "" ? {} : { modelPrimary: env("LARK_MODEL_PRIMARY") }),
    ...(env("LARK_MODEL_FALLBACK") === "" ? {} : { modelFallback: env("LARK_MODEL_FALLBACK") }),
    ...(env("LARK_MODEL_DEEP") === "" ? {} : { modelDeep: env("LARK_MODEL_DEEP") }),
    agentFile: env("LARK_AGENT_FILE", resolve(import.meta.dirname, "../../agents/lark.md")),
    libraryDir: env("LARK_LIBRARY_DIR", join(dataDir, "library")),
    tunnelBin: env("LARK_DISABLE_TUNNELS") === "1" ? undefined : tunnelBin,
    opencodeDataDir: env("LARK_OPENCODE_DIR", join(dataDir, "opencode")),
  };
}

function isChime(value: string): value is Chime {
  return (CHIMES as readonly string[]).includes(value);
}

export async function startRuntime(options: RuntimeOptions): Promise<Runtime> {
  const config = options.config;
  const log = options.log ?? ((line: string) => process.stderr.write(`lark: ${line}\n`));
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(config.opencodeDataDir, { recursive: true, mode: 0o700 });
  const db = new LarkDb(config.dbPath);
  const library = new Library(config.libraryDir);
  const edge = new Edge({
    host: config.edgeHost,
    port: config.edgePort,
    token: config.adminToken,
    dataDir: config.dataDir,
    log,
    ...options.edge,
  });

  let router: Router | undefined;
  let portraitsRef: PortraitManager | undefined;
  const requireRouter = (): Router => {
    if (router === undefined) throw new Error("router is not ready");
    return router;
  };

  const timers = new TimerScheduler(db, {
    onChange: () => {
      void router?.refreshTimerCaptions().catch(() => undefined);
    },
    onFire: (timer: Timer) => {
      if (router === undefined) return;
      const terminal = router.terminalForCompanion(timer.companionId);
      if (terminal === undefined) {
        log(`timer ${timer.id} fired for ${timer.companionId}, but no terminal is online`);
        return;
      }
      if (isChime(timer.chime)) {
        log(`timer ${timer.id} chime ${timer.chime}`);
        edge.chime(terminal, timer.chime);
      }
      if (timer.notes.length > 0) {
        const tune = timerNotesToTune(timer.notes);
        if (tune.length > 0) {
          void router.audioTune(timer.companionId, TIMER_TUNE_TEMPO, "chime", tune, timer.label).catch((error: unknown) => {
            log(`timer ${timer.id} notes: ${errMessage(error)}`);
          });
        }
      }
      if (timer.wakeAgent) {
        void router.wakeTimer(timer);
        return;
      }
      void router.speakPhrase(terminal, timer.say === "" ? timer.label : timer.say);
    },
  });

  const provider =
    config.llmBaseURL === undefined
      ? undefined
      : { id: "larkmock", baseURL: config.llmBaseURL, models: [config.llmModel] };
  const modelSpec = provider === undefined ? undefined : `larkmock/${config.llmModel}`;
  const audio: AudioOps = {
    metronome: (companionId, bpm, beats, durationS) => requireRouter().audioMetronome(companionId, bpm, beats, durationS),
    tune: (companionId, tempo, style, notes, title) => requireRouter().audioTune(companionId, tempo, style, notes, title),
    ambient: (companionId, kind, durationS, sleepDim) => requireRouter().audioAmbient(companionId, kind, durationS, sleepDim),
    stop: (companionId) => requireRouter().audioStop(companionId),
  };
  const display: DisplayOps = {
    show: (companionId, screen, durationS) => {
      const terminalId = requireRouter().terminalForCompanion(companionId);
      if (terminalId === undefined) return { ok: false, error: "terminal is offline" };
      return requireRouter().showCustomScreen(terminalId, screen, durationS);
    },
    brightness: (companionId, level) => {
      const terminalId = requireRouter().terminalForCompanion(companionId);
      if (terminalId === undefined) return { ok: false, error: "terminal is offline" };
      return requireRouter().setTerminalBrightness(terminalId, level);
    },
    clear: (companionId) => {
      const terminalId = requireRouter().terminalForCompanion(companionId);
      if (terminalId === undefined) return { ok: false, error: "terminal is offline" };
      return requireRouter().clearCustomScreen(terminalId);
    },
  };
  const led: LedOps = {
    set: (companionId, cmd, durationS) => {
      const terminalId = requireRouter().terminalForCompanion(companionId);
      if (terminalId === undefined) return { ok: false, error: "terminal is offline" };
      return requireRouter().setTerminalLed(terminalId, cmd, durationS);
    },
  };
  const envModels = {
    ...(config.modelPrimary === undefined ? {} : { primary: config.modelPrimary }),
    ...(config.modelFallback === undefined ? {} : { fallback: config.modelFallback }),
    ...(config.modelDeep === undefined ? {} : { deep: config.modelDeep }),
  };
  const brain = await Brain.create({
    directory: config.directory,
    dataDir: config.opencodeDataDir,
    db,
    library,
    timers,
    audio,
    display,
    led,
    hardwareInfo: (terminalId) => router?.hardwareInfo(terminalId),
    agentFile: config.agentFile,
    ...(provider === undefined ? {} : { provider }),
    ...(modelSpec !== undefined
      ? { models: { primary: modelSpec, fallback: modelSpec, deep: modelSpec } }
      : Object.keys(envModels).length > 0
        ? { models: envModels }
        : {}),
    onLog: (line) => log(line),
    terminalForCompanion: (companionId) => router?.terminalForCompanion(companionId),
    setVolume: (terminalId, volume) => router?.setVolume(terminalId, volume),
    refreshCompanion: async (companionId) => {
      await router?.refreshCompanion(companionId);
    },
    onMemoryChange: () => {
      router?.notify();
    },
    requestPortrait: (companionId, spec) => {
      if (portraitsRef === undefined || !portraitsRef.available) {
        throw new Error("portrait generation is unavailable; set LARK_IMAGE_API_KEY");
      }
      void portraitsRef.request(companionId, spec).catch((error: unknown) => {
        log(`portrait ${companionId}: ${errMessage(error)}`);
      });
    },
    onEmit: (event) => {
      if (router === undefined || event.say === undefined) return;
      const to = event.to?.trim() ?? "";
      const lower = to.toLowerCase();
      if (lower === "all" || lower === "everyone" || lower === "all rooms") {
        void router.broadcast(event.say);
        return;
      }
      if (to !== "") {
        const resolved = resolveCompanionTarget(db, to);
        void router.sayNow(resolved?.id ?? to, event.say);
      } else {
        const first = router.defaultCompanion();
        if (first !== undefined) void router.sayNow(first.id, event.say);
      }
    },
  });

  const portraits = new PortraitManager({
    db,
    edge,
    dataDir: config.dataDir,
    log,
    onReady: async (companionId) => {
      await router?.refreshCompanion(companionId);
    },
    announce: async (companionId, text) => {
      await router?.sayNow(companionId, text);
    },
  });
  portraitsRef = portraits;

  const remote = new RemoteManager({
    db,
    localPort: config.port,
    ...(config.tunnelBin === undefined ? {} : { bin: config.tunnelBin }),
    log,
  });

  const dc =
    config.dcBin === undefined
      ? undefined
      : new DcService({
          db,
          edge,
          relay: config.relay,
          bin: config.dcBin,
          accountsDir: join(config.dataDir, "deltachat"),
          log,
          remote,
          onTurn: async (turn) => await router?.notifyDcTurn(turn),
          onSay: async (companionId, text) => (await router?.sayNow(companionId, text)) ?? false,
        });

  router = new Router({
    db,
    edge,
    brain,
    portraits,
    ...(dc === undefined ? {} : { dc }),
    log,
  });
  timers.start();

  const captures = new CaptureStore({
    dir: join(config.dataDir, "debug"),
    edge,
    terminalForCompanion: (companionId) => router?.terminalForCompanion(companionId),
    companionForTerminal: (terminalId) => router?.companionForTerminal(terminalId)?.id,
    log,
  });

  let http: RunningHttp | undefined;
  let closed = false;
  // Reverse startup order; a failing closer must not strand the rest.
  const closers: Array<() => Promise<void> | void> = [
    () => http?.close(),
    () => timers.stop(),
    () => dc?.close(),
    () => router?.close(),
    () => edge.close(),
    () => brain.close(),
    () => remote.close(),
    () => library.close(),
    () => db.close(),
  ];
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const stop of closers) {
      try {
        await stop();
      } catch (error) {
        log(`close: ${errMessage(error)}`);
      }
    }
  };

  try {
    await edge.start();
    if (dc !== undefined) {
      void dc.start().catch((error: unknown) => log(`Delta Chat: ${errMessage(error)}`));
    }
    http = await startHttp({
      host: config.host,
      port: config.port,
      adminToken: config.adminToken,
      dataDir: config.dataDir,
      db,
      edge,
      router,
      remote,
      captures,
      timers,
      ...(dc === undefined ? {} : { dc }),
      portraits,
      libraryDir: config.libraryDir,
      opencode: true,
      models: {
        get: () => brain.models(),
        set: (patch) => brain.setModels(patch),
      },
    });
  } catch (error) {
    await close();
    throw error;
  }

  return {
    config,
    db,
    edge,
    brain,
    router,
    timers,
    dc,
    portraits,
    remote,
    captures,
    http,
    close,
  };
}

export async function main(): Promise<void> {
  const runtime = await startRuntime({
    config: configFromEnv(),
    log: (line) => process.stderr.write(`lark: ${line}\n`),
  });
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`lark: ${signal}, shutting down\n`);
    void runtime
      .close()
      .then(() => {
        process.exit(0);
      })
      .catch((error: unknown) => {
        process.stderr.write(`lark: shutdown failed: ${String(error)}\n`);
        process.exit(1);
      });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.stderr.write(
    `lark: listening on http://${runtime.config.host}:${runtime.http.port}, devices tcp ${runtime.config.edgeHost}:${runtime.edge.port}\n`,
  );
}

const invoked = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invoked === fileURLToPath(import.meta.url)) {
  await main().catch((error: unknown) => {
    process.stderr.write(`lark: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
