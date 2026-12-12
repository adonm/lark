package audio

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/k2-fsa/sherpa-onnx-go/sherpa_onnx"
)

const (
	KokoroPack    = "kokoro-multi-lang-v1_0"
	KokoroThreads = 8
	KokoroRate    = 24000
)

func TTSModelDir(local string) string {
	return env("TTS_MODEL_DIR", filepath.Join(local, "tts-models", KokoroPack))
}

type Kokoro struct {
	mu     sync.Mutex
	tts    *sherpa_onnx.OfflineTts
	closed bool
}

func OpenKokoro(dir string, threads int) (*Kokoro, error) {
	model := sherpa_onnx.OfflineTtsKokoroModelConfig{
		Model: filepath.Join(dir, "model.onnx"), Voices: filepath.Join(dir, "voices.bin"),
		Tokens: filepath.Join(dir, "tokens.txt"), DataDir: filepath.Join(dir, "espeak-ng-data"),
		Lang: "en-us", LengthScale: 1,
	}
	for _, path := range []string{model.Model, model.Voices, model.Tokens, filepath.Join(model.DataDir, "phondata")} {
		if info, err := os.Stat(path); err != nil {
			return nil, err
		} else if !info.Mode().IsRegular() || info.Size() == 0 {
			return nil, fmt.Errorf("invalid Kokoro model asset: %s", path)
		}
	}
	tts := sherpa_onnx.NewOfflineTts(&sherpa_onnx.OfflineTtsConfig{
		Model:           sherpa_onnx.OfflineTtsModelConfig{Kokoro: model, Provider: "cpu", NumThreads: threads},
		MaxNumSentences: 1, SilenceScale: 0.2,
	})
	if tts == nil {
		return nil, fmt.Errorf("could not load Kokoro model from %s", dir)
	}
	if rate := tts.SampleRate(); rate != KokoroRate {
		sherpa_onnx.DeleteOfflineTts(tts)
		return nil, fmt.Errorf("Kokoro model sample rate is %d Hz, want %d Hz", rate, KokoroRate)
	}
	return &Kokoro{tts: tts}, nil
}

func (k *Kokoro) generationConfig(voice Voice) sherpa_onnx.GenerationConfig {
	lang := voice.Lang
	if lang == "en-gb" {
		// The model pack's British eSpeak voice is the file lang/gmw/en.
		lang = "en"
	}
	return sherpa_onnx.GenerationConfig{
		Sid: voice.SID, Speed: 1, SilenceScale: 0.2, Extra: []byte(`{"lang":"` + lang + `"}`),
	}
}

func (k *Kokoro) Generate(text string, voice Voice, keepGoing func() bool) ([]float32, int) {
	if k == nil {
		return nil, 0
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.closed || k.tts == nil {
		return nil, 0
	}
	config := k.generationConfig(voice)
	more := true
	callback := func(_ []float32, _ float32) bool {
		more = keepGoing()
		return more
	}
	var samples []float32
	for text != "" && more {
		var chunk string
		chunk, text = splitKokoroText(text)
		audio := k.tts.GenerateWithConfig(chunk, &config, callback)
		if audio == nil || len(audio.Samples) == 0 || audio.SampleRate != KokoroRate {
			return nil, 0
		}
		if samples == nil {
			samples = audio.Samples
		} else {
			samples = append(samples, audio.Samples...)
		}
	}
	return samples, KokoroRate
}

// GenerateStream synthesizes text and hands each newly generated 24 kHz
// sentence to emit as soon as it exists, instead of waiting for the whole
// utterance. The sherpa-onnx progress callback receives only the samples
// generated since the previous callback (see its c-api.h comment: "Newly
// generated samples valid only during the callback"), so callers may forward
// each slice directly and must copy anything they keep. emit returning false
// stops generation after the current inference.
//
// ok is false when no samples were emitted at all, letting callers fall back
// to Generate for a binding that does not deliver progress callbacks.
func (k *Kokoro) GenerateStream(text string, voice Voice, keepGoing func() bool, emit func([]float32) bool) (int, bool) {
	if k == nil {
		return 0, false
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.closed || k.tts == nil {
		return 0, false
	}
	config := k.generationConfig(voice)
	emitted := false
	stopped := false
	callback := func(samples []float32, _ float32) bool {
		if !keepGoing() {
			stopped = true
			return false
		}
		if len(samples) == 0 {
			return true
		}
		emitted = true
		if !emit(samples) {
			stopped = true
			return false
		}
		return true
	}
	for text != "" && !stopped {
		var chunk string
		chunk, text = splitKokoroText(text)
		audio := k.tts.GenerateWithConfig(chunk, &config, callback)
		if stopped {
			break
		}
		if audio == nil || audio.SampleRate != KokoroRate {
			return 0, emitted
		}
		if !emitted && len(audio.Samples) > 0 {
			// A binding without progress delivery still produced audio.
			emitted = true
			if !emit(audio.Samples) {
				break
			}
		}
	}
	if !emitted {
		return 0, false
	}
	return KokoroRate, true
}

// Native callbacks cannot preempt a single ONNX inference. Break long sentences
// at a clause boundary if possible, or between words, to bound that work.
func splitKokoroText(text string) (chunk, rest string) {
	const limit = 160
	if len(text) <= limit {
		return text, ""
	}
	prefix := text[:limit+1]
	split := strings.LastIndexByte(prefix, ' ')
	if split <= 0 {
		return text, ""
	}
	for i := split; i > limit/2; i-- {
		if prefix[i] == ' ' && strings.ContainsRune(",;:.?!", rune(prefix[i-1])) {
			split = i
			break
		}
	}
	return text[:split], text[split+1:]
}

func (k *Kokoro) Close() {
	if k == nil {
		return
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.closed {
		return
	}
	k.closed = true
	if k.tts != nil {
		sherpa_onnx.DeleteOfflineTts(k.tts)
		k.tts = nil
	}
}
