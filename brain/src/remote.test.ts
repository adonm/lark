import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LarkDb } from "./db.ts";
import { Router } from "./router.ts";
import { CaptureStore, pruneCaptures } from "./capture.ts";
import {
  REMOTE_COOKIE,
  RemoteManager,
  defaultTunnelRunner,
  parseRouteOutput,
  resolveTunnelBin,
  type TunnelRunner,
} from "./remote.ts";
import { startHttp, type RunningHttp } from "./http.ts";
import { TimerScheduler } from "./timers.ts";
import type { PortraitManager } from "./portraits.ts";
import { FakeBrain, FakeEdge, settle } from "./testfakes.ts";

const WAV_HEADER = Buffer.alloc(44);
WAV_HEADER.write("RIFF", 0);
WAV_HEADER.writeUInt32LE(36 + 32000, 4);
WAV_HEADER.write("WAVEfmt ", 8);
WAV_HEADER.writeUInt32LE(16, 16);
WAV_HEADER.writeUInt16LE(1, 20);
WAV_HEADER.writeUInt16LE(1, 22);
WAV_HEADER.writeUInt32LE(16000, 24);
WAV_HEADER.writeUInt32LE(32000, 28);
WAV_HEADER.writeUInt16LE(2, 32);
WAV_HEADER.writeUInt16LE(16, 34);
WAV_HEADER.write("data", 36);
WAV_HEADER.writeUInt32LE(32000, 40);

function wavBytes(samples: number): Buffer {
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(i % 2 === 0 ? 1000 : -1000, i * 2);
  const header = Buffer.from(WAV_HEADER);
  header.writeUInt32LE(36 + data.length, 4);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

class FakeRunner {
  readonly calls: string[][] = [];
  fail = false;

  async run(args: readonly string[]): Promise<{ stdout: string; stderr: string; code: number }> {
    this.calls.push([...args]);
    if (this.fail) return { stdout: "", stderr: "offline", code: 1 };
    if (args[0] === "route" && args[1] === "add") {
      return { stdout: "route enabled: https://greg-tunnel.opentunnel.test\n", stderr: "", code: 0 };
    }
    return { stdout: "", stderr: "", code: 0 };
  }

  runner(): TunnelRunner {
    return (args) => this.run(args);
  }
}

function manager(_dir: string, db: LarkDb, runner: TunnelRunner): RemoteManager {
  return new RemoteManager({ db, localPort: 8765, runner, now: () => 1_760_000_000_000 });
}

test("tunnel route parsing accepts only public DNS names", () => {
  assert.deepEqual(parseRouteOutput("https://greg.opentunnel.test\n"), {
    routeName: "greg",
    url: "https://greg.opentunnel.test",
  });
  // A fresh tunnel prints creation progress before the URL line.
  assert.deepEqual(
    parseRouteOutput(
      [
        "Creating tunnel...",
        "Generating private key...",
        "Tunnel is ready.",
        "Added route e663c0b73f47773f → 127.0.0.1:8765",
        "https://e663c0b73f47773f.z6jvv6sl42pr.opentunnel.xyz",
      ].join("\n"),
    ),
    {
      routeName: "e663c0b73f47773f",
      url: "https://e663c0b73f47773f.z6jvv6sl42pr.opentunnel.xyz",
    },
  );
  assert.equal(parseRouteOutput("https://localhost\n"), undefined);
  assert.equal(parseRouteOutput("not a url"), undefined);
});

test("default tunnel runner inherits the process environment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lark-tunnel-env-"));
  const probe = join(dir, "probe.sh");
  writeFileSync(probe, '#!/bin/sh\nprintf %s "$XDG_DATA_HOME"\n', { mode: 0o755 });
  const key = "XDG_DATA_HOME";
  const before = process.env[key];
  process.env[key] = dir;
  try {
    const result = await defaultTunnelRunner(probe)([]);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, dir);
  } finally {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  }
});

test("opentunnel resolves from ~/.local/bin when PATH omits it", () => {
  const bin = join(homedir(), ".local", "bin", process.platform === "win32" ? "opentunnel.exe" : "opentunnel");
  assert.equal(resolveTunnelBin({ PATH: "/usr/local/sbin:/usr/local/bin:/usr/bin" }, (path) => path === bin), bin);
  assert.equal(resolveTunnelBin({ PATH: "/usr/bin", LARK_OPENTUNNEL_BIN: "/opt/bin/opentunnel" }, () => false), "/opt/bin/opentunnel");
  assert.equal(resolveTunnelBin({ PATH: "/usr/bin:/bin" }, () => false), undefined);
});

test("restored routes re-point at the current port", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lark-remote-route-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({ id: "greg", name: "Greg", configured: true });
  const raw = "restored-link-token";
  db.setMeta(
    "remote_token:greg:sam@example.org",
    JSON.stringify({ hash: createHash("sha256").update(raw).digest("hex"), name: "Sam" }),
  );
  db.setMeta(
    "remote_route:greg",
    JSON.stringify({
      companionId: "greg",
      routeName: "ac3ff219f43efff5",
      url: "https://ac3ff219f43efff5.skpi5vnitjyt.opentunnel.xyz",
      localPort: 33197,
      profile: "lark-restored",
      createdAt: "2026-11-23T00:52:39.542079897Z",
    }),
  );
  const fake = new FakeRunner();
  const remote = manager(dir, db, fake.runner());
  assert.equal(remote.listTunnels()[0]?.url, "https://ac3ff219f43efff5.skpi5vnitjyt.opentunnel.xyz");
  assert.equal(remote.authorize(raw)?.companionId, "greg");

  const link = await remote.issue("greg", "sam@example.org", "Sam");
  assert.match(link, /^https:\/\/ac3ff219f43efff5\.skpi5vnitjyt\.opentunnel\.xyz\/remote\?token=/);
  assert.deepEqual(fake.calls[0], ["route", "add", "127.0.0.1:8765", "--name", "ac3ff219f43efff5", "--profile", "lark-restored"]);
  const stored = JSON.parse(db.getMeta("remote_route:greg") ?? "{}") as { companionId?: string; localPort?: number };
  assert.equal(stored.companionId, "greg");
  assert.equal(stored.localPort, 8765);

  await remote.issue("greg", "sam@example.org", "Sam");
  assert.equal(fake.calls.length, 1);
});

test("route-add failures keep the CLI error in the log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lark-remote-route-error-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({ id: "greg", name: "Greg", configured: true });
  const logs: string[] = [];
  const remote = new RemoteManager({
    db,
    localPort: 8765,
    now: () => 1_760_000_000_000,
    log: (line) => logs.push(line),
    runner: async () => ({ stdout: "Creating tunnel...\nTunnel is ready.\n", stderr: "spawn opentunnel ENOENT", code: 1 }),
  });
  await assert.rejects(remote.issue("greg", "sam@example.org", "Sam"), { name: "RemoteError", status: 502 });
  assert.ok(logs.some((line) => line.includes("spawn opentunnel ENOENT")));
});

test("token rotation persists the new link before retiring the old one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lark-remote-test-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({ id: "greg", name: "Greg", configured: true });
  const fake = new FakeRunner();
  const remote = manager(dir, db, fake.runner());

  const first = await remote.issue("greg", "sam@example.org", "Sam");
  assert.match(first, /^https:\/\/greg-tunnel\.opentunnel\.test\/remote\?token=/);
  const firstToken = new URL(first).searchParams.get("token") ?? "";
  assert.equal(remote.authorize(firstToken)?.companionId, "greg");
  assert.ok(db.getMeta("remote_route:greg")?.includes("greg-tunnel"));
  assert.ok(db.getMeta("remote_token:greg:sam@example.org")?.includes("hash"));

  const second = await remote.issue("greg", "sam@example.org", "Sam");
  const secondToken = new URL(second).searchParams.get("token") ?? "";
  assert.notEqual(firstToken, secondToken);
  assert.equal(remote.authorize(firstToken), undefined);
  assert.equal(remote.authorize(secondToken)?.contactName, "Sam");
  assert.equal(fake.calls.filter((call) => call[0] === "route" && call[1] === "add").length, 1);

  const tunnels = remote.listTunnels();
  assert.equal(tunnels.length, 1);
  assert.equal(tunnels[0]?.contacts, 1);
  assert.equal(tunnels[0]?.active, true);

  await remote.revokeContact("greg", "sam@example.org");
  assert.equal(remote.authorize(secondToken), undefined);
  assert.equal(remote.listTunnels().length, 0);
  assert.ok(fake.calls.some((call) => call[0] === "route" && call[1] === "remove"));
  assert.ok(fake.calls.some((call) => call[0] === "down"));
  assert.equal(db.getMeta("remote_route:greg"), undefined);
});

test("scoped links survive a brain restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lark-remote-restore-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({ id: "greg", name: "Greg", configured: true });
  const fake = new FakeRunner();
  const first = manager(dir, db, fake.runner());
  const link = await first.issue("greg", "sam@example.org", "Sam");
  const token = new URL(link).searchParams.get("token") ?? "";
  const second = manager(dir, db, fake.runner());
  assert.equal(second.authorize(token)?.companionId, "greg");
  assert.equal(second.listTunnels()[0]?.contacts, 1);
  await second.close();
});

test("unrecognised token formats are ignored", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lark-remote-unrecognised-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({ id: "greg", name: "Greg", configured: true });
  const raw = "unrecognised-link-token";
  db.setMeta("remote_token:greg:sam@example.org", createHash("sha256").update(raw).digest("hex"));
  db.setMeta(
    "remote_route:greg",
    JSON.stringify({
      companion_id: "greg",
      route_name: "greg-tunnel",
      url: "https://greg-tunnel.opentunnel.test",
      local_port: 8765,
      profile: "lark-unrecognised",
      created_at: "2026-11-22T00:00:00Z",
    }),
  );
  const remote = manager(dir, db, new FakeRunner().runner());
  assert.equal(remote.authorize(raw), undefined);
  assert.deepEqual(remote.listTunnels(), []);
  await remote.close();
});

test("pruneCaptures enforces retention and the byte budget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lark-capture-test-"));
  const old = join(dir, "capture-greg-20200101-000000.wav");
  const oldText = join(dir, "capture-greg-20200101-000000.txt");
  const kept = join(dir, "capture-greg-20260101-000000.wav");
  writeFileSync(old, Buffer.alloc(1000));
  writeFileSync(oldText, "old\n");
  writeFileSync(kept, Buffer.alloc(1000));
  const newer = new Date();
  const older = new Date("2020-01-01T00:00:00Z");
  const { utimesSync } = await import("node:fs");
  utimesSync(kept, newer, newer);
  utimesSync(old, older, older);
  utimesSync(oldText, older, older);
  const removed = pruneCaptures(dir, 14 * 24 * 60 * 60 * 1000, 1 << 30);
  assert.equal(removed, 1004);
  assert.equal(readFileSync(kept).length, 1000);
  assert.throws(() => readFileSync(old));
  assert.throws(() => readFileSync(oldText));
  assert.equal(pruneCaptures(join(dir, "missing")), 0);
});

test("HTTP admin, remote page, SSE, history, intercom, owner, timers, memories, captures and revoke", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lark-http-test-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({ id: "greg", name: "Greg", ownerName: "Sam", form: "an old chameleon", configured: true, voice: "juniper" });
  const now = 1_760_000_000_000;
  const messages = [
    { id: "m1", role: "user", sender: "Someone", text: "hello room", channel: "in_person", ts: now, peer: "" },
    { id: "m2", role: "user", sender: "Sam", text: "hi from sam", channel: "deltachat", ts: now + 1000, peer: "sam@example.org" },
    { id: "m3", role: "assistant", sender: "Greg", text: "replying to Sam", channel: "deltachat", ts: now + 2000, peer: "sam@example.org" },
    { id: "m4", role: "user", sender: "Alex", text: "hi from alex", channel: "deltachat", ts: now + 3000, peer: "alex@example.org" },
    { id: "m5", role: "assistant", sender: "Greg", text: "I am here", channel: "in_person", ts: now + 4000, peer: "" },
  ] as const;
  for (const message of messages) {
    db.appendMessage({
      id: message.id,
      companionId: "greg",
      role: message.role,
      sender: message.sender,
      text: message.text,
      source: "test",
      channel: message.channel,
      cardTitle: "",
      tsMs: message.ts,
      peer: message.peer,
    });
  }
  const edge = new FakeEdge();
  edge.transcribeText = "capture words";
  const brain = new FakeBrain();
  const router = new Router({ db, edge, brain, now: () => now, log: () => undefined });
  edge.emit("terminal.connected", {
    terminal_id: "vocat-1",
    board: "esp-vocat",
    firmware: "0.21.0",
    width: 360,
    height: 360,
    shape: "round",
    ip: "127.0.0.1",
    reconnects: 0,
  });
  await settle();

  const fakeRunner = new FakeRunner();
  const remote = manager(dir, db, fakeRunner.runner());
  const timers = new TimerScheduler(db, { onFire: () => undefined });
  const captures = new CaptureStore({
    dir: join(dir, "debug"),
    edge,
    terminalForCompanion: () => "vocat-1",
    companionForTerminal: () => "greg",
    now: () => now,
  });
  const http: RunningHttp = await startHttp({
    host: "127.0.0.1",
    port: 0,
    adminToken: "admin-token",
    dataDir: dir,
    db,
    edge,
    router,
    remote,
    captures,
    timers,
    libraryDir: join(dir, "library"),
    opencode: true,
  });
  t.after(async () => {
    timers.stop();
    await http.close();
  });
  const base = `http://127.0.0.1:${http.port}`;
  const token = (await remote.issueLocal("greg", "sam@example.org", "Sam")).split("token=")[1] ?? "";

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  const healthBody = (await health.json()) as Record<string, unknown>;
  assert.equal(healthBody.ok, true);

  assert.equal((await fetch(`${base}/api/companions`)).status, 401);
  assert.equal((await fetch(`${base}/api/companions`, { headers: { "x-lark-token": "wrong" } })).status, 401);
  const companions = await fetch(`${base}/api/companions`, { headers: { "x-lark-token": "admin-token" } });
  assert.equal(companions.status, 200);
  const companionBody = (await companions.json()) as { companions: Array<Record<string, unknown>> };
  assert.equal(companionBody.companions[0]?.id, "greg");
  assert.equal(companionBody.companions[0]?.online, true);

  const create = await fetch(`${base}/api/companions`, {
    method: "POST",
    headers: { "x-lark-token": "admin-token", "content-type": "application/json" },
    body: JSON.stringify({ name: "Moss", form: "a sleepy turtle" }),
  });
  assert.equal(create.status, 201);
  assert.equal(((await create.json()) as Record<string, unknown>).id, "moss");

  const page = await fetch(`${base}/remote?token=${encodeURIComponent(token)}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /data-token="/);
  assert.match(html, /Greg/);
  assert.match(page.headers.get("content-security-policy") ?? "", /cdn\.jsdelivr\.net/);
  const cookie = page.headers.get("set-cookie") ?? "";
  assert.match(cookie, new RegExp(`${REMOTE_COOKIE}=`));
  assert.match(cookie, /HttpOnly/);
  assert.doesNotMatch(cookie, /;\s*Secure\b/i, "plain HTTP must omit Secure cookie flag for LAN access");

  const httpsPage = await fetch(`${base}/remote?token=${encodeURIComponent(token)}`, {
    headers: { "x-forwarded-proto": "https" },
  });
  assert.equal(httpsPage.status, 200);
  assert.match(httpsPage.headers.get("set-cookie") ?? "", /;\s*Secure\b/, "HTTPS requests include Secure cookie flag");

  assert.equal((await fetch(`${base}/remote?token=wrong`)).status, 401);
  const css = await fetch(`${base}/remote/page.css`);
  assert.equal(css.status, 200);
  assert.equal(css.headers.get("cache-control"), "no-cache");
  const cssEtag = css.headers.get("etag");
  assert.ok(cssEtag !== null);
  const cssCached = await fetch(`${base}/remote/page.css`, { headers: { "if-none-match": cssEtag ?? "" } });
  assert.equal(cssCached.status, 304);
  assert.equal((await fetch(`${base}/remote/app.js`)).status, 200);

  const sse = await fetch(`${base}/remote/events?token=${encodeURIComponent(token)}`);
  assert.equal(sse.status, 200);
  const reader = sse.body?.getReader();
  assert.ok(reader !== undefined);
  let buffered = "";
  while (!buffered.includes("event: state")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffered += new TextDecoder().decode(chunk.value);
  }
  assert.match(buffered, /"name":"Greg"/);
  await reader.cancel();

  // State mutations are pushed immediately; a burst coalesces into one frame.
  const snap = router.snapshot("greg");
  assert.equal(snap.terminals[0]?.capabilities?.audio, true);
  edge.emit("terminal.sensors", {
    terminal_id: "vocat-1",
    temp_c: 22.8,
    humidity_pct: 48,
    battery_mv: 4050,
    muted: true,
    env_valid: true,
    imu_valid: false,
  });
  const snapWithSensors = router.snapshot("greg");
  assert.equal(snapWithSensors.terminals[0]?.sensors?.temp_c, 22.8);
  assert.equal(snapWithSensors.terminals[0]?.sensors?.humidity_pct, 48);
  assert.equal(snapWithSensors.terminals[0]?.sensors?.muted, true);

  const live = await fetch(`${base}/remote/events?token=${encodeURIComponent(token)}`);
  const liveReader = live.body?.getReader();
  assert.ok(liveReader !== undefined);
  let liveText = "";
  while (!liveText.includes("event: state")) {
    const chunk = await liveReader.read();
    if (chunk.done) break;
    liveText += new TextDecoder().decode(chunk.value);
  }
  const changedAt = Date.now();
  await router.setVoice("greg", "sterling", false);
  const deadline = changedAt + 700;
  while (!liveText.includes('"voice":"sterling"') && Date.now() < deadline) {
    const chunk = await Promise.race([
      liveReader.read(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
    ]);
    if (chunk === null) continue;
    if (chunk.done) break;
    liveText += new TextDecoder().decode(chunk.value);
  }
  assert.match(liveText, /"voice":"sterling"/);
  assert.ok(Date.now() - changedAt < 700, "SSE waited for a polling tick");
  await liveReader.cancel();

  const all = (await (
    await fetch(`${base}/remote/api/history?channel=all&limit=20`, { headers: { "x-lark-remote-token": token } })
  ).json()) as { items: Array<Record<string, unknown>> };
  const texts = all.items.map((item) => item.text);
  assert.deepEqual(texts, ["hello room", "hi from sam", "replying to Sam", "I am here"]);
  assert.ok(!texts.includes("hi from alex"));

  const onlyDc = (await (
    await fetch(`${base}/remote/api/history?channel=deltachat`, { headers: { "x-lark-remote-token": token } })
  ).json()) as { items: Array<Record<string, unknown>> };
  assert.deepEqual(onlyDc.items.map((item) => item.text), ["hi from sam", "replying to Sam"]);

  const search = (await (
    await fetch(`${base}/remote/api/history?q=room`, { headers: { "x-lark-remote-token": token } })
  ).json()) as { items: Array<Record<string, unknown>> };
  assert.deepEqual(search.items.map((item) => item.text), ["hello room"]);

  const say = await fetch(`${base}/remote/api/say`, {
    method: "POST",
    headers: { "x-lark-remote-token": token, "content-type": "application/json" },
    body: JSON.stringify({ text: "hello from the page" }),
  });
  assert.equal(say.status, 200);
  assert.match(edge.spoken.map((chunk) => chunk.text).join(" "), /hello from the page/);
  edge.emit("playback.done", { terminal_id: "vocat-1", stream_id: 1, aborted: false, underruns_delta: 0 });
  await settle();

  const intercom = await fetch(`${base}/remote/api/intercom`, {
    method: "POST",
    headers: { "x-lark-remote-token": token, "content-type": "application/json" },
    body: JSON.stringify({ to: "greg", text: "time for tea" }),
  });
  assert.equal(intercom.status, 200);
  assert.match(edge.spoken.at(-1)?.text ?? "", /Sam says: time for tea/);
  edge.emit("playback.done", { terminal_id: "vocat-1", stream_id: 2, aborted: false, underruns_delta: 0 });
  await settle();

  const ownerRes = await fetch(`${base}/remote/api/owner`, {
    method: "POST",
    headers: { "x-lark-remote-token": token, "content-type": "application/json" },
    body: JSON.stringify({ owner_name: "Sammy" }),
  });
  assert.equal(ownerRes.status, 200);
  assert.equal(db.getCompanion("greg")?.ownerName, "Sammy");

  const timerRes = await fetch(`${base}/remote/api/timers`, {
    method: "POST",
    headers: { "x-lark-remote-token": token, "content-type": "application/json" },
    body: JSON.stringify({ label: "Tea", in_seconds: 120 }),
  });
  assert.equal(timerRes.status, 200);
  const createdTimer = ((await timerRes.json()) as { timer: { id: string } }).timer;
  const delTimer = await fetch(`${base}/remote/api/timers/${encodeURIComponent(createdTimer.id)}`, {
    method: "DELETE",
    headers: { "x-lark-remote-token": token },
  });
  assert.equal(delTimer.status, 200);

  const memRes = await fetch(`${base}/remote/api/memories`, {
    method: "POST",
    headers: { "x-lark-remote-token": token, "content-type": "application/json" },
    body: JSON.stringify({ scope: "companion", key: "favorite_tea", value: "oolong" }),
  });
  assert.equal(memRes.status, 200);
  assert.equal(db.getMemory("companion:greg", "favorite_tea")?.value, "oolong");
  const delMem = await fetch(`${base}/remote/api/memories/companion/favorite_tea`, {
    method: "DELETE",
    headers: { "x-lark-remote-token": token },
  });
  assert.equal(delMem.status, 200);
  assert.equal(db.getMemory("companion:greg", "favorite_tea"), undefined);

  assert.equal((await fetch(`${base}/remote/api/listen`, { method: "POST", headers: { "x-lark-remote-token": token, "content-type": "application/json" }, body: JSON.stringify({ listening: true }) })).status, 404);
  const manifest = await fetch(`${base}/remote/pwa/manifest.webmanifest`, { headers: { "x-lark-remote-token": token } });
  assert.equal(manifest.status, 200);
  const manifestBody = (await manifest.json()) as Record<string, unknown>;
  assert.equal(manifestBody.name, "Greg");
  assert.equal((await fetch(`${base}/remote/pwa/icon-192.png`, { headers: { "x-lark-remote-token": token } })).status, 200);

  const captureDir = join(dir, "debug");
  mkdirSync(captureDir, { recursive: true });
  const captureName = "capture-greg-20260101-000001";
  writeFileSync(join(captureDir, `${captureName}.wav`), wavBytes(16000));
  const list = (await (
    await fetch(`${base}/remote/api/captures`, { headers: { "x-lark-remote-token": token } })
  ).json()) as { captures: Array<Record<string, unknown>> };
  assert.equal(list.captures[0]?.name, captureName);
  assert.equal(list.captures[0]?.seconds, 1);

  const transcribe = await fetch(`${base}/remote/api/captures/${captureName}/transcribe`, {
    method: "POST",
    headers: { "x-lark-remote-token": token, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(transcribe.status, 200);
  assert.equal(((await transcribe.json()) as Record<string, unknown>).transcript, "capture words");
  assert.equal(readFileSync(join(captureDir, `${captureName}.txt`), "utf8"), "capture words\n");

  const wav = await fetch(`${base}/remote/api/captures/${captureName}.wav`, {
    headers: { "x-lark-remote-token": token, range: "bytes=0-99" },
  });
  assert.equal(wav.status, 206);
  assert.equal((await wav.arrayBuffer()).byteLength, 100);
  const wavTail = await fetch(`${base}/remote/api/captures/${captureName}.wav`, {
    headers: { "x-lark-remote-token": token, range: "bytes=100-199" },
  });
  assert.equal(wavTail.status, 206);
  assert.equal(wavTail.headers.get("content-range"), `bytes 100-199/${wavBytes(16000).length}`);
  assert.equal((await wavTail.arrayBuffer()).byteLength, 100);

  const started = await fetch(`${base}/remote/api/capture`, {
    method: "POST",
    headers: { "x-lark-remote-token": token, "content-type": "application/json" },
    body: JSON.stringify({ seconds: 5 }),
  });
  assert.equal(started.status, 200);
  const startedBody = (await started.json()) as Record<string, unknown>;
  edge.emitCaptureDone({
    terminal_id: "vocat-1",
    capture_id: String(startedBody.name),
    path: join(captureDir, `${String(startedBody.name)}.wav`),
    seconds: 5,
  });
  const status = captures.status("greg");
  assert.equal(status.state, "done");

  const deleted = await fetch(`${base}/remote/api/captures/${captureName}`, {
    method: "DELETE",
    headers: { "x-lark-remote-token": token },
  });
  assert.equal(deleted.status, 204);
  assert.throws(() => readFileSync(join(captureDir, `${captureName}.wav`)));

  const tunnels = (await (
    await fetch(`${base}/api/remote/tunnels`, { headers: { "x-lark-token": "admin-token" } })
  ).json()) as { tunnels: unknown[] };
  assert.equal(tunnels.tunnels.length, 0);

  const revoked = await fetch(`${base}/remote/api/revoke`, {
    method: "POST",
    headers: { "x-lark-remote-token": token, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(revoked.status, 200);
  assert.equal((await fetch(`${base}/remote/api/captures`, { headers: { "x-lark-remote-token": token } })).status, 401);
});

test("remote portrait route keeps the SSE snapshot compact and revalidates with ETag", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lark-portrait-http-"));
  const db = new LarkDb(join(dir, "lark.db"));
  const portraitId = "b".repeat(32);
  db.upsertCompanion({ id: "greg", name: "Greg", configured: true, portraitId });
  const portraitDir = join(dir, "portraits", portraitId);
  mkdirSync(portraitDir, { recursive: true });
  const png = Buffer.from("portrait-bytes");
  writeFileSync(join(portraitDir, "sheet.png"), png);
  const portraits = {
    dirFor: (id: string) => (id === portraitId ? portraitDir : undefined),
    request: async () => portraitId,
  };
  const edge = new FakeEdge();
  const router = new Router({
    db,
    edge,
    brain: new FakeBrain(),
    portraits,
    log: () => undefined,
  });
  const remote = manager(dir, db, new FakeRunner().runner());
  const captures = new CaptureStore({
    dir: join(dir, "debug"),
    edge,
    terminalForCompanion: () => undefined,
    companionForTerminal: () => undefined,
  });
  const http = await startHttp({
    host: "127.0.0.1",
    port: 0,
    adminToken: "t",
    dataDir: dir,
    db,
    edge,
    router,
    remote,
    captures,
    portraits: portraits as unknown as PortraitManager,
    libraryDir: join(dir, "library"),
  });
  try {
    const base = `http://127.0.0.1:${http.port}`;
    const token = (await remote.issueLocal("greg", "sam@example.org", "Sam")).split("token=")[1] ?? "";
    const snapshot = router.snapshot("greg");
    assert.equal(snapshot.companion.portraitUrl, `/remote/api/portrait?v=${portraitId}`);
    assert.equal("portrait" in snapshot.companion, false);

    const first = await fetch(`${base}/remote/api/portrait?token=${encodeURIComponent(token)}`);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("cache-control"), "private, max-age=60");
    const etag = first.headers.get("etag");
    assert.ok(etag !== null);
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), png);

    const rest = await fetch(`${base}/remote/api/portrait?token=${encodeURIComponent(token)}`, {
      headers: { "if-none-match": etag ?? "" },
    });
    assert.equal(rest.status, 304);
    assert.equal((await rest.arrayBuffer()).byteLength, 0);

    assert.equal((await fetch(`${base}/remote/api/portrait?token=wrong`)).status, 401);
  } finally {
    await http.close();
  }
});

test("admin tunnel routes list and stop active companion routes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lark-tunnel-http-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({ id: "greg", name: "Greg", configured: true });
  const fakeRunner = new FakeRunner();
  const remote = manager(dir, db, fakeRunner.runner());
  await remote.issue("greg", "sam@example.org", "Sam");

  const edge = new FakeEdge();
  const brain = new FakeBrain();
  const router = new Router({ db, edge, brain, log: () => undefined });
  const captures = new CaptureStore({
    dir: join(dir, "debug"),
    edge,
    terminalForCompanion: () => undefined,
    companionForTerminal: () => undefined,
  });
  const http = await startHttp({
    host: "127.0.0.1",
    port: 0,
    adminToken: "t",
    dataDir: dir,
    db,
    edge,
    router,
    remote,
    captures,
    libraryDir: join(dir, "library"),
  });
  try {
    const base = `http://127.0.0.1:${http.port}`;
    const list = (await (await fetch(`${base}/api/remote/tunnels`, { headers: { "x-lark-token": "t" } })).json()) as {
      tunnels: Array<Record<string, unknown>>;
    };
    assert.equal(list.tunnels[0]?.companion_id, "greg");
    const stopped = await fetch(`${base}/api/remote/tunnels/greg`, { method: "DELETE", headers: { "x-lark-token": "t" } });
    assert.equal(stopped.status, 204);
    assert.equal(remote.listTunnels().length, 0);
  } finally {
    await http.close();
  }
});
