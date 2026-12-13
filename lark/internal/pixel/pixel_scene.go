package pixel

import (
	"fmt"
	"image"
	imagecolor "image/color"

	"lark/fonts/dogica"
)

type Action struct{ Kind, Value string }

type Scene struct {
	Title, Heading, Text string
}

type Row struct{ Title, Text string }

type Tile struct {
	ID, Label, Detail, Icon string
	Action                  Action
}

func addLabeledHit(hits []HitBox, spec Spec, id, label string, r image.Rectangle) []HitBox {
	if id == "" || r.Empty() {
		return hits
	}
	s := spec.ArtScale
	return append(hits, HitBox{
		ID:    id,
		Label: label,
		X1:    r.Min.X * s,
		Y1:    r.Min.Y * s,
		X2:    r.Max.X*s - 1,
		Y2:    r.Max.Y*s - 1,
	})
}

func RenderSceneCard(spec Spec, v Scene, th Theme) (*image.RGBA, []HitBox) {
	if th.Border.A == 0 {
		th = DefaultTheme()
	}
	c := newPixelCanvas(spec.LogicalW, spec.LogicalH)
	darkenBackground(c, th.Bg)
	s := spec.ArtScale
	var texts []pixelTextOp

	titleH := 12
	titleStr := v.Title
	if titleStr == "" {
		titleStr = "Lark"
	}
	titleBox := physicalRect(image.Rect(spec.Safe.Min.X, spec.Safe.Min.Y, spec.Safe.Max.X, spec.Safe.Min.Y+titleH), s)
	texts = addCenteredText(texts, titleBox, truncateEllipsisPx(titleStr, dogica.Bold, spec.BodyTextScale, titleBox.Dx()), dogica.Bold, spec.BodyTextScale, th.Accent)

	btnH := navHeight(spec)
	btnRect := image.Rect(spec.Safe.Min.X, spec.Safe.Max.Y-btnH, spec.Safe.Max.X, spec.Safe.Max.Y)
	panelRect := image.Rect(spec.Safe.Min.X, spec.Safe.Min.Y+titleH+2, spec.Safe.Max.X, btnRect.Min.Y-3)
	c.panel(panelRect.Min.X, panelRect.Min.Y, panelRect.Dx(), panelRect.Dy(), pxTileBG, th.Border)

	body := v.Text
	if v.Heading != "" {
		body = v.Heading + "\n" + body
	}
	physPanel := physicalRect(panelRect, s)
	lineH := dogica.Regular.LineHeight * spec.BodyTextScale
	lines := wrapTextPx(body, dogica.Regular, spec.BodyTextScale, physPanel.Dx()-16)
	maxLines := max(1, (physPanel.Dy()-16)/lineH)
	if len(lines) > maxLines {
		lines = lines[:maxLines]
	}
	for i, line := range lines {
		texts = append(texts, pixelTextOp{
			x: physPanel.Min.X + 8, y: physPanel.Min.Y + 8 + i*lineH,
			text: line, font: dogica.Regular, scale: spec.BodyTextScale, color: pxInk,
		})
	}

	c.panel(btnRect.Min.X, btnRect.Min.Y, btnRect.Dx(), btnRect.Dy(), pxTileBG, th.Border)
	texts = addCenteredText(texts, physicalRect(btnRect, s), "OK", dogica.Bold, spec.BodyTextScale, pxInk)
	hits := addLabeledHit(nil, spec, "close", "", image.Rect(0, 0, spec.LogicalW, spec.LogicalH))
	return finishPixelScreen(c, spec, texts), hits
}

func RenderListWithHits(spec Spec, title string, items []Tile, empty string, page int, th Theme, accent imagecolor.RGBA) (*image.RGBA, []HitBox, map[string]Action) {
	if th.Border.A == 0 {
		th = DefaultTheme()
	}
	c := newPixelCanvas(spec.LogicalW, spec.LogicalH)
	darkenBackground(c, th.Bg)
	s := spec.ArtScale
	var texts []pixelTextOp

	titleH := 12
	titleRect := image.Rect(spec.Safe.Min.X, spec.Safe.Min.Y, spec.Safe.Max.X, spec.Safe.Min.Y+titleH)
	texts = addCenteredText(texts, physicalRect(titleRect, s), title, dogica.Bold, spec.TitleTextScale, accent)

	perPage := 2
	if !spec.Round {
		perPage = 3
	}
	navH := navHeight(spec)
	totalPages := max(1, (len(items)+perPage-1)/perPage)
	page = max(0, min(page, totalPages-1))

	listTop := spec.Safe.Min.Y + titleH + 2
	listBottom := spec.Safe.Max.Y - navH - 3
	gapY := 3
	rowH := (listBottom - listTop - (perPage-1)*gapY) / perPage

	texts, hits, actions := drawNavBarWithHits(c, spec, texts, page, totalPages, th.Border)
	if len(items) == 0 {
		panel := image.Rect(spec.Safe.Min.X, listTop, spec.Safe.Max.X, listBottom)
		c.panel(panel.Min.X, panel.Min.Y, panel.Dx(), panel.Dy(), pxTileBG, th.Border)
		texts = addCenteredText(texts, physicalRect(panel, s), empty, dogica.Regular, spec.BodyTextScale, pxMuted)
		return finishPixelScreen(c, spec, texts), hits, actions
	}

	start := page * perPage
	for i := range perPage {
		idx := start + i
		if idx >= len(items) {
			break
		}
		it := items[idx]
		ry := listTop + i*(rowH+gapY)
		rx := spec.Safe.Min.X
		rw := spec.Safe.Dx()
		rowRect := image.Rect(rx, ry, rx+rw, ry+rowH)
		c.panel(rx, ry, rw, rowH, pxTileBG, th.Border)
		if it.ID != "" {
			hits = addLabeledHit(hits, spec, it.ID, it.Label, rowRect)
			actions[it.ID] = it.Action
		}
		if sprite, ok := pxMenuSprites[it.Icon]; ok {
			c.blitSprite(rx+4, ry+(rowH-12)/2, sprite, pxIconPalette, 1)
		}
		textX := rx + 4
		if it.Icon != "" {
			textX = rx + 19
		}
		physText := physicalRect(image.Rect(textX, ry+2, rx+rw-3, ry+rowH-2), s)
		lbl := truncateEllipsisPx(it.Label, dogica.Bold, spec.BodyTextScale, physText.Dx())
		if it.Detail != "" {
			det := truncateEllipsisPx(it.Detail, dogica.Regular, spec.BodyTextScale, physText.Dx())
			lineH := dogica.Regular.LineHeight * spec.BodyTextScale
			topY := physText.Min.Y + max(0, (physText.Dy()-2*lineH)/2)
			texts = append(texts,
				pixelTextOp{x: physText.Min.X, y: topY, text: lbl, font: dogica.Bold, scale: spec.BodyTextScale, color: pxInk},
				pixelTextOp{x: physText.Min.X, y: topY + lineH, text: det, font: dogica.Regular, scale: spec.BodyTextScale, color: pxMuted},
			)
		} else {
			thPx := dogica.Bold.Ascent * spec.BodyTextScale
			texts = append(texts, pixelTextOp{
				x: physText.Min.X, y: physText.Min.Y + (physText.Dy()-thPx)/2,
				text: lbl, font: dogica.Bold, scale: spec.BodyTextScale, color: pxInk,
			})
		}
	}

	return finishPixelScreen(c, spec, texts), hits, actions
}

func RenderMenuWithHits(spec Spec, page int, th Theme) (*image.RGBA, []HitBox, map[string]Action) {
	return renderPixelMenuGrid(spec, "Menu", HomeMenuItems, page, th, "", func(item pixelMenuItem) (string, Action) {
		return "menu-" + item.ID, Action{"menu-open", item.ID}
	})
}

func RenderVolumeWithHits(spec Spec, vol, page int, th Theme) (*image.RGBA, []HitBox, map[string]Action) {
	items := []Tile{
		{ID: "vol-down", Label: "Quieter (-10)", Detail: fmt.Sprintf("Level %d%%", vol), Icon: "volume", Action: Action{"volume-step", "-10"}},
		{ID: "vol-up", Label: "Louder (+10)", Detail: fmt.Sprintf("Level %d%%", vol), Icon: "volume", Action: Action{"volume-step", "10"}},
	}
	return RenderListWithHits(spec, "Volume", items, "", page, th, th.Accent2)
}

func RenderVoiceWithHits(spec Spec, voices []Tile, current string, page int, th Theme) (*image.RGBA, []HitBox, map[string]Action) {
	items := make([]pixelMenuItem, 0, len(voices))
	for _, v := range voices {
		items = append(items, pixelMenuItem{
			ID:    v.ID,
			Label: v.Label,
			Icon:  "voice",
		})
	}
	return renderPixelMenuGrid(spec, "Voice", items, page, th, current, func(item pixelMenuItem) (string, Action) {
		return "voice-" + item.ID, Action{"voice-set", item.ID}
	})
}

func RenderStatsWithHits(spec Spec, rows []Row, th Theme) (*image.RGBA, []HitBox, map[string]Action) {
	items := make([]Tile, 0, len(rows))
	for i, r := range rows {
		items = append(items, Tile{ID: fmt.Sprintf("stat-%d", i), Label: r.Title, Detail: r.Text, Icon: "stats"})
	}
	return RenderListWithHits(spec, "Stats", items, "No stats", 0, th, th.Accent2)
}
