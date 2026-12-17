package audio

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

const (
	DefaultConsoleBaseURL = "https://opencode.ai/inference/openai/v1"
	consoleUserAgent      = "lark-edge/1.0"
	consoleRefreshSkew    = 2 * time.Minute
)

var errNoConsoleCredentials = errors.New("OpenCode Console credentials not found; set OPENCODE_API_KEY or sign in with opencode")

// ConsoleAuthConfig configures OpenCode Console authentication and transport.
type ConsoleAuthConfig struct {
	APIKey     string           // overrides OPENCODE_API_KEY
	BaseURL    string           // overrides LARK_CONSOLE_BASE_URL
	DataDir    string           // Lark data directory for opencode/lark-brain.db
	DBPaths    []string         // explicit SQLite DB paths (overrides defaults and LARK_CONSOLE_AUTH_DB)
	HTTPClient *http.Client     // optional HTTP client (defaults to persistent keep-alive client)
	Now        func() time.Time // optional clock for tests
}

type consoleCred struct {
	token    string
	orgID    string
	expires  int64 // Unix ms; 0 when noExpiry
	noExpiry bool
}

// ConsoleAuth resolves OpenCode Console credentials and owns the shared
// persistent HTTP client for Whisper STT and Grok TTS.
type ConsoleAuth struct {
	baseURL string
	apiKey  string
	dbPaths []string
	client  *http.Client
	now     func() time.Time

	mu     sync.Mutex
	cached consoleCred
}

// NewConsoleAuth creates a shared OpenCode Console auth resolver.
func NewConsoleAuth(cfg ConsoleAuthConfig) *ConsoleAuth {
	baseURL := strings.TrimSpace(cfg.BaseURL)
	if baseURL == "" {
		baseURL = strings.TrimSpace(os.Getenv("LARK_CONSOLE_BASE_URL"))
	}
	if baseURL == "" {
		baseURL = DefaultConsoleBaseURL
	}
	baseURL = strings.TrimRight(baseURL, "/")

	apiKey := strings.TrimSpace(cfg.APIKey)
	if apiKey == "" {
		apiKey = strings.TrimSpace(os.Getenv("OPENCODE_API_KEY"))
	}

	dbPaths := resolveConsoleDBPaths(cfg.DataDir, cfg.DBPaths)

	client := cfg.HTTPClient
	if client == nil {
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.MaxIdleConns = 16
		tr.MaxIdleConnsPerHost = 8
		tr.IdleConnTimeout = 90 * time.Second
		client = &http.Client{Transport: tr}
	}

	now := cfg.Now
	if now == nil {
		now = time.Now
	}

	return &ConsoleAuth{
		baseURL: baseURL,
		apiKey:  apiKey,
		dbPaths: dbPaths,
		client:  client,
		now:     now,
	}
}

func resolveConsoleDBPaths(dataDir string, explicit []string) []string {
	var raw []string
	switch {
	case len(explicit) > 0:
		raw = explicit
	case os.Getenv("LARK_CONSOLE_AUTH_DB") != "":
		raw = filepath.SplitList(os.Getenv("LARK_CONSOLE_AUTH_DB"))
	default:
		home, _ := os.UserHomeDir()
		larkData := strings.TrimSpace(dataDir)
		if larkData == "" {
			larkData = strings.TrimSpace(os.Getenv("LARK_DATA_DIR"))
		}
		if larkData == "" && home != "" {
			larkData = filepath.Join(home, ".local", "share", "lark")
		}
		if larkData != "" {
			raw = append(raw, filepath.Join(larkData, "opencode", "lark-brain.db"))
		}
		xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME"))
		if xdg == "" && home != "" {
			xdg = filepath.Join(home, ".local", "share")
		}
		if xdg != "" {
			raw = append(raw, filepath.Join(xdg, "opencode", "opencode.db"))
		}
	}

	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, p := range raw {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		clean := filepath.Clean(p)
		if _, dup := seen[clean]; dup {
			continue
		}
		seen[clean] = struct{}{}
		out = append(out, clean)
	}
	return out
}

// BaseURL returns the configured Console API base URL without a trailing slash.
func (a *ConsoleAuth) BaseURL() string {
	if a == nil {
		return DefaultConsoleBaseURL
	}
	return a.baseURL
}

// Ready checks that credentials are locally available without making any
// network call.
func (a *ConsoleAuth) Ready() error {
	if a == nil {
		return errNoConsoleCredentials
	}
	_, err := a.credential(false)
	return err
}

// Close releases idle keep-alive HTTP connections.
func (a *ConsoleAuth) Close() {
	if a == nil || a.client == nil {
		return
	}
	a.client.CloseIdleConnections()
}

func (a *ConsoleAuth) credential(forceReload bool) (consoleCred, error) {
	if a.apiKey != "" {
		return consoleCred{token: a.apiKey, noExpiry: true}, nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()

	nowMs := a.now().UnixMilli()
	if !forceReload && a.cached.token != "" {
		if a.cached.noExpiry || a.cached.expires == 0 || a.cached.expires-nowMs >= consoleRefreshSkew.Milliseconds() {
			return a.cached, nil
		}
	}

	if fresh, ok := loadBestConsoleCredential(a.dbPaths, nowMs); ok {
		a.cached = fresh
		return fresh, nil
	}

	// If a near-expiry reload found nothing (e.g. transient lock), keep a still-
	// unexpired cached credential unless this was an explicit 401 reload.
	if !forceReload && a.cached.token != "" && (a.cached.noExpiry || a.cached.expires > nowMs) {
		return a.cached, nil
	}
	a.cached = consoleCred{}
	return consoleCred{}, errNoConsoleCredentials
}

// doWithAuth executes an authenticated request, applying User-Agent and org
// headers. When backed by SQLite OAuth credentials, an HTTP 401 triggers one
// credential reload and retry.
func (a *ConsoleAuth) doWithAuth(ctx context.Context, buildReq func(baseURL string) (*http.Request, error)) (*http.Response, error) {
	if a == nil {
		return nil, errNoConsoleCredentials
	}
	for attempt := range 2 {
		cred, err := a.credential(attempt > 0)
		if err != nil {
			return nil, err
		}
		req, err := buildReq(a.baseURL)
		if err != nil {
			return nil, err
		}
		req = req.WithContext(ctx)
		req.Header.Set("Authorization", "Bearer "+cred.token)
		req.Header.Set("User-Agent", consoleUserAgent)
		if cred.orgID != "" {
			req.Header.Set("x-opencode-org-id", cred.orgID)
		} else {
			req.Header.Del("x-opencode-org-id")
		}
		resp, err := a.client.Do(req)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode == http.StatusUnauthorized && attempt == 0 && a.apiKey == "" {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			continue
		}
		return resp, nil
	}
	return nil, errNoConsoleCredentials
}

func loadBestConsoleCredential(paths []string, nowMs int64) (consoleCred, bool) {
	var best consoleCred
	hasBest := false
	for _, path := range paths {
		for _, cand := range readSQLiteConsoleCredentials(path) {
			if !hasBest || preferConsoleCred(cand, best, nowMs) {
				best = cand
				hasBest = true
			}
		}
	}
	return best, hasBest
}

func preferConsoleCred(cand, best consoleCred, nowMs int64) bool {
	candFresh := cand.noExpiry || cand.expires > nowMs
	bestFresh := best.noExpiry || best.expires > nowMs
	if candFresh != bestFresh {
		return candFresh
	}
	return effectiveExpires(cand) > effectiveExpires(best)
}

func effectiveExpires(c consoleCred) int64 {
	if c.noExpiry {
		return math.MaxInt64
	}
	return c.expires
}

type storedConsoleCredJSON struct {
	Type     string  `json:"type"`
	Access   string  `json:"access"`
	Key      string  `json:"key"`
	Expires  float64 `json:"expires"`
	Metadata struct {
		OrgID string `json:"orgID"`
	} `json:"metadata"`
}

func readSQLiteConsoleCredentials(path string) []consoleCred {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return nil
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil
	}
	dsn := (&url.URL{
		Scheme:   "file",
		Path:     filepath.ToSlash(abs),
		RawQuery: "mode=ro&_busy_timeout=1000",
	}).String()

	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return nil
	}
	defer db.Close()

	rows, err := db.Query("SELECT value FROM credential WHERE integration_id = 'opencode' AND active = 1")
	if err != nil {
		return nil
	}
	defer rows.Close()

	var out []consoleCred
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			continue
		}
		var parsed storedConsoleCredJSON
		if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
			continue
		}
		switch parsed.Type {
		case "oauth":
			tok := strings.TrimSpace(parsed.Access)
			if tok == "" {
				continue
			}
			out = append(out, consoleCred{
				token:   tok,
				orgID:   strings.TrimSpace(parsed.Metadata.OrgID),
				expires: int64(parsed.Expires),
			})
		case "api", "key":
			key := strings.TrimSpace(parsed.Key)
			if key == "" {
				continue
			}
			out = append(out, consoleCred{
				token:    key,
				noExpiry: true,
			})
		}
	}
	return out
}
