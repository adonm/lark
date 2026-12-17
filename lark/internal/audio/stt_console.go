package audio

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"os"
	"strings"
	"sync/atomic"
)

const (
	DefaultConsoleSTTModel   = "whisper-large-v3-turbo"
	DefaultConsoleSTTLang    = "en"
	whisperNoSpeechThreshold = 0.85
	maxSTTResponseBytes      = 4 << 20
)

type sttPromptKey struct{}

// WithSTTPrompt attaches a per-request Whisper prompt hint (such as the active
// companion's name) to ctx.
func WithSTTPrompt(ctx context.Context, prompt string) context.Context {
	prompt = strings.TrimSpace(prompt)
	if prompt == "" {
		return ctx
	}
	return context.WithValue(ctx, sttPromptKey{}, prompt)
}

func sttPromptFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	v, _ := ctx.Value(sttPromptKey{}).(string)
	return strings.TrimSpace(v)
}

// ConsoleSTTConfig configures the OpenCode Console Whisper STT client.
type ConsoleSTTConfig struct {
	Model   string // overrides LARK_STT_MODEL (default "whisper-large-v3-turbo")
	Lang    string // overrides LARK_STT_LANG (default "en")
	LangSet bool   // when true, respect Lang even if empty (auto-detect)
	Prompt  string // overrides LARK_STT_PROMPT
}

// ConsoleSTT transcribes 16 kHz mono s16le PCM via OpenCode Console Whisper.
type ConsoleSTT struct {
	auth   *ConsoleAuth
	model  string
	lang   string
	prompt string
	closed atomic.Bool
}

// NewConsoleSTT constructs a Console Whisper STT client backed by auth.
func NewConsoleSTT(auth *ConsoleAuth, cfg ConsoleSTTConfig) *ConsoleSTT {
	model := strings.TrimSpace(cfg.Model)
	if model == "" {
		model = env("LARK_STT_MODEL", DefaultConsoleSTTModel)
	}
	lang := strings.TrimSpace(cfg.Lang)
	if !cfg.LangSet && lang == "" {
		if raw, ok := os.LookupEnv("LARK_STT_LANG"); ok {
			lang = strings.TrimSpace(raw)
		} else {
			lang = DefaultConsoleSTTLang
		}
	}
	prompt := strings.TrimSpace(cfg.Prompt)
	if prompt == "" {
		prompt = strings.TrimSpace(os.Getenv("LARK_STT_PROMPT"))
	}
	return &ConsoleSTT{
		auth:   auth,
		model:  model,
		lang:   lang,
		prompt: prompt,
	}
}

type whisperResponse struct {
	Text     string           `json:"text"`
	Segments []whisperSegment `json:"segments"`
}

type whisperSegment struct {
	Text         string  `json:"text"`
	NoSpeechProb float64 `json:"no_speech_prob"`
}

// Transcribe encodes 16 kHz mono s16le PCM to an in-memory WAV and submits it
// to OpenCode Console Whisper.
func (s *ConsoleSTT) Transcribe(ctx context.Context, pcm []byte) (string, error) {
	if s == nil || s.closed.Load() {
		return "", errors.New("console STT is closed")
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

	prompt := resolveSTTPrompt(s.prompt, sttPromptFromContext(ctx))
	payload, contentType, err := buildWhisperMultipart(pcm, s.model, s.lang, prompt)
	if err != nil {
		return "", err
	}

	resp, err := s.auth.doWithAuth(ctx, func(baseURL string) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/audio/transcriptions", bytes.NewReader(payload))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", contentType)
		return req, nil
	})
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", fmt.Errorf("console STT: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(snippet)))
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxSTTResponseBytes))
	if err != nil {
		return "", fmt.Errorf("console STT read: %w", err)
	}
	var parsed whisperResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", fmt.Errorf("console STT decode: %w", err)
	}
	if allSegmentsNoSpeech(parsed.Segments) {
		return "", nil
	}
	return strings.TrimSpace(parsed.Text), nil
}

// Close marks the STT client closed.
func (s *ConsoleSTT) Close() {
	if s == nil {
		return
	}
	s.closed.Store(true)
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

func resolveSTTPrompt(globalPrompt, ctxPrompt string) string {
	globalPrompt = strings.TrimSpace(globalPrompt)
	ctxPrompt = strings.TrimSpace(ctxPrompt)
	switch {
	case globalPrompt == "":
		return ctxPrompt
	case ctxPrompt == "":
		return globalPrompt
	default:
		stem := strings.TrimRight(ctxPrompt, ".!?,;:")
		if stem != "" && strings.Contains(strings.ToLower(globalPrompt), strings.ToLower(stem)) {
			return globalPrompt
		}
		return globalPrompt + " " + ctxPrompt
	}
}

func buildWhisperMultipart(pcm []byte, model, lang, prompt string) ([]byte, string, error) {
	var buf bytes.Buffer
	buf.Grow(len(pcm) + 1024)
	w := multipart.NewWriter(&buf)

	hdr := make(textproto.MIMEHeader)
	hdr.Set("Content-Disposition", `form-data; name="file"; filename="audio.wav"`)
	hdr.Set("Content-Type", "audio/wav")
	part, err := w.CreatePart(hdr)
	if err != nil {
		return nil, "", err
	}
	wavHdr := WavHeader(len(pcm))
	if _, err := part.Write(wavHdr[:]); err != nil {
		return nil, "", err
	}
	if _, err := part.Write(pcm); err != nil {
		return nil, "", err
	}
	if err := w.WriteField("model", model); err != nil {
		return nil, "", err
	}
	if err := w.WriteField("response_format", "verbose_json"); err != nil {
		return nil, "", err
	}
	if err := w.WriteField("temperature", "0"); err != nil {
		return nil, "", err
	}
	if lang != "" {
		if err := w.WriteField("language", lang); err != nil {
			return nil, "", err
		}
	}
	if prompt != "" {
		if err := w.WriteField("prompt", prompt); err != nil {
			return nil, "", err
		}
	}
	if err := w.Close(); err != nil {
		return nil, "", err
	}
	return buf.Bytes(), w.FormDataContentType(), nil
}

func allSegmentsNoSpeech(segments []whisperSegment) bool {
	if len(segments) == 0 {
		return false
	}
	for _, seg := range segments {
		if seg.NoSpeechProb < whisperNoSpeechThreshold {
			return false
		}
	}
	return true
}
