package pixel

import (
	"fmt"
	"image"
	imagecolor "image/color"
	"image/draw"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lark/fonts/dogica"
)

func specName(spec Spec) string {
	if spec.Round {
		return "vocat"
	}
	return "box3"
}

func TestEveryScreenFitsSafeAreaAndNoTextOverflow(t *testing.T) {
	t.Parallel()
	storyChoices := []StoryChoice{
		{Label: "Take the mossy path"},
		{Label: "Follow the lantern"},
		{Label: "Wait here"},
	}
	invite := "https://i.delta.chat/#72120f6660ef1a2151b318904197b15e&i=abcdef1234567890&s=1234567890abcdef&a=greg%40example.org"

	voices := []Tile{
		{ID: "eve", Label: "Eve"}, {ID: "orion", Label: "Orion"}, {ID: "ara", Label: "Ara"},
		{ID: "rex", Label: "Rex"}, {ID: "sal", Label: "Sal"}, {ID: "leo", Label: "Leo"},
		{ID: "luna", Label: "Luna"}, {ID: "cosmo", Label: "Cosmo"}, {ID: "rigel", Label: "Rigel"},
		{ID: "sirius", Label: "Sirius"},
	}
	for _, spec := range []Spec{SpecVoCat, SpecBox3} {
		sname := specName(spec)
		safePhys := physicalRect(spec.Safe, spec.ArtScale)
		th := DefaultTheme()
		voiceP1, v1Hits, _ := RenderVoiceWithHits(spec, voices, "eve", 0, th)
		voiceP2, _, _ := RenderVoiceWithHits(spec, voices, "eve", 1, th)
		volImg, _, _ := RenderVolumeWithHits(spec, 60, 0, th)
		statsImg, _, _ := RenderStatsWithHits(spec, []Row{{"Companion", "Greg"}, {"Voice", "Eve"}}, th)
		menuImg, _, _ := RenderMenuWithHits(spec, 0, th)
		homeRec, _, _ := RenderHomeWithHits(spec, nil, nil, GradeDay, "recording", "")
		homeHint, _, _ := RenderHomeWithHits(spec, nil, nil, GradeDay, "", "")
		homeCap, _, _ := RenderHomeWithHits(spec, nil, nil, GradeDay, "speaking", "Message from Mum: dinner's ready")
		wantVoiceP1 := 3
		if !spec.Round {
			wantVoiceP1 = 6
		}
		voiceCount := 0
		for _, hb := range v1Hits {
			if strings.HasPrefix(hb.ID, "voice-") {
				voiceCount++
			}
		}
		if voiceCount != wantVoiceP1 {
			t.Fatalf("%s voice page 1 items = %d, want %d", sname, voiceCount, wantVoiceP1)
		}
		screens := []struct {
			name string
			img  *image.RGBA
		}{
			{"home", homeRec},
			{"home-hint", homeHint},
			{"home-caption", homeCap},
			{"menu", menuImg},
			{"voice-p1", voiceP1},
			{"voice-p2", voiceP2},
			{"volume", volImg},
			{"stats", statsImg},
			{"story-bg", func() *image.RGBA {
				img, _, _ := RenderStoryReaderWithHits(spec, "Woods", "Fork in the trail.", storyChoices, 0, nil, nil, th)
				return img
			}()},
			{"story-choices", func() *image.RGBA {
				img, hits, _ := RenderStoryReaderWithHits(spec, "Woods", "Fork in the trail.", storyChoices, 1, nil, nil, th)
				for _, h := range hits {
					if strings.HasPrefix(h.ID, "choice-") && (h.Y2-h.Y1+1) < 48 {
						t.Fatalf("%s choice %s height %dpx < 48px", sname, h.ID, h.Y2-h.Y1+1)
					}
				}
				return img
			}()},
		}
		pairImg, _, _, err := RenderPairWithHits(spec, "Greg", invite)
		if err != nil {
			t.Fatalf("%s pair: %v", sname, err)
		}
		screens = append(screens, struct {
			name string
			img  *image.RGBA
		}{"pair", pairImg})

		wantW, wantH := spec.LogicalW*spec.ArtScale, spec.LogicalH*spec.ArtScale
		for _, sc := range screens {
			if sc.img.Bounds() != image.Rect(0, 0, wantW, wantH) {
				t.Fatalf("%s %s bounds = %v, want %dx%d", sname, sc.name, sc.img.Bounds(), wantW, wantH)
			}
			// On non-home, non-pair UI screens without a backdrop, no non-background pixel may appear outside the safe area.
			if sc.name != "home" && sc.name != "home-hint" && sc.name != "home-caption" && sc.name != "pair" {
				for y := range wantH {
					for x := range wantW {
						if image.Pt(x, y).In(safePhys) {
							continue
						}
						if got := sc.img.RGBAAt(x, y); got != pxPanelBG {
							t.Fatalf("%s %s drew %v outside safe area at (%d,%d)", sname, sc.name, got, x, y)
						}
					}
				}
			}
		}
	}
}

func TestGeneratePixelRenderSamples(t *testing.T) {
	t.Parallel()
	if os.Getenv("LARK_RENDER_SAMPLES") == "" {
		t.Skip("set LARK_RENDER_SAMPLES=1 to write sample PNGs to /tmp/opencode/render-samples/")
	}
	outDir := "/tmp/opencode/render-samples"
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatal(err)
	}

	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	gregDir := filepath.Join(home, ".local", "share", "lark", "portraits", "72120f6660ef1a2151b318904197b15e")
	poses, err := LoadOrNormalizePoses(gregDir, PortraitHeight)
	if err != nil {
		t.Fatalf("LoadOrNormalizePoses(%s): %v", gregDir, err)
	}
	gregBG, _ := LoadBackgroundPNG(gregDir)
	th := DeriveTheme(gregBG, poses[:])

	storyChoices := []StoryChoice{
		{Label: "Take the mossy path"},
		{Label: "Follow the lantern"},
		{Label: "Wait here"},
	}
	invite := "https://i.delta.chat/#72120f6660ef1a2151b318904197b15e&i=abcdef1234567890&s=1234567890abcdef&a=greg%40example.org"

	type sampleEntry struct {
		name string
		img  *image.RGBA
	}
	var samples []sampleEntry
	save := func(name string, img *image.RGBA) {
		t.Helper()
		f, err := os.Create(filepath.Join(outDir, name+".png"))
		if err != nil {
			t.Fatal(err)
		}
		if err := png.Encode(f, img); err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
		samples = append(samples, sampleEntry{name: name, img: img})
	}

	grades := []struct {
		name  string
		grade GradeKey
	}{
		{"dawn", GradeDawn},
		{"day", GradeDay},
		{"dusk", GradeDusk},
		{"night", GradeNight},
	}

	renderHome := func(spec Spec, bg, pose *image.RGBA, g GradeKey, status, caption string) *image.RGBA {
		img, _, _ := RenderHomeWithHits(spec, bg, pose, g, status, caption)
		return img
	}
	for _, spec := range []Spec{SpecVoCat, SpecBox3} {
		sname := specName(spec)
		for _, g := range grades {
			save(fmt.Sprintf("%s-home-%s-idle", sname, g.name),
				renderHome(spec, gregBG, poses[0], g.grade, "", ""))
			save(fmt.Sprintf("%s-home-%s-talk", sname, g.name),
				renderHome(spec, gregBG, poses[2], g.grade, "speaking", ""))
		}
		save(sname+"-home-hint",
			renderHome(spec, gregBG, poses[0], GradeDay, "", ""))
		save(sname+"-home-recording",
			renderHome(spec, gregBG, poses[0], GradeDay, "recording", ""))
		save(sname+"-home-caption",
			renderHome(spec, nil, poses[0], GradeDay, "speaking", "Message from Mum: dinner's ready"))
		voices := []Tile{
			{ID: "eve", Label: "Eve"}, {ID: "orion", Label: "Orion"}, {ID: "ara", Label: "Ara"},
			{ID: "rex", Label: "Rex"}, {ID: "sal", Label: "Sal"}, {ID: "leo", Label: "Leo"},
			{ID: "luna", Label: "Luna"}, {ID: "cosmo", Label: "Cosmo"}, {ID: "rigel", Label: "Rigel"},
			{ID: "sirius", Label: "Sirius"},
		}
		menuP1, _, _ := RenderMenuWithHits(spec, 0, th)
		save(sname+"-menu-p1", menuP1)
		if spec.Round {
			menuP2, _, _ := RenderMenuWithHits(spec, 1, th)
			save(sname+"-menu-p2", menuP2)
		}
		voiceP1, _, _ := RenderVoiceWithHits(spec, voices, "eve", 0, th)
		voiceP2, _, _ := RenderVoiceWithHits(spec, voices, "eve", 1, th)
		save(sname+"-voice-p1", voiceP1)
		save(sname+"-voice-p2", voiceP2)
		volImg, _, _ := RenderVolumeWithHits(spec, 60, 0, th)
		save(sname+"-volume", volImg)
		statsImg, _, _ := RenderStatsWithHits(spec, []Row{{"Companion", "Greg"}, {"Battery", "88%"}, {"Voice", "Heart"}}, th)
		save(sname+"-stats", statsImg)
		storyTextImg, _, _ := RenderStoryReaderWithHits(spec, "The Whispering Woods", "You stand at a fork in the trail.", storyChoices, 0, gregBG, poses[0], th)
		save(sname+"-story-bg", storyTextImg)
		storyChoicesImg, choiceHits, _ := RenderStoryReaderWithHits(spec, "The Whispering Woods", "You stand at a fork in the trail.", storyChoices, 1, gregBG, poses[0], th)
		save(sname+"-story-choices", storyChoicesImg)
		for _, ch := range choiceHits {
			if strings.HasPrefix(ch.ID, "choice-") && (ch.Y2-ch.Y1+1) < 48 {
				t.Fatalf("%s choice %s height %dpx < 48px", sname, ch.ID, ch.Y2-ch.Y1+1)
			}
		}
		pairImg, _, _, err := RenderPairWithHits(spec, "Greg", invite)
		if err != nil {
			t.Fatal(err)
		}
		if layout, err := computePairQRLayout(spec, invite); err == nil {
			t.Logf("%s Pair QR: modules=%dx%d quiet=%d modPx=%dpx",
				sname, layout.modules, layout.modules, layout.quiet, layout.modPx)
		}
		save(sname+"-pair-qr", pairImg)

		// Offline sample.
		offImg := renderPixelListWithHitsImg(spec, "Offline", th)
		save(sname+"-offline", offImg)
	}

	// Regenerate and sample all local companion portraits (cake, mint, george) plus mint before/after.
	for _, comp := range []struct{ name, id string }{
		{"cake", "0ba6d163e84af09a85e8501c06fd17ee"},
		{"mint", "97f7705ad6ecd5f87f7ee43ef2ccac9e"},
		{"george", "888c1435c752965e68fde60d14edb409"},
	} {
		dir := filepath.Join(home, ".local", "share", "lark", "portraits", comp.id)
		cPoses, err := LoadOrNormalizePoses(dir, PortraitHeight)
		if err != nil {
			continue
		}
		cBG, _ := LoadBackgroundPNG(dir)
		for _, spec := range []Spec{SpecVoCat, SpecBox3} {
			save(fmt.Sprintf("%s-home-%s-day", specName(spec), comp.name),
				renderHome(spec, cBG, cPoses[0], GradeDay, "", ""))
		}
		if comp.name == "mint" {
			save("vocat-mint-after", renderHome(SpecVoCat, cBG, cPoses[0], GradeDay, "", ""))
			if bf, err := os.Open(filepath.Join(outDir, "mint-pose-before.png")); err == nil {
				if bImg, err := png.Decode(bf); err == nil {
					bRGBA := image.NewRGBA(bImg.Bounds())
					draw.Draw(bRGBA, bRGBA.Bounds(), bImg, bImg.Bounds().Min, draw.Src)
					save("vocat-mint-before", renderHome(SpecVoCat, cBG, bRGBA, GradeDay, "", ""))
				}
				_ = bf.Close()
			}
		}
	}

	const cols = 4
	const cellW, cellH = 380, 400
	rows := (len(samples) + cols - 1) / cols
	sheet := image.NewRGBA(image.Rect(0, 0, cols*cellW, rows*cellH))
	draw.Draw(sheet, sheet.Bounds(), image.NewUniform(imagecolor.RGBA{14, 12, 20, 255}), image.Point{}, draw.Src)
	for i, smp := range samples {
		col, row := i%cols, i/cols
		x0, y0 := col*cellW+10, row*cellH+28
		drawTextPhysical(sheet, x0, row*cellH+6, strings.TrimSuffix(smp.name, ".png"), dogica.Bold, 2, pxInk)
		b := smp.img.Bounds()
		if b.Dx() > cellW-20 {
			hw, hh := b.Dx()/2, b.Dy()/2
			for y := range hh {
				for x := range hw {
					sheet.SetRGBA(x0+x, y0+y, smp.img.RGBAAt(x*2, y*2))
				}
			}
		} else {
			draw.Draw(sheet, image.Rect(x0, y0, x0+b.Dx(), y0+b.Dy()), smp.img, image.Point{}, draw.Src)
		}
	}
	f, err := os.Create(filepath.Join(outDir, "contact-sheet.png"))
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, sheet); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

func renderPixelListWithHitsImg(spec Spec, title string, th Theme) *image.RGBA {
	c := newPixelCanvas(spec.LogicalW, spec.LogicalH)
	c.fill(pxPanelBG)
	c.blitSprite((spec.LogicalW-12*2)/2, (spec.LogicalH-12*2)/2-10, pxMenuSprites["voice"], pxIconPalette, 2)
	var texts []pixelTextOp
	texts = addCenteredText(texts, physicalRect(image.Rect(spec.Safe.Min.X, spec.LogicalH/2+6, spec.Safe.Max.X, spec.LogicalH/2+20), spec.ArtScale), title, dogica.Bold, spec.BodyTextScale, th.Accent)
	return finishPixelScreen(c, spec, texts)
}

func TestRenderPixelListDrawsNavBar(t *testing.T) {
	t.Parallel()
	spec := SpecForGeometry(360, 360, "round")
	th := DefaultTheme()
	for _, items := range [][]Tile{nil, {{ID: "a", Label: "Alpha"}}} {
		img, hits, _ := RenderListWithHits(spec, "Memories", items, "No memories", 0, th, th.Accent)
		var back HitBox
		for _, h := range hits {
			if h.ID == "menu-back" {
				back = h
			}
		}
		if back.X2 <= back.X1 {
			t.Fatalf("missing menu-back hit")
		}
		// Verify the Back button border is actually drawn (differs from background).
		bg := img.RGBAAt(0, 0)
		drawn := false
		for y := back.Y1; y <= back.Y2 && !drawn; y++ {
			for x := back.X1; x <= back.X2; x++ {
				if img.RGBAAt(x, y) != bg {
					drawn = true
					break
				}
			}
		}
		if !drawn {
			t.Fatalf("menu-back button was not drawn for items=%v", items)
		}
	}
}

func TestPixelQRModuleRoundTrip(t *testing.T) {
	t.Parallel()
	const invite = "https://i.delta.chat/#72120f6660ef1a2151b318904197b15e&i=abcdef1234567890&s=1234567890abcdef&a=greg%40example.org"
	pureBlack := imagecolor.RGBA{0, 0, 0, 255}
	pureWhite := imagecolor.RGBA{255, 255, 255, 255}
	for _, spec := range []Spec{SpecVoCat, SpecBox3} {
		sname := specName(spec)
		layout, err := computePairQRLayout(spec, invite)
		if err != nil {
			t.Fatalf("%s computePairQRLayout: %v", sname, err)
		}
		img, _, _, err := RenderPairWithHits(spec, "Greg", invite)
		if err != nil {
			t.Fatalf("%s RenderPairWithHits: %v", sname, err)
		}
		if img.Bounds().Dx() != spec.LogicalW*spec.ArtScale || img.Bounds().Dy() != spec.LogicalH*spec.ArtScale {
			t.Fatalf("%s bounds = %v", sname, img.Bounds())
		}
		for my := range layout.modules {
			for mx := range layout.modules {
				want := pureWhite
				if layout.code.Black(mx, my) {
					want = pureBlack
				}
				for dy := range layout.modPx {
					for dx := range layout.modPx {
						got := img.RGBAAt(
							layout.qrRect.Min.X+(mx+layout.quiet)*layout.modPx+dx,
							layout.qrRect.Min.Y+(my+layout.quiet)*layout.modPx+dy,
						)
						if got != want {
							t.Fatalf("%s module (%d,%d) pixel (%d,%d) = %v, want %v", sname, mx, my, dx, dy, got, want)
						}
					}
				}
			}
		}
	}
}
