package pixel

import (
	"fmt"
	"image"
	imagecolor "image/color"
	"math"
	"slices"
	"strconv"

	"lark/fonts/dogica"
	"rsc.io/qr"
)

// maxStoryChoices caps the choice buttons the story reader lays out.
const maxStoryChoices = 3

type pixelTextOp struct {
	x, y  int
	text  string
	font  dogica.Font
	scale int
	color imagecolor.RGBA
}

type pixelMenuItem struct {
	ID, Label, Icon string
}

var HomeMenuItems = []pixelMenuItem{
	{ID: "stories", Label: "Stories", Icon: "books"},
	{ID: "memories", Label: "Memories", Icon: "memories"},
	{ID: "voice", Label: "Voice", Icon: "voice"},
	{ID: "more", Label: "More", Icon: "stats"},
}

func finishPixelScreen(c *pixelCanvas, spec Spec, texts []pixelTextOp) *image.RGBA {
	defer releasePixelCanvas(c)
	phys := c.scaleNearest(spec.ArtScale)
	for _, t := range texts {
		drawTextPhysical(phys, t.x, t.y, t.text, t.font, t.scale, t.color)
	}
	return phys
}

func addCenteredText(texts []pixelTextOp, box image.Rectangle, s string, f dogica.Font, scale int, col imagecolor.RGBA) []pixelTextOp {
	tw := measureTextPx(s, f, scale)
	th := f.Ascent * scale
	tx := box.Min.X + (box.Dx()-tw)/2
	ty := box.Min.Y + (box.Dy()-th)/2
	return append(texts, pixelTextOp{x: tx, y: ty, text: s, font: f, scale: scale, color: col})
}

func physicalRect(r image.Rectangle, artScale int) image.Rectangle {
	return image.Rect(r.Min.X*artScale, r.Min.Y*artScale, r.Max.X*artScale, r.Max.Y*artScale)
}

func navHeight(spec Spec) int {
	if !spec.Round {
		return 24 // 48 px physical on BOX-3 (2x)
	}
	return 16 // 48 px physical on VoCat (3x)
}

func drawNavBarWithHits(c *pixelCanvas, spec Spec, texts []pixelTextOp, page, totalPages int, border imagecolor.RGBA) ([]pixelTextOp, []HitBox, map[string]Action) {
	s := spec.ArtScale
	navH := navHeight(spec)
	y := spec.Safe.Max.Y - navH
	x0 := spec.Safe.Min.X
	w := spec.Safe.Dx()
	gap := 3
	btnW := (w - 2*gap) / 3

	leftRect := image.Rect(x0, y, x0+btnW, y+navH)
	midRect := image.Rect(x0+btnW+gap, y, x0+2*btnW+gap, y+navH)
	rightRect := image.Rect(x0+2*(btnW+gap), y, x0+w, y+navH)

	var hits []HitBox
	actions := map[string]Action{"menu-back": {"menu-back", ""}}
	hits = addLabeledHit(hits, spec, "menu-back", "Back", midRect)

	if page > 0 {
		c.panel(leftRect.Min.X, leftRect.Min.Y, leftRect.Dx(), leftRect.Dy(), pxTileBG, border)
		texts = addCenteredText(texts, physicalRect(leftRect, s), "< Prev", dogica.Regular, spec.BodyTextScale, pxInk)
		hits = addLabeledHit(hits, spec, "menu-prev", "Prev", leftRect)
		actions["menu-prev"] = Action{"menu-page", strconv.Itoa(page - 1)}
	} else if totalPages > 1 {
		texts = addCenteredText(texts, physicalRect(leftRect, s), fmt.Sprintf("%d/%d", page+1, totalPages), dogica.Regular, spec.BodyTextScale, pxMuted)
	}

	c.panel(midRect.Min.X, midRect.Min.Y, midRect.Dx(), midRect.Dy(), pxTileBG, border)
	texts = addCenteredText(texts, physicalRect(midRect, s), "Back", dogica.Regular, spec.BodyTextScale, pxInk)

	if page+1 < totalPages {
		c.panel(rightRect.Min.X, rightRect.Min.Y, rightRect.Dx(), rightRect.Dy(), pxTileBG, border)
		texts = addCenteredText(texts, physicalRect(rightRect, s), "Next >", dogica.Regular, spec.BodyTextScale, pxInk)
		hits = addLabeledHit(hits, spec, "menu-next", "Next", rightRect)
		actions["menu-next"] = Action{"menu-page", strconv.Itoa(page + 1)}
	} else if page > 0 && totalPages > 1 {
		texts = addCenteredText(texts, physicalRect(rightRect, s), fmt.Sprintf("%d/%d", page+1, totalPages), dogica.Regular, spec.BodyTextScale, pxMuted)
	}
	return texts, hits, actions
}

func blitCenteredBG(c *pixelCanvas, bg *image.RGBA) {
	if bg == nil {
		drawDefaultPixelBackground(c)
		return
	}
	b := bg.Bounds()
	ox := (c.w - b.Dx()) / 2
	oy := (c.h - b.Dy()) / 2
	c.blit(ox, oy, bg)
}

func RenderHomeWithHits(spec Spec, bg, poseImg *image.RGBA, grade GradeKey, status string, caption string) (*image.RGBA, []HitBox, map[string]Action) {
	c := newPixelCanvas(spec.LogicalW, spec.LogicalH)
	blitCenteredBG(c, bg)
	if poseImg != nil {
		b := poseImg.Bounds()
		px := (spec.LogicalW - b.Dx()) / 2
		py := spec.Safe.Min.Y + 2
		if caption != "" {
			py = max(4, spec.Safe.Min.Y-4)
		}
		c.blit(px, py, poseImg)
	}

	// Grade applies only to the world + companion, never the UI panels or text.
	c.applyLUT(grade)

	var texts []pixelTextOp
	s := spec.ArtScale

	// Status icon in top-right corner of the safe area (no ring outline).
	if sprite, ok := pxStatusSprites[status]; ok {
		sx := spec.Safe.Max.X - 11
		sy := spec.Safe.Min.Y + 1
		c.panel(sx-1, sy-1, 10, 10, pxPanelBG, pxPanelBorder)
		c.blitSprite(sx, sy, sprite, pxIconPalette, 1)
	}

	var hits []HitBox
	actions := map[string]Action{}
	btnH := navHeight(spec)
	switch status {
	case "recording":
		y := spec.Safe.Max.Y - btnH
		gap := 4
		bw := (spec.Safe.Dx() - gap) / 2
		left := image.Rect(spec.Safe.Min.X, y, spec.Safe.Min.X+bw, y+btnH)
		right := image.Rect(spec.Safe.Min.X+bw+gap, y, spec.Safe.Max.X, y+btnH)
		hits = addLabeledHit(hits, spec, "rec-cancel", "Cancel", left)
		hits = addLabeledHit(hits, spec, "rec-send", "Send", right)
		actions["rec-cancel"] = Action{Kind: "rec-cancel"}
		actions["rec-send"] = Action{Kind: "rec-send"}
		if caption == "" {
			c.panel(left.Min.X, left.Min.Y, left.Dx(), left.Dy(), pxTileBG, Danger)
			c.panel(right.Min.X, right.Min.Y, right.Dx(), right.Dy(), pxTileBG, Mint)
			texts = addCenteredText(texts, physicalRect(left, s), "Cancel", dogica.Regular, spec.BodyTextScale, Danger)
			texts = addCenteredText(texts, physicalRect(right, s), "Send", dogica.Bold, spec.BodyTextScale, Mint)
		}
	case "thinking", "speaking":
		btnW := 42
		if !spec.Round {
			btnW = 48
		}
		btn := image.Rect((spec.LogicalW-btnW)/2, spec.Safe.Max.Y-btnH, (spec.LogicalW+btnW)/2, spec.Safe.Max.Y)
		hits = addLabeledHit(hits, spec, "stop", "Stop", btn)
		actions["stop"] = Action{Kind: "stop"}
		if caption == "" {
			c.panel(btn.Min.X, btn.Min.Y, btn.Dx(), btn.Dy(), pxPanelBG, Danger)
			texts = addCenteredText(texts, physicalRect(btn, s), "Stop", dogica.Regular, spec.BodyTextScale, Danger)
		}
	default:
		btnW := 24
		if !spec.Round {
			btnW = 36
		}
		btn := image.Rect(spec.Safe.Max.X-btnW, spec.Safe.Max.Y-btnH, spec.Safe.Max.X, spec.Safe.Max.Y)
		hits = []HitBox{{ID: "listen", Label: "Listen", X1: 0, Y1: 0, X2: spec.LogicalW*s - 1, Y2: spec.LogicalH*s - 1}}
		hits = addLabeledHit(hits, spec, "menu", "Menu", btn)
		actions["listen"] = Action{Kind: "listen"}
		actions["menu"] = Action{Kind: "menu"}
		if caption == "" && status == "" {
			c.panel(btn.Min.X, btn.Min.Y, btn.Dx(), btn.Dy(), pxPanelBG, pxPanelBorder)
			texts = addCenteredText(texts, physicalRect(btn, s), "Menu", dogica.Regular, spec.BodyTextScale, pxInk)
		}
	}

	if caption != "" {
		boxH := 30
		if !spec.Round {
			boxH = 34
		}
		box := image.Rect(spec.Safe.Min.X, spec.Safe.Max.Y-boxH, spec.Safe.Max.X, spec.Safe.Max.Y)
		c.panel(box.Min.X, box.Min.Y, box.Dx(), box.Dy(), pxPanelBG, pxPanelBorder)
		physBox := physicalRect(box, s)
		padX, padY := 8, 8
		maxW := physBox.Dx() - 2*padX
		lineH := dogica.Regular.LineHeight * spec.BodyTextScale
		maxLines := max(1, (physBox.Dy()-2*padY)/lineH)
		lines := wrapTextPx(caption, dogica.Regular, spec.BodyTextScale, maxW)
		if len(lines) > maxLines {
			lines = lines[:maxLines]
			lines[maxLines-1] = truncateEllipsisPx(lines[maxLines-1]+" …", dogica.Regular, spec.BodyTextScale, maxW)
		}
		for i, line := range lines {
			texts = append(texts, pixelTextOp{
				x: physBox.Min.X + padX, y: physBox.Min.Y + padY + i*lineH,
				text: line, font: dogica.Regular, scale: spec.BodyTextScale, color: pxInk,
			})
		}
	}

	return finishPixelScreen(c, spec, texts), hits, actions
}

func renderPixelMenuGrid(spec Spec, title string, items []pixelMenuItem, page int, th Theme, activeID string, actionFn func(pixelMenuItem) (string, Action)) (*image.RGBA, []HitBox, map[string]Action) {
	if th.Border.A == 0 {
		th = DefaultTheme()
	}
	c := newPixelCanvas(spec.LogicalW, spec.LogicalH)
	darkenBackground(c, th.Bg)
	s := spec.ArtScale
	var texts []pixelTextOp

	titleH := 12
	titleRect := image.Rect(spec.Safe.Min.X, spec.Safe.Min.Y, spec.Safe.Max.X, spec.Safe.Min.Y+titleH)
	texts = addCenteredText(texts, physicalRect(titleRect, s), title, dogica.Bold, spec.TitleTextScale, th.Accent)

	cols, rows := 1, 3
	if !spec.Round {
		cols, rows = 2, 3
	}
	navH := navHeight(spec)
	perPage := cols * rows
	totalPages := max(1, (len(items)+perPage-1)/perPage)
	page = max(0, min(page, totalPages-1))

	gridTop := spec.Safe.Min.Y + titleH + 2
	gridBottom := spec.Safe.Max.Y - navH - 2
	gapX, gapY := 4, 2
	if !spec.Round {
		gapX = 2
	}
	tileW := (spec.Safe.Dx() - (cols-1)*gapX) / cols
	tileH := (gridBottom - gridTop - (rows-1)*gapY) / rows

	texts, hits, actions := drawNavBarWithHits(c, spec, texts, page, totalPages, th.Border)
	start := page * perPage
	for idx := range perPage {
		itemIdx := start + idx
		if itemIdx >= len(items) {
			break
		}
		item := items[itemIdx]
		col := idx % cols
		row := idx / cols
		tx := spec.Safe.Min.X + col*(tileW+gapX)
		ty := gridTop + row*(tileH+gapY)
		border := th.Border
		ink := pxInk
		if activeID != "" && item.ID == activeID {
			border = Mint
			ink = Mint
		}
		c.panel(tx, ty, tileW, tileH, pxTileBG, border)
		id, act := actionFn(item)
		hits = addLabeledHit(hits, spec, id, item.Label, image.Rect(tx, ty, tx+tileW, ty+tileH))
		actions[id] = act
		iconX, labelX := tx+4, tx+19
		if !spec.Round {
			iconX, labelX = tx+3, tx+17
		}
		if sprite, ok := pxMenuSprites[item.Icon]; ok {
			c.blitSprite(iconX, ty+(tileH-12)/2, sprite, pxIconPalette, 1)
		}
		labelBox := image.Rect(labelX, ty+1, tx+tileW-2, ty+tileH-1)
		physLabel := physicalRect(labelBox, s)
		label := truncateEllipsisPx(item.Label, dogica.Regular, spec.BodyTextScale, physLabel.Dx())
		thPx := dogica.Regular.Ascent * spec.BodyTextScale
		texts = append(texts, pixelTextOp{
			x: physLabel.Min.X, y: physLabel.Min.Y + (physLabel.Dy()-thPx)/2,
			text: label, font: dogica.Regular, scale: spec.BodyTextScale, color: ink,
		})
	}

	return finishPixelScreen(c, spec, texts), hits, actions
}

func wrapTitleLines(title string, f dogica.Font, scale, maxW, maxLines int) []string {
	lines := wrapTextPx(title, f, scale, maxW)
	if len(lines) <= maxLines {
		return lines
	}
	out := slices.Clone(lines[:maxLines])
	out[maxLines-1] = truncateEllipsisPx(out[maxLines-1]+" …", f, scale, maxW)
	return out
}

// StoryChoice is one selectable option on a story reader's choice page.
type StoryChoice struct {
	ID, Label, Value string
}

func RenderStoryReaderWithHits(spec Spec, title, body string, choices []StoryChoice, page int, bg, narrator *image.RGBA, th Theme) (*image.RGBA, []HitBox, map[string]Action) {
	if th.Border.A == 0 {
		th = DefaultTheme()
	}
	if bg == nil {
		bg = th.Bg
	}
	c := newPixelCanvas(spec.LogicalW, spec.LogicalH)
	darkenBackground(c, bg)
	if narrator != nil {
		nb := narrator.Bounds()
		nx := spec.Safe.Max.X - nb.Dx()/2 - 4
		ny := max(2, spec.Safe.Min.Y-2)
		c.blit(nx, ny, narrator)
	}

	s := spec.ArtScale
	bodyScale := spec.BodyTextScale
	var texts []pixelTextOp

	safePhys := physicalRect(spec.Safe, s)
	titleLines := wrapTitleLines(title, dogica.Bold, spec.BodyTextScale, safePhys.Dx(), 1)
	titleLineH := dogica.Bold.LineHeight * spec.BodyTextScale
	titleH := max(10, (titleLineH+s-1)/s)

	navH := navHeight(spec)
	panelRect := image.Rect(spec.Safe.Min.X, spec.Safe.Min.Y+titleH+1, spec.Safe.Max.X, spec.Safe.Max.Y-navH-2)
	physPanel := physicalRect(panelRect, s)
	padX, padY := 10, 8
	lineH := dogica.Regular.LineHeight * bodyScale
	lines := wrapTextPx(body, dogica.Regular, bodyScale, physPanel.Dx()-2*padX)
	pages := paginateLines(lines, lineH, physPanel.Dy()-2*padY)
	totalPages := len(pages)
	if len(choices) > 0 {
		totalPages++
	}
	page = max(0, min(page, totalPages-1))

	if len(choices) > 0 && page == totalPages-1 {
		// Choice page: up to 3 choices, each >= 48 physical px tall, plus Prev/Back.
		choiceH := max(16, (48+s-1)/s)
		topY := spec.Safe.Min.Y
		bottomY := spec.Safe.Max.Y
		tH := titleH
		gapY := 2
		btnNavH := max(navH, choiceH)
		if topY+tH+2+len(choices)*choiceH+(len(choices)-1)*gapY+2+btnNavH > bottomY {
			tH = 7
			gapY = 0
			btnNavH = choiceH
		}
		tBox := physicalRect(image.Rect(spec.Safe.Min.X, topY, spec.Safe.Max.X, topY+tH), s)
		texts = addCenteredText(texts, tBox, truncateEllipsisPx(title, dogica.Bold, spec.BodyTextScale, tBox.Dx()), dogica.Bold, spec.BodyTextScale, th.Accent2)

		listTop := topY + tH + 1
		if gapY > 0 {
			listTop = topY + tH + 2
		}
		hits := make([]HitBox, 0, len(choices)+2)
		acts := make(map[string]Action, len(choices)+2)
		for i, ch := range choices {
			if i >= maxStoryChoices {
				break
			}
			ry := listTop + i*(choiceH+gapY)
			r := image.Rect(spec.Safe.Min.X, ry, spec.Safe.Max.X, ry+choiceH)
			c.panel(r.Min.X, r.Min.Y, r.Dx(), r.Dy(), pxTileBG, th.Accent)
			pBox := physicalRect(image.Rect(r.Min.X+3, r.Min.Y+1, r.Max.X-3, r.Max.Y-1), s)
			label := truncateEllipsisPx(ch.Label, dogica.Bold, bodyScale, pBox.Dx())
			texts = addCenteredText(texts, pBox, label, dogica.Bold, bodyScale, pxInk)
			id := ch.ID
			if id == "" {
				id = "choice-" + strconv.Itoa(i)
			}
			val := ch.Value
			if val == "" {
				val = strconv.Itoa(i)
			}
			hits = addLabeledHit(hits, spec, id, ch.Label, r)
			acts[id] = Action{"story-choice", val}
		}
		navY := bottomY - btnNavH
		gap := 4
		bw := (spec.Safe.Dx() - gap) / 2
		prevR := image.Rect(spec.Safe.Min.X, navY, spec.Safe.Min.X+bw, bottomY)
		backR := image.Rect(spec.Safe.Min.X+bw+gap, navY, spec.Safe.Max.X, bottomY)
		c.panel(prevR.Min.X, prevR.Min.Y, prevR.Dx(), prevR.Dy(), pxTileBG, th.Border)
		c.panel(backR.Min.X, backR.Min.Y, backR.Dx(), backR.Dy(), pxTileBG, th.Border)
		texts = addCenteredText(texts, physicalRect(prevR, s), "Prev", dogica.Bold, bodyScale, pxInk)
		texts = addCenteredText(texts, physicalRect(backR, s), "Back", dogica.Bold, bodyScale, pxInk)
		hits = addLabeledHit(hits, spec, "menu-prev", "Prev", prevR)
		hits = addLabeledHit(hits, spec, "menu-back", "Back", backR)
		acts["menu-prev"] = Action{"menu-page", strconv.Itoa(page - 1)}
		acts["menu-back"] = Action{"menu-back", ""}
		return finishPixelScreen(c, spec, texts), hits, acts
	}

	// Text page.
	for i, line := range titleLines {
		lineBox := image.Rect(safePhys.Min.X, safePhys.Min.Y+i*titleLineH, safePhys.Max.X, safePhys.Min.Y+(i+1)*titleLineH)
		texts = addCenteredText(texts, lineBox, line, dogica.Bold, spec.BodyTextScale, th.Accent2)
	}
	c.panel(panelRect.Min.X, panelRect.Min.Y, panelRect.Dx(), panelRect.Dy(), pxTileBG, th.Border)
	for i, line := range pages[page] {
		texts = append(texts, pixelTextOp{
			x: physPanel.Min.X + padX, y: physPanel.Min.Y + padY + i*lineH,
			text: line, font: dogica.Regular, scale: bodyScale, color: pxInk,
		})
	}
	texts, hits, acts := drawNavBarWithHits(c, spec, texts, page, totalPages, th.Border)
	return finishPixelScreen(c, spec, texts), hits, acts
}

type pairQRLayout struct {
	modules int
	quiet   int
	modPx   int
	qrRect  image.Rectangle // physical pixels including quiet zone
	code    *qr.Code
}

func computePairQRLayout(spec Spec, invite string) (pairQRLayout, error) {
	code, err := qr.Encode(invite, qr.L)
	if err != nil {
		return pairQRLayout{}, err
	}
	physW := spec.LogicalW * spec.ArtScale
	physH := spec.LogicalH * spec.ArtScale
	var availSide int
	if spec.Round {
		// Largest square inscribed in circle of diameter physW.
		availSide = int(math.Floor(float64(physW) / math.Sqrt2))
	} else {
		// Full height on BOX-3.
		availSide = physH
	}
	quiet := 2
	modPx2 := max(1, availSide/(code.Size+2*2))
	modPx4 := max(1, availSide/(code.Size+2*4))
	modPx := modPx2
	if modPx4 == modPx2 {
		quiet = 4
	}
	qrSide := (code.Size + 2*quiet) * modPx
	qx0 := (physW - qrSide) / 2
	qy0 := (physH - qrSide) / 2
	return pairQRLayout{
		modules: code.Size,
		quiet:   quiet,
		modPx:   modPx,
		qrRect:  image.Rect(qx0, qy0, qx0+qrSide, qy0+qrSide),
		code:    code,
	}, nil
}

func RenderPairWithHits(spec Spec, companionName, invite string) (*image.RGBA, []HitBox, map[string]Action, error) {
	layout, err := computePairQRLayout(spec, invite)
	if err != nil {
		return nil, nil, nil, err
	}
	c := newPixelCanvas(spec.LogicalW, spec.LogicalH)
	c.fill(pxPanelBG)
	phys := c.scaleNearest(spec.ArtScale)
	releasePixelCanvas(c)

	// Pure white quiet zone and pure black modules; never graded, tinted, or weathered.
	pureBlack := imagecolor.RGBA{0, 0, 0, 255}
	pureWhite := imagecolor.RGBA{255, 255, 255, 255}
	r := layout.qrRect
	for y := r.Min.Y; y < r.Max.Y; y++ {
		for x := r.Min.X; x < r.Max.X; x++ {
			phys.SetRGBA(x, y, pureWhite)
		}
	}
	for my := range layout.modules {
		for mx := range layout.modules {
			if !layout.code.Black(mx, my) {
				continue
			}
			px0 := r.Min.X + (mx+layout.quiet)*layout.modPx
			py0 := r.Min.Y + (my+layout.quiet)*layout.modPx
			for dy := range layout.modPx {
				for dx := range layout.modPx {
					phys.SetRGBA(px0+dx, py0+dy, pureBlack)
				}
			}
		}
	}

	// Only draw a small back indicator and companion name on BOX-3 side space if it fits outside the QR.
	if !spec.Round {
		sideW := r.Min.X
		if sideW >= 24 {
			drawTextPhysical(phys, 6, 6, "<", dogica.Bold, 2, pxMuted)
		}
		if companionName != "" && sideW >= 20 {
			nameW := measureTextPx(companionName, dogica.Regular, 2)
			if nameW <= sideW-8 {
				ny := (phys.Bounds().Dy() - dogica.Regular.Ascent*2) / 2
				drawTextPhysical(phys, (sideW-nameW)/2, ny, companionName, dogica.Regular, 2, pxInk)
			} else if nameW := measureTextPx(companionName, dogica.Regular, 1); nameW <= sideW-6 {
				ny := (phys.Bounds().Dy() - dogica.Regular.Ascent) / 2
				drawTextPhysical(phys, (sideW-nameW)/2, ny, companionName, dogica.Regular, 1, pxInk)
			}
		}
	}
	// Tapping anywhere outside the QR closes Pair.
	hits := []HitBox{{ID: "pair-close", X1: 0, Y1: 0, X2: spec.LogicalW*spec.ArtScale - 1, Y2: spec.LogicalH*spec.ArtScale - 1}}
	actions := map[string]Action{"pair-close": {"menu-back", ""}}
	return phys, hits, actions, nil
}
