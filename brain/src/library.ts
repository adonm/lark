// Read-only access to the offline content library and the disk-budget planner.
// Each source is one SQLite FTS5 database built by the Go library pipeline:
// `pages`/`pages_fts` for Wikipedia packs and `books`/`books_fts` for
// Project Gutenberg.
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const READ_CHUNK = 3200;
export const READ_MAX = 4000;
export const SNIPPET_WIDTH = 240;
const IMPORT_TEXT_MAX = 36 << 10;
const MAX_TEXT = 512 << 10;
const RANDOM_TEXT_MAX = 1400;

export type SourceName = "simple" | "enwiki" | "gutenberg";
export type SourceChoice = SourceName | "auto";

export interface SourceMeta {
  name: SourceName;
  db: string;
  label: string;
  weight: number;
}

export const SOURCES: Record<SourceName, SourceMeta> = {
  simple: { name: "simple", db: "simple.db", label: "Simple English Wikipedia", weight: 2 },
  enwiki: { name: "enwiki", db: "enwiki.db", label: "English Wikipedia", weight: 1 },
  gutenberg: { name: "gutenberg", db: "gutenberg.db", label: "Project Gutenberg", weight: 1.2 },
};

/** Search order for "auto"; the planner uses its own disk order. */
export const SOURCE_ORDER: readonly SourceName[] = ["simple", "enwiki", "gutenberg"];

export class LibraryNotFoundError extends Error {
  constructor(message = "library text not found") {
    super(message);
    this.name = "LibraryNotFoundError";
  }
}

export interface Hit {
  source: SourceName;
  title: string;
  ref: string;
  snippet: string;
  rank: number;
}

export interface SearchResult {
  hits: Hit[];
  available: SourceName[];
}

export interface ReadResult {
  source: SourceName;
  title: string;
  ref: string;
  section: number;
  sections: number;
  text: string;
  chars: number;
  totalChars: number;
  nextSection?: number;
}

export interface ListResult {
  source: SourceName;
  available: boolean;
  total: number;
  items: Array<{ ref: string; title: string; author?: string }>;
}

export interface RandomResult {
  source: SourceName;
  title: string;
  ref: string;
  author?: string;
  snippet: string;
  text: string;
}

export interface SourceStats {
  source: SourceName;
  available: boolean;
  total: number;
  builtAt?: string;
}

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "in", "is", "it",
  "of", "on", "or", "that", "the", "this", "to", "was", "what", "when", "where", "which",
  "who", "why", "with",
]);

const WORD_RE = /[\p{L}\p{N}]+/gu;

export function ftsQuery(query: string): string {
  const words = query.toLowerCase().match(WORD_RE) ?? [];
  const kept = words.filter((word) => !STOP_WORDS.has(word));
  const terms = kept.length === 0 ? words : kept;
  return terms.map((word) => `"${word.replaceAll('"', "")}"`).join(" AND ");
}

export function ftsQueryOr(query: string): string {
  return ftsQuery(query).split(" AND ").join(" OR ");
}

function previewText(text: string, words: readonly string[]): string {
  const lower = text.toLowerCase();
  let best = -1;
  for (const word of words) {
    const index = lower.indexOf(word);
    if (index >= 0 && (best < 0 || index < best)) best = index;
  }
  if (best < 0) best = 0;
  let start = Math.max(0, best - 80);
  let end = Math.min(text.length, start + SNIPPET_WIDTH);
  while (start > 0 && text[start - 1] !== " ") start--;
  while (end < text.length && text[end] !== " ") end++;
  const snippet = text.slice(start, end).split(/\s+/).filter(Boolean).join(" ");
  return end < text.length ? `${snippet}…` : snippet;
}

interface WikiCandidate {
  id: number;
  title: string;
  rank: number;
}

type StmtFn = (sql: string) => StatementSync;

function isLowQualityTitle(title: string): boolean {
  return /\(disambiguation\)$/i.test(title) || /^list of /i.test(title);
}

function isDisambiguationBody(text: string): boolean {
  return /^[^.\n]{1,100}\b(?:may refer to|can refer to|could mean|most commonly refers to):/i.test(text.trimStart());
}

/**
 * Exclusive upper bound for an O(log N) range scan on `title COLLATE NOCASE`.
 * Restricted to ASCII alphanumeric/space endings so `c + 1` never crosses
 * SQLite's ASCII case-folding band (65..90).
 */
function prefixUpperBound(prefix: string): string | undefined {
  if (prefix.length < 3) return undefined;
  const lower = prefix.toLowerCase();
  const last = lower.charCodeAt(lower.length - 1);
  const safe = (last >= 97 && last <= 122) || (last >= 48 && last <= 57) || last === 32;
  if (!safe) return undefined;
  return `${lower.slice(0, -1)}${String.fromCharCode(last + 1)}`;
}

function searchWiki(stmt: StmtFn, query: string, limit: number, weight: number): Hit[] {
  const run = (match: string): Hit[] => searchWikiMatch(stmt, query, match, limit, weight);
  if (matchEmpty(ftsQuery(query))) return [];
  let hits = run(ftsQuery(query));
  if (hits.length === 0) hits = run(ftsQueryOr(query));
  return hits;
}

function matchEmpty(match: string): boolean {
  return match.trim() === "";
}

function searchWikiMatch(
  stmt: StmtFn,
  query: string,
  match: string,
  limit: number,
  weight: number,
): Hit[] {
  const terms = match.replaceAll(" OR ", " AND ").split(" AND ");
  const words = terms.map((term) => term.replaceAll('"', "").toLowerCase());
  const seen = new Map<number, number>();
  const candidates: WikiCandidate[] = [];
  const add = (candidate: WikiCandidate): void => {
    const index = seen.get(candidate.id);
    if (index !== undefined) {
      const existing = candidates[index];
      if (existing !== undefined && candidate.rank < existing.rank) existing.rank = candidate.rank;
      return;
    }
    seen.set(candidate.id, candidates.length);
    candidates.push(candidate);
  };

  // Tier 1 (~0.05 ms on 7.25M rows): exact + indexed range prefix on pages_title_nocase.
  const trimmed = query.trim();
  const stripped = trimmed.replace(/^the\s+/i, "");
  for (const title of stripped === trimmed ? [trimmed] : [trimmed, stripped]) {
    if (title === "") continue;
    const exactRows = stmt(`SELECT id, title FROM pages WHERE title = ? COLLATE NOCASE LIMIT 2`).all(title) as Array<{
      id: number | bigint;
      title: string;
    }>;
    for (const row of exactRows) add({ id: Number(row.id), title: row.title, rank: -100 });
    const upper = prefixUpperBound(title);
    if (upper !== undefined) {
      const prefixRows = stmt(
        `SELECT id, title FROM pages WHERE title >= ? COLLATE NOCASE AND title < ? COLLATE NOCASE LIMIT 6`,
      ).all(title.toLowerCase(), upper) as Array<{ id: number | bigint; title: string }>;
      for (const row of prefixRows) add({ id: Number(row.id), title: row.title, rank: -12 });
    }
  }

  // Tier 2 (~5-10 ms): title-only FTS subquery so SQLite ranks inside FTS5
  // before touching the pages table.
  const titleMatch = terms.map((term) => `title:${term}`).join(" AND ");
  const titleRows = stmt(
    `SELECT f.rowid AS id, p.title AS title, f.rank AS rank
     FROM (
       SELECT rowid, bm25(pages_fts, 10.0, 1.0) AS rank
       FROM pages_fts
       WHERE pages_fts MATCH ?
       ORDER BY rank LIMIT ?
     ) f
     JOIN pages p ON p.id = f.rowid`,
  ).all(titleMatch, Math.max(limit * 3, 12)) as Array<{ id: number | bigint; title: string; rank: number }>;
  for (const row of titleRows) add({ id: Number(row.id), title: row.title, rank: row.rank - 6 });

  // Tier 3 (fallback): full-body weighted BM25 subquery only when title lookups
  // did not already yield enough non-disambiguation candidates.
  const goodTitleHits = candidates.filter((c) => !isLowQualityTitle(c.title)).length;
  if (goodTitleHits < limit) {
    const rows = stmt(
      `SELECT f.rowid AS id, p.title AS title, f.rank AS rank
       FROM (
         SELECT rowid, bm25(pages_fts, 10.0, 1.0) AS rank
         FROM pages_fts
         WHERE pages_fts MATCH ?
         ORDER BY rank LIMIT ?
       ) f
       JOIN pages p ON p.id = f.rowid`,
    ).all(match, limit * 4 + 10) as Array<{ id: number | bigint; title: string; rank: number }>;
    for (const row of rows) add({ id: Number(row.id), title: row.title, rank: row.rank });
  }

  for (const candidate of candidates) {
    if (/\(disambiguation\)$/i.test(candidate.title)) candidate.rank += 12;
  }

  candidates.sort((a, b) => a.rank - b.rank);
  const scored: Hit[] = [];
  const fetchText = stmt(`SELECT text FROM pages WHERE id = ?`);
  for (const candidate of candidates.slice(0, Math.max(limit * 2, limit + 4))) {
    const body = fetchText.get(candidate.id) as { text: string } | undefined;
    if (body === undefined) continue;
    // Downrank tiny stubs and bare disambiguation pages when real articles exist.
    let penalty = 0;
    if (body.text.length < 180) penalty += 6;
    if (isDisambiguationBody(body.text)) penalty += 90;
    scored.push({
      source: "simple",
      title: candidate.title,
      ref: candidate.title,
      snippet: previewText(body.text, words),
      rank: (candidate.rank + penalty) * weight,
    });
  }
  scored.sort((a, b) => a.rank - b.rank);
  return scored.slice(0, limit);
}

function searchGutenberg(stmt: StmtFn, query: string, limit: number, weight: number): Hit[] {
  const run = (match: string): Hit[] => {
    if (match.trim() === "") return [];
    const rows = stmt(
      `SELECT b.id AS id, b.title AS title, b.author AS author,
              snippet(books_fts, 0, '', '', '…', 16) AS snip,
              bm25(books_fts, 8.0, 2.0) AS rank
       FROM books_fts JOIN books b ON b.id = books_fts.rowid
       WHERE books_fts MATCH ? ORDER BY bm25(books_fts, 8.0, 2.0) LIMIT ?`,
    ).all(match, limit) as Array<{
      id: number | bigint;
      title: string;
      author: string;
      snip: string;
      rank: number;
    }>;
    return rows.map((row) => ({
      source: "gutenberg" as const,
      title: row.title,
      ref: String(row.id),
      snippet: `${row.snip}${row.author ? ` — ${row.author}` : ""}`.split(/\s+/).filter(Boolean).join(" "),
      rank: row.rank * weight,
    }));
  };
  let hits = run(ftsQuery(query));
  if (hits.length === 0) hits = run(ftsQueryOr(query));
  return hits.sort((a, b) => a.rank - b.rank);
}

export class Library {
  readonly dir: string;
  readonly #dbs = new Map<SourceName, DatabaseSync>();
  readonly #stmts = new Map<SourceName, Map<string, StatementSync>>();
  readonly #idBounds = new Map<SourceName, { min: number; max: number }>();
  #closed = false;

  constructor(dir: string) {
    this.dir = dir;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stmts.clear();
    this.#idBounds.clear();
    for (const db of this.#dbs.values()) db.close();
    this.#dbs.clear();
  }

  path(source: SourceName): string {
    return join(this.dir, SOURCES[source].db);
  }

  installed(source: SourceName): boolean {
    return existsSync(this.path(source));
  }

  #open(source: SourceName): DatabaseSync {
    const cached = this.#dbs.get(source);
    if (cached !== undefined) return cached;
    const db = new DatabaseSync(this.path(source), { readOnly: true, timeout: 5000 });
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA cache_size = -16000");
    db.exec("PRAGMA mmap_size = 268435456");
    this.#dbs.set(source, db);
    return db;
  }

  #stmt(source: SourceName, sql: string): StatementSync {
    let cache = this.#stmts.get(source);
    if (cache === undefined) {
      cache = new Map();
      this.#stmts.set(source, cache);
    }
    let stmt = cache.get(sql);
    if (stmt === undefined) {
      stmt = this.#open(source).prepare(sql);
      cache.set(sql, stmt);
    }
    return stmt;
  }

  #stmtFor(source: SourceName): StmtFn {
    return (sql: string) => this.#stmt(source, sql);
  }

  search(query: string, options: { source?: SourceChoice; limit?: number } = {}): SearchResult {
    const source = options.source ?? "auto";
    const limit = Math.max(1, Math.min(30, Math.trunc(options.limit ?? 6)));
    const names: readonly SourceName[] = source === "auto" ? SOURCE_ORDER : [source];
    const hits: Hit[] = [];
    const available: SourceName[] = [];
    for (const name of names) {
      if (!this.installed(name)) continue;
      available.push(name);
      const stmt = this.#stmtFor(name);
      const list =
        name === "gutenberg"
          ? searchGutenberg(stmt, query, limit, SOURCES[name].weight)
          : searchWiki(stmt, query, limit, SOURCES[name].weight);
      for (const hit of list) hits.push({ ...hit, source: name });
    }
    hits.sort((a, b) => a.rank - b.rank);
    if (source === "auto" && hits.length > SOURCE_ORDER.length && limit >= SOURCE_ORDER.length) {
      // Keep one strong hit per source so a book request still sees a
      // Gutenberg title even when a short article ranks higher.
      const best = new Map<SourceName, Hit>();
      for (const hit of hits) if (!best.has(hit.source)) best.set(hit.source, hit);
      const merged: Hit[] = [];
      const seen = new Set<string>();
      for (const name of SOURCE_ORDER) {
        const hit = best.get(name);
        if (hit === undefined) continue;
        merged.push(hit);
        seen.add(`${hit.source}\0${hit.ref}`);
      }
      for (const hit of hits) {
        if (merged.length >= limit) break;
        const key = `${hit.source}\0${hit.ref}`;
        if (!seen.has(key)) {
          merged.push(hit);
          seen.add(key);
        }
      }
      return { hits: merged.slice(0, limit), available };
    }
    return { hits: hits.slice(0, limit), available };
  }

  read(source: SourceChoice, ref: string, section = 0): ReadResult {
    if (source === "auto") {
      for (const name of SOURCE_ORDER) {
        if (!this.installed(name)) continue;
        try {
          return this.#readOne(name, ref, section);
        } catch (error) {
          if (!(error instanceof LibraryNotFoundError)) throw error;
        }
      }
      throw new LibraryNotFoundError();
    }
    return this.#readOne(source, ref, section);
  }

  #readOne(source: SourceName, ref: string, section: number): ReadResult {
    if (!this.installed(source)) throw new LibraryNotFoundError();
    const loaded =
      source === "gutenberg" ? this.#gutenbergText(ref) : this.#wikiText(source, ref);
    return boundedText(source, loaded.title, loaded.ref, loaded.text, section);
  }

  #wikiText(source: SourceName, ref: string): { title: string; ref: string; text: string } {
    const byTitle = this.#stmt(source, `SELECT title, text FROM pages WHERE title = ? COLLATE NOCASE LIMIT 1`);
    let row = byTitle.get(ref) as { title: string; text: string } | undefined;
    if (row === undefined) {
      const hits = searchWiki(this.#stmtFor(source), ref, 1, SOURCES[source].weight);
      const hit = hits[0];
      if (hit === undefined) throw new LibraryNotFoundError();
      row = byTitle.get(hit.ref) as { title: string; text: string } | undefined;
    }
    if (row === undefined) throw new LibraryNotFoundError();
    return { title: row.title, ref: row.title, text: row.text };
  }

  #gutenbergText(ref: string): { title: string; ref: string; text: string; author: string } {
    let row = this.#stmt("gutenberg", `SELECT id, title, author, path FROM books WHERE id = ?`).get(Number(ref)) as
      | { id: number | bigint; title: string; author: string; path: string }
      | undefined;
    if (row === undefined) {
      const match = ftsQuery(ref);
      if (match.trim() === "") throw new LibraryNotFoundError();
      row = this.#stmt(
        "gutenberg",
        `SELECT b.id AS id, b.title AS title, b.author AS author, b.path AS path
         FROM books_fts JOIN books b ON b.id = books_fts.rowid
         WHERE books_fts MATCH ? ORDER BY bm25(books_fts) LIMIT 1`,
      ).get(match) as { id: number | bigint; title: string; author: string; path: string } | undefined;
    }
    if (row === undefined) throw new LibraryNotFoundError();
    const info = statSync(row.path, { throwIfNoEntry: false });
    if (info === undefined || info.size > 16 << 20) {
      throw new Error("book text is unavailable or too large");
    }
    const raw = readFileSync(row.path, "utf8");
    const attribution = row.author === "" ? `Project Gutenberg #${row.id}` : `${row.author}`;
    return { title: row.title, ref: String(row.id), text: gutenbergBody(raw), author: attribution };
  }

  /** Full text used by the Twee importer; capped before it reaches a story. */
  sourceText(source: SourceChoice, ref: string): { title: string; author: string; text: string; used: SourceName } {
    const names: readonly SourceName[] = source === "auto" ? SOURCE_ORDER : [source];
    for (const name of names) {
      if (!this.installed(name)) continue;
      try {
        if (name === "gutenberg") {
          const loaded = this.#gutenbergText(ref);
          return {
            title: loaded.title,
            author: loaded.author,
            text: loaded.text.slice(0, IMPORT_TEXT_MAX),
            used: name,
          };
        }
        const loaded = this.#wikiText(name, ref);
        return {
          title: loaded.title,
          author: authorFor(name),
          text: loaded.text.slice(0, IMPORT_TEXT_MAX),
          used: name,
        };
      } catch (error) {
        if (!(error instanceof LibraryNotFoundError)) throw error;
      }
    }
    throw new LibraryNotFoundError();
  }

  #bounds(source: SourceName): { min: number; max: number } | undefined {
    const cached = this.#idBounds.get(source);
    if (cached !== undefined) return cached;
    const table = source === "gutenberg" ? "books" : "pages";
    const row = this.#stmt(source, `SELECT min(id) AS lo, max(id) AS hi FROM ${table}`).get() as
      | { lo: number | bigint | null; hi: number | bigint | null }
      | undefined;
    if (row === undefined || row.lo === null || row.hi === null) return undefined;
    const bounds = { min: Number(row.lo), max: Number(row.hi) };
    this.#idBounds.set(source, bounds);
    return bounds;
  }

  /**
   * Pick a random substantive article or book in O(1) via indexed primary-key
   * probing, or sample randomly among top FTS matches when `topic` is given.
   */
  random(options: { source?: SourceChoice; topic?: string; rng?: () => number } = {}): RandomResult {
    const rng = options.rng ?? Math.random;
    const requested = options.source ?? "auto";
    const topic = options.topic?.trim() ?? "";

    if (topic !== "") {
      const found = this.search(topic, { source: requested, limit: 24 });
      const quality = found.hits.filter((h) => !isLowQualityTitle(h.title));
      const pool = quality.length > 0 ? quality : found.hits;
      if (pool.length === 0) throw new LibraryNotFoundError(`no library entries found for topic ${JSON.stringify(topic)}`);
      const picked = pool[Math.floor(rng() * pool.length) % pool.length]!;
      const loaded = this.#readOne(picked.source, picked.ref, 0);
      return {
        source: picked.source,
        title: loaded.title,
        ref: loaded.ref,
        snippet: picked.snippet,
        text: loaded.text.slice(0, RANDOM_TEXT_MAX),
      };
    }

    const candidates: readonly SourceName[] = requested === "auto"
      ? (["simple", "enwiki", "gutenberg"] as const).filter((name) => this.installed(name))
      : this.installed(requested) ? [requested] : [];
    if (candidates.length === 0) throw new LibraryNotFoundError("no library packs installed");
    const chosen = candidates[0]!;

    if (chosen === "gutenberg") {
      const bounds = this.#bounds("gutenberg");
      if (bounds === undefined) throw new LibraryNotFoundError("gutenberg library is empty");
      const probe = bounds.min + Math.floor(rng() * (bounds.max - bounds.min + 1));
      const row = (
        this.#stmt("gutenberg", `SELECT id, title, author FROM books WHERE id >= ? ORDER BY id LIMIT 1`).get(probe) ??
        this.#stmt("gutenberg", `SELECT id, title, author FROM books ORDER BY id LIMIT 1`).get()
      ) as { id: number | bigint; title: string; author: string } | undefined;
      if (row === undefined) throw new LibraryNotFoundError("gutenberg library is empty");
      const loaded = this.#gutenbergText(String(row.id));
      return {
        source: "gutenberg",
        title: loaded.title,
        ref: loaded.ref,
        author: loaded.author,
        snippet: previewText(loaded.text, []),
        text: loaded.text.slice(0, RANDOM_TEXT_MAX),
      };
    }

    const bounds = this.#bounds(chosen);
    if (bounds === undefined) throw new LibraryNotFoundError(`${chosen} library is empty`);
    const probeQuality = this.#stmt(
      chosen,
      `SELECT id, title, text FROM pages
       WHERE id >= ? AND length(text) >= 400
         AND title NOT LIKE '%(disambiguation)'
         AND title NOT LIKE 'List of %'
       ORDER BY id LIMIT 1`,
    );
    const probeAny = this.#stmt(chosen, `SELECT id, title, text FROM pages WHERE id >= ? ORDER BY id LIMIT 1`);
    let row: { id: number | bigint; title: string; text: string } | undefined;
    for (let attempt = 0; attempt < 4 && row === undefined; attempt++) {
      const id = bounds.min + Math.floor(rng() * (bounds.max - bounds.min + 1));
      row = probeQuality.get(id) as { id: number | bigint; title: string; text: string } | undefined;
    }
    if (row === undefined) {
      const id = bounds.min + Math.floor(rng() * (bounds.max - bounds.min + 1));
      row = (probeAny.get(id) ?? probeAny.get(bounds.min)) as
        | { id: number | bigint; title: string; text: string }
        | undefined;
    }
    if (row === undefined) throw new LibraryNotFoundError(`${chosen} library is empty`);
    return {
      source: chosen,
      title: row.title,
      ref: row.title,
      snippet: previewText(row.text, []),
      text: row.text.slice(0, RANDOM_TEXT_MAX),
    };
  }

  /** Fast summary of installed packs, article/book counts, and build dates. */
  stats(): Record<SourceName, SourceStats> {
    const out = {} as Record<SourceName, SourceStats>;
    for (const source of SOURCE_ORDER) {
      if (!this.installed(source)) {
        out[source] = { source, available: false, total: 0 };
        continue;
      }
      const table = source === "gutenberg" ? "books" : "pages";
      const total = Number((this.#stmt(source, `SELECT count(*) AS n FROM ${table}`).get() as { n: number | bigint }).n);
      let builtAt: string | undefined;
      try {
        const meta = this.#stmt(source, `SELECT value FROM meta WHERE key = 'built_at'`).get() as
          | { value: string }
          | undefined;
        builtAt = meta?.value;
      } catch {
        // Test fixtures may omit the meta table.
      }
      out[source] = { source, available: true, total, ...(builtAt === undefined ? {} : { builtAt }) };
    }
    return out;
  }

  list(source: SourceChoice, limit = 20): ListResult | Record<SourceName, ListResult> {
    const capped = Math.max(1, Math.min(200, Math.trunc(limit)));
    if (source === "auto") {
      return {
        simple: this.#listOne("simple", capped),
        enwiki: this.#listOne("enwiki", capped),
        gutenberg: this.#listOne("gutenberg", capped),
      };
    }
    return this.#listOne(source, capped);
  }

  #listOne(source: SourceName, limit: number): ListResult {
    if (!this.installed(source)) return { source, available: false, total: 0, items: [] };
    if (source === "gutenberg") {
      const total = Number((this.#stmt(source, `SELECT count(*) AS n FROM books`).get() as { n: number | bigint }).n);
      const rows = this.#stmt(source, `SELECT id, title, author FROM books ORDER BY title LIMIT ?`).all(limit) as Array<{
        id: number | bigint;
        title: string;
        author: string;
      }>;
      return {
        source,
        available: true,
        total,
        items: rows.map((row) => ({ ref: String(row.id), title: row.title, author: row.author })),
      };
    }
    const total = Number((this.#stmt(source, `SELECT count(*) AS n FROM pages`).get() as { n: number | bigint }).n);
    const rows = this.#stmt(source, `SELECT title FROM pages ORDER BY title LIMIT ?`).all(limit) as Array<{ title: string }>;
    return {
      source,
      available: true,
      total,
      items: rows.map((row) => ({ ref: row.title, title: row.title })),
    };
  }
}

function authorFor(source: SourceName): string {
  return source === "simple"
    ? "Simple English Wikipedia (CC BY-SA 4.0)"
    : "Wikipedia (CC BY-SA 4.0)";
}

export function boundedText(
  source: SourceName,
  title: string,
  ref: string,
  text: string,
  section: number,
): ReadResult {
  const runes = Array.from(text);
  const total = runes.length;
  const sections = Math.max(1, Math.ceil(total / READ_CHUNK));
  const index = Math.max(0, Math.trunc(section));
  if (index >= sections) {
    return { source, title, ref, section: index, sections, text: "", chars: 0, totalChars: total };
  }
  const start = index * READ_CHUNK;
  let end = Math.min(total, start + READ_CHUNK);
  if (end - start > READ_MAX) end = start + READ_MAX;
  const result: ReadResult = {
    source,
    title,
    ref,
    section: index,
    sections,
    text: runes.slice(start, end).join(""),
    chars: end - start,
    totalChars: total,
  };
  if (index + 1 < sections) result.nextSection = index + 1;
  return result;
}

export function gutenbergBody(raw: string): string {
  const startMatch = /\*\*\*\s*START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*\*\*\*/i.exec(raw);
  const endMatch = /\*\*\*\s*END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*\*\*\*/i.exec(raw);
  const start = startMatch === null ? 0 : startMatch.index + startMatch[0].length;
  const end = endMatch === null ? raw.length : endMatch.index;
  return capText(raw.slice(start, end).trim());
}

function capText(text: string): string {
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
}

// Disk budgeting lives in its own module; re-exported for existing callers.
export * from "./library_plan.ts";
