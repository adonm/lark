package audio

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"unicode"
)

const (
	ConsoleTTSRate         = 24000
	DefaultConsoleTTSModel = "grok-voice-tts-1.0"
	DefaultConsoleTTSLang  = "en"
	minConsoleTTSSpeed     = 0.7
	maxConsoleTTSSpeed     = 1.5
	consoleTTSChunkBytes   = 4096 // ~85 ms of 24 kHz s16le mono PCM
)

// ConsoleTTSConfig configures the OpenCode Console Grok TTS client.
type ConsoleTTSConfig struct {
	Model   string  // overrides LARK_TTS_MODEL (default "grok-voice-tts-1.0")
	Lang    string  // overrides LARK_TTS_LANG (default "en"; supports "auto")
	LangSet bool    // when true, respect Lang even if empty
	Speed   float64 // overrides LARK_TTS_SPEED (clamped to 0.7..1.5; 0 uses default 1.0)
}

// ConsoleTTS synthesizes streaming 24 kHz mono PCM via OpenCode Console Grok TTS.
type ConsoleTTS struct {
	auth   *ConsoleAuth
	model  string
	lang   string
	speed  float64
	closed atomic.Bool
}

// NewConsoleTTS constructs a Console Grok TTS client backed by auth.
func NewConsoleTTS(auth *ConsoleAuth, cfg ConsoleTTSConfig) *ConsoleTTS {
	model := strings.TrimSpace(cfg.Model)
	if model == "" {
		model = env("LARK_TTS_MODEL", DefaultConsoleTTSModel)
	}
	lang := strings.TrimSpace(cfg.Lang)
	if !cfg.LangSet && lang == "" {
		if raw, ok := os.LookupEnv("LARK_TTS_LANG"); ok {
			lang = strings.TrimSpace(raw)
		} else {
			lang = DefaultConsoleTTSLang
		}
	}
	speed := 1.0
	if cfg.Speed > 0 && !math.IsNaN(cfg.Speed) && !math.IsInf(cfg.Speed, 0) {
		speed = clampTTSSpeed(cfg.Speed)
	} else if raw := strings.TrimSpace(os.Getenv("LARK_TTS_SPEED")); raw != "" {
		if v, err := strconv.ParseFloat(raw, 64); err == nil && !math.IsNaN(v) && !math.IsInf(v, 0) {
			speed = clampTTSSpeed(v)
		}
	}
	return &ConsoleTTS{
		auth:  auth,
		model: model,
		lang:  lang,
		speed: speed,
	}
}

func clampTTSSpeed(v float64) float64 {
	if v < minConsoleTTSSpeed {
		return minConsoleTTSSpeed
	}
	if v > maxConsoleTTSSpeed {
		return maxConsoleTTSSpeed
	}
	return v
}

// SampleRate returns the native Grok PCM sample rate (24 kHz).
func (t *ConsoleTTS) SampleRate() int { return ConsoleTTSRate }

type consoleTTSRequest struct {
	Model          string  `json:"model"`
	Input          string  `json:"input"`
	Voice          string  `json:"voice"`
	ResponseFormat string  `json:"response_format"`
	StreamFormat   string  `json:"stream_format"`
	Language       string  `json:"language,omitempty"`
	Speed          float64 `json:"speed,omitempty"`
}

// Generate synthesizes the full utterance into a 24 kHz float32 buffer.
func (t *ConsoleTTS) Generate(ctx context.Context, text string, voice Voice) ([]float32, int, error) {
	var samples []float32
	rate, ok, err := t.GenerateStream(ctx, text, voice, func(chunk []float32) bool {
		samples = append(samples, chunk...)
		return true
	})
	if err != nil {
		return nil, 0, err
	}
	if !ok || rate == 0 || len(samples) == 0 {
		return nil, rate, nil
	}
	return samples, rate, nil
}

// GenerateStream streams 24 kHz mono PCM from Console Grok TTS, emitting
// float32 sample slices as chunks arrive over HTTP.
func (t *ConsoleTTS) GenerateStream(ctx context.Context, text string, voice Voice, emit func([]float32) bool) (int, bool, error) {
	if t == nil || t.closed.Load() {
		return 0, false, errors.New("console TTS is closed")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return 0, false, err
	}
	text = strings.TrimSpace(text)
	if !hasSpeakableRune(text) {
		return ConsoleTTSRate, true, nil
	}
	voiceID := strings.TrimSpace(voice.ID)
	if voiceID == "" {
		voiceID = DefaultVoice
	}
	body := consoleTTSRequest{
		Model:          t.model,
		Input:          text,
		Voice:          voiceID,
		ResponseFormat: "pcm",
		StreamFormat:   "audio",
		Language:       t.lang,
	}
	if math.Abs(t.speed-1.0) > 1e-6 {
		body.Speed = t.speed
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return 0, false, err
	}

	resp, err := t.auth.doWithAuth(ctx, func(baseURL string) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/audio/speech", bytes.NewReader(payload))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		return req, nil
	})
	if err != nil {
		return 0, false, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return 0, false, fmt.Errorf("console TTS: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(snippet)))
	}

	buf := make([]byte, consoleTTSChunkBytes)
	samples := make([]float32, 0, consoleTTSChunkBytes/2+1)
	var carry byte
	hasCarry := false

	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			data := buf[:n]
			samples = samples[:0]
			if hasCarry {
				s := int16(uint16(carry) | uint16(data[0])<<8)
				samples = append(samples, float32(s)/32768.0)
				data = data[1:]
				hasCarry = false
			}
			if len(data)%2 == 1 {
				carry = data[len(data)-1]
				hasCarry = true
				data = data[:len(data)-1]
			}
			for i := 0; i < len(data); i += 2 {
				s := int16(le.Uint16(data[i:]))
				samples = append(samples, float32(s)/32768.0)
			}
			if len(samples) > 0 && !emit(samples) {
				return ConsoleTTSRate, true, nil
			}
		}
		if readErr == io.EOF {
			return ConsoleTTSRate, true, nil
		}
		if readErr != nil {
			if ctx.Err() != nil {
				return ConsoleTTSRate, true, ctx.Err()
			}
			return 0, false, fmt.Errorf("console TTS read: %w", readErr)
		}
	}
}

// Close marks the TTS client closed.
func (t *ConsoleTTS) Close() {
	if t == nil {
		return
	}
	t.closed.Store(true)
}

func hasSpeakableRune(s string) bool {
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			return true
		}
	}
	return false
}
