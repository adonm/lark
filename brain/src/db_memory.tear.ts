import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { LarkDb, VersionConflictError } from "./db.ts";

interface App {
  dir: string;
  db: LarkDb;
  msgSeq: number;
  tsMs: number;
}

type Act =
  | { op: "put_mem"; scope: "shared" | "companion:cake"; key: "fav" | "mood"; val: string; useCurrent: boolean; stale: boolean }
  | { op: "append_mem"; scope: "shared" | "companion:cake"; key: "list"; val: string; stale: boolean }
  | { op: "remove_mem"; scope: "shared" | "companion:cake"; key: "list"; val: string; stale: boolean }
  | { op: "del_mem"; scope: "shared" | "companion:cake"; key: "fav" | "mood" | "list" }
  | { op: "append_msg"; companion: "cake" | "greg"; channel: "in_person" | "deltachat"; peer: "" | "sam@x" | "alex@x"; sameTs: boolean }
  | { op: "seed_companion_state"; companion: "cake" | "greg"; ownerName: string }
  | { op: "delete_companion"; companion: "cake" | "greg" }
  | { op: "recreate_companion"; companion: "cake" | "greg" };

interface Snap {
  cakeExists: boolean;
  gregExists: boolean;
  cakeMsgCount: number;
  memVersions: Record<string, number>;
}

const dbHost = host<App, Act, Record<string, unknown>, Snap>({
  open: () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-tear-db-"));
    const db = new LarkDb(join(dir, "lark.db"));
    db.upsertCompanion({ id: "cake", name: "Cake", ownerName: "Sam", configured: true });
    db.upsertCompanion({ id: "greg", name: "Greg", ownerName: "Leo", configured: true });
    return { dir, db, msgSeq: 0, tsMs: 1000 };
  },
  act: (app, a) => {
    switch (a.op) {
      case "put_mem": {
        const cur = app.db.getMemory(a.scope, a.key);
        const expectedVersion = a.stale
          ? (cur?.version ?? 0) + 1
          : a.useCurrent
            ? (cur?.version ?? 0)
            : undefined;
        try {
          const saved = app.db.putMemory({
            scope: a.scope,
            key: a.key,
            value: a.val,
            updatedBy: a.scope === "shared" ? "Cake" : "Greg",
            ...(expectedVersion === undefined ? {} : { expectedVersion }),
          });
          return { ok: true, version: saved.version, prevVersion: cur?.version ?? 0, stale: a.stale };
        } catch (err) {
          return { ok: false, conflict: err instanceof VersionConflictError, stale: a.stale };
        }
      }
      case "append_mem": {
        const cur = app.db.getMemory(a.scope, a.key);
        const expectedVersion = a.stale ? (cur?.version ?? 0) + 1 : cur?.version;
        try {
          const saved = app.db.appendMemory({
            scope: a.scope,
            key: a.key,
            value: a.val,
            updatedBy: "Cake",
            ...(expectedVersion === undefined ? {} : { expectedVersion }),
          });
          return { ok: true, version: saved.version, prevVersion: cur?.version ?? 0, stale: a.stale };
        } catch (err) {
          return { ok: false, conflict: err instanceof VersionConflictError, stale: a.stale };
        }
      }
      case "remove_mem": {
        const cur = app.db.getMemory(a.scope, a.key);
        const expectedVersion = a.stale ? (cur?.version ?? 0) + 1 : cur?.version;
        try {
          const res = app.db.removeMemoryItem({
            scope: a.scope,
            key: a.key,
            value: a.val,
            updatedBy: "Greg",
            ...(expectedVersion === undefined ? {} : { expectedVersion }),
          });
          return {
            ok: true,
            removed: res.removed,
            version: res.row?.version,
            prevVersion: cur?.version ?? 0,
            stale: a.stale,
          };
        } catch (err) {
          return { ok: false, conflict: err instanceof VersionConflictError, stale: a.stale };
        }
      }
      case "del_mem":
        app.db.deleteMemory(a.scope, a.key);
        return { ok: true };
      case "append_msg": {
        const id = `m-${++app.msgSeq}`;
        if (!a.sameTs) app.tsMs += 10;
        app.db.appendMessage({
          id,
          companionId: a.companion,
          role: "user",
          sender: a.peer === "" ? "Kid" : a.peer,
          text: `msg ${id}`,
          source: a.channel === "deltachat" ? "deltachat" : "voice",
          channel: a.channel,
          cardTitle: "",
          tsMs: app.tsMs,
          peer: a.channel === "deltachat" ? a.peer : "",
        });
        return { ok: true, id };
      }
      case "seed_companion_state":
        app.db.patchCompanion(a.companion, { ownerName: a.ownerName });
        app.db.putSession({
          companionId: a.companion,
          sessionId: `sess-${a.companion}`,
          updatedAt: app.tsMs,
          contractHash: "h",
          contextAfterMs: 0,
        });
        app.db.setMeta(`dc_welcome:${a.companion}:sam@x`, "3");
        app.db.setMeta(`remote_token:${a.companion}:sam@x`, "{}");
        app.db.setMeta(`remote_route:${a.companion}`, "{}");
        return { ok: true };
      case "delete_companion": {
        app.db.deleteCompanion(a.companion);
        const key = a.companion;
        return {
          ok: true,
          postDelete: {
            session: app.db.getSession(key) !== undefined,
            messages: app.db.listMessages({ companionId: key, limit: 10 }).messages.length,
            memory: app.db.listMemory(`companion:${key}`).length,
            timers: app.db.listTimers(key).length,
            dcMeta: app.db.listMetaKeys(`dc_welcome:${key}:%`).length,
            remoteTokens: app.db.listMetaKeys(`remote_token:${key}:%`).length,
            remoteRoute: app.db.getMeta(`remote_route:${key}`) !== undefined,
          },
        };
      }
      case "recreate_companion":
        app.db.upsertCompanion({ id: a.companion, name: a.companion, configured: true });
        return { ok: true };
    }
  },
  observe: (app) => {
    const memVersions: Record<string, number> = {};
    for (const scope of ["shared", "companion:cake"]) {
      for (const row of app.db.listMemory(scope)) {
        memVersions[`${scope}/${row.key}`] = row.version;
      }
    }
    return {
      cakeExists: app.db.getCompanion("cake") !== undefined,
      gregExists: app.db.getCompanion("greg") !== undefined,
      cakeMsgCount: app.db.listMessages({ companionId: "cake", limit: 200 }).messages.length,
      memVersions,
    };
  },
  close: (app) => {
    app.db.close();
    rmSync(app.dir, { recursive: true, force: true });
  },
});

export default test<Act, Record<string, never>, { db: typeof dbHost }>({
  id: "db-memory-pagination-cascade",
  maxSteps: 16,
  concurrency: 2,
  hosts: { db: dbHost },
  state: () => ({}),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "put_mem", scope: "shared", key: "fav", val: "fox", useCurrent: true, stale: false }, 2),
      choice<Act>({ op: "put_mem", scope: "shared", key: "fav", val: "owl", useCurrent: false, stale: true }),
      choice<Act>({ op: "append_mem", scope: "shared", key: "list", val: "milk", stale: false }, 2),
      choice<Act>({ op: "append_mem", scope: "shared", key: "list", val: "eggs", stale: true }),
      choice<Act>({ op: "remove_mem", scope: "shared", key: "list", val: "MILK", stale: false }),
      choice<Act>({ op: "remove_mem", scope: "shared", key: "list", val: "milk", stale: true }),
      choice<Act>({ op: "put_mem", scope: "companion:cake", key: "mood", val: "happy", useCurrent: false, stale: false }),
      choice<Act>({ op: "del_mem", scope: "shared", key: "fav" }),
      choice<Act>({ op: "del_mem", scope: "shared", key: "list" }),
      choice<Act>({ op: "append_msg", companion: "cake", channel: "in_person", peer: "", sameTs: false }, 2),
      choice<Act>({ op: "append_msg", companion: "cake", channel: "in_person", peer: "", sameTs: true }),
      choice<Act>({ op: "append_msg", companion: "cake", channel: "deltachat", peer: "sam@x", sameTs: false }),
      choice<Act>({ op: "append_msg", companion: "cake", channel: "deltachat", peer: "alex@x", sameTs: true }),
      choice<Act>({ op: "seed_companion_state", companion: "cake", ownerName: "Sammy" }),
      choice<Act>({ op: "delete_companion", companion: "cake" }),
      choice<Act>({ op: "recreate_companion", companion: "cake" }),
    ];
  },
  act(w, a) {
    w.hosts.db.send(a);
  },
  reply(_w, sent, reply) {
    if (sent.action.op === "put_mem" || sent.action.op === "append_mem") {
      const r = reply as { ok?: boolean; conflict?: boolean; stale?: boolean; version?: number; prevVersion?: number };
      if (r.stale) {
        assert(r.ok === false && r.conflict === true, "stale-version-rejected", "stale expectedVersion was accepted");
      }
      if (r.ok) {
        assert((r.version ?? 0) > (r.prevVersion ?? 0), "memory-version-monotonic", "version did not increase");
      }
    }
    if (sent.action.op === "remove_mem") {
      const r = reply as { ok?: boolean; conflict?: boolean; stale?: boolean; removed?: number; version?: number; prevVersion?: number };
      if (r.stale) {
        assert(r.ok === false && r.conflict === true, "stale-remove-version-rejected", "stale expectedVersion on remove was accepted");
      }
      if (r.ok && (r.removed ?? 0) > 0 && r.version !== undefined) {
        assert(r.version > (r.prevVersion ?? 0), "remove-version-monotonic", "remove did not increment version");
      }
    }
    if (sent.action.op === "delete_companion") {
      const d = (reply as { postDelete?: Record<string, number | boolean> }).postDelete;
      if (d !== undefined) {
        expect(d.session, "deleted-companion-no-session").toEqual(false);
        expect(d.messages, "deleted-companion-no-messages").toEqual(0);
        expect(d.memory, "deleted-companion-no-memory").toEqual(0);
        expect(d.timers, "deleted-companion-no-timers").toEqual(0);
        expect(d.dcMeta, "deleted-companion-no-dc-meta").toEqual(0);
        expect(d.remoteTokens, "deleted-companion-no-remote-tokens").toEqual(0);
        expect(d.remoteRoute, "deleted-companion-no-remote-route").toEqual(false);
      }
    }
  },
  check(w) {
    const { db } = w.apps.db;
    // 1. Remote history for sam@x must NEVER include alex@x's Delta Chat rows.
    const samHistory = db.listRemoteMessages({
      companionId: "cake",
      channel: "all",
      contact: "sam@x",
      q: "",
      limit: 50,
    });
    for (const msg of samHistory.messages) {
      assert(
        msg.channel !== "deltachat" || msg.peer === "sam@x",
        "remote-history-peer-isolated",
        `sam@x saw deltachat msg from peer=${msg.peer}`,
      );
    }
    // 3. Cursor pagination with page size 2 must visit every message for cake with no duplicates or drops.
    const all = db.listMessages({ companionId: "cake", limit: 200 }).messages;
    const seen: string[] = [];
    let cursor: { beforeTs: number; beforeId: string } | undefined;
    for (let guard = 0; guard < 100; guard++) {
      const page = db.listMessages({ companionId: "cake", limit: 2, ...(cursor === undefined ? {} : { cursor }) });
      for (const m of page.messages) seen.push(m.id);
      if (!page.hasMore) break;
      cursor = page.nextCursor;
      assert(cursor !== undefined, "hasMore-implies-nextCursor", "hasMore true without nextCursor");
    }
    expect(seen.length, "cursor-pagination-exact-count").toEqual(all.length);
    expect(new Set(seen).size, "cursor-pagination-no-duplicates").toEqual(seen.length);
    // 4. searchMemory must find every live row by key and always order shared before companion:* rows.
    const scopes = ["shared", "companion:cake"];
    for (const scope of scopes) {
      for (const row of db.listMemory(scope)) {
        const hits = db.searchMemory(scopes, row.key);
        assert(
          hits.some((h) => h.scope === row.scope && h.key === row.key),
          "search-finds-stored-key",
          `searchMemory missed ${row.scope}/${row.key}`,
        );
      }
    }
    const allHits = db.searchMemory(scopes, "");
    let seenNonShared = false;
    for (const hit of allHits) {
      if (hit.scope !== "shared") seenNonShared = true;
      else assert(!seenNonShared, "search-shared-first", "shared memory appeared after companion memory");
    }
  },
});
