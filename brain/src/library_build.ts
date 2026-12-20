// Offline library acquisition and SQLite FTS5 index builder for Simple
// Wikipedia, English Wikipedia, and Project Gutenberg. Preserves the exact
// `pages`/`pages_fts` and `books`/`books_fts` schemas consumed by library.ts.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { SOURCES, type SourceName } from "./library.ts";
import { errMessage, humanBytes } from "./util.ts";

export const MAX_ARTICLE_TEXT = 24 << 10;
export const GUTENBERG_BASE = "https://gutenberg.pglaf.org";
export const WIKI_DUMPS_BASE = "https://dumps.wikimedia.org";
export const USER_AGENT = "LarkLibrary/1.0 (local companion reader)";

const WIKI_SKIP_PREFIXES = [
  "category:",
  "template:",
  "wikipedia:",
  "file:",
  "portal:",
  "help:",
  "talk:",
  "user:",
  "mediawiki:",
  "draft:",
  "module:",
  "book:",
  "timedtext:",
] as const;

const WIKI_TAIL_HEADINGS = new Set([
  "references",
  "external links",
  "see also",
  "notes",
  "further reading",
  "bibliography",
  "sources",
  "citations",
  "footnotes",
  "gallery",
  "media",
]);

const GUTENBERG_KEYWORDS = [
  "children",
  "juvenile",
  "fairy",
  "fable",
  "myth",
  "poetry",
  "poem",
  "nursery",
  "tale",
  "legend",
  "folklore",
  "classic",
  "adventure",
  "literature",
  "fiction",
  "story",
] as const;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

export interface LibraryBuildOptions {
  force?: boolean;
  reclaimDump?: boolean;
  log?: (line: string) => void;
  signal?: AbortSignal;
}

export interface LibraryDownloadOptions {
  wikiBase?: string;
  gutenbergBase?: string;
  limit?: number;
  jobs?: number;
  log?: (line: string) => void;
  signal?: AbortSignal;
}

export interface GutenbergRecord {
  id: number;
  title: string;
  author: string;
  path: string;
  sha256: string;
}

export function defaultLibraryDir(): string {
  const explicit = process.env.LARK_LIBRARY_DIR;
  if (explicit !== undefined && explicit !== "") return explicit;
  const data = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  return join(data, "lark", "library");
}

export function wikiSlug(wiki: string): string {
  return wiki === "simple" ? "simplewiki" : wiki;
}

export function wikiDumpName(wiki: string): string {
  return `${wikiSlug(wiki)}-latest-pages-articles.xml.bz2`;
}

export function skipWikiTitle(title: string): boolean {
  const lower = title.trim().toLowerCase();
  return WIKI_SKIP_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function unescapeHtml(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? full;
  });
}

/** Drop templates, tables, files, and references; keep link labels and prose. */
export function wikiPlainText(source: string): string {
  let s = source.replaceAll("\r\n", "\n");
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<ref[^>]*?\/>|<ref[^>]*?>[\s\S]*?<\/ref>/gi, "");

  const keptLines: string[] = [];
  let templateDepth = 0;
  let tableDepth = 0;

  for (const rawLine of s.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("{|")) {
      tableDepth++;
      continue;
    }
    if (tableDepth > 0) {
      if (trimmed.startsWith("|}")) tableDepth--;
      continue;
    }

    let kept = "";
    for (let i = 0; i < rawLine.length; i++) {
      if (i + 1 < rawLine.length && rawLine[i] === "{" && rawLine[i + 1] === "{") {
        templateDepth++;
        i++;
        continue;
      }
      if (i + 1 < rawLine.length && rawLine[i] === "}" && rawLine[i + 1] === "}" && templateDepth > 0) {
        templateDepth--;
        i++;
        continue;
      }
      if (templateDepth > 0) continue;
      kept += rawLine[i];
    }
    if (templateDepth > 0) continue;

    let line = kept.replace(/^={2,6}\s*(.*?)\s*={2,6}\s*$/, "$1");
    line = line.replace(/^[*#:; ]+/, "");
    if (WIKI_TAIL_HEADINGS.has(line.trim().toLowerCase())) break;
    keptLines.push(line);
  }

  s = keptLines.join("\n");
  for (;;) {
    const start = s.indexOf("[[");
    if (start < 0) break;
    const end = s.indexOf("]]", start + 2);
    if (end < 0) break;
    const body = s.slice(start + 2, end);
    const pipe = body.lastIndexOf("|");
    let keep = pipe >= 0 ? body.slice(pipe + 1) : body;
    const lower = body.trim().toLowerCase();
    if (
      lower.startsWith("file:") ||
      lower.startsWith("image:") ||
      lower.startsWith("category:") ||
      lower.startsWith("template:")
    ) {
      keep = "";
    }
    s = s.slice(0, start) + keep + s.slice(end + 2);
  }

  s = s.replaceAll("[[", "").replaceAll("]]", "");
  s = s.replace(/\[(?:https?|ftp):\/\/[^\s\]]+(?:\s+([^\]]*))?\]/g, (_m, label: string | undefined) => label ?? "");
  s = s.replace(/<[^>]*>/g, "");
  s = s.replace(/__[A-Z]+__/g, "");
  s = s.replaceAll("'''", "").replaceAll("''", "");
  s = unescapeHtml(s);
  s = s.split(/\s+/).filter(Boolean).join(" ");

  let out = "";
  const runes = Array.from(s);
  for (let i = 0; i < runes.length; i++) {
    const ch = runes[i]!;
    out += ch;
    const next = runes[i + 1];
    const after = runes[i + 2];
    if (
      (ch === "." || ch === "!" || ch === "?") &&
      next === " " &&
      after !== undefined &&
      after >= "A" &&
      after <= "Z" &&
      out.length > 240
    ) {
      out += "\n\n";
    }
  }
  return out.trim();
}

/** RFC 4180 CSV parser supporting quoted fields and embedded newlines. */
export function parseCsv(raw: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (raw[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function fileSize(path: string): number {
  const info = statSync(path, { throwIfNoEntry: false });
  return info?.isFile() === true ? info.size : 0;
}

async function fileHash(path: string, algo: "sha1" | "sha256"): Promise<string> {
  if (!existsSync(path)) return "";
  return await new Promise<string>((resolveHash) => {
    const hash = createHash(algo);
    const stream = createReadStream(path);
    stream.on("data", (chunk: Buffer | string) => hash.update(chunk));
    stream.on("end", () => resolveHash(hash.digest("hex")));
    stream.on("error", () => resolveHash(""));
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function acquireBuildLock(dbPath: string): (() => void) | undefined {
  const lockPath = `${dbPath}.build.lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // Lock already removed.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let existingPid = 0;
      try {
        existingPid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
      } catch {
        existingPid = 0;
      }
      if (existingPid > 0 && isPidAlive(existingPid)) return undefined;
      try {
        unlinkSync(lockPath);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function reclaimWikiDump(dump: string): number {
  const dir = dirname(dump);
  const name = basename(dump);
  const targets = new Set<string>([dump, `${dump}.part`, `${dump}.lock`]);
  try {
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(`${name}.seg`)) targets.add(join(dir, entry));
    }
  } catch {
    // Raw dir may already be gone.
  }
  let reclaimed = 0;
  for (const path of targets) {
    const size = fileSize(path);
    try {
      unlinkSync(path);
      reclaimed += size;
    } catch {
      // File may not exist.
    }
  }
  return reclaimed;
}

function writeChecksums(path: string, lines: Map<string, string>): void {
  const sorted = [...lines.keys()].sort((a, b) => a.localeCompare(b));
  const content = sorted.map((name) => `${lines.get(name)}  ${name}\n`).join("");
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
}

function recordChecksum(dir: string, name: string, sum: string): void {
  if (sum === "") return;
  const path = join(dir, "SHA256SUMS");
  const lines = new Map<string, string>();
  if (existsSync(path)) {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const fields = line.trim().split(/\s+/);
      if (fields.length === 2 && fields[0] !== undefined && fields[1] !== undefined) {
        lines.set(fields[1], fields[0]);
      }
    }
  }
  lines.set(name, sum);
  writeChecksums(path, lines);
}

interface ParsedWikiPage {
  title: string;
  redirect: boolean;
  text: string;
}

function parseWikiPageXml(block: string): ParsedWikiPage | undefined {
  const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(block);
  if (titleMatch === null) return undefined;
  const title = unescapeHtml(titleMatch[1] ?? "");
  const redirect = /<redirect\b/i.test(block);
  const textMatch = /<text(?:\s[^>]*)?>([\s\S]*?)<\/text>/i.exec(block);
  const text = textMatch === null ? "" : unescapeHtml(textMatch[1] ?? "");
  return { title, redirect, text };
}

async function ingestWikiDump(
  dumpPath: string,
  db: DatabaseSync,
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<number> {
  const isBz2 = dumpPath.endsWith(".bz2");
  let child: ReturnType<typeof spawn> | undefined;
  let stream: NodeJS.ReadableStream;
  let stderr = "";

  if (isBz2) {
    child = spawn("bzip2", ["-dc", dumpPath], { stdio: ["ignore", "pipe", "pipe"] });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    stream = child.stdout!;
  } else {
    stream = createReadStream(dumpPath);
  }

  const onAbort = (): void => {
    child?.kill("SIGTERM");
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const insertPage = db.prepare(`INSERT INTO pages(id,title,text) VALUES(?,?,?)`);
  const insertFts = db.prepare(`INSERT INTO pages_fts(rowid,title,text) VALUES(?,?,?)`);

  let inTx = false;
  const begin = (): void => {
    db.exec("BEGIN");
    inTx = true;
  };
  const commit = (): void => {
    if (!inTx) return;
    db.exec("COMMIT");
    inTx = false;
  };

  let count = 0;
  let id = 0;
  let batch = 0;
  let carry = "";
  let lastLog = Date.now();

  begin();
  try {
    for await (const rawChunk of stream) {
      if (signal?.aborted) throw new Error("library build aborted");
      carry += Buffer.isBuffer(rawChunk) ? rawChunk.toString("utf8") : String(rawChunk);
      let cursor = 0;
      for (;;) {
        const start = carry.indexOf("<page>", cursor);
        if (start < 0) {
          // Keep the last few bytes in case "<page>" straddles a chunk boundary.
          carry = carry.slice(Math.max(cursor, carry.length - 16));
          break;
        }
        const end = carry.indexOf("</page>", start + 6);
        if (end < 0) {
          carry = carry.slice(start);
          break;
        }
        const block = carry.slice(start, end + 7);
        cursor = end + 7;

        const page = parseWikiPageXml(block);
        if (page === undefined || page.redirect || skipWikiTitle(page.title)) continue;
        let text = wikiPlainText(page.text);
        if (text.length < 24) continue;
        if (text.length > MAX_ARTICLE_TEXT) text = text.slice(0, MAX_ARTICLE_TEXT);

        id++;
        insertPage.run(id, page.title, text);
        insertFts.run(id, page.title, text);
        count++;
        batch++;
        if (batch >= 2000) {
          commit();
          begin();
          batch = 0;
        }
        const now = Date.now();
        if (now - lastLog >= 15_000) {
          lastLog = now;
          log(`indexed ${count} pages`);
        }
      }
    }

    if (child !== undefined) {
      const code = await new Promise<number | null>((resolveExit, rejectExit) => {
        if (child!.exitCode !== null) {
          resolveExit(child!.exitCode);
          return;
        }
        child!.once("error", rejectExit);
        child!.once("exit", (exitCode) => resolveExit(exitCode));
      });
      if (code !== 0) {
        throw new Error(`bzip2 exited with status ${String(code)}${stderr.trim() === "" ? "" : `: ${stderr.trim()}`}`);
      }
    }

    commit();
    return count;
  } catch (error) {
    if (inTx) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when closing.
      }
    }
    child?.kill("SIGTERM");
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

async function buildSqliteIndex(
  dir: string,
  name: SourceName,
  cacheSize: number,
  schema: readonly string[],
  ftsTable: string,
  populate: (db: DatabaseSync) => Promise<{ meta: Record<string, string>; summary: string }>,
  options: LibraryBuildOptions = {},
): Promise<boolean> {
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const dbPath = join(dir, SOURCES[name].db);
  if (existsSync(dbPath) && options.force !== true) {
    log(`${name}: index exists`);
    return false;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const release = acquireBuildLock(dbPath);
  if (release === undefined) {
    log(`${name}: another index build is already running`);
    return false;
  }
  const tmp = `${dbPath}.building`;
  rmSync(tmp, { force: true });
  let db: DatabaseSync | undefined;
  let renamed = false;
  try {
    db = new DatabaseSync(tmp, { timeout: 5000 });
    db.exec("PRAGMA journal_mode = OFF");
    db.exec("PRAGMA synchronous = OFF");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(`PRAGMA cache_size = ${cacheSize}`);
    for (const stmt of schema) db.exec(stmt);

    const { meta, summary } = await populate(db);
    log(`${name}: optimizing FTS index`);
    db.exec(`INSERT INTO ${ftsTable}(${ftsTable}) VALUES('optimize')`);
    const insertMeta = db.prepare(`INSERT INTO meta(key,value) VALUES(?,?)`);
    for (const [key, value] of Object.entries(meta)) insertMeta.run(key, value);
    db.close();
    db = undefined;
    renameSync(tmp, dbPath);
    renamed = true;
    log(`${name}: ${summary} (${humanBytes(fileSize(dbPath))})`);
    return true;
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
    if (!renamed) rmSync(tmp, { force: true });
    release();
  }
}

export async function buildWikipedia(
  dir: string,
  wiki: "simple" | "enwiki",
  options: LibraryBuildOptions & { dumpPath?: string } = {},
): Promise<boolean> {
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const dump = options.dumpPath ?? join(dir, "raw", wikiDumpName(wiki));
  if (!existsSync(dump)) throw new Error(`${wiki}: dump missing (${dump})`);
  const built = await buildSqliteIndex(
    dir,
    wiki,
    -1_000_000,
    [
      `PRAGMA temp_store = MEMORY`,
      `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
      `CREATE TABLE pages (id INTEGER PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL)`,
      `CREATE INDEX pages_title_nocase ON pages(title COLLATE NOCASE)`,
      `CREATE VIRTUAL TABLE pages_fts USING fts5(title, text, content='pages', content_rowid='id', tokenize='porter unicode61')`,
    ],
    "pages_fts",
    async (db) => {
      const started = Date.now();
      const count = await ingestWikiDump(dump, db, log, options.signal);
      const seconds = Math.round((Date.now() - started) / 1000);
      return {
        meta: {
          source: wiki,
          pages: String(count),
          built_at: new Date().toISOString(),
          dump: basename(dump),
          dump_sha1: await fileHash(dump, "sha1"),
          build_seconds: String(seconds),
        },
        summary: `${count} pages indexed in ${seconds}s`,
      };
    },
    options,
  );
  if (built && options.reclaimDump !== false && options.dumpPath === undefined) {
    const reclaimed = reclaimWikiDump(dump);
    if (reclaimed > 0) {
      log(`${wiki}: removed the downloaded dump after indexing (${humanBytes(reclaimed)} reclaimed)`);
    }
  }
  return built;
}

export async function buildGutenberg(dir: string, options: LibraryBuildOptions = {}): Promise<boolean> {
  return await buildSqliteIndex(
    dir,
    "gutenberg",
    -64_000,
    [
      `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
      `CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL)`,
      `CREATE VIRTUAL TABLE books_fts USING fts5(title, author, content='books', content_rowid='id', tokenize='porter unicode61')`,
    ],
    "books_fts",
    async (db) => {
      const manifest = join(dir, "raw", "gutenberg.jsonl");
      const raw = readFileSync(manifest, "utf8");
      const deduped = new Map<number, GutenbergRecord>();
      for (const line of raw.split("\n")) {
        if (line.trim() === "") continue;
        let rec: Partial<GutenbergRecord>;
        try {
          rec = JSON.parse(line) as Partial<GutenbergRecord>;
        } catch {
          continue;
        }
        if (typeof rec.id !== "number" || rec.id === 0 || typeof rec.path !== "string" || fileSize(rec.path) === 0) {
          continue;
        }
        deduped.set(rec.id, {
          id: rec.id,
          title: typeof rec.title === "string" ? rec.title : "",
          author: typeof rec.author === "string" ? rec.author : "",
          path: rec.path,
          sha256: typeof rec.sha256 === "string" ? rec.sha256 : "",
        });
      }
      const insert = db.prepare(`INSERT INTO books(id,title,author,path,sha256) VALUES(?,?,?,?,?)`);
      const insertFts = db.prepare(`INSERT INTO books_fts(rowid,title,author) VALUES(?,?,?)`);
      let count = 0;
      db.exec("BEGIN");
      try {
        for (const rec of deduped.values()) {
          insert.run(rec.id, rec.title, rec.author, rec.path, rec.sha256);
          insertFts.run(rec.id, rec.title, rec.author);
          count++;
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return {
        meta: {
          source: "gutenberg",
          books: String(count),
          built_at: new Date().toISOString(),
        },
        summary: `${count} books indexed`,
      };
    },
    options,
  );
}

// ---- downloaders ------------------------------------------------------------

interface FetchRangeOptions {
  start?: number;
  end?: number;
  maxRetries?: number;
  require206?: boolean;
  onBytes?: (pos: number, delta: number, total: number) => void;
  signal?: AbortSignal;
}

async function fetchRange(url: string, dest: string, opts: FetchRangeOptions = {}): Promise<void> {
  const start = opts.start ?? 0;
  const end = opts.end ?? -1;
  const maxAttempts = Math.max(1, opts.maxRetries ?? 6);
  let offset = start;
  const existing = statSync(dest, { throwIfNoEntry: false });
  if (existing?.isFile()) {
    if (end >= 0 && existing.size > end - start + 1) {
      rmSync(dest, { force: true });
    } else {
      offset = start + existing.size;
    }
  }
  if (end >= 0 && offset > end) return;

  let attempts = 0;
  for (;;) {
    if (opts.signal?.aborted) throw new Error("download aborted");
    const headers: Record<string, string> = { "user-agent": USER_AGENT };
    if (end >= 0) headers.range = `bytes=${offset}-${end}`;
    else if (offset > 0) headers.range = `bytes=${offset}-`;

    let response: Response;
    try {
      response = await fetch(url, { headers, ...(opts.signal === undefined ? {} : { signal: opts.signal }) });
    } catch (error) {
      attempts++;
      if (attempts >= maxAttempts) throw error;
      await sleep(attempts * 2000, undefined, opts.signal === undefined ? {} : { signal: opts.signal });
      continue;
    }

    if (opts.require206 !== true && response.status === 404) {
      throw new Error("not available");
    }
    if (opts.require206 !== true && response.status === 416) {
      rmSync(dest, { force: true });
      offset = start;
      attempts++;
      if (attempts >= maxAttempts) throw new Error(`${url}: range rejected`);
      await sleep(attempts * 2000, undefined, opts.signal === undefined ? {} : { signal: opts.signal });
      continue;
    }
    if (response.status !== 206 && (opts.require206 === true || response.status !== 200)) {
      attempts++;
      if (attempts >= maxAttempts) throw new Error(`${basename(dest)}: HTTP ${response.status}`);
      await sleep(attempts * 2000, undefined, opts.signal === undefined ? {} : { signal: opts.signal });
      continue;
    }

    if (response.status === 200) offset = start;
    const flags = offset === start ? "w" : "a";
    const contentLen = Number.parseInt(response.headers.get("content-length") ?? "-1", 10);
    const total = Number.isFinite(contentLen) && contentLen > 0 ? contentLen + offset : -1;

    const writer = createWriteStream(dest, { flags, mode: 0o600 });
    const reader = response.body?.getReader();
    let progress = 0;
    try {
      if (reader !== undefined) {
        for (;;) {
          if (end >= 0 && offset > end) {
            await reader.cancel();
            break;
          }
          const step = await reader.read();
          if (step.done) break;
          let chunk = Buffer.from(step.value);
          if (end >= 0 && offset + chunk.length > end + 1) {
            chunk = chunk.subarray(0, end - offset + 1);
          }
          if (chunk.length > 0) {
            if (!writer.write(chunk)) {
              await new Promise<void>((resolveDrain) => writer.once("drain", resolveDrain));
            }
            offset += chunk.length;
            progress += chunk.length;
            opts.onBytes?.(offset, chunk.length, total);
          }
        }
      }
      await new Promise<void>((resolveEnd, rejectEnd) => {
        writer.once("error", rejectEnd);
        writer.end(() => resolveEnd());
      });
    } catch (error) {
      writer.destroy();
      attempts++;
      if (attempts >= maxAttempts) throw error;
      await sleep(attempts * 2000, undefined, opts.signal === undefined ? {} : { signal: opts.signal });
      continue;
    }

    if (progress > 0) attempts = 0;
    if (end < 0 || offset > end) return;
    if (progress === 0) {
      attempts++;
      if (attempts >= maxAttempts) throw new Error(`segment ${basename(dest)}: stalled 206 at offset ${offset}`);
      await sleep(attempts * 2000, undefined, opts.signal === undefined ? {} : { signal: opts.signal });
    }
  }
}

async function probeDownloadSize(url: string, signal?: AbortSignal): Promise<number | undefined> {
  try {
    const res = await fetch(url, {
      method: "HEAD",
      headers: { "user-agent": USER_AGENT },
      ...(signal === undefined ? {} : { signal }),
    });
    if (!res.ok) return undefined;
    if (res.headers.get("accept-ranges") !== "bytes") return undefined;
    const size = Number.parseInt(res.headers.get("content-length") ?? "0", 10);
    return Number.isFinite(size) && size > 0 ? size : undefined;
  } catch {
    return undefined;
  }
}

async function downloadFile(
  url: string,
  dest: string,
  hashName: "sha1" | "sha256",
  expect: string,
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const part = `${dest}.part`;
  if (!existsSync(part) && existsSync(dest)) {
    if (expect === "" || (await fileHash(dest, hashName)) === expect) return;
    renameSync(dest, part);
  }

  const size = await probeDownloadSize(url, signal);
  if (size !== undefined && size >= 256 << 20) {
    const maxChunks = 8;
    const workers = 3;
    const chunk = Math.max(1, Math.ceil(size / maxChunks));
    const segs: Array<{ path: string; start: number; end: number }> = [];
    for (let i = 0; i < maxChunks; i++) {
      const s = i * chunk;
      if (s >= size) break;
      segs.push({ path: `${dest}.seg${i}`, start: s, end: Math.min(size - 1, s + chunk - 1) });
    }
    let written = segs.reduce((sum, seg) => sum + fileSize(seg.path), 0);
    const base = written;
    const started = Date.now();
    let lastLog = started;
    const queue = [...segs];
    await Promise.all(
      Array.from({ length: Math.min(workers, queue.length) }, async () => {
        for (;;) {
          const seg = queue.shift();
          if (seg === undefined) return;
          await fetchRange(url, seg.path, {
            start: seg.start,
            end: seg.end,
            maxRetries: 8,
            require206: true,
            ...(signal === undefined ? {} : { signal }),
            onBytes: (_pos, delta) => {
              written += delta;
              const now = Date.now();
              if (now - lastLog >= 10_000) {
                lastLog = now;
                const rate = (written - base) / Math.max(0.001, (now - started) / 1000) / 1e6;
                log(`${basename(part)}: ${humanBytes(written)}/${humanBytes(size)} (${((100 * written) / size).toFixed(1)}%, ${rate.toFixed(1)} MB/s)`);
              }
            },
          });
        }
      }),
    );
    const out = createWriteStream(part, { flags: "w", mode: 0o600 });
    for (const seg of segs) {
      await new Promise<void>((resolvePipe, rejectPipe) => {
        const src = createReadStream(seg.path);
        src.on("error", rejectPipe);
        src.on("end", resolvePipe);
        src.pipe(out, { end: false });
      });
    }
    await new Promise<void>((resolveEnd, rejectEnd) => {
      out.once("error", rejectEnd);
      out.end(() => resolveEnd());
    });
    for (const seg of segs) rmSync(seg.path, { force: true });
    if (expect !== "" && (await fileHash(part, hashName)) !== expect) {
      rmSync(part, { force: true });
      throw new Error(`${basename(dest)}: checksum mismatch`);
    }
    renameSync(part, dest);
    return;
  }

  const started = Date.now();
  let lastLog = started;
  let sessionBytes = 0;
  for (let round = 0; round < 2; round++) {
    await fetchRange(url, part, {
      maxRetries: 8,
      ...(signal === undefined ? {} : { signal }),
      onBytes: (pos, delta, total) => {
        sessionBytes += delta;
        const now = Date.now();
        if (now - lastLog >= 10_000) {
          lastLog = now;
          const rate = sessionBytes / Math.max(0.001, (now - started) / 1000) / 1e6;
          if (total > 0) {
            log(`${basename(part)}: ${humanBytes(pos)}/${humanBytes(total)} (${((100 * pos) / total).toFixed(1)}%, ${rate.toFixed(1)} MB/s)`);
          } else {
            log(`${basename(part)}: ${humanBytes(pos)} (${rate.toFixed(1)} MB/s)`);
          }
        }
      },
    });
    if (expect === "" || (await fileHash(part, hashName)) === expect) {
      renameSync(part, dest);
      return;
    }
    if (round === 0) {
      log(`${basename(dest)}: checksum mismatch, restarting`);
      rmSync(part, { force: true });
    }
  }
  throw new Error(`${basename(dest)}: checksum mismatch`);
}

async function fetchWikiSha1(wiki: string, base: string, signal?: AbortSignal): Promise<Map<string, string>> {
  const url = `${base}/${wiki}/latest/${wiki}-latest-sha1sums.txt`;
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT },
    ...(signal === undefined ? {} : { signal }),
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const raw = await res.text();
  const out = new Map<string, string>();
  for (const line of raw.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length === 2 && fields[0] !== undefined && fields[1] !== undefined) {
      out.set(fields[1].replace(/^\*/, ""), fields[0]);
    }
  }
  return out;
}

export async function downloadWikipedia(
  dir: string,
  wiki: "simple" | "enwiki",
  options: LibraryDownloadOptions = {},
): Promise<void> {
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const base = options.wikiBase ?? WIKI_DUMPS_BASE;
  const slug = wikiSlug(wiki);
  const name = wikiDumpName(wiki);
  mkdirSync(join(dir, "raw"), { recursive: true, mode: 0o700 });
  const dest = join(dir, "raw", name);

  const sums = await fetchWikiSha1(slug, base, options.signal);
  let expect = sums.get(name);
  if (expect === undefined) {
    for (const [key, sum] of sums) {
      if (key.endsWith("-pages-articles.xml.bz2")) {
        expect = sum;
        break;
      }
    }
  }
  if (expect === undefined) throw new Error(`${name}: checksum not published`);
  if ((await fileHash(dest, "sha1")) === expect) {
    log(`${name} already verified`);
    return;
  }
  log(`downloading ${name}`);
  await downloadFile(`${base}/${slug}/latest/${name}`, dest, "sha1", expect, log, options.signal);
  log(`${name} verified (${humanBytes(fileSize(dest))})`);
  recordChecksum(dir, name, await fileHash(dest, "sha256"));
}

function pinnedGutenbergIds(): number[] {
  const explicit = process.env.LARK_GUTENBERG_IDS;
  const repo =
    process.env.LARK_REPO_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const path = explicit !== undefined && explicit !== "" ? explicit : join(repo, "scripts", "gutenberg-ids.txt");
  if (!existsSync(path)) return [];
  const ids: number[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const clean = (line.split("#", 1)[0] ?? "").trim();
    const id = Number.parseInt(clean, 10);
    if (Number.isInteger(id) && id > 0) ids.push(id);
  }
  return ids;
}

function selectGutenbergIds(catalog: Map<number, { title: string; author: string }>, limit: number): number[] {
  const scored: Array<{ id: number; score: number }> = [];
  for (const [id, meta] of catalog) {
    const text = `${meta.title} ${meta.author}`.toLowerCase();
    let score = 0;
    for (const word of GUTENBERG_KEYWORDS) if (text.includes(word)) score++;
    if (score > 0) scored.push({ id, score });
  }
  scored.sort((a, b) => (a.score !== b.score ? b.score - a.score : a.id - b.id));
  return scored.slice(0, limit).map((item) => item.id);
}

async function loadGutenbergCatalog(
  dir: string,
  base: string,
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<Map<number, { title: string; author: string }>> {
  const path = join(dir, "raw", "pg_catalog.csv.gz");
  if (!existsSync(path)) {
    log("fetching Gutenberg catalog");
    await fetchRange(`${base}/cache/epub/feeds/pg_catalog.csv.gz`, `${path}.part`, {
      maxRetries: 6,
      ...(signal === undefined ? {} : { signal }),
    });
    renameSync(`${path}.part`, path);
    recordChecksum(dir, "pg_catalog.csv.gz", await fileHash(path, "sha256"));
  }
  const csv = gunzipSync(readFileSync(path)).toString("utf8");
  const rows = parseCsv(csv);
  const header = rows[0];
  if (header === undefined) return new Map();
  const cols = new Map(header.map((name, index) => [name, index]));
  const textCol = cols.get("Text#");
  const titleCol = cols.get("Title");
  if (textCol === undefined || titleCol === undefined) {
    throw new Error("gutenberg catalog missing required columns");
  }
  const typeCol = cols.get("Type");
  const langCol = cols.get("Language");
  const authorCol = cols.get("Authors");
  const catalog = new Map<number, { title: string; author: string }>();
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (textCol >= row.length || titleCol >= row.length) continue;
    const id = Number.parseInt(row[textCol] ?? "", 10);
    if (!Number.isInteger(id) || id <= 0) continue;
    if (typeCol !== undefined && row[typeCol] !== undefined && row[typeCol] !== "Text") continue;
    if (langCol !== undefined && row[langCol] !== undefined && !row[langCol]!.includes("en")) continue;
    catalog.set(id, {
      title: (row[titleCol] ?? "").trim(),
      author: authorCol !== undefined ? (row[authorCol] ?? "").trim() : "",
    });
  }
  return catalog;
}

export async function downloadGutenberg(dir: string, options: LibraryDownloadOptions = {}): Promise<void> {
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const base = options.gutenbergBase ?? GUTENBERG_BASE;
  const limit = options.limit !== undefined && options.limit >= 1 ? options.limit : 3000;
  const jobs = options.jobs !== undefined && options.jobs >= 1 && options.jobs <= 32 ? options.jobs : 8;
  mkdirSync(join(dir, "raw"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "books"), { recursive: true, mode: 0o700 });

  const catalog = await loadGutenbergCatalog(dir, base, log, options.signal);
  let ids = pinnedGutenbergIds();
  if (ids.length === 0) ids = selectGutenbergIds(catalog, limit);
  ids = ids.slice(0, limit);

  const manifestPath = join(dir, "raw", "gutenberg.jsonl");
  const records = new Map<number, GutenbergRecord>();
  if (existsSync(manifestPath)) {
    for (const line of readFileSync(manifestPath, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        const rec = JSON.parse(line) as GutenbergRecord;
        if (typeof rec.id === "number" && rec.id > 0) records.set(rec.id, rec);
      } catch {
        // Ignore malformed manifest line.
      }
    }
  }
  log(`gutenberg: ${ids.length} selected titles, ${records.size} already recorded`);

  const queue = [...ids];
  await Promise.all(
    Array.from({ length: Math.min(jobs, Math.max(1, queue.length)) }, async () => {
      for (;;) {
        const id = queue.shift();
        if (id === undefined) return;
        const existing = records.get(id);
        const path = join(dir, "books", `${String(id).padStart(5, "0")}.txt`);
        if (existing !== undefined && existing.sha256 !== "" && (await fileHash(path, "sha256")) === existing.sha256) {
          continue;
        }
        const meta = catalog.get(id);
        if (meta === undefined) continue;
        const url = `${base}/cache/epub/${id}/pg${id}.txt`;
        const part = `${path}.part`;
        try {
          await fetchRange(url, part, { maxRetries: 6, ...(options.signal === undefined ? {} : { signal: options.signal }) });
          renameSync(part, path);
        } catch (error) {
          log(`gutenberg ${id}: ${errMessage(error)}`);
          rmSync(part, { force: true });
          continue;
        }
        const rec: GutenbergRecord = {
          id,
          title: meta.title,
          author: meta.author,
          path,
          sha256: await fileHash(path, "sha256"),
        };
        records.set(id, rec);
        appendFileSync(manifestPath, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
        log(`gutenberg ${id}: ${meta.title}`);
      }
    }),
  );

  const sums = new Map<string, string>();
  for (const rec of records.values()) {
    if (rec.sha256 !== "") sums.set(basename(rec.path), rec.sha256);
  }
  writeChecksums(join(dir, "books", "SHA256SUMS"), sums);
  log(`gutenberg: ${records.size} files recorded`);
}

// ---- CLI entry point --------------------------------------------------------

export async function runLibraryCli(
  args: readonly string[],
  options: { dir?: string; log?: (line: string) => void; signal?: AbortSignal } = {},
): Promise<void> {
  const usage =
    "Usage: lark library [--plan|--status] | [--download] [--build] [--force] [--source all|enwiki|simple|gutenberg] [--limit N] [--jobs N]";
  let download = false;
  let build = false;
  let force = false;
  let source = "all";
  let limit = 3000;
  let jobs = 8;
  let dir = options.dir ?? defaultLibraryDir();

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--download") download = true;
    else if (a === "--build") build = true;
    else if (a === "--force") force = true;
    else if (a === "--source" && i + 1 < args.length) source = args[++i]!;
    else if (a.startsWith("--source=")) source = a.slice("--source=".length);
    else if (a === "--limit" && i + 1 < args.length) limit = Number.parseInt(args[++i]!, 10);
    else if (a.startsWith("--limit=")) limit = Number.parseInt(a.slice("--limit=".length), 10);
    else if (a === "--jobs" && i + 1 < args.length) jobs = Number.parseInt(args[++i]!, 10);
    else if (a.startsWith("--jobs=")) jobs = Number.parseInt(a.slice("--jobs=".length), 10);
    else if (a === "--dir" && i + 1 < args.length) dir = args[++i]!;
    else if (a.startsWith("--dir=")) dir = a.slice("--dir=".length);
    else throw new Error(`unknown flag ${a}\n${usage}`);
  }
  if (!download && !build) throw new Error(`expected --download or --build\n${usage}`);
  if (!["all", "enwiki", "simple", "gutenberg"].includes(source)) {
    throw new Error(`unknown source ${JSON.stringify(source)} (expected all, enwiki, simple, or gutenberg)`);
  }

  mkdirSync(join(dir, "raw"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "books"), { recursive: true, mode: 0o700 });
  const targets: SourceName[] = source === "all" ? ["enwiki", "simple", "gutenberg"] : [source as SourceName];
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));

  if (download) {
    for (const target of targets) {
      if (target === "gutenberg") {
        await downloadGutenberg(dir, { limit, jobs, log, ...(options.signal === undefined ? {} : { signal: options.signal }) });
      } else {
        await downloadWikipedia(dir, target, { log, ...(options.signal === undefined ? {} : { signal: options.signal }) });
      }
    }
  }
  if (build) {
    for (const target of targets) {
      if (target === "gutenberg") {
        await buildGutenberg(dir, { force, log, ...(options.signal === undefined ? {} : { signal: options.signal }) });
      } else {
        await buildWikipedia(dir, target, { force, log, ...(options.signal === undefined ? {} : { signal: options.signal }) });
      }
    }
  }
}
