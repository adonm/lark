import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { LarkDb } from "./db.ts";
import { RemoteManager, type TunnelRunner } from "./remote.ts";
import { CaptureStore, type CaptureEdge } from "./capture.ts";
import type { EdgeCaptureDone, EdgeCaptureProgress } from "./edge_client.ts";

interface App {
  dir: string;
  db: LarkDb;
  remote: RemoteManager;
  captures: CaptureStore;
  online: Record<string, boolean>;
  listeners: {
    done: Set<(e: EdgeCaptureDone) => void>;
    progress: Set<(e: EdgeCaptureProgress) => void>;
    disconnected: Set<() => void>;
  };
  lastOutPath: Record<string, string>;
  nowMs: number;
}

type Act =
  | { op: "issue"; companion: "cake" | "greg"; contact: "sam" | "alex" }
  | { op: "revoke"; companion: "cake" | "greg"; contact: "sam" | "alex" }
  | { op: "stop"; companion: "cake" | "greg" }
  | { op: "capture_start"; companion: "cake" | "greg" }
  | { op: "capture_done"; companion: "cake" | "greg"; fail: boolean }
  | { op: "edge_disconnect" };

interface Snap {
  tunnels: string[];
  activeCaptures: string[];
  /** Tokens authorized right now, evaluated by the host in check? No — queried via observe! */
  authOk: string[];
}

interface State {
  activeTokens: Record<string, string>; // "companion:contact" -> token
  revokedTokens: string[];
  stoppedCompanions: string[];
}

const remoteCaptureHost = host<App, Act, Record<string, unknown>, Snap>({
  open: () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-tear-rc-"));
    const db = new LarkDb(join(dir, "lark.db"));
    db.upsertCompanion({ id: "cake", name: "Cake", configured: true });
    db.upsertCompanion({ id: "greg", name: "Greg", configured: true });
    const runner: TunnelRunner = async (args) => {
      await Promise.resolve();
      if (args[0] === "route" && args[1] === "add") {
        const profile = args[args.indexOf("--profile") + 1] ?? "p";
        return { code: 0, stdout: `https://${profile}.opentunnel.test\n`, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const app: App = {
      dir,
      db,
      remote: undefined as unknown as RemoteManager,
      captures: undefined as unknown as CaptureStore,
      online: { cake: true, greg: true },
      listeners: { done: new Set(), progress: new Set(), disconnected: new Set() },
      lastOutPath: {},
      nowMs: 1_760_000_000_000,
    };
    const makeRemote = () =>
      new RemoteManager({
        db,
        localPort: 8765,
        runner,
        now: () => (app.nowMs += 1000),
      });
    app.remote = makeRemote();
    const edge: CaptureEdge = {
      captureStart: async (terminalId, outPath) => {
        await Promise.resolve();
        app.lastOutPath[terminalId] = outPath;
      },
      captureStop: async () => undefined,
      on(name: string, listener: (...args: any[]) => void) {
        const set =
          name === "capture.done"
            ? app.listeners.done
            : name === "capture.progress"
              ? app.listeners.progress
              : app.listeners.disconnected;
        set.add(listener as never);
        return () => set.delete(listener as never);
      },
    };
    app.captures = new CaptureStore({
      dir: join(dir, "debug"),
      edge,
      terminalForCompanion: (id) => (app.online[id] ? `term-${id}` : undefined),
      companionForTerminal: (tid) => tid.replace(/^term-/, ""),
      now: () => (app.nowMs += 1000),
    });
    return app;
  },
  act: async (app, a) => {
    switch (a.op) {
      case "issue": {
        const url = await app.remote.issue(a.companion, a.contact, a.contact);
        const token = new URL(url).searchParams.get("token") ?? "";
        return { token, companion: a.companion, contact: a.contact };
      }
      case "revoke": {
        const left = await app.remote.revokeContact(a.companion, a.contact);
        return { left };
      }
      case "stop":
        await app.remote.stopCompanion(a.companion);
        return { ok: true };
      case "capture_start":
        try {
          const started = await app.captures.start(a.companion, 5);
          return { ok: true, name: started.name };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      case "capture_done": {
        const tid = `term-${a.companion}`;
        const outPath = app.lastOutPath[tid] ?? join(app.dir, "debug", `capture-${a.companion}-20261212-000000.wav`);
        for (const fn of [...app.listeners.done]) {
          fn({
            capture_id: `cap-${a.companion}`,
            terminal_id: tid,
            path: outPath,
            seconds: a.fail ? 0 : 5,
            ...(a.fail ? { error: "failed" } : {}),
          });
        }
        return { ok: true };
      }
      case "edge_disconnect":
        for (const fn of [...app.listeners.disconnected]) fn();
        return { ok: true };
    }
  },
  observe: (app) => ({
    tunnels: app.remote
      .listTunnels()
      .map((t) => t.companion_id)
      .sort(),
    activeCaptures: (["cake", "greg"] as const).filter((id) => app.captures.captureForCompanion(id)),
    authOk: [],
  }),
  close: async (app) => {
    await app.remote.close();
    app.db.close();
    rmSync(app.dir, { recursive: true, force: true });
  },
});

export default test<Act, State, { rc: typeof remoteCaptureHost }>({
  id: "remote-and-capture-concurrency",
  maxSteps: 14,
  concurrency: 3,
  hosts: { rc: remoteCaptureHost },
  state: () => ({ activeTokens: {}, revokedTokens: [], stoppedCompanions: [] }),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "issue", companion: "cake", contact: "sam" }, 2),
      choice<Act>({ op: "issue", companion: "cake", contact: "alex" }),
      choice<Act>({ op: "issue", companion: "greg", contact: "sam" }),
      choice<Act>({ op: "revoke", companion: "cake", contact: "sam" }),
      choice<Act>({ op: "revoke", companion: "cake", contact: "alex" }),
      choice<Act>({ op: "stop", companion: "cake" }),
      choice<Act>({ op: "capture_start", companion: "cake" }, 2),
      choice<Act>({ op: "capture_start", companion: "greg" }),
      choice<Act>({ op: "capture_done", companion: "cake", fail: false }),
      choice<Act>({ op: "capture_done", companion: "cake", fail: true }),
      choice<Act>({ op: "edge_disconnect" }),
    ];
  },
  act(w, a) {
    w.hosts.rc.send(a);
  },
  reply(w, sent, reply) {
    const a = sent.action;
    if (a.op === "issue") {
      const token = (reply as { token?: string }).token ?? "";
      const key = `${a.companion}:${a.contact}`;
      const prev = w.state.activeTokens[key];
      if (prev !== undefined && prev !== token) w.state.revokedTokens.push(prev);
      if (token !== "") w.state.activeTokens[key] = token;
    } else if (a.op === "revoke") {
      const key = `${a.companion}:${a.contact}`;
      const prev = w.state.activeTokens[key];
      if (prev !== undefined) {
        w.state.revokedTokens.push(prev);
        delete w.state.activeTokens[key];
      }
    } else if (a.op === "stop") {
      for (const key of Object.keys(w.state.activeTokens)) {
        if (!key.startsWith(`${a.companion}:`)) continue;
        const tok = w.state.activeTokens[key];
        if (tok !== undefined) w.state.revokedTokens.push(tok);
        delete w.state.activeTokens[key];
      }
    }
  },
  check(w) {
    const app = w.apps.rc;
    // Revoked/replaced tokens must NEVER authorize.
    for (const token of w.state.revokedTokens) {
      assert(
        app.remote.authorize(token) === undefined,
        "revoked-token-rejected",
        `revoked token still authorized`,
      );
    }
    // Check reload consistency: fresh RemoteManager reading the same DB must agree on every known token.
    const fresh = new RemoteManager({ db: app.db, localPort: 8765 });
    for (const token of [...w.state.revokedTokens, ...Object.values(w.state.activeTokens)]) {
      const liveScope = app.remote.authorize(token);
      const diskScope = fresh.authorize(token);
      expect(diskScope, "remote-memory-matches-db").toEqual(liveScope);
    }
    // Any companion with a listed tunnel must have at least one valid token or active route in DB.
    for (const cid of w.snapshots.rc.tunnels) {
      assert(
        app.db.getMeta(`remote_route:${cid}`) !== undefined,
        "tunnel-persisted-in-db",
        `listed tunnel ${cid} missing from db meta`,
      );
    }
  },
});
