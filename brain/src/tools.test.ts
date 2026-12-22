import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AudioOps, DisplayOps, LedOps, NativeTool, ToolDeps } from "./tools.ts";
import { ToolInputError, nativeTools, resolveMemoryScope } from "./tools.ts";
import { LarkDb } from "./db.ts";
import { SpeculationGate } from "./oc_plugins.ts";
import type { Library } from "./library.ts";
import type { TimerScheduler } from "./timers.ts";

const audioCalls: string[] = [];

function deps(overrides: Partial<ToolDeps> = {}): ToolDeps {
  const dir = mkdtempSync(join(tmpdir(), "lark-tools-test-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({ id: "greg", name: "Greg", ownerName: "Sam", form: "an old chameleon", configured: true });
  db.upsertCompanion({ id: "mint", name: "Mint", ownerName: "Leo", form: "a moss frog", configured: true });
  const library = {
    search: (query: string, options: { source?: string; limit?: number }) => ({ query, ...options, results: [] }),
    read: (source: string, ref: string, section: number) => ({ source, ref, section, text: "text" }),
    list: (source: string, limit: number) => ({ source, limit, results: [] }),
  } as unknown as Library;
  const timers = {
    list: () => [],
    set: () => ({ id: "t1" }),
    update: (id: string) => ({ id }),
    cancel: () => ["t1"],
  } as unknown as TimerScheduler;
  const audio: AudioOps = {
    metronome: async (companionId, bpm, beats, durationS) => {
      audioCalls.push(`metronome:${companionId}:${bpm}:${beats}:${durationS}`);
      return { ok: true };
    },
    tune: async (companionId, tempo, style, notes, title) => {
      audioCalls.push(`tune:${companionId}:${tempo}:${style}:${notes.length}:${title ?? ""}`);
      return { ok: true };
    },
    stop: async (companionId) => {
      audioCalls.push(`stop:${companionId}`);
      return { ok: true };
    },
  };
  const display: DisplayOps = {
    show: async () => ({ ok: true }),
    brightness: async (_companionId, level) => ({ ok: true, level }),
    clear: async () => ({ ok: true, cleared: true }),
  };
  const led: LedOps = {
    set: async (_companionId, cmd) => ({ ok: true, mode: cmd.mode }),
  };
  return {
    db,
    library,
    timers,
    audio,
    display,
    led,
    gate: new SpeculationGate(),
    emit: () => undefined,
    companionFor: () => "greg",
    setCompanion: async () => undefined,
    terminalForCompanion: () => "vocat-1",
    setVolume: (terminalId, volume) => db.setTerminalVolume(terminalId, volume),
    requestPortrait: () => undefined,
    now: () => 1_760_000_000_000,
    ...overrides,
  };
}

function tool(d: ToolDeps, name: string): NativeTool {
  const found = nativeTools(d).find((entry) => entry.name === name);
  assert.ok(found !== undefined, `tool ${name} is not registered`);
  return found;
}

const VALID: Array<{ name: string; input: unknown }> = [
  {
    name: "state",
    input: {
      companion_id: "Greg",
      include: ["me", "companions", "terminals", "messages", "memory", "timers"],
      messages_limit: 5,
      messages_cursor: { before_ts: 1, before_id: "m1" },
      channel: "in_person",
      sender: "Sam",
    },
  },
  {
    name: "patch",
    input: {
      companion_id: "greg",
      companion: {
        name: "Gregory",
        owner_name: "Sammy",
        personality: "dry",
        voice: "juniper",
        form: "a cat",
        portrait_id: "p".repeat(32),
        portrait: { prompt: "a bright pixel cat", form: "a cat" },
        configured: true,
      },
      memory: { op: "set", scope: "shared", key: "home", value: { city: "here" }, expected_version: 0 },
      timer: {
        op: "set",
        in_seconds: 30,
        at: "2026-01-01T00:00:00Z",
        label: "tea",
        say: "tea is ready",
        chime: "tap",
        notes: ["steep", "pour"],
        wake_agent: true,
      },
      terminal: { terminal_id: "vocat-1", volume: 55 },
    },
  },
  {
    name: "library",
    input: { op: "search", query: "otters", source: "simple", ref: "Otters", section: 0, limit: 5 },
  },
  { name: "emit", input: { to: "vocat-1", say: "hello" } },
  {
    name: "audio",
    input: { op: "tune", style: "hum", tempo: 100, notes: [{ note: "C4", beats: 1 }], title: "Twinkle" },
  },
  {
    name: "display",
    input: { action: "card", title: "Quiz", heading: "3 / 5", body: "Nice job!", accent: "mint", progress: 60, duration_s: 20 },
  },
  {
    name: "led",
    input: { mode: "pulse", r: 40, g: 200, b: 140, period_ms: 1200, duration_s: 15 },
  },
];

test("native tools advertise a complete object schema and psychoscript codemode", () => {
  const d = deps();
  const tools = nativeTools(d);
  assert.deepEqual(
    tools.map((entry) => entry.name),
    ["state", "patch", "library", "emit", "audio", "display", "led"],
  );
  const expected: Record<string, string> = {
    state: "",
    patch: "",
    library: "op",
    emit: "",
    audio: "op",
    display: "action",
    led: "mode",
  };
  for (const entry of tools) {
    const schema = entry.input as { type?: string; properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
    assert.equal(schema.type, "object", entry.name);
    assert.equal(schema.additionalProperties, true, entry.name);
    assert.deepEqual(schema.required, expected[entry.name] === "" ? [] : [expected[entry.name]], entry.name);
    assert.ok(Object.keys(schema.properties ?? {}).length > 0, entry.name);
    assert.equal(entry.options.namespace, "lark");
    assert.deepEqual(entry.options.codemode, { pinned: true });
  }
  const audio = tool(d, "audio").input as { properties: Record<string, { items?: { required?: string[] } }> };
  assert.deepEqual(audio.properties.notes?.items?.required, ["note", "beats"]);
});

test("every native tool accepts valid arguments including optional fields", async () => {
  for (const entry of VALID) {
    const d = deps();
    await tool(d, entry.name).execute(entry.input, { sessionID: "s", signal: new AbortController().signal });
  }
  for (const input of [
    { op: "metronome", bpm: 120, beats: 3, duration_s: 10 },
    { op: "stop" },
  ]) {
    const d = deps();
    await tool(d, "audio").execute(input, { sessionID: "s", signal: new AbortController().signal });
  }
  for (const input of [
    { action: "canvas", grid: [".r.", "rrr", ".r."], title: "Cross", caption: "Red", accent: "peach", palette: { r: "#ff0055" }, duration_s: 15 },
    { action: "brightness", level: 70 },
    { action: "clear" },
  ]) {
    const d = deps();
    await tool(d, "display").execute(input, { sessionID: "s", signal: new AbortController().signal });
  }
  for (const input of [
    { mode: "off" },
    { mode: "blink_fast", r: 255, g: 0, b: 0, period_ms: 250 },
  ]) {
    const d = deps();
    await tool(d, "led").execute(input, { sessionID: "s", signal: new AbortController().signal });
  }
});

test("every native tool rejects unknown keys, wrong types and out-of-bound values", async () => {
  const rejected: Array<{ name: string; input: unknown; message: RegExp }> = [
    { name: "state", input: { companion_id: "greg", bogus: 1 }, message: /unknown field/ },
    { name: "state", input: { companion_id: 5 }, message: /must be a string/ },
    { name: "state", input: { companion_id: "greg", messages_limit: 0 }, message: /integer from 1 to 30/ },
    { name: "patch", input: { companion: { name: "x", bogus: 1 } }, message: /unknown field/ },
    { name: "patch", input: { companion: { voice: "not_a_voice" } }, message: /companion\.voice must be one of/ },
    { name: "patch", input: { companion: { owner_name: 42 } }, message: /must be a string/ },
    { name: "patch", input: { terminal: { volume: "loud" } }, message: /must be a number/ },
    { name: "patch", input: { terminal: { volume: 101 } }, message: /integer from 0 to 100/ },
    { name: "library", input: { op: "search", query: "x", bogus: 1 }, message: /unknown field/ },
    { name: "library", input: { op: "search", query: 5 }, message: /must be a string/ },
    { name: "library", input: { op: "list", limit: 31 }, message: /integer from 1 to 30/ },
    { name: "audio", input: { op: "metronome", bpm: "fast" }, message: /must be a number/ },
    { name: "audio", input: { op: "metronome", bpm: 300 }, message: /integer from 30 to 240/ },
    { name: "audio", input: { op: "metronome", style: "hum" }, message: /unknown field/ },
    { name: "emit", input: { say: "hi", bogus: 1 }, message: /unknown field/ },
    { name: "emit", input: { say: 5 }, message: /must be a string/ },
    { name: "display", input: { action: "card" }, message: /heading is required/ },
    { name: "display", input: { action: "card", heading: "Hi", level: 50 }, message: /unknown field/ },
    { name: "display", input: { action: "card", heading: "Hi", progress: 101 }, message: /integer from 0 to 100/ },
    { name: "display", input: { action: "card", heading: "Hi", duration_s: 301 }, message: /number from 0 to 300/ },
    { name: "display", input: { action: "canvas", grid: ["."] , palette: { ab: "#fff" } }, message: /single character/ },
    { name: "display", input: { action: "canvas", grid: ["."], palette: { a: "red" } }, message: /hex color/ },
    { name: "display", input: { action: "canvas", grid: ["x".repeat(25)] }, message: /exceeds 24 characters/ },
    { name: "display", input: { action: "brightness" }, message: /level is required/ },
    { name: "display", input: { action: "brightness", level: 120 }, message: /integer from 0 to 100/ },
    { name: "display", input: { action: "clear", title: "x" }, message: /unknown field/ },
    { name: "led", input: { mode: "rainbow" }, message: /must be one of/ },
    { name: "led", input: { mode: "on", r: 300 }, message: /integer from 0 to 255/ },
    { name: "led", input: { mode: "blink_slow", period_ms: 50 }, message: /integer from 100 to 10000/ },
    { name: "led", input: { mode: "pulse", duration_s: 301 }, message: /number from 0 to 300/ },
  ];
  for (const entry of rejected) {
    const d = deps();
    await assert.rejects(
      tool(d, entry.name).execute(entry.input, { sessionID: "s", signal: new AbortController().signal }),
      (error: unknown) => error instanceof ToolInputError && entry.message.test(error.message),
      `${entry.name} accepted ${JSON.stringify(entry.input)}`,
    );
  }
});

test("patch companion.owner_name updates DB, session instructions, and SSE notify, without overwriting identity when patching another companion", async () => {
  const synced: Array<{ sessionID: string; id: string; ownerName: string }> = [];
  const refreshed: string[] = [];
  const d = deps({
    setCompanion: async (sessionID, companion) => {
      synced.push({ sessionID, id: companion.id, ownerName: companion.ownerName });
    },
    refreshCompanion: async (companionId) => {
      refreshed.push(companionId);
    },
  });
  await tool(d, "patch").execute(
    { companion: { owner_name: "Jordan" } },
    { sessionID: "sess-1", signal: new AbortController().signal },
  );
  assert.equal(d.db.getCompanion("greg")?.ownerName, "Jordan");
  assert.deepEqual(synced, [{ sessionID: "sess-1", id: "greg", ownerName: "Jordan" }]);
  assert.deepEqual(refreshed, ["greg"]);

  // Patching ANOTHER companion (mint) from greg's session must NOT overwrite greg's session instructions,
  // and patching personality must still trigger refreshCompanion("mint").
  synced.length = 0;
  refreshed.length = 0;
  await tool(d, "patch").execute(
    { companion_id: "mint", companion: { personality: "extra bouncy" } },
    { sessionID: "sess-1", signal: new AbortController().signal },
  );
  assert.equal(d.db.getCompanion("mint")?.personality, "extra bouncy");
  assert.deepEqual(synced, [], "patching another companion must not overwrite caller session identity");
  assert.deepEqual(refreshed, ["mint"]);
});

test("emit resolves companion id, companion name, owner_name, all/all rooms, and defaults to caller session companion", async () => {
  const emitted: Array<{ to?: string; say?: string }> = [];
  const d = deps({
    companionFor: () => "mint",
    emit: (event) => {
      emitted.push({
        ...(event.to === undefined ? {} : { to: event.to }),
        ...(event.say === undefined ? {} : { say: event.say }),
      });
    },
  });
  const ctx = { sessionID: "s", signal: new AbortController().signal };
  await tool(d, "emit").execute({ to: "mint", say: "by id" }, ctx);
  await tool(d, "emit").execute({ to: "MINT", say: "by name" }, ctx);
  await tool(d, "emit").execute({ to: "leo", say: "by owner" }, ctx);
  await tool(d, "emit").execute({ to: "ALL", say: "to all" }, ctx);
  await tool(d, "emit").execute({ to: "All Rooms", say: "to all rooms" }, ctx);
  await tool(d, "emit").execute({ say: "default self" }, ctx);
  assert.deepEqual(emitted, [
    { to: "mint", say: "by id" },
    { to: "mint", say: "by name" },
    { to: "mint", say: "by owner" },
    { to: "all", say: "to all" },
    { to: "all", say: "to all rooms" },
    { to: "mint", say: "default self" },
  ]);
});

test("lark.state defaults to the session companion and always reports now", async () => {
  const d = deps();
  d.db.upsertTerminal({
    id: "vocat-1",
    kind: "esp-vocat",
    companionId: "greg",
    ip: "",
    port: 0,
    lastSeen: 1,
    createdAt: new Date(1).toISOString(),
  });
  d.db.setTerminalVolume("vocat-1", 42);
  const result = await tool(d, "state").execute(
    { include: ["me", "terminals"] },
    { sessionID: "s", signal: new AbortController().signal },
  );
  const out = JSON.parse(result.content) as {
    companion_id: string;
    now: { local: string; weekday: string; date: string; time: string; timezone: string };
    terminals: Array<{ id: string; volume: number }>;
  };
  assert.equal(out.companion_id, "greg");
  assert.match(out.now.local, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  assert.match(out.now.weekday, /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)$/);
  assert.match(out.now.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(out.now.time, /^\d{1,2}:\d{2} (AM|PM)$/);
  assert.ok(out.now.timezone.length > 0);
  assert.equal(out.terminals[0]?.id, "vocat-1");
  assert.equal(out.terminals[0]?.volume, 42);
});

test("lark.state requires a companion when the session has none", async () => {
  const d = deps();
  d.companionFor = () => undefined;
  await assert.rejects(
    tool(d, "state").execute(
      { include: ["me"] },
      { sessionID: "s", signal: new AbortController().signal },
    ),
    /companion_id is required/,
  );
});

test("patch rejects unavailable portrait generation synchronously without mutating form", async () => {
  const d = deps();
  d.requestPortrait = () => {
    throw new Error("portrait generation is unavailable; set LARK_IMAGE_API_KEY");
  };
  await assert.rejects(
    tool(d, "patch").execute(
      { companion: { portrait: { prompt: "a math chalkboard", form: "a math owl" } } },
      { sessionID: "s", signal: new AbortController().signal },
    ),
    /LARK_IMAGE_API_KEY/,
  );
  assert.equal(d.db.getCompanion("greg")?.form, "an old chameleon");
});

test("the speculation gate classifies read-only and mutating tools", async () => {
  const cases: Array<{ name: string; input: unknown; mutating: boolean }> = [
    { name: "state", input: { companion_id: "greg", include: ["me"] }, mutating: false },
    { name: "library", input: { op: "search", query: "otters" }, mutating: false },
    { name: "library", input: { op: "read", ref: "otters" }, mutating: false },
    { name: "library", input: { op: "list" }, mutating: false },
    { name: "patch", input: { companion: { name: "Patched" } }, mutating: true },
    { name: "audio", input: { op: "metronome", bpm: 100 }, mutating: true },
    { name: "audio", input: { op: "tune", notes: [{ note: "C4", beats: 1 }] }, mutating: true },
    { name: "audio", input: { op: "stop" }, mutating: true },
    { name: "emit", input: { say: "hello" }, mutating: true },
    { name: "display", input: { action: "card", heading: "Hi" }, mutating: true },
    { name: "display", input: { action: "brightness", level: 50 }, mutating: true },
    { name: "display", input: { action: "clear" }, mutating: true },
    { name: "led", input: { mode: "on", r: 10, g: 20, b: 30 }, mutating: true },
  ];
  for (const entry of cases) {
    const d = deps();
    const speculation = d.gate.begin("sess");
    const pending = tool(d, entry.name).execute(entry.input, { sessionID: "sess", signal: new AbortController().signal });
    const outcome = await Promise.race([
      pending.then(() => "ran" as const, () => "ran" as const),
      new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 20)),
    ]);
    d.gate.abort(speculation);
    await pending.catch(() => undefined);
    assert.equal(outcome, entry.mutating ? "blocked" : "ran", `${entry.name} gate classification`);
  }
});

test("resolveMemoryScope normalizes family/mine aliases and rejects unknown or other-companion scopes", () => {
  for (const alias of ["shared", "Shared", "family", "household", "house", "all", "board"]) {
    assert.equal(resolveMemoryScope(alias, "greg"), "shared", alias);
  }
  for (const alias of [undefined, "", "mine", "self", "personal", "companion", "private", "greg", "companion:greg"]) {
    assert.equal(resolveMemoryScope(alias, "greg"), "companion:greg", String(alias));
  }
  for (const bad of ["companion:mint", "mint", "kitchen", "public"]) {
    assert.throws(() => resolveMemoryScope(bad, "greg"), ToolInputError, bad);
  }
});

test("memory tools support family board append/remove/search, updatedBy stamping, and live notify", async () => {
  let changes = 0;
  const d = deps({
    onMemoryChange: () => { changes++; },
  });
  const ctx = { sessionID: "s", signal: new AbortController().signal };

  // "family" normalizes to "shared", stamps updatedBy = "Greg", and fires onMemoryChange.
  await tool(d, "patch").execute(
    { memory: { op: "append", scope: "family", key: "groceries", value: "oat milk" } },
    ctx,
  );
  await tool(d, "patch").execute(
    { memory: { op: "append", scope: "shared", key: "groceries", value: ["apples", "eggs"] } },
    ctx,
  );
  // Default omitted scope writes to companion:greg.
  await tool(d, "patch").execute(
    { memory: { key: "favorite_book", value: "Frog and Toad" } },
    ctx,
  );
  assert.equal(changes, 3);
  assert.deepEqual(d.db.getMemory("shared", "groceries")?.value, ["oat milk", "apples", "eggs"]);
  assert.equal(d.db.getMemory("shared", "groceries")?.updatedBy, "Greg");
  assert.equal(d.db.getMemory("companion:greg", "favorite_book")?.value, "Frog and Toad");

  // Search via state({ memory_query, memory_scope }) auto-includes memory.
  const searchShared = JSON.parse(
    (await tool(d, "state").execute({ memory_query: "oat", memory_scope: "shared" }, ctx)).content,
  ) as { memory: Array<{ scope: string; key: string; updatedBy: string }> };
  assert.deepEqual(
    searchShared.memory.map((m) => ({ scope: m.scope, key: m.key, updatedBy: m.updatedBy })),
    [{ scope: "shared", key: "groceries", updatedBy: "Greg" }],
  );

  // Scoped "mine" only returns companion:greg rows.
  const mineOnly = JSON.parse(
    (await tool(d, "state").execute({ memory_scope: "mine" }, ctx)).content,
  ) as { memory: Array<{ scope: string; key: string }> };
  assert.deepEqual(mineOnly.memory.map((m) => m.key), ["favorite_book"]);

  // Remove single item from shared list.
  const rmRes = JSON.parse(
    (await tool(d, "patch").execute({ memory: { op: "remove", scope: "household", key: "groceries", value: "APPLES" } }, ctx)).content,
  ) as { memory: { removed: number; entry?: { value: unknown } } };
  assert.equal(rmRes.memory.removed, 1);
  assert.deepEqual(rmRes.memory.entry?.value, ["oat milk", "eggs"]);
  assert.equal(changes, 4);

  // Rejects invalid scope on patch.
  await assert.rejects(
    tool(d, "patch").execute({ memory: { scope: "companion:mint", key: "k", value: "v" } }, ctx),
    ToolInputError,
  );
});
