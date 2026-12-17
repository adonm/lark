package edge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"lark/internal/audio"
	proto "lark/internal/proto"
)

func startEdgeWithSTT(t *testing.T, stt Transcriber) *Edge {
	t.Helper()
	sockDir := t.TempDir()
	e, err := New(Config{
		Addr: "127.0.0.1:0", Sock: filepath.Join(sockDir, "edge.sock"),
		Token: "test-token-123", DataDir: t.TempDir(),
		DisableModels: true,
		Transcriber:   stt,
		Synthesizer:   &fakeTTS{},
		TurnDetector:  &fakeTurn{},
		VADFactory:    func() VAD { return &fakeVAD{} },
		Logf:          t.Logf,
	})
	if err != nil {
		t.Fatal(err)
	}
	e.Start()
	t.Cleanup(e.Close)
	return e
}

// TestQuietProbeOnlyNoInSpeechProbes verifies that continuous speech never
// fires 250 ms in-speech WAN STT calls; only a single quiet probe launches once
// speech pauses, and commit reuses it (1 total STT call).
func TestQuietProbeOnlyNoInSpeechProbes(t *testing.T) {
	stt := &fakeSTT{text: "long continuous utterance"}
	e := startEdgeWithSTT(t, stt)
	b := dialBrain(t, e)
	b.waitFor("ready")
	hw := dialHardware(t, e, "vocat-quiet-only")
	defer hw.close()
	b.waitFor("terminal.connected")

	b.rpc("rec-1", map[string]any{"cmd": "terminal.rec_start", "terminal_id": "vocat-quiet-only"})
	hw.readCtrl(t)

	// Stream 1.5 s of continuous speech in 20 ms chunks (75 packets).
	frame := tone(audio.SampleRate / 50)
	for range 75 {
		hw.rtp(frame)
		time.Sleep(5 * time.Millisecond)
	}
	if calls := stt.calls.Load(); calls != 0 {
		t.Fatalf("in-speech STT calls = %d, want 0 (no 250 ms in-speech probes)", calls)
	}

	// Now send trailing silence: one quiet probe should run and commit should reuse it.
	hw.rtp(make([]byte, audio.SampleRate*2*20/100))
	spec := b.waitFor("turn.speculate")
	if spec["transcript"] != "long continuous utterance" {
		t.Fatalf("speculate = %v", spec)
	}
	hw.rtp(make([]byte, audio.SampleRate*2*30/100))
	commit := b.waitFor("turn.commit")
	if commit["transcript"] != "long continuous utterance" {
		t.Fatalf("commit = %v", commit)
	}
	if calls := stt.calls.Load(); calls != 1 {
		t.Fatalf("total STT calls = %d, want 1", calls)
	}
}

type scriptedSTT struct {
	calls atomic.Int32
	fn    func(ctx context.Context, call int32, pcm []byte) (string, error)
}

func (s *scriptedSTT) Transcribe(ctx context.Context, pcm []byte) (string, error) {
	n := s.calls.Add(1)
	return s.fn(ctx, n, pcm)
}
func (s *scriptedSTT) Close() {}

// TestInFlightQuietProbeAwaitedAtEndpointCap verifies that when endpointCap
// (1,200 ms) fires while a quiet probe covering lastVoicedAt is still in
// flight, commit awaits that in-flight probe instead of launching a duplicate
// STT request.
func TestInFlightQuietProbeAwaitedAtEndpointCap(t *testing.T) {
	probeStarted := make(chan struct{})
	releaseProbe := make(chan struct{})
	stt := &scriptedSTT{
		fn: func(ctx context.Context, call int32, _ []byte) (string, error) {
			if call == 1 {
				close(probeStarted)
				select {
				case <-releaseProbe:
					return "reused in flight", nil
				case <-ctx.Done():
					return "", ctx.Err()
				}
			}
			return "duplicate call should not happen", nil
		},
	}
	e := startEdgeWithSTT(t, stt)
	b := dialBrain(t, e)
	b.waitFor("ready")
	hw := dialHardware(t, e, "vocat-inflight")
	defer hw.close()
	b.waitFor("terminal.connected")

	b.rpc("rec-1", map[string]any{"cmd": "terminal.rec_start", "terminal_id": "vocat-inflight"})
	hw.readCtrl(t)

	// Speak 1 s, then send 200 ms of silence to launch the quiet probe.
	hw.rtp(tone(audio.SampleRate))
	hw.rtp(make([]byte, audio.SampleRate*2*20/100))
	select {
	case <-probeStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("quiet probe never started")
	}

	// Push silence past endpointCap (1,200 ms total silence) while probe is still
	// in flight -> commit() must send RecOpStop and await probeCh rather than
	// cancelling it and calling Transcribe a second time.
	hw.rtp(make([]byte, audio.SampleRate*2*110/100))
	stop := hw.readCtrl(t)
	if stop.Op != proto.RecOpStop {
		t.Fatalf("expected RecOpStop at endpointCap, got %+v", stop)
	}
	hw.recEnd(stop.Session, 0)

	// Give commit a moment to reach the select on inFlight, then release probe 1.
	time.Sleep(50 * time.Millisecond)
	close(releaseProbe)

	commit := b.waitFor("turn.commit")
	if commit["transcript"] != "reused in flight" {
		t.Fatalf("commit = %v", commit)
	}
	if calls := stt.calls.Load(); calls != 1 {
		t.Fatalf("total STT calls = %d, want 1 (in-flight probe was not reused)", calls)
	}
}

// TestInFlightQuietProbeFallbackAndCancel verifies both fallback when an
// awaited in-flight probe fails and immediate abort on user cancel.
func TestInFlightQuietProbeFallbackAndCancel(t *testing.T) {
	t.Run("fallback_on_error", func(t *testing.T) {
		probeStarted := make(chan struct{})
		releaseProbe := make(chan struct{})
		stt := &scriptedSTT{
			fn: func(ctx context.Context, call int32, _ []byte) (string, error) {
				if call == 1 {
					close(probeStarted)
					select {
					case <-releaseProbe:
						return "", errors.New("transient error")
					case <-ctx.Done():
						return "", ctx.Err()
					}
				}
				return "fallback transcript", nil
			},
		}
		e := startEdgeWithSTT(t, stt)
		b := dialBrain(t, e)
		b.waitFor("ready")
		hw := dialHardware(t, e, "vocat-fallback")
		defer hw.close()
		b.waitFor("terminal.connected")

		b.rpc("rec-1", map[string]any{"cmd": "terminal.rec_start", "terminal_id": "vocat-fallback"})
		hw.readCtrl(t)
		hw.rtp(tone(audio.SampleRate))
		hw.rtp(make([]byte, audio.SampleRate*2*20/100))
		<-probeStarted
		hw.rtp(make([]byte, audio.SampleRate*2*110/100))
		stop := hw.readCtrl(t)
		hw.recEnd(stop.Session, 0)
		close(releaseProbe)

		commit := b.waitFor("turn.commit")
		if commit["transcript"] != "fallback transcript" {
			t.Fatalf("commit = %v", commit)
		}
		if calls := stt.calls.Load(); calls != 2 {
			t.Fatalf("calls = %d, want 2 (1 failed probe + 1 fallback)", calls)
		}
	})

	t.Run("cancel_aborts_awaited_probe", func(t *testing.T) {
		probeStarted := make(chan struct{})
		probeAborted := make(chan struct{})
		stt := &scriptedSTT{
			fn: func(ctx context.Context, _ int32, _ []byte) (string, error) {
				close(probeStarted)
				<-ctx.Done()
				close(probeAborted)
				return "", ctx.Err()
			},
		}
		e := startEdgeWithSTT(t, stt)
		b := dialBrain(t, e)
		b.waitFor("ready")
		hw := dialHardware(t, e, "vocat-cancel-inflight")
		defer hw.close()
		b.waitFor("terminal.connected")

		b.rpc("rec-1", map[string]any{"cmd": "terminal.rec_start", "terminal_id": "vocat-cancel-inflight"})
		hw.readCtrl(t)
		hw.rtp(tone(audio.SampleRate))
		hw.rtp(make([]byte, audio.SampleRate*2*20/100))
		<-probeStarted
		// Trigger commit via endpointCap so commit() is awaiting probeCh.
		hw.rtp(make([]byte, audio.SampleRate*2*110/100))
		hw.readCtrl(t)

		cancelAt := time.Now()
		b.rpc("cancel-1", map[string]any{"cmd": "terminal.rec_cancel", "terminal_id": "vocat-cancel-inflight"})
		select {
		case <-probeAborted:
		case <-time.After(time.Second):
			t.Fatal("user cancel did not abort in-flight probe")
		}
		ev := b.waitFor("turn.cancel")
		if ev["reason"] != "user" {
			t.Fatalf("cancel event = %v, want reason=user", ev)
		}
		if time.Since(cancelAt) > 500*time.Millisecond {
			t.Fatalf("abort took %s, want < 500ms", time.Since(cancelAt))
		}
	})
}

// TestCompanionNamePromptFlowsToConsoleSTT verifies that terminal.render caches
// the last non-empty CompanionName (surviving subsequent menu renders) and
// forwards it to ConsoleSTT as the Whisper prompt field.
func TestCompanionNamePromptFlowsToConsoleSTT(t *testing.T) {
	t.Setenv("OPENCODE_API_KEY", "test-key")
	t.Setenv("LARK_STT_PROMPT", "")

	var gotPrompt atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		gotPrompt.Store(r.FormValue("prompt"))
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"text": " Hey Cake, good morning.",
			"segments": []map[string]any{
				{"text": " Hey Cake, good morning.", "no_speech_prob": 0.05},
			},
		})
	}))
	defer srv.Close()

	auth := audio.NewConsoleAuth(audio.ConsoleAuthConfig{BaseURL: srv.URL})
	stt := audio.NewConsoleSTT(auth, audio.ConsoleSTTConfig{})
	e := startEdgeWithSTT(t, stt)

	b := dialBrain(t, e)
	b.waitFor("ready")
	hw := dialHardware(t, e, "vocat-prompt")
	defer hw.close()
	b.waitFor("terminal.connected")

	// Render home with CompanionName, then render menu without CompanionName.
	b.rpc("render-home", map[string]any{
		"cmd": "terminal.render", "terminal_id": "vocat-prompt",
		"screen": map[string]any{"kind": "home", "companion_name": "Cake", "status": "idle"},
	})
	hw.read(proto.MsgFrame)
	b.rpc("render-menu", map[string]any{
		"cmd": "terminal.render", "terminal_id": "vocat-prompt",
		"screen": map[string]any{"kind": "menu", "page": 0},
	})
	hw.read(proto.MsgFrame)

	b.rpc("rec-1", map[string]any{"cmd": "terminal.rec_start", "terminal_id": "vocat-prompt"})
	hw.readCtrl(t)
	hw.rtp(tone(audio.SampleRate))
	hw.rtp(make([]byte, audio.SampleRate*2*50/100))

	commit := b.waitFor("turn.commit")
	if commit["transcript"] != "Hey Cake, good morning." {
		t.Fatalf("commit = %v", commit)
	}
	if p, _ := gotPrompt.Load().(string); p != "Cake." {
		t.Fatalf("Whisper prompt = %q, want %q", p, "Cake.")
	}
}
