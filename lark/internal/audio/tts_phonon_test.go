package audio

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/signal"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// TestPhononHelperProcess simulates `ptts-openai-server` in a subprocess for
// lifecycle, health polling, crash-recovery, and SIGTERM shutdown tests.
func TestPhononHelperProcess(t *testing.T) {
	if os.Getenv("LARK_TEST_PHONON_HELPER") != "1" {
		return
	}
	mode := os.Getenv("LARK_TEST_PHONON_MODE")
	if mode == "exit-early" {
		fmt.Fprintln(os.Stderr, "simulated phonon crash")
		os.Exit(1)
	}
	addr := ""
	for i := 1; i < len(os.Args)-1; i++ {
		if os.Args[i] == "--addr" {
			addr = os.Args[i+1]
		}
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen %s: %v\n", addr, err)
		os.Exit(1)
	}
	var calls atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("/v1/audio/speech", func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		pcm := make([]byte, 4)
		pos, neg := int16(1234), int16(-1234)
		binary.LittleEndian.PutUint16(pcm[0:], uint16(pos))
		binary.LittleEndian.PutUint16(pcm[2:], uint16(neg))
		w.Header().Set("Content-Type", "audio/pcm")
		_, _ = w.Write(pcm)
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		if mode == "crash-after-first" && n == 1 {
			go func() {
				time.Sleep(20 * time.Millisecond)
				os.Exit(2)
			}()
		}
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	<-sig
	_ = srv.Close()
	os.Exit(0)
}

func TestPhononTTSStreamOddByteSplitAndUnityGain(t *testing.T) {
	const numSamples = 12000 // 0.5 s at 24 kHz
	wantPCM := make([]byte, numSamples*2)
	for i := range numSamples {
		s := int16(math.Round(0.5 * 32767 * math.Sin(2*math.Pi*440*float64(i)/PhononTTSRate)))
		binary.LittleEndian.PutUint16(wantPCM[i*2:], uint16(s))
	}

	var gotReq map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/audio/speech" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if err := json.NewDecoder(r.Body).Decode(&gotReq); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "audio/pcm")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		// Deliberately split on odd byte boundaries to exercise carry logic.
		splits := []int{0, 1, 777, 5003, len(wantPCM)}
		for i := range len(splits) - 1 {
			_, _ = w.Write(wantPCM[splits[i]:splits[i+1]])
			if fl != nil {
				fl.Flush()
			}
		}
	}))
	defer srv.Close()

	tts, err := NewPhononTTS(context.Background(), PhononTTSConfig{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("NewPhononTTS: %v", err)
	}
	defer tts.Close()

	if tts.SampleRate() != PhononTTSRate {
		t.Fatalf("SampleRate() = %d, want %d", tts.SampleRate(), PhononTTSRate)
	}

	var collected []float32
	rate, streamed, err := tts.GenerateStream(context.Background(), "Hello there!", ByID(DefaultVoice), func(chunk []float32) bool {
		collected = append(collected, chunk...)
		return true
	})
	if err != nil || !streamed || rate != PhononTTSRate {
		t.Fatalf("GenerateStream = (%d, %v, %v)", rate, streamed, err)
	}
	if len(collected) != numSamples {
		t.Fatalf("got %d samples, want %d", len(collected), numSamples)
	}
	if gotReq["voice"] != DefaultVoice || gotReq["response_format"] != "pcm" || gotReq["language"] != "en" || gotReq["input"] != "Hello there!" {
		t.Fatalf("unexpected request payload: %#v", gotReq)
	}
	outPCM, err := SynthPCM(collected, PhononTTSRate)
	if err != nil || len(outPCM) == 0 {
		t.Fatalf("SynthPCM failed: len=%d err=%v", len(outPCM), err)
	}
}

func TestPhononTTSSkipCancelAndClose(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "audio/pcm")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		_, _ = w.Write([]byte{1, 0, 2, 0})
		if fl != nil {
			fl.Flush()
		}
		<-r.Context().Done()
	}))
	defer srv.Close()

	tts, err := NewPhononTTS(context.Background(), PhononTTSConfig{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("NewPhononTTS: %v", err)
	}

	for _, skip := range []string{"", "   ", "...?!"} {
		rate, streamed, err := tts.GenerateStream(context.Background(), skip, ByID(DefaultVoice), func([]float32) bool {
			t.Fatalf("unexpected emit for %q", skip)
			return true
		})
		if err != nil || !streamed || rate != PhononTTSRate {
			t.Fatalf("skip %q = (%d, %v, %v)", skip, rate, streamed, err)
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("hits = %d, want 0 for non-speakable text", hits.Load())
	}

	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()
	_, _, err = tts.GenerateStream(ctx, "cancel me", ByID(DefaultVoice), func([]float32) bool { return true })
	if err == nil {
		t.Fatal("expected context cancel error")
	}

	tts.Close()
	tts.Close()
	if _, _, err := tts.Generate(context.Background(), "after close", ByID(DefaultVoice)); err == nil {
		t.Fatal("expected error after Close")
	}
	var nilTTS *PhononTTS
	if _, _, err := nilTTS.Generate(context.Background(), "nil", ByID(DefaultVoice)); err == nil {
		t.Fatal("expected error on nil PhononTTS")
	}
}

func TestPhononTTSChildLifecycleAndRestart(t *testing.T) {
	t.Setenv("LARK_TEST_PHONON_HELPER", "1")
	t.Setenv("LARK_TEST_PHONON_MODE", "crash-after-first")
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	tts, err := NewPhononTTS(context.Background(), PhononTTSConfig{
		Binary:         exe,
		Args:           []string{"-test.run=^TestPhononHelperProcess$", "--", "--addr", "{addr}"},
		StartupTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewPhononTTS: %v", err)
	}
	defer tts.Close()

	s1, rate, err := tts.Generate(context.Background(), "first", ByID(DefaultVoice))
	if err != nil || rate != PhononTTSRate || len(s1) != 2 {
		t.Fatalf("first Generate = (len=%d, rate=%d, err=%v)", len(s1), rate, err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tts.procMu.Lock()
		alive := tts.child.alive()
		tts.procMu.Unlock()
		if !alive {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	s2, rate, err := tts.Generate(context.Background(), "second", ByID("sterling"))
	if err != nil || rate != PhononTTSRate || len(s2) != 2 {
		t.Fatalf("second Generate after crash = (len=%d, rate=%d, err=%v)", len(s2), rate, err)
	}
}

func TestPhononTTSChildEarlyExitError(t *testing.T) {
	t.Setenv("LARK_TEST_PHONON_HELPER", "1")
	t.Setenv("LARK_TEST_PHONON_MODE", "exit-early")
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	tts, err := NewPhononTTS(context.Background(), PhononTTSConfig{
		Binary:         exe,
		Args:           []string{"-test.run=^TestPhononHelperProcess$", "--", "--addr", "{addr}"},
		StartupTimeout: 5 * time.Second,
	})
	if tts != nil {
		tts.Close()
	}
	if err == nil || !strings.Contains(err.Error(), "simulated phonon crash") {
		t.Fatalf("err = %v, want substring %q", err, "simulated phonon crash")
	}
}
