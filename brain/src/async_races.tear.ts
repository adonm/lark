// Deep async interleaving Tear model for Router, PortraitManager, and
// CaptureStore. Uses concurrency: 3 + deterministic microtask yields across
// every await boundary to expose real mid-turn races.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { CaptureStore } from "./capture.ts";
import { LarkDb } from "./db.ts";
import type { EdgeEventMap, Screen } from "./edge_client.ts";
import type { SpeculationHandle, TurnDelta, TurnResult } from "./opencode.ts";
import { PortraitManager } from "./portraits.ts";
import { Router, type RouterDc, type RouterEdge, type TurnBrain } from "./router.ts";
import type { SongMatch } from "./song_id.ts";

async function yieldMicrotasks(turns = 2): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function fakePng(width = 1024, height = 1024): Buffer {
  const buf = Buffer.alloc(32);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

const VALID_PNG = fakePng(1024, 1024);

const TWO_BRANCH_STORY = `:: StoryTitle
Two Paths

:: Start
You stand at a fork.
[[Left -> LeftPath]]
[[Right -> RightPath]]

:: LeftPath {"end": true}
You went left.

:: RightPath {"end": true}
You went right.
`;

class YieldingEdge implements RouterEdge {
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly screens = new Map<string, Screen[]>();
  readonly spoken: Array<{ terminalId: string; streamId: number; text: string }> = [];
  readonly activeCaptures = new Map<string, string>(); // terminalId -> outPath
  #streamSeq = 100;

  on<K extends keyof EdgeEventMap>(name: K, listener: (event: EdgeEventMap[K]) => void): () => void;
  on(name: "disconnected", listener: () => void): () => void;
  on(name: string, listener: (event: never) => void): () => void {
    const set = this.#listeners.get(name) ?? new Set();
    set.add(listener as (event: unknown) => void);
    this.#listeners.set(name, set);
    return () => set.delete(listener as (event: unknown) => void);
  }

  emit<K extends keyof EdgeEventMap>(name: K, event: EdgeEventMap[K]): void {
    for (const fn of [...(this.#listeners.get(name) ?? [])]) fn(event);
  }

  async render(terminalId: string, screen: Screen): Promise<void> {
    await yieldMicrotasks(2);
    const list = this.screens.get(terminalId) ?? [];
    list.push(screen);
    this.screens.set(terminalId, list);
  }

  async speakStart(terminalId: string, streamId: number, _voice: string): Promise<void> {
    await yieldMicrotasks(2);
    this.spoken.push({ terminalId, streamId, text: "" });
  }

  speakChunk(terminalId: string, streamId: number, text: string): void {
    this.spoken.push({ terminalId, streamId, text });
  }

  speakEnd(_terminalId: string, _streamId: number): void {}

  async stopAudio(_terminalId: string): Promise<void> {
    await yieldMicrotasks(2);
  }

  chime(_terminalId: string, _kind: string): void {}
  power(_terminalId: string, _brightness: number): void {}
  volume(_terminalId: string, _level: number): void {}

  async recStart(_terminalId: string): Promise<void> {
    await yieldMicrotasks(1);
  }

  async recCancel(_terminalId: string): Promise<void> {
    await yieldMicrotasks(1);
  }

  previewVoice(_terminalId: string, _voice: string): void {}

  async metronome(_terminalId: string, _bpm: number, _beats: number, _durationS: number): Promise<number> {
    await yieldMicrotasks(3);
    return ++this.#streamSeq;
  }

  async playTune(_terminalId: string, _tempo: number, _style: string, _notes: unknown[]): Promise<number> {
    await yieldMicrotasks(3);
    return ++this.#streamSeq;
  }

  async captureStart(terminalId: string, outPath: string, _seconds: number): Promise<void> {
    await yieldMicrotasks(2);
    this.activeCaptures.set(terminalId, outPath);
  }

  async captureStop(terminalId: string): Promise<void> {
    await yieldMicrotasks(1);
    const outPath = this.activeCaptures.get(terminalId);
    if (outPath !== undefined) {
      this.activeCaptures.delete(terminalId);
      this.emit("capture.done", { terminal_id: terminalId, capture_id: "c", path: outPath, seconds: 0, error: "cancelled" });
    }
  }

  async transcribe(_path: string): Promise<string> {
    await yieldMicrotasks(4);
    return "transcribed clip";
  }

  async normalizePortrait(dir: string): Promise<number> {
    await yieldMicrotasks(3);
    writeFileSync(join(dir, "idle.rgba"), Buffer.from([1, 2, 3, 4]));
    return 1;
  }
}

class YieldingBrain implements TurnBrain {
  activeTurns = 0;
  maxConcurrentTurns = 0;
  totalTurnsStarted = 0;
  readonly seenPrompts: string[] = [];
  #sessionSeq = 0;

  async createSession(companion: { id: string }): Promise<string> {
    await yieldMicrotasks(1);
    return `ses_${companion.id}_${++this.#sessionSeq}`;
  }

  async sessionExists(_sessionID: string): Promise<boolean> {
    return true;
  }

  async setCompanion(): Promise<void> {
    await yieldMicrotasks(1);
  }

  async *runTurn(input: { sessionID: string; text: string }, signal?: AbortSignal): AsyncGenerator<TurnDelta, TurnResult> {
    this.totalTurnsStarted++;
    this.seenPrompts.push(input.text);
    this.activeTurns++;
    if (this.activeTurns > this.maxConcurrentTurns) this.maxConcurrentTurns = this.activeTurns;
    try {
      await yieldMicrotasks(2);
      if (signal?.aborted) throw new Error("aborted");
      yield { type: "delta", text: "Hello there. " };
      await yieldMicrotasks(2);
      if (signal?.aborted) throw new Error("aborted");
      yield { type: "delta", text: "Nice to hear you." };
      return {
        sessionID: input.sessionID,
        text: "Hello there. Nice to hear you.",
        model: { providerID: "mock", id: "m1" },
        llmFirstMs: 1,
        llmTotalMs: 2,
      };
    } finally {
      this.activeTurns--;
    }
  }

  startSpeculate(input: { sessionID: string; text: string }, onDelta?: (delta: string) => void): SpeculationHandle {
    let aborted = false;
    const result = (async (): Promise<TurnResult> => {
      await yieldMicrotasks(2);
      if (aborted) throw new Error("spec aborted");
      onDelta?.("Speculated reply.");
      return {
        sessionID: input.sessionID,
        text: `Speculated: ${input.text.slice(0, 12)}`,
        model: { providerID: "mock", id: "m1" },
        llmFirstMs: 1,
        llmTotalMs: 2,
      };
    })();
    return {
      sessionID: input.sessionID,
      promote() {},
      abort() {
        aborted = true;
      },
      result,
    };
  }
}

interface AsyncApp {
  dir: string;
  db: LarkDb;
  edge: YieldingEdge;
  brain: YieldingBrain;
  router: Router;
  portraits: PortraitManager;
  captures: CaptureStore;
  nowMs: number;
  pendingJobs: Set<Promise<unknown>>;
  dcSent: Array<{ accountId: number; chatId: number; text: string }>;
  nextToken: number;
  cancelledTurnRan: boolean;
  metronomeWipedByStaleDone: boolean;
  homeBackOpenedMenu: boolean;
  sharedStoryLeakedToT2: boolean;
}

type AsyncAction =
  | { type: "commit"; terminalId: "t1" | "t2"; text: string }
  | { type: "cancel"; terminalId: "t1" | "t2"; reason: "user" | "speech" }
  | { type: "tap"; terminalId: "t1" | "t2"; action: "listen" | "stop" | "menu" | "menu-back" | "choice-0" | "choice-1" }
  | { type: "playback_done"; terminalId: "t1" | "t2"; streamId: number; aborted: boolean }
  | { type: "metronome" }
  | { type: "identify" }
  | { type: "finish_identify_capture"; terminalId: "t1" | "t2" }
  | { type: "audio_stop" }
  | { type: "capture_start" }
  | { type: "capture_finish" }
  | { type: "capture_transcribe_and_remove" }
  | { type: "portrait_request"; companionId: "cake" | "moss"; fail: boolean }
  | { type: "delete_moss" }
  | { type: "open_story_shared" }
  | { type: "reconnect_t1" }
  | { type: "commit_then_cancel_during_render" }
  | { type: "metronome_during_stale_playback_done" }
  | { type: "drain" };

interface AsyncSnap {
  maxConcurrentTurns: number;
  activeTurns: number;
  portraitDirs: string[];
  capFiles: string[];
  companions: Array<{ id: string; portraitId: string }>;
  mossExists: boolean;
  portraitBusyCake: boolean;
  portraitBusyMoss: boolean;
  t1Drawer: string;
  t2Drawer: string;
  t1Audio: string | undefined;
  t1StreamId: number | undefined;
  t1Speaking: boolean;
  t1Busy: boolean;
  t1StoryPassage: number | undefined;
  t2StoryPassage: number | undefined;
  captureState: string;
  activeCaptureOutPath: string | undefined;
  lastT1ScreenKind: string | undefined;
  cancelledTurnRan: boolean;
  metronomeWipedByStaleDone: boolean;
  homeBackOpenedMenu: boolean;
  sharedStoryLeakedToT2: boolean;
}

interface AsyncState {
  t1DrawerBeforeBack: string | undefined;
  sharedStoryOpened: boolean;
  t2PassageBeforeT1Choice: number | undefined;
}

function trackJob(app: AsyncApp, p: Promise<unknown>): Promise<unknown> {
  const tracked = p.catch(() => undefined).finally(() => app.pendingJobs.delete(tracked));
  app.pendingJobs.add(tracked);
  return tracked;
}

const asyncHost = host<AsyncApp, AsyncAction, Record<string, unknown>, AsyncSnap>({
  open() {
    const dir = mkdtempSync(join(tmpdir(), "lark-tear-async-"));
    const db = new LarkDb(join(dir, "lark.db"));
    db.upsertCompanion({ id: "cake", name: "Cake", form: "cat", personality: "bright", voice: "af_heart", configured: true });
    db.upsertCompanion({ id: "moss", name: "Moss", form: "turtle", personality: "calm", voice: "bm_fable", configured: true });
    db.saveStory({
      id: "two-paths",
      title: "Two Paths",
      twee: TWO_BRANCH_STORY,
      author: "tester",
      updatedAt: 1,
      passages: 3,
    });
    const edge = new YieldingEdge();
    const brain = new YieldingBrain();
    const dcSent: Array<{ accountId: number; chatId: number; text: string }> = [];
    const dc: RouterDc = {
      async sendText(accountId, chatId, text) {
        await yieldMicrotasks(2);
        dcSent.push({ accountId, chatId, text });
      },
      async listPairedContacts() {
        return [];
      },
      async unpairContact() {},
      async pairInvite() {
        return "dcaccount:test";
      },
      accountForCompanion() {
        return 1;
      },
    };
    const app: AsyncApp = {
      dir,
      db,
      edge,
      brain,
      router: undefined as unknown as Router,
      portraits: undefined as unknown as PortraitManager,
      captures: undefined as unknown as CaptureStore,
      nowMs: 1_700_000_000_000,
      pendingJobs: new Set(),
      dcSent,
      nextToken: 1,
      cancelledTurnRan: false,
      metronomeWipedByStaleDone: false,
      homeBackOpenedMenu: false,
      sharedStoryLeakedToT2: false,
    };
    const portraits = new PortraitManager({
      db,
      edge,
      dataDir: dir,
      generate: async (prompt) => {
        await yieldMicrotasks(3);
        if (prompt.includes("FAILGEN")) throw new Error("simulated generator failure");
        return VALID_PNG;
      },
      now: () => app.nowMs,
      log: () => undefined,
      onReady: async (companionId) => {
        await yieldMicrotasks(2);
        await app.router.refreshCompanion(companionId);
      },
    });
    const router = new Router({
      db,
      edge,
      brain,
      dc,
      portraits,
      dataDir: dir,
      identifySong: async (): Promise<SongMatch> => {
        await yieldMicrotasks(4);
        return { matched: true, title: "Song", artist: "Artist" };
      },
      now: () => {
        app.nowMs += 5;
        return app.nowMs;
      },
      log: () => undefined,
    });
    const captures = new CaptureStore({
      dir: join(dir, "captures"),
      edge,
      terminalForCompanion: (cid) => router.terminalForCompanion(cid),
      companionForTerminal: (tid) => router.companionForTerminal(tid)?.id,
      now: () => app.nowMs,
      log: () => undefined,
    });
    app.portraits = portraits;
    app.router = router;
    app.captures = captures;
    edge.emit("terminal.connected", {
      terminal_id: "t1",
      board: "esp-vocat",
      firmware: "0.27.0",
      ip: "127.0.0.1",
      width: 360,
      height: 360,
      shape: "round",
    });
    edge.emit("terminal.connected", {
      terminal_id: "t2",
      board: "esp-vocat",
      firmware: "0.27.0",
      ip: "127.0.0.1",
      width: 360,
      height: 360,
      shape: "round",
    });
    return app;
  },

  async close(app) {
    await app.router.close();
    await Promise.allSettled([...app.pendingJobs]);
    app.db.close();
    rmSync(app.dir, { recursive: true, force: true });
  },

  async act(app, action) {
    try {
      switch (action.type) {
        case "commit": {
          app.edge.emit("turn.commit", {
            terminal_id: action.terminalId,
            seq: app.nextToken++,
            transcript: action.text,
            speech_at_ms: app.nowMs,
            audio_ms: 400,
          });
          await yieldMicrotasks(1);
          return { ok: true };
        }
        case "cancel": {
          app.edge.emit("turn.cancel", { terminal_id: action.terminalId, seq: app.nextToken++, reason: action.reason });
          await yieldMicrotasks(1);
          return { ok: true };
        }
        case "tap": {
          const t1Before = app.router.onlineTerminals().find((t) => t.id === "t1");
          const t2Before = app.router.onlineTerminals().find((t) => t.id === "t2");
          const wasHome = action.terminalId === "t1" && action.action === "menu-back" && t1Before?.drawer === "";
          const wasSharedStart =
            action.terminalId === "t1" &&
            action.action === "choice-0" &&
            t1Before?.drawer === "story-reader" &&
            t2Before?.drawer === "story-reader" &&
            t1Before?.story?.passage === 0 &&
            t2Before?.story?.passage === 0;
          app.edge.emit("pointer.action", { terminal_id: action.terminalId, action: action.action, value: "" });
          await yieldMicrotasks(4);
          const t1After = app.router.onlineTerminals().find((t) => t.id === "t1");
          const t2After = app.router.onlineTerminals().find((t) => t.id === "t2");
          if (wasHome && t1After?.drawer === "menu") app.homeBackOpenedMenu = true;
          if (wasSharedStart && t2After?.story?.passage !== 0) app.sharedStoryLeakedToT2 = true;
          return { ok: true };
        }
        case "playback_done": {
          app.edge.emit("playback.done", {
            terminal_id: action.terminalId,
            stream_id: action.streamId,
            aborted: action.aborted,
            underruns_delta: 0,
          });
          await yieldMicrotasks(1);
          return { ok: true };
        }
        case "metronome": {
          const result = await app.router.audioMetronome("cake", 100, 4, 10);
          return { streamId: result.stream_id };
        }
        case "identify": {
          void trackJob(app, app.router.audioIdentify("cake", 5));
          await yieldMicrotasks(3);
          return { started: true };
        }
        case "finish_identify_capture": {
          const outPath = app.edge.activeCaptures.get(action.terminalId);
          if (outPath !== undefined) {
            app.edge.activeCaptures.delete(action.terminalId);
            app.edge.emit("capture.done", { terminal_id: action.terminalId, capture_id: "id", path: outPath, seconds: 5 });
          }
          await yieldMicrotasks(2);
          return { finished: outPath !== undefined };
        }
        case "audio_stop": {
          await app.router.audioStop("cake");
          return { stopped: true };
        }
        case "capture_start": {
          const started = await app.captures.start("cake", 10);
          return { name: started.name };
        }
        case "capture_finish": {
          const outPath = app.edge.activeCaptures.get("t1");
          if (outPath !== undefined && outPath.includes("/captures/")) {
            app.edge.activeCaptures.delete("t1");
            mkdirSync(join(app.dir, "captures"), { recursive: true });
            writeFileSync(outPath, Buffer.alloc(64));
            app.edge.emit("capture.done", { terminal_id: "t1", capture_id: "cap", path: outPath, seconds: 2 });
          }
          await yieldMicrotasks(2);
          return { ok: true };
        }
        case "capture_transcribe_and_remove": {
          const capDir = join(app.dir, "captures");
          mkdirSync(capDir, { recursive: true });
          const name = `capture-cake-20260101-00000${app.nextToken++}`;
          writeFileSync(join(capDir, `${name}.wav`), Buffer.alloc(128));
          const t = app.captures.transcribe("cake", name).catch(() => undefined);
          await yieldMicrotasks(1);
          try {
            app.captures.remove("cake", name);
          } catch {
            // Already removed.
          }
          await t;
          return { name };
        }
        case "portrait_request": {
          if (app.db.getCompanion(action.companionId) === undefined) return { skipped: true };
          const id = await app.portraits.request(action.companionId, {
            prompt: action.fail ? "FAILGEN" : "cozy cat",
            form: action.companionId === "cake" ? "cat" : "turtle",
          });
          return { portraitId: id };
        }
        case "delete_moss": {
          if (app.db.getCompanion("moss") !== undefined) {
            app.db.deleteCompanion("moss");
            app.portraits.prune();
          }
          return { deleted: true };
        }
        case "open_story_shared": {
          await app.router.openStory("cake", "two-paths", true);
          return { opened: true };
        }
        case "reconnect_t1": {
          app.edge.emit("terminal.connected", {
            terminal_id: "t1",
            board: "esp-vocat",
            firmware: "0.27.0",
            ip: "127.0.0.1",
            width: 360,
            height: 360,
            shape: "round",
          });
          await yieldMicrotasks(2);
          return { reconnected: true };
        }
        case "commit_then_cancel_during_render": {
          const t1 = app.router.onlineTerminals().find((t) => t.id === "t1");
          if (t1 === undefined || t1.busy || t1.drawer === "story-reader") return { skipped: true };
          const tag = `CANCEL_ME_${app.nextToken++}`;
          app.edge.emit("turn.commit", {
            terminal_id: "t1",
            seq: app.nextToken++,
            transcript: tag,
            speech_at_ms: app.nowMs,
            audio_ms: 400,
          });
          await yieldMicrotasks(1); // commit() is now suspended on await renderHome("thinking")!
          app.edge.emit("turn.cancel", { terminal_id: "t1", seq: app.nextToken++, reason: "user" });
          await yieldMicrotasks(12);
          const ran = app.brain.seenPrompts.some((p) => p.includes(tag));
          if (ran) app.cancelledTurnRan = true;
          return { ran };
        }
        case "metronome_during_stale_playback_done": {
          const p = app.router.audioMetronome("cake", 100, 4, 10);
          await yieldMicrotasks(3); // metronome is awaiting renderHome / edge.metronome
          const t1 = app.router.onlineTerminals().find((t) => t.id === "t1");
          const wasMetronome = t1?.audio === "metronome" && t1.speaking;
          app.edge.emit("playback.done", { terminal_id: "t1", stream_id: 1, aborted: false, underruns_delta: 0 });
          if (wasMetronome && (t1?.audio !== "metronome" || !t1.speaking)) {
            app.metronomeWipedByStaleDone = true;
          }
          await p;
          return { audio: t1?.audio, speaking: t1?.speaking };
        }
        case "drain": {
          for (let round = 0; round < 4; round++) {
            for (const [tid, outPath] of [...app.edge.activeCaptures]) {
              app.edge.activeCaptures.delete(tid);
              app.edge.emit("capture.done", { terminal_id: tid, capture_id: "drain", path: outPath, seconds: 0, error: "drained" });
            }
            await yieldMicrotasks(6);
          }
          await app.router.audioStop("cake").catch(() => undefined);
          await Promise.allSettled([...app.pendingJobs]);
          await yieldMicrotasks(6);
          return { drained: true };
        }
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  },

  observe(app) {
    const portraitDir = join(app.dir, "portraits");
    const portraitDirs = existsSync(portraitDir)
      ? readdirSync(portraitDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
      : [];
    const capDir = join(app.dir, "captures");
    const capFiles = existsSync(capDir) ? readdirSync(capDir) : [];
    const companions = app.db.listCompanions().map((c) => ({ id: c.id, portraitId: c.portraitId }));
    const t1 = app.router.onlineTerminals().find((t) => t.id === "t1");
    const t2 = app.router.onlineTerminals().find((t) => t.id === "t2");
    const t1Screens = app.edge.screens.get("t1") ?? [];
    return {
      maxConcurrentTurns: app.brain.maxConcurrentTurns,
      activeTurns: app.brain.activeTurns,
      portraitDirs,
      capFiles,
      companions,
      mossExists: app.db.getCompanion("moss") !== undefined,
      portraitBusyCake: app.portraits.busy("cake"),
      portraitBusyMoss: app.portraits.busy("moss"),
      t1Drawer: t1?.drawer ?? "",
      t2Drawer: t2?.drawer ?? "",
      t1Audio: t1?.audio,
      t1StreamId: t1?.audioStreamId,
      t1Speaking: t1?.speaking ?? false,
      t1Busy: t1?.busy ?? false,
      t1StoryPassage: t1?.story?.passage,
      t2StoryPassage: t2?.story?.passage,
      captureState: app.captures.status("cake").state,
      activeCaptureOutPath: app.edge.activeCaptures.get("t1"),
      lastT1ScreenKind: t1Screens.at(-1)?.kind,
      cancelledTurnRan: app.cancelledTurnRan,
      metronomeWipedByStaleDone: app.metronomeWipedByStaleDone,
      homeBackOpenedMenu: app.homeBackOpenedMenu,
      sharedStoryLeakedToT2: app.sharedStoryLeakedToT2,
    };
  },
});

export default test<AsyncAction, AsyncState, { async: typeof asyncHost }>({
  id: "deep-async-races",
  concurrency: 3,
  maxSteps: 12,
  hosts: { async: asyncHost },
  state: () => ({
    t1DrawerBeforeBack: undefined,
    sharedStoryOpened: false,
    t2PassageBeforeT1Choice: undefined,
  }),
  choices(w): Choice<AsyncAction>[] {
    const snap = w.snapshots.async;
    const out: Choice<AsyncAction>[] = [
      choice({ type: "commit", terminalId: "t1", text: "hello there" }, 2),
      choice({ type: "cancel", terminalId: "t1", reason: "user" }, 2),
      choice({ type: "tap", terminalId: "t1", action: "stop" }),
      choice({ type: "tap", terminalId: "t1", action: "menu-back" }),
      choice({ type: "playback_done", terminalId: "t1", streamId: 1, aborted: false }),
      choice({ type: "metronome" }, 2),
      choice({ type: "identify" }, 2),
      choice({ type: "finish_identify_capture", terminalId: "t1" }),
      choice({ type: "audio_stop" }),
      choice({ type: "capture_start" }),
      choice({ type: "capture_finish" }),
      choice({ type: "capture_transcribe_and_remove" }),
      choice({ type: "portrait_request", companionId: "cake", fail: false }),
      choice({ type: "portrait_request", companionId: "cake", fail: true }),
      choice({ type: "open_story_shared" }),
      choice({ type: "tap", terminalId: "t1", action: "choice-0" }),
      choice({ type: "reconnect_t1" }),
      choice({ type: "commit_then_cancel_during_render" }, 2),
      choice({ type: "metronome_during_stale_playback_done" }, 2),
      choice({ type: "drain" }),
    ];
    if (snap.mossExists) {
      out.push(choice({ type: "portrait_request", companionId: "moss", fail: false }, 2));
      out.push(choice({ type: "delete_moss" }, 2));
    }
    return out;
  },
  act(w, a) {
    const snap = w.snapshots.async;
    if (a.type === "tap" && a.terminalId === "t1" && a.action === "menu-back" && snap.t1Drawer === "") {
      w.state.t1DrawerBeforeBack = "";
    }
    if (a.type === "open_story_shared") {
      w.state.sharedStoryOpened = true;
    }
    if (a.type === "tap" && a.terminalId === "t1" && a.action === "choice-0" && snap.t2StoryPassage === 0) {
      w.state.t2PassageBeforeT1Choice = 0;
    }
    w.hosts.async.send(a);
  },
  check(w) {
    const snap = w.snapshots.async;
    // 1. No two voice turns may run concurrently on the same terminal/companion from overlapping commits!
    assert(
      snap.maxConcurrentTurns <= 1,
      "no-concurrent-voice-turns",
      `observed ${snap.maxConcurrentTurns} concurrent turns`,
    );

    // 2. Deleting a capture mid-transcription must never leave an orphan .txt without its .wav!
    const wavs = new Set(snap.capFiles.filter((f) => f.endsWith(".wav")).map((f) => f.slice(0, -4)));
    const orphanTxts = snap.capFiles
      .filter((f) => f.endsWith(".txt"))
      .map((f) => f.slice(0, -4))
      .filter((base) => !wavs.has(base));
    expect(orphanTxts, "no-orphan-capture-transcripts").toEqual([]);

    // 3. When no portrait requests are in-flight, no .tmp-* dirs and no unreferenced portrait dirs may exist!
    if (!snap.portraitBusyCake && !snap.portraitBusyMoss) {
      const temps = snap.portraitDirs.filter((d) => d.startsWith(".tmp-"));
      expect(temps, "no-leaked-portrait-temp-dirs").toEqual([]);
      const referenced = new Set(snap.companions.map((c) => c.portraitId).filter((id) => id !== ""));
      const orphans = snap.portraitDirs.filter((d) => !referenced.has(d));
      expect(orphans, "no-orphan-portrait-dirs").toEqual([]);
    }

    // 4. Choosing a story branch on t1 must not mutate t2's in-memory passage!
    expect(snap.sharedStoryLeakedToT2, "multi-terminal-story-isolation").toEqual(false);
    // 5. Pressing menu-back on Home must never open the menu!
    expect(snap.homeBackOpenedMenu, "home-menu-back-stays-home").toEqual(false);
    // 6. Cancelling a turn while renderHome("thinking") is awaiting must stop the turn!
    expect(snap.cancelledTurnRan, "cancel-during-render-stops-turn").toEqual(false);
    // 7. A stale playback.done during metronome startup must not wipe metronome state!
    expect(snap.metronomeWipedByStaleDone, "metronome-survives-stale-playback-done").toEqual(false);
  },
});
