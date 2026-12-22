import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { LarkDb, SCHEMA_TABLES, VersionConflictError } from "./db.ts";
import type { Message } from "./db.ts";

const dir = mkdtempSync(join(tmpdir(), "lark-db-test-"));
const path = join(dir, "lark.db");
let db: LarkDb;

before(() => {
  db = new LarkDb(path);
});

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Column {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function columns(target: DatabaseSync, table: string): Column[] {
  return target.prepare(`PRAGMA table_info(${table})`).all() as unknown as Column[];
}

function normalized(column: Column): string {
  const fallback = (column.dflt_value ?? "").replace(/^["']|["']$/g, "");
  return `${column.name}:${column.type}:${column.notnull}:${column.pk}:${fallback}`;
}

test("schema exposes every table with stable column shapes", () => {
  const tables = db
    .raw()
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all()
    .map((row) => String(row.name));
  for (const table of SCHEMA_TABLES) assert.ok(tables.includes(table), `missing ${table}`);
  assert.deepEqual(
    columns(db.raw(), "messages").map((column) => column.name),
    ["id", "companion_id", "role", "sender", "text", "source", "card_title", "ts_ms", "channel", "peer"],
  );
  assert.deepEqual(
    columns(db.raw(), "companions").map((column) => column.name),
    [
      "id",
      "name",
      "configured",
      "personality",
      "voice",
      "updated_at",
      "dc_account_id",
      "form",
      "portrait_id",
      "identity_version",
      "identity_synced",
      "owner_name",
    ],
  );
});

test("opening a copy of the live household database preserves rows and matches schema", () => {
  const live = join(homedir(), ".local/share/lark/lark.db");
  if (!existsSync(live)) return;
  const copyDir = mkdtempSync(join(tmpdir(), "lark-db-live-copy-"));
  const copyPath = join(copyDir, "lark.db");
  try {
    copyFileSync(live, copyPath);
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(live + suffix)) copyFileSync(live + suffix, copyPath + suffix);
    }
    const readLive = new DatabaseSync(live, { readOnly: true, timeout: 5000 });
    let liveCompanions: string[];
    try {
      liveCompanions = (readLive.prepare(`SELECT id FROM companions ORDER BY id`).all() as Array<{ id: string }>).map((r) => r.id);
    } finally {
      readLive.close();
    }
    const upgraded = new LarkDb(copyPath);
    try {
      for (const table of SCHEMA_TABLES) {
        const expected = columns(db.raw(), table).map(normalized);
        const actual = columns(upgraded.raw(), table).map(normalized);
        assert.deepEqual(actual, expected, `schema drift in ${table}`);
      }
      assert.deepEqual(
        upgraded.listCompanions().map((c) => c.id),
        liveCompanions,
      );
      const removedTables = upgraded
        .raw()
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('stories', 'story_progress')`)
        .all();
      assert.equal(removedTables.length, 0);
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(copyDir, { recursive: true, force: true });
  }
});

test("companions upsert, patch (including ownerName), list, and delete", () => {
  const created = db.upsertCompanion({
    id: "Cake",
    name: "Cake",
    ownerName: "Sam",
    configured: true,
    personality: "a curious cat",
    voice: "juniper",
    updatedAt: 1000,
  });
  assert.equal(created.id, "cake");
  assert.equal(created.ownerName, "Sam");
  assert.equal(created.configured, true);
  assert.equal(created.personality, "a curious cat");

  const patched = db.patchCompanion("cake", { form: "fox", ownerName: "Sammy", updatedAt: 2000 });
  assert.equal(patched?.form, "fox");
  assert.equal(patched?.ownerName, "Sammy");
  assert.equal(patched?.updatedAt, 2000);
  assert.equal(db.patchCompanion("missing", { name: "x" }), undefined);

  db.upsertCompanion({ id: "biscuit", name: "Biscuit" });
  assert.equal(db.getCompanion("biscuit")?.ownerName, "");
  assert.deepEqual(db.listCompanions().map((c) => c.id), ["biscuit", "cake"]);

  db.deleteCompanion("biscuit");
  assert.equal(db.getCompanion("biscuit"), undefined);
});

test("terminals keep foreign keys and volume preferences", () => {
  db.upsertCompanion({ id: "cake", name: "Cake" });
  db.upsertTerminal({
    id: "kitchen",
    kind: "terminal",
    companionId: "cake",
    ip: "10.0.0.5",
    port: 8080,
    lastSeen: 1234,
    createdAt: "2026-11-26T00:00:00Z",
  });
  assert.equal(db.getTerminal("kitchen")?.companionId, "cake");
  assert.equal(db.getTerminalVolume("kitchen"), 55);
  db.setTerminalVolume("kitchen", 140);
  assert.equal(db.getTerminalVolume("kitchen"), 100);

  db.deleteCompanion("cake");
  assert.equal(db.getTerminal("kitchen")?.companionId, null);
});

test("sessions and meta round trip", () => {
  db.putSession({
    companionId: "Cake",
    sessionId: "ses_123",
    updatedAt: 42,
    contractHash: "hash",
    contextAfterMs: 999,
  });
  assert.deepEqual(db.getSession("cake"), {
    companionId: "cake",
    sessionId: "ses_123",
    updatedAt: 42,
    contractHash: "hash",
    contextAfterMs: 999,
  });
  db.setMeta("schema_version", "7");
  assert.equal(db.getMeta("schema_version"), "7");
  db.deleteMeta("schema_version");
  assert.equal(db.getMeta("schema_version"), undefined);
});

test("memory versions are optimistic and monotonic", () => {
  const first = db.putMemory({ scope: "shared", key: "bins", value: { day: "Tuesday" }, updatedAt: 1 });
  assert.equal(first.version, 1);
  const second = db.putMemory({
    scope: "shared",
    key: "bins",
    value: { day: "Wednesday" },
    expectedVersion: 1,
    updatedAt: 2,
  });
  assert.equal(second.version, 2);
  assert.deepEqual(second.value, { day: "Wednesday" });
  assert.throws(
    () => db.putMemory({ scope: "shared", key: "bins", value: {}, expectedVersion: 1 }),
    VersionConflictError,
  );
  assert.throws(
    () => db.putMemory({ scope: "shared", key: "new", value: 1, expectedVersion: 3 }),
    VersionConflictError,
  );
  assert.equal(db.listMemory("shared").length, 1);
  db.deleteMemory("shared", "bins");
  assert.equal(db.getMemory("shared", "bins"), undefined);
});

test("memory supports updatedBy, atomic append/remove, search, and in-place schema upgrade", () => {
  // Existing DB without updated_by column upgrades in place without losing rows.
  const priorDir = mkdtempSync(join(tmpdir(), "lark-db-prior-mem-"));
  const priorPath = join(priorDir, "lark.db");
  try {
    const raw = new DatabaseSync(priorPath);
    raw.exec(`
      CREATE TABLE memory (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, key)
      );
      INSERT INTO memory (scope, key, value_json, version, updated_at)
      VALUES ('shared', 'wifi', '"sunflower"', 3, 1000);
    `);
    raw.close();

    const upgraded = new LarkDb(priorPath);
    try {
      const row = upgraded.getMemory("shared", "wifi");
      assert.ok(row !== undefined);
      assert.equal(row.value, "sunflower");
      assert.equal(row.version, 3);
      assert.equal(row.updatedBy, "");
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(priorDir, { recursive: true, force: true });
  }

  // Atomic append builds and grows arrays, stamps updatedBy, and enforces version & maxBytes.
  const a1 = db.appendMemory({ scope: "shared", key: "groceries", value: "milk", updatedBy: "Cake", updatedAt: 10 });
  assert.deepEqual(a1.value, ["milk"]);
  assert.equal(a1.version, 1);
  assert.equal(a1.updatedBy, "Cake");

  const a2 = db.appendMemory({
    scope: "shared",
    key: "groceries",
    value: ["eggs", "oats"],
    expectedVersion: 1,
    updatedBy: "Greg",
    updatedAt: 20,
  });
  assert.deepEqual(a2.value, ["milk", "eggs", "oats"]);
  assert.equal(a2.version, 2);
  assert.equal(a2.updatedBy, "Greg");

  assert.throws(
    () => db.appendMemory({ scope: "shared", key: "groceries", value: "bread", expectedVersion: 1 }),
    VersionConflictError,
  );
  assert.throws(
    () => db.appendMemory({ scope: "shared", key: "groceries", value: "x".repeat(200), maxBytes: 100 }),
    /exceeds/,
  );

  // Appending to a string value joins by newline.
  db.putMemory({ scope: "shared", key: "notes", value: "Line 1", updatedBy: "Sam", updatedAt: 30 });
  const n2 = db.appendMemory({ scope: "shared", key: "notes", value: "Line 2", updatedBy: "Leo", updatedAt: 40 });
  assert.equal(n2.value, "Line 1\nLine 2");

  // Case-insensitive remove from arrays and lines; deleting matching scalar removes row.
  const r1 = db.removeMemoryItem({ scope: "shared", key: "groceries", value: "EGGS", updatedBy: "Cake", updatedAt: 50 });
  assert.equal(r1.removed, 1);
  assert.deepEqual(r1.row?.value, ["milk", "oats"]);
  assert.equal(r1.row?.version, 3);
  assert.equal(r1.row?.updatedBy, "Cake");

  const rMiss = db.removeMemoryItem({ scope: "shared", key: "groceries", value: "bananas" });
  assert.equal(rMiss.removed, 0);
  assert.equal(rMiss.row?.version, 3);

  const rLine = db.removeMemoryItem({ scope: "shared", key: "notes", value: "line 1", updatedBy: "Leo", updatedAt: 60 });
  assert.equal(rLine.removed, 1);
  assert.equal(rLine.row?.value, "Line 2");

  const rScalar = db.removeMemoryItem({ scope: "shared", key: "notes", value: "line 2", updatedBy: "Leo", updatedAt: 70 });
  assert.equal(rScalar.removed, 1);
  assert.equal(rScalar.row, undefined);
  assert.equal(db.getMemory("shared", "notes"), undefined);

  // Search matches multi-token queries across key, value, and updatedBy, with shared first and wildcard escaping.
  db.putMemory({ scope: "companion:cake", key: "milk_snack", value: "warm milk 100%", updatedBy: "Cake", updatedAt: 80 });
  const hits = db.searchMemory(["shared", "companion:cake"], "milk cake");
  assert.deepEqual(hits.map((h) => `${h.scope}/${h.key}`), ["shared/groceries", "companion:cake/milk_snack"]);

  const pctHits = db.searchMemory(["companion:cake"], "100%");
  assert.deepEqual(pctHits.map((h) => h.key), ["milk_snack"]);

  db.deleteMemory("shared", "groceries");
  db.deleteMemory("companion:cake", "milk_snack");
});

function message(id: string, tsMs: number, extra: Partial<Message> = {}): Message {
  return {
    id,
    companionId: "cake",
    role: "user",
    sender: "Kate",
    text: `message ${id}`,
    source: "voice",
    channel: "local",
    cardTitle: "",
    tsMs,
    peer: "",
    ...extra,
  };
}

test("messages page by (ts_ms, id) cursor", () => {
  for (let i = 1; i <= 6; i++) db.appendMessage(message(`m${i}`, 1000 + i));
  const first = db.listMessages({ companionId: "cake", limit: 2 });
  assert.deepEqual(first.messages.map((m) => m.id), ["m5", "m6"]);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.nextCursor, { beforeTs: 1005, beforeId: "m5" });

  const second = db.listMessages({ companionId: "cake", limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.messages.map((m) => m.id), ["m3", "m4"]);
  assert.equal(second.hasMore, true);
  assert.ok(second.nextCursor !== undefined);

  const third = db.listMessages({ companionId: "cake", limit: 2, cursor: second.nextCursor });
  assert.deepEqual(third.messages.map((m) => m.id), ["m1", "m2"]);
  assert.equal(third.hasMore, false);
  assert.equal(third.nextCursor, undefined);
});

test("history can be scoped to one remote contact", () => {
  db.deleteMessages("cake");
  db.appendMessage(message("local1", 2000, { channel: "local", sender: "Kate" }));
  db.appendMessage(message("delta1", 2001, { channel: "delta", sender: "Kate" }));
  db.appendMessage(message("delta2", 2002, { channel: "delta", sender: "Robin" }));
  const scoped = db.listMessages({ companionId: "cake", channel: "delta", sender: "Kate" });
  assert.deepEqual(scoped.messages.map((m) => m.id), ["delta1"]);
  const all = db.listMessages({ companionId: "cake" });
  assert.deepEqual(all.messages.map((m) => m.id), ["local1", "delta1", "delta2"]);
});

test("remote history keeps both sides of the scoped Delta Chat chat", () => {
  db.deleteMessages("cake");
  db.appendMessage(message("room1", 3000, { channel: "in_person", source: "voice", sender: "Someone" }));
  db.appendMessage(message("room2", 3001, { channel: "in_person", source: "voice", role: "assistant", sender: "Cake" }));
  db.appendMessage(message("sam1", 3002, { channel: "deltachat", source: "deltachat", sender: "Sam", peer: "sam@example.org" }));
  db.appendMessage(
    message("sam2", 3003, {
      channel: "deltachat",
      source: "deltachat",
      role: "assistant",
      sender: "Cake",
      peer: "sam@example.org",
    }),
  );
  db.appendMessage(message("alex1", 3004, { channel: "deltachat", source: "deltachat", sender: "Alex", peer: "alex@example.org" }));
  db.appendMessage(
    message("alex2", 3005, {
      channel: "deltachat",
      source: "deltachat",
      role: "assistant",
      sender: "Cake",
      peer: "alex@example.org",
    }),
  );

  const all = db.listRemoteMessages({
    companionId: "cake",
    channel: "all",
    contact: "sam@example.org",
    q: "",
    limit: 20,
  });
  // Cake's reply to Alex is private too: both peer rows stay hidden.
  assert.deepEqual(all.messages.map((m) => m.id), ["room1", "room2", "sam1", "sam2"]);

  const onlyDc = db.listRemoteMessages({
    companionId: "cake",
    channel: "deltachat",
    contact: "sam@example.org",
    q: "",
    limit: 20,
  });
  assert.deepEqual(onlyDc.messages.map((m) => m.id), ["sam1", "sam2"]);
});

test("remote history never attributes an unpeered row by sender name", () => {
  db.deleteMessages("cake");
  // Two contacts can share one display name, so a row without a peer stays
  // out of every scoped page rather than guessing from the sender.
  db.appendMessage(message("unpeered-sam", 4000, { channel: "deltachat", source: "deltachat", sender: "Sam" }));
  db.appendMessage(message("unpeered-alex", 4001, { channel: "deltachat", source: "deltachat", sender: "Alex" }));
  const page = db.listRemoteMessages({
    companionId: "cake",
    channel: "deltachat",
    contact: "sam@example.org",
    q: "",
    limit: 20,
  });
  assert.deepEqual(page.messages.map((m) => m.id), []);
});

test("snapshot joins fetch terminals with volume", () => {
  db.upsertCompanion({ id: "joins", name: "Joins" });
  db.upsertTerminal({
    id: "term-a",
    kind: "terminal",
    companionId: "joins",
    ip: "10.0.0.1",
    port: 0,
    lastSeen: 1,
    createdAt: "2026-11-26T00:00:00Z",
  });
  db.upsertTerminal({
    id: "term-b",
    kind: "terminal",
    companionId: "joins",
    ip: "10.0.0.2",
    port: 0,
    lastSeen: 1,
    createdAt: "2026-11-26T00:00:00Z",
  });
  db.setTerminalVolume("term-a", 70);
  assert.deepEqual(
    db.listTerminalsWithVolume("joins").map((row) => [row.id, row.volume]),
    [["term-a", 70], ["term-b", 55]],
  );
  db.setTerminalVolume("live-only", 33);
  assert.equal(db.getTerminalVolumes(["live-only", "term-b"]).get("live-only"), 33);
  db.deleteCompanion("joins");
});
