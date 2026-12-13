import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { LarkDb } from "./db.ts";
import { Router } from "./router.ts";
import { FakeBrain, FakeEdge } from "./testfakes.ts";

interface App {
  dir: string;
  db: LarkDb;
  edge: FakeEdge;
  brain: FakeBrain;
  router: Router;
  dcSent: Array<{ accountId: number; chatId: number; text: string }>;
  nowMs: number;
  seq: number;
  connected: boolean;
}

type Act =
  | { op: "speculate"; transcript: string }
  | { op: "commit"; transcript: string }
  | { op: "cancel"; reason: "user" | "speech" }
  | { op: "dc_public"; sender: string; text: string }
  | { op: "dc_private"; sender: string; text: string }
  | { op: "playback_done"; stale: boolean; aborted: boolean }
  | { op: "tap_stop" }
  | { op: "tap_listen" }
  | { op: "say"; text: string }
  | { op: "metronome" }
  | { op: "tune" }
  | { op: "audio_stop" }
  | { op: "open_story"; restart: boolean }
  | { op: "wake_timer" }
  | { op: "advance"; ms: number }
  | { op: "disconnect" }
  | { op: "reconnect" };

interface Snap {
  connected: boolean;
  liveState: string;
  dcSentCount: number;
  userRows: number;
  assistantRows: number;
  busy: boolean;
  speaking: boolean;
  recording: boolean;
  drawer: string;
}

interface State {
  publicDcTurns: number;
}

function connectBoard(app: App): void {
  app.connected = true;
  app.edge.emit("terminal.connected", {
    terminal_id: "vocat-1",
    board: "esp-vocat",
    firmware: "0.27.0",
    width: 360,
    height: 360,
    shape: "round",
    ip: "192.168.8.10",
  });
}

const voiceHost = host<App, Act, Record<string, unknown>, Snap>({
  open: async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-tear-voice-"));
    const db = new LarkDb(join(dir, "lark.db"));
    db.upsertCompanion({ id: "greg", name: "Greg", form: "a chameleon", configured: true });
    db.saveStory({
      id: "lantern",
      title: "Lantern",
      twee: ":: StoryTitle\nLantern\n\n:: Start\nA light.\n[[Open->End]]\n\n:: End {\"end\": true}\nDone.\n",
      author: "",
      updatedAt: 1,
      passages: 2,
    });
    const edge = new FakeEdge();
    const brain = new FakeBrain();
    const dcSent: Array<{ accountId: number; chatId: number; text: string }> = [];
    const app: App = {
      dir,
      db,
      edge,
      brain,
      router: undefined as unknown as Router,
      dcSent,
      nowMs: 1_760_000_000_000,
      seq: 0,
      connected: false,
    };
    app.router = new Router({
      db,
      edge,
      brain,
      dataDir: dir,
      now: () => {
        app.nowMs += 1;
        return app.nowMs;
      },
      dc: {
        sendText: async (accountId, chatId, text) => {
          await Promise.resolve();
          dcSent.push({ accountId, chatId, text });
        },
        listPairedContacts: async () => [],
        unpairContact: async () => undefined,
        pairInvite: async () => "https://i.delta.chat/#abc",
        accountForCompanion: () => 1,
      },
    });
    connectBoard(app);
    await new Promise((r) => setTimeout(r, 0));
    return app;
  },
  act: async (app, a) => {
    switch (a.op) {
      case "speculate":
        app.edge.emit("turn.speculate", {
          terminal_id: "vocat-1",
          seq: ++app.seq,
          transcript: a.transcript,
          speech_at_ms: app.nowMs,
        });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "commit":
        app.brain.nextTurn(`Reply to ${a.transcript}.`);
        app.edge.emit("turn.commit", {
          terminal_id: "vocat-1",
          seq: ++app.seq,
          transcript: a.transcript,
          speech_at_ms: app.nowMs,
          audio_ms: 400,
        });
        await new Promise((r) => setTimeout(r, 4));
        return { ok: true };
      case "cancel":
        app.edge.emit("turn.cancel", { terminal_id: "vocat-1", seq: ++app.seq, reason: a.reason });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "dc_public":
        app.brain.nextTurn(`DC reply to ${a.sender}.`);
        await app.router.notifyDcTurn({
          companionId: "greg",
          text: a.text,
          sender: a.sender,
          peer: `${a.sender.toLowerCase()}@example.org`,
          private: false,
          accountId: 1,
          chatId: 9,
        });
        return { ok: true };
      case "dc_private":
        app.brain.nextTurn(`Private reply to ${a.sender}.`);
        await app.router.notifyDcTurn({
          companionId: "greg",
          text: a.text,
          sender: a.sender,
          peer: `${a.sender.toLowerCase()}@example.org`,
          private: true,
          accountId: 1,
          chatId: 9,
        });
        return { ok: true };
      case "playback_done": {
        const lastId = app.edge.spoken.at(-1)?.streamId ?? 1;
        app.edge.emit("playback.done", {
          terminal_id: "vocat-1",
          stream_id: a.stale ? lastId + 999 : lastId,
          aborted: a.aborted,
          underruns_delta: 0,
        });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      }
      case "tap_stop":
        app.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "stop", value: "" });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "tap_listen":
        app.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "listen", value: "" });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "say": {
        const delivered = await app.router.sayNow("greg", a.text);
        return { delivered };
      }
      case "metronome":
        try {
          return await app.router.audioMetronome("greg", 100, 4, 15);
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      case "tune":
        try {
          return await app.router.audioTune("greg", 100, "chime", [{ note: "C4", beats: 1 }], "Song");
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      case "audio_stop":
        try {
          return await app.router.audioStop("greg");
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      case "open_story":
        await app.router.openStory("greg", "lantern", a.restart);
        return { ok: true };
      case "wake_timer":
        app.brain.nextTurn("Timer is done!");
        await app.router.wakeTimer({
          id: "t1",
          companionId: "greg",
          label: "tea",
          say: "tea is ready",
          chime: "tap",
          wakeAgent: true,
          createdAt: new Date(app.nowMs),
          fireAt: new Date(app.nowMs),
          notes: [],
          recur: "",
        });
        return { ok: true };
      case "advance":
        app.nowMs += a.ms;
        return { nowMs: app.nowMs };
      case "disconnect":
        app.connected = false;
        app.edge.emit("terminal.disconnected", { terminal_id: "vocat-1" });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "reconnect":
        connectBoard(app);
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
    }
  },
  observe: (app) => {
    const diag = app.router.diagnostics() as {
      terminals: Array<{ busy: boolean; speaking: boolean; recording: boolean; drawer: string }>;
    };
    const term = diag.terminals[0];
    const msgs = app.db.listMessages({ companionId: "greg", limit: 100 }).messages;
    const voiceMsgs = msgs.filter((m) => m.source === "voice");
    return {
      connected: app.connected,
      liveState: app.router.liveState("greg"),
      dcSentCount: app.dcSent.length,
      userRows: voiceMsgs.filter((m) => m.role === "user").length,
      assistantRows: voiceMsgs.filter((m) => m.role === "assistant").length,
      busy: term?.busy ?? false,
      speaking: term?.speaking ?? false,
      recording: term?.recording ?? false,
      drawer: term?.drawer ?? "",
    };
  },
  close: async (app) => {
    await app.router.close();
    app.db.close();
    rmSync(app.dir, { recursive: true, force: true });
  },
});

export default test<Act, State, { voice: typeof voiceHost }>({
  id: "router-voice-state-machine",
  maxSteps: 14,
  concurrency: 2,
  hosts: { voice: voiceHost },
  state: () => ({ publicDcTurns: 0 }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.voice;
    if (!snap.connected) {
      return [
        choice<Act>({ op: "reconnect" }, 3),
        choice<Act>({ op: "say", text: "offline test" }),
        choice<Act>({ op: "dc_public", sender: "Sam", text: "ping" }),
      ];
    }
    return [
      choice<Act>({ op: "speculate", transcript: "hi" }, 2),
      choice<Act>({ op: "speculate", transcript: "open" }),
      choice<Act>({ op: "commit", transcript: "hi" }, 2),
      choice<Act>({ op: "commit", transcript: "open" }),
      choice<Act>({ op: "cancel", reason: "user" }),
      choice<Act>({ op: "cancel", reason: "speech" }),
      choice<Act>({ op: "dc_public", sender: "Sam", text: "dinner ready" }),
      choice<Act>({ op: "dc_private", sender: "Sam", text: "secret" }),
      choice<Act>({ op: "playback_done", stale: false, aborted: false }, 2),
      choice<Act>({ op: "playback_done", stale: true, aborted: false }),
      choice<Act>({ op: "playback_done", stale: false, aborted: true }),
      choice<Act>({ op: "tap_stop" }),
      choice<Act>({ op: "tap_listen" }),
      choice<Act>({ op: "say", text: "hello room" }),
      choice<Act>({ op: "metronome" }),
      choice<Act>({ op: "tune" }),
      choice<Act>({ op: "audio_stop" }),
      choice<Act>({ op: "open_story", restart: false }),
      choice<Act>({ op: "wake_timer" }),
      choice<Act>({ op: "advance", ms: 70_000 }),
      choice<Act>({ op: "disconnect" }),
    ];
  },
  act(w, a) {
    if (a.op === "dc_public") w.state.publicDcTurns += 1;
    w.hosts.voice.send(a);
  },
  check(w) {
    const snap = w.snapshots.voice;
    expect(snap.busy, "not-stuck-busy").toEqual(false);
    expect(snap.userRows, "voice-rows-paired").toEqual(snap.assistantRows);
    assert(
      snap.dcSentCount <= w.state.publicDcTurns,
      "no-spurious-dc-forward",
      `forwarded ${snap.dcSentCount} replies with only ${w.state.publicDcTurns} public DC turns`,
    );
    if (!snap.connected) {
      expect(snap.liveState, "offline-when-disconnected").toEqual("offline");
      expect(snap.speaking, "not-speaking-offline").toEqual(false);
    }
  },
});
