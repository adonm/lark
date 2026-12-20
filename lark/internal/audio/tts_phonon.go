package audio

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"
)

const (
	PhononTTSRate         = 24000
	DefaultPhononTTSLang  = "en"
	DefaultPhononTTSQuant = "q8_0"
	phononTTSChunkBytes   = 4096 // ~85 ms of 24 kHz s16le mono PCM
	phononDefaultStart    = 5 * time.Minute
	phononShutdownGrace   = 5 * time.Second
	maxPhononStderrLines  = 10
)

// PhononTTSConfig configures the local Gradium Phonon TTS client (`ptts-openai-server`).
type PhononTTSConfig struct {
	Binary         string        // overrides LARK_PHONON_BIN (default: <dataDir>/bin/ptts-openai-server or PATH)
	Args           []string      // optional args override for tests
	BaseURL        string        // optional existing server URL (overrides LARK_PHONON_URL; skips spawning)
	DataDir        string        // Lark data directory for bin/ptts-openai-server lookup
	Model          string        // overrides LARK_TTS_MODEL (empty uses Phonon default hf://gradium/phonon-31m-en)
	Lang           string        // overrides LARK_TTS_LANG (default "en")
	Quant          string        // overrides LARK_PHONON_QUANT (default "q8_0")
	StartupTimeout time.Duration // bounds waiting for /health on startup (default 5m)
}

type phononChild struct {
	cmd      *exec.Cmd
	url      string
	done     chan struct{}
	waitErr  error
	stderrMu sync.Mutex
	stderr   []string
}

func (c *phononChild) appendStderr(line string) {
	line = strings.TrimSpace(line)
	if line == "" {
		return
	}
	c.stderrMu.Lock()
	if len(c.stderr) >= maxPhononStderrLines {
		copy(c.stderr, c.stderr[1:])
		c.stderr[len(c.stderr)-1] = line
	} else {
		c.stderr = append(c.stderr, line)
	}
	c.stderrMu.Unlock()
}

func (c *phononChild) stderrTail() string {
	c.stderrMu.Lock()
	defer c.stderrMu.Unlock()
	return strings.Join(c.stderr, " | ")
}

func (c *phononChild) alive() bool {
	if c == nil {
		return false
	}
	select {
	case <-c.done:
		return false
	default:
		return true
	}
}

func (c *phononChild) stop() {
	if c == nil {
		return
	}
	if c.cmd != nil && c.cmd.Process != nil {
		_ = c.cmd.Process.Signal(syscall.SIGTERM)
	}
	select {
	case <-c.done:
		return
	case <-time.After(phononShutdownGrace):
		if c.cmd != nil && c.cmd.Process != nil {
			_ = c.cmd.Process.Kill()
		}
		<-c.done
	}
}

// PhononTTS synthesizes streaming 24 kHz mono PCM via a local `ptts-openai-server`
// child process (or an explicit BaseURL).
type PhononTTS struct {
	bin            string
	customArgs     []string
	staticURL      string
	model          string
	lang           string
	quant          string
	startupTimeout time.Duration
	client         *http.Client

	procMu    sync.Mutex
	child     *phononChild
	closed    atomic.Bool
	closeOnce sync.Once
}

// NewPhononTTS starts (or connects to) a local `ptts-openai-server` and waits
// until `/health` reports ready.
func NewPhononTTS(ctx context.Context, cfg PhononTTSConfig) (*PhononTTS, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	staticURL := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if staticURL == "" {
		staticURL = strings.TrimRight(strings.TrimSpace(os.Getenv("LARK_PHONON_URL")), "/")
	}

	var bin string
	if staticURL == "" {
		var err error
		bin, err = resolvePhononBinary(cfg.Binary, cfg.DataDir)
		if err != nil {
			return nil, err
		}
	}

	model := strings.TrimSpace(cfg.Model)
	if model == "" {
		model = strings.TrimSpace(os.Getenv("LARK_TTS_MODEL"))
	}
	lang := strings.TrimSpace(cfg.Lang)
	if lang == "" {
		lang = env("LARK_TTS_LANG", DefaultPhononTTSLang)
	}
	quant := strings.TrimSpace(cfg.Quant)
	if quant == "" {
		quant = env("LARK_PHONON_QUANT", DefaultPhononTTSQuant)
	}
	startupTimeout := cfg.StartupTimeout
	if startupTimeout <= 0 {
		startupTimeout = phononDefaultStart
	}

	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.MaxIdleConns = 8
	tr.MaxIdleConnsPerHost = 4
	tr.IdleConnTimeout = 90 * time.Second

	t := &PhononTTS{
		bin:            bin,
		customArgs:     append([]string(nil), cfg.Args...),
		staticURL:      staticURL,
		model:          model,
		lang:           lang,
		quant:          quant,
		startupTimeout: startupTimeout,
		client:         &http.Client{Transport: tr},
	}

	if staticURL == "" {
		child, err := t.spawnChild(ctx)
		if err != nil {
			t.client.CloseIdleConnections()
			return nil, err
		}
		t.child = child
	}
	return t, nil
}

func resolvePhononBinary(explicit, dataDir string) (string, error) {
	check := func(p string) (string, bool) {
		p = strings.TrimSpace(p)
		if p == "" {
			return "", false
		}
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p, true
		}
		if found, err := exec.LookPath(p); err == nil {
			return found, true
		}
		return "", false
	}
	if p, ok := check(explicit); ok {
		return p, nil
	}
	if explicit != "" {
		return "", fmt.Errorf("phonon binary %q not found", explicit)
	}
	if envBin := strings.TrimSpace(os.Getenv("LARK_PHONON_BIN")); envBin != "" {
		if p, ok := check(envBin); ok {
			return p, nil
		}
		return "", fmt.Errorf("LARK_PHONON_BIN %q not found", envBin)
	}
	if d := strings.TrimSpace(dataDir); d != "" {
		if p, ok := check(filepath.Join(d, "bin", "ptts-openai-server")); ok {
			return p, nil
		}
	}
	if found, err := exec.LookPath("ptts-openai-server"); err == nil {
		return found, nil
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		for _, cand := range []string{
			filepath.Join(home, ".local", "share", "lark", "bin", "ptts-openai-server"),
			filepath.Join(home, ".local", "bin", "ptts-openai-server"),
		} {
			if p, ok := check(cand); ok {
				return p, nil
			}
		}
	}
	return "", errors.New("ptts-openai-server binary not found; install via cargo install --git https://github.com/gradium-ai/xn-ptts --tag v0.9.0 ptts-openai-server --root ~/.local/share/lark or set LARK_PHONON_BIN")
}

func pickLoopbackAddr() (string, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return addr, nil
}

func (t *PhononTTS) spawnChild(ctx context.Context) (*phononChild, error) {
	addr, err := pickLoopbackAddr()
	if err != nil {
		return nil, fmt.Errorf("phonon TTS pick port: %w", err)
	}
	var args []string
	if len(t.customArgs) > 0 {
		args = make([]string, len(t.customArgs))
		for i, a := range t.customArgs {
			args[i] = strings.ReplaceAll(a, "{addr}", addr)
		}
	} else {
		args = []string{
			"--addr", addr,
			"--lang", t.lang,
			"--quant", t.quant,
			"--voice", DefaultVoice,
			"--max-concurrent-requests", "2",
			"--ignore-speed",
		}
		if t.model != "" {
			args = append(args, "--model", t.model)
		}
	}

	cmd := exec.Command(t.bin, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("phonon TTS stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, fmt.Errorf("phonon TTS stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("phonon TTS start %s: %w", t.bin, err)
	}

	child := &phononChild{
		cmd:  cmd,
		url:  "http://" + addr,
		done: make(chan struct{}),
	}

	var drainWG sync.WaitGroup
	drainWG.Add(2)
	drain := func(r io.Reader) {
		defer drainWG.Done()
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 0, 4096), 64*1024)
		for sc.Scan() {
			child.appendStderr(sc.Text())
		}
	}
	go drain(stdout)
	go drain(stderr)
	go func() {
		drainWG.Wait()
		child.waitErr = cmd.Wait()
		close(child.done)
	}()

	startCtx, cancel := context.WithTimeout(ctx, t.startupTimeout)
	defer cancel()

	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()

	for {
		if t.probeHealth(startCtx, child.url) {
			return child, nil
		}
		select {
		case <-child.done:
			tail := child.stderrTail()
			if tail != "" {
				return nil, fmt.Errorf("phonon TTS exited before ready: %v (%s)", child.waitErr, tail)
			}
			return nil, fmt.Errorf("phonon TTS exited before ready: %v", child.waitErr)
		case <-startCtx.Done():
			child.stop()
			if tail := child.stderrTail(); tail != "" {
				return nil, fmt.Errorf("phonon TTS startup: %w (%s)", startCtx.Err(), tail)
			}
			return nil, fmt.Errorf("phonon TTS startup: %w", startCtx.Err())
		case <-ticker.C:
		}
	}
}

func (t *PhononTTS) probeHealth(ctx context.Context, baseURL string) bool {
	hctx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(hctx, http.MethodGet, baseURL+"/health", nil)
	if err != nil {
		return false
	}
	resp, err := t.client.Do(req)
	if err != nil {
		return false
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

func (t *PhononTTS) baseURL(ctx context.Context) (string, error) {
	if t.staticURL != "" {
		return t.staticURL, nil
	}
	t.procMu.Lock()
	child := t.child
	t.procMu.Unlock()
	if child.alive() {
		return child.url, nil
	}
	t.procMu.Lock()
	defer t.procMu.Unlock()
	if t.closed.Load() {
		return "", errors.New("phonon TTS is closed")
	}
	if t.child.alive() {
		return t.child.url, nil
	}
	fresh, err := t.spawnChild(ctx)
	if err != nil {
		return "", err
	}
	if t.closed.Load() {
		fresh.stop()
		return "", errors.New("phonon TTS is closed")
	}
	t.child = fresh
	return fresh.url, nil
}

// SampleRate returns the native Phonon PCM sample rate (24 kHz).
func (t *PhononTTS) SampleRate() int { return PhononTTSRate }

type phononTTSRequest struct {
	Input          string `json:"input"`
	Voice          string `json:"voice"`
	ResponseFormat string `json:"response_format"`
	Language       string `json:"language,omitempty"`
}

// Generate synthesizes the full utterance into a 24 kHz float32 buffer.
func (t *PhononTTS) Generate(ctx context.Context, text string, voice Voice) ([]float32, int, error) {
	var samples []float32
	rate, _, err := t.GenerateStream(ctx, text, voice, func(chunk []float32) bool {
		samples = append(samples, chunk...)
		return true
	})
	if err != nil {
		return nil, 0, err
	}
	return samples, rate, nil
}

// GenerateStream streams 24 kHz mono PCM from local Phonon TTS, delivering
// float32 sample chunks to emit as they arrive.
func (t *PhononTTS) GenerateStream(ctx context.Context, text string, voice Voice, emit func([]float32) bool) (int, bool, error) {
	if t == nil || t.closed.Load() {
		return 0, false, errors.New("phonon TTS is closed")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return 0, false, err
	}
	text = strings.TrimSpace(text)
	if !hasSpeakableText(text) {
		return PhononTTSRate, true, nil
	}
	voiceID := strings.TrimSpace(voice.ID)
	if voiceID == "" {
		voiceID = DefaultVoice
	}
	lang := strings.TrimSpace(voice.Lang)
	if lang == "" {
		lang = t.lang
	}

	base, err := t.baseURL(ctx)
	if err != nil {
		return 0, false, err
	}

	bodyBytes, err := json.Marshal(phononTTSRequest{
		Input:          text,
		Voice:          voiceID,
		ResponseFormat: "pcm",
		Language:       lang,
	})
	if err != nil {
		return 0, false, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/v1/audio/speech", bytes.NewReader(bodyBytes))
	if err != nil {
		return 0, false, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := t.client.Do(req)
	if err != nil {
		return 0, false, fmt.Errorf("phonon TTS request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return 0, false, fmt.Errorf("phonon TTS: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(snippet)))
	}

	raw := make([]byte, phononTTSChunkBytes+1)
	floats := make([]float32, 0, phononTTSChunkBytes/2)
	carry := 0
	for {
		n, readErr := resp.Body.Read(raw[carry : carry+phononTTSChunkBytes])
		total := carry + n
		if total >= 2 {
			pairs := total / 2
			floats = floats[:0]
			for i := range pairs {
				s := int16(binary.LittleEndian.Uint16(raw[i*2:]))
				floats = append(floats, float32(s)/32768.0)
			}
			if total%2 == 1 {
				raw[0] = raw[total-1]
				carry = 1
			} else {
				carry = 0
			}
			if emit != nil && !emit(floats) {
				return PhononTTSRate, true, nil
			}
		} else {
			carry = total
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return PhononTTSRate, true, nil
			}
			if ctx.Err() != nil {
				return PhononTTSRate, true, ctx.Err()
			}
			return PhononTTSRate, true, fmt.Errorf("phonon TTS stream read: %w", readErr)
		}
	}
}

// Close stops the local Phonon server cleanly.
func (t *PhononTTS) Close() {
	if t == nil {
		return
	}
	t.closeOnce.Do(func() {
		t.closed.Store(true)
		t.procMu.Lock()
		child := t.child
		t.child = nil
		t.procMu.Unlock()
		if child != nil {
			child.stop()
		}
		if t.client != nil {
			t.client.CloseIdleConnections()
		}
	})
}

func hasSpeakableText(text string) bool {
	for _, r := range text {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			return true
		}
	}
	return false
}
