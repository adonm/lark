package audio

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestHexHelperProcess is invoked as a subprocess by HexSTT tests to simulate
// `hex service --embedded` without requiring the external hex binary in CI.
func TestHexHelperProcess(t *testing.T) {
	if os.Getenv("LARK_TEST_HEX_HELPER") != "1" {
		return
	}
	mode := os.Getenv("LARK_TEST_HEX_MODE")
	if mode == "bad-ready" {
		fmt.Println("not-json")
		os.Exit(0)
	}
	if mode == "exit-early" {
		fmt.Fprintln(os.Stderr, "simulated startup crash")
		os.Exit(1)
	}

	const tok = "hex_test_token_123"
	var inFlight atomic.Int32
	var maxInFlight atomic.Int32
	var calls atomic.Int32
	var mu sync.Mutex
	var preparedModel, preparedLang string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+tok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/models/") && strings.HasSuffix(r.URL.Path, "/prepare") {
			mu.Lock()
			preparedModel = strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/models/"), "/prepare")
			preparedLang = r.URL.Query().Get("language")
			mu.Unlock()
			w.Header().Set("Content-Type", "text/event-stream")
			if mode == "prepare-error" {
				fmt.Fprintln(w, `data: {"type":"error","message":"model checksum mismatch"}`)
				return
			}
			fmt.Fprintln(w, `data: {"type":"loading"}`)
			fmt.Fprintln(w, `data: {"type":"ok"}`)
			return
		}
		if r.URL.Path == "/transcriptions" {
			if r.ContentLength < 0 {
				http.Error(w, "Content-Length required", http.StatusLengthRequired)
				return
			}
			if r.Header.Get("Content-Type") != "audio/wav" {
				http.Error(w, "bad content-type", http.StatusUnsupportedMediaType)
				return
			}
			cur := inFlight.Add(1)
			for {
				prev := maxInFlight.Load()
				if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer inFlight.Add(-1)

			body, _ := io.ReadAll(r.Body)
			if len(body) < 44 || string(body[:4]) != "RIFF" || string(body[8:12]) != "WAVE" {
				http.Error(w, "invalid wav", http.StatusBadRequest)
				return
			}
			n := calls.Add(1)
			if mode == "slow" {
				select {
				case <-r.Context().Done():
					return
				case <-time.After(2 * time.Second):
				}
			}
			if mode == "serialize" {
				time.Sleep(40 * time.Millisecond)
			}
			if mode == "busy-twice" && n <= 2 {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"code":"queue-full"}`))
				return
			}
			if mode == "crash-after-first" && n == 1 {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{"transcript": "first-ok", "durationMs": 100})
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				go func() {
					time.Sleep(20 * time.Millisecond)
					os.Exit(2)
				}()
				return
			}
			mu.Lock()
			pm, pl := preparedModel, preparedLang
			mu.Unlock()
			txt := fmt.Sprintf("  %s/%s model=%s lang=%s wav=%d maxconc=%d  ",
				pm, pl, r.URL.Query().Get("model"), r.URL.Query().Get("language"), len(body), maxInFlight.Load())
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"transcript": txt, "durationMs": 50})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
		"type":       "ready",
		"url":        srv.URL,
		"token":      tok,
		"apiVersion": "2",
		"pid":        os.Getpid(),
	})

	// Lifetime lease: exit cleanly when parent closes stdin.
	_, _ = io.Copy(io.Discard, os.Stdin)
	os.Exit(0)
}

func newTestHexSTT(t *testing.T, mode string, cfg HexSTTConfig) (*HexSTT, error) {
	t.Helper()
	t.Setenv("LARK_TEST_HEX_HELPER", "1")
	t.Setenv("LARK_TEST_HEX_MODE", mode)
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	cfg.Binary = exe
	cfg.Args = []string{"-test.run=^TestHexHelperProcess$"}
	if cfg.StartupTimeout == 0 {
		cfg.StartupTimeout = 5 * time.Second
	}
	if cfg.PrepareTimeout == 0 {
		cfg.PrepareTimeout = 5 * time.Second
	}
	return NewHexSTT(context.Background(), cfg)
}

func samplePCM16(samples int) []byte {
	pcm := make([]byte, samples*2)
	for i := range samples {
		binary.LittleEndian.PutUint16(pcm[i*2:], uint16(int16(1000+i%500)))
	}
	return pcm
}

func TestHexSTTWAVPrepareAndTrim(t *testing.T) {
	t.Setenv("LARK_STT_MODEL", "")
	t.Setenv("LARK_STT_LANG", "")

	stt, err := newTestHexSTT(t, "", HexSTTConfig{})
	if err != nil {
		t.Fatalf("NewHexSTT: %v", err)
	}
	defer stt.Close()

	// Odd trailing byte should be truncated cleanly.
	pcm := append(samplePCM16(160), 0x7f)
	got, err := stt.Transcribe(context.Background(), pcm)
	if err != nil {
		t.Fatalf("Transcribe: %v", err)
	}
	want := fmt.Sprintf("%s/%s model=%s lang=%s wav=%d maxconc=1",
		DefaultHexSTTModel, DefaultHexSTTLang, DefaultHexSTTModel, DefaultHexSTTLang, 44+320)
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func TestHexSTTSilentSkipAndClose(t *testing.T) {
	stt, err := newTestHexSTT(t, "", HexSTTConfig{})
	if err != nil {
		t.Fatalf("NewHexSTT: %v", err)
	}
	got, err := stt.Transcribe(context.Background(), make([]byte, 320))
	if err != nil || got != "" {
		t.Fatalf("silent PCM = (%q, %v), want empty nil", got, err)
	}
	stt.Close()
	stt.Close() // idempotent
	if _, err := stt.Transcribe(context.Background(), samplePCM16(160)); err == nil {
		t.Fatal("expected error after Close")
	}
	var nilSTT *HexSTT
	if _, err := nilSTT.Transcribe(context.Background(), samplePCM16(160)); err == nil {
		t.Fatal("expected error on nil HexSTT")
	}
}

func TestHexSTTSerializesConcurrentCalls(t *testing.T) {
	stt, err := newTestHexSTT(t, "serialize", HexSTTConfig{})
	if err != nil {
		t.Fatalf("NewHexSTT: %v", err)
	}
	defer stt.Close()

	var wg sync.WaitGroup
	errs := make(chan error, 3)
	for range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got, err := stt.Transcribe(context.Background(), samplePCM16(160))
			if err != nil {
				errs <- err
				return
			}
			if !strings.Contains(got, "maxconc=1") {
				errs <- fmt.Errorf("expected serialized concurrency maxconc=1, got %q", got)
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
}

func TestHexSTTContextCancel(t *testing.T) {
	stt, err := newTestHexSTT(t, "slow", HexSTTConfig{})
	if err != nil {
		t.Fatalf("NewHexSTT: %v", err)
	}
	defer stt.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err = stt.Transcribe(ctx, samplePCM16(160))
	if err == nil {
		t.Fatal("expected context deadline error")
	}
	if time.Since(start) > time.Second {
		t.Fatalf("cancel took %s, want < 1s", time.Since(start))
	}
}

func TestHexSTTRestartsAfterChildCrash(t *testing.T) {
	stt, err := newTestHexSTT(t, "crash-after-first", HexSTTConfig{})
	if err != nil {
		t.Fatalf("NewHexSTT: %v", err)
	}
	defer stt.Close()

	got1, err := stt.Transcribe(context.Background(), samplePCM16(160))
	if err != nil || got1 != "first-ok" {
		t.Fatalf("first Transcribe = (%q, %v), want first-ok", got1, err)
	}
	// Wait for simulated child exit.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		stt.procMu.Lock()
		alive := stt.child.alive()
		stt.procMu.Unlock()
		if !alive {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	// Second call should transparently respawn & prepare a fresh helper.
	got2, err := stt.Transcribe(context.Background(), samplePCM16(160))
	if err != nil || got2 != "first-ok" {
		t.Fatalf("second Transcribe after crash = (%q, %v), want first-ok", got2, err)
	}
}

func TestHexSTTRetriesBusy429(t *testing.T) {
	stt, err := newTestHexSTT(t, "busy-twice", HexSTTConfig{})
	if err != nil {
		t.Fatalf("NewHexSTT: %v", err)
	}
	defer stt.Close()

	got, err := stt.Transcribe(context.Background(), samplePCM16(160))
	if err != nil {
		t.Fatalf("Transcribe after transient 429: %v", err)
	}
	if !strings.Contains(got, "model="+DefaultHexSTTModel) {
		t.Fatalf("unexpected transcript %q", got)
	}
}

func TestHexSTTStartupAndPrepareErrors(t *testing.T) {
	for _, tc := range []struct {
		mode string
		want string
	}{
		{"bad-ready", "ready decode"},
		{"exit-early", "simulated startup crash"},
		{"prepare-error", "model checksum mismatch"},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			stt, err := newTestHexSTT(t, tc.mode, HexSTTConfig{})
			if stt != nil {
				stt.Close()
			}
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want substring %q", err, tc.want)
			}
		})
	}
}

func TestEncodeWAV16MatchesWavHeader(t *testing.T) {
	pcm := samplePCM16(80)
	wav := encodeWAV16(pcm)
	hdr := WavHeader(len(pcm))
	if !bytes.Equal(wav[:44], hdr[:]) || !bytes.Equal(wav[44:], pcm) {
		t.Fatal("encodeWAV16 mismatch")
	}
}

func TestNormalizePCM16ForSTT(t *testing.T) {
	// Constant DC offset has zero AC energy and is treated as silence.
	dc := make([]byte, 320)
	for i := range 160 {
		binary.LittleEndian.PutUint16(dc[i*2:], uint16(int16(500)))
	}
	if got := normalizePCM16ForSTT(dc); got != nil {
		t.Fatalf("constant DC returned %d bytes, want nil", len(got))
	}

	// Quiet clip (peak=20, rms~14) with a loud tap spike (20000) boosts cleanly
	// without overflowing int16.
	quiet := make([]byte, 1600*2)
	for i := range 1600 {
		s := int16(math.Round(20 * math.Sin(2*math.Pi*440*float64(i)/SampleRate)))
		binary.LittleEndian.PutUint16(quiet[i*2:], uint16(s))
	}
	binary.LittleEndian.PutUint16(quiet[20:], uint16(int16(20000)))
	norm := normalizePCM16ForSTT(quiet)
	if len(norm) != len(quiet) {
		t.Fatalf("normalized length = %d, want %d", len(norm), len(quiet))
	}
	var sq float64
	for i := 200; i < 1600; i++ {
		s := float64(int16(binary.LittleEndian.Uint16(norm[i*2:])))
		sq += s * s
	}
	bodyRMS := math.Sqrt(sq / 1400)
	if bodyRMS < 2000 {
		t.Fatalf("normalized quiet body RMS = %.1f, want >= 2000", bodyRMS)
	}

	// Already-loud zero-DC signal (400 Hz = exact 4 cycles in 160 samples)
	// passes through unmodified.
	loud := make([]byte, 320)
	for i := range 160 {
		s := int16(math.Round(8000 * math.Sin(2*math.Pi*400*float64(i)/SampleRate)))
		binary.LittleEndian.PutUint16(loud[i*2:], uint16(s))
	}
	if got := normalizePCM16ForSTT(loud); !bytes.Equal(got, loud) {
		t.Fatal("already-loud zero-DC PCM was unexpectedly modified")
	}
}
