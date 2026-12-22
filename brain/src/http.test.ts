import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LarkDb } from "./db.ts";
import { Router } from "./router.ts";
import { CaptureStore } from "./capture.ts";
import { RemoteManager } from "./remote.ts";
import { TimerScheduler } from "./timers.ts";
import { startHttp, type RunningHttp } from "./http.ts";
import { FakeBrain, FakeEdge } from "./testfakes.ts";

interface Server {
  http: RunningHttp;
  base: string;
  dir: string;
  db: LarkDb;
  edge: FakeEdge;
  router: Router;
  timers: TimerScheduler;
  token: string;
}

async function server(): Promise<Server> {
  const dir = mkdtempSync(join(tmpdir(), "lark-http-test-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({ id: "greg", name: "Greg", ownerName: "Sam", form: "a chameleon", configured: true });
  const edge = new FakeEdge();
  const router = new Router({ db, edge, brain: new FakeBrain(), log: () => undefined });
  const remote = new RemoteManager({ db, localPort: 8765, runner: async () => ({ stdout: "", stderr: "", code: 0 }) });
  const timers = new TimerScheduler(db, { onFire: () => undefined });
  const captures = new CaptureStore({
    dir: join(dir, "debug"),
    edge,
    terminalForCompanion: () => undefined,
    companionForTerminal: () => undefined,
  });
  let modelsState = {
    primary: "p/m1",
    fallback: "p/m2",
    deep: "p/m3",
    defaults: { primary: "p/m1", fallback: "p/m2", deep: "p/m3" },
    overrides: {} as Record<string, string>,
  };
  const http = await startHttp({
    host: "127.0.0.1",
    port: 0,
    adminToken: "admin",
    dataDir: dir,
    db,
    edge,
    router,
    remote,
    captures,
    timers,
    libraryDir: join(dir, "library"),
    models: {
      get: () => modelsState,
      set: (patch) => {
        if (patch.reset) {
          modelsState = { ...modelsState, ...modelsState.defaults, overrides: {} };
        } else {
          modelsState = {
            ...modelsState,
            ...(patch.primary === undefined ? {} : { primary: patch.primary }),
            ...(patch.fallback === undefined ? {} : { fallback: patch.fallback }),
            ...(patch.deep === undefined ? {} : { deep: patch.deep }),
          };
        }
        return modelsState;
      },
    },
  });
  const token = (await remote.issueLocal("greg", "sam@example.org", "Sam")).split("token=")[1] ?? "";
  return { http, base: `http://127.0.0.1:${http.port}`, dir, db, edge, router, timers, token };
}

const ADMIN = { "x-lark-token": "admin" };
const ADMIN_JSON = { "x-lark-token": "admin", "content-type": "application/json" };

test("OTA files are admin-only and refuse traversal and non-GET", async (t) => {
  const s = await server();
  t.after(async () => {
    s.timers.stop();
    await s.http.close();
  });
  const dir = join(s.dir, "ota");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fw.bin"), Buffer.from("firmware"));
  writeFileSync(join(dir, "manifest.json"), "{}");

  assert.equal((await fetch(`${s.base}/ota/fw.bin`)).status, 401);
  const bin = await fetch(`${s.base}/ota/fw.bin`, { headers: ADMIN });
  assert.equal(bin.status, 200);
  assert.equal(bin.headers.get("content-type"), "application/octet-stream");
  assert.equal(await bin.text(), "firmware");
  const manifest = await fetch(`${s.base}/ota/manifest.json`, { headers: ADMIN });
  assert.equal(manifest.headers.get("content-type"), "application/json; charset=utf-8");

  assert.equal((await fetch(`${s.base}/ota/missing.bin`, { headers: ADMIN })).status, 404);
  assert.equal((await fetch(`${s.base}/ota/fw.bin`, { method: "POST", headers: ADMIN })).status, 404);
  const traversal = await fetch(`${s.base}/ota/%2e%2e%2flark.db`, { headers: ADMIN });
  assert.equal(traversal.status, 404);
});

test("admin routes reject bad auth, methods and payloads and support owner_name and /api/intercom", async (t) => {
  const s = await server();
  t.after(async () => {
    s.timers.stop();
    await s.http.close();
  });
  assert.equal((await fetch(`${s.base}/api/companions`, { headers: { "x-lark-token": "wrong" } })).status, 401);
  assert.equal((await fetch(`${s.base}/api/unknown`, { headers: ADMIN })).status, 404);
  assert.equal((await fetch(`${s.base}/api/companions/greg`, { method: "POST", headers: ADMIN })).status, 404);
  assert.equal(
    (await fetch(`${s.base}/api/companions`, { method: "POST", headers: ADMIN_JSON, body: "{" })).status,
    400,
  );
  assert.equal(
    (await fetch(`${s.base}/api/companions`, { method: "POST", headers: ADMIN_JSON, body: JSON.stringify({ name: "" }) })).status,
    400,
  );
  assert.equal(
    (await fetch(`${s.base}/api/companions`, { method: "POST", headers: ADMIN_JSON, body: JSON.stringify({ name: "Greg" }) })).status,
    409,
  );
  assert.equal((await fetch(`${s.base}/api/companions/No%20Way`, { headers: ADMIN })).status, 400);
  const patched = await fetch(`${s.base}/api/companions/greg`, {
    method: "PATCH",
    headers: ADMIN_JSON,
    body: JSON.stringify({ form: "a fox", owner_name: "Jordan" }),
  });
  assert.equal(patched.status, 200);
  assert.equal(s.db.getCompanion("greg")?.form, "a fox");
  assert.equal(s.db.getCompanion("greg")?.ownerName, "Jordan");

  // /api/intercom returns 404 for unknown target and 409 when offline.
  assert.equal(
    (await fetch(`${s.base}/api/intercom`, { method: "POST", headers: ADMIN_JSON, body: JSON.stringify({ to: "nobody", text: "hi" }) })).status,
    404,
  );
  assert.equal(
    (await fetch(`${s.base}/api/intercom`, { method: "POST", headers: ADMIN_JSON, body: JSON.stringify({ to: "greg", text: "hi" }) })).status,
    409,
  );
});

test("terminal routes accept volume changes and reject bad integers", async (t) => {
  const s = await server();
  t.after(async () => {
    s.timers.stop();
    await s.http.close();
  });
  s.db.upsertTerminal({ id: "vocat-1", kind: "esp-vocat", companionId: "greg", ip: "", port: 0, lastSeen: 1, createdAt: "2026-01-01T00:00:00Z" });

  const list = (await (await fetch(`${s.base}/api/terminals`, { headers: ADMIN })).json()) as {
    terminals: Array<Record<string, unknown>>;
  };
  assert.equal(list.terminals[0]?.id, "vocat-1");
  const volume = await fetch(`${s.base}/api/terminals/vocat-1/volume`, {
    method: "POST",
    headers: ADMIN_JSON,
    body: JSON.stringify({ volume: 50 }),
  });
  assert.equal(volume.status, 200);
  assert.equal(s.db.getTerminalVolume("vocat-1"), 50);
  assert.equal(
    (await fetch(`${s.base}/api/terminals/vocat-1/volume`, { method: "POST", headers: ADMIN_JSON, body: JSON.stringify({ volume: 1.5 }) })).status,
    400,
  );
  assert.equal((await fetch(`${s.base}/api/terminals/vocat-1`, { method: "DELETE", headers: ADMIN })).status, 204);
  assert.equal(s.db.getTerminal("vocat-1"), undefined);
});

test("/health reports edge model readiness", async (t) => {
  const s = await server();
  t.after(async () => {
    s.timers.stop();
    await s.http.close();
  });
  s.edge.healthReply = {
    ok: false,
    models: { tts: { state: "ready" }, stt: { state: "loading" }, smart_turn: { state: "ready" }, silero: { state: "ready" } },
    terminals: 1,
  };
  const health = (await (await fetch(`${s.base}/health`)).json()) as Record<string, unknown>;
  assert.equal(health.tts, true);
  assert.equal(health.stt, false);
  assert.equal(health.models_ready, false);
});

test("remote API rejects wrong methods, bad filters, out-of-scope resources and removed routes", async (t) => {
  const s = await server();
  t.after(async () => {
    s.timers.stop();
    await s.http.close();
  });
  const remote = { "x-lark-remote-token": s.token };
  const remoteJson = { "x-lark-remote-token": s.token, "content-type": "application/json" };
  assert.equal((await fetch(`${s.base}/remote`, { method: "POST", headers: remote })).status, 404);
  assert.equal((await fetch(`${s.base}/remote/api/say`, { headers: remote })).status, 404);
  assert.equal((await fetch(`${s.base}/remote/api/history?channel=email`, { headers: remote })).status, 400);
  assert.equal((await fetch(`${s.base}/remote/api/history?cursor=bm90LWEtY3Vyc29y`, { headers: remote })).status, 400);
  assert.equal(
    (
      await fetch(`${s.base}/remote/api/volume`, {
        method: "POST",
        headers: remoteJson,
        body: JSON.stringify({ terminal: "someone-else", volume: 20 }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${s.base}/remote/api/owner`, {
        method: "POST",
        headers: remoteJson,
        body: JSON.stringify({ companion_id: "mint", owner_name: "Mallory" }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${s.base}/remote/api/memories`, {
        method: "POST",
        headers: remoteJson,
        body: JSON.stringify({ scope: "companion:mint", key: "k", value: "v" }),
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetch(`${s.base}/remote/api/unknown`, { method: "POST", headers: remoteJson, body: "{}" })).status,
    404,
  );
  assert.equal((await fetch(`${s.base}/remote/api/portrait`, { headers: remote })).status, 404);
  assert.equal((await fetch(`${s.base}/remote/api/captures`, { headers: { "x-lark-remote-token": "nope" } })).status, 401);
});

test("remote API enforces CSRF header auth and JSON Content-Type, and model edits notify router subscribers", async (t) => {
  const s = await server();
  t.after(async () => {
    s.timers.stop();
    await s.http.close();
  });
  const cookieHeader = `lark_remote=${encodeURIComponent(s.token)}`;

  // Cookie and query auth continue to work for GET routes.
  assert.equal((await fetch(`${s.base}/remote/api/captures`, { headers: { cookie: cookieHeader } })).status, 200);
  assert.equal((await fetch(`${s.base}/remote/api/captures?token=${encodeURIComponent(s.token)}`)).status, 200);

  // Cookie-only and query-only mutations are rejected with 401.
  assert.equal(
    (
      await fetch(`${s.base}/remote/api/owner`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({ owner_name: "Mallory" }),
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fetch(`${s.base}/remote/api/owner?token=${encodeURIComponent(s.token)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ owner_name: "Mallory" }),
      })
    ).status,
    401,
  );
  assert.equal(
    (await fetch(`${s.base}/remote/api/timers/nonexistent`, { method: "DELETE", headers: { cookie: cookieHeader } })).status,
    401,
  );

  // Non-JSON Content-Type (e.g. text/plain or form-urlencoded) is rejected with 415.
  assert.equal(
    (
      await fetch(`${s.base}/remote/api/owner`, {
        method: "POST",
        headers: { "x-lark-remote-token": s.token, "content-type": "text/plain" },
        body: JSON.stringify({ owner_name: "Mallory" }),
      })
    ).status,
    415,
  );
  assert.equal(
    (
      await fetch(`${s.base}/remote/api/owner`, {
        method: "POST",
        headers: { "x-lark-remote-token": s.token, "content-type": "application/x-www-form-urlencoded" },
        body: "owner_name=Mallory",
      })
    ).status,
    415,
  );
  assert.equal(s.db.getCompanion("greg")?.ownerName, "Sam");

  // Both PATCH /api/models and POST /remote/api/models notify router subscribers.
  let notifications = 0;
  const unsub = s.router.subscribe(() => { notifications++; });
  try {
    const adminModelRes = await fetch(`${s.base}/api/models`, {
      method: "PATCH",
      headers: ADMIN_JSON,
      body: JSON.stringify({ primary: "p/m9" }),
    });
    assert.equal(adminModelRes.status, 200);
    assert.equal(notifications, 1);

    const remoteModelRes = await fetch(`${s.base}/remote/api/models`, {
      method: "POST",
      headers: { "x-lark-remote-token": s.token, "content-type": "application/json" },
      body: JSON.stringify({ fallback: "p/m8" }),
    });
    assert.equal(remoteModelRes.status, 200);
    assert.equal(notifications, 2);
  } finally {
    unsub();
  }
});

test("remote memories API stamps updated_by, supports append/remove, and enforces optimistic versions", async (t) => {
  const s = await server();
  t.after(async () => {
    s.timers.stop();
    await s.http.close();
  });
  const headers = { "x-lark-remote-token": s.token, "content-type": "application/json" };

  const append1 = await fetch(`${s.base}/remote/api/memories`, {
    method: "POST",
    headers,
    body: JSON.stringify({ scope: "family", op: "append", key: "groceries", value: "milk" }),
  });
  assert.equal(append1.status, 200);
  const body1 = (await append1.json()) as {
    memory: { scope: string; value: unknown; version: number; updatedBy: string };
    state: { memories: Array<{ scope: string; key: string; updated_by?: string }> };
  };
  assert.equal(body1.memory.scope, "shared");
  assert.deepEqual(body1.memory.value, ["milk"]);
  assert.equal(body1.memory.updatedBy, "Sam");
  assert.equal(body1.state.memories.find((m) => m.key === "groceries")?.updated_by, "Sam");

  const append2 = await fetch(`${s.base}/remote/api/memories`, {
    method: "POST",
    headers,
    body: JSON.stringify({ scope: "shared", op: "append", key: "groceries", value: "eggs", expected_version: 1 }),
  });
  assert.equal(append2.status, 200);

  // Stale version returns 409 Conflict.
  const stale = await fetch(`${s.base}/remote/api/memories`, {
    method: "POST",
    headers,
    body: JSON.stringify({ scope: "shared", op: "append", key: "groceries", value: "bread", expected_version: 1 }),
  });
  assert.equal(stale.status, 409);

  // Remove item updates list and returns removed: 1.
  const rm = await fetch(`${s.base}/remote/api/memories`, {
    method: "POST",
    headers,
    body: JSON.stringify({ scope: "shared", op: "remove", key: "groceries", value: "MILK" }),
  });
  assert.equal(rm.status, 200);
  const rmBody = (await rm.json()) as { removed: number; memory: { value: unknown } };
  assert.equal(rmBody.removed, 1);
  assert.deepEqual(rmBody.memory.value, ["eggs"]);
});
