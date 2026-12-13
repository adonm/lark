package audio

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"math"
	"math/rand/v2"
	"strings"
	"testing"
	"time"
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

// TestPBTSynthPCMValidationAndEquivalence fuzzes sample rates (8000..48000),
// lengths, silent/NaN/Inf/clipped floats, and random chunk splits, asserting
// SynthPCM matches chunked Resampler.Push+Flush byte-for-byte on valid inputs
// and rejects invalid inputs.
func TestPBTSynthPCMValidationAndEquivalence(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x53594e54, 0x4850434d))

	// Invalid rates below SampleRate must be rejected.
	for trial := range 60 {
		badRate := 8000 + rng.IntN(SampleRate-8000)
		raw := []float32{0.5, -0.5, 0.25, -0.25}
		if _, err := SynthPCM(raw, badRate); err == nil {
			t.Fatalf("trial %d: SynthPCM accepted rate=%d < %d", trial, badRate, SampleRate)
		}
	}
	if _, err := SynthPCM(nil, SampleRate); err == nil {
		t.Fatal("SynthPCM accepted empty input")
	}

	// Valid rates spanning 16000..48000 (fixed set avoids unbounded sincCache growth).
	validRates := []int{16000, 16001, 18000, 22050, 24000, 27777, 31999, 32000, 32001, 37123, 44100, 47999, 48000}
	var reuseScratch []float32

	for trial := range 150 {
		rate := validRates[rng.IntN(len(validRates))]
		nSamples := 1 + rng.IntN(4096)

		// 1. Silent input must be rejected.
		silent := make([]float32, nSamples)
		if rng.IntN(2) == 0 {
			for i := range silent {
				silent[i] = float32((rng.Float64()*2 - 1) * 1e-7)
			}
		}
		if _, err := SynthPCM(silent, rate); err == nil {
			t.Fatalf("trial %d (rate=%d, n=%d): SynthPCM accepted silent input", trial, rate, nSamples)
		}

		// 2. Valid signal (including clipped floats > 1.0) must match Resampler byte-for-byte.
		raw := make([]float32, nSamples)
		freq := 100.0 + rng.Float64()*2000.0
		amp := 0.05 + rng.Float64()*3.0 // exercises soft-clipping knee and headroom
		for i := range raw {
			raw[i] = float32(amp * math.Sin(2*math.Pi*freq*float64(i)/float64(rate)))
		}
		// Ensure non-silent even for tiny nSamples (e.g. nSamples == 1 where sin(0)==0).
		raw[0] = float32(amp * 0.5)

		want, err := SynthPCM(raw, rate)
		if err != nil {
			t.Fatalf("trial %d (rate=%d, n=%d): SynthPCM unexpected err: %v", trial, rate, nSamples, err)
		}
		var gotScratch []byte
		gotScratch, reuseScratch, err = SynthPCMWithScratch(raw, rate, reuseScratch)
		if err != nil || !bytes.Equal(gotScratch, want) {
			t.Fatalf("trial %d (rate=%d, n=%d): SynthPCMWithScratch mismatch (err=%v)", trial, rate, nSamples, err)
		}

		res := NewResampler(rate)
		var streamed, chunkBuf []byte
		for pos := 0; pos < len(raw); {
			step := 1 + rng.IntN(512)
			end := min(len(raw), pos+step)
			chunkBuf = res.Push(chunkBuf[:0], raw[pos:end])
			streamed = append(streamed, chunkBuf...)
			pos = end
		}
		chunkBuf = res.Flush(chunkBuf[:0])
		streamed = append(streamed, chunkBuf...)
		// Flush must be idempotent.
		if extra := res.Flush(nil); len(extra) != 0 {
			t.Fatalf("trial %d: second Flush emitted %d bytes", trial, len(extra))
		}
		if !bytes.Equal(streamed, want) {
			t.Fatalf("trial %d (rate=%d, n=%d): Resampler (%d B) != SynthPCM (%d B)",
				trial, rate, nSamples, len(streamed), len(want))
		}

		// 3. NaN / +Inf / -Inf injected into raw must be rejected.
		if trial < 60 {
			corrupted := append([]float32(nil), raw...)
			pos := rng.IntN(len(corrupted))
			switch trial % 3 {
			case 0:
				corrupted[pos] = float32(math.NaN())
			case 1:
				corrupted[pos] = float32(math.Inf(1))
			case 2:
				corrupted[pos] = float32(math.Inf(-1))
			}
			if _, err := SynthPCM(corrupted, rate); err == nil {
				t.Fatalf("trial %d (rate=%d, n=%d, pos=%d): SynthPCM accepted NaN/Inf", trial, rate, nSamples, pos)
			}
		}
	}

	// Symmetry & headroom bound of putPCM across extreme float inputs.
	for range 200 {
		v := float32((rng.Float64()*2 - 1) * 100.0)
		var a, b [2]byte
		putPCM(a[:], 0, v)
		putPCM(b[:], 0, -v)
		sa := int(int16(le.Uint16(a[:])))
		sb := int(int16(le.Uint16(b[:])))
		if sa != -sb {
			t.Fatalf("putPCM asymmetry for v=%v: %d vs %d", v, sa, sb)
		}
		if sa > 32767 || sa < -32767 {
			t.Fatalf("putPCM out of bounds for v=%v: %d", v, sa)
		}
	}
}

func drainStream(ch <-chan []byte) []byte {
	var out []byte
	for chunk := range ch {
		out = append(out, chunk...)
	}
	return out
}

func assertBoundedPCM(t *testing.T, label string, pcm []byte, maxAbs int) {
	t.Helper()
	if len(pcm)%2 != 0 {
		t.Fatalf("%s: odd PCM byte len %d", label, len(pcm))
	}
	for i := 0; i < len(pcm); i += 2 {
		s := int(int16(le.Uint16(pcm[i:])))
		if s < -maxAbs || s > maxAbs {
			t.Fatalf("%s: sample %d out of bounds [%d, %d]", label, s, -maxAbs, maxAbs)
		}
	}
}

// TestPBTSynthStreamsDeterminismAndBounds fuzzes valid/invalid MetronomeSpec,
// AmbientSpec (all 6 kinds), TuneSpec (all 3 styles + ParseNote), and random
// chunkSamples, asserting exact byte counts, determinism across chunk sizes,
// immediate cancellation, and sample bounds.
func TestPBTSynthStreamsDeterminismAndBounds(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x53545245, 0x414d5331))
	const clampBound = 32113 // ceil(0.98 * 32767)

	// 1. MetronomeSpec invalid rejection + valid determinism & cancellation.
	for trial := range 60 {
		badBPM := []int{-10, 1, MetronomeMinBPM - 1, MetronomeMaxBPM + 1, 999}[rng.IntN(5)]
		if _, err := NewMetronomeSpec(badBPM, 4, 10); err == nil {
			t.Fatalf("trial %d: accepted bad bpm=%d", trial, badBPM)
		}
		badBeats := []int{-1, MetronomeMaxBeats + 1, 50}[rng.IntN(3)]
		if _, err := NewMetronomeSpec(100, badBeats, 10); err == nil {
			t.Fatalf("trial %d: accepted bad beats=%d", trial, badBeats)
		}
		badDur := []int{-5, 1, MetronomeMinSeconds - 1, MetronomeMaxSeconds + 1}[rng.IntN(4)]
		if _, err := NewMetronomeSpec(100, 4, badDur); err == nil {
			t.Fatalf("trial %d: accepted bad dur=%d", trial, badDur)
		}
	}
	for trial := range 12 {
		bpm := MetronomeMinBPM + rng.IntN(MetronomeMaxBPM-MetronomeMinBPM+1)
		beats := MetronomeMinBeats + rng.IntN(MetronomeMaxBeats-MetronomeMinBeats+1)
		spec, err := NewMetronomeSpec(bpm, beats, MetronomeMinSeconds)
		if err != nil {
			t.Fatalf("trial %d: NewMetronomeSpec(%d,%d): %v", trial, bpm, beats, err)
		}
		chunkA := []int{0, -5, 1, 37, 257, 1024, 4096}[rng.IntN(7)]
		chunkB := 64 + rng.IntN(3000)

		chA, err := MetronomeStream(context.Background(), spec, chunkA)
		if err != nil {
			t.Fatalf("trial %d: MetronomeStream A: %v", trial, err)
		}
		pcmA := drainStream(chA)
		chB, err := MetronomeStream(context.Background(), spec, chunkB)
		if err != nil {
			t.Fatalf("trial %d: MetronomeStream B: %v", trial, err)
		}
		pcmB := drainStream(chB)

		wantBytes := spec.DurationS * SampleRate * 2
		if len(pcmA) != wantBytes {
			t.Fatalf("trial %d: metronome bytes = %d, want %d", trial, len(pcmA), wantBytes)
		}
		if !bytes.Equal(pcmA, pcmB) {
			t.Fatalf("trial %d: metronome non-deterministic across chunkSamples %d vs %d", trial, chunkA, chunkB)
		}
		assertBoundedPCM(t, "metronome", pcmA, clampBound)

		// Cancellation must terminate promptly even for max-duration metronome.
		ctx, cancel := context.WithCancel(context.Background())
		longSpec, _ := NewMetronomeSpec(bpm, beats, MetronomeMaxSeconds)
		chC, err := MetronomeStream(ctx, longSpec, chunkB)
		if err != nil {
			t.Fatalf("trial %d: MetronomeStream cancel: %v", trial, err)
		}
		<-chC
		cancel()
		done := make(chan struct{})
		go func() {
			for range chC {
			}
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(500 * time.Millisecond):
			t.Fatalf("trial %d: MetronomeStream did not exit promptly on cancel", trial)
		}
	}

	// 2. AmbientSpec (all 6 kinds): validation, exact bytes, chunk-size determinism, cancellation.
	for _, badKind := range []string{"wind", "white", "static", "thunder", "123"} {
		if _, err := NewAmbientSpec(badKind, 60); err == nil {
			t.Fatalf("NewAmbientSpec accepted invalid kind %q", badKind)
		}
		if _, err := AmbientStream(context.Background(), AmbientSpec{Kind: badKind, DurationS: 60}, 512); err == nil {
			t.Fatalf("AmbientStream accepted invalid kind %q", badKind)
		}
	}
	for _, badDur := range []int{-1, 1, AmbientMinSeconds - 1, AmbientMaxSeconds + 1} {
		if _, err := NewAmbientSpec("rain", badDur); err == nil {
			t.Fatalf("NewAmbientSpec accepted invalid dur %d", badDur)
		}
	}
	ambientKinds := []string{"rain", "pink", "brown", "ocean", "campfire", "lullaby"}
	for _, kind := range ambientKinds {
		spec, err := NewAmbientSpec(kind, AmbientMinSeconds)
		if err != nil {
			t.Fatalf("NewAmbientSpec(%s): %v", kind, err)
		}
		chunkA := 127 + rng.IntN(1500)
		chunkB := 513 + rng.IntN(3000)

		chA, err := AmbientStream(context.Background(), spec, chunkA)
		if err != nil {
			t.Fatalf("AmbientStream(%s) A: %v", kind, err)
		}
		pcmA := drainStream(chA)
		chB, err := AmbientStream(context.Background(), spec, chunkB)
		if err != nil {
			t.Fatalf("AmbientStream(%s) B: %v", kind, err)
		}
		pcmB := drainStream(chB)

		wantBytes := spec.DurationS * SampleRate * 2
		if len(pcmA) != wantBytes {
			t.Fatalf("ambient %s bytes = %d, want %d", kind, len(pcmA), wantBytes)
		}
		if !bytes.Equal(pcmA, pcmB) {
			t.Fatalf("ambient %s non-deterministic across chunk sizes %d vs %d", kind, chunkA, chunkB)
		}
		if peak(pcmA) == 0 {
			t.Fatalf("ambient %s produced all-zero PCM", kind)
		}
		assertBoundedPCM(t, "ambient/"+kind, pcmA, clampBound)

		// Immediate cancellation on max-duration ambient stream.
		ctx, cancel := context.WithCancel(context.Background())
		chC, err := AmbientStream(ctx, AmbientSpec{Kind: kind, DurationS: AmbientMaxSeconds}, 512)
		if err != nil {
			t.Fatalf("AmbientStream(%s) cancel: %v", kind, err)
		}
		<-chC
		cancel()
		done := make(chan struct{})
		go func() {
			for range chC {
			}
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(500 * time.Millisecond):
			t.Fatalf("AmbientStream(%s) did not exit promptly on cancel", kind)
		}
	}

	// 3. ParseNote + TuneSpec (all 3 styles).
	letters := []string{"C", "D", "E", "F", "G", "A", "B"}
	accs := []string{"", "#", "b"}
	for _, l := range letters {
		for _, acc := range accs {
			prevHz := 0.0
			for oct := 0; oct <= 8; oct++ {
				name := fmt.Sprintf("%s%s%d", l, acc, oct)
				hz, err := ParseNote(name)
				if err != nil {
					t.Fatalf("ParseNote(%q) err: %v", name, err)
				}
				if hz <= 0 || math.IsNaN(hz) || math.IsInf(hz, 0) {
					t.Fatalf("ParseNote(%q) invalid hz=%v", name, hz)
				}
				if prevHz > 0 && math.Abs(hz/prevHz-2.0) > 1e-9 {
					t.Fatalf("octave ratio for %s: %v / %v != 2", name, hz, prevHz)
				}
				// Case-insensitive base letter + whitespace.
				hz2, err := ParseNote(" " + strings.ToLower(l) + acc + fmt.Sprintf("%d", oct) + "\t")
				if err != nil || math.Abs(hz2-hz) > 1e-9 {
					t.Fatalf("ParseNote lowercase mismatch for %s: %v vs %v (err=%v)", name, hz2, hz, err)
				}
				prevHz = hz
			}
		}
	}
	for _, rest := range []string{"R", "r", "rest", " REST "} {
		if hz, err := ParseNote(rest); err != nil || hz != 0 {
			t.Fatalf("ParseNote(%q) = (%v, %v), want (0, nil)", rest, hz, err)
		}
	}
	for _, bad := range []string{"", "   ", "H4", "C9", "C-1", "C##4", "Bb10", "Z0", "4C", "C44"} {
		if _, err := ParseNote(bad); err == nil {
			t.Fatalf("ParseNote(%q) succeeded, want error", bad)
		}
	}

	styles := []string{"hum", "chime", "pluck"}
	for trial := range 60 {
		tempo := TuneMinTempo + rng.IntN(TuneMaxTempo-TuneMinTempo+1)
		style := styles[trial%len(styles)]
		nNotes := 1 + rng.IntN(12)
		notes := make([]TuneNote, nNotes)
		expectedSamples := 0
		secPerBeat := 60.0 / float64(tempo)
		hasSound := false
		for i := range notes {
			beats := 0.25 * float64(1+rng.IntN(4)) // 0.25..1.0 keeps total well under 30s
			var name string
			if i > 0 && rng.IntN(5) == 0 {
				name = "R"
			} else {
				hasSound = true
				name = fmt.Sprintf("%s%s%d", letters[rng.IntN(len(letters))], accs[rng.IntN(len(accs))], 2+rng.IntN(5))
			}
			notes[i] = TuneNote{Note: name, Beats: beats}
			s := int(math.Round(beats * secPerBeat * SampleRate))
			if s < 1 {
				s = 1
			}
			expectedSamples += s
		}
		if !hasSound {
			notes[0].Note = "A4"
		}
		spec := TuneSpec{Tempo: tempo, Style: style, Notes: notes}
		pcm1, err := SynthesizeTune(spec)
		if err != nil {
			t.Fatalf("trial %d (%s tempo=%d): SynthesizeTune err: %v", trial, style, tempo, err)
		}
		pcm2, err := SynthesizeTune(spec)
		if err != nil {
			t.Fatalf("trial %d: second SynthesizeTune err: %v", trial, err)
		}
		if len(pcm1) != expectedSamples*2 {
			t.Fatalf("trial %d: tune len = %d, want %d", trial, len(pcm1), expectedSamples*2)
		}
		if !bytes.Equal(pcm1, pcm2) {
			t.Fatalf("trial %d (%s): SynthesizeTune not deterministic", trial, style)
		}
		assertBoundedPCM(t, "tune/"+style, pcm1, clampBound)
		if p := peak(pcm1); p < 20000 {
			t.Fatalf("trial %d (%s): normalized peak too low (%d)", trial, style, p)
		}
	}
	// All-rest tune must be rejected as silent.
	if _, err := SynthesizeTune(TuneSpec{Tempo: 120, Style: "hum", Notes: []TuneNote{{Note: "R", Beats: 1}, {Note: "rest", Beats: 1}}}); err == nil {
		t.Fatal("SynthesizeTune accepted all-rest silent tune")
	}
}

func hashFloat32LE(vals []float32) string {
	h := sha256.New()
	var buf [4]byte
	for _, v := range vals {
		binary.LittleEndian.PutUint32(buf[:], math.Float32bits(v))
		h.Write(buf[:])
	}
	return hex.EncodeToString(h.Sum(nil))
}

// TestPBTWhisperMelParity pins exact bit-for-bit SHA-256 outputs of whisperMel
// across deterministic silence, impulse, sine, noise, and >8 s overflow clips
// so refactoring immutable tables into shared sync.Once state stays bit-identical.
func TestPBTWhisperMelParity(t *testing.T) {
	makePCM := func(samples int, fn func(i int) int16) []byte {
		pcm := make([]byte, samples*2)
		for i := range samples {
			le.PutUint16(pcm[2*i:], uint16(fn(i)))
		}
		return pcm
	}
	rng := rand.New(rand.NewPCG(0x57484953, 0x5045524d))
	noiseSamples := make([]int16, SampleRate*3)
	for i := range noiseSamples {
		noiseSamples[i] = int16(rng.IntN(65536) - 32768)
	}

	cases := []struct {
		name string
		pcm  []byte
		want string
	}{
		{
			name: "silence_2s",
			pcm:  make([]byte, SampleRate*2*2),
			want: "c4a1d90bbbdc1c49cf89b8f73360019b1b0fe01ae48a9dfd6fc2c4a3228b8859",
		},
		{
			name: "impulse_1s",
			pcm: makePCM(SampleRate, func(i int) int16 {
				if i == 1000 {
					return 32000
				}
				return 0
			}),
			want: "b34d5747970cc9e81751756b00ece931c06c5c9da0e8bd9a247244862af3e19e",
		},
		{
			name: "sine_440hz_2s",
			pcm: makePCM(SampleRate*2, func(i int) int16 {
				return int16(math.Round(16000 * math.Sin(2*math.Pi*440*float64(i)/SampleRate)))
			}),
			want: "c122b7c088587647e309c36903636fdfdb90f409b7ccc830ec4eb561d965b151",
		},
		{
			name: "noise_3s",
			pcm: makePCM(len(noiseSamples), func(i int) int16 {
				return noiseSamples[i]
			}),
			want: "fadf717b85ee61a9f65cbd13a0578500e9f54b32d877d947f2bb94dde43bbb70",
		},
		{
			name: "overflow_10s",
			pcm: makePCM(SampleRate*10, func(i int) int16 {
				return int16(math.Round(12000 * math.Sin(2*math.Pi*(220+0.01*float64(i))*float64(i)/SampleRate)))
			}),
			want: "ad3b2f584a300fbb90b3b9d0847b01d3f9bd43cf12b0d4c902cd49f1537f3375",
		},
	}

	shared := newWhisperMel()
	out1 := make([]float32, smartTurnMels*smartTurnFrames)
	out2 := make([]float32, smartTurnMels*smartTurnFrames)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			shared.extractPCM16(tc.pcm, out1)
			fresh := newWhisperMel()
			fresh.extractPCM16(tc.pcm, out2)

			for i, v := range out1 {
				if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
					t.Fatalf("non-finite mel value at %d: %v", i, v)
				}
				if math.Float32bits(v) != math.Float32bits(out2[i]) {
					t.Fatalf("reused whisperMel drifted from fresh instance at %d: %x vs %x",
						i, math.Float32bits(v), math.Float32bits(out2[i]))
				}
			}
			got := hashFloat32LE(out1)
			if got != tc.want {
				t.Fatalf("%s mel sha256 = %s, want %s", tc.name, got, tc.want)
			}
		})
	}
}
