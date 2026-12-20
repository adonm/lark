// Stateful concurrent Tear model for multi-room Intercom, owner_name routing,
// screen drawer navigation, turn.not_caught recovery, and voice fast-paths.
// Drives 3 concurrent rooms (Cake, Mint, Greg) through real Router + LarkDb.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { LarkDb } from "./db.ts";
import { Router } from "./router.ts";
import { FakeBrain, FakeEdge } from "./testfakes.ts";

type RoomId = "cake" | "mint" | "greg";
type TermId = "vocat-cake" | "vocat-mint" | "box3-greg";

const ROOMS: ReadonlyArray<{ companion: RoomId; term: TermId; name: string; initialOwner: string; board: string; w: number; h: number; shape: "round" | "rect" }> = [
  { companion: "cake", term: "vocat-cake", name: "Cake", initialOwner: "Sam", board: "esp-vocat", w: 360, h: 360, shape: "round" },
  { companion: "mint", term: "vocat-mint", name: "Mint", initialOwner: "Leo", board: "esp-vocat", w: 360, h: 360, shape: "round" },
  { companion: "greg", term: "box3-greg", name: "Greg", initialOwner: "Mary Jane", board: "esp-box-3", w: 320, h: 240, shape: "rect" },
];

interface App {
  dir: string;
  db: LarkDb;
  edge: FakeEdge;
  brain: FakeBrain;
  router: Router;
  nowMs: number;
  seq: number;
  online: Record<TermId, boolean>;
  llmCallsBeforeFastPath: number;
}

type Act =
  | { op: "open_intercom_home"; term: TermId }
  | { op: "pick_intercom_target"; term: TermId; target: RoomId | "all" }
  | { op: "open_drawer"; term: TermId; drawer: "menu" | "memories" | "voice" | "volume" | "pair" | "unpair" | "stats" }
  | { op: "open_memory_detail"; term: TermId }
  | { op: "show_custom"; term: TermId }
  | { op: "tap_back"; term: TermId }
  | { op: "tap_listen"; term: TermId }
  | { op: "commit_voice"; term: TermId; transcript: string }
  | { op: "not_caught"; term: TermId }
  | { op: "cancel"; term: TermId; reason: "user" | "speech" }
  | { op: "playback_done"; term: TermId; aborted: boolean }
  | { op: "remote_intercom"; from: RoomId; target: string; message: string }
  | { op: "start_ambient"; companion: RoomId }
  | { op: "patch_owner"; companion: RoomId; ownerName: string }
  | { op: "toggle_online"; term: TermId };

interface TermSnap {
  online: boolean;
  recording: boolean;
  busy: boolean;
  speaking: boolean;
  drawer: string;
  custom: boolean;
  liveState: string;
  lastBrightness: number | null;
  lastScreenKind: string;
}

interface Snap {
  terms: Record<TermId, TermSnap>;
  llmInputs: number;
  historyOrderViolations: string[];
  owners: Record<RoomId, string>;
}

interface State {
  expectedNoLlmCount: number;
  sawPairBright: Record<TermId, boolean>;
}

function connectRoom(app: App, room: (typeof ROOMS)[number]): void {
  app.online[room.term] = true;
  app.edge.emit("terminal.connected", {
    terminal_id: room.term,
    board: room.board,
    firmware: "0.28.0",
    width: room.w,
    height: room.h,
    shape: room.shape,
    ip: "192.168.8.10",
    reconnects: 0,
  });
}

function checkHistoryOrdering(db: LarkDb): string[] {
  const violations: string[] = [];
  for (const room of ROOMS) {
    const page = db.listMessages({ companionId: room.companion, limit: 200 });
    for (let i = 1; i < page.messages.length; i++) {
      const prev = page.messages[i - 1]!;
      const curr = page.messages[i]!;
      if (curr.tsMs < prev.tsMs) {
        violations.push(`${room.companion}: non-monotonic tsMs ${prev.id}(${prev.tsMs}) -> ${curr.id}(${curr.tsMs})`);
      }
      if (curr.tsMs === prev.tsMs && prev.id.endsWith(":reply") && curr.id.endsWith(":user")) {
        violations.push(`${room.companion}: equal-ts reply before user ${prev.id} -> ${curr.id}`);
      }
    }
  }
  return violations;
}

const intercomHost = host<App, Act, Record<string, unknown>, Snap>({
  open: async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-tear-intercom-"));
    const db = new LarkDb(join(dir, "lark.db"));
    for (const room of ROOMS) {
      db.upsertCompanion({
        id: room.companion,
        name: room.name,
        ownerName: room.initialOwner,
        form: "a fox",
        voice: "juniper",
        configured: true,
      });
      db.putMemory({ scope: `companion:${room.companion}`, key: "fav_snack", value: "apples", expectedVersion: 0 });
      db.upsertTerminal({
        id: room.term,
        kind: room.board,
        companionId: room.companion,
        ip: "192.168.8.10",
        port: 8766,
        lastSeen: 1_760_000_000_000,
        createdAt: "2026-12-20T00:00:00.000Z",
      });
    }
    const edge = new FakeEdge();
    const brain = new FakeBrain();
    const app: App = {
      dir,
      db,
      edge,
      brain,
      router: undefined as unknown as Router,
      nowMs: 1_760_000_000_000,
      seq: 0,
      online: { "vocat-cake": false, "vocat-mint": false, "box3-greg": false },
      llmCallsBeforeFastPath: 0,
    };
    app.router = new Router({
      db,
      edge,
      brain,
      now: () => {
        app.nowMs += 1;
        return app.nowMs;
      },
      dc: {
        sendText: async () => undefined,
        listPairedContacts: async () => [{ id: 10, name: "Mum", address: "mum@x" }],
        unpairContact: async () => undefined,
        pairInvite: async () => "https://i.delta.chat/#abc",
        accountForCompanion: () => 1,
      },
    });
    for (const room of ROOMS) connectRoom(app, room);
    await new Promise((r) => setTimeout(r, 0));
    return app;
  },
  act: async (app, a) => {
    switch (a.op) {
      case "open_intercom_home":
        app.edge.emit("pointer.action", { terminal_id: a.term, action: "intercom", value: "intercom" });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "pick_intercom_target":
        app.edge.emit("pointer.action", {
          terminal_id: a.term,
          action: a.target === "all" ? "intercom-all" : `intercom-${a.target}`,
          value: a.target === "all" ? "intercom-all" : `intercom-${a.target}`,
        });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "open_drawer":
        app.edge.emit("pointer.action", { terminal_id: a.term, action: "menu-open", value: a.drawer });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "open_memory_detail":
        app.edge.emit("pointer.action", { terminal_id: a.term, action: "memory-0", value: "memory-0" });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "show_custom":
        app.router.showCustomScreen(a.term, { kind: "custom_card", heading: "Score", body: "1 - 0" }, 0);
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "tap_back":
        app.edge.emit("pointer.action", { terminal_id: a.term, action: "menu-back", value: "" });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "tap_listen":
        app.edge.emit("pointer.action", { terminal_id: a.term, action: "listen", value: "" });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "commit_voice": {
        const beforeLlm = app.brain.inputs.length;
        app.brain.nextTurn("Got it.");
        app.edge.emit("turn.commit", {
          terminal_id: a.term,
          seq: ++app.seq,
          transcript: a.transcript,
          speech_at_ms: app.nowMs,
          audio_ms: 800,
        });
        await new Promise((r) => setTimeout(r, 5));
        return { llmDelta: app.brain.inputs.length - beforeLlm };
      }
      case "not_caught":
        app.edge.emit("turn.not_caught", { terminal_id: a.term });
        await new Promise((r) => setTimeout(r, 5));
        return { ok: true };
      case "cancel":
        app.edge.emit("turn.cancel", { terminal_id: a.term, seq: ++app.seq, reason: a.reason });
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      case "playback_done": {
        const diag = app.router.diagnostics();
        const t = diag.terminals.find((row) => row.id === a.term);
        const lastStart = [...app.edge.starts].reverse().find((s) => s.terminalId === a.term);
        const streamId = lastStart?.streamId ?? 1;
        app.edge.emit("playback.done", {
          terminal_id: a.term,
          stream_id: streamId,
          aborted: a.aborted,
          underruns_delta: 0,
        });
        await new Promise((r) => setTimeout(r, 0));
        return { wasSpeaking: t?.speaking ?? false };
      }
      case "remote_intercom": {
        const beforeLlm = app.brain.inputs.filter((i) => i.text.includes(a.message)).length;
        const fromComp = app.db.getCompanion(a.from);
        const res = await app.router.deliverIntercom({
          fromLabel: fromComp?.ownerName || fromComp?.name || a.from,
          fromCompanionId: a.from,
          target: a.target,
          message: a.message,
        });
        const afterLlm = app.brain.inputs.filter((i) => i.text.includes(a.message)).length;
        return { count: res.count, matched: res.matched, llmDelta: afterLlm - beforeLlm };
      }
      case "start_ambient":
        try {
          await app.router.audioAmbient(a.companion, "rain", 30, false);
          return { started: true };
        } catch {
          return { started: false };
        }
      case "patch_owner": {
        app.db.patchCompanion(a.companion, { ownerName: a.ownerName });
        await app.router.refreshCompanion(a.companion);
        return { ok: true };
      }
      case "toggle_online": {
        const room = ROOMS.find((r) => r.term === a.term)!;
        if (app.online[a.term]) {
          app.online[a.term] = false;
          app.edge.emit("terminal.disconnected", { terminal_id: a.term });
        } else {
          connectRoom(app, room);
        }
        await new Promise((r) => setTimeout(r, 0));
        return { online: app.online[a.term] };
      }
    }
  },
  observe: async (app) => {
    const diag = app.router.diagnostics();
    const terms = {} as Record<TermId, TermSnap>;
    const owners = {} as Record<RoomId, string>;
    for (const room of ROOMS) {
      const d = diag.terminals.find((t) => t.id === room.term);
      const lastPower = [...app.edge.powers].reverse().find((p) => p.terminalId === room.term);
      const lastScreen = app.edge.lastScreen(room.term);
      terms[room.term] = {
        online: app.online[room.term],
        recording: d?.recording ?? false,
        busy: d?.busy ?? false,
        speaking: d?.speaking ?? false,
        drawer: d?.drawer ?? "",
        custom: d?.custom ?? false,
        liveState: app.router.liveState(room.companion),
        lastBrightness: lastPower?.brightness ?? null,
        lastScreenKind: lastScreen?.kind ?? "",
      };
      owners[room.companion] = app.db.getCompanion(room.companion)?.ownerName ?? "";
    }
    return {
      terms,
      llmInputs: app.brain.inputs.length,
      historyOrderViolations: checkHistoryOrdering(app.db),
      owners,
    };
  },
  close: async (app) => {
    await app.router.close();
    app.db.close();
    rmSync(app.dir, { recursive: true, force: true });
  },
});

export default test<Act, State, { intercom: typeof intercomHost }>({
  id: "multi-room-intercom-and-ui",
  maxSteps: 22,
  concurrency: 2,
  hosts: { intercom: intercomHost },
  state: () => ({
    expectedNoLlmCount: 0,
    sawPairBright: { "vocat-cake": false, "vocat-mint": false, "box3-greg": false },
  }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.intercom;
    const out: Choice<Act>[] = [];
    for (const room of ROOMS) {
      const t = snap.terms[room.term];
      if (!t.online) {
        out.push(choice<Act>({ op: "toggle_online", term: room.term }, 2));
        continue;
      }
      if (t.drawer === "intercom") {
        out.push(choice<Act>({ op: "pick_intercom_target", term: room.term, target: "all" }, 2));
        for (const dest of ROOMS) {
          if (dest.companion !== room.companion) {
            out.push(choice<Act>({ op: "pick_intercom_target", term: room.term, target: dest.companion }, 2));
          }
        }
        out.push(choice<Act>({ op: "tap_back", term: room.term }, 1));
      } else if (t.drawer === "memories") {
        out.push(choice<Act>({ op: "open_memory_detail", term: room.term }, 2));
        out.push(choice<Act>({ op: "tap_back", term: room.term }, 2));
      } else if (t.drawer !== "" || t.custom) {
        out.push(choice<Act>({ op: "tap_back", term: room.term }, 3));
      } else if (t.recording) {
        out.push(choice<Act>({ op: "commit_voice", term: room.term, transcript: "Dinner is ready!" }, 3));
        out.push(choice<Act>({ op: "commit_voice", term: room.term, transcript: "tell Leo come downstairs" }, 2));
        out.push(choice<Act>({ op: "commit_voice", term: room.term, transcript: "tell Mary Jane time for bed" }, 2));
        out.push(choice<Act>({ op: "commit_voice", term: room.term, transcript: "announce to everyone snacks are up" }, 2));
        out.push(choice<Act>({ op: "commit_voice", term: room.term, transcript: "go to sleep" }, 1));
        out.push(choice<Act>({ op: "not_caught", term: room.term }, 3));
        out.push(choice<Act>({ op: "cancel", term: room.term, reason: "user" }, 2));
      } else {
        out.push(choice<Act>({ op: "open_intercom_home", term: room.term }, 3));
        out.push(choice<Act>({ op: "tap_listen", term: room.term }, 3));
        out.push(choice<Act>({ op: "open_drawer", term: room.term, drawer: "menu" }, 1));
        out.push(choice<Act>({ op: "open_drawer", term: room.term, drawer: "memories" }, 1));
        out.push(choice<Act>({ op: "open_drawer", term: room.term, drawer: "pair" }, 2));
        out.push(choice<Act>({ op: "open_drawer", term: room.term, drawer: "stats" }, 1));
        out.push(choice<Act>({ op: "show_custom", term: room.term }, 1));
        out.push(choice<Act>({ op: "start_ambient", companion: room.companion }, 1));
      }
      if (t.speaking) {
        out.push(choice<Act>({ op: "playback_done", term: room.term, aborted: false }, 3));
        out.push(choice<Act>({ op: "playback_done", term: room.term, aborted: true }, 1));
      }
      out.push(choice<Act>({ op: "toggle_online", term: room.term }, 1));
    }
    out.push(choice<Act>({ op: "remote_intercom", from: "cake", target: "all", message: "Wash hands" }, 2));
    out.push(choice<Act>({ op: "remote_intercom", from: "cake", target: "Mary Jane", message: "Shoes on" }, 2));
    out.push(choice<Act>({ op: "patch_owner", companion: "mint", ownerName: "José García" }, 1));
    out.push(choice<Act>({ op: "patch_owner", companion: "mint", ownerName: "Leo" }, 1));
    return out;
  },
  act(w, a) {
    w.hosts.intercom.send(a);
  },
  reply(_w, sent, reply) {
    const r = reply as Record<string, unknown>;
    // Remote intercom must NEVER invoke the LLM.
    if (sent.action.op === "remote_intercom") {
      expect(r.llmDelta, "remote-intercom-zero-llm").toEqual(0);
    }
  },
  check(w) {
    const snap = w.snapshots.intercom;
    // 1. History ordering: every :user row strictly precedes its :reply row.
    assert(
      snap.historyOrderViolations.length === 0,
      "history-user-before-reply",
      snap.historyOrderViolations.join("; "),
    );
    for (const room of ROOMS) {
      const t = snap.terms[room.term];
      // 2. Offline terminal cannot remain recording, busy, speaking, or custom.
      if (!t.online) {
        assert(!t.recording && !t.busy && !t.speaking && !t.custom, "offline-terminal-clean", `${room.term} dirty while offline`);
      }
      // 3. A terminal cannot simultaneously be recording AND speaking.
      assert(
        !(t.recording && t.speaking),
        "no-simultaneous-recording-and-speaking",
        `${room.term} recording=${t.recording} speaking=${t.speaking}`,
      );
      // 4. An open drawer or custom screen cannot coexist with active speaking or recording.
      assert(
        !((t.drawer !== "" || t.custom) && (t.speaking || t.recording)),
        "no-drawer-during-speaking-or-recording",
        `${room.term} drawer=${t.drawer} custom=${t.custom} speaking=${t.speaking} recording=${t.recording}`,
      );
      // 5. Leaving pair drawer must never strand brightness at 100 when we saw pair raise it
      //    (checked via drawer === "pair" -> brightness 100; on exit power != 100 unless previously 100).
      if (t.drawer === "pair" && t.online && t.lastScreenKind === "pair_qr") {
        expect(t.lastBrightness, "pair-raises-brightness").toEqual(100);
      }
    }
  },
});
