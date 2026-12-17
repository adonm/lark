package audio

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func nonSilentPCM(samples int) []byte {
	pcm := make([]byte, samples*2)
	for i := range samples {
		v := int16(3000)
		if i%2 == 0 {
			v = -3000
		}
		le.PutUint16(pcm[2*i:], uint16(v))
	}
	return pcm
}

func TestConsoleSTTMultipartWAVAndTrim(t *testing.T) {
	t.Setenv("OPENCODE_API_KEY", "test-key")
	t.Setenv("LARK_STT_PROMPT", "")

	pcm := nonSilentPCM(SampleRate / 4) // 250 ms
	var gotModel, gotLang, gotPrompt, gotFmt, gotTemp, gotUA string
	var gotWAV []byte

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/audio/transcriptions" {
			http.NotFound(w, r)
			return
		}
		gotUA = r.Header.Get("User-Agent")
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			t.Errorf("ParseMultipartForm: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		gotModel = r.FormValue("model")
		gotLang = r.FormValue("language")
		gotPrompt = r.FormValue("prompt")
		gotFmt = r.FormValue("response_format")
		gotTemp = r.FormValue("temperature")
		f, hdr, err := r.FormFile("file")
		if err != nil {
			t.Errorf("FormFile: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		defer f.Close()
		if hdr.Filename != "audio.wav" {
			t.Errorf("filename = %q, want audio.wav", hdr.Filename)
		}
		gotWAV, _ = io.ReadAll(f)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"text": "  Hello Cake, set a timer.  ",
			"segments": []map[string]any{
				{"text": " Hello Cake, set a timer.", "no_speech_prob": 0.08},
			},
		})
	}))
	defer srv.Close()

	auth := NewConsoleAuth(ConsoleAuthConfig{BaseURL: srv.URL})
	stt := NewConsoleSTT(auth, ConsoleSTTConfig{})
	defer stt.Close()

	ctx := WithSTTPrompt(context.Background(), "Cake.")
	text, err := stt.Transcribe(ctx, pcm)
	if err != nil {
		t.Fatalf("Transcribe: %v", err)
	}
	if text != "Hello Cake, set a timer." {
		t.Fatalf("text = %q", text)
	}
	if gotModel != DefaultConsoleSTTModel || gotLang != "en" || gotPrompt != "Cake." || gotFmt != "verbose_json" || gotTemp != "0" {
		t.Fatalf("fields = (model=%q lang=%q prompt=%q fmt=%q temp=%q)", gotModel, gotLang, gotPrompt, gotFmt, gotTemp)
	}
	if gotUA != consoleUserAgent {
		t.Fatalf("User-Agent = %q", gotUA)
	}

	// Verify uploaded WAV decodes back to identical 16 kHz mono PCM.
	wavPath := filepath.Join(t.TempDir(), "uploaded.wav")
	if err := os.WriteFile(wavPath, gotWAV, 0o600); err != nil {
		t.Fatal(err)
	}
	decoded, err := ReadWAVPCM(wavPath)
	if err != nil {
		t.Fatalf("ReadWAVPCM(uploaded): %v", err)
	}
	if !bytes.Equal(decoded, pcm) {
		t.Fatalf("uploaded PCM mismatch: got %d bytes, want %d", len(decoded), len(pcm))
	}
}

func TestConsoleSTTSilenceFilterAndEmptySkip(t *testing.T) {
	t.Setenv("OPENCODE_API_KEY", "test-key")

	var hits atomic.Int32
	var respJSON map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(respJSON)
	}))
	defer srv.Close()

	auth := NewConsoleAuth(ConsoleAuthConfig{BaseURL: srv.URL})
	stt := NewConsoleSTT(auth, ConsoleSTTConfig{})
	defer stt.Close()

	// Empty and all-zero PCM skip HTTP completely.
	for _, blank := range [][]byte{nil, {}, make([]byte, 3200)} {
		got, err := stt.Transcribe(context.Background(), blank)
		if err != nil || got != "" {
			t.Fatalf("blank PCM = (%q, %v), want (\"\", nil)", got, err)
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("blank PCM made %d HTTP calls, want 0", hits.Load())
	}

	// All segments no_speech_prob >= 0.85 -> filtered to empty string.
	respJSON = map[string]any{
		"text": " Thank you for watching.",
		"segments": []map[string]any{
			{"text": " Thank you", "no_speech_prob": 0.85},
			{"text": " for watching.", "no_speech_prob": 0.96},
		},
	}
	got, err := stt.Transcribe(context.Background(), nonSilentPCM(1600))
	if err != nil || got != "" {
		t.Fatalf("hallucinated silence = (%q, %v), want (\"\", nil)", got, err)
	}

	// Mixed segments where at least one is speech -> preserved.
	respJSON = map[string]any{
		"text": " Hello there.",
		"segments": []map[string]any{
			{"text": " ...", "no_speech_prob": 0.92},
			{"text": " Hello there.", "no_speech_prob": 0.12},
		},
	}
	got, err = stt.Transcribe(context.Background(), nonSilentPCM(1600))
	if err != nil || got != "Hello there." {
		t.Fatalf("mixed segments = (%q, %v), want (\"Hello there.\", nil)", got, err)
	}
}

func TestConsoleSTT401RetryAndContextCancel(t *testing.T) {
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
				"access":   "tok-1",
				"expires":  now.Add(time.Hour).UnixMilli(),
				"metadata": map[string]any{"orgID": "org-a"},
			},
		},
	})

	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		if n == 1 {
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
						"access":   "tok-2",
						"expires":  now.Add(2 * time.Hour).UnixMilli(),
						"metadata": map[string]any{"orgID": "org-b"},
					},
				},
			})
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Header.Get("Authorization") != "Bearer tok-2" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		f, _, err := r.FormFile("file")
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		data, _ := io.ReadAll(f)
		f.Close()
		if len(data) <= 44 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"text": " retried ok"})
	}))
	defer srv.Close()

	auth := NewConsoleAuth(ConsoleAuthConfig{
		BaseURL: srv.URL,
		DBPaths: []string{dbPath},
		Now:     func() time.Time { return now },
	})
	stt := NewConsoleSTT(auth, ConsoleSTTConfig{})

	got, err := stt.Transcribe(context.Background(), nonSilentPCM(1600))
	if err != nil || got != "retried ok" || calls.Load() != 2 {
		t.Fatalf("retry = (%q, %v) calls=%d", got, err, calls.Load())
	}

	// Context cancellation aborts an in-flight slow request promptly.
	block := make(chan struct{})
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-block:
		case <-r.Context().Done():
		}
	}))
	defer func() {
		close(block)
		slowSrv.Close()
	}()

	slowSTT := NewConsoleSTT(NewConsoleAuth(ConsoleAuthConfig{BaseURL: slowSrv.URL, APIKey: "k"}), ConsoleSTTConfig{})
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(40 * time.Millisecond)
		cancel()
	}()
	start := time.Now()
	if _, err := slowSTT.Transcribe(ctx, nonSilentPCM(1600)); err == nil {
		t.Fatal("expected cancel error")
	}
	if time.Since(start) > time.Second {
		t.Fatalf("cancel took %s", time.Since(start))
	}

	// Close is idempotent and rejects further calls.
	var nilSTT *ConsoleSTT
	nilSTT.Close()
	stt.Close()
	stt.Close()
	if _, err := stt.Transcribe(context.Background(), nonSilentPCM(800)); err == nil {
		t.Fatal("expected closed error")
	}
}

func TestResolveSTTPromptDeduplicates(t *testing.T) {
	t.Parallel()
	cases := []struct {
		global, ctx, want string
	}{
		{"", "", ""},
		{"", "Cake.", "Cake."},
		{"Lark house.", "", "Lark house."},
		{"Lark house.", "Cake.", "Lark house. Cake."},
		{"Cake and Mint.", "Cake.", "Cake and Mint."},
		{"cake.", "Cake.", "cake."},
	}
	for _, tc := range cases {
		if got := resolveSTTPrompt(tc.global, tc.ctx); got != tc.want {
			t.Errorf("resolveSTTPrompt(%q, %q) = %q, want %q", tc.global, tc.ctx, got, tc.want)
		}
	}
}
