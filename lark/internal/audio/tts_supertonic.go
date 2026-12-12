package audio

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/k2-fsa/sherpa-onnx-go/v2/sherpa_onnx"
)

const (
	SupertonicPack    = "supertonic-3-fp32"
	SupertonicThreads = 4
	SupertonicRate    = 44100
	SupertonicSteps   = 6
	SupertonicSpeed   = 1.05
)

func TTSModelDir(local string) string {
	return env("TTS_MODEL_DIR", filepath.Join(local, "tts-models", SupertonicPack))
}

func supertonicSteps() int {
	if raw := os.Getenv("LARK_TTS_STEPS"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n >= 2 && n <= 16 {
			return n
		}
	}
	return SupertonicSteps
}

type Supertonic struct {
	mu     sync.Mutex
	tts    *sherpa_onnx.OfflineTts
	steps  int
	closed bool
}

func OpenSupertonic(dir string, threads int) (*Supertonic, error) {
	model := sherpa_onnx.OfflineTtsSupertonicModelConfig{
		DurationPredictor: filepath.Join(dir, "duration_predictor.onnx"),
		TextEncoder:       filepath.Join(dir, "text_encoder.onnx"),
		VectorEstimator:   filepath.Join(dir, "vector_estimator.onnx"),
		Vocoder:           filepath.Join(dir, "vocoder.onnx"),
		TtsJson:           filepath.Join(dir, "tts.json"),
		UnicodeIndexer:    filepath.Join(dir, "unicode_indexer.bin"),
		VoiceStyle:        filepath.Join(dir, "voice.bin"),
	}
	for _, path := range []string{
		model.DurationPredictor, model.TextEncoder, model.VectorEstimator,
		model.Vocoder, model.TtsJson, model.UnicodeIndexer, model.VoiceStyle,
	} {
		if info, err := os.Stat(path); err != nil {
			return nil, err
		} else if !info.Mode().IsRegular() || info.Size() == 0 {
			return nil, fmt.Errorf("invalid Supertonic model asset: %s", path)
		}
	}
	tts := sherpa_onnx.NewOfflineTts(&sherpa_onnx.OfflineTtsConfig{
		Model:           sherpa_onnx.OfflineTtsModelConfig{Supertonic: model, Provider: "cpu", NumThreads: threads},
		MaxNumSentences: 1,
		SilenceScale:    0.2,
	})
	if tts == nil {
		return nil, fmt.Errorf("could not load Supertonic 3 model from %s", dir)
	}
	if rate := tts.SampleRate(); rate != SupertonicRate {
		sherpa_onnx.DeleteOfflineTts(tts)
		return nil, fmt.Errorf("Supertonic model sample rate is %d Hz, want %d Hz", rate, SupertonicRate)
	}
	return &Supertonic{tts: tts, steps: supertonicSteps()}, nil
}

func (s *Supertonic) generationConfig(voice Voice) sherpa_onnx.GenerationConfig {
	if voice.ID == "" {
		voice = ByID(DefaultVoice)
	}
	lang := voice.Lang
	if dash := strings.IndexByte(lang, '-'); dash > 0 {
		lang = lang[:dash]
	}
	if lang == "" {
		lang = "en"
	}
	return sherpa_onnx.GenerationConfig{
		Sid:          voice.SID,
		Speed:        SupertonicSpeed,
		NumSteps:     s.steps,
		SilenceScale: 0.2,
		Extra:        []byte(`{"lang":"` + lang + `"}`),
	}
}

func (s *Supertonic) Generate(text string, voice Voice, keepGoing func() bool) ([]float32, int) {
	if s == nil {
		return nil, 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.tts == nil {
		return nil, 0
	}
	config := s.generationConfig(voice)
	more := true
	callback := func(_ []float32, _ float32) bool {
		more = keepGoing()
		return more
	}
	var samples []float32
	for text = strings.TrimSpace(text); text != "" && more; text = strings.TrimSpace(text) {
		var chunk string
		chunk, text = splitSupertonicText(text)
		if chunk == "" {
			continue
		}
		audio := s.tts.GenerateWithConfig(chunk, &config, callback)
		if !more {
			break
		}
		if audio == nil || audio.SampleRate != SupertonicRate {
			return nil, 0
		}
		if len(audio.Samples) == 0 {
			continue
		}
		if samples == nil {
			samples = audio.Samples
		} else {
			samples = append(samples, audio.Samples...)
		}
	}
	if len(samples) == 0 {
		return nil, 0
	}
	return samples, SupertonicRate
}

// GenerateStream synthesizes text and forwards each newly generated 44.1 kHz
// clause to emit as soon as it is ready, instead of waiting for the entire
// utterance. Returning false from emit or keepGoing stops generation cleanly.
func (s *Supertonic) GenerateStream(text string, voice Voice, keepGoing func() bool, emit func([]float32) bool) (int, bool) {
	if s == nil {
		return 0, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.tts == nil {
		return 0, false
	}
	config := s.generationConfig(voice)
	anyEmitted := false
	chunkEmitted := false
	stopped := false
	callback := func(samples []float32, _ float32) bool {
		if !keepGoing() {
			stopped = true
			return false
		}
		if len(samples) == 0 {
			return true
		}
		chunkEmitted = true
		anyEmitted = true
		if !emit(samples) {
			stopped = true
			return false
		}
		return true
	}
	for text = strings.TrimSpace(text); text != "" && !stopped; text = strings.TrimSpace(text) {
		var chunk string
		chunk, text = splitSupertonicText(text)
		if chunk == "" {
			continue
		}
		chunkEmitted = false
		audio := s.tts.GenerateWithConfig(chunk, &config, callback)
		if stopped {
			break
		}
		if audio == nil || audio.SampleRate != SupertonicRate {
			return 0, anyEmitted
		}
		if !chunkEmitted && len(audio.Samples) > 0 {
			anyEmitted = true
			if !emit(audio.Samples) {
				break
			}
		}
	}
	if !anyEmitted {
		return 0, false
	}
	return SupertonicRate, true
}

// Bound single-call ONNX inference latency by splitting long utterances at a
// clause, word, or UTF-8 rune boundary.
func splitSupertonicText(text string) (chunk, rest string) {
	const limit = 160
	text = strings.TrimSpace(text)
	if len(text) <= limit {
		return text, ""
	}
	// Find the largest valid UTF-8 boundary <= limit (plus one byte if that byte
	// is an ASCII space so a word ending right at limit stays intact).
	end := limit
	if end < len(text) && text[end] == ' ' {
		return strings.TrimSpace(text[:end]), strings.TrimSpace(text[end+1:])
	}
	for end > 0 && !utf8.RuneStart(text[end]) {
		end--
	}
	prefix := text[:end]
	split := strings.LastIndexByte(prefix, ' ')
	if split > 0 {
		for i := split; i > limit/2; i-- {
			if prefix[i] == ' ' && strings.ContainsRune(",;:.?!", rune(prefix[i-1])) {
				split = i
				break
			}
		}
		return strings.TrimSpace(text[:split]), strings.TrimSpace(text[split+1:])
	}
	// No space within limit: split cleanly on a UTF-8 rune boundary so ONNX
	// never receives unbounded unbroken input or malformed UTF-8.
	if end == 0 {
		_, size := utf8.DecodeRuneInString(text)
		end = size
	}
	return text[:end], strings.TrimSpace(text[end:])
}

func (s *Supertonic) Close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	if s.tts != nil {
		sherpa_onnx.DeleteOfflineTts(s.tts)
		s.tts = nil
	}
}
