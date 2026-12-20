package edge

import (
	"context"
	"fmt"
	"path/filepath"
	"runtime"
	"sync"

	"lark/internal/audio"
)

// Transcriber is the persistent speech-to-text backend. Production uses
// local Hex (`hex service --embedded`); tests inject a deterministic fake.
type Transcriber interface {
	Transcribe(context.Context, []byte) (string, error)
	Close()
}

// Synthesizer is the persistent TTS backend. Generate must be safe to call
// from one stream goroutine at a time; the edge serializes per stream.
type Synthesizer interface {
	Generate(ctx context.Context, text string, voice audio.Voice) ([]float32, int, error)
	Close()
}

// TurnDetector predicts whether an utterance is semantically complete.
type TurnDetector interface {
	PredictPCM16([]byte) (float32, error)
	Close()
}

// VAD is one capture's voice-activity detector, reset between turns.
type VAD interface {
	Detect([]byte) bool
	Close()
}

// VADFactory builds a pooled detector for a new capture.
type VADFactory func() VAD

var modelNames = []string{"stt", "tts", "smart_turn", "silero"}

const (
	sileroModel  = "silero_vad_v6.3.onnx"
	sileroSHA256 = "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31"
)

// Models holds the loaded speech backends and their public state. Loading is
// concurrent; the ready event carries a consistent snapshot.
type Models struct {
	mu      sync.RWMutex
	closed  bool
	auth    *audio.ConsoleAuth
	stt     Transcriber
	tts     Synthesizer
	turn    TurnDetector
	vad     VADFactory
	vadPool *sileroVADPool
	state   map[string]string
	errs    map[string]string
}

func newModels() *Models {
	m := &Models{
		vadPool: newSileroVADPool(sileroPoolCap),
		state:   make(map[string]string),
		errs:    make(map[string]string),
	}
	for _, name := range modelNames {
		m.state[name] = "loading"
	}
	return m
}

func (m *Models) install(cfg Config) error {
	for _, name := range modelNames {
		m.state[name] = "loading"
	}
	if cfg.Transcriber != nil {
		m.stt, m.state["stt"] = cfg.Transcriber, "ready"
	}
	if cfg.Synthesizer != nil {
		m.tts, m.state["tts"] = cfg.Synthesizer, "ready"
	}
	if cfg.TurnDetector != nil {
		m.turn, m.state["smart_turn"] = cfg.TurnDetector, "ready"
	}
	if cfg.VADFactory != nil {
		m.vad, m.state["silero"] = cfg.VADFactory, "ready"
	}
	if cfg.DisableModels {
		for _, name := range modelNames {
			if m.state[name] == "loading" {
				m.state[name] = "disabled"
			}
		}
	}
	return nil
}

func (m *Models) setReady(name string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.state[name] = "ready"
	delete(m.errs, name)
}

func (m *Models) setError(name string, err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.state[name] = "error"
	if err != nil {
		m.errs[name] = err.Error()
	}
}

func (m *Models) snapshot() map[string]any {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make(map[string]any, len(m.state))
	for _, name := range modelNames {
		entry := map[string]any{"state": m.state[name]}
		if e := m.errs[name]; e != "" {
			entry["error"] = e
		}
		out[name] = entry
	}
	return out
}

func (m *Models) transcriber() Transcriber {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.stt
}

func (m *Models) synthesizer() Synthesizer {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.tts
}

func (m *Models) turnDetector() TurnDetector {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.turn
}

func (m *Models) newVAD() VAD {
	m.mu.RLock()
	f := m.vad
	m.mu.RUnlock()
	if f == nil {
		return nil
	}
	return f()
}

func (m *Models) consoleAuth(dataDir string) *audio.ConsoleAuth {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.auth == nil {
		m.auth = audio.NewConsoleAuth(audio.ConsoleAuthConfig{DataDir: dataDir})
	}
	return m.auth
}

func (m *Models) load(ctx context.Context, name, dataDir string) error {
	switch name {
	case "stt":
		if m.transcriber() != nil {
			return nil
		}
		stt, err := audio.NewHexSTT(ctx, audio.HexSTTConfig{})
		if err != nil {
			return err
		}
		m.mu.Lock()
		if !m.closed && m.stt == nil {
			m.stt = stt
		} else {
			stt.Close()
		}
		m.mu.Unlock()
	case "tts":
		if m.synthesizer() != nil {
			return nil
		}
		auth := m.consoleAuth(dataDir)
		if err := auth.Ready(); err != nil {
			return err
		}
		tts := audio.NewConsoleTTS(auth, audio.ConsoleTTSConfig{})
		m.mu.Lock()
		if m.tts == nil {
			m.tts = tts
		} else {
			tts.Close()
		}
		m.mu.Unlock()
	case "smart_turn":
		if m.turnDetector() != nil {
			return nil
		}
		path := filepath.Join(dataDir, "stt-models", audio.SmartTurnModel)
		engine, err := audio.Open(path, min(4, runtime.GOMAXPROCS(0)))
		if err != nil {
			return err
		}
		m.mu.Lock()
		if m.turn == nil {
			m.turn = engine
		} else {
			engine.Close()
		}
		m.mu.Unlock()
	case "silero":
		m.mu.RLock()
		hasVAD := m.vad != nil
		m.mu.RUnlock()
		if hasVAD {
			return nil
		}
		path := filepath.Join(dataDir, "stt-models", sileroModel)
		if err := audio.VerifyFileSHA256(path, sileroSHA256,
			"cannot read Silero v6.3 model; run scripts/setup-host.sh",
			"Silero model does not match the pinned Silero v6.3 ONNX",
		); err != nil {
			return err
		}
		probe := newSileroVADFromPool(m.vadPool, path)
		if probe == nil {
			return fmt.Errorf("could not load Silero v6.3 model from %s", path)
		}
		probe.Close()
		m.mu.Lock()
		if m.vad == nil {
			pool := m.vadPool
			m.vad = func() VAD { return newSileroVADFromPool(pool, path) }
		}
		m.mu.Unlock()
	default:
		return fmt.Errorf("unknown model %q", name)
	}
	return nil
}

func (m *Models) close() {
	m.mu.Lock()
	m.closed = true
	stt, tts, turn, vadPool, auth := m.stt, m.tts, m.turn, m.vadPool, m.auth
	m.stt, m.tts, m.turn, m.auth = nil, nil, nil, nil
	m.mu.Unlock()
	if stt != nil {
		stt.Close()
	}
	if tts != nil {
		tts.Close()
	}
	if turn != nil {
		turn.Close()
	}
	if vadPool != nil {
		vadPool.Close()
	}
	if auth != nil {
		auth.Close()
	}
}
