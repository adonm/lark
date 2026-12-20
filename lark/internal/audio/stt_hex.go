package audio

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	DefaultHexSTTModel    = "parakeet_unified_en"
	DefaultHexSTTLang     = "en"
	hexDefaultStartWait   = 15 * time.Second
	hexDefaultPrepareWait = 5 * time.Minute
	hexShutdownGrace      = 5 * time.Second
	maxHexResponseBytes   = 4 << 20
	maxHexStderrLines     = 8
)

// HexSTTConfig configures the embedded local Hex transcription service client.
type HexSTTConfig struct {
	Binary         string        // overrides LARK_HEX_BIN (default: PATH "hex" or ~/.local/bin/hex)
	Args           []string      // optional args override (default: ["service", "--embedded"])
	Model          string        // overrides LARK_STT_MODEL (default "parakeet_unified_en")
	Lang           string        // overrides LARK_STT_LANG (default "en")
	LangSet        bool          // when true, respect Lang even if empty
	StartupTimeout time.Duration // bounds waiting for the ready JSON line (default 15s)
	PrepareTimeout time.Duration // bounds POST /models/{id}/prepare (default 5m)
}

type hexReadyMessage struct {
	Type       string `json:"type"`
	URL        string `json:"url"`
	Token      string `json:"token"`
	APIVersion string `json:"apiVersion"`
	PID        int    `json:"pid"`
}

type hexPrepareEvent struct {
	Type    string `json:"type"`
	Message string `json:"message"`
	Error   string `json:"error"`
	Code    string `json:"code"`
}

type hexTranscribeResponse struct {
	Transcript string `json:"transcript"`
	DurationMs int64  `json:"durationMs"`
}

type hexChild struct {
	cmd      *exec.Cmd
	stdin    io.WriteCloser
	url      string
	token    string
	done     chan struct{}
	waitErr  error
	stderrMu sync.Mutex
	stderr   []string
}

func (c *hexChild) appendStderr(line string) {
	line = strings.TrimSpace(line)
	if line == "" {
		return
	}
	c.stderrMu.Lock()
	if len(c.stderr) >= maxHexStderrLines {
		copy(c.stderr, c.stderr[1:])
		c.stderr[len(c.stderr)-1] = line
	} else {
		c.stderr = append(c.stderr, line)
	}
	c.stderrMu.Unlock()
}

func (c *hexChild) stderrTail() string {
	c.stderrMu.Lock()
	defer c.stderrMu.Unlock()
	return strings.Join(c.stderr, " | ")
}

func (c *hexChild) alive() bool {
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

func (c *hexChild) stop() {
	if c == nil {
		return
	}
	if c.stdin != nil {
		_ = c.stdin.Close()
	}
	select {
	case <-c.done:
		return
	case <-time.After(hexShutdownGrace):
		if c.cmd != nil && c.cmd.Process != nil {
			_ = c.cmd.Process.Kill()
		}
		<-c.done
	}
}

// HexSTT transcribes 16 kHz mono s16le PCM through a child `hex service --embedded`
// helper over loopback HTTP (Hex API v2). Calls are serialized because Hex's
// native service enforces single-request admission; closing HexSTT releases the
// stdin lifetime lease so the helper shuts down cleanly.
type HexSTT struct {
	bin            string
	args           []string
	model          string
	lang           string
	startupTimeout time.Duration
	prepareTimeout time.Duration
	client         *http.Client

	sem       chan struct{} // 1-slot cancelable admission gate
	procMu    sync.Mutex
	child     *hexChild
	closed    atomic.Bool
	closeCh   chan struct{}
	closeOnce sync.Once
}

// NewHexSTT starts a `hex service --embedded` helper and prepares the configured
// model so it is warm and ready for low-latency Transcribe calls.
func NewHexSTT(ctx context.Context, cfg HexSTTConfig) (*HexSTT, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	bin, err := resolveHexBinary(cfg.Binary)
	if err != nil {
		return nil, err
	}
	args := cfg.Args
	if len(args) == 0 {
		args = []string{"service", "--embedded"}
	} else {
		args = append([]string(nil), args...)
	}
	model := strings.TrimSpace(cfg.Model)
	if model == "" {
		model = env("LARK_STT_MODEL", DefaultHexSTTModel)
	}
	lang := strings.TrimSpace(cfg.Lang)
	if !cfg.LangSet && lang == "" {
		lang = env("LARK_STT_LANG", DefaultHexSTTLang)
	}
	startupTimeout := cfg.StartupTimeout
	if startupTimeout <= 0 {
		startupTimeout = hexDefaultStartWait
	}
	prepareTimeout := cfg.PrepareTimeout
	if prepareTimeout <= 0 {
		prepareTimeout = hexDefaultPrepareWait
	}

	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.MaxIdleConns = 4
	tr.MaxIdleConnsPerHost = 2
	tr.IdleConnTimeout = 90 * time.Second

	s := &HexSTT{
		bin:            bin,
		args:           args,
		model:          model,
		lang:           lang,
		startupTimeout: startupTimeout,
		prepareTimeout: prepareTimeout,
		client:         &http.Client{Transport: tr},
		sem:            make(chan struct{}, 1),
		closeCh:        make(chan struct{}),
	}

	child, err := s.startAndPrepare(ctx)
	if err != nil {
		s.client.CloseIdleConnections()
		return nil, err
	}
	s.child = child
	return s, nil
}

func resolveHexBinary(explicit string) (string, error) {
	if p := strings.TrimSpace(explicit); p != "" {
		if _, err := os.Stat(p); err == nil {
			return p, nil
		}
		if found, err := exec.LookPath(p); err == nil {
			return found, nil
		}
		return "", fmt.Errorf("hex binary %q not found", p)
	}
	if envBin := strings.TrimSpace(os.Getenv("LARK_HEX_BIN")); envBin != "" {
		if _, err := os.Stat(envBin); err == nil {
			return envBin, nil
		}
		if found, err := exec.LookPath(envBin); err == nil {
			return found, nil
		}
		return "", fmt.Errorf("LARK_HEX_BIN %q not found", envBin)
	}
	if found, err := exec.LookPath("hex"); err == nil {
		return found, nil
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidate := filepath.Join(home, ".local", "bin", "hex")
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate, nil
		}
	}
	return "", errors.New("hex binary not found; install Hex (https://anoma.ly/hex/install-linux.sh) or set LARK_HEX_BIN")
}

func (s *HexSTT) startAndPrepare(ctx context.Context) (*hexChild, error) {
	child, err := s.spawnChild(ctx)
	if err != nil {
		return nil, err
	}
	prepCtx, cancel := context.WithTimeout(ctx, s.prepareTimeout)
	defer cancel()
	if err := s.prepareModel(prepCtx, child); err != nil {
		child.stop()
		return nil, err
	}
	return child, nil
}

func (s *HexSTT) spawnChild(ctx context.Context) (*hexChild, error) {
	cmd := exec.Command(s.bin, s.args...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("hex STT stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("hex STT stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("hex STT stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("hex STT start %s: %w", s.bin, err)
	}

	child := &hexChild{
		cmd:   cmd,
		stdin: stdin,
		done:  make(chan struct{}),
	}

	stderrDone := make(chan struct{})
	go func() {
		defer close(stderrDone)
		sc := bufio.NewScanner(stderr)
		sc.Buffer(make([]byte, 0, 4096), 64*1024)
		for sc.Scan() {
			child.appendStderr(sc.Text())
		}
	}()

	type readyRes struct {
		msg hexReadyMessage
		err error
	}
	readyCh := make(chan readyRes, 1)
	go func() {
		defer io.Copy(io.Discard, stdout)
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 0, 4096), 64*1024)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if line == "" {
				continue
			}
			var msg hexReadyMessage
			if err := json.Unmarshal([]byte(line), &msg); err != nil {
				readyCh <- readyRes{err: fmt.Errorf("hex STT ready decode %q: %w", line, err)}
				return
			}
			if msg.Type != "ready" || msg.URL == "" || msg.Token == "" {
				readyCh <- readyRes{err: fmt.Errorf("hex STT unexpected handshake: %s", line)}
				return
			}
			readyCh <- readyRes{msg: msg}
			return
		}
		if err := sc.Err(); err != nil {
			readyCh <- readyRes{err: fmt.Errorf("hex STT stdout read: %w", err)}
			return
		}
		readyCh <- readyRes{err: errors.New("hex STT exited before ready")}
	}()

	go func() {
		<-stderrDone
		child.waitErr = cmd.Wait()
		close(child.done)
	}()

	startCtx, cancel := context.WithTimeout(ctx, s.startupTimeout)
	defer cancel()

	select {
	case res := <-readyCh:
		if res.err != nil {
			child.stop()
			if tail := child.stderrTail(); tail != "" {
				return nil, fmt.Errorf("%w (%s)", res.err, tail)
			}
			return nil, res.err
		}
		child.url = strings.TrimRight(res.msg.URL, "/")
		child.token = res.msg.Token
		return child, nil
	case <-startCtx.Done():
		child.stop()
		if tail := child.stderrTail(); tail != "" {
			return nil, fmt.Errorf("hex STT startup: %w (%s)", startCtx.Err(), tail)
		}
		return nil, fmt.Errorf("hex STT startup: %w", startCtx.Err())
	}
}

func (s *HexSTT) prepareModel(ctx context.Context, child *hexChild) error {
	endpoint := fmt.Sprintf("%s/models/%s/prepare", child.url, url.PathEscape(s.model))
	if s.lang != "" {
		endpoint += "?language=" + url.QueryEscape(s.lang)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(nil))
	if err != nil {
		return fmt.Errorf("hex STT prepare request: %w", err)
	}
	req.ContentLength = 0
	req.Header.Set("Authorization", "Bearer "+child.token)

	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("hex STT prepare %s: %w", s.model, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("hex STT prepare %s: HTTP %d: %s", s.model, resp.StatusCode, strings.TrimSpace(string(snippet)))
	}

	sc := bufio.NewScanner(io.LimitReader(resp.Body, maxHexResponseBytes))
	sc.Buffer(make([]byte, 0, 4096), 256*1024)
	sawOK := false
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if payload == "" {
			continue
		}
		var ev hexPrepareEvent
		if err := json.Unmarshal([]byte(payload), &ev); err != nil {
			continue
		}
		switch ev.Type {
		case "ok":
			sawOK = true
		case "error":
			msg := strings.TrimSpace(ev.Message)
			if msg == "" {
				msg = strings.TrimSpace(ev.Error)
			}
			if msg == "" {
				msg = strings.TrimSpace(ev.Code)
			}
			if msg == "" {
				msg = payload
			}
			return fmt.Errorf("hex STT prepare %s: %s", s.model, msg)
		}
	}
	if err := sc.Err(); err != nil {
		return fmt.Errorf("hex STT prepare %s read: %w", s.model, err)
	}
	if !sawOK {
		return fmt.Errorf("hex STT prepare %s ended without ok event", s.model)
	}
	return nil
}

// Transcribe encodes 16 kHz mono s16le PCM to an in-memory WAV and submits it
// to the embedded local Hex transcription helper.
func (s *HexSTT) Transcribe(ctx context.Context, pcm []byte) (string, error) {
	if s == nil || s.closed.Load() {
		return "", errors.New("hex STT is closed")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	pcm = pcm[:len(pcm)&^1]
	if isSilentPCM(pcm) {
		return "", nil
	}

	select {
	case s.sem <- struct{}{}:
		defer func() { <-s.sem }()
	case <-ctx.Done():
		return "", ctx.Err()
	case <-s.closeCh:
		return "", errors.New("hex STT is closed")
	}

	if s.closed.Load() {
		return "", errors.New("hex STT is closed")
	}

	child, err := s.ensureChild(ctx)
	if err != nil {
		return "", err
	}

	wav := encodeWAV16(pcm)
	q := url.Values{}
	q.Set("model", s.model)
	if s.lang != "" {
		q.Set("language", s.lang)
	}
	endpoint := child.url + "/transcriptions?" + q.Encode()

	// Hex's native helper enforces single-request admission and cannot interrupt
	// an in-flight inference when a prior probe's HTTP request is cancelled; retry
	// transient 429 queue-full responses until the prior GPU call drains (~200ms).
	backoff := 40 * time.Millisecond
	for {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(wav))
		if err != nil {
			return "", fmt.Errorf("hex STT request: %w", err)
		}
		req.Header.Set("Authorization", "Bearer "+child.token)
		req.Header.Set("Content-Type", "audio/wav")

		resp, err := s.client.Do(req)
		if err != nil {
			return "", fmt.Errorf("hex STT transcribe: %w", err)
		}
		if resp.StatusCode == http.StatusTooManyRequests {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 512))
			_ = resp.Body.Close()
			timer := time.NewTimer(backoff)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				return "", ctx.Err()
			case <-s.closeCh:
				timer.Stop()
				return "", errors.New("hex STT is closed")
			}
			if backoff < 100*time.Millisecond {
				backoff = min(100*time.Millisecond, backoff+20*time.Millisecond)
			}
			continue
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
			return "", fmt.Errorf("hex STT: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(snippet)))
		}

		body, err := io.ReadAll(io.LimitReader(resp.Body, maxHexResponseBytes))
		if err != nil {
			return "", fmt.Errorf("hex STT read: %w", err)
		}
		var parsed hexTranscribeResponse
		if err := json.Unmarshal(body, &parsed); err != nil {
			return "", fmt.Errorf("hex STT decode: %w", err)
		}
		return strings.TrimSpace(parsed.Transcript), nil
	}
}

func (s *HexSTT) ensureChild(ctx context.Context) (*hexChild, error) {
	s.procMu.Lock()
	child := s.child
	s.procMu.Unlock()
	if child.alive() {
		return child, nil
	}
	if s.closed.Load() {
		return nil, errors.New("hex STT is closed")
	}
	fresh, err := s.startAndPrepare(ctx)
	if err != nil {
		return nil, err
	}
	s.procMu.Lock()
	if s.closed.Load() {
		s.procMu.Unlock()
		fresh.stop()
		return nil, errors.New("hex STT is closed")
	}
	old := s.child
	s.child = fresh
	s.procMu.Unlock()
	if old != nil && old != fresh {
		old.stop()
	}
	return fresh, nil
}

// Close stops the embedded Hex helper cleanly by closing its stdin lease.
func (s *HexSTT) Close() {
	if s == nil {
		return
	}
	s.closeOnce.Do(func() {
		s.closed.Store(true)
		close(s.closeCh)
		s.procMu.Lock()
		child := s.child
		s.child = nil
		s.procMu.Unlock()
		if child != nil {
			child.stop()
		}
		if s.client != nil {
			s.client.CloseIdleConnections()
		}
	})
}

func encodeWAV16(pcm []byte) []byte {
	hdr := WavHeader(len(pcm))
	out := make([]byte, len(hdr)+len(pcm))
	copy(out, hdr[:])
	copy(out[len(hdr):], pcm)
	return out
}

func isSilentPCM(pcm []byte) bool {
	if len(pcm) == 0 {
		return true
	}
	for _, b := range pcm {
		if b != 0 {
			return false
		}
	}
	return true
}
