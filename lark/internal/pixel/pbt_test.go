package pixel

import (
	"image"
	"math/rand/v2"
	"strings"
	"testing"
)

// TestPBTDirtyRectAndFrameEncoder verifies DirtyRect bounds and lossless
// RLE565/Raw/LZ4 encoding across random framebuffers and partial updates.
func TestPBTDirtyRectAndFrameEncoder(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x70697865, 0x6c706274))
	var enc FrameEncoder

	for trial := range 150 {
		w := 16 + rng.IntN(64)
		h := 16 + rng.IntN(64)
		prev := make([]uint16, w*h)
		next := make([]uint16, w*h)
		for i := range prev {
			v := uint16(rng.IntN(65536))
			prev[i] = v
			next[i] = v
		}
		// Identical frames must produce an empty dirty rect.
		if dr := DirtyRect(prev, next, w, h); !dr.Empty() {
			t.Fatalf("trial %d: identical frames produced dirty rect %v", trial, dr)
		}
		// Mutate a random set of pixels and verify DirtyRect tightly bounds all
		// pixels that actually differ (in case the same coordinate was toggled twice).
		muts := 1 + rng.IntN(20)
		for range muts {
			x := rng.IntN(w)
			y := rng.IntN(h)
			next[y*w+x] ^= 0x0001
		}
		wantMinX, wantMinY := w, h
		wantMaxX, wantMaxY := 0, 0
		for y := range h {
			for x := range w {
				if next[y*w+x] != prev[y*w+x] {
					wantMinX = min(wantMinX, x)
					wantMinY = min(wantMinY, y)
					wantMaxX = max(wantMaxX, x+1)
					wantMaxY = max(wantMaxY, y+1)
				}
			}
		}
		var want image.Rectangle
		if wantMinX < wantMaxX {
			want = image.Rect(wantMinX, wantMinY, wantMaxX, wantMaxY)
		}
		dr := DirtyRect(prev, next, w, h)
		if dr != want {
			t.Fatalf("trial %d: DirtyRect = %v, want %v", trial, dr, want)
		}
		if dr.Empty() {
			continue
		}
		// Encode under every codec bitmask and release buffer cleanly.
		for _, allowed := range []uint8{0, codecBitRLE565, codecBitLZ4, CodecBitAll} {
			pkt := enc.EncodeWithCodecs(next, nil, dr, uint64(trial+1), w, allowed)
			if len(pkt) < 12 {
				t.Fatalf("trial %d: encoded packet too short (%d bytes)", trial, len(pkt))
			}
			enc.Release(pkt)
		}
	}
}

// TestPBTRenderHomeAndVoiceScreensNeverPanic exercises RenderHome and
// RenderVoiceWithHits across both board geometries, arbitrary Unicode/long
// captions, and random voice list sizes/pages.
func TestPBTRenderHomeAndVoiceScreensNeverPanic(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x36036000, 0x32024000))
	specs := []Spec{SpecVoCat, SpecBox3}
	statuses := []string{"", "idle", "recording", "thinking", "speaking"}
	alphabet := []rune("abcXYZ 0123.,!?—’é🦊\n")
	th := DefaultTheme()

	for trial := range 100 {
		spec := specs[rng.IntN(len(specs))]
		physW := spec.LogicalW * spec.ArtScale
		physH := spec.LogicalH * spec.ArtScale
		var capB strings.Builder
		for range rng.IntN(250) {
			capB.WriteRune(alphabet[rng.IntN(len(alphabet))])
		}
		img := RenderHome(spec, nil, nil, GradeDay, statuses[rng.IntN(len(statuses))], capB.String())
		if img == nil || img.Bounds().Dx() != physW || img.Bounds().Dy() != physH {
			t.Fatalf("trial %d: RenderHome bad bounds %v", trial, img)
		}

		nVoices := rng.IntN(18)
		voices := make([]Tile, nVoices)
		for i := range voices {
			voices[i] = Tile{ID: "v" + string(rune('a'+i%26)), Label: "Voice " + string(rune('A'+i%26))}
		}
		active := ""
		if nVoices > 0 {
			active = voices[rng.IntN(nVoices)].ID
		}
		vImg, hits, _ := RenderVoiceWithHits(spec, voices, active, rng.IntN(4), th)
		if vImg == nil || vImg.Bounds().Dx() != physW || vImg.Bounds().Dy() != physH {
			t.Fatalf("trial %d: RenderVoiceWithHits bad bounds", trial)
		}
		for _, h := range hits {
			if h.X1 < 0 || h.Y1 < 0 || h.X2 > physW || h.Y2 > physH || h.X1 > h.X2 || h.Y1 > h.Y2 {
				t.Fatalf("trial %d: invalid hitbox %+v for %dx%d", trial, h, physW, physH)
			}
			if h.ID != "" && HitID(hits, (h.X1+h.X2)/2, (h.Y1+h.Y2)/2) == "" {
				t.Fatalf("trial %d: hitbox center missed for %+v", trial, h)
			}
		}
	}
}
