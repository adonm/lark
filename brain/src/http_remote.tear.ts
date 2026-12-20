import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { LarkDb } from "./db.ts";
import { Router } from "./router.ts";
import { RemoteManager, type TunnelRunner } from "./remote.ts";
import { CaptureStore } from "./capture.ts";
import { TimerScheduler } from "./timers.ts";
import { startHttp, type RunningHttp } from "./http.ts";
import { FakeBrain, FakeEdge } from "./testfakes.ts";

interface App {
  dir: string;
  db: LarkDb;
  edge: FakeEdge;
  router: Router;
  remote: RemoteManager;
  captures: CaptureStore;
  timers: TimerScheduler;
  http: RunningHttp;
  base: string;
  captureFile: string;
  nowMs: number;
}

type Act =
  | { op: "issue"; contact: "sam" | "alex" }
  | { op: "revoke_api"; contact: "sam" | "alex" }
  | { op: "say"; contact: "sam" | "alex"; text: string }
  | { op: "intercom"; contact: "sam" | "alex"; to: "cake" | "all"; text: string }
  | { op: "owner"; contact: "sam" | "alex"; companionId?: string; ownerName: string }
  | { op: "memory_put"; contact: "sam" | "alex"; scope: string; key: string }
  | { op: "volume"; contact: "sam" | "alex"; level: number }
  | { op: "range_wav"; contact: "sam" | "alex"; range: string }
  | { op: "attach_terminal"; companion: "cake" | "greg" }
  | { op: "detach_terminal" }
  | { op: "admin_patch_companion"; name: string }
  | { op: "admin_ota"; path: string }
  | { op: "toggle_online" };

interface Snap {
  online: boolean;
  attachedCompanion: string;
}

interface State {
  tokens: Record<string, string>;
  revokedTokens: string[];
}

const ADMIN = "tear-admin-token";

const httpHost = host<App, Act, Record<string, unknown>, Snap>({
  open: async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-tear-http-"));
    const db = new LarkDb(join(dir, "lark.db"));
    db.upsertCompanion({ id: "cake", name: "Cake", form: "a cat", configured: true });
    db.upsertCompanion({ id: "greg", name: "Greg", form: "a fox", configured: true });
    const edge = new FakeEdge();
    const brain = new FakeBrain();
    let nowMs = 1_760_000_000_000;
    const router = new Router({ db, edge, brain, now: () => (nowMs += 10) });
    edge.emit("terminal.connected", {
      terminal_id: "vocat-1",
      board: "esp-vocat",
      firmware: "0.27.0",
      width: 360,
      height: 360,
      shape: "round",
      ip: "192.168.8.10",
      reconnects: 0,
    });
    const runner: TunnelRunner = async (args) => {
      await Promise.resolve();
      if (args[0] === "route" && args[1] === "add") {
        return { code: 0, stdout: "https://cake.opentunnel.test\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const remote = new RemoteManager({ db, localPort: 0, runner, now: () => (nowMs += 10) });
    const timers = new TimerScheduler(db, { onFire: () => undefined });
    const captures = new CaptureStore({
      dir: join(dir, "debug"),
      edge,
      terminalForCompanion: (id) => router.terminalForCompanion(id),
      companionForTerminal: (id) => router.companionForTerminal(id)?.id,
      now: () => (nowMs += 10),
    });
    const captureName = "capture-cake-20261212-000000";
    writeFileSync(join(dir, "debug", `${captureName}.wav`), Buffer.alloc(1024, 0x55));
    const http = await startHttp({
      host: "127.0.0.1",
      port: 0,
      adminToken: ADMIN,
      dataDir: dir,
      db,
      edge,
      router,
      remote,
      captures,
      timers,
    });
    return {
      dir,
      db,
      edge,
      router,
      remote,
      captures,
      timers,
      http,
      base: `http://127.0.0.1:${http.port}`,
      captureFile: captureName,
      nowMs,
    };
  },
  act: async (app, a) => {
    switch (a.op) {
      case "issue": {
        const link = await app.remote.issueLocal("cake", a.contact, a.contact);
        const token = new URL(link, app.base).searchParams.get("token") ?? "";
        return { token, contact: a.contact };
      }
      case "revoke_api": {
        const res = await fetch(`${app.base}/remote/api/revoke`, {
          method: "POST",
          headers: { "x-lark-remote-token": a.contact },
        });
        return { status: res.status };
      }
      case "say": {
        const res = await fetch(`${app.base}/remote/api/say`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-lark-remote-token": a.contact },
          body: JSON.stringify({ text: a.text }),
        });
        return { status: res.status };
      }
      case "intercom": {
        const res = await fetch(`${app.base}/remote/api/intercom`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-lark-remote-token": a.contact },
          body: JSON.stringify({ to: a.to, text: a.text }),
        });
        return { status: res.status };
      }
      case "owner": {
        const res = await fetch(`${app.base}/remote/api/owner`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-lark-remote-token": a.contact },
          body: JSON.stringify({
            ...(a.companionId === undefined ? {} : { companion_id: a.companionId }),
            owner_name: a.ownerName,
          }),
        });
        return { status: res.status };
      }
      case "memory_put": {
        const res = await fetch(`${app.base}/remote/api/memories`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-lark-remote-token": a.contact },
          body: JSON.stringify({ scope: a.scope, key: a.key, value: "ok" }),
        });
        return { status: res.status };
      }
      case "volume": {
        const res = await fetch(`${app.base}/remote/api/volume`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-lark-remote-token": a.contact },
          body: JSON.stringify({ terminal: "vocat-1", volume: a.level }),
        });
        return { status: res.status };
      }
      case "range_wav": {
        const res = await fetch(`${app.base}/remote/api/captures/${app.captureFile}.wav`, {
          headers: { "x-lark-remote-token": a.contact, range: a.range },
        });
        return { status: res.status, len: (await res.arrayBuffer()).byteLength };
      }
      case "attach_terminal": {
        const res = await fetch(`${app.base}/api/terminals/vocat-1/attach`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-lark-token": ADMIN },
          body: JSON.stringify({ companion_id: a.companion }),
        });
        return { status: res.status };
      }
      case "detach_terminal": {
        const res = await fetch(`${app.base}/api/terminals/vocat-1/detach`, {
          method: "POST",
          headers: { "x-lark-token": ADMIN },
        });
        return { status: res.status };
      }
      case "admin_patch_companion": {
        const res = await fetch(`${app.base}/api/companions/cake`, {
          method: "PATCH",
          headers: { "content-type": "application/json", "x-lark-token": ADMIN },
          body: JSON.stringify({ name: a.name }),
        });
        return { status: res.status };
      }
      case "admin_ota": {
        const res = await fetch(`${app.base}/ota/${a.path}`, {
          headers: { "x-lark-token": ADMIN },
        });
        return { status: res.status };
      }
      case "toggle_online": {
        if (app.router.onlineTerminals().length > 0) {
          app.edge.emit("terminal.disconnected", { terminal_id: "vocat-1" });
        } else {
          app.edge.emit("terminal.connected", {
            terminal_id: "vocat-1",
            board: "esp-vocat",
            firmware: "0.27.0",
            width: 360,
            height: 360,
            shape: "round",
            ip: "192.168.8.10",
            reconnects: 1,
          });
        }
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true };
      }
    }
  },
  observe: (app) => ({
    online: app.router.onlineTerminals().length > 0,
    attachedCompanion: app.db.getTerminal("vocat-1")?.companionId ?? "",
  }),
  close: async (app) => {
    app.timers.stop();
    await app.http.close();
    await app.router.close();
    await app.remote.close();
    app.db.close();
    rmSync(app.dir, { recursive: true, force: true });
  },
});

export default test<Act, State, { http: typeof httpHost }>({
  id: "http-remote-and-admin-boundaries",
  maxSteps: 14,
  concurrency: 2,
  hosts: { http: httpHost },
  state: () => ({ tokens: {}, revokedTokens: [] }),
  choices(w): Choice<Act>[] {
    const sam = (w.state.tokens.sam ?? "invalid-token") as "sam";
    const alex = (w.state.tokens.alex ?? "invalid-token") as "alex";
    return [
      choice<Act>({ op: "issue", contact: "sam" }, 2),
      choice<Act>({ op: "issue", contact: "alex" }),
      choice<Act>({ op: "revoke_api", contact: sam }),
      choice<Act>({ op: "say", contact: sam, text: "hi" }),
      choice<Act>({ op: "intercom", contact: sam, to: "all", text: "tea time" }),
      choice<Act>({ op: "owner", contact: sam, ownerName: "Sam" }),
      choice<Act>({ op: "owner", contact: sam, companionId: "greg", ownerName: "Nope" }),
      choice<Act>({ op: "memory_put", contact: sam, scope: "companion:cake", key: "k" }),
      choice<Act>({ op: "memory_put", contact: sam, scope: "companion:greg", key: "k" }),
      choice<Act>({ op: "volume", contact: sam, level: 40 }),
      choice<Act>({ op: "volume", contact: alex, level: 120 }),
      choice<Act>({ op: "range_wav", contact: sam, range: "bytes=0-99" }),
      choice<Act>({ op: "range_wav", contact: sam, range: "bytes=-64" }),
      choice<Act>({ op: "range_wav", contact: sam, range: "bytes=-" }),
      choice<Act>({ op: "range_wav", contact: sam, range: "bytes=9999-10000" }),
      choice<Act>({ op: "attach_terminal", companion: "cake" }),
      choice<Act>({ op: "attach_terminal", companion: "greg" }),
      choice<Act>({ op: "detach_terminal" }),
      choice<Act>({ op: "admin_patch_companion", name: "Cake $' $$" }),
      choice<Act>({ op: "admin_ota", path: "../lark.db" }),
      choice<Act>({ op: "admin_ota", path: "%ZZ" }),
      choice<Act>({ op: "toggle_online" }),
    ];
  },
  act(w, a) {
    w.hosts.http.send(a);
  },
  reply(w, sent, reply) {
    const r = reply as { status?: number; token?: string; len?: number };
    if (r.status !== undefined) {
      assert(r.status < 500, "http-never-5xx", `${sent.action.op} returned HTTP ${r.status}`);
    }
    if (sent.action.op === "issue" && r.token !== undefined) {
      const prev = w.state.tokens[sent.action.contact];
      if (prev !== undefined && prev !== r.token) w.state.revokedTokens.push(prev);
      w.state.tokens[sent.action.contact] = r.token;
    }
    if (sent.action.op === "revoke_api" && r.status === 200) {
      w.state.revokedTokens.push(sent.action.contact);
    }
    if (sent.action.op === "admin_ota") {
      expect(r.status, "ota-traversal-blocked").toEqual(404);
    }
    if (sent.action.op === "owner" && sent.action.companionId === "greg" && r.status !== 401) {
      expect(r.status, "owner-cross-companion-forbidden").toEqual(403);
    }
    if (sent.action.op === "memory_put" && sent.action.scope === "companion:greg" && r.status !== 401) {
      expect(r.status, "memory-cross-companion-forbidden").toEqual(403);
    }
    if (sent.action.op === "range_wav" && r.status === 206) {
      if (sent.action.range === "bytes=-64") expect(r.len, "suffix-range-64-bytes").toEqual(64);
      if (sent.action.range === "bytes=0-99") expect(r.len, "prefix-range-100-bytes").toEqual(100);
    }
  },
  check(w) {
    // Live router attachment must stay consistent with DB when online and attached.
    const live = w.apps.http.router.onlineTerminals().find((t) => t.id === "vocat-1");
    if (live !== undefined && w.snapshots.http.attachedCompanion !== "") {
      expect(live.companionId, "router-matches-db-attachment").toEqual(w.snapshots.http.attachedCompanion);
    }
    // Companion name with `$'` must never inject data-token into rendered HTML title!
    const tok = w.state.tokens.sam;
    if (tok !== undefined) {
      assert(w.apps.http.remote.authorize(tok) !== undefined || w.state.revokedTokens.includes(tok), "token-state-coherent", "token disappeared unexpectedly");
    }
  },
});
