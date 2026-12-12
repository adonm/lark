import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { LarkDb } from "./db.ts";
import { TimerScheduler } from "./timers.ts";

interface App {
  dir: string;
  db: LarkDb;
  sched: TimerScheduler;
  nowMs: number;
  fired: string[];
}

type Act =
  | { op: "set"; companion: "cake" | "greg"; label: "tea" | "nap" | "walk"; inSeconds: number }
  | { op: "update_first"; companion: "cake" | "greg"; targetCompanion: "cake" | "greg"; inSeconds: number }
  | { op: "cancel_first"; companion: "cake" | "greg"; targetCompanion: "cake" | "greg" }
  | { op: "cancel_all"; companion: "cake" | "greg" }
  | { op: "restart" }
  | { op: "advance"; seconds: number };

interface Snap {
  cakeIds: string[];
  gregIds: string[];
  totalDb: number;
}

const timerHost = host<App, Act, Record<string, unknown>, Snap>({
  open: () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-tear-timers-"));
    const db = new LarkDb(join(dir, "lark.db"));
    db.upsertCompanion({ id: "cake", name: "Cake", configured: true });
    db.upsertCompanion({ id: "greg", name: "Greg", configured: true });
    const app: App = {
      dir,
      db,
      sched: undefined as unknown as TimerScheduler,
      nowMs: Date.parse("2026-12-12T06:00:00Z"),
      fired: [],
    };
    app.sched = new TimerScheduler(db, {
      now: () => new Date(app.nowMs),
      onFire: (t) => app.fired.push(t.id),
    });
    return app;
  },
  act: (app, a) => {
    switch (a.op) {
      case "set":
        try {
          const row = app.sched.set({ companionId: a.companion, label: a.label, inSeconds: a.inSeconds });
          return { ok: true, id: row.id };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      case "update_first": {
        const list = app.db.listTimers(a.targetCompanion);
        const first = list[0];
        if (first === undefined) return { ok: false, skipped: true };
        try {
          const updated = app.sched.update(first.id, a.companion, { inSeconds: a.inSeconds });
          return { ok: true, id: updated.id, crossScope: a.companion !== a.targetCompanion };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      case "cancel_first": {
        const list = app.db.listTimers(a.targetCompanion);
        const first = list[0];
        if (first === undefined) return { ok: false, skipped: true };
        try {
          const ids = app.sched.cancel(a.companion, { id: first.id });
          return { ok: true, ids, expectedId: first.id, crossScope: a.companion !== a.targetCompanion };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      case "cancel_all": {
        const ids = app.sched.cancel(a.companion, { all: true });
        return { ok: true, ids };
      }
      case "restart":
        app.sched.stop();
        app.sched = new TimerScheduler(app.db, {
          now: () => new Date(app.nowMs),
          onFire: (t) => app.fired.push(t.id),
        });
        app.sched.start();
        return { ok: true };
      case "advance":
        app.nowMs += a.seconds * 1000;
        return { nowMs: app.nowMs };
    }
  },
  observe: (app) => ({
    cakeIds: app.sched.list("cake").map((t) => String(t.id)),
    gregIds: app.sched.list("greg").map((t) => String(t.id)),
    totalDb: app.db.listTimers().length,
  }),
  close: (app) => {
    app.sched.stop();
    app.db.close();
    rmSync(app.dir, { recursive: true, force: true });
  },
});

export default test<Act, Record<string, never>, { timers: typeof timerHost }>({
  id: "timer-scheduler-invariants",
  maxSteps: 18,
  concurrency: 2,
  hosts: { timers: timerHost },
  state: () => ({}),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "set", companion: "cake", label: "tea", inSeconds: 60 }, 2),
      choice<Act>({ op: "set", companion: "cake", label: "tea", inSeconds: 90 }),
      choice<Act>({ op: "set", companion: "cake", label: "nap", inSeconds: 300 }),
      choice<Act>({ op: "set", companion: "cake", label: "walk", inSeconds: 600 }),
      choice<Act>({ op: "set", companion: "greg", label: "tea", inSeconds: 120 }),
      choice<Act>({ op: "update_first", companion: "cake", targetCompanion: "cake", inSeconds: 180 }),
      choice<Act>({ op: "update_first", companion: "greg", targetCompanion: "cake", inSeconds: 180 }),
      choice<Act>({ op: "cancel_first", companion: "cake", targetCompanion: "cake" }),
      choice<Act>({ op: "cancel_first", companion: "greg", targetCompanion: "cake" }),
      choice<Act>({ op: "cancel_all", companion: "cake" }),
      choice<Act>({ op: "restart" }),
      choice<Act>({ op: "advance", seconds: 30 }),
    ];
  },
  act(w, a) {
    w.hosts.timers.send(a);
  },
  reply(_w, sent, reply) {
    const r = reply as { ok?: boolean; ids?: string[]; expectedId?: string; crossScope?: boolean };
    if (sent.action.op === "update_first" && r.ok === true) {
      assert(!r.crossScope, "update-enforces-companion-scope", "cross-companion timer update succeeded");
    }
    if (sent.action.op === "cancel_first" && r.ok === true) {
      assert(!r.crossScope, "cancel-enforces-companion-scope", "cross-companion timer cancel succeeded");
      expect(r.ids, "cancel-returns-timer-id").toEqual([r.expectedId ?? ""]);
    }
  },
  check(w) {
    const s = w.snapshots.timers;
    assert(s.cakeIds.length <= 8, "per-companion-cap-cake", `cake has ${s.cakeIds.length} timers`);
    assert(s.gregIds.length <= 8, "per-companion-cap-greg", `greg has ${s.gregIds.length} timers`);
    assert(s.totalDb <= 32, "global-timer-cap", `total timers ${s.totalDb}`);
    expect(s.cakeIds.length + s.gregIds.length, "list-matches-db-count").toEqual(s.totalDb);
  },
});
