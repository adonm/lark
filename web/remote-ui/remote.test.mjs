// Headless-Chromium tests for the remote control page. Dev-only: run with
// `./scripts/check.sh --remote-ui`. The page is served from a loopback HTTP
// server; REST responses and the SSE stream are deterministic fakes, so no
// Lark server, tunnel, relay, or internet access is needed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const pageDir = path.join(here, "..", "remote");
const require = createRequire(import.meta.url);

function loadPlaywright() {
  const tried = [];
  for (const id of [process.env.LARK_PLAYWRIGHT_MODULE, "playwright", "playwright-core"]) {
    if (!id) continue;
    tried.push(id);
    try { return require(id); } catch {}
  }
  throw new Error(`remote UI tests need playwright or playwright-core (tried: ${tried.join(", ")}); set LARK_PLAYWRIGHT_MODULE to its directory`);
}

function chromiumExecutable() {
  if (process.env.LARK_CHROMIUM) return process.env.LARK_CHROMIUM;
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(os.homedir(), ".cache", "ms-playwright")].filter(Boolean);
  const found = [];
  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root); } catch { continue; }
    for (const name of entries) {
      const m = /^chromium(?:_headless_shell)?-(\d+)$/.exec(name);
      if (!m) continue;
      const exe = name.startsWith("chromium_headless_shell")
        ? path.join(root, name, "chrome-headless-shell-linux64", "chrome-headless-shell")
        : path.join(root, name, "chrome-linux64", "chrome");
      if (fs.existsSync(exe)) found.push({ version: Number(m[1]), exe });
    }
  }
  found.sort((a, b) => b.version - a.version);
  return found[0]?.exe;
}

const TOKEN = "testtoken";
const PORTRAIT = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const SHOTS = process.env.LARK_REMOTE_SHOTS || "/tmp/opencode/remote";

function stateUpdate(over = {}, companion = {}, terminals) {
  return {
    companion: Object.assign({
      id: "greg", name: "greg", owner_name: "Sam", form: "an old chameleon", voice: "juniper",
      live_state: "idle", portraitUrl: PORTRAIT,
    }, companion),
    terminals: terminals || [{ id: "vocat-b324", name: "VoCat", online: true, volume: 60, battery_pct: 84, charging: true }],
    timers: [
      { id: "tm1", label: "Pasta", say: "Pasta is done", chime: "timer", fire_at: "2026-12-20T18:10:00Z", fire_at_local: "6:10 PM", remaining_s: 300 },
    ],
    memories: [
      { scope: "companion:greg", key: "favorite_tea", value: "earl grey", version: 1, updated_at: 1760000000000 },
      { scope: "shared", key: "wifi_guest", value: "sunflower", version: 2, updated_at: 1760000001000 },
    ],
    voices: [{ id: "juniper", name: "Juniper" }, { id: "sterling", name: "Sterling" }],
    ...over,
  };
}

function rows(prefix, count, extra = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${i}`,
    speaker: i % 2 ? "greg" : "Sam",
    channel: i % 2 ? "in_person" : "deltachat",
    text: `${prefix} message ${i}`,
    ts_ms: 1760000000000 + i * 1000,
    ...extra,
  }));
}

let server, browser, baseURL, sseClients = [], requests = [], pending = [], current = stateUpdate();
let resolveNext, nextResolve = new Promise((r) => { resolveNext = r; });

function answer(index, body = {}, status = 200) {
  const entry = pending[index];
  if (!entry) throw new Error(`no pending request ${index}`);
  pending[index] = null;
  entry.res.writeHead(status, { "content-type": "application/json" });
  entry.res.end(JSON.stringify(body));
  entry.resolve();
}

function pushState(next) {
  current = next;
  const frame = `event: state\ndata: ${JSON.stringify(next)}\n\n`;
  for (const res of sseClients) res.write(frame);
}

function pushCapture(status) {
  const frame = `event: capture\ndata: ${JSON.stringify(status)}\n\n`;
  for (const res of sseClients) res.write(frame);
}

function imagePNG() {
  return Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
}

class Remote {
  constructor(page, errors) { this.page = page; this.errors = errors; }

  static async open(browser) {
    const errors = [];
    current = stateUpdate();
    const page = await browser.newPage({ viewport: { width: 420, height: 820 } });
    page.on("pageerror", (err) => errors.push(err));
    // Oat is pinned on a CDN in production; stub it so tests stay offline.
    await page.route("https://cdn.jsdelivr.net/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "/* oat stub */" }));
    await page.goto(`${baseURL}/remote?token=${TOKEN}`);
    await page.waitForFunction(() => document.querySelector("#comp-name").textContent === "greg");
    return new Remote(page, errors);
  }

  deliver(state) { pushState(state); }

  deliverCapture(status) { pushCapture(status); }

  async waitForPath(pred, timeout = 3000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const found = requests.find(pred);
      if (found) return found;
      await this.page.waitForTimeout(20);
    }
    throw new Error("timed out waiting for a request path");
  }

  async waitForRequest(pred, timeout = 3000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      for (let i = 0; i < requests.length; i++) {
        if (pending[i] && pred(requests[i])) return { index: i, request: requests[i] };
      }
      await this.page.waitForTimeout(20);
    }
    throw new Error("timed out waiting for a request");
  }

  answer(index, body, status) { answer(index, body, status); }

  async tab(name) {
    await this.page.click(`#tab-${name}`);
    await this.page.waitForFunction((n) => {
      const btn = document.getElementById("tab-" + n);
      const panel = document.getElementById("panel-" + n);
      return btn.getAttribute("aria-selected") === "true" && !panel.hasAttribute("hidden");
    }, name);
  }

  async close() {
    assert.deepEqual(this.errors.map((e) => e.message), [], "remote page errors");
    await this.page.close();
  }

  shot(name) {
    fs.mkdirSync(SHOTS, { recursive: true });
    return this.page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
  }
}

before(async () => {
  const { chromium } = loadPlaywright();
  server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const pathname = url.pathname;
    if (pathname === "/remote" || pathname === "/remote/") {
      const page = fs.readFileSync(path.join(pageDir, "index.html"), "utf8")
        .replaceAll("{{TOKEN}}", TOKEN).replaceAll("{{TOKEN_HTML}}", TOKEN).replaceAll("{{NAME}}", "greg");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(page);
      return;
    }
    if (pathname === "/remote/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      sseClients.push(res);
      res.write(`event: state\ndata: ${JSON.stringify(current)}\n\n`);
      req.on("close", () => { sseClients = sseClients.filter((r) => r !== res); });
      return;
    }
    if (pathname.startsWith("/remote/pwa/")) {
      if (pathname.endsWith(".png")) { res.writeHead(200, { "content-type": "image/png" }); res.end(imagePNG()); return; }
      res.writeHead(200, { "content-type": "application/manifest+json" });
      res.end(JSON.stringify({ name: "greg", start_url: "/remote", icons: [{ src: "/remote/pwa/icon-192.png" }] }));
      return;
    }
    if (pathname.startsWith("/remote/api/")) {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
        requests.push({ method: req.method, path: pathname, query: Object.fromEntries(url.searchParams), body, headers: req.headers });
        if (req.method === "GET" && pathname === "/remote/api/portrait") {
          pending.push(null);
          res.writeHead(200, { "content-type": "image/png" });
          res.end(imagePNG());
          resolveNext();
          nextResolve = new Promise((r) => { resolveNext = r; });
          return;
        }
        if (req.method === "GET" && pathname.endsWith(".wav")) {
          pending.push(null);
          res.writeHead(200, { "content-type": "audio/wav" });
          res.end();
          resolveNext();
          nextResolve = new Promise((r) => { resolveNext = r; });
          return;
        }
        pending.push({ res, resolve: () => {} });
        resolveNext();
        nextResolve = new Promise((r) => { resolveNext = r; });
      });
      return;
    }
    const file = path.normalize(path.join(pageDir, pathname.replace(/^\/remote\//, "")));
    if (!file.startsWith(pageDir) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" };
    res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseURL = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true, executablePath: chromiumExecutable() });
  fs.mkdirSync(SHOTS, { recursive: true });
});

after(async () => {
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
});

function open() { return Remote.open(browser); }

test("header shows the companion portrait, name, owner subtitle, form, and live state", async () => {
  const p = await open();
  try {
    assert.equal(await p.page.evaluate(() => location.search), "");
    assert.equal(await p.page.evaluate(() => document.body.dataset.token), undefined);
    assert.equal(await p.page.textContent("#comp-name"), "greg");
    assert.equal(await p.page.textContent("#comp-owner"), "Sam's companion");
    assert.equal(await p.page.locator("#comp-owner").isVisible(), true);
    assert.equal(await p.page.textContent("#comp-form"), "an old chameleon");
    assert.equal(await p.page.title(), "greg");
    const img = p.page.locator("#portrait-wrap img.portrait");
    assert.equal(await img.count(), 1);
    assert.equal(await img.getAttribute("src"), PORTRAIT);
    assert.equal(await img.getAttribute("alt"), "greg portrait");
    assert.equal(await p.page.getAttribute("#live-state", "data-state"), "idle");
    assert.equal(await p.page.textContent("#live-state-text"), "Idle");
    p.deliver(stateUpdate({}, { live_state: "recording" }));
    await p.page.waitForFunction(() => document.querySelector("#live-state-text").textContent === "Recording");
    assert.equal(await p.page.getAttribute("#live-state", "data-state"), "recording");
    await p.shot("status");
  } finally { await p.close(); }
});

test("Intercom posts to chosen room, timers add and cancel, and volume updates cleanly", async () => {
  const p = await open();
  try {
    await p.page.fill("#intercom-input", "Hello home");
    await p.page.click(".intercom-send");
    const send = await p.waitForRequest((r) => r.path === "/remote/api/intercom");
    assert.deepEqual(send.request.body, { to: "greg", text: "Hello home" });
    assert.equal(await p.page.getAttribute("#feedback", "data-visible"), "true");
    assert.equal(await p.page.textContent("#feedback"), "Sending intercom…");
    assert.equal(await p.page.inputValue("#intercom-input"), "Hello home");
    assert.equal(await p.page.getAttribute(".intercom-send", "aria-busy"), "true");
    assert.equal(await p.page.locator(".intercom-send").isDisabled(), true);
    p.answer(send.index, { ok: true, message: "Sent to Sam.", state: stateUpdate() });
    await p.page.waitForFunction(() => document.querySelector("#feedback").textContent === "Sent to Sam.");
    assert.equal(await p.page.inputValue("#intercom-input"), "");
    assert.equal(await p.page.getAttribute("#feedback", "data-tone"), "ok");
    assert.equal(await p.page.getAttribute("#feedback", "role"), "status");
    assert.equal(await p.page.getAttribute(".intercom-send", "aria-busy"), null);

    // Cancel existing timer via two-tap confirmation.
    const cancelBtn = p.page.locator("#timer-list .timer-cancel").first();
    await cancelBtn.click();
    assert.equal(await cancelBtn.getAttribute("data-confirm"), "true");
    await cancelBtn.click();
    const delTimer = await p.waitForRequest((r) => r.path === "/remote/api/timers/tm1" && r.method === "DELETE");
    p.answer(delTimer.index, { ok: true, message: "Timer cancelled.", state: stateUpdate({ timers: [] }) });
    await p.page.waitForFunction(() => document.querySelector("#timer-list").textContent.includes("No active timers"));

    // Add a new timer.
    await p.page.fill("#timer-label", "Tea");
    await p.page.fill("#timer-minutes", "3");
    await p.page.click(".timer-add");
    const addTimer = await p.waitForRequest((r) => r.path === "/remote/api/timers" && r.method === "POST");
    assert.deepEqual(addTimer.request.body, { in_seconds: 180, label: "Tea" });
    p.answer(addTimer.index, {
      ok: true,
      message: "Timer set.",
      state: stateUpdate({
        timers: [{ id: "tm2", label: "Tea", say: "Tea", chime: "timer", fire_at: "2026-12-20T18:13:00Z", fire_at_local: "6:13 PM", remaining_s: 180 }],
      }),
    });
    await p.page.waitForFunction(() => document.querySelector("#timer-list").textContent.includes("Tea"));

    // Volume slider keeps pending value across SSE pushes.
    const slider = p.page.locator('input[type="range"][aria-label="Volume for VoCat"]');
    await slider.fill("75");
    const vol = await p.waitForRequest((r) => r.path === "/remote/api/volume");
    assert.deepEqual(vol.request.body, { terminal: "vocat-b324", volume: 75 });
    assert.equal(await slider.evaluate((el) => el.classList.contains("is-pending")), true);
    p.deliver(stateUpdate({}, {}, [{ id: "vocat-b324", name: "VoCat", online: true, volume: 60 }]));
    await p.page.waitForTimeout(50);
    assert.equal(await slider.inputValue(), "75");
    p.answer(vol.index, { ok: true, message: "Volume updated.", state: stateUpdate({}, {}, [{ id: "vocat-b324", name: "VoCat", online: true, volume: 75 }]) });
    await p.page.waitForFunction(() => !document.querySelector('input[type="range"][aria-label="Volume for VoCat"]').classList.contains("is-pending"));
    assert.equal(await slider.inputValue(), "75");
  } finally { await p.close(); }
});

test("Memories tab lists, adds, edits, and deletes memories", async () => {
  const p = await open();
  try {
    await p.tab("memories");
    const rowsLoc = p.page.locator("#memory-list li.memory-row");
    assert.equal(await rowsLoc.count(), 2);
    assert.match(await rowsLoc.nth(0).innerText(), /favorite_tea/);
    assert.match(await rowsLoc.nth(1).innerText(), /Shared/);

    // Edit populates form and saves.
    await rowsLoc.nth(0).locator(".memory-edit").click();
    assert.equal(await p.page.inputValue("#memory-key"), "favorite_tea");
    assert.equal(await p.page.inputValue("#memory-value"), "earl grey");
    await p.page.fill("#memory-value", "jasmine");
    await p.page.click(".memory-save");
    const saveReq = await p.waitForRequest((r) => r.path === "/remote/api/memories" && r.method === "POST");
    assert.deepEqual(saveReq.request.body, { scope: "companion:greg", key: "favorite_tea", value: "jasmine" });
    p.answer(saveReq.index, {
      ok: true,
      message: "Memory saved.",
      state: stateUpdate({
        memories: [
          { scope: "companion:greg", key: "favorite_tea", value: "jasmine", version: 2, updated_at: 1760000002000 },
          { scope: "shared", key: "wifi_guest", value: "sunflower", version: 2, updated_at: 1760000001000 },
        ],
      }),
    });
    await p.page.waitForFunction(() => document.querySelector("#memory-list").textContent.includes("jasmine"));

    // Two-tap delete.
    const delBtn = rowsLoc.nth(1).locator(".memory-delete");
    await delBtn.click();
    assert.equal(await delBtn.getAttribute("data-confirm"), "true");
    await delBtn.click();
    const delReq = await p.waitForRequest((r) => r.path === "/remote/api/memories/shared/wifi_guest" && r.method === "DELETE");
    p.answer(delReq.index, {
      ok: true,
      message: "Memory deleted.",
      state: stateUpdate({
        memories: [{ scope: "companion:greg", key: "favorite_tea", value: "jasmine", version: 2, updated_at: 1760000002000 }],
      }),
    });
    await p.page.waitForFunction(() => document.querySelectorAll("#memory-list li.memory-row").length === 1);
    await p.shot("memories");
  } finally { await p.close(); }
});

test("Memories tab filters by scope/search, displays updated_by, and focuses invalid inputs", async () => {
  const p = await open();
  try {
    p.deliver(stateUpdate({
      memories: [
        { scope: "shared", key: "groceries", value: ["oat milk", "eggs"], version: 2, updated_at: 1760000002000, updated_by: "Mint" },
        { scope: "companion:greg", key: "favorite_tea", value: "earl grey", version: 1, updated_at: 1760000001000, updated_by: "Greg" },
      ],
    }));
    await p.tab("memories");
    await p.page.waitForFunction(() => document.querySelector("#memory-list")?.textContent?.includes("Saved by Mint"));
    const rowsLoc = p.page.locator("#memory-list li.memory-row");
    assert.equal(await rowsLoc.count(), 2);
    assert.match(await rowsLoc.nth(0).innerText(), /Saved by Mint/);
    assert.match(await rowsLoc.nth(0).innerText(), /oat milk/);

    // Scope pills filter Shared vs Companion.
    await p.page.click('.memory-filter-bar .pill-btn[data-value="shared"]');
    assert.equal(await rowsLoc.count(), 1);
    assert.match(await rowsLoc.nth(0).innerText(), /groceries/);

    await p.page.click('.memory-filter-bar .pill-btn[data-value="companion"]');
    assert.equal(await rowsLoc.count(), 1);
    assert.match(await rowsLoc.nth(0).innerText(), /favorite_tea/);

    await p.page.click('.memory-filter-bar .pill-btn[data-value="all"]');
    assert.equal(await rowsLoc.count(), 2);

    // Search input filters by attribution/value inside <search>.
    await p.page.fill("#memory-filter", "mint eggs");
    assert.equal(await rowsLoc.count(), 1);
    assert.match(await rowsLoc.nth(0).innerText(), /groceries/);
    await p.page.fill("#memory-filter", "");
    assert.equal(await rowsLoc.count(), 2);

    // Submitting empty form marks invalid field and moves focus to #memory-key; typing clears aria-invalid.
    await p.page.click(".memory-save");
    assert.equal(await p.page.getAttribute("#memory-key", "aria-invalid"), "true");
    assert.equal(await p.page.evaluate(() => document.activeElement?.id), "memory-key");
    await p.page.fill("#memory-key", "bins");
    assert.equal(await p.page.getAttribute("#memory-key", "aria-invalid"), null);
  } finally { await p.close(); }
});

test("History lists rows, pages, filters, and searches", async () => {
  const p = await open();
  try {
    await p.tab("history");
    const req1 = await p.waitForRequest((r) => r.path === "/remote/api/history");
    assert.equal(req1.request.query.channel, "all");
    assert.equal(req1.request.query.limit, "20");
    p.answer(req1.index, { items: rows("first", 3), has_more: true, next_cursor: "cursor1" });
    await p.page.waitForFunction(() => document.querySelectorAll("#body-history .hist-item").length === 3);
    assert.match(await p.page.locator("#body-history .hist-item").first().innerText(), /first message 0/);

    await p.page.click('#body-history button:has-text("Load more")');
    const req2 = await p.waitForRequest((r) => r.query.cursor === "cursor1");
    p.answer(req2.index, { items: rows("second", 1), has_more: false });
    await p.page.waitForFunction(() => document.querySelectorAll("#body-history .hist-item").length === 4);
    assert.equal(await p.page.locator('#body-history button:has-text("Load more")').count(), 0);

    await p.page.fill("#hist-search", "weather");
    await p.page.click('#body-history button:has-text("Find")');
    const req3 = await p.waitForRequest((r) => r.query.q === "weather");
    p.answer(req3.index, { items: [{ id: "w1", speaker: "Sam", channel: "in_person", text: "How is the weather?", ts_ms: 1760000001000 }] });
    await p.page.waitForFunction(() => document.querySelectorAll("#body-history .hist-item").length === 1);
    assert.match(await p.page.locator("#body-history .hist-item").innerText(), /How is the weather\?/);
    assert.match(await p.page.locator("#body-history .hist-item").innerText(), /In person/);

    await p.page.click('#body-history .pill-btn:has-text("My Delta Chat")');
    const req4 = await p.waitForRequest((r) => r.query.channel === "deltachat");
    p.answer(req4.index, { items: [] });
    await p.page.waitForFunction(() => document.querySelector("#body-history").textContent.includes("No matching messages"));
    await p.shot("history");
  } finally { await p.close(); }
});

test("regression: history survives state pushes, tab switches, and stale responses", async () => {
  const p = await open();
  try {
    await p.tab("history");
    const req1 = await p.waitForRequest((r) => r.path === "/remote/api/history");
    p.answer(req1.index, { items: rows("page1", 2), has_more: true, next_cursor: "page2" });
    await p.page.waitForFunction(() => document.querySelectorAll("#body-history .hist-item").length === 2);
    await p.page.click('#body-history button:has-text("Load more")');
    const req2 = await p.waitForRequest((r) => r.query.cursor === "page2");
    p.answer(req2.index, { items: rows("page2", 1), has_more: false });
    await p.page.waitForFunction(() => document.querySelectorAll("#body-history .hist-item").length === 3);

    p.deliver(stateUpdate({}, { live_state: "speaking" }));
    p.deliver(stateUpdate({}, { voice: "sterling" }));
    await p.page.waitForTimeout(100);
    assert.equal(await p.page.locator("#body-history .hist-item").count(), 3);
    await p.tab("status");
    await p.tab("history");
    assert.equal(await p.page.locator("#body-history .hist-item").count(), 3);

    await p.page.fill("#hist-search", "next");
    await p.page.click('#body-history button:has-text("Find")');
    const stale = await p.waitForRequest((r) => r.query.q === "next");
    await p.page.fill("#hist-search", "newer");
    await p.page.click('#body-history button:has-text("Find")');
    const fresh = await p.waitForRequest((r) => r.query.q === "newer");
    p.answer(fresh.index, { items: rows("fresh", 1) });
    await p.page.waitForFunction(() => document.querySelectorAll("#body-history .hist-item").length === 1);
    p.answer(stale.index, { items: [] });
    await p.page.waitForTimeout(100);
    assert.equal(await p.page.locator("#body-history .hist-item").count(), 1);
    assert.doesNotMatch(await p.page.locator("#body-history").innerText(), /No matching messages/);
    await p.shot("history-regression");
  } finally { await p.close(); }
});

test("Settings updates owner name, Phonon voice, and runs Diagnostics capture", async () => {
  const p = await open();
  const name = "capture-greg-20261220-120000";
  try {
    await p.tab("settings");
    const list = await p.waitForRequest((r) => r.path === "/remote/api/captures" && r.method === "GET");
    assert.equal(list.request.query.token, undefined);
    assert.equal(list.request.headers["x-lark-remote-token"], TOKEN);
    p.answer(list.index, { captures: [] });
    await p.page.waitForFunction(() => document.querySelector("#capture-list .empty"));

    // Owner name editor
    assert.equal(await p.page.inputValue("#owner-input"), "Sam");
    await p.page.fill("#owner-input", "Jordan");
    await p.page.click(".owner-save");
    const ownerReq = await p.waitForRequest((r) => r.path === "/remote/api/owner");
    assert.deepEqual(ownerReq.request.body, { owner_name: "Jordan" });
    p.answer(ownerReq.index, { ok: true, message: "Primary user set to Jordan.", state: stateUpdate({}, { owner_name: "Jordan" }) });
    await p.page.waitForFunction(() => document.querySelector("#comp-owner").textContent === "Jordan's companion");

    // Phonon voice selection
    const pressed = () => p.page.locator(".voice-btn[aria-pressed=true]").allInnerTexts();
    assert.deepEqual(await pressed(), ["Juniper\nActive"]);
    await p.page.click('.voice-btn:has-text("Sterling")');
    const voiceReq = await p.waitForRequest((r) => r.path === "/remote/api/voice");
    assert.deepEqual(voiceReq.request.body, { voice: "sterling" });
    p.answer(voiceReq.index, { ok: true, message: "Voice updated.", state: stateUpdate({}, { owner_name: "Jordan", voice: "sterling" }) });
    await p.page.waitForFunction(() => document.querySelector('.voice-btn[aria-pressed="true"]').textContent.startsWith("Sterling"));
    assert.deepEqual(await pressed(), ["Sterling\nActive"]);
    assert.equal(await p.page.locator(".voice-btn .row-sub").count(), 1);

    // Diagnostics capture & Hex STT privacy copy
    assert.equal(await p.page.textContent('#diagnostics-root .pill-btn[aria-pressed="true"]'), "60 s");
    assert.match(await p.page.textContent(".capture-privacy"), /transcribed locally with Hex STT/);

    await p.page.click('#diagnostics-root .pill-btn:has-text("15 s")');
    await p.page.click("#capture-start");
    const start = await p.waitForRequest((r) => r.path === "/remote/api/capture");
    assert.deepEqual(start.request.body, { seconds: 15 });
    p.answer(start.index, { id: name, name, seconds: 15, started_at: "2026-12-20T12:00:00Z" });
    await p.page.waitForFunction(() => document.querySelector("#capture-start").disabled);

    p.deliverCapture({ state: "recording", id: name, name, seconds: 15, remaining: 15, started_at: "2026-12-20T12:00:00Z" });
    await p.page.waitForFunction(() => document.querySelector("#capture-progress").textContent.includes("15 s left"));
    assert.match(await p.page.textContent("#capture-reason"), /capture is in progress/i);

    p.deliverCapture({ state: "done", id: name, name, ok: true });
    const reload = await p.waitForRequest((r) => r.path === "/remote/api/captures" && r.method === "GET");
    p.answer(reload.index, { captures: [{ name, seconds: 15, size: 480044, created: "2026-12-20T12:00:00Z", computing: false }] });
    await p.page.waitForFunction((n) => {
      const rows = document.querySelectorAll("#capture-list article.capture-row");
      return rows.length === 1 && document.querySelector("#capture-list").textContent.includes(n);
    }, name);

    await p.page.click('#capture-list button:has-text("Play")');
    const wav = await p.waitForPath((r) => r.path === "/remote/api/captures/" + name + ".wav");
    assert.equal(wav.query.token, TOKEN);

    await p.page.click('#capture-list button:has-text("Transcribe")');
    const transcribe = await p.waitForRequest((r) => r.path === "/remote/api/captures/" + name + "/transcribe");
    assert.equal(transcribe.request.method, "POST");
    p.answer(transcribe.index, { name, transcript: "a tiny hello", stt_ms: 40, audio_ms: 15000, engine: "hex" });
    await p.page.waitForFunction(() => document.querySelector("#capture-list details.capture-transcript p").textContent === "a tiny hello");

    const delBtn = p.page.locator("#capture-list .capture-delete");
    await delBtn.click();
    assert.equal(await delBtn.getAttribute("data-confirm"), "true");
    await delBtn.click();
    const del = await p.waitForRequest((r) => r.path === "/remote/api/captures/" + name);
    assert.equal(del.request.method, "DELETE");
    p.answer(del.index, { ok: true });
    await p.page.waitForFunction(() => document.querySelectorAll("#capture-list article.capture-row").length === 0);
    await p.shot("settings");
  } finally { await p.close(); }
});

test("capture stays disabled during a voice turn with the reason shown", async () => {
  const p = await open();
  try {
    await p.tab("settings");
    const list = await p.waitForRequest((r) => r.path === "/remote/api/captures" && r.method === "GET");
    p.answer(list.index, { captures: [] });
    p.deliver(stateUpdate({}, { live_state: "speaking" }));
    await p.page.waitForFunction(() => document.querySelector("#capture-start").disabled);
    assert.match(await p.page.textContent("#capture-reason"), /speaking/i);
    p.deliver(stateUpdate({}, { live_state: "idle" }));
    await p.page.waitForFunction(() => !document.querySelector("#capture-start").disabled);
    assert.equal(await p.page.textContent("#capture-reason"), "Ready to record.");
  } finally { await p.close(); }
});

test("tabs support keyboard navigation and controls are labelled", async () => {
  const p = await open();
  try {
    assert.equal(await p.page.getAttribute('nav[role="tablist"]', "aria-label"), "Remote sections");
    assert.equal(await p.page.locator('.tab-btn[role="tab"]').count(), 4);
    assert.equal(await p.page.getAttribute("#tab-memories", "aria-controls"), "panel-memories");
    assert.equal(await p.page.getAttribute("#panel-memories", "aria-labelledby"), "tab-memories");
    assert.equal(await p.page.getAttribute("#live-state", "aria-live"), "polite");
    await p.page.focus("#tab-status");
    await p.page.keyboard.press("ArrowRight");
    assert.equal(await p.page.getAttribute("#tab-memories", "aria-selected"), "true");
    assert.equal(await p.page.evaluate(() => document.activeElement.id), "tab-memories");
    await p.page.keyboard.press("End");
    assert.equal(await p.page.getAttribute("#tab-settings", "aria-selected"), "true");
    await p.page.keyboard.press("Home");
    assert.equal(await p.page.getAttribute("#tab-status", "aria-selected"), "true");
    await p.tab("history");
    assert.equal(await p.page.locator('label[for="hist-search"]').count(), 1);
    assert.equal(await p.page.locator("#body-history search form").count(), 1);
    assert.equal(await p.page.getAttribute('#body-history .pill-group', "aria-label"), "Filter by channel");
    await p.tab("settings");
    assert.equal(await p.page.getAttribute("#body-settings .voice-grid", "aria-label"), "Voice selection");
  } finally { await p.close(); }
});

test("state pushes keep in-progress input and pending controls", async () => {
  const p = await open();
  try {
    await p.page.fill("#intercom-input", "half typed");
    await p.page.focus("#intercom-input");
    p.deliver(stateUpdate({}, { live_state: "thinking" }));
    await p.page.waitForFunction(() => document.querySelector("#live-state-text").textContent === "Thinking");
    assert.equal(await p.page.inputValue("#intercom-input"), "half typed");
    assert.equal(await p.page.evaluate(() => document.activeElement.id), "intercom-input");

    await p.page.click(".intercom-send");
    const send = await p.waitForRequest((r) => r.path === "/remote/api/intercom");
    assert.deepEqual(send.request.body, { to: "greg", text: "half typed" });
    await p.page.evaluate(() => { document.querySelector(".intercom-send").dataset.marker = "kept"; });
    p.deliver(stateUpdate({}, { live_state: "speaking" }));
    await p.page.waitForFunction(() => document.querySelector("#live-state-text").textContent === "Speaking");
    assert.equal(await p.page.getAttribute(".intercom-send", "data-marker"), "kept");
    assert.equal(await p.page.getAttribute(".intercom-send", "aria-busy"), "true");
    p.answer(send.index, { ok: true, message: "Sent to Sam.", state: stateUpdate() });
    await p.page.waitForFunction(() => document.querySelector("#feedback").textContent === "Sent to Sam.");
    await p.page.waitForTimeout(50);
    assert.equal(await p.page.getAttribute(".intercom-send", "data-marker"), "kept");
    assert.equal(await p.page.getAttribute(".intercom-send", "aria-busy"), null);
  } finally { await p.close(); }
});

test("inactive panels stay findable instead of display:none", async () => {
  const p = await open();
  try {
    const inactive = await p.page.evaluate(() => {
      const panel = document.getElementById("panel-memories");
      const style = getComputedStyle(panel);
      return { hidden: panel.getAttribute("hidden"), display: style.display, contentVisibility: style.contentVisibility };
    });
    assert.equal(inactive.hidden, "until-found");
    assert.notEqual(inactive.display, "none");
    assert.equal(inactive.contentVisibility, "hidden");
    await p.tab("memories");
    assert.equal(await p.page.evaluate(() => getComputedStyle(document.getElementById("panel-memories")).contentVisibility), "visible");
  } finally { await p.close(); }
});

test("household overview with owner badges, multi-room intercom, and model switcher work cleanly", async () => {
  const rich = stateUpdate({
    household: [
      { companion_id: "greg", name: "greg", owner_name: "Sam", online: true, live_state: "idle", volume: 60, battery_pct: 84, charging: true },
      { companion_id: "mint", name: "Mint", owner_name: "Leo", online: true, live_state: "idle", volume: 55, battery_pct: 100, charging: false },
    ],
    models: {
      primary: "opencode-go/gpt-6-luna#low",
      fallback: "opencode-go/claude-haiku-5-5",
      deep: "google-ai-plan/gemini-4-hydrogen#high",
      defaults: {
        primary: "opencode-go/gpt-6-luna#low",
        fallback: "opencode-go/claude-haiku-5-5",
        deep: "google-ai-plan/gemini-4-hydrogen#high",
      },
    },
  });
  const p = await open();
  try {
    p.deliver(rich);
    await p.page.waitForFunction(() => document.querySelectorAll("#household-list .household-row").length === 2);
    assert.equal(await p.page.locator("#household-list .owner-badge").nth(1).textContent(), "Leo");

    await p.page.click('#intercom-targets .pill-btn:has-text("All rooms")');
    await p.page.fill("#intercom-input", "Dinner is ready");
    await p.page.click(".intercom-send");
    const ic = await p.waitForRequest((r) => r.path === "/remote/api/intercom");
    assert.deepEqual(ic.request.body, { to: "all", text: "Dinner is ready" });
    p.answer(ic.index, { ok: true, message: "Announced to 2 rooms.", state: rich });
    await p.page.waitForFunction(() => document.querySelector("#feedback").textContent === "Announced to 2 rooms.");

    await p.tab("settings");
    const list = await p.waitForRequest((r) => r.path === "/remote/api/captures" && r.method === "GET");
    p.answer(list.index, { captures: [] });
    await p.page.fill("#model-primary", "opencode-go/gpt-6-luna#medium");
    await p.page.click(".models-save");
    const mod = await p.waitForRequest((r) => r.path === "/remote/api/models");
    assert.equal(mod.request.body.primary, "opencode-go/gpt-6-luna#medium");
    p.answer(mod.index, { ok: true, message: "Models updated.", state: rich });
    await p.page.waitForFunction(() => document.querySelector("#feedback").textContent === "Models updated.");
  } finally { await p.close(); }
});

test("remote UI wraps portrait URLs with token, falls back intercom target when companion is unattached, and ties offline banner to selected target", async () => {
  const p = await open();
  try {
    // Non-data portrait URL must carry the token via mediaURL for LAN HTTP.
    p.deliver(stateUpdate({}, { portraitUrl: "/remote/api/portrait?v=abc123" }));
    await p.page.waitForFunction(() => {
      const src = document.querySelector("#portrait-wrap img.portrait")?.getAttribute("src") || "";
      return src.includes("/remote/api/portrait?v=abc123") && src.includes("token=testtoken");
    });
    const portraitReq = await p.waitForPath((r) => r.path === "/remote/api/portrait");
    assert.equal(portraitReq.query.v, "abc123");
    assert.equal(portraitReq.query.token, TOKEN);

    // Companion "greg" has no attached terminal (not in household); Mint is online, Cake is offline.
    p.deliver(stateUpdate({
      household: [
        { companion_id: "mint", name: "Mint", owner_name: "Leo", online: true, live_state: "idle", volume: 55 },
        { companion_id: "cake", name: "Cake", owner_name: "", online: false, live_state: "offline", volume: 50 },
      ],
    }, { live_state: "offline" }, []));

    await p.page.waitForFunction(() => document.querySelector('#intercom-targets .pill-btn[aria-pressed="true"]')?.dataset.value === "mint");
    assert.equal(await p.page.locator(".intercom-send").isDisabled(), false);
    assert.equal(await p.page.locator("#status-offline").isHidden(), true);

    // Switching to offline room disables Send and shows target-specific offline notice.
    await p.page.click('#intercom-targets .pill-btn:has-text("Cake")');
    await p.page.waitForFunction(() => document.querySelector(".intercom-send").disabled === true);
    assert.equal(await p.page.locator("#status-offline").isVisible(), true);
    assert.match(await p.page.textContent("#status-offline"), /Cake is offline/);

    // Switching to "All rooms" (1 room online) re-enables Send and hides offline notice.
    await p.page.click('#intercom-targets .pill-btn:has-text("All rooms")');
    await p.page.waitForFunction(() => document.querySelector(".intercom-send").disabled === false);
    assert.equal(await p.page.locator("#status-offline").isHidden(), true);
  } finally { await p.close(); }
});
