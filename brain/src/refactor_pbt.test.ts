// Property-based test safety net covering LarkDb pagination/cascade, Library
// chunking/FTS5/Gutenberg/budget, native tool schemas, OpenCode frontmatter,
// Delta Chat slash commands, HTTP auth/range/OTA, EdgeClient NDJSON framing,
// and TimerScheduler note parsing.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test from "node:test";
import { checkProperty, gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { CaptureStore } from "./capture.ts";
import {
  LarkDb,
  VersionConflictError,
  type CompanionUpsert,
  type Message,
  type MessageCursor,
  type RemoteHistoryChannel,
} from "./db.ts";
import { runDcCommand, type DcCommandContext } from "./dc_commands.ts";
import type { DcContact, DcRpc } from "./deltachat.ts";
import { EdgeClient } from "./edge_client.ts";
import { startHttp } from "./http.ts";
import { tokenMatches } from "./http_common.ts";
import {
  READ_CHUNK,
  boundedText,
  ftsQuery,
  ftsQueryOr,
  gutenbergBody,
  libraryBudget,
  type Library,
  type SourceName,
} from "./library.ts";
import { SpeculationGate } from "./oc_plugins.ts";
import { parseAgentMarkdown } from "./opencode.ts";
import { RemoteManager } from "./remote.ts";
import { Router } from "./router.ts";
import { VOICES } from "./router_ui.ts";
import { FakeBrain, FakeEdge } from "./testfakes.ts";
import { TimerError, TimerScheduler } from "./timers.ts";
import { KeyedLock, Notifier } from "./util.ts";
import {
  ToolInputError,
  nativeTools,
  type AudioOps,
  type NativeTool,
  type ToolDeps,
} from "./tools.ts";

const strFrom = (alphabet: string, minLength: number, maxLength: number) =>
  gen
    .array(gen.constantFrom(...alphabet.split("")), { minLength, maxLength })
    .map((chars) => chars.join(""));

const nonBlankFrom = (alphabet: string, minLength: number, maxLength: number, fallback: string) =>
  strFrom(alphabet, minLength, maxLength).map((s) => (s.trim() === "" ? fallback : s));
function binaryCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareMsg(a: Message, b: Message): number {
  if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
  return binaryCompare(a.id, b.id);
}

// ============================================================================
// 1. LarkDb pagination & cascade
// ============================================================================

const msgLikeAlphabet = "abcABC0123%_\\'\" -!?";

const dbMessageGen = gen.record({
  idSuffix: strFrom("abcdef0123456789_-", 1, 10),
  companionId: gen.constantFrom("alice", "Alice", "bob"),
  role: gen.constantFrom("user" as const, "assistant" as const, "system" as const, "tool" as const),
  sender: strFrom(msgLikeAlphabet, 0, 18),
  text: strFrom(msgLikeAlphabet, 0, 28),
  source: gen.constantFrom("voice", "dc", "remote"),
  channel: gen.constantFrom("in_person", "deltachat", "system"),
  cardTitle: strFrom("abc 123", 0, 10),
  // Small timestamp range intentionally creates frequent tsMs collisions.
  tsMs: gen.int({ min: 1000, max: 1005 }),
  peer: gen.constantFrom("sam@example.org", "SAM@EXAMPLE.ORG", "eve@example.org", ""),
});

propTest(
  "PBT: LarkDb listMessages & listRemoteMessages paginate identically to an in-memory oracle",
  property(
    gen.array(dbMessageGen, { minLength: 0, maxLength: 28 }),
    gen.int({ min: 1, max: 10 }),
    gen.constantFrom("all" as const, "in_person" as const, "deltachat" as const),
    gen.option(gen.constantFrom("in_person", "deltachat", "system"), { nil: undefined }),
    gen.oneOf(
      gen.constantFrom("", "%", "_", "\\", "%_\\", "a%", "_b", "\\_", "ABC"),
      strFrom(msgLikeAlphabet, 1, 4),
    ),
    gen.constantFrom("sam@example.org", "Sam@Example.Org"),
    (rawBatch, pageSize, remoteChannel, listChannel, q, contact) => {
      const db = new LarkDb(":memory:");
      try {
        // Assign guaranteed-unique IDs whose lexical order is independent of insertion order.
        const messages: Message[] = rawBatch.map((item, idx) => ({
          id: `${item.idSuffix}-${String(idx).padStart(2, "0")}`,
          companionId: item.companionId.toLowerCase(),
          role: item.role,
          sender: item.sender,
          text: item.text,
          source: item.source,
          channel: item.channel,
          cardTitle: item.cardTitle,
          tsMs: item.tsMs,
          peer: item.peer,
        }));
        for (const msg of messages) db.appendMessage(msg);

        // --- listMessages pagination oracle ---
        const expectedList = messages
          .filter((m) => m.companionId === "alice" && (listChannel === undefined || m.channel === listChannel))
          .sort(compareMsg);

        const seenListPages: Message[][] = [];
        let cursor: MessageCursor | undefined;
        let guard = 0;
        for (;;) {
          assert.ok(++guard <= messages.length + 2, "listMessages pagination did not terminate");
          const page = db.listMessages({
            companionId: "Alice",
            limit: pageSize,
            ...(listChannel === undefined ? {} : { channel: listChannel }),
            ...(cursor === undefined ? {} : { cursor }),
          });
          assert.ok(page.messages.length <= pageSize);
          seenListPages.push(page.messages);
          if (!page.hasMore) {
            assert.equal(page.nextCursor, undefined);
            break;
          }
          assert.ok(page.nextCursor !== undefined, "hasMore=true without nextCursor");
          cursor = page.nextCursor;
        }
        const actualList = seenListPages.reverse().flat();
        assert.deepEqual(actualList, expectedList);
        for (let i = 1; i < actualList.length; i++) {
          assert.ok(compareMsg(actualList[i - 1]!, actualList[i]!) < 0, "listMessages order not strictly ascending");
        }

        // --- listRemoteMessages pagination oracle ---
        const contactLower = contact.toLowerCase();
        const qLower = q.toLowerCase();
        const matchesChannel = (m: Message, ch: RemoteHistoryChannel): boolean => {
          if (ch === "in_person") return m.channel === "in_person";
          if (ch === "deltachat") return m.channel === "deltachat" && m.peer.toLowerCase() === contactLower;
          return m.channel === "in_person" || (m.channel === "deltachat" && m.peer.toLowerCase() === contactLower);
        };
        const expectedRemote = messages
          .filter((m) => {
            if (m.companionId !== "alice") return false;
            if (!matchesChannel(m, remoteChannel)) return false;
            if (qLower === "") return true;
            return m.text.toLowerCase().includes(qLower) || m.sender.toLowerCase().includes(qLower);
          })
          .sort(compareMsg);

        const seenRemotePages: Message[][] = [];
        cursor = undefined;
        guard = 0;
        for (;;) {
          assert.ok(++guard <= messages.length + 2, "listRemoteMessages pagination did not terminate");
          const page = db.listRemoteMessages({
            companionId: "ALICE",
            channel: remoteChannel,
            contact,
            q,
            limit: pageSize,
            ...(cursor === undefined ? {} : { cursor }),
          });
          assert.ok(page.messages.length <= pageSize);
          seenRemotePages.push(page.messages);
          if (!page.hasMore) {
            assert.equal(page.nextCursor, undefined);
            break;
          }
          assert.ok(page.nextCursor !== undefined, "hasMore=true without nextCursor");
          cursor = page.nextCursor;
        }
        const actualRemote = seenRemotePages.reverse().flat();
        assert.deepEqual(actualRemote, expectedRemote);
        for (let i = 1; i < actualRemote.length; i++) {
          assert.ok(
            compareMsg(actualRemote[i - 1]!, actualRemote[i]!) < 0,
            "listRemoteMessages order not strictly ascending",
          );
        }
        // Explicitly assert zero cross-peer or cross-companion leaks.
        for (const row of actualRemote) {
          assert.equal(row.companionId, "alice");
          if (row.channel === "deltachat") {
            assert.equal(row.peer.toLowerCase(), contactLower, `leaked foreign peer ${row.peer}`);
          } else {
            assert.equal(row.channel, "in_person");
          }
        }
      } finally {
        db.close();
      }
    },
  ),
);

const companionIdGen = gen
  .tuple(gen.constantFrom("a", "b", "c", "m", "z"), strFrom("ab01_-", 1, 8))
  .map(([h, t]) => `${h}${t}`);

const jsonValueGen = gen.oneOf(
  gen.bool(),
  gen.int({ min: -1000, max: 1000 }),
  strFrom("abcXYZ 0123%_\\\"", 0, 24),
  gen.constant(null),
  gen.array(gen.int({ min: -10, max: 10 }), { minLength: 0, maxLength: 5 }),
  gen.record({
    k: strFrom("abc123", 0, 8),
    n: gen.int({ min: 0, max: 100 }),
    b: gen.bool(),
  }),
);

propTest(
  "PBT: LarkDb companion/terminal/memory round-trip and deleteCompanion atomic wipe",
  property(
    companionIdGen,
    strFrom("Abcdef 0123", 1, 20),
    gen.bool(),
    strFrom("abcde \n", 0, 40),
    gen.constantFrom(...VOICES.map((v) => v.id), ""),
    gen.int({ min: 1, max: 1_000_000 }),
    gen.int({ min: 0, max: 99 }),
    strFrom("a cat fox ", 0, 20),
    strFrom("0123456789abcdef", 0, 16),
    gen.int({ min: 0, max: 20 }),
    gen.bool(),
    jsonValueGen,
    jsonValueGen,
    (
      rawId,
      name,
      configured,
      personality,
      voice,
      updatedAt,
      dcAccountId,
      form,
      portraitId,
      identityVersion,
      identitySynced,
      memVal1,
      memVal2,
    ) => {
      const db = new LarkDb(":memory:");
      try {
        const targetId = rawId.toLowerCase();
        // When targetId contains `_`, pick a sibling differing only at `_` so an
        // unescaped SQLite LIKE wildcard in deleteCompanion would wipe it.
        const survivorId = targetId.includes("_")
          ? targetId.replaceAll("_", "x")
          : `surv-${targetId}`;

        const upsert: CompanionUpsert = {
          id: rawId.toUpperCase(),
          name,
          configured,
          personality,
          voice,
          updatedAt,
          dcAccountId,
          form,
          portraitId,
          identityVersion,
          identitySynced,
        };
        const saved = db.upsertCompanion(upsert);
        const fetched = db.getCompanion(rawId);
        assert.deepEqual(fetched, saved);
        assert.deepEqual(saved, {
          id: targetId,
          name,
          configured,
          personality,
          voice,
          updatedAt,
          dcAccountId,
          form,
          portraitId,
          identityVersion,
          identitySynced,
        });

        db.upsertCompanion({ id: survivorId, name: "Survivor", configured: true, updatedAt: 42 });

        // Terminal round-trip + FK link
        const term = db.upsertTerminal({
          id: "term-1",
          kind: "esp-vocat",
          companionId: rawId.toUpperCase(),
          ip: "10.0.0.5",
          port: 8080,
          lastSeen: updatedAt,
          createdAt: "2026-01-01T00:00:00Z",
        });
        assert.deepEqual(db.getTerminal("term-1"), term);
        assert.equal(term.companionId, targetId);

        db.upsertTerminal({
          id: "term-surv",
          kind: "esp-vocat",
          companionId: survivorId,
          ip: "10.0.0.6",
          port: 8080,
          lastSeen: updatedAt,
          createdAt: "2026-01-01T00:00:00Z",
        });

        // Memory round-trip + optimistic concurrency
        const m1 = db.putMemory({
          scope: `companion:${targetId}`,
          key: "pref",
          value: memVal1,
          expectedVersion: 0,
          updatedAt: 100,
        });
        assert.deepEqual(db.getMemory(`companion:${targetId}`, "pref"), m1);
        assert.equal(m1.version, 1);
        assert.throws(
          () => db.putMemory({ scope: `companion:${targetId}`, key: "pref", value: memVal2, expectedVersion: 0 }),
          VersionConflictError,
        );
        const m2 = db.putMemory({
          scope: `companion:${targetId}`,
          key: "pref",
          value: memVal2,
          expectedVersion: 1,
          updatedAt: 200,
        });
        assert.deepEqual(db.getMemory(`companion:${targetId}`, "pref"), m2);
        assert.equal(m2.version, 2);

        db.putMemory({ scope: `companion:${survivorId}`, key: "pref", value: "keep" });
        db.putMemory({ scope: "shared", key: "house", value: "keep-shared" });

        // Populate every remaining dependent table for both target and survivor.
        db.putSession({ companionId: targetId, sessionId: "s-target", updatedAt: 1, contractHash: "h", contextAfterMs: 0 });
        db.putSession({ companionId: survivorId, sessionId: "s-surv", updatedAt: 1, contractHash: "h", contextAfterMs: 0 });

        db.appendMessage({
          id: "m-target",
          companionId: targetId,
          role: "user",
          sender: "Sam",
          text: "hi",
          source: "voice",
          channel: "in_person",
          cardTitle: "",
          tsMs: 10,
          peer: "",
        });
        db.appendMessage({
          id: "m-surv",
          companionId: survivorId,
          role: "user",
          sender: "Sam",
          text: "stay",
          source: "voice",
          channel: "in_person",
          cardTitle: "",
          tsMs: 10,
          peer: "",
        });

        db.saveStory({ id: "st-1", title: "Lantern", twee: ":: Start\nhi", author: "", updatedAt: 1, passages: 1 });
        db.saveStoryProgress({ companionId: targetId, storyId: "st-1", passage: "Start", page: 0, flags: { a: true }, updatedAt: 1 });
        db.saveStoryProgress({ companionId: survivorId, storyId: "st-1", passage: "Start", page: 1, flags: { b: 2 }, updatedAt: 1 });

        db.insertTimer({
          id: "tm-target",
          companionId: targetId,
          label: "tea",
          say: "done",
          chime: "tap",
          wakeAgent: false,
          createdAt: "2026-01-01T00:00:00Z",
          fireAt: "2026-01-01T00:05:00Z",
          notes: [],
        });
        db.insertTimer({
          id: "tm-surv",
          companionId: survivorId,
          label: "tea",
          say: "done",
          chime: "tap",
          wakeAgent: false,
          createdAt: "2026-01-01T00:00:00Z",
          fireAt: "2026-01-01T00:05:00Z",
          notes: [],
        });

        db.setMeta(`dc_welcome:${targetId}:1`, "ver-1");
        db.setMeta(`remote_token:${targetId}:sam`, "tok");
        db.setMeta(`remote_route:${targetId}`, "https://a.example");
        db.setMeta(`dc_welcome:${survivorId}:1`, "ver-1");
        db.setMeta(`remote_token:${survivorId}:sam`, "tok");
        db.setMeta(`remote_route:${survivorId}`, "https://b.example");

        // Atomic wipe of target
        db.deleteCompanion(rawId.toUpperCase());

        assert.equal(db.getCompanion(targetId), undefined);
        assert.equal(db.getSession(targetId), undefined);
        assert.deepEqual(db.listMessages({ companionId: targetId }).messages, []);
        assert.deepEqual(db.listMemory(`companion:${targetId}`), []);
        assert.equal(db.getStoryProgress(targetId, "st-1"), undefined);
        assert.deepEqual(db.listTimers(targetId), []);
        assert.equal(db.getMeta(`dc_welcome:${targetId}:1`), undefined);
        assert.equal(db.getMeta(`remote_token:${targetId}:sam`), undefined);
        assert.equal(db.getMeta(`remote_route:${targetId}`), undefined);
        // Terminal survives with companionId set to null via FK ON DELETE SET NULL.
        assert.equal(db.getTerminal("term-1")?.companionId, null);

        // Survivor and shared rows remain intact.
        assert.ok(db.getCompanion(survivorId) !== undefined);
        assert.equal(db.getTerminal("term-surv")?.companionId, survivorId);
        assert.ok(db.getSession(survivorId) !== undefined);
        assert.equal(db.listMessages({ companionId: survivorId }).messages.length, 1);
        assert.equal(db.getMemory(`companion:${survivorId}`, "pref")?.value, "keep");
        assert.equal(db.getMemory("shared", "house")?.value, "keep-shared");
        assert.ok(db.getStory("st-1") !== undefined);
        assert.ok(db.getStoryProgress(survivorId, "st-1") !== undefined);
        assert.equal(db.listTimers(survivorId).length, 1);
        assert.equal(db.getMeta(`dc_welcome:${survivorId}:1`), "ver-1");
        assert.equal(db.getMeta(`remote_token:${survivorId}:sam`), "tok");
        assert.equal(db.getMeta(`remote_route:${survivorId}`), "https://b.example");
      } finally {
        db.close();
      }
    },
  ),
);

// ============================================================================
// 2. Library: boundedText, ftsQuery/ftsQueryOr, gutenbergBody, libraryBudget
// ============================================================================

const unicodeUnitGen = gen.constantFrom(
  "a", "Z", " ", "\n", "é", "ñ", "日", "本", "語", "中", "文", "🦊", "🌟", "🎵", "🧪",
);

// Build Unicode strings from 0..15000 code points efficiently using repeated chunks + tail.
const unicodeTextGen = gen
  .tuple(
    gen.array(unicodeUnitGen, { minLength: 1, maxLength: 30 }).map((a) => a.join("")),
    gen.int({ min: 0, max: 500 }),
    gen.array(unicodeUnitGen, { minLength: 0, maxLength: 40 }).map((a) => a.join("")),
  )
  .map(([block, reps, tail]) => {
    const raw = block.repeat(reps) + tail;
    const runes = Array.from(raw);
    return runes.length > 15000 ? runes.slice(0, 15000).join("") : raw;
  });

propTest(
  "PBT: boundedText reconstructs Unicode/CJK/emoji strings exactly with bounded sections",
  property(
    gen.constantFrom<SourceName>("simple", "enwiki", "gutenberg"),
    unicodeTextGen,
    gen.int({ min: -5, max: 12 }),
    (source, text, arbSection) => {
      const totalRunes = Array.from(text).length;
      const first = boundedText(source, "Title", "ref", text, 0);
      assert.equal(first.totalChars, totalRunes);
      assert.equal(first.sections, Math.max(1, Math.ceil(totalRunes / READ_CHUNK)));

      let reconstructed = "";
      for (let i = 0; i < first.sections; i++) {
        const res = boundedText(source, "Title", "ref", text, i);
        assert.equal(res.section, i);
        assert.equal(res.sections, first.sections);
        assert.equal(res.totalChars, totalRunes);
        assert.ok(res.chars <= READ_CHUNK, `section ${i} had ${res.chars} > ${READ_CHUNK}`);
        assert.equal(res.chars, Array.from(res.text).length);
        if (i + 1 < first.sections) {
          assert.equal(res.nextSection, i + 1);
        } else {
          assert.equal(res.nextSection, undefined);
        }
        reconstructed += res.text;
      }
      assert.equal(reconstructed, text);

      // Arbitrary section index checks (negative clamps to 0, >= sections returns empty).
      const probed = boundedText(source, "Title", "ref", text, arbSection);
      const clamped = Math.max(0, Math.trunc(arbSection));
      assert.equal(probed.section, clamped);
      if (clamped >= first.sections) {
        assert.equal(probed.text, "");
        assert.equal(probed.chars, 0);
        assert.equal(probed.nextSection, undefined);
      } else {
        assert.ok(probed.chars <= READ_CHUNK);
        assert.equal(probed.nextSection, clamped + 1 < first.sections ? clamped + 1 : undefined);
      }
    },
  ),
);

test("PBT: ftsQuery and ftsQueryOr never trigger SQLite FTS5 syntax errors on hostile inputs", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE VIRTUAL TABLE docs_fts USING fts5(title, body)`);
    const insert = db.prepare(`INSERT INTO docs_fts(title, body) VALUES (?, ?)`);
    insert.run("The Fox and the Lantern", "A quick fox carried a glowing lantern near the river.");
    insert.run("Quantum Mechanics", "Particles and waves behave with probability amplitudes.");
    insert.run("日本語テスト", "Café naïve résumé 日本語 42");
    const queryStmt = db.prepare(`SELECT rowid FROM docs_fts WHERE docs_fts MATCH ?`);

    const ftsTokenGen = gen.oneOf(
      gen.constantFrom(
        "AND", "OR", "NOT", "NEAR", "NEAR/3", "title:", "body:", "col:",
        "\"", "\"\"", "'", "*", "^", "+", "-", ":", "(", ")", "{", "}", ";", "--", "\0",
        "the", "and", "or", "a", "fox", "lantern", "日本語", "café", "42",
      ),
      strFrom("abcXYZ0123\"'*+-:(){}^;\\ \t\n", 0, 16),
    );

    checkProperty(
      { maxRuns: 200 },
      gen.array(ftsTokenGen, { minLength: 0, maxLength: 10 }).map((parts) => parts.join(" ")),
      (rawQuery) => {
        const qAnd = ftsQuery(rawQuery);
        const qOr = ftsQueryOr(rawQuery);
        if (qAnd === "") {
          assert.equal(qOr, "");
          return;
        }
        assert.ok(qOr !== "");
        const andRows = queryStmt.all(qAnd) as Array<{ rowid: number | bigint }>;
        const orRows = queryStmt.all(qOr) as Array<{ rowid: number | bigint }>;
        // Also exercise the title-scoped expression built in searchWikiMatch.
        const titleExpr = qAnd
          .split(" AND ")
          .map((term) => `title:${term}`)
          .join(" AND ");
        queryStmt.all(titleExpr);

        const orIds = new Set(orRows.map((r) => Number(r.rowid)));
        for (const r of andRows) {
          assert.ok(orIds.has(Number(r.rowid)), `AND hit ${r.rowid} missing from OR hits for ${JSON.stringify(rawQuery)}`);
        }
      },
    );
  } finally {
    db.close();
  }
});

const safeBodyLineGen = strFrom("abcdef ABCDEF 012345.,!?\n", 0, 80);

propTest(
  "PBT: gutenbergBody strips Project Gutenberg wrappers cleanly and enforces size cap",
  property(
    safeBodyLineGen,
    safeBodyLineGen,
    safeBodyLineGen,
    gen.constantFrom("THE", "THIS", "the", "this"),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    (header, body, footer, article, hasStart, hasEnd, swapOrder) => {
      const startMarker = `*** START OF ${article} PROJECT GUTENBERG EBOOK SOME TITLE ***`;
      const endMarker = `*** END OF ${article} PROJECT GUTENBERG EBOOK SOME TITLE ***`;
      let raw: string;
      if (hasStart && hasEnd) {
        raw = swapOrder
          ? `${header}\n${endMarker}\n${body}\n${startMarker}\n${footer}`
          : `${header}\n${startMarker}\n${body}\n${endMarker}\n${footer}`;
      } else if (hasStart) {
        raw = `${header}\n${startMarker}\n${body}`;
      } else if (hasEnd) {
        raw = `${body}\n${endMarker}\n${footer}`;
      } else {
        raw = body;
      }
      const out = gutenbergBody(raw);
      assert.ok(out.length <= (512 << 10));
      if (hasStart && hasEnd && !swapOrder) {
        assert.equal(out, body.trim());
      } else if (hasStart && hasEnd && swapOrder) {
        assert.equal(out, "");
      } else if (!hasStart && !hasEnd) {
        assert.equal(out, body.trim());
      }
    },
  ),
);

propTest(
  "PBT: libraryBudget stays in [0, free], is monotonic in free, and antitonic in total",
  property(
    gen.int({ min: 0, max: 10_000_000_000_000 }),
    gen.int({ min: 0, max: 10_000_000_000_000 }),
    gen.int({ min: 0, max: 5_000_000_000_000 }),
    (total, free, delta) => {
      const budget = libraryBudget(total, free);
      assert.ok(Number.isInteger(budget), `non-integer budget ${budget}`);
      assert.ok(budget >= 0, `negative budget ${budget}`);
      assert.ok(budget <= free, `budget ${budget} exceeded free ${free}`);
      assert.ok(
        budget <= libraryBudget(total, free + delta),
        `budget not monotonic in free: (${total}, ${free}) -> ${budget} > (${total}, ${free + delta}) -> ${libraryBudget(total, free + delta)}`,
      );
      assert.ok(
        libraryBudget(total + delta, free) <= budget,
        `budget not antitonic in total: (${total + delta}, ${free}) > (${total}, ${free})`,
      );
    },
  ),
);

// ============================================================================
// 3. Tools schema validation (tools.ts)
// ============================================================================

const VALID_TWEE =
  ":: StoryTitle\nLantern\n\n:: Start\nA small lantern waits.\n[[Go->End]]\n\n:: End {\"end\": true}\nDone.\n";

function makeToolHarness(): { deps: ToolDeps; tools: Map<string, NativeTool>; close: () => void } {
  const db = new LarkDb(":memory:");
  db.upsertCompanion({ id: "greg", name: "Greg", form: "a chameleon", configured: true });
  db.upsertTerminal({
    id: "vocat-1",
    kind: "esp-vocat",
    companionId: "greg",
    ip: "",
    port: 0,
    lastSeen: 1,
    createdAt: "2026-01-01T00:00:00Z",
  });
  db.saveStory({ id: "lantern", title: "Lantern", twee: VALID_TWEE, author: "Sam", updatedAt: 1, passages: 2 });

  const library = {
    search: (query: string, opts: { source?: string; limit?: number }) => ({ query, ...opts, hits: [], available: [] }),
    read: (source: string, ref: string, section: number) => ({ source, ref, section, text: "hi" }),
    list: (source: string, limit: number) => ({ source, limit, items: [] }),
    random: (opts: { source?: string; topic?: string }) => ({ ...opts, title: "Rand", text: "hi" }),
    stats: () => ({ simple: { source: "simple", available: false, total: 0 } }),
    sourceText: (source: string, ref: string) => ({
      title: `Imported ${ref.slice(0, 12)}`,
      author: "Wiki",
      text: "Once upon a time.",
      used: source === "auto" ? "simple" : source,
    }),
  } as unknown as Library;

  const timers = {
    list: () => [],
    set: (input: Record<string, unknown>) => ({ id: "t1", ...input }),
    update: (id: string) => ({ id }),
    cancel: () => ["t1"],
  } as unknown as TimerScheduler;

  const audio: AudioOps = {
    metronome: async (_c, bpm, beats, durationS) => ({ op: "metronome", bpm, beats, durationS }),
    tune: async (_c, tempo, style, notes, title) => ({ op: "tune", tempo, style, notes, title }),
    ambient: async (_c, kind, durationS, sleepDim) => ({ op: "ambient", kind, durationS, sleepDim }),
    identify: async (_c, seconds) => ({ matched: false, seconds, terminal_id: "vocat-1" }),
    stop: async () => ({ op: "stop", ok: true }),
  };

  const deps: ToolDeps = {
    db,
    library,
    timers,
    audio,
    gate: new SpeculationGate(),
    emit: () => undefined,
    companionFor: () => "greg",
    setCompanion: async () => undefined,
    terminalForCompanion: () => "vocat-1",
    setVolume: (id, vol) => db.setTerminalVolume(id, vol),
    requestPortrait: () => undefined,
    now: () => 1_760_000_000_000,
  };
  const tools = new Map(nativeTools(deps).map((t) => [t.name, t]));
  return { deps, tools, close: () => db.close() };
}

const TOOL_CTX = { sessionID: "sess-1", signal: new AbortController().signal };

const validTuneNoteGen = gen.record({
  note: gen.oneOf(
    gen.tuple(
      gen.constantFrom("A", "B", "C", "D", "E", "F", "G", "a", "b", "c", "d", "e", "f", "g"),
      gen.constantFrom("", "#", "b"),
      gen.int({ min: 0, max: 8 }),
    ).map(([l, a, o]) => `${l}${a}${o}`),
    gen.constantFrom("R", "rest"),
  ),
  beats: gen.int({ min: 1, max: 32 }).map((q) => q * 0.25),
});

const validAudioPayloadGen = gen.oneOf(
  gen.record({
    op: gen.constant("metronome" as const),
    bpm: gen.int({ min: 30, max: 240 }),
    beats: gen.int({ min: 1, max: 12 }),
    duration_s: gen.int({ min: 5, max: 300 }),
  }),
  gen.record({
    op: gen.constant("tune" as const),
    style: gen.constantFrom("hum", "chime", "pluck"),
    tempo: gen.int({ min: 40, max: 240 }),
    notes: gen.array(validTuneNoteGen, { minLength: 1, maxLength: 8 }),
    title: strFrom("abc 123", 0, 20),
  }),
  gen.record({
    op: gen.constant("ambient" as const),
    kind: gen.constantFrom("rain", "pink", "brown", "ocean", "campfire", "lullaby"),
    duration_s: gen.int({ min: 10, max: 3600 }),
    sleep_dim: gen.bool(),
  }),
  gen.record({
    op: gen.constant("identify" as const),
    seconds: gen.int({ min: 6, max: 10 }),
  }),
  gen.constant({ op: "stop" as const }),
);

const validToolCallGen = gen.oneOf(
  gen.record({
    name: gen.constant("state"),
    input: gen.record({
      companion_id: gen.constant("greg"),
      include: gen.array(
        gen.constantFrom("me", "companions", "terminals", "messages", "memory", "timers", "stories"),
        { minLength: 1, maxLength: 7 },
      ),
      messages_limit: gen.int({ min: 1, max: 30 }),
      messages_cursor: gen.record({
        before_ts: gen.int({ min: 0, max: 1_000_000 }),
        before_id: strFrom("abc012", 1, 16),
      }),
    }),
  }),
  gen.record({
    name: gen.constant("patch"),
    input: gen.record({
      companion_id: gen.constant("greg"),
      companion: gen.record({
        name: strFrom("Abcdef", 1, 20),
        personality: strFrom("dry kind ", 0, 40),
        voice: gen.constantFrom(...VOICES.map((v) => v.id)),
        form: strFrom("a fox", 0, 20),
        portrait: gen.record({
          prompt: nonBlankFrom("pixel fox", 1, 30, "fox"),
          style: gen.constant("pixel"),
        }),
        configured: gen.bool(),
      }),
      memory: gen.record({
        op: gen.constantFrom("set", "delete"),
        scope: gen.constantFrom("shared", "companion:greg"),
        key: strFrom("abc012_", 1, 16),
        value: gen.oneOf(gen.int({ min: -10, max: 10 }), gen.bool(), gen.constant("ok")),
      }),
      timer: gen.record({
        op: gen.constant("set"),
        in_seconds: gen.int({ min: 1, max: 86400 }),
        label: strFrom("tea ", 1, 20),
        chime: gen.constantFrom("tap", "think", "intercom", "celebrate"),
        recur: gen.constantFrom("", "daily", "weekdays", "weekends"),
      }),
      terminal: gen.record({
        terminal_id: gen.constant("vocat-1"),
        volume: gen.int({ min: 0, max: 100 }),
      }),
    }),
  }),
  gen.oneOf(
    gen.constant({ name: "story", input: { op: "get", id: "lantern" } }),
    gen.record({
      name: gen.constant("story"),
      input: gen.record({
        op: gen.constant("update"),
        id: gen.constant("lantern"),
        twee: gen.constant(VALID_TWEE),
        author: strFrom("Sam ", 0, 20),
      }),
    }),
  ),
  gen.oneOf(
    gen.record({
      name: gen.constant("library"),
      input: gen.record({
        op: gen.constant("search"),
        query: strFrom("fox lantern ", 1, 30),
        source: gen.constantFrom("auto", "simple", "enwiki", "gutenberg"),
        limit: gen.int({ min: 1, max: 30 }),
      }),
    }),
    gen.record({
      name: gen.constant("library"),
      input: gen.record({
        op: gen.constant("read"),
        ref: strFrom("Fox123", 1, 20),
        section: gen.int({ min: 0, max: 20 }),
      }),
    }),
    gen.record({
      name: gen.constant("library"),
      input: gen.record({
        op: gen.constant("list"),
        source: gen.constantFrom("auto", "simple", "enwiki", "gutenberg"),
        limit: gen.int({ min: 1, max: 30 }),
      }),
    }),
    gen.constant({ name: "library", input: { op: "stats" } }),
    gen.record({
      name: gen.constant("library"),
      input: gen.record({
        op: gen.constant("random"),
        topic: strFrom("space ", 0, 20),
      }),
    }),
  ),
  gen.record({
    name: gen.constant("emit"),
    input: gen.record({
      to: strFrom("vocat-1", 0, 20),
      say: strFrom("Hello world! ", 1, 40),
    }),
  }),
  validAudioPayloadGen.map((input) => ({ name: "audio", input })),
);

test("PBT: all 6 native tools accept valid payloads and reject unknown keys, non-finite numbers, OOB values, and cross-op audio keys", async (t) => {
  const harness = makeToolHarness();
  t.after(() => harness.close());

  // 1. Valid payloads execute cleanly; injecting any unknown key rejects with ToolInputError.
  await checkProperty(
    { maxRuns: 100 },
    validToolCallGen,
    strFrom("xyz_extra", 1, 10).map((s) => `unknown_${s}`),
    async (call, extraKey) => {
      const tool = harness.tools.get(call.name)!;
      const res = await tool.execute(call.input, TOOL_CTX);
      assert.deepEqual(JSON.parse(res.content), res.output);

      // Same payload + extra unknown key must fail cleanly with ToolInputError.
      await assert.rejects(
        () => tool.execute({ ...call.input, [extraKey]: 1 }, TOOL_CTX),
        ToolInputError,
      );
    },
  );

  // 2. Non-finite numbers, floats where ints required, and out-of-bounds ints/strings/arrays reject with ToolInputError.
  const badNumberGen = gen.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, -0.5);
  const invalidToolCaseGen = gen.oneOf(
    badNumberGen.map((n) => ({ name: "state", input: { messages_limit: n } })),
    gen.oneOf(gen.int({ min: -100, max: 0 }), gen.int({ min: 31, max: 500 })).map((n) => ({
      name: "state",
      input: { messages_limit: n },
    })),
    gen.constant({ name: "state", input: { include: ["me", "me", "me", "me", "me", "me", "me", "me"] } }),
    badNumberGen.map((n) => ({ name: "state", input: { messages_cursor: { before_ts: n, before_id: "m1" } } })),
    gen.constant({ name: "state", input: { companion_id: "x".repeat(65) } }),
    badNumberGen.map((n) => ({ name: "patch", input: { terminal: { volume: n } } })),
    gen.oneOf(gen.int({ min: -50, max: -1 }), gen.int({ min: 101, max: 500 })).map((n) => ({
      name: "patch",
      input: { terminal: { volume: n } },
    })),
    gen.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -5, 86401).map((n) => ({
      name: "patch",
      input: { timer: { op: "set", in_seconds: n } },
    })),
    badNumberGen.map((n) => ({ name: "patch", input: { memory: { scope: "shared", key: "k", value: 1, expected_version: n } } })),
    gen.constant({ name: "patch", input: { companion: { voice: "not-a-voice" } } }),
    gen.constant({ name: "story", input: { op: "create", id: "x".repeat(65), twee: VALID_TWEE } }),
    gen.constant({ name: "story", input: { op: "unknown" } }),
    badNumberGen.map((n) => ({ name: "library", input: { op: "search", query: "fox", limit: n } })),
    gen.int({ min: -50, max: -1 }).map((n) => ({ name: "library", input: { op: "read", ref: "fox", section: n } })),
    gen.constant({ name: "library", input: { op: "search", query: "x".repeat(501) } }),
    gen.constant({ name: "emit", input: { say: "x".repeat(1001) } }),
    gen.constant({ name: "emit", input: { to: "vocat-1" } }),
    badNumberGen.map((n) => ({ name: "audio", input: { op: "metronome", bpm: n } })),
    gen.oneOf(gen.int({ min: -10, max: 29 }), gen.int({ min: 241, max: 500 })).map((n) => ({
      name: "audio",
      input: { op: "metronome", bpm: n },
    })),
    gen.int({ min: 301, max: 3600 }).map((n) => ({ name: "audio", input: { op: "metronome", bpm: 100, duration_s: n } })),
    gen.int({ min: 5, max: 9 }).map((n) => ({ name: "audio", input: { op: "ambient", kind: "rain", duration_s: n } })),
    gen.constant({ name: "audio", input: { op: "tune", notes: [] } }),
    gen.constant({
      name: "audio",
      input: { op: "tune", notes: Array.from({ length: 65 }, () => ({ note: "C4", beats: 1 })) },
    }),
    gen.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.1, 8.5).map((n) => ({
      name: "audio",
      input: { op: "tune", notes: [{ note: "C4", beats: n }] },
    })),
    gen.oneOf(gen.int({ min: -5, max: 5 }), gen.int({ min: 11, max: 60 })).map((n) => ({
      name: "audio",
      input: { op: "identify", seconds: n },
    })),
  );

  await checkProperty({ maxRuns: 150 }, invalidToolCaseGen, async (badCase) => {
    const tool = harness.tools.get(badCase.name)!;
    await assert.rejects(() => tool.execute(badCase.input, TOOL_CTX), ToolInputError);
  });

  // 3. Cross-op audio keys must ALWAYS reject with ToolInputError.
  const audioOpAllowed: Record<string, readonly string[]> = {
    metronome: ["op", "bpm", "beats", "duration_s"],
    tune: ["op", "style", "tempo", "notes", "title"],
    ambient: ["op", "kind", "duration_s", "sleep_dim"],
    identify: ["op", "seconds"],
    stop: ["op"],
  };
  const sampleAudioFieldValues: Record<string, unknown> = {
    bpm: 120,
    beats: 4,
    duration_s: 60,
    kind: "rain",
    sleep_dim: true,
    style: "hum",
    tempo: 100,
    notes: [{ note: "C4", beats: 1 }],
    title: "Song",
    seconds: 7,
  };
  const allAudioKeys = Object.keys(sampleAudioFieldValues);

  await checkProperty(
    { maxRuns: 100 },
    validAudioPayloadGen,
    gen.constantFrom(...allAudioKeys),
    async (validPayload, injectedKey) => {
      const op = String(validPayload.op);
      const allowed = audioOpAllowed[op] ?? ["op"];
      if (allowed.includes(injectedKey)) return;
      const tool = harness.tools.get("audio")!;
      await assert.rejects(
        () => tool.execute({ ...validPayload, [injectedKey]: sampleAudioFieldValues[injectedKey] }, TOOL_CTX),
        ToolInputError,
      );
    },
  );
});

// ============================================================================
// 4. OpenCode frontmatter (opencode.ts)
// ============================================================================

const safeFmToken = strFrom("abcdefghijklmnopqrstuvwxyz0123456789._-/*", 1, 16);
const permEntryGen = gen.record({
  action: safeFmToken,
  resource: safeFmToken,
  effect: gen.constantFrom("allow", "deny", "ask", "invalid"),
  quote: gen.constantFrom("", "\"", "'"),
});

propTest(
  "PBT: parseAgentMarkdown parses frontmatter identically across LF and CRLF",
  property(
    gen.option(strFrom("abcdefghijklmnopqrstuvwxyz 0123456789.,-", 0, 40), { nil: undefined }),
    gen.constantFrom("", "\"", "'"),
    gen.option(gen.constantFrom("primary", "subagent", "all", "other"), { nil: undefined }),
    gen.array(permEntryGen, { minLength: 0, maxLength: 6 }),
    strFrom("You are a helpful companion.\nSecond line! 123", 1, 60).map((s) => (s.trim() === "" ? "Hello." : s)),
    (desc, descQuote, mode, perms, body) => {
      const lines: string[] = ["---"];
      if (desc !== undefined) lines.push(`description: ${descQuote}${desc}${descQuote}`);
      if (mode !== undefined) lines.push(`mode: ${mode}`);
      if (perms.length > 0) {
        lines.push("permissions:");
        for (const p of perms) {
          lines.push(`  - { action: ${p.quote}${p.action}${p.quote}, resource: ${p.quote}${p.resource}${p.quote}, effect: ${p.quote}${p.effect}${p.quote} }`);
        }
      }
      lines.push("---", body);

      const lf = lines.join("\n");
      const crlf = lines.join("\r\n");
      const parsedLf = parseAgentMarkdown(lf);
      const parsedCrlf = parseAgentMarkdown(crlf);
      assert.deepEqual(parsedCrlf, parsedLf);

      const expectedRawDesc = desc === undefined ? "" : descQuote === "" ? desc.trim() : desc;
      const expectedDesc = expectedRawDesc === "" ? "Playful voice and screen companion" : expectedRawDesc;
      assert.equal(parsedLf.description, expectedDesc);
      const expectedMode = mode === "primary" || mode === "subagent" || mode === "all" ? mode : "primary";
      assert.equal(parsedLf.mode, expectedMode);
      assert.equal(parsedLf.system, body.trim());
      assert.deepEqual(
        parsedLf.permissions,
        perms
          .filter((p): p is typeof p & { effect: "allow" | "deny" | "ask" } =>
            p.effect === "allow" || p.effect === "deny" || p.effect === "ask",
          )
          .map(({ action, resource, effect }) => ({ action, resource, effect })),
      );
    },
  ),
);

propTest(
  "PBT: parseAgentMarkdown handles missing, unterminated, and fuzzed frontmatter cleanly",
  property(
    gen.oneOf(
      // Missing frontmatter with non-empty body
      strFrom("abcdef 0123\n", 1, 40).map((s) => (s.trim() === "" ? "System prompt" : `Body ${s}`)),
      // Unterminated frontmatter
      strFrom("abcdef:\n ", 0, 30).map((s) => `---\n${s.replaceAll("---", "___")}`),
      // Arbitrary fuzz
      strFrom("-:{}'\", \n\rabcd", 0, 80),
    ),
    (raw) => {
      const normalized = raw.replaceAll("\r\n", "\n");
      if (normalized.startsWith("---\n") && normalized.indexOf("\n---", 3) < 0) {
        assert.throws(() => parseAgentMarkdown(raw), /unterminated frontmatter/i);
        return;
      }
      try {
        const res = parseAgentMarkdown(raw);
        assert.ok(res.system.length > 0);
        assert.ok(res.description.length > 0);
        assert.ok(res.mode === "primary" || res.mode === "subagent" || res.mode === "all");
        for (const p of res.permissions) {
          assert.ok(p.effect === "allow" || p.effect === "deny" || p.effect === "ask");
        }
      } catch (err) {
        assert.ok(err instanceof Error);
      }
    },
  ),
);

// ============================================================================
// 5. Delta Chat slash commands (dc_commands.ts) & HTTP helpers
// ============================================================================

propTest(
  "PBT: runDcCommand enforces DM/group isolation, blocks unknown slash commands, and passes plain text through",
  property(
    gen.oneOf(
      gen.constantFrom("/say", "/private", "/help", "/remote", "/stories", "/story", ""),
      strFrom("abcdefghijklmnopqrstuvwxyz", 1, 10).map((s) => `/${s}`),
    ),
    gen.oneOf(
      gen.constantFrom("", "off", "OFF", "lantern", "Lantern", "hello there"),
      strFrom("abcde 0123", 0, 24),
    ),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    async (cmdName, rawArg, isGroup, hasRemote, deviceOnline) => {
      const db = new LarkDb(":memory:");
      try {
        const companion = db.upsertCompanion({ id: "greg", name: "Greg", form: "a chameleon", configured: true });
        db.saveStory({ id: "lantern", title: "Lantern", twee: VALID_TWEE, author: "", updatedAt: 1, passages: 2 });

        const sent: string[] = [];
        const rpc = {
          sendMsg: async (_acc: number, _chat: number, msg: { text?: string }) => {
            sent.push(msg.text ?? "");
            return 1;
          },
        } as unknown as DcRpc;

        const remoteCalls: string[] = [];
        const remote = hasRemote
          ? ({
              issue: async (cid: string, key: string) => {
                remoteCalls.push(`issue:${cid}:${key}`);
                return "https://remote.example/remote?token=abc";
              },
              revokeContact: async (cid: string, key: string) => {
                remoteCalls.push(`revoke:${cid}:${key}`);
              },
            } as unknown as RemoteManager)
          : undefined;

        const sayCalls: Array<{ id: string; text: string }> = [];
        const storyCalls: Array<{ id: string; storyId: string }> = [];
        const ctx: DcCommandContext = {
          db,
          ...(remote === undefined ? {} : { remote }),
          onSay: async (id, text) => {
            sayCalls.push({ id, text });
            return deviceOnline;
          },
          onStory: async (id, storyId) => {
            storyCalls.push({ id, storyId });
          },
        };
        const contact: DcContact = {
          id: 7,
          address: "Sam@Example.Org",
          displayName: "Sam",
          name: "Sam",
          isVerified: true,
          isBot: false,
          isBlocked: false,
        };
        const arg = rawArg.trim();
        const outcome = await runDcCommand(ctx, rpc, 1, 2, companion, contact, { name: cmdName, arg }, isGroup);

        // Non-slash text passes through untouched with zero side effects.
        if (cmdName === "") {
          assert.deepEqual(outcome, { handled: false, private: false, text: arg });
          assert.equal(sent.length, 0);
          assert.equal(remoteCalls.length, 0);
          assert.equal(sayCalls.length, 0);
          return;
        }

        // Group chats NEVER allow /private or /remote.
        if (isGroup && cmdName === "/private") {
          assert.deepEqual(outcome, { handled: true, private: false, text: "" });
          assert.equal(sent.length, 1);
          return;
        }
        if (isGroup && cmdName === "/remote") {
          assert.deepEqual(outcome, { handled: true, private: false, text: "" });
          assert.equal(remoteCalls.length, 0, "group chat must never call remote manager");
          assert.equal(sent.length, 1);
          return;
        }

        // Known commands
        const known = new Set(["/say", "/private", "/help", "/remote", "/stories", "/story"]);
        if (!known.has(cmdName)) {
          // Unknown slash commands must NEVER fall through to onTurn (handled must be true).
          assert.deepEqual(outcome, { handled: true, private: false, text: "" });
          assert.equal(sent.length, 1);
          assert.ok(sent[0]?.startsWith("Unknown command."));
          return;
        }

        if (cmdName === "/private") {
          if (arg === "") {
            assert.deepEqual(outcome, { handled: true, private: false, text: "" });
            assert.equal(sent.length, 1);
          } else {
            assert.deepEqual(outcome, { handled: false, private: true, text: arg });
            assert.equal(sent.length, 0);
          }
          return;
        }

        // All other known slash commands are fully handled without falling through.
        assert.equal(outcome.handled, true);
        assert.equal(outcome.private, false);
        assert.equal(outcome.text, "");
        assert.equal(sent.length, 1);

        if (cmdName === "/say" && arg !== "") {
          assert.deepEqual(sayCalls, [{ id: "greg", text: arg }]);
          assert.equal(sent[0], deviceOnline ? "Said it." : "Device is offline.");
        }
      } finally {
        db.close();
      }
    },
  ),
);

propTest(
  "PBT: tokenMatches never throws and returns true iff expected is non-empty and header matches exactly",
  property(
    gen.oneOf(
      gen.constant(undefined),
      gen.array(strFrom("abc012", 0, 12), { minLength: 0, maxLength: 3 }),
      strFrom("abcXYZ0123-_=+/\0🦊", 0, 48),
    ),
    strFrom("abcXYZ0123-_=+/\0🦊", 0, 48),
    gen.bool(),
    (rawHeader, expected, forceEqual) => {
      const header = forceEqual ? expected : rawHeader;
      const matched = tokenMatches(header, expected);
      const oracle = expected !== "" && typeof header === "string" && header === expected;
      assert.equal(matched, oracle);
    },
  ),
);

test("PBT: capture WAV byte-range serving (206 vs 416) and OTA traversal rejection", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lark-pbt-http-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({ id: "greg", name: "Greg", form: "a chameleon", configured: true });
  const edge = new FakeEdge();
  const router = new Router({ db, edge, brain: new FakeBrain(), log: () => undefined });
  const remote = new RemoteManager({ db, localPort: 8765, runner: async () => ({ stdout: "", stderr: "", code: 0 }) });
  const debugDir = join(dir, "debug");
  mkdirSync(debugDir, { recursive: true });
  const captures = new CaptureStore({
    dir: debugDir,
    edge: edge as unknown as EdgeClient,
    terminalForCompanion: () => undefined,
    companionForTerminal: () => undefined,
  });

  // Seed one deterministic 512-byte capture WAV fixture for range slicing.
  const wavBytes = Buffer.alloc(512);
  for (let i = 0; i < wavBytes.length; i++) wavBytes[i] = (i * 37 + 13) & 0xff;
  const captureBase = "capture-greg-20260101-120000";
  writeFileSync(join(debugDir, `${captureBase}.wav`), wavBytes);

  // Seed OTA directory + outside secret file + escaping symlink inside OTA dir.
  const otaDir = join(dir, "ota");
  mkdirSync(join(otaDir, "sub"), { recursive: true });
  writeFileSync(join(otaDir, "fw.bin"), Buffer.from("FIRMWARE-OK"));
  writeFileSync(join(dir, "secret.txt"), Buffer.from("TOP-SECRET"));
  symlinkSync(join(dir, "secret.txt"), join(otaDir, "escape.bin"));

  const http = await startHttp({
    host: "127.0.0.1",
    port: 0,
    adminToken: "admin-secret",
    dataDir: dir,
    db,
    edge: edge as unknown as EdgeClient,
    router,
    remote,
    captures,
    libraryDir: join(dir, "library"),
  });
  t.after(async () => {
    await http.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${http.port}`;
  const token = (await remote.issueLocal("greg", "sam@example.org", "Sam")).split("token=")[1] ?? "";
  const wavUrl = `${base}/remote/api/captures/${captureBase}.wav`;

  const rangeCaseGen = gen.oneOf(
    gen.record({
      kind: gen.constant("closed" as const),
      start: gen.int({ min: 0, max: 600 }),
      end: gen.int({ min: 0, max: 600 }),
    }),
    gen.record({
      kind: gen.constant("open" as const),
      start: gen.int({ min: 0, max: 600 }),
    }),
    gen.record({
      kind: gen.constant("suffix" as const),
      suffix: gen.int({ min: 0, max: 700 }),
    }),
    gen
      .constantFrom("bytes=-", "bytes=abc-def", "items=0-10", "bytes=0-10,20-30", "bytes=-0", "nonsense")
      .map((header) => ({ kind: "malformed" as const, header })),
  );

  await checkProperty({ maxRuns: 80 }, rangeCaseGen, async (rc) => {
    const size = wavBytes.length;
    let header: string;
    let expStart: number | undefined;
    let expEnd: number | undefined;

    if (rc.kind === "closed") {
      header = `bytes=${rc.start}-${rc.end}`;
      const clampedEnd = Math.min(size - 1, rc.end);
      if (rc.start < size && rc.start <= clampedEnd) {
        expStart = rc.start;
        expEnd = clampedEnd;
      }
    } else if (rc.kind === "open") {
      header = `bytes=${rc.start}-`;
      if (rc.start < size) {
        expStart = rc.start;
        expEnd = size - 1;
      }
    } else if (rc.kind === "suffix") {
      header = `bytes=-${rc.suffix}`;
      if (rc.suffix > 0) {
        expStart = Math.max(0, size - rc.suffix);
        expEnd = size - 1;
      }
    } else {
      header = rc.header;
    }

    const res = await fetch(wavUrl, {
      headers: { "x-lark-remote-token": token, range: header },
    });
    if (expStart !== undefined && expEnd !== undefined) {
      assert.equal(res.status, 206, `expected 206 for ${header}, got ${res.status}`);
      assert.equal(res.headers.get("content-range"), `bytes ${expStart}-${expEnd}/${size}`);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.deepEqual(buf, wavBytes.subarray(expStart, expEnd + 1));
    } else {
      assert.equal(res.status, 416, `expected 416 for ${header}, got ${res.status}`);
      assert.equal(res.headers.get("content-range"), `bytes */${size}`);
      await res.arrayBuffer();
    }
  });

  // --- OTA traversal rejection PBT ---
  const traversalGen = gen.oneOf(
    gen.constantFrom(
      "../secret.txt",
      "..%2fsecret.txt",
      "%2e%2e%2fsecret.txt",
      "%2e%2e/lark.db",
      "sub/../../secret.txt",
      "sub/%2e%2e/%2e%2e/secret.txt",
      "escape.bin",
      ".",
      "..",
      "",
      "fw.bin%00.json",
    ),
    strFrom(".a/%2e\\", 1, 18).map((s) => `${s}/../secret.txt`),
  );

  await checkProperty({ maxRuns: 50 }, traversalGen, async (rel) => {
    const res = await fetch(`${base}/ota/${rel}`, { headers: { "x-lark-token": "admin-secret" } });
    const body = await res.text();
    assert.notEqual(res.status, 200, `OTA unexpectedly served ${rel}`);
    assert.ok(!body.includes("TOP-SECRET"), `OTA leaked secret for ${rel}`);
  });

  // Sanity check that the legitimate OTA file still serves cleanly.
  const okRes = await fetch(`${base}/ota/fw.bin`, { headers: { "x-lark-token": "admin-secret" } });
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), "FIRMWARE-OK");
});

// ============================================================================
// 6. EdgeClient NDJSON framing (edge_client.ts) & Timers (parseNotes)
// ============================================================================

const edgeFrameItemGen = gen.oneOf(
  gen.record({
    valid: gen.constant(true as const),
    type: gen.constant("turn.commit" as const),
    payload: gen.record({
      type: gen.constant("turn.commit" as const),
      terminal_id: gen.constantFrom("t1", "t2"),
      // Include multi-byte UTF-8 emoji/CJK so 1-byte splits exercise UTF-8 stream decoding.
      text: gen.array(gen.constantFrom("hi", " ", "🦊", "日本語", "ok", "!"), { minLength: 0, maxLength: 6 }).map((a) => a.join("")),
      seq: gen.int({ min: 0, max: 1000 }),
    }),
  }),
  gen.record({
    valid: gen.constant(true as const),
    type: gen.constant("playback.done" as const),
    payload: gen.record({
      type: gen.constant("playback.done" as const),
      terminal_id: gen.constantFrom("t1", "t2"),
      stream_id: gen.int({ min: 1, max: 500 }),
      interrupted: gen.bool(),
    }),
  }),
  gen.record({
    valid: gen.constant(true as const),
    type: gen.constant("ready" as const),
    payload: gen.record({
      type: gen.constant("ready" as const),
      version: gen.constantFrom("1.0", "2.0"),
    }),
  }),
  gen
    .constantFrom(
      "{broken",
      "not json at all",
      "[]",
      "null",
      "42",
      "\"just a string\"",
      "",
      "   \t  ",
      "{\"type\":\"unknown.event\",\"x\":1}",
    )
    .map((raw) => ({ valid: false as const, raw })),
);

propTest(
  "PBT: EdgeClient NDJSON framing delivers all valid events in exact order across arbitrary byte splits",
  property(
    gen.array(edgeFrameItemGen, { minLength: 1, maxLength: 20 }),
    gen.oneOf(
      // Force pure 1-byte chunks frequently to stress UTF-8 + newline framing.
      gen.constant([1]),
      gen.array(gen.int({ min: 1, max: 64 }), { minLength: 1, maxLength: 32 }),
    ),
    async (items, chunkSizes) => {
      const stream = new PassThrough();
      const fakeSocket = Object.assign(stream, {
        setNoDelay: () => fakeSocket,
      }) as unknown as Socket;

      const client = new EdgeClient({
        socketPath: "/dev/null",
        connect: () => fakeSocket,
        log: () => undefined,
      });

      const received: unknown[] = [];
      client.on("turn.commit", (e) => received.push(e));
      client.on("playback.done", (e) => received.push(e));
      client.on("ready", (e) => received.push(e));
      client.start();
      stream.emit("connect");

      const lines = items.map((item) => (item.valid ? JSON.stringify(item.payload) : item.raw));
      const wire = Buffer.from(`${lines.join("\n")}\n`, "utf8");

      let pos = 0;
      let ci = 0;
      while (pos < wire.length) {
        const size = chunkSizes[ci % chunkSizes.length] ?? 1;
        stream.write(wire.subarray(pos, pos + size));
        pos += size;
        ci++;
      }

      const expected = items.filter((i) => i.valid).map((i) => i.payload);
      assert.deepEqual(received, expected);
      await client.close();
    },
  ),
);

test("PBT: EdgeClient NDJSON framing over a real local Unix socket", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lark-pbt-sock-"));
  const sockPath = join(dir, "edge.sock");
  const serverSockets: Socket[] = [];
  const server = createNetServer((conn) => {
    serverSockets.push(conn);
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  const client = new EdgeClient({ socketPath: sockPath, log: () => undefined });
  t.after(async () => {
    await client.close();
    for (const s of serverSockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const connReady = new Promise<Socket>((resolve) => {
    server.once("connection", (s) => resolve(s));
  });
  const received: Array<Record<string, unknown>> = [];
  let waitDone: (() => void) | undefined;
  let expectedCount = 0;
  const record = (e: unknown): void => {
    received.push(e as Record<string, unknown>);
    if (received.length >= expectedCount && waitDone !== undefined) {
      const fn = waitDone;
      waitDone = undefined;
      fn();
    }
  };
  client.on("turn.commit", record);
  client.on("playback.done", record);
  client.on("ready", record);
  client.start();
  const peer = await connReady;

  await checkProperty(
    { maxRuns: 25 },
    gen.array(edgeFrameItemGen, { minLength: 1, maxLength: 10 }),
    gen.array(gen.int({ min: 1, max: 32 }), { minLength: 1, maxLength: 16 }),
    async (items, chunkSizes) => {
      received.length = 0;
      const expected = items.filter((i) => i.valid).map((i) => i.payload);
      // Append a sentinel ready event so we know all chunks have been processed even if items had 0 valid events.
      const sentinel = { type: "ready" as const, version: "sentinel" };
      expectedCount = expected.length + 1;
      const done = new Promise<void>((resolve) => {
        waitDone = resolve;
      });

      const lines = [
        ...items.map((item) => (item.valid ? JSON.stringify(item.payload) : item.raw)),
        JSON.stringify(sentinel),
      ];
      const wire = Buffer.from(`${lines.join("\n")}\n`, "utf8");
      let pos = 0;
      let ci = 0;
      while (pos < wire.length) {
        const size = chunkSizes[ci % chunkSizes.length] ?? 7;
        peer.write(wire.subarray(pos, pos + size));
        pos += size;
        ci++;
      }

      await done;
      assert.deepEqual(received, [...expected, sentinel]);
    },
  );
});

// ---- Timers parseNotes PBT (exercised via TimerScheduler.set) ---------------

const validTimerNoteGen = gen
  .tuple(
    gen.constantFrom("A", "B", "C", "D", "E", "F", "G", "a", "b", "c", "d", "e", "f", "g"),
    gen.constantFrom("", "#", "b"),
    gen.int({ min: 0, max: 99 }),
    gen.int({ min: 1, max: 99999 }),
  )
  .map(([letter, accidental, octave, duration]) => `${letter}${accidental}${octave}:${duration}`);

const invalidTimerNoteGen = gen.oneOf(
  gen.constantFrom(
    "H4:150",
    "C4",
    "C4:",
    ":150",
    "C4:abc",
    "C4:100000",
    "C100:150",
    "C##4:150",
    "C#b4:150",
    "R:150",
    "C-1:150",
    "C4:-10",
  ),
  strFrom("HIJKLMNOPQRSTUVWXYZ!@$", 1, 8),
);

propTest(
  "PBT: TimerScheduler parseNotes yields identical notes for string and array forms and rejects invalid tokens",
  property(
    gen.array(validTimerNoteGen, { minLength: 0, maxLength: 10 }),
    gen.array(gen.constantFrom(" ", "  ", "\t", "\n"), { minLength: 1, maxLength: 10 }),
    invalidTimerNoteGen,
    (notes, seps, badToken) => {
      const db = new LarkDb(":memory:");
      const fixedNow = new Date(2026, 5, 1, 12, 0, 0, 0);
      const scheduler = new TimerScheduler(db, {
        onFire: () => undefined,
        now: () => fixedNow,
      });
      try {
        // String form with arbitrary whitespace separators and leading/trailing spaces.
        const joined =
          notes.length === 0
            ? seps[0] ?? " "
            : `${seps[0] ?? ""}${notes.map((n, i) => (i === 0 ? n : `${seps[i % seps.length]}${n}`)).join("")}${seps.at(-1) ?? ""}`;

        const fromArray = scheduler.set({
          companionId: "alice",
          inSeconds: 120,
          label: "arr-timer",
          notes,
        });
        const fromString = scheduler.set({
          companionId: "alice",
          inSeconds: 120,
          label: "str-timer",
          notes: joined,
        });
        assert.deepEqual(fromArray.notes, notes);
        assert.deepEqual(fromString.notes, fromArray.notes);

        // Invalid token must fail cleanly with TimerError(400) in BOTH array and string forms.
        const badArr = [...notes, badToken];
        assert.throws(
          () => scheduler.set({ companionId: "alice", inSeconds: 120, label: "bad-arr", notes: badArr }),
          (err: unknown) => err instanceof TimerError && err.status === 400,
        );
        assert.throws(
          () => scheduler.set({ companionId: "alice", inSeconds: 120, label: "bad-str", notes: badArr.join(" ") }),
          (err: unknown) => err instanceof TimerError && err.status === 400,
        );
      } finally {
        scheduler.stop();
        db.close();
      }
    },
  ),
);

test("PBT: KeyedLock enforces per-key FIFO mutual exclusion, survives errors, and leaks zero keys", async () => {
  await checkProperty(
    { maxRuns: 40 },
    gen.array(
      gen.tuple(
        gen.constantFrom("k1", "k2", "k3"),
        gen.bool(),
        gen.int(0, 2),
      ),
      { minLength: 1, maxLength: 24 },
    ),
    async (ops) => {
      const lock = new KeyedLock<string>();
      const active = new Map<string, number>();
      const started = new Map<string, number[]>();
      const expected = new Map<string, number[]>();
      const promises = ops.map(([key, shouldFail, ticks], idx) => {
        const list = expected.get(key) ?? [];
        list.push(idx);
        expected.set(key, list);
        const p = lock.run(key, async () => {
          const prev = active.get(key) ?? 0;
          assert.equal(prev, 0, `concurrent entry for key ${key}`);
          active.set(key, prev + 1);
          const log = started.get(key) ?? [];
          log.push(idx);
          started.set(key, log);
          for (let t = 0; t < ticks; t++) await Promise.resolve();
          active.set(key, (active.get(key) ?? 1) - 1);
          if (shouldFail) throw new Error(`boom-${idx}`);
          return idx;
        });
        return p.then(
          (val) => ({ ok: true as const, val }),
          (err: unknown) => ({ ok: false as const, err }),
        );
      });
      const results = await Promise.all(promises);
      assert.equal(lock.size, 0, "settled keys must be deleted from the internal map");
      for (const [key, order] of expected) {
        assert.deepEqual(started.get(key), order, `FIFO order preserved for ${key}`);
      }
      ops.forEach(([, shouldFail], idx) => {
        assert.equal(results[idx]?.ok, !shouldFail);
      });
    },
  );

  // acquire() release must be idempotent and clean up the key.
  const lock = new KeyedLock<string>();
  const release = await lock.acquire("solo");
  assert.equal(lock.size, 1);
  release();
  release();
  assert.equal(lock.size, 0);
});

propTest(
  "PBT: Notifier delivers to all healthy listeners despite throws, self-unsubscribe, and clear",
  property(
    gen.array(gen.constantFrom("ok", "throw", "unsub"), { minLength: 1, maxLength: 16 }),
    gen.int(1, 4),
    (kinds, rounds) => {
      const notifier = new Notifier();
      const counts = new Array<number>(kinds.length).fill(0);
      kinds.forEach((kind, i) => {
        const unsub = notifier.subscribe(() => {
          counts[i] = (counts[i] ?? 0) + 1;
          if (kind === "throw") throw new Error("listener error");
          if (kind === "unsub") unsub();
        });
      });
      assert.equal(notifier.size, kinds.length);
      for (let r = 0; r < rounds; r++) notifier.notify();
      kinds.forEach((kind, i) => {
        assert.equal(counts[i], kind === "unsub" ? 1 : rounds);
      });
      const expectedAfter = kinds.filter((k) => k !== "unsub").length;
      assert.equal(notifier.size, expectedAfter);
      notifier.clear();
      assert.equal(notifier.size, 0);
      notifier.notify();
      kinds.forEach((kind, i) => {
        assert.equal(counts[i], kind === "unsub" ? 1 : rounds);
      });
    },
  ),
);
