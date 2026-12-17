package audio

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func writeCredDB(t *testing.T, path string, rows []struct {
	integration string
	active      int
	value       any
}) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`
		CREATE TABLE IF NOT EXISTS credential (
			id TEXT PRIMARY KEY,
			integration_id TEXT NOT NULL,
			active INTEGER NOT NULL,
			value TEXT NOT NULL
		);
		DELETE FROM credential;
	`); err != nil {
		t.Fatal(err)
	}
	for i, r := range rows {
		raw, err := json.Marshal(r.value)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(
			`INSERT INTO credential (id, integration_id, active, value) VALUES (?, ?, ?, ?)`,
			string(rune('a'+i)), r.integration, r.active, string(raw),
		); err != nil {
			t.Fatal(err)
		}
	}
}

func TestConsoleAuthEnvKeyPrecedenceAndHeaders(t *testing.T) {
	t.Setenv("OPENCODE_API_KEY", "env-test-key")
	t.Setenv("LARK_CONSOLE_BASE_URL", "")

	dbPath := filepath.Join(t.TempDir(), "opencode.db")
	writeCredDB(t, dbPath, []struct {
		integration string
		active      int
		value       any
	}{
		{
			integration: "opencode",
			active:      1,
			value: map[string]any{
				"type":     "oauth",
				"access":   "sqlite-token",
				"expires":  time.Now().Add(time.Hour).UnixMilli(),
				"metadata": map[string]any{"orgID": "org-should-not-send"},
			},
		},
	})

	var gotAuth, gotOrg, gotUA string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotOrg = r.Header.Get("x-opencode-org-id")
		gotUA = r.Header.Get("User-Agent")
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	auth := NewConsoleAuth(ConsoleAuthConfig{
		BaseURL: srv.URL,
		DBPaths: []string{dbPath},
	})
	defer auth.Close()

	if err := auth.Ready(); err != nil {
		t.Fatalf("Ready() = %v, want nil", err)
	}
	resp, err := auth.doWithAuth(context.Background(), func(baseURL string) (*http.Request, error) {
		return http.NewRequest(http.MethodGet, baseURL+"/ping", nil)
	})
	if err != nil {
		t.Fatalf("doWithAuth: %v", err)
	}
	resp.Body.Close()

	if gotAuth != "Bearer env-test-key" {
		t.Fatalf("Authorization = %q, want Bearer env-test-key", gotAuth)
	}
	if gotOrg != "" {
		t.Fatalf("x-opencode-org-id = %q, want empty for API key", gotOrg)
	}
	if gotUA != consoleUserAgent {
		t.Fatalf("User-Agent = %q, want %q", gotUA, consoleUserAgent)
	}
}

func TestConsoleAuthSQLiteSelectionAndRefresh(t *testing.T) {
	t.Setenv("OPENCODE_API_KEY", "")
	t.Setenv("LARK_CONSOLE_BASE_URL", "")

	now := time.Unix(1_760_000_000, 0)
	dir := filepath.Join(t.TempDir(), "with spaces")
	brainDB := filepath.Join(dir, "lark-brain.db")
	userDB := filepath.Join(dir, "opencode.db")

	// brainDB has an older active token plus an inactive newer token and another provider.
	writeCredDB(t, brainDB, []struct {
		integration string
		active      int
		value       any
	}{
		{
			integration: "opencode",
			active:      1,
			value: map[string]any{
				"type":     "oauth",
				"access":   "older-token",
				"expires":  now.Add(10 * time.Minute).UnixMilli(),
				"metadata": map[string]any{"orgID": "org-old"},
			},
		},
		{
			integration: "opencode",
			active:      0,
			value: map[string]any{
				"type":     "oauth",
				"access":   "inactive-token",
				"expires":  now.Add(2 * time.Hour).UnixMilli(),
				"metadata": map[string]any{"orgID": "org-inactive"},
			},
		},
		{
			integration: "other-provider",
			active:      1,
			value: map[string]any{
				"type":     "oauth",
				"access":   "other-token",
				"expires":  now.Add(3 * time.Hour).UnixMilli(),
				"metadata": map[string]any{"orgID": "org-other"},
			},
		},
	})
	// userDB has a fresher non-expired token.
	writeCredDB(t, userDB, []struct {
		integration string
		active      int
		value       any
	}{
		{
			integration: "opencode",
			active:      1,
			value: map[string]any{
				"type":     "oauth",
				"access":   "fresher-token",
				"expires":  now.Add(30 * time.Minute).UnixMilli(),
				"metadata": map[string]any{"orgID": "org-fresh"},
			},
		},
	})

	var gotAuth, gotOrg, gotUA string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotOrg = r.Header.Get("x-opencode-org-id")
		gotUA = r.Header.Get("User-Agent")
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	auth := NewConsoleAuth(ConsoleAuthConfig{
		BaseURL: srv.URL,
		DBPaths: []string{brainDB, userDB},
		Now:     func() time.Time { return now },
	})
	defer auth.Close()

	if err := auth.Ready(); err != nil {
		t.Fatalf("Ready() = %v", err)
	}
	resp, err := auth.doWithAuth(context.Background(), func(baseURL string) (*http.Request, error) {
		return http.NewRequest(http.MethodGet, baseURL+"/ping", nil)
	})
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if gotAuth != "Bearer fresher-token" || gotOrg != "org-fresh" || gotUA != consoleUserAgent {
		t.Fatalf("headers = (%q, %q, %q)", gotAuth, gotOrg, gotUA)
	}

	// Update DB and advance clock within 2 min of expiry -> auto-reloads cleanly.
	writeCredDB(t, brainDB, []struct {
		integration string
		active      int
		value       any
	}{
		{
			integration: "opencode",
			active:      1,
			value: map[string]any{
				"type":     "oauth",
				"access":   "renewed-token",
				"expires":  now.Add(90 * time.Minute).UnixMilli(),
				"metadata": map[string]any{"orgID": "org-renewed"},
			},
		},
	})
	now = now.Add(29 * time.Minute) // 1 min left < 2 min refresh skew
	resp, err = auth.doWithAuth(context.Background(), func(baseURL string) (*http.Request, error) {
		return http.NewRequest(http.MethodGet, baseURL+"/ping", nil)
	})
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if gotAuth != "Bearer renewed-token" || gotOrg != "org-renewed" {
		t.Fatalf("after near-expiry reload: headers = (%q, %q)", gotAuth, gotOrg)
	}
}

func TestConsoleAuthReloadsAndRetriesOnceOn401(t *testing.T) {
	t.Setenv("OPENCODE_API_KEY", "")

	now := time.Unix(1_760_000_000, 0)
	dbPath := filepath.Join(t.TempDir(), "lark-brain.db")
	writeCredDB(t, dbPath, []struct {
		integration string
		active      int
		value       any
	}{
		{
			integration: "opencode",
			active:      1,
			value: map[string]any{
				"type":     "oauth",
				"access":   "stale-token",
				"expires":  now.Add(time.Hour).UnixMilli(),
				"metadata": map[string]any{"orgID": "org-1"},
			},
		},
	})

	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") == "Bearer stale-token" {
			// Simulate external refresh before retry.
			writeCredDB(t, dbPath, []struct {
				integration string
				active      int
				value       any
			}{
				{
					integration: "opencode",
					active:      1,
					value: map[string]any{
						"type":     "oauth",
						"access":   "rotated-token",
						"expires":  now.Add(2 * time.Hour).UnixMilli(),
						"metadata": map[string]any{"orgID": "org-2"},
					},
				},
			})
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Header.Get("Authorization") != "Bearer rotated-token" || r.Header.Get("x-opencode-org-id") != "org-2" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	auth := NewConsoleAuth(ConsoleAuthConfig{
		BaseURL: srv.URL,
		DBPaths: []string{dbPath},
		Now:     func() time.Time { return now },
	})
	defer auth.Close()

	// Prime cache with stale-token.
	if err := auth.Ready(); err != nil {
		t.Fatal(err)
	}
	resp, err := auth.doWithAuth(context.Background(), func(baseURL string) (*http.Request, error) {
		return http.NewRequest(http.MethodPost, baseURL+"/test", nil)
	})
	if err != nil {
		t.Fatalf("doWithAuth: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if calls.Load() != 2 {
		t.Fatalf("calls = %d, want 2 (1 initial + 1 retry)", calls.Load())
	}
}

func TestConsoleAuthSQLiteAPIKeyAndMissingCreds(t *testing.T) {
	t.Setenv("OPENCODE_API_KEY", "")

	emptyDir := t.TempDir()
	missing := NewConsoleAuth(ConsoleAuthConfig{
		DBPaths: []string{filepath.Join(emptyDir, "missing.db")},
	})
	if err := missing.Ready(); err == nil {
		t.Fatal("Ready() succeeded with no credentials")
	}

	// Both "api" and "key" SQLite records work cleanly without org header.
	for _, typ := range []string{"api", "key"} {
		dbPath := filepath.Join(t.TempDir(), typ+".db")
		writeCredDB(t, dbPath, []struct {
			integration string
			active      int
			value       any
		}{
			{
				integration: "opencode",
				active:      1,
				value:       map[string]any{"type": typ, "key": "stored-" + typ + "-key"},
			},
		})
		auth := NewConsoleAuth(ConsoleAuthConfig{DBPaths: []string{dbPath}})
		cred, err := auth.credential(false)
		if err != nil {
			t.Fatalf("%s: credential() = %v", typ, err)
		}
		if cred.token != "stored-"+typ+"-key" || cred.orgID != "" || !cred.noExpiry {
			t.Fatalf("%s: cred = %+v", typ, cred)
		}
	}
}
