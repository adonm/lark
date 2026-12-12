package audio

import (
	"math"
	"math/cmplx"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestFFT16PrecomputedMatchesNaiveDFT(t *testing.T) {
	var in [16]complex128
	for i := range in {
		in[i] = complex(math.Sin(float64(i)*0.7+0.3), math.Cos(float64(i)*1.1-0.2))
	}
	var want [16]complex128
	for k := range 16 {
		var acc complex128
		for n := range 16 {
			ang := -2.0 * math.Pi * float64(k*n) / 16.0
			acc += in[n] * cmplx.Rect(1, ang)
		}
		want[k] = acc
	}
	got := in
	fft16InPlace(&got)
	for i := range 16 {
		if cmplx.Abs(got[i]-want[i]) > 1e-11 {
			t.Fatalf("bin %d: got %v, want %v", i, got[i], want[i])
		}
	}
}

func TestReadWAVPCMRejectsOversizedFile(t *testing.T) {
	dir := t.TempDir()
	big := filepath.Join(dir, "huge.wav")
	f, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(maxWAVFileBytes + 1); err != nil {
		f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadWAVPCM(big); err == nil {
		t.Fatal("ReadWAVPCM accepted oversized file")
	}

	// Regular small WAV still decodes cleanly.
	small := filepath.Join(dir, "ok.wav")
	pcm := make([]byte, 320)
	hdr := WavHeader(len(pcm))
	if err := os.WriteFile(small, append(hdr[:], pcm...), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := ReadWAVPCM(small)
	if err != nil {
		t.Fatalf("ReadWAVPCM small failed: %v", err)
	}
	if len(got) != len(pcm) {
		t.Fatalf("ReadWAVPCM len = %d, want %d", len(got), len(pcm))
	}
}

func TestSupertonicCloseSafeWhenNilOrRepeated(t *testing.T) {
	var nilS *Supertonic
	nilS.Close()
	if samples, rate := nilS.Generate("hi", Voice{}, func() bool { return true }); samples != nil || rate != 0 {
		t.Fatalf("nil Supertonic Generate = (%v, %d)", samples, rate)
	}
	s := &Supertonic{}
	s.Close()
	s.Close()
	if samples, rate := s.Generate("hi", Voice{}, func() bool { return true }); samples != nil || rate != 0 {
		t.Fatalf("closed Supertonic Generate = (%v, %d)", samples, rate)
	}
	if rate, ok := s.GenerateStream("hi", Voice{}, func() bool { return true }, func([]float32) bool { return true }); rate != 0 || ok {
		t.Fatalf("closed Supertonic GenerateStream = (%d, %v)", rate, ok)
	}
}

func TestSplitSupertonicTextPreservesContentAndUTF8(t *testing.T) {
	cases := []struct {
		name string
		in   string
	}{
		{
			name: "long_story",
			in:   "Once upon a time, on a sunny hill above the sea, lived a little pterodactyl named Pip. Pip loved collecting shiny pebbles, smooth shells, and tiny gears after big storms. One morning, Pip found a brass compass ticking softly beside a tide pool.",
		},
		{
			name: "utf8_on_boundary",
			in:   strings.Repeat("a", 159) + "—hello world after an em-dash across the 160 byte boundary.",
		},
		{
			name: "unbroken_token",
			in:   strings.Repeat("é", 120), // 240 bytes, no spaces
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var parts []string
			rem := tc.in
			for rem != "" {
				chunk, next := splitSupertonicText(rem)
				if chunk == "" {
					t.Fatalf("empty chunk with remaining %q", rem)
				}
				if !utf8.ValidString(chunk) {
					t.Fatalf("invalid UTF-8 chunk: %q", chunk)
				}
				if len(chunk) > 160 {
					t.Fatalf("chunk len %d > 160: %q", len(chunk), chunk)
				}
				if len(next) >= len(rem) {
					t.Fatalf("split did not make progress: rem=%d next=%d", len(rem), len(next))
				}
				parts = append(parts, chunk)
				rem = next
			}
			// Every non-space character from input must survive intact.
			want := strings.ReplaceAll(tc.in, " ", "")
			got := strings.ReplaceAll(strings.Join(parts, ""), " ", "")
			if got != want {
				t.Fatalf("split dropped/altered text:\ngot:  %q\nwant: %q", got, want)
			}
		})
	}
}
