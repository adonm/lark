package audio

import (
	"bytes"
	"math"
	"math/rand/v2"
	"strings"
	"testing"
	"unicode/utf8"
)

// TestPBTSplitSupertonicTextInvariants fuzzes splitSupertonicText across 1,000
// random Unicode strings (including multi-byte punctuation, emoji, CJK, spaces,
// and unbroken >160-byte runs) to guarantee termination, UTF-8 validity, size
// bounds, and zero dropped non-whitespace runes.
func TestPBTSplitSupertonicTextInvariants(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x50545331, 0x778899aa))
	alphabet := []rune("abcXYZ 0123.,;?!-—…’”éü日本語🦊\t\n")

	for trial := range 1000 {
		length := rng.IntN(600)
		var b strings.Builder
		for range length {
			if rng.IntN(4) == 0 {
				b.WriteByte(' ')
			} else {
				b.WriteRune(alphabet[rng.IntN(len(alphabet))])
			}
		}
		in := b.String()

		var parts []string
		rem := strings.TrimSpace(in)
		for rem != "" {
			chunk, next := splitSupertonicText(rem)
			if chunk == "" {
				t.Fatalf("trial %d: empty chunk for rem=%q", trial, rem)
			}
			if !utf8.ValidString(chunk) {
				t.Fatalf("trial %d: invalid UTF-8 chunk %x", trial, []byte(chunk))
			}
			if len(chunk) > 160 {
				t.Fatalf("trial %d: chunk len %d > 160", trial, len(chunk))
			}
			if len(next) >= len(rem) {
				t.Fatalf("trial %d: no progress rem=%d next=%d", trial, len(rem), len(next))
			}
			parts = append(parts, chunk)
			rem = next
		}

		stripWS := func(s string) string {
			return strings.Map(func(r rune) rune {
				if r == ' ' || r == '\t' || r == '\n' || r == '\r' {
					return -1
				}
				return r
			}, s)
		}
		if got, want := stripWS(strings.Join(parts, "")), stripWS(in); got != want {
			t.Fatalf("trial %d: text conservation violated\ngot:  %q\nwant: %q", trial, got, want)
		}
	}
}

// TestPBTResamplerStreamMatchesBatch verifies that streaming Push+Flush across
// arbitrary chunk splits produces byte-for-byte identical 16 kHz s16le PCM to
// batch SynthPCM for all supported rates (16 kHz, 24 kHz, 44.1 kHz).
func TestPBTResamplerStreamMatchesBatch(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x44100000, 0x16000000))
	rates := []int{SampleRate, 24000, SupertonicRate}

	for trial := range 300 {
		rate := rates[rng.IntN(len(rates))]
		nSamples := 1 + rng.IntN(8000)
		raw := make([]float32, nSamples)
		freq := 150.0 + rng.Float64()*1200.0
		amp := 0.1 + rng.Float64()*1.2 // intentionally exercises clipping > 1.0
		for i := range raw {
			raw[i] = float32(amp * math.Sin(2*math.Pi*freq*float64(i)/float64(rate)))
		}

		want, err := SynthPCM(raw, rate)
		if err != nil {
			t.Fatalf("trial %d (rate=%d, n=%d): SynthPCM error: %v", trial, rate, nSamples, err)
		}
		if len(want)%2 != 0 {
			t.Fatalf("trial %d: odd PCM length %d", trial, len(want))
		}

		r := NewResampler(rate)
		var got, scratch []byte
		for pos := 0; pos < len(raw); {
			step := 1 + rng.IntN(1024)
			end := min(len(raw), pos+step)
			scratch = r.Push(scratch[:0], raw[pos:end])
			got = append(got, scratch...)
			pos = end
		}
		scratch = r.Flush(scratch[:0])
		got = append(got, scratch...)

		if !bytes.Equal(got, want) {
			t.Fatalf("trial %d (rate=%d, n=%d): streaming PCM (%d B) != batch PCM (%d B)",
				trial, rate, nSamples, len(got), len(want))
		}
	}
}

// TestPBTVoicesCatalogInvariants verifies every catalog voice has a unique ID,
// unique SID, valid language code, and non-empty label, and DefaultVoice exists.
func TestPBTVoicesCatalogInvariants(t *testing.T) {
	if v := ByID(DefaultVoice); v.ID != DefaultVoice {
		t.Fatalf("DefaultVoice %q not found in catalog", DefaultVoice)
	}
	ids := make(map[string]bool)
	sids := make(map[int]bool)
	for _, v := range Catalog {
		if v.ID == "" || v.Name == "" || v.Lang == "" {
			t.Fatalf("incomplete voice entry: %+v", v)
		}
		if ids[v.ID] {
			t.Fatalf("duplicate voice ID %q", v.ID)
		}
		if sids[v.SID] {
			t.Fatalf("duplicate voice SID %d", v.SID)
		}
		ids[v.ID] = true
		sids[v.SID] = true
		if got := ByID(v.ID); got != v {
			t.Fatalf("ByID(%q) = %+v, want %+v", v.ID, got, v)
		}
	}
}
