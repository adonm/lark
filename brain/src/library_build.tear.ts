// Stateful Tear model for offline Library FTS5 builders (buildGutenberg & buildWikipedia)
// and Library search/read integrity across duplicate book IDs, malformed JSONL lines,
// missing files, Unicode metadata, and repeated forced/unforced rebuilds.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { Library } from "./library.ts";
import { buildGutenberg, buildWikipedia } from "./library_build.ts";

interface ManifestRecord {
  id: number;
  title: string;
  author: string;
  body: string;
  token: string;
  path: string;
}

interface BookSpec {
  title: string;
  author: string;
  body: string;
  token: string;
  wrapperVariant: "THE" | "THIS";
}

interface WikiSpec {
  title: string;
  body: string;
  token: string;
  kind: "article" | "redirect" | "skip_ns" | "short_stub";
}

const BOOK_VARIANTS: readonly BookSpec[] = [
  {
    title: "Treasure Island",
    author: "Robert Louis Stevenson",
    body: "Fifteen sailors charted the cove beneath a lantern moon.",
    token: "chartcovelantern",
    wrapperVariant: "THE",
  },
  {
    title: "Les Misérables — Édition Complète",
    author: "Victor Hugo",
    body: "Candlesticks gleamed softly across the quiet stone courtyard.",
    token: "miserables",
    wrapperVariant: "THIS",
  },
  {
    title: "Über die Brücke am Zürichsee",
    author: "José García",
    body: "Alpine breezes drifted past wooden piers along the lakefront.",
    token: "zurichsee",
    wrapperVariant: "THE",
  },
  {
    title: "The Adventures of Pippa",
    author: "Charlotte Brontë",
    body: "Starlight flickered over mossy stones beside the old windmill.",
    token: "pippa",
    wrapperVariant: "THIS",
  },
  {
    title: "日本語の星物語",
    author: "Kenji Miyazawa",
    body: "Night trains glided softly across shimmering silver constellations.",
    token: "miyazawa",
    wrapperVariant: "THE",
  },
  {
    title: "Chronicles of Amber Harbor",
    author: "Jules Verne",
    body: "Brass compasses spun gently inside the wooden wheelhouse.",
    token: "amberharbor",
    wrapperVariant: "THIS",
  },
];

const WIKI_VARIANTS: readonly WikiSpec[] = [
  {
    title: "Badgers",
    body: "'''Badgers''' are nocturnal burrowing mammals living in woodland setts{{cite web|url=x}} and foraging for roots.",
    token: "badgers",
    kind: "article",
  },
  {
    title: "Café Culture in Zürich",
    body: "'''Café Culture''' thrived along cobblestone avenues with [[coffeehouse|historic coffeehouses]] and literary salons.",
    token: "coffeehouses",
    kind: "article",
  },
  {
    title: "RedirectBadger",
    body: "#REDIRECT [[Badgers]]",
    token: "redirectbadger",
    kind: "redirect",
  },
  {
    title: "Category:Nocturnal Mammals",
    body: "This category page has plenty of text and must always be ignored by the builder.",
    token: "nocturnal",
    kind: "skip_ns",
  },
  {
    title: "TinyStub",
    body: "Too short.",
    token: "tinystub",
    kind: "short_stub",
  },
];

const LICENSE_HEADER_MARKER = "TEAR_GUTENBERG_LICENSE_HEADER_MARKER";
const LICENSE_FOOTER_MARKER = "TEAR_GUTENBERG_LICENSE_FOOTER_MARKER";

function wrapGutenbergText(spec: BookSpec, revisionTag: string): string {
  return [
    `${LICENSE_HEADER_MARKER} — Project Gutenberg eBook header`,
    `*** START OF ${spec.wrapperVariant} PROJECT GUTENBERG EBOOK ${spec.title.toUpperCase()} ***`,
    `${spec.body} (${revisionTag})`,
    `*** END OF ${spec.wrapperVariant} PROJECT GUTENBERG EBOOK ${spec.title.toUpperCase()} ***`,
    `${LICENSE_FOOTER_MARKER} — End of Project Gutenberg license`,
  ].join("\n");
}

function writeWikiDump(dumpPath: string, pages: readonly WikiSpec[]): void {
  const xmlPages = pages.map((p) => {
    if (p.kind === "redirect") {
      return `<page><title>${p.title}</title><redirect title="Badgers"/><revision><text>${p.body}</text></revision></page>`;
    }
    return `<page><title>${p.title}</title><revision><text>${p.body}</text></revision></page>`;
  });
  writeFileSync(dumpPath, `<mediawiki>\n${xmlPages.join("\n")}\n</mediawiki>\n`, "utf8");
}

interface App {
  dir: string;
  booksDir: string;
  rawDir: string;
  manifestPath: string;
  wikiDumpPath: string;
  plantDuplicateFtsBug: boolean;
  fileSeq: number;
  manifestEntries: ManifestRecord[];
  wikiPages: WikiSpec[];
  builtBooksSnapshot: Map<number, ManifestRecord>;
  supersededTokens: Map<number, Set<string>>;
  builtWikiSnapshot: WikiSpec[];
  hasBuiltGutenberg: boolean;
  hasBuiltWiki: boolean;
  hasManifest: boolean;
  hasWikiDump: boolean;
  queryErrors: string[];
}

type Act =
  | { op: "append_book"; bookId: number; variantIdx: number }
  | { op: "append_malformed_jsonl"; kind: "garbage" | "zero_id" | "blank" }
  | { op: "append_missing_file"; bookId: number; emptyFile: boolean }
  | { op: "delete_book_file"; bookId: number }
  | { op: "build_gutenberg"; force: boolean }
  | { op: "append_wiki_page"; variantIdx: number }
  | { op: "build_wiki"; force: boolean }
  | { op: "query_library" };

interface Snap {
  hasManifest: boolean;
  hasWikiDump: boolean;
  hasBuiltGutenberg: boolean;
  hasBuiltWiki: boolean;
  liveFileIds: number[];
  gutenbergPragmaOk: boolean;
  gutenbergFtsOk: boolean;
  gutenbergViolations: string[];
  wikiPragmaOk: boolean;
  wikiFtsOk: boolean;
  wikiViolations: string[];
  leftoverArtifacts: string[];
  queryErrors: string[];
}

function computeExpectedBooks(entries: readonly ManifestRecord[]): Map<number, ManifestRecord> {
  const map = new Map<number, ManifestRecord>();
  for (const entry of entries) {
    if (entry.id === 0 || !existsSync(entry.path)) continue;
    // Empty files are skipped by buildGutenberg (fileSize === 0).
    if (entry.body === "") continue;
    map.set(entry.id, entry);
  }
  return map;
}

function verifyGutenbergDb(app: App): { pragmaOk: boolean; ftsOk: boolean; violations: string[] } {
  const dbPath = join(app.dir, "gutenberg.db");
  if (!existsSync(dbPath)) {
    return { pragmaOk: true, ftsOk: true, violations: [] };
  }
  const violations: string[] = [];
  let pragmaOk = false;
  let ftsOk = false;

  const db = new DatabaseSync(dbPath);
  try {
    const pragmaRows = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check?: string }>;
    pragmaOk = pragmaRows.length === 1 && pragmaRows[0]?.integrity_check === "ok";
    if (!pragmaOk) {
      violations.push(`PRAGMA integrity_check failed: ${JSON.stringify(pragmaRows)}`);
    }
    try {
      db.exec("INSERT INTO books_fts(books_fts) VALUES('integrity-check')");
      db.exec("INSERT INTO books_fts(books_fts, rank) VALUES('integrity-check', 1)");
      ftsOk = true;
    } catch (err) {
      violations.push(`books_fts integrity-check threw: ${err instanceof Error ? err.message : String(err)}`);
    }

    const rows = db.prepare("SELECT id, title, author, path FROM books ORDER BY id").all() as Array<{
      id: number | bigint;
      title: string;
      author: string;
      path: string;
    }>;
    const ftsCount = Number(
      (db.prepare("SELECT count(*) AS n FROM books_fts").get() as { n: number | bigint }).n,
    );
    const seenIds = new Set<number>();
    for (const row of rows) {
      const id = Number(row.id);
      if (seenIds.has(id)) {
        violations.push(`duplicate book rowid ${id}`);
      }
      seenIds.add(id);
    }
    if (ftsCount !== rows.length) {
      violations.push(`books_fts row count ${ftsCount} != books count ${rows.length}`);
    }
    if (rows.length !== app.builtBooksSnapshot.size) {
      violations.push(`books count ${rows.length} != expected ${app.builtBooksSnapshot.size}`);
    }
    for (const [id, expected] of app.builtBooksSnapshot) {
      const got = rows.find((r) => Number(r.id) === id);
      if (got === undefined) {
        violations.push(`missing expected book id=${id} (${expected.title})`);
      } else if (got.title !== expected.title || got.author !== expected.author) {
        violations.push(
          `book id=${id} mismatch: got (${got.title}, ${got.author}), want (${expected.title}, ${expected.author})`,
        );
      }
    }
  } finally {
    db.close();
  }

  if (!pragmaOk || !ftsOk) {
    return { pragmaOk, ftsOk, violations };
  }

  const lib = new Library(app.dir);
  try {
    const liveTokens = new Set([...app.builtBooksSnapshot.values()].map((b) => b.token));
    for (const [id, expected] of app.builtBooksSnapshot) {
      if (!existsSync(expected.path)) continue;
      try {
        const read = lib.read("gutenberg", String(id), 0);
        if (read.title !== expected.title) {
          violations.push(`Library.read(${id}) title="${read.title}", want "${expected.title}"`);
        }
        if (!read.text.includes(expected.body)) {
          violations.push(`Library.read(${id}) missing expected body text`);
        }
        if (
          read.text.includes(LICENSE_HEADER_MARKER) ||
          read.text.includes(LICENSE_FOOTER_MARKER) ||
          read.text.includes("PROJECT GUTENBERG EBOOK")
        ) {
          violations.push(`Library.read(${id}) leaked license wrapper`);
        }
      } catch (err) {
        violations.push(`Library.read(${id}) threw: ${err instanceof Error ? err.message : String(err)}`);
      }

      try {
        const search = lib.search(expected.token, { source: "gutenberg", limit: 20 });
        if (!search.hits.some((h) => h.ref === String(id))) {
          violations.push(`Library.search(${expected.token}) missed book id=${id} (${expected.title})`);
        }
      } catch (err) {
        violations.push(`Library.search(${expected.token}) threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Ensure superseded duplicate-ID tokens are never returned for an overwritten book.
    for (const [id, oldTokens] of app.supersededTokens) {
      for (const staleToken of oldTokens) {
        if (liveTokens.has(staleToken)) continue;
        try {
          const stale = lib.search(staleToken, { source: "gutenberg", limit: 10 });
          if (stale.hits.some((h) => h.ref === String(id))) {
            violations.push(`stale superseded token "${staleToken}" still matched book id=${id}`);
          }
        } catch (err) {
          violations.push(`Library.search(stale:${staleToken}) threw: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  } finally {
    lib.close();
  }

  return { pragmaOk, ftsOk, violations };
}

function verifyWikiDb(app: App): { pragmaOk: boolean; ftsOk: boolean; violations: string[] } {
  const dbPath = join(app.dir, "simple.db");
  if (!existsSync(dbPath)) {
    return { pragmaOk: true, ftsOk: true, violations: [] };
  }
  const violations: string[] = [];
  let pragmaOk = false;
  let ftsOk = false;

  const db = new DatabaseSync(dbPath);
  try {
    const pragmaRows = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check?: string }>;
    pragmaOk = pragmaRows.length === 1 && pragmaRows[0]?.integrity_check === "ok";
    if (!pragmaOk) {
      violations.push(`simple PRAGMA integrity_check failed: ${JSON.stringify(pragmaRows)}`);
    }
    try {
      db.exec("INSERT INTO pages_fts(pages_fts) VALUES('integrity-check')");
      db.exec("INSERT INTO pages_fts(pages_fts, rank) VALUES('integrity-check', 1)");
      ftsOk = true;
    } catch (err) {
      violations.push(`pages_fts integrity-check threw: ${err instanceof Error ? err.message : String(err)}`);
    }

    const rows = db.prepare("SELECT id, title, text FROM pages").all() as Array<{
      id: number | bigint;
      title: string;
      text: string;
    }>;
    const ftsCount = Number(
      (db.prepare("SELECT count(*) AS n FROM pages_fts").get() as { n: number | bigint }).n,
    );
    if (ftsCount !== rows.length) {
      violations.push(`pages_fts count ${ftsCount} != pages count ${rows.length}`);
    }
    const expectedValid = app.builtWikiSnapshot.filter((p) => p.kind === "article");
    if (rows.length !== expectedValid.length) {
      violations.push(`pages count ${rows.length} != expected ${expectedValid.length}`);
    }
    for (const row of rows) {
      if (row.title.startsWith("Category:") || row.title === "RedirectBadger" || row.title === "TinyStub") {
        violations.push(`filtered wiki page leaked into index: ${row.title}`);
      }
    }
  } finally {
    db.close();
  }

  return { pragmaOk, ftsOk, violations };
}

const libraryBuildHost = host<App, Act, Record<string, unknown>, Snap>({
  open: (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), "lark-tear-libbuild-"));
    const booksDir = join(dir, "books");
    const rawDir = join(dir, "raw");
    mkdirSync(booksDir, { recursive: true });
    mkdirSync(rawDir, { recursive: true });
    return {
      dir,
      booksDir,
      rawDir,
      manifestPath: join(rawDir, "gutenberg.jsonl"),
      wikiDumpPath: join(rawDir, "simple.xml"),
      plantDuplicateFtsBug: ctx.bug === "corrupt-fts-on-dup",
      fileSeq: 0,
      manifestEntries: [],
      wikiPages: [],
      builtBooksSnapshot: new Map(),
      supersededTokens: new Map(),
      builtWikiSnapshot: [],
      hasBuiltGutenberg: false,
      hasBuiltWiki: false,
      hasManifest: false,
      hasWikiDump: false,
      queryErrors: [],
    };
  },
  act: async (app, a) => {
    switch (a.op) {
      case "append_book": {
        const spec = BOOK_VARIANTS[a.variantIdx % BOOK_VARIANTS.length]!;
        const seq = ++app.fileSeq;
        const uniqueToken = `${spec.token}${seq}`;
        const titleWithTag = `${spec.title} ${uniqueToken}`;
        const filePath = join(app.booksDir, `book-${a.bookId}-r${seq}.txt`);
        writeFileSync(filePath, wrapGutenbergText(spec, `rev${seq}`), "utf8");
        const rec = {
          id: a.bookId,
          title: titleWithTag,
          author: spec.author,
          path: filePath,
          sha256: `sha-${seq}`,
        };
        appendFileSync(app.manifestPath, `${JSON.stringify(rec)}\n`, "utf8");
        app.hasManifest = true;

        const prev = computeExpectedBooks(app.manifestEntries).get(a.bookId);
        if (prev !== undefined && prev.token !== uniqueToken) {
          let set = app.supersededTokens.get(a.bookId);
          if (set === undefined) {
            set = new Set();
            app.supersededTokens.set(a.bookId, set);
          }
          set.add(prev.token);
        }
        app.manifestEntries.push({
          id: a.bookId,
          title: titleWithTag,
          author: spec.author,
          body: `${spec.body} (rev${seq})`,
          token: uniqueToken,
          path: filePath,
        });
        return { ok: true, id: a.bookId, token: uniqueToken };
      }

      case "append_malformed_jsonl": {
        let line: string;
        if (a.kind === "garbage") {
          line = "{not valid json :::\n";
        } else if (a.kind === "zero_id") {
          line = `${JSON.stringify({ id: 0, title: "Zero ID Book", author: "Nobody", path: "/nonexistent", sha256: "" })}\n`;
        } else {
          line = "   \n\n";
        }
        appendFileSync(app.manifestPath, line, "utf8");
        app.hasManifest = true;
        return { ok: true };
      }

      case "append_missing_file": {
        const seq = ++app.fileSeq;
        const path = a.emptyFile
          ? join(app.booksDir, `empty-${a.bookId}-r${seq}.txt`)
          : join(app.booksDir, `missing-${a.bookId}-r${seq}.txt`);
        if (a.emptyFile) {
          writeFileSync(path, "", "utf8");
        }
        const rec = {
          id: a.bookId,
          title: `Missing Book ${seq}`,
          author: "Ghost Author",
          path,
          sha256: "0000",
        };
        appendFileSync(app.manifestPath, `${JSON.stringify(rec)}\n`, "utf8");
        app.hasManifest = true;
        app.manifestEntries.push({
          id: a.bookId,
          title: rec.title,
          author: rec.author,
          body: "",
          token: `ghost${seq}`,
          path,
        });
        return { ok: true };
      }

      case "delete_book_file": {
        let removed = false;
        for (const entry of app.manifestEntries) {
          if (entry.id === a.bookId && existsSync(entry.path)) {
            rmSync(entry.path, { force: true });
            removed = true;
          }
        }
        return { removed };
      }

      case "build_gutenberg": {
        const existedBefore = existsSync(join(app.dir, "gutenberg.db"));
        const built = await buildGutenberg(app.dir, { force: a.force, log: () => undefined });
        if (built) {
          app.hasBuiltGutenberg = true;
          app.builtBooksSnapshot = computeExpectedBooks(app.manifestEntries);
          if (app.plantDuplicateFtsBug && app.supersededTokens.size > 0) {
            // Simulates pre-fix duplicate external-content FTS5 insertion on duplicate book IDs.
            const db = new DatabaseSync(join(app.dir, "gutenberg.db"));
            try {
              const dupId = [...app.supersededTokens.keys()][0]!;
              db.prepare("INSERT INTO books_fts(rowid,title,author) VALUES(?,?,?)").run(
                dupId,
                "Stale Corrupt Title",
                "Ghost",
              );
            } finally {
              db.close();
            }
          }
        }
        return { built, existedBefore, force: a.force };
      }

      case "append_wiki_page": {
        const spec = WIKI_VARIANTS[a.variantIdx % WIKI_VARIANTS.length]!;
        const seq = ++app.fileSeq;
        const page: WikiSpec =
          spec.kind === "article"
            ? { ...spec, title: `${spec.title} ${seq}` }
            : spec;
        app.wikiPages.push(page);
        writeWikiDump(app.wikiDumpPath, app.wikiPages);
        app.hasWikiDump = true;
        return { ok: true, title: page.title };
      }

      case "build_wiki": {
        const existedBefore = existsSync(join(app.dir, "simple.db"));
        const built = await buildWikipedia(app.dir, "simple", {
          dumpPath: app.wikiDumpPath,
          force: a.force,
          log: () => undefined,
        });
        if (built) {
          app.hasBuiltWiki = true;
          app.builtWikiSnapshot = [...app.wikiPages];
        }
        return { built, existedBefore, force: a.force };
      }

      case "query_library": {
        const lib = new Library(app.dir);
        try {
          const stats = lib.stats();
          if (app.hasBuiltGutenberg && stats.gutenberg.total !== app.builtBooksSnapshot.size) {
            app.queryErrors.push(
              `stats.gutenberg.total=${stats.gutenberg.total}, want ${app.builtBooksSnapshot.size}`,
            );
          }
          const validWikiCount = app.builtWikiSnapshot.filter((p) => p.kind === "article").length;
          if (app.hasBuiltWiki && stats.simple.total !== validWikiCount) {
            app.queryErrors.push(`stats.simple.total=${stats.simple.total}, want ${validWikiCount}`);
          }
          lib.search("badgers", { source: "auto", limit: 6 });
          lib.list("auto", 20);
          if (app.hasBuiltWiki && validWikiCount > 0) {
            const rnd = lib.random({ source: "simple", rng: () => 0.25 });
            if (rnd.text.length === 0) {
              app.queryErrors.push("random(simple) returned empty text");
            }
          }
          return { ok: true, gutenbergTotal: stats.gutenberg.total, simpleTotal: stats.simple.total };
        } finally {
          lib.close();
        }
      }
    }
  },
  observe: (app) => {
    const gut = verifyGutenbergDb(app);
    const wiki = verifyWikiDb(app);
    const leftoverArtifacts = readdirSync(app.dir).filter(
      (f) => f.endsWith(".building") || f.endsWith(".build.lock"),
    );
    const liveFileIds = [...computeExpectedBooks(app.manifestEntries).keys()];
    return {
      hasManifest: app.hasManifest,
      hasWikiDump: app.hasWikiDump,
      hasBuiltGutenberg: app.hasBuiltGutenberg,
      hasBuiltWiki: app.hasBuiltWiki,
      liveFileIds,
      gutenbergPragmaOk: gut.pragmaOk,
      gutenbergFtsOk: gut.ftsOk,
      gutenbergViolations: gut.violations,
      wikiPragmaOk: wiki.pragmaOk,
      wikiFtsOk: wiki.ftsOk,
      wikiViolations: wiki.violations,
      leftoverArtifacts,
      queryErrors: [...app.queryErrors],
    };
  },
  close: (app) => {
    rmSync(app.dir, { recursive: true, force: true });
  },
});

export default test<Act, Record<string, never>, { lib: typeof libraryBuildHost }>({
  id: "library-build-fts5",
  bug: "corrupt-fts-on-dup",
  maxSteps: 12,
  hosts: { lib: libraryBuildHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.lib;
    const out: Choice<Act>[] = [
      // Small bookId domain (1..4) maximizes duplicate book ID collisions and updates.
      choice<Act>({ op: "append_book", bookId: 1, variantIdx: 0 }, 2),
      choice<Act>({ op: "append_book", bookId: 1, variantIdx: 1 }, 2),
      choice<Act>({ op: "append_book", bookId: 2, variantIdx: 2 }, 2),
      choice<Act>({ op: "append_book", bookId: 2, variantIdx: 3 }, 2),
      choice<Act>({ op: "append_book", bookId: 3, variantIdx: 4 }, 2),
      choice<Act>({ op: "append_book", bookId: 4, variantIdx: 5 }, 1),
      choice<Act>({ op: "append_malformed_jsonl", kind: "garbage" }, 2),
      choice<Act>({ op: "append_malformed_jsonl", kind: "zero_id" }, 1),
      choice<Act>({ op: "append_malformed_jsonl", kind: "blank" }, 1),
      choice<Act>({ op: "append_missing_file", bookId: 1, emptyFile: false }, 1),
      choice<Act>({ op: "append_missing_file", bookId: 3, emptyFile: true }, 1),
      choice<Act>({ op: "append_missing_file", bookId: 5, emptyFile: false }, 1),
      choice<Act>({ op: "append_wiki_page", variantIdx: 0 }, 2),
      choice<Act>({ op: "append_wiki_page", variantIdx: 1 }, 2),
      choice<Act>({ op: "append_wiki_page", variantIdx: 2 }, 1),
      choice<Act>({ op: "append_wiki_page", variantIdx: 3 }, 1),
      choice<Act>({ op: "append_wiki_page", variantIdx: 4 }, 1),
    ];
    if (snap.hasManifest) {
      out.push(choice<Act>({ op: "build_gutenberg", force: true }, 4));
      out.push(choice<Act>({ op: "build_gutenberg", force: false }, 2));
    }
    if (snap.hasWikiDump) {
      out.push(choice<Act>({ op: "build_wiki", force: true }, 3));
      out.push(choice<Act>({ op: "build_wiki", force: false }, 1));
    }
    if (snap.liveFileIds.length > 0) {
      out.push(choice<Act>({ op: "delete_book_file", bookId: snap.liveFileIds[0]! }, 1));
    }
    if (snap.hasBuiltGutenberg || snap.hasBuiltWiki) {
      out.push(choice<Act>({ op: "query_library" }, 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.lib.send(a);
  },
  reply(_w, sent, reply) {
    const r = reply as Record<string, unknown>;
    if (sent.action.op === "build_gutenberg" || sent.action.op === "build_wiki") {
      if (r.existedBefore === true && r.force === false) {
        expect(r.built, "unforced-rebuild-skips-existing").toEqual(false);
      } else {
        expect(r.built, "forced-or-initial-build-succeeds").toEqual(true);
      }
    }
  },
  check(w) {
    const snap = w.snapshots.lib;
    assert(snap.gutenbergPragmaOk, "gutenberg-pragma-integrity-ok", snap.gutenbergViolations.join("; "));
    assert(snap.gutenbergFtsOk, "gutenberg-fts5-integrity-ok", snap.gutenbergViolations.join("; "));
    assert(
      snap.gutenbergViolations.length === 0,
      "gutenberg-dedup-search-and-read-exact",
      snap.gutenbergViolations.join("; "),
    );
    assert(snap.wikiPragmaOk, "wiki-pragma-integrity-ok", snap.wikiViolations.join("; "));
    assert(snap.wikiFtsOk, "wiki-fts5-integrity-ok", snap.wikiViolations.join("; "));
    assert(snap.wikiViolations.length === 0, "wiki-filter-and-fts5-exact", snap.wikiViolations.join("; "));
    expect(snap.leftoverArtifacts, "no-leftover-build-locks-or-tmp").toEqual([]);
    assert(snap.queryErrors.length === 0, "library-queries-consistent", snap.queryErrors.join("; "));
  },
});
