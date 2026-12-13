package library

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestDownloadSegmentGuardsZeroByte206AndRetries(t *testing.T) {
	oldBackoff := segmentRetryBackoff
	segmentRetryBackoff = time.Millisecond
	t.Cleanup(func() { segmentRetryBackoff = oldBackoff })

	// Always returning 206 with 0 bytes must fail instead of looping forever.
	var emptyCalls atomic.Int32
	emptySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		emptyCalls.Add(1)
		w.WriteHeader(http.StatusPartialContent)
	}))
	defer emptySrv.Close()

	var written atomic.Int64
	segPath := filepath.Join(t.TempDir(), "seg0")
	err := fetchRange(context.Background(), emptySrv.Client(), emptySrv.URL, segPath, rangeOpts{
		start: 0, end: 99, maxRetries: 8, require206: true,
		onBytes: func(_, n, _ int64) { written.Add(n) },
	})
	if err == nil {
		t.Fatal("fetchRange succeeded on 0-byte 206 responses")
	}
	if calls := emptyCalls.Load(); calls < 2 || calls > 10 {
		t.Fatalf("unexpected retry count on 0-byte 206: %d", calls)
	}

	// Transient 503 then valid 206 must retry and succeed.
	payload := bytes.Repeat([]byte("0123456789"), 10)
	var transientCalls atomic.Int32
	flakySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if transientCalls.Add(1) <= 2 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(payload)
	}))
	defer flakySrv.Close()

	seg2 := filepath.Join(t.TempDir(), "seg1")
	written.Store(0)
	if err := fetchRange(context.Background(), flakySrv.Client(), flakySrv.URL, seg2, rangeOpts{
		start: 0, end: int64(len(payload) - 1), maxRetries: 8, require206: true,
		onBytes: func(_, n, _ int64) { written.Add(n) },
	}); err != nil {
		t.Fatalf("fetchRange transient retry failed: %v", err)
	}
	got, err := os.ReadFile(seg2)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("segment content mismatch: got %d bytes", len(got))
	}
}

func TestLoadGutenbergCatalogBoundsCheck(t *testing.T) {
	writeCatalog := func(t *testing.T, csvData string) string {
		t.Helper()
		dir := t.TempDir()
		rawDir := filepath.Join(dir, "raw")
		if err := os.MkdirAll(rawDir, 0o700); err != nil {
			t.Fatal(err)
		}
		f, err := os.Create(filepath.Join(rawDir, "pg_catalog.csv.gz"))
		if err != nil {
			t.Fatal(err)
		}
		gz := gzip.NewWriter(f)
		if _, err := gz.Write([]byte(csvData)); err != nil {
			t.Fatal(err)
		}
		if err := gz.Close(); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	// Missing required columns returns error instead of panicking or misindexing.
	dirMissing := writeCatalog(t, "Foo,Bar\n1,2\n")
	if _, err := loadGutenbergCatalog(context.Background(), dirMissing, bytes.NewBuffer(nil)); err == nil {
		t.Fatal("expected error for missing required columns")
	}

	// Short rows and missing optional Authors column must not panic.
	dirShort := writeCatalog(t, "Text#,Type,Language,Title\n1,Text,en,Alice\n2,Audio,en,Skip\n3,Text,fr,Bonjour\n")
	cat, err := loadGutenbergCatalog(context.Background(), dirShort, bytes.NewBuffer(nil))
	if err != nil {
		t.Fatalf("loadGutenbergCatalog: %v", err)
	}
	if len(cat) != 1 || cat[1].title != "Alice" {
		t.Fatalf("catalog = %+v, want only id=1 Alice", cat)
	}
}

func TestIngestWikiDumpDetectsCorruptBzip2(t *testing.T) {
	if _, err := exec.LookPath("bzip2"); err != nil {
		t.Skip("bzip2 not installed")
	}
	dir := t.TempDir()
	dump := filepath.Join(dir, "corrupt.xml.bz2")
	if err := os.WriteFile(dump, []byte("not valid bzip2 data at all"), 0o600); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("lark-sqlite3", filepath.Join(dir, "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, stmt := range []string{
		`CREATE TABLE pages (id INTEGER PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL)`,
		`CREATE TABLE pages_fts (rowid INTEGER PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL)`,
	} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := ingestWikiDump(context.Background(), dump, db, bytes.NewBuffer(nil)); err == nil {
		t.Fatal("ingestWikiDump silently succeeded on corrupt bzip2 input")
	}
}
