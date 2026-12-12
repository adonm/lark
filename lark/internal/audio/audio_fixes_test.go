package audio

import (
	"math"
	"math/cmplx"
	"os"
	"path/filepath"
	"testing"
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
