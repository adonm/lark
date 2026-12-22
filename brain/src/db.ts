// Typed access to the Lark household database. This module owns the schema.
import { DatabaseSync, type StatementSync } from "node:sqlite";

export const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS companions (id TEXT PRIMARY KEY, name TEXT NOT NULL, configured INTEGER NOT NULL DEFAULT 0, personality TEXT NOT NULL DEFAULT '', voice TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL, dc_account_id INTEGER NOT NULL DEFAULT 0, form TEXT NOT NULL DEFAULT '', portrait_id TEXT NOT NULL DEFAULT '', identity_version INTEGER NOT NULL DEFAULT 0, identity_synced INTEGER NOT NULL DEFAULT 0, owner_name TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS terminals (id TEXT PRIMARY KEY, kind TEXT NOT NULL, companion_id TEXT REFERENCES companions(id) ON DELETE SET NULL, ip TEXT NOT NULL DEFAULT '', port INTEGER NOT NULL DEFAULT 0, last_seen INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS terminal_prefs (terminal_id TEXT PRIMARY KEY, volume INTEGER NOT NULL DEFAULT 55)`,
  `CREATE TABLE IF NOT EXISTS sessions (companion_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, updated_at INTEGER NOT NULL, contract_hash TEXT NOT NULL DEFAULT '', context_after_ms INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, companion_id TEXT NOT NULL, role TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL, card_title TEXT NOT NULL DEFAULT '', ts_ms INTEGER NOT NULL, channel TEXT NOT NULL DEFAULT '', peer TEXT NOT NULL DEFAULT '')`,
  `CREATE INDEX IF NOT EXISTS messages_companion_ts_id ON messages (companion_id, ts_ms, id)`,
  `CREATE TABLE IF NOT EXISTS memory (scope TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL DEFAULT '', PRIMARY KEY (scope, key))`,
  `CREATE TABLE IF NOT EXISTS timers (id TEXT PRIMARY KEY, companion_id TEXT NOT NULL, label TEXT NOT NULL, say TEXT NOT NULL, chime TEXT NOT NULL, wake_agent INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, fire_at TEXT NOT NULL, notes_json TEXT NOT NULL DEFAULT '[]', recur TEXT NOT NULL DEFAULT '')`,
] as const;

export const SCHEMA_TABLES = [
  "companions",
  "terminals",
  "terminal_prefs",
  "sessions",
  "messages",
  "memory",
  "timers",
  "meta",
] as const;

export class VersionConflictError extends Error {
  readonly scope: string;
  readonly key: string;
  readonly expected: number;
  readonly actual: number;
  constructor(scope: string, key: string, expected: number, actual: number) {
    super(`memory ${scope}/${key} expected version ${expected}, found ${actual}`);
    this.name = "VersionConflictError";
    this.scope = scope;
    this.key = key;
    this.expected = expected;
    this.actual = actual;
  }
}

export interface Companion {
  id: string;
  name: string;
  configured: boolean;
  personality: string;
  voice: string;
  updatedAt: number;
  dcAccountId: number;
  form: string;
  portraitId: string;
  identityVersion: number;
  identitySynced: boolean;
  ownerName: string;
}

export interface CompanionUpsert {
  id: string;
  name: string;
  configured?: boolean;
  personality?: string;
  voice?: string;
  updatedAt?: number;
  dcAccountId?: number;
  form?: string;
  portraitId?: string;
  identityVersion?: number;
  identitySynced?: boolean;
  ownerName?: string;
}

export type CompanionPatch = Partial<Omit<Companion, "id">>;

export interface Terminal {
  id: string;
  kind: string;
  companionId: string | null;
  ip: string;
  port: number;
  lastSeen: number;
  createdAt: string;
}

export interface TerminalWithVolume extends Terminal {
  volume: number;
}

export interface SessionRow {
  companionId: string;
  sessionId: string;
  updatedAt: number;
  contractHash: string;
  contextAfterMs: number;
}

export type MessageRole = "user" | "assistant" | "system" | "tool";

export interface Message {
  id: string;
  companionId: string;
  role: MessageRole;
  sender: string;
  text: string;
  source: string;
  channel: string;
  cardTitle: string;
  tsMs: number;
  /** Lowercased Delta Chat address of the contact in this conversation. */
  peer: string;
}

export interface MessageCursor {
  beforeTs: number;
  beforeId: string;
}

export interface MessageQuery {
  companionId: string;
  limit?: number;
  cursor?: MessageCursor;
  /** Restrict to one transport, e.g. "delta" for one remote contact. */
  channel?: string;
  sender?: string;
}

export interface MessagePage {
  messages: Message[];
  hasMore: boolean;
  nextCursor?: MessageCursor;
}

export type RemoteHistoryChannel = "all" | "in_person" | "deltachat";

export interface RemoteHistoryQuery {
  companionId: string;
  channel: RemoteHistoryChannel;
  /** Lowercased Delta Chat address of the scoped contact. */
  contact: string;
  q: string;
  limit: number;
  cursor?: MessageCursor;
}

export function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export interface MemoryRow<T = unknown> {
  scope: string;
  key: string;
  value: T;
  version: number;
  updatedAt: number;
  updatedBy: string;
}

export interface TimerRow {
  id: string;
  companionId: string;
  label: string;
  say: string;
  chime: string;
  wakeAgent: boolean;
  createdAt: string;
  fireAt: string;
  notes: string[];
  recur: string;
}

export type TimerInsert = Omit<TimerRow, "recur"> & { recur?: string };

interface CompanionSqlRow {
  id: string;
  name: string;
  configured: number;
  personality: string;
  voice: string;
  updated_at: number;
  dc_account_id: number;
  form: string;
  portrait_id: string;
  identity_version: number;
  identity_synced: number;
  owner_name?: string;
}

interface TimerSqlRow {
  id: string;
  companion_id: string;
  label: string;
  say: string;
  chime: string;
  wake_agent: number;
  created_at: string;
  fire_at: string;
  notes_json: string;
  recur?: string;
}

function intFlag(value: number | bigint | null): boolean {
  return Number(value ?? 0) !== 0;
}

function num(value: number | bigint | null): number {
  return Number(value ?? 0);
}

function companionFrom(row: CompanionSqlRow): Companion {
  return {
    id: row.id,
    name: row.name,
    configured: intFlag(row.configured),
    personality: row.personality,
    voice: row.voice,
    updatedAt: num(row.updated_at),
    dcAccountId: num(row.dc_account_id),
    form: row.form,
    portraitId: row.portrait_id,
    identityVersion: num(row.identity_version),
    identitySynced: intFlag(row.identity_synced),
    ownerName: row.owner_name ?? "",
  };
}

function timerFrom(row: TimerSqlRow): TimerRow {
  let notes: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.notes_json);
    if (Array.isArray(parsed)) notes = parsed.filter((n): n is string => typeof n === "string");
  } catch {
    notes = [];
  }
  return {
    id: row.id,
    companionId: row.companion_id,
    label: row.label,
    say: row.say,
    chime: row.chime,
    wakeAgent: intFlag(row.wake_agent),
    createdAt: row.created_at,
    fireAt: row.fire_at,
    notes,
    recur: row.recur ?? "",
  };
}

function messageFrom(row: Record<string, unknown>): Message {
  return {
    id: String(row.id),
    companionId: String(row.companion_id),
    role: String(row.role) as MessageRole,
    sender: String(row.sender),
    text: String(row.text),
    source: String(row.source),
    channel: String(row.channel ?? ""),
    cardTitle: String(row.card_title ?? ""),
    tsMs: num(row.ts_ms as number | bigint | null),
    peer: String(row.peer ?? ""),
  };
}

function terminalFrom(row: Record<string, unknown>): Terminal {
  return {
    id: String(row.id),
    kind: String(row.kind),
    companionId: row.companion_id == null ? null : String(row.companion_id),
    ip: String(row.ip),
    port: num(row.port as number),
    lastSeen: num(row.last_seen as number),
    createdAt: String(row.created_at),
  };
}

function sessionFrom(row: Record<string, unknown>): SessionRow {
  return {
    companionId: String(row.companion_id),
    sessionId: String(row.session_id),
    updatedAt: num(row.updated_at as number),
    contractHash: String(row.contract_hash),
    contextAfterMs: num(row.context_after_ms as number),
  };
}

function memoryFrom<T = unknown>(row: Record<string, unknown>): MemoryRow<T> {
  return {
    scope: String(row.scope),
    key: String(row.key),
    value: JSON.parse(String(row.value_json)) as T,
    version: num(row.version as number),
    updatedAt: num(row.updated_at as number),
    updatedBy: String(row.updated_by ?? ""),
  };
}

export class LarkDb {
  readonly path: string;
  readonly #db: DatabaseSync;
  // Static SQL repeats on every turn/poll. Statements keep their compiled plan
  // until close, so preparation is a Map lookup instead of parse+plan.
  readonly #statements = new Map<string, StatementSync>();
  #closed = false;

  constructor(path: string) {
    this.path = path;
    this.#db = new DatabaseSync(path, {
      enableForeignKeyConstraints: true,
      timeout: 5000,
    });
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec("PRAGMA synchronous = NORMAL");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA temp_store = MEMORY");
    for (const statement of SCHEMA_STATEMENTS) this.#db.exec(statement);
    this.#ensureColumn("memory", "updated_by", "TEXT NOT NULL DEFAULT ''");
  }

  #ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.#db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
    if (cols.some((c) => c.name === column)) return;
    this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  #stmt(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  /** Test-only escape hatch; tool code goes through the typed methods. */
  raw(): DatabaseSync {
    return this.#db;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#statements.clear();
    this.#db.close();
  }

  transaction<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // A failed rollback means SQLite already ended the transaction.
      }
      throw error;
    }
  }

  // ---- meta -------------------------------------------------------------

  getMeta(key: string): string | undefined {
    const row = this.#stmt(`SELECT value FROM meta WHERE key = ?`).get(key);
    return row === undefined ? undefined : String(row.value);
  }

  setMeta(key: string, value: string): void {
    this.#stmt(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(key, value);
  }

  deleteMeta(key: string): void {
    this.#stmt(`DELETE FROM meta WHERE key = ?`).run(key);
  }

  /** Meta keys matching a SQL LIKE pattern, for durable retry queues. */
  listMetaKeys(pattern: string): string[] {
    return this.#stmt(`SELECT key FROM meta WHERE key LIKE ? ORDER BY key`)
      .all(pattern)
      .map((row) => String(row.key));
  }

  // ---- companions -------------------------------------------------------

  getCompanion(id: string): Companion | undefined {
    const row = this.#stmt(`SELECT * FROM companions WHERE id = ?`).get(id.toLowerCase()) as
      | CompanionSqlRow
      | undefined;
    return row === undefined ? undefined : companionFrom(row);
  }

  listCompanions(): Companion[] {
    const rows = this.#stmt(`SELECT * FROM companions ORDER BY name COLLATE NOCASE`).all() as unknown as CompanionSqlRow[];
    return rows.map(companionFrom);
  }

  upsertCompanion(input: CompanionUpsert): Companion {
    const saved: Companion = {
      id: input.id.toLowerCase(),
      name: input.name,
      configured: input.configured ?? false,
      personality: input.personality ?? "",
      voice: input.voice ?? "",
      updatedAt: input.updatedAt ?? Date.now(),
      dcAccountId: input.dcAccountId ?? 0,
      form: input.form ?? "",
      portraitId: input.portraitId ?? "",
      identityVersion: input.identityVersion ?? 0,
      identitySynced: input.identitySynced ?? false,
      ownerName: input.ownerName ?? "",
    };
    this.#stmt(
        `INSERT INTO companions
           (id, name, configured, personality, voice, updated_at, dc_account_id, form, portrait_id, identity_version, identity_synced, owner_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           configured = excluded.configured,
           personality = excluded.personality,
           voice = excluded.voice,
           updated_at = excluded.updated_at,
           dc_account_id = excluded.dc_account_id,
           form = excluded.form,
           portrait_id = excluded.portrait_id,
           identity_version = excluded.identity_version,
           identity_synced = excluded.identity_synced,
           owner_name = excluded.owner_name`,
      )
      .run(
        saved.id,
        saved.name,
        Number(saved.configured),
        saved.personality,
        saved.voice,
        saved.updatedAt,
        saved.dcAccountId,
        saved.form,
        saved.portraitId,
        saved.identityVersion,
        Number(saved.identitySynced),
        saved.ownerName,
      );
    return saved;
  }

  patchCompanion(id: string, patch: CompanionPatch): Companion | undefined {
    const current = this.getCompanion(id);
    if (current === undefined) return undefined;
    const next = { ...current, ...patch, id: current.id, updatedAt: patch.updatedAt ?? Date.now() };
    return this.upsertCompanion(next);
  }

  deleteCompanion(id: string): void {
    const key = id.toLowerCase();
    this.transaction(() => {
      this.#stmt(`DELETE FROM sessions WHERE companion_id = ?`).run(key);
      this.#stmt(`DELETE FROM messages WHERE companion_id = ?`).run(key);
      this.#stmt(`DELETE FROM memory WHERE scope = ?`).run(`companion:${key}`);
      this.#stmt(`DELETE FROM timers WHERE companion_id = ?`).run(key);
      this.#stmt(`DELETE FROM meta WHERE key LIKE ? ESCAPE '\\' OR key LIKE ? ESCAPE '\\' OR key = ?`).run(
        `${escapeLike(`dc_welcome:${key}:`)}%`,
        `${escapeLike(`remote_token:${key}:`)}%`,
        `remote_route:${key}`,
      );
      this.#stmt(`DELETE FROM companions WHERE id = ?`).run(key);
    });
  }

  // ---- terminals --------------------------------------------------------

  getTerminal(id: string): Terminal | undefined {
    const row = this.#stmt(`SELECT * FROM terminals WHERE id = ?`).get(id);
    return row === undefined ? undefined : terminalFrom(row);
  }

  listTerminals(): Terminal[] {
    const rows = this.#stmt(`SELECT * FROM terminals ORDER BY id`).all();
    return rows.map(terminalFrom);
  }

  upsertTerminal(input: Omit<Terminal, "companionId"> & { companionId?: string | null }): Terminal {
    const saved: Terminal = {
      id: input.id,
      kind: input.kind,
      companionId: input.companionId == null ? null : input.companionId.toLowerCase(),
      ip: input.ip,
      port: input.port,
      lastSeen: input.lastSeen,
      createdAt: input.createdAt,
    };
    this.#stmt(
        `INSERT INTO terminals (id, kind, companion_id, ip, port, last_seen, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           companion_id = excluded.companion_id,
           ip = excluded.ip,
           port = excluded.port,
           last_seen = excluded.last_seen,
           created_at = excluded.created_at`,
      )
      .run(saved.id, saved.kind, saved.companionId, saved.ip, saved.port, saved.lastSeen, saved.createdAt);
    return saved;
  }

  deleteTerminal(id: string): void {
    this.#stmt(`DELETE FROM terminals WHERE id = ?`).run(id);
  }

  getTerminalVolume(terminalId: string): number {
    const row = this.#stmt(`SELECT volume FROM terminal_prefs WHERE terminal_id = ?`).get(terminalId);
    return row === undefined ? 55 : num(row.volume as number);
  }

  /** One JOIN per companion snapshot instead of a volume query per terminal. */
  listTerminalsWithVolume(companionId: string): TerminalWithVolume[] {
    const rows = this.#stmt(
      `SELECT t.*, COALESCE(p.volume, 55) AS volume
       FROM terminals t
       LEFT JOIN terminal_prefs p ON p.terminal_id = t.id
       WHERE t.companion_id = ?
       ORDER BY t.id`,
    ).all(companionId.toLowerCase());
    return rows.map((row) => ({ ...terminalFrom(row), volume: num(row.volume as number) }));
  }

  /** Volumes for live terminals that are not yet persisted in `terminals`. */
  getTerminalVolumes(terminalIds: string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (terminalIds.length === 0) return out;
    const placeholders = terminalIds.map(() => "?").join(",");
    // Dynamic placeholder count: prepare directly instead of caching in #statements.
    const rows = this.#db
      .prepare(`SELECT terminal_id, volume FROM terminal_prefs WHERE terminal_id IN (${placeholders})`)
      .all(...terminalIds);
    for (const row of rows) out.set(String(row.terminal_id), num(row.volume as number));
    return out;
  }

  setTerminalVolume(terminalId: string, volume: number): void {
    this.#stmt(
        `INSERT INTO terminal_prefs (terminal_id, volume) VALUES (?, ?)
         ON CONFLICT(terminal_id) DO UPDATE SET volume = excluded.volume`,
      )
      .run(terminalId, Math.max(0, Math.min(100, Math.round(volume))));
  }

  // ---- sessions ---------------------------------------------------------

  getSession(companionId: string): SessionRow | undefined {
    const row = this.#stmt(`SELECT * FROM sessions WHERE companion_id = ?`).get(companionId.toLowerCase());
    return row === undefined ? undefined : sessionFrom(row);
  }

  getSessionBySessionId(sessionId: string): SessionRow | undefined {
    const row = this.#stmt(`SELECT * FROM sessions WHERE session_id = ?`).get(sessionId);
    return row === undefined ? undefined : sessionFrom(row);
  }

  listSessions(): SessionRow[] {
    return this.#stmt(`SELECT * FROM sessions ORDER BY companion_id`)
      .all()
      .map(sessionFrom);
  }

  putSession(input: SessionRow): void {
    this.#stmt(
        `INSERT INTO sessions (companion_id, session_id, updated_at, contract_hash, context_after_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(companion_id) DO UPDATE SET
           session_id = excluded.session_id,
           updated_at = excluded.updated_at,
           contract_hash = excluded.contract_hash,
           context_after_ms = excluded.context_after_ms`,
      )
      .run(
        input.companionId.toLowerCase(),
        input.sessionId,
        input.updatedAt,
        input.contractHash,
        input.contextAfterMs,
      );
  }

  deleteSession(companionId: string): void {
    this.#stmt(`DELETE FROM sessions WHERE companion_id = ?`).run(companionId.toLowerCase());
  }

  // ---- messages ---------------------------------------------------------

  appendMessage(message: Message): void {
    this.#stmt(
        `INSERT INTO messages (id, companion_id, role, sender, text, source, channel, card_title, ts_ms, peer)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           role = excluded.role,
           sender = excluded.sender,
           text = excluded.text,
           source = excluded.source,
           channel = excluded.channel,
           card_title = excluded.card_title,
           ts_ms = excluded.ts_ms,
           peer = excluded.peer`,
      )
      .run(
        message.id,
        message.companionId.toLowerCase(),
        message.role,
        message.sender,
        message.text,
        message.source,
        message.channel,
        message.cardTitle,
        message.tsMs,
        message.peer,
      );
  }

  #paginateMessages(sql: string, args: (string | number)[], limit: number, cursor?: MessageCursor): MessagePage {
    if (cursor !== undefined) {
      sql += ` AND ts_ms <= ? AND (ts_ms < ? OR id < ?)`;
      args.push(cursor.beforeTs, cursor.beforeTs, cursor.beforeId);
    }
    sql += ` ORDER BY ts_ms DESC, id DESC LIMIT ?`;
    args.push(limit + 1);
    const rows = this.#stmt(sql).all(...args).map(messageFrom);
    const hasMore = rows.length > limit;
    const page = (hasMore ? rows.slice(0, limit) : rows).reverse();
    const oldest = page[0];
    return {
      messages: page,
      hasMore,
      ...(hasMore && oldest !== undefined
        ? { nextCursor: { beforeTs: oldest.tsMs, beforeId: oldest.id } }
        : {}),
    };
  }

  /**
   * One page of history, oldest to newest. Cursors are the `(ts_ms, id)` tuple
   * of the page's oldest row; the next page excludes it. `channel`/`sender`
   * scope a page to one remote contact without changing the index.
   */
  listMessages(query: MessageQuery): MessagePage {
    const limit = Math.max(1, Math.min(1000, Math.trunc(query.limit ?? 10)));
    let sql = `SELECT * FROM messages WHERE companion_id = ?`;
    const args: (string | number)[] = [query.companionId.toLowerCase()];
    if (query.channel !== undefined) {
      sql += ` AND channel = ?`;
      args.push(query.channel);
    }
    if (query.sender !== undefined) {
      sql += ` AND sender = ?`;
      args.push(query.sender);
    }
    return this.#paginateMessages(sql, args, limit, query.cursor);
  }

  deleteMessages(companionId: string): void {
    this.#stmt(`DELETE FROM messages WHERE companion_id = ?`).run(companionId.toLowerCase());
  }

  /**
   * Remote-page history: in-person room notes plus the scoped contact's whole
   * Delta Chat conversation, including the companion's replies. Rows keep the
   * contact address in `peer` so other contacts' private chat stays hidden.
   * A row without a peer is never attributed by sender name, because two
   * contacts can share one display name.
   */
  listRemoteMessages(query: RemoteHistoryQuery): MessagePage {
    const limit = Math.max(1, Math.min(50, Math.trunc(query.limit)));
    let sql = `SELECT * FROM messages WHERE companion_id = ?`;
    const args: (string | number)[] = [query.companionId.toLowerCase()];
    const contact = query.contact.toLowerCase();
    if (query.channel === "in_person") {
      sql += ` AND channel = 'in_person'`;
    } else if (query.channel === "deltachat") {
      sql += ` AND channel = 'deltachat' AND LOWER(peer) = ?`;
      args.push(contact);
    } else {
      sql += ` AND (channel = 'in_person' OR (channel = 'deltachat' AND LOWER(peer) = ?))`;
      args.push(contact);
    }
    if (query.q !== "") {
      const pattern = `%${escapeLike(query.q.toLowerCase())}%`;
      sql += ` AND (LOWER(text) LIKE ? ESCAPE '\\' OR LOWER(sender) LIKE ? ESCAPE '\\')`;
      args.push(pattern, pattern);
    }
    return this.#paginateMessages(sql, args, limit, query.cursor);
  }

  // ---- memory -----------------------------------------------------------

  getMemory<T = unknown>(scope: string, key: string): MemoryRow<T> | undefined {
    const row = this.#stmt(`SELECT * FROM memory WHERE scope = ? AND key = ?`).get(scope, key);
    return row === undefined ? undefined : memoryFrom<T>(row);
  }

  listMemory(scope: string): MemoryRow[] {
    return this.#stmt(`SELECT * FROM memory WHERE scope = ? ORDER BY key`)
      .all(scope)
      .map((row) => memoryFrom(row));
  }

  searchMemory(scopes: readonly string[], query: string, limit = 20): MemoryRow[] {
    if (scopes.length === 0) return [];
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0)
      .slice(0, 8);
    const scopePlaceholders = scopes.map(() => "?").join(", ");
    const where: string[] = [`scope IN (${scopePlaceholders})`];
    const args: Array<string | number> = [...scopes];
    for (const token of tokens) {
      const pattern = `%${escapeLike(token)}%`;
      where.push(
        `(LOWER(key) LIKE ? ESCAPE '\\' OR LOWER(value_json) LIKE ? ESCAPE '\\' OR LOWER(updated_by) LIKE ? ESCAPE '\\')`,
      );
      args.push(pattern, pattern, pattern);
    }
    const capped = Math.max(1, Math.min(limit, 50));
    const sql = `SELECT * FROM memory WHERE ${where.join(" AND ")} ORDER BY CASE WHEN scope = 'shared' THEN 0 ELSE 1 END, updated_at DESC, key ASC LIMIT ?`;
    return this.#db
      .prepare(sql)
      .all(...args, capped)
      .map((row) => memoryFrom(row));
  }

  /** Upserts with optimistic concurrency; omit `expectedVersion` to write unconditionally. */
  putMemory(input: {
    scope: string;
    key: string;
    value: unknown;
    expectedVersion?: number;
    updatedAt?: number;
    updatedBy?: string;
  }): MemoryRow {
    return this.transaction(() => {
      const existing = this.getMemory(input.scope, input.key);
      if (input.expectedVersion !== undefined && existing !== undefined && existing.version !== input.expectedVersion) {
        throw new VersionConflictError(input.scope, input.key, input.expectedVersion, existing.version);
      }
      if (input.expectedVersion !== undefined && existing === undefined && input.expectedVersion !== 0) {
        throw new VersionConflictError(input.scope, input.key, input.expectedVersion, 0);
      }
      const version = (existing?.version ?? 0) + 1;
      const updatedAt = input.updatedAt ?? Date.now();
      const updatedBy = (input.updatedBy ?? "").trim();
      const valueJson = JSON.stringify(input.value);
      this.#stmt(
          `INSERT INTO memory (scope, key, value_json, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope, key) DO UPDATE SET
             value_json = excluded.value_json,
             version = excluded.version,
             updated_at = excluded.updated_at,
             updated_by = excluded.updated_by`,
        )
        .run(input.scope, input.key, valueJson, version, updatedAt, updatedBy);
      return {
        scope: input.scope,
        key: input.key,
        value: JSON.parse(valueJson),
        version,
        updatedAt,
        updatedBy,
      };
    });
  }

  /** Atomically appends item(s) to a list or line-joins onto a string memory. */
  appendMemory(input: {
    scope: string;
    key: string;
    value: unknown;
    expectedVersion?: number;
    updatedAt?: number;
    updatedBy?: string;
    maxBytes?: number;
  }): MemoryRow {
    return this.transaction(() => {
      const existing = this.getMemory(input.scope, input.key);
      if (input.expectedVersion !== undefined && existing !== undefined && existing.version !== input.expectedVersion) {
        throw new VersionConflictError(input.scope, input.key, input.expectedVersion, existing.version);
      }
      if (input.expectedVersion !== undefined && existing === undefined && input.expectedVersion !== 0) {
        throw new VersionConflictError(input.scope, input.key, input.expectedVersion, 0);
      }
      let next: unknown;
      if (existing === undefined) {
        next = Array.isArray(input.value) ? input.value : [input.value];
      } else if (Array.isArray(existing.value)) {
        next = Array.isArray(input.value) ? [...existing.value, ...input.value] : [...existing.value, input.value];
      } else if (typeof existing.value === "string" && typeof input.value === "string") {
        next = existing.value === "" ? input.value : `${existing.value}\n${input.value}`;
      } else {
        next = [existing.value, ...(Array.isArray(input.value) ? input.value : [input.value])];
      }
      const valueJson = JSON.stringify(next);
      if (input.maxBytes !== undefined && Buffer.byteLength(valueJson, "utf8") > input.maxBytes) {
        throw new Error(`memory value exceeds ${input.maxBytes} bytes`);
      }
      const version = (existing?.version ?? 0) + 1;
      const updatedAt = input.updatedAt ?? Date.now();
      const updatedBy = (input.updatedBy ?? "").trim();
      this.#stmt(
          `INSERT INTO memory (scope, key, value_json, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope, key) DO UPDATE SET
             value_json = excluded.value_json,
             version = excluded.version,
             updated_at = excluded.updated_at,
             updated_by = excluded.updated_by`,
        )
        .run(input.scope, input.key, valueJson, version, updatedAt, updatedBy);
      return {
        scope: input.scope,
        key: input.key,
        value: JSON.parse(valueJson),
        version,
        updatedAt,
        updatedBy,
      };
    });
  }

  /** Atomically removes matching item(s) from a list (case-insensitive for strings) or matching lines from a string. */
  removeMemoryItem(input: {
    scope: string;
    key: string;
    value: unknown;
    expectedVersion?: number;
    updatedAt?: number;
    updatedBy?: string;
  }): { row: MemoryRow | undefined; removed: number } {
    return this.transaction(() => {
      const existing = this.getMemory(input.scope, input.key);
      if (input.expectedVersion !== undefined && existing !== undefined && existing.version !== input.expectedVersion) {
        throw new VersionConflictError(input.scope, input.key, input.expectedVersion, existing.version);
      }
      if (input.expectedVersion !== undefined && existing === undefined && input.expectedVersion !== 0) {
        throw new VersionConflictError(input.scope, input.key, input.expectedVersion, 0);
      }
      if (existing === undefined) return { row: undefined, removed: 0 };
      const targets = Array.isArray(input.value) ? input.value : [input.value];
      const matches = (item: unknown): boolean =>
        targets.some((target) => {
          if (typeof item === "string" && typeof target === "string") {
            return item.trim().toLowerCase() === target.trim().toLowerCase();
          }
          return JSON.stringify(item) === JSON.stringify(target);
        });
      let next: unknown = existing.value;
      let removed = 0;
      if (Array.isArray(existing.value)) {
        const filtered = existing.value.filter((item) => {
          const hit = matches(item);
          if (hit) removed++;
          return !hit;
        });
        next = filtered;
      } else if (typeof existing.value === "string") {
        const lines = existing.value.split("\n");
        const filtered = lines.filter((line) => {
          const hit = matches(line);
          if (hit) removed++;
          return !hit;
        });
        if (removed > 0 && filtered.length === 0) {
          this.deleteMemory(input.scope, input.key);
          return { row: undefined, removed };
        }
        next = filtered.join("\n");
      } else if (matches(existing.value)) {
        this.deleteMemory(input.scope, input.key);
        return { row: undefined, removed: 1 };
      }
      if (removed === 0) return { row: existing, removed: 0 };
      const version = existing.version + 1;
      const updatedAt = input.updatedAt ?? Date.now();
      const updatedBy = (input.updatedBy ?? "").trim();
      const valueJson = JSON.stringify(next);
      this.#stmt(
          `UPDATE memory SET value_json = ?, version = ?, updated_at = ?, updated_by = ? WHERE scope = ? AND key = ?`,
        )
        .run(valueJson, version, updatedAt, updatedBy, input.scope, input.key);
      return {
        row: {
          scope: input.scope,
          key: input.key,
          value: JSON.parse(valueJson),
          version,
          updatedAt,
          updatedBy,
        },
        removed,
      };
    });
  }

  deleteMemory(scope: string, key: string): void {
    this.#stmt(`DELETE FROM memory WHERE scope = ? AND key = ?`).run(scope, key);
  }

  // ---- timers -----------------------------------------------------------

  listTimers(companionId?: string): TimerRow[] {
    const rows =
      companionId === undefined
        ? this.#stmt(`SELECT * FROM timers ORDER BY fire_at, id`).all()
        : this.#stmt(`SELECT * FROM timers WHERE companion_id = ? ORDER BY fire_at, id`).all(companionId.toLowerCase());
    return (rows as unknown as TimerSqlRow[]).map(timerFrom);
  }

  getTimer(id: string): TimerRow | undefined {
    const row = this.#stmt(`SELECT * FROM timers WHERE id = ?`).get(id) as TimerSqlRow | undefined;
    return row === undefined ? undefined : timerFrom(row);
  }

  insertTimer(timer: TimerInsert): void {
    this.#stmt(
        `INSERT INTO timers (id, companion_id, label, say, chime, wake_agent, created_at, fire_at, notes_json, recur)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        timer.id,
        timer.companionId.toLowerCase(),
        timer.label,
        timer.say,
        timer.chime,
        Number(timer.wakeAgent),
        timer.createdAt,
        timer.fireAt,
        JSON.stringify(timer.notes),
        timer.recur ?? "",
      );
  }

  updateTimer(timer: TimerInsert): void {
    this.#stmt(
        `UPDATE timers SET label = ?, say = ?, chime = ?, wake_agent = ?, fire_at = ?, notes_json = ?, recur = ? WHERE id = ?`,
      )
      .run(
        timer.label,
        timer.say,
        timer.chime,
        Number(timer.wakeAgent),
        timer.fireAt,
        JSON.stringify(timer.notes),
        timer.recur ?? "",
        timer.id,
      );
  }

  claimTimer(id: string): TimerRow | undefined {
    const row = this.#stmt(`DELETE FROM timers WHERE id = ? RETURNING *`).get(id) as TimerSqlRow | undefined;
    return row === undefined ? undefined : timerFrom(row);
  }

  deleteTimer(id: string): void {
    this.#stmt(`DELETE FROM timers WHERE id = ?`).run(id);
  }

  countTimers(companionId?: string): number {
    const row =
      companionId === undefined
        ? this.#stmt(`SELECT count(*) AS n FROM timers`).get()
        : this.#stmt(`SELECT count(*) AS n FROM timers WHERE companion_id = ?`).get(companionId.toLowerCase());
    return num(row?.n as number | null);
  }
}
