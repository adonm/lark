package audio

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestConsoleTTSStreamOddByteSplitAndUnityGain(t *testing.T) {
	t.Setenv("OPENCODE_API_KEY", "test-key")

	// Build 1,200 samples (~50 ms @ 24 kHz) of a 440 Hz sine at 0.5 amplitude.
	const nSamples = 1200
	wantSamples := make([]int16, nSamples)
	rawPCM := make([]byte, nSamples*2)
	for i := range nSamples {
		s := int16(math.Round(0.5 * 32767 * math.Sin(2*math.Pi*440*float64(i)/ConsoleTTSRate)))
		wantSamples[i] = s
		le.PutUint16(rawPCM[2*i:], uint16(s))
	}

	var gotReq map[string]any
	var gotUA string
	firstChunkArrived := make(chan struct{})
	releaseRest := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/audio/speech" {
			http.NotFound(w, r)
			return
		}
		gotUA = r.Header.Get("User-Agent")
		if err := json.NewDecoder(r.Body).Decode(&gotReq); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "audio/pcm")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)

		// Intentionally split across odd byte boundaries (3, 5, 7, 1, ...) and
		// flush early so we prove incremental streaming before EOF.
		splits := []int{3, 5, 7, 1, 13}
		pos := 0
		for i, sz := range splits {
			end := min(len(rawPCM), pos+sz)
			_, _ = w.Write(rawPCM[pos:end])
			if fl != nil {
				fl.Flush()
			}
			pos = end
			if i == 1 {
				// Pause after the first few bytes until consumer sees emitted samples.
				select {
				case <-releaseRest:
				case <-r.Context().Done():
					return
				}
			}
		}
		for pos < len(rawPCM) {
			end := min(len(rawPCM), pos+37) // prime odd chunk size
			_, _ = w.Write(rawPCM[pos:end])
			if fl != nil {
				fl.Flush()
			}
			pos = end
		}
	}))
	defer srv.Close()

	auth := NewConsoleAuth(ConsoleAuthConfig{BaseURL: srv.URL})
	tts := NewConsoleTTS(auth, ConsoleTTSConfig{Speed: 1.0})
	defer tts.Close()

	if tts.SampleRate() != ConsoleTTSRate {
		t.Fatalf("SampleRate() = %d, want %d", tts.SampleRate(), ConsoleTTSRate)
	}

	var collected []float32
	done := make(chan error, 1)
	go func() {
		rate, streamed, err := tts.GenerateStream(context.Background(), "Hello there!", Voice{ID: "eve"}, func(chunk []float32) bool {
			if len(collected) == 0 {
				close(firstChunkArrived)
			}
			collected = append(collected, chunk...)
			return true
		})
		if err == nil && (rate != ConsoleTTSRate || !streamed) {
			t.Errorf("rate=%d streamed=%v", rate, streamed)
		}
		done <- err
	}()

	select {
	case <-firstChunkArrived:
	case <-time.After(2 * time.Second):
		close(releaseRest)
		t.Fatal("first streamed chunk did not arrive before server finished")
	}
	close(releaseRest)
	if err := <-done; err != nil {
		t.Fatalf("GenerateStream: %v", err)
	}

	if gotUA != consoleUserAgent {
		t.Fatalf("User-Agent = %q", gotUA)
	}
	if gotReq["model"] != DefaultConsoleTTSModel || gotReq["voice"] != "eve" ||
		gotReq["response_format"] != "pcm" || gotReq["stream_format"] != "audio" ||
		gotReq["language"] != "en" {
		t.Fatalf("req = %#v", gotReq)
	}
	if _, hasSpeed := gotReq["speed"]; hasSpeed {
		t.Fatalf("speed should be omitted at 1.0: %#v", gotReq)
	}

	if len(collected) != len(wantSamples) {
		t.Fatalf("samples = %d, want %d", len(collected), len(wantSamples))
	}
	for i, want := range wantSamples {
		got := float32(want) / 32768.0
		if collected[i] != got {
			t.Fatalf("sample %d = %v, want %v (odd-byte alignment broken)", i, collected[i], got)
		}
	}

	// Verify unity (1.0x) gain through Resampler: 0.5 peak stays near 0.5 * 32767 (~16384), not clipped at 1.8x.
	outPCM, err := SynthPCM(collected, ConsoleTTSRate)
	if err != nil {
		t.Fatalf("SynthPCM: %v", err)
	}
	maxAbs := peak(outPCM)
	if maxAbs < 15000 || maxAbs > 17500 {
		t.Fatalf("1.0x resampled peak = %d, want ~16384", maxAbs)
	}
}

func TestConsoleTTSEdgeCasesSpeedAndRetry(t *testing.T) {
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
				"access":   "tok-old",
				"expires":  now.Add(time.Hour).UnixMilli(),
				"metadata": map[string]any{"orgID": "org-1"},
			},
		},
	})

	var calls atomic.Int32
	var gotSpeed float64
	var returnZeroBytes atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		if r.Header.Get("Authorization") == "Bearer tok-old" {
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
						"access":   "tok-new",
						"expires":  now.Add(2 * time.Hour).UnixMilli(),
						"metadata": map[string]any{"orgID": "org-2"},
					},
				},
			})
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		if v, ok := req["speed"].(float64); ok {
			gotSpeed = v
		}
		w.WriteHeader(http.StatusOK)
		if returnZeroBytes.Load() || n < 0 {
			return
		}
		var b [4]byte
		pos, neg := int16(1000), int16(-1000)
		le.PutUint16(b[0:], uint16(pos))
		le.PutUint16(b[2:], uint16(neg))
		_, _ = w.Write(b[:])
	}))
	defer srv.Close()

	auth := NewConsoleAuth(ConsoleAuthConfig{
		BaseURL: srv.URL,
		DBPaths: []string{dbPath},
		Now:     func() time.Time { return now },
	})
	// Out-of-range speed clamps cleanly to 1.5.
	tts := NewConsoleTTS(auth, ConsoleTTSConfig{Speed: 2.5})

	// Empty and punctuation-only inputs skip HTTP entirely.
	for _, skip := range []string{"", "   ", "...", "!?", "—"} {
		rate, streamed, err := tts.GenerateStream(context.Background(), skip, Voice{ID: "eve"}, func([]float32) bool {
			t.Fatalf("unexpected emit for %q", skip)
			return true
		})
		if err != nil || !streamed || rate != ConsoleTTSRate {
			t.Fatalf("skip(%q) = (%d, %v, %v)", skip, rate, streamed, err)
		}
	}
	if calls.Load() != 0 {
		t.Fatalf("punctuation-only made %d HTTP calls, want 0", calls.Load())
	}

	// Normal call exercises 401 reload-and-retry + clamped speed.
	samples, rate, err := tts.Generate(context.Background(), "Hi!", Voice{ID: "orion"})
	if err != nil || rate != ConsoleTTSRate || len(samples) != 2 {
		t.Fatalf("Generate = (len=%d, rate=%d, err=%v)", len(samples), rate, err)
	}
	if calls.Load() != 2 {
		t.Fatalf("calls = %d, want 2", calls.Load())
	}
	if gotSpeed != 1.5 {
		t.Fatalf("speed = %v, want clamped 1.5", gotSpeed)
	}

	// 200 OK with 0 bytes is treated cleanly as silence (no error).
	returnZeroBytes.Store(true)
	rate, streamed, err := tts.GenerateStream(context.Background(), "hm", Voice{ID: "eve"}, func([]float32) bool {
		t.Fatal("unexpected emit on 0-byte 200")
		return true
	})
	if err != nil || !streamed || rate != ConsoleTTSRate {
		t.Fatalf("0-byte 200 = (%d, %v, %v)", rate, streamed, err)
	}

	// Mid-stream context abort returns promptly.
	block := make(chan struct{})
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		var b [4]byte
		le.PutUint16(b[0:], 1000)
		le.PutUint16(b[2:], 2000)
		_, _ = w.Write(b[:])
		if fl != nil {
			fl.Flush()
		}
		select {
		case <-block:
		case <-r.Context().Done():
		}
	}))
	defer func() {
		close(block)
		slowSrv.Close()
	}()

	slowTTS := NewConsoleTTS(NewConsoleAuth(ConsoleAuthConfig{BaseURL: slowSrv.URL, APIKey: "k"}), ConsoleTTSConfig{})
	ctx, cancel := context.WithCancel(context.Background())
	start := time.Now()
	_, _, err = slowTTS.GenerateStream(ctx, "cancel me", Voice{ID: "eve"}, func([]float32) bool {
		cancel()
		return true
	})
	if err == nil {
		t.Fatal("expected context cancel error")
	}
	if time.Since(start) > time.Second {
		t.Fatalf("mid-stream cancel took %s", time.Since(start))
	}

	// Close is nil-safe and idempotent.
	var nilTTS *ConsoleTTS
	nilTTS.Close()
	tts.Close()
	tts.Close()
	if _, _, err := tts.Generate(context.Background(), "after close", Voice{ID: "eve"}); err == nil {
		t.Fatal("expected closed error")
	}
}
