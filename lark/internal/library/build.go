package library

import (
	"bufio"
	"bytes"
	"compress/bzip2"
	"context"
	"database/sql"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// libraryBuildLock acquires the per-pack build lock. A nil release means the
// lock is held elsewhere and the caller should leave the build alone.
func libraryBuildLock(dbPath string) (release func(), err error) {
	file, err := os.OpenFile(dbPath+".build.lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		file.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, nil
		}
		return nil, err
	}
	return func() {
		_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
		_ = file.Close()
	}, nil
}

// reclaimWikiDump removes the dump and any resumable pieces. Callers must hold
// or verify the build lock first.
func reclaimWikiDump(dump string) int64 {
	var reclaimed int64
	segments, _ := filepath.Glob(dump + ".seg*")
	for _, path := range append([]string{dump, dump + ".part", dump + ".lock"}, segments...) {
		size := fileSize(path)
		if os.Remove(path) == nil {
			reclaimed += size
		}
	}
	return reclaimed
}

type indexSpec struct {
	name      string
	cacheSize int
	schema    []string
	ftsTable  string
	populate  func(db *sql.DB) (meta map[string]string, summary string, err error)
}

func buildSQLiteIndex(ctx context.Context, dir string, force bool, out io.Writer, spec indexSpec) (bool, error) {
	dbPath := filepath.Join(dir, sources[spec.name])
	if _, err := os.Stat(dbPath); err == nil && !force {
		libraryLog(out, "%s: index exists", spec.name)
		return false, nil
	}
	release, err := libraryBuildLock(dbPath)
	if err != nil || release == nil {
		if err == nil {
			libraryLog(out, "%s: another index build is already running", spec.name)
		}
		return false, err
	}
	defer release()
	tmp := dbPath + ".building"
	_ = os.Remove(tmp)
	dsn := fmt.Sprintf("%s?_journal_mode=OFF&_synchronous=OFF&_busy_timeout=5000&_cache_size=%d", tmp, spec.cacheSize)
	db, err := sql.Open("lark-sqlite3", dsn)
	if err != nil {
		return false, err
	}
	db.SetMaxOpenConns(1)
	renamed := false
	defer func() {
		db.Close()
		if !renamed {
			_ = os.Remove(tmp)
		}
	}()
	for _, stmt := range spec.schema {
		if _, err := db.Exec(stmt); err != nil {
			return false, err
		}
	}
	meta, summary, err := spec.populate(db)
	if err != nil {
		return false, err
	}
	libraryLog(out, "%s: optimizing FTS index", spec.name)
	if _, err := db.ExecContext(ctx, fmt.Sprintf("INSERT INTO %s(%s) VALUES('optimize')", spec.ftsTable, spec.ftsTable)); err != nil {
		return false, err
	}
	for key, value := range meta {
		if _, err := db.Exec(`INSERT INTO meta(key,value) VALUES(?,?)`, key, value); err != nil {
			return false, err
		}
	}
	if err := db.Close(); err != nil {
		return false, err
	}
	if err := os.Rename(tmp, dbPath); err != nil {
		return false, err
	}
	renamed = true
	libraryLog(out, "%s: %s (%s)", spec.name, summary, humanBytes(fileSize(dbPath)))
	return true, nil
}

// buildWikipedia streams the dump through bzip2 and a wiki-markup cleaner,
// writing both the content table and its FTS5 shadow table.
func buildWikipedia(ctx context.Context, dir, wiki string, force bool, out io.Writer) error {
	dump := filepath.Join(dir, "raw", wikiDumpName(wiki))
	if _, err := os.Stat(dump); err != nil {
		return fmt.Errorf("%s: dump missing (%w)", wiki, err)
	}
	built, err := buildSQLiteIndex(ctx, dir, force, out, indexSpec{
		name: wiki, cacheSize: -1000000, ftsTable: "pages_fts",
		schema: []string{
			`PRAGMA temp_store=MEMORY`,
			`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
			`CREATE TABLE pages (id INTEGER PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL)`,
			`CREATE INDEX pages_title_nocase ON pages(title COLLATE NOCASE)`,
			`CREATE VIRTUAL TABLE pages_fts USING fts5(title, text, content='pages', content_rowid='id', tokenize='porter unicode61')`,
		},
		populate: func(db *sql.DB) (map[string]string, string, error) {
			start := time.Now()
			count, err := ingestWikiDump(ctx, dump, db, out)
			if err != nil {
				return nil, "", err
			}
			return map[string]string{
				"source": wiki, "pages": strconv.Itoa(count), "built_at": time.Now().UTC().Format(time.RFC3339),
				"dump": filepath.Base(dump), "dump_sha1": fileHash(dump, "sha1"),
				"build_seconds": strconv.Itoa(int(time.Since(start).Seconds())),
			}, fmt.Sprintf("%d pages indexed in %s", count, time.Since(start).Round(time.Second)), nil
		},
	})
	if err != nil {
		return err
	}
	if built {
		if reclaimed := reclaimWikiDump(dump); reclaimed > 0 {
			libraryLog(out, "%s: removed the downloaded dump after indexing (%s reclaimed)", wiki, humanBytes(reclaimed))
		}
	}
	return nil
}

func skipWikiTitle(title string) bool {
	lower := strings.ToLower(strings.TrimSpace(title))
	for _, prefix := range []string{"category:", "template:", "wikipedia:", "file:", "portal:",
		"help:", "talk:", "user:", "mediawiki:", "draft:", "module:", "book:", "timedtext:"} {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

type wikiDumpPage struct {
	Title    string    `xml:"title"`
	Redirect *struct{} `xml:"redirect"`
	Revision struct {
		Text string `xml:"text"`
	} `xml:"revision"`
}

func openBzip2(ctx context.Context, path string) (r io.Reader, finish func() error, cleanup func(), err error) {
	if _, err := exec.LookPath("bzip2"); err == nil {
		var stderr bytes.Buffer
		cmd := exec.CommandContext(ctx, "bzip2", "-dc", path)
		cmd.Stderr = &stderr
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			return nil, nil, nil, err
		}
		if err := cmd.Start(); err != nil {
			return nil, nil, nil, err
		}
		waited := false
		finish = func() error {
			waited = true
			if err := cmd.Wait(); err != nil {
				if msg := strings.TrimSpace(stderr.String()); msg != "" {
					return fmt.Errorf("bzip2: %w (%s)", err, msg)
				}
				return fmt.Errorf("bzip2: %w", err)
			}
			return nil
		}
		cleanup = func() {
			if !waited {
				_ = cmd.Process.Kill()
				_ = cmd.Wait()
			}
		}
		return stdout, finish, cleanup, nil
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, nil, nil, err
	}
	return bzip2.NewReader(file), func() error { return nil }, func() { file.Close() }, nil
}

func ingestWikiDump(ctx context.Context, dump string, db *sql.DB, out io.Writer) (int, error) {
	reader, finish, cleanup, err := openBzip2(ctx, dump)
	if err != nil {
		return 0, err
	}
	defer cleanup()
	dec := xml.NewDecoder(bufio.NewReaderSize(reader, 1<<20))
	dec.Strict = false

	var tx *sql.Tx
	var insertPage, insertFTS *sql.Stmt
	begin := func() error {
		var err error
		if tx, err = db.Begin(); err != nil {
			return err
		}
		if insertPage, err = tx.Prepare(`INSERT INTO pages(id,title,text) VALUES(?,?,?)`); err != nil {
			return err
		}
		insertFTS, err = tx.Prepare(`INSERT INTO pages_fts(rowid,title,text) VALUES(?,?,?)`)
		return err
	}
	defer func() {
		if tx != nil {
			tx.Rollback()
		}
	}()
	if err := begin(); err != nil {
		return 0, err
	}
	count, id, batch := 0, int64(0), 0
	last := time.Now()
	for {
		if ctx.Err() != nil {
			return count, ctx.Err()
		}
		token, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return count, fmt.Errorf("xml: %w", err)
		}
		se, ok := token.(xml.StartElement)
		if !ok || se.Name.Local != "page" {
			continue
		}
		var page wikiDumpPage
		if err := dec.DecodeElement(&page, &se); err != nil {
			return count, err
		}
		if page.Redirect != nil || skipWikiTitle(page.Title) {
			continue
		}
		text := wikiPlainText(page.Revision.Text)
		if len(text) < 24 {
			continue
		}
		if len(text) > maxText {
			text = strings.ToValidUTF8(text[:maxText], "")
		}
		id++
		if _, err := insertPage.Exec(id, page.Title, text); err != nil {
			return count, err
		}
		if _, err := insertFTS.Exec(id, page.Title, text); err != nil {
			return count, err
		}
		count++
		if batch++; batch >= 2000 {
			if err := tx.Commit(); err != nil {
				return count, err
			}
			if err := begin(); err != nil {
				return count, err
			}
			batch = 0
		}
		if time.Since(last) >= 15*time.Second {
			last = time.Now()
			libraryLog(out, "indexed %d pages", count)
		}
	}
	if err := finish(); err != nil {
		return count, err
	}
	if err := tx.Commit(); err != nil {
		return count, err
	}
	tx = nil
	return count, nil
}

func buildGutenberg(ctx context.Context, dir string, force bool, out io.Writer) error {
	_, err := buildSQLiteIndex(ctx, dir, force, out, indexSpec{
		name: "gutenberg", cacheSize: -64000, ftsTable: "books_fts",
		schema: []string{
			`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
			`CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL)`,
			`CREATE VIRTUAL TABLE books_fts USING fts5(title, author, content='books', content_rowid='id', tokenize='porter unicode61')`,
		},
		populate: func(db *sql.DB) (map[string]string, string, error) {
			raw, err := os.ReadFile(filepath.Join(dir, "raw", "gutenberg.jsonl"))
			if err != nil {
				return nil, "", err
			}
			tx, err := db.Begin()
			if err != nil {
				return nil, "", err
			}
			defer tx.Rollback()
			insert, err := tx.Prepare(`INSERT OR REPLACE INTO books(id,title,author,path,sha256) VALUES(?,?,?,?,?)`)
			if err != nil {
				return nil, "", err
			}
			fts, err := tx.Prepare(`INSERT OR REPLACE INTO books_fts(rowid,title,author) VALUES(?,?,?)`)
			if err != nil {
				return nil, "", err
			}
			count := 0
			for _, line := range strings.Split(string(raw), "\n") {
				var rec gutenbergRecord
				if json.Unmarshal([]byte(line), &rec) != nil || rec.ID == 0 || fileSize(rec.Path) == 0 {
					continue
				}
				if _, err := insert.Exec(rec.ID, rec.Title, rec.Author, rec.Path, rec.SHA256); err != nil {
					return nil, "", err
				}
				if _, err := fts.Exec(rec.ID, rec.Title, rec.Author); err != nil {
					return nil, "", err
				}
				count++
			}
			if err := tx.Commit(); err != nil {
				return nil, "", err
			}
			return map[string]string{
				"source": "gutenberg", "books": strconv.Itoa(count), "built_at": time.Now().UTC().Format(time.RFC3339),
			}, fmt.Sprintf("%d books indexed", count), nil
		},
	})
	return err
}
