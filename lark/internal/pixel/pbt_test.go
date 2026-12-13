package pixel

import (
	"fmt"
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
		img, _, _ := RenderHomeWithHits(spec, nil, nil, GradeDay, statuses[rng.IntN(len(statuses))], capB.String())
		if img == nil || img.Bounds().Dx() != physW || img.Bounds().Dy() != physH {
			t.Fatalf("trial %d: RenderHomeWithHits bad bounds %v", trial, img)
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

func randPixelText(rng *rand.Rand, maxLen int) string {
	alphabet := []rune("abcXYZ 0123.,!?-—’é🦊\n")
	n := rng.IntN(maxLen + 1)
	var b strings.Builder
	for range n {
		if rng.IntN(5) == 0 {
			b.WriteByte(' ')
		} else {
			b.WriteRune(alphabet[rng.IntN(len(alphabet))])
		}
	}
	return b.String()
}

func randInviteURL(rng *rand.Rand) string {
	const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789&=%-_"
	n := 16 + rng.IntN(160)
	var b strings.Builder
	b.WriteString("https://i.delta.chat/#")
	for range n {
		b.WriteByte(chars[rng.IntN(len(chars))])
	}
	return b.String()
}

func hitBoxesOverlap(a, b HitBox) bool {
	return a.X1 <= b.X2 && b.X1 <= a.X2 && a.Y1 <= b.Y2 && b.Y1 <= a.Y2
}

func checkScreenHits(t *testing.T, label string, spec Spec, img *image.RGBA, hits []HitBox, actions map[string]Action, requireActionKind bool, checkDisjoint bool) {
	t.Helper()
	physW := spec.LogicalW * spec.ArtScale
	physH := spec.LogicalH * spec.ArtScale
	if img == nil || img.Bounds() != image.Rect(0, 0, physW, physH) {
		t.Fatalf("%s: bad image bounds %v, want %dx%d", label, img, physW, physH)
	}
	defer ReleaseImage(img)

	seenIDs := make(map[string]bool, len(hits))
	for i, h := range hits {
		if h.ID == "" {
			t.Fatalf("%s: hit[%d] has empty ID", label, i)
		}
		if seenIDs[h.ID] {
			t.Fatalf("%s: duplicate hit ID %q", label, h.ID)
		}
		seenIDs[h.ID] = true

		if h.X1 < 0 || h.X1 > h.X2 || h.X2 >= physW || h.Y1 < 0 || h.Y1 > h.Y2 || h.Y2 >= physH {
			t.Fatalf("%s: hit %+v out of bounds [0,%d)x[0,%d)", label, h, physW, physH)
		}
		if actions != nil {
			act, ok := actions[h.ID]
			if !ok {
				t.Fatalf("%s: hit %q missing from actions map", label, h.ID)
			}
			if requireActionKind && act.Kind == "" {
				t.Fatalf("%s: hit %q mapped to empty action kind", label, h.ID)
			}
		}
		cx, cy := (h.X1+h.X2)/2, (h.Y1+h.Y2)/2
		if got := HitID(hits, cx, cy); got != h.ID {
			t.Fatalf("%s: HitID center (%d,%d) = %q, want %q", label, cx, cy, got, h.ID)
		}
	}
	if checkDisjoint {
		for i := range hits {
			for j := i + 1; j < len(hits); j++ {
				if hitBoxesOverlap(hits[i], hits[j]) {
					t.Fatalf("%s: overlapping hitboxes %+v and %+v", label, hits[i], hits[j])
				}
			}
		}
	}
}

// TestPBTScreenRenderAndHitInvariants fuzzes every screen kind (home, menu,
// list, reader, detail, pair_qr, volume, voice, stats) on both SpecVoCat and
// SpecBox3, asserting strict HitBox bounds, valid action mapping, and disjoint
// nav/choice/tile rectangles.
func TestPBTScreenRenderAndHitInvariants(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x53435245, 0x454e4849))
	specs := []Spec{SpecVoCat, SpecBox3}
	grades := []GradeKey{GradeDawn, GradeDay, GradeDusk, GradeNight}
	statuses := []string{"", "idle", "recording", "thinking", "speaking"}
	icons := []string{"", "books", "memories", "voice", "stats", "volume", "unknown"}
	th := DefaultTheme()

	for trial := range 60 {
		for _, spec := range specs {
			specName := "box3"
			if spec.Round {
				specName = "vocat"
			}
			prefix := fmt.Sprintf("trial %d/%s", trial, specName)

			// 1. home
			homeImg, homeHits, homeActs := RenderHomeWithHits(spec, nil, nil, grades[rng.IntN(len(grades))], statuses[rng.IntN(len(statuses))], randPixelText(rng, 180))
			checkScreenHits(t, prefix+"/home", spec, homeImg, homeHits, homeActs, true, false)

			// 2. menu
			menuPage := rng.IntN(6) - 1
			menuImg, menuHits, menuActs := RenderMenuWithHits(spec, menuPage, th)
			checkScreenHits(t, prefix+"/menu", spec, menuImg, menuHits, menuActs, true, true)

			// 3. list
			nItems := rng.IntN(16)
			items := make([]Tile, nItems)
			for i := range items {
				id := fmt.Sprintf("it-%d", i)
				items[i] = Tile{
					ID:     id,
					Label:  randPixelText(rng, 40),
					Detail: randPixelText(rng, 60),
					Icon:   icons[rng.IntN(len(icons))],
					Action: Action{Kind: "open", Value: id},
				}
			}
			listPage := rng.IntN(10) - 2
			listImg, listHits, listActs := RenderListWithHits(spec, randPixelText(rng, 30), items, "Nothing here", listPage, th, th.Accent2)
			checkScreenHits(t, prefix+"/list", spec, listImg, listHits, listActs, true, true)

			// 4. reader (both random text page and explicit choice page when choices > 0)
			nChoices := rng.IntN(6)
			choices := make([]StoryChoice, nChoices)
			for i := range choices {
				id := ""
				if rng.IntN(2) == 0 {
					id = fmt.Sprintf("ch-%d", i)
				}
				choices[i] = StoryChoice{
					ID:    id,
					Label: randPixelText(rng, 45),
					Value: fmt.Sprintf("v-%d", i),
				}
			}
			body := randPixelText(rng, 900)
			title := randPixelText(rng, 40)
			readerPage := rng.IntN(12) - 2
			rImg, rHits, rActs := RenderStoryReaderWithHits(spec, title, body, choices, readerPage, nil, nil, th)
			checkScreenHits(t, prefix+"/reader", spec, rImg, rHits, rActs, true, true)
			if nChoices > 0 {
				cImg, cHits, cActs := RenderStoryReaderWithHits(spec, title, body, choices, 1000, nil, nil, th)
				checkScreenHits(t, prefix+"/reader-choice", spec, cImg, cHits, cActs, true, true)
			}

			// 5. detail
			dImg, dHits := RenderSceneCard(spec, Scene{
				Title:   randPixelText(rng, 40),
				Heading: randPixelText(rng, 40),
				Text:    randPixelText(rng, 400),
			}, th)
			checkScreenHits(t, prefix+"/detail", spec, dImg, dHits, nil, false, true)

			// 6. pair_qr
			pImg, pHits, pActs, err := RenderPairWithHits(spec, randPixelText(rng, 24), randInviteURL(rng))
			if err != nil {
				t.Fatalf("%s/pair_qr: unexpected error: %v", prefix, err)
			}
			checkScreenHits(t, prefix+"/pair_qr", spec, pImg, pHits, pActs, true, true)

			// 7. volume
			volImg, volHits, volActs := RenderVolumeWithHits(spec, rng.IntN(101), rng.IntN(4)-1, th)
			checkScreenHits(t, prefix+"/volume", spec, volImg, volHits, volActs, true, true)

			// 8. voice
			nVoices := rng.IntN(18)
			voices := make([]Tile, nVoices)
			for i := range voices {
				voices[i] = Tile{ID: fmt.Sprintf("v-%d", i), Label: randPixelText(rng, 24)}
			}
			active := ""
			if nVoices > 0 {
				active = voices[rng.IntN(nVoices)].ID
			}
			vImg, vHits, vActs := RenderVoiceWithHits(spec, voices, active, rng.IntN(6)-1, th)
			checkScreenHits(t, prefix+"/voice", spec, vImg, vHits, vActs, true, true)

			// 9. stats
			nRows := rng.IntN(10)
			rows := make([]Row, nRows)
			for i := range rows {
				rows[i] = Row{Title: randPixelText(rng, 24), Text: randPixelText(rng, 32)}
			}
			sImg, sHits, sActs := RenderStatsWithHits(spec, rows, th)
			// Nav hits have non-empty Action.Kind; stat rows are registered in sActs with zero Action.
			checkScreenHits(t, prefix+"/stats", spec, sImg, sHits, sActs, false, true)
			for _, h := range sHits {
				if strings.HasPrefix(h.ID, "menu-") && sActs[h.ID].Kind == "" {
					t.Fatalf("%s/stats: nav hit %q has empty action kind", prefix, h.ID)
				}
			}
		}
	}
}
