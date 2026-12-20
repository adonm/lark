// Declarative pixel-art screen renderers and hit-box geometry for VoCat (round 360x360)
// and ESP32-S3-BOX-3 (rect 320x240).

import QRCode from "qrcode";
import type {
  HitBox,
  HitId,
  MenuDrawerId,
  PointerActionMapping,
  ScreenItem,
  ScreenVoice,
  StaticHitId,
} from "../types.ts";
import {
  makeRect,
  physicalRect,
  PixelCanvas,
  rectH,
  rectW,
  type Rect,
  type RGBA,
  type RGBAImage,
  type ScreenSpec,
} from "./canvas.ts";
import {
  DOGICA_BOLD,
  DOGICA_REGULAR,
  drawTextPhysical,
  measureTextPx,
  truncateEllipsisPx,
  wrapTextPx,
  type DogicaFont,
} from "./dogica.ts";
import {
  DANGER,
  drawDefaultPixelBackground,
  MENU_SPRITES,
  MINI_INTERCOM_SPRITE,
  MINT,
  PEACH,
  PX_ICON_PALETTE,
  PX_INK,
  PX_MUTED,
  PX_PANEL_BG,
  PX_PANEL_BORDER,
  PX_TILE_BG,
  STATUS_SPRITES,
} from "./icons.ts";
import { GradeDay } from "./lut.ts";
import { darkenBackground, defaultTheme, type Theme } from "./portrait.ts";

export interface RenderedScreen {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  readonly hits: HitBox[];
  readonly actions: Record<string, PointerActionMapping>;
  readonly grade: number;
}

export interface MenuItem<Id extends string = string> {
  readonly id: Id;
  readonly label: string;
  readonly icon: string;
}

const HOME_MENU_SPECS: readonly MenuItem<MenuDrawerId>[] = [
  { id: "intercom", label: "Intercom", icon: "intercom" },
  { id: "memories", label: "Memories", icon: "memories" },
  { id: "voice", label: "Voice", icon: "voice" },
  { id: "volume", label: "Volume", icon: "volume" },
  { id: "pair", label: "Pair", icon: "pair" },
  { id: "unpair", label: "Unpair", icon: "unpair" },
  { id: "stats", label: "Stats", icon: "stats" },
];

export const HOME_MENU_ITEMS: readonly MenuItem[] = HOME_MENU_SPECS;

export interface HomeRenderOptions {
  readonly status?: "" | "idle" | "recording" | "thinking" | "speaking";
  readonly caption?: string;
  readonly showIntercom?: boolean;
}

interface TextOp {
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly font: DogicaFont;
  readonly scale: number;
  readonly color: RGBA;
}

/** Reverse-scan hit test: later hit boxes win over earlier background hit boxes. */
export function hitTest(hits: readonly HitBox[], x: number, y: number): string | undefined {
  for (let i = hits.length - 1; i >= 0; i--) {
    const h = hits[i]!;
    if (x >= h.x && x < h.x + h.w && y >= h.y && y < h.y + h.h) {
      return h.id;
    }
  }
  return undefined;
}

/** Resolve physical screen coordinates `(x, y)` to a hit ID and its pointer action. */
export function resolveHit(
  hits: readonly HitBox[],
  actions: Readonly<Record<string, PointerActionMapping>>,
  x: number,
  y: number,
): { readonly id: string; readonly action: PointerActionMapping } | undefined {
  const id = hitTest(hits, x, y);
  if (id === undefined) return undefined;
  const action = Object.hasOwn(actions, id) ? actions[id] : undefined;
  if (action === undefined) return undefined;
  return { id, action };
}

function pushHitRect(hits: HitBox[], spec: ScreenSpec, id: string, r: Rect): void {
  const w = rectW(r);
  const h = rectH(r);
  if (id === "" || w <= 0 || h <= 0) return;
  const s = spec.artScale;
  hits.push({
    id,
    x: r.x0 * s,
    y: r.y0 * s,
    w: w * s,
    h: h * s,
  });
}

function addHit(hits: HitBox[], spec: ScreenSpec, id: HitId, r: Rect): void {
  pushHitRect(hits, spec, id, r);
}

function addCenteredText(
  texts: TextOp[],
  box: Rect,
  text: string,
  font: DogicaFont,
  scale: number,
  color: RGBA,
): void {
  const tw = measureTextPx(text, font, scale);
  const th = font.ascent * scale;
  const tx = box.x0 + Math.trunc((rectW(box) - tw) / 2);
  const ty = box.y0 + Math.trunc((rectH(box) - th) / 2);
  texts.push({ x: tx, y: ty, text, font, scale, color });
}

function finishScreen(
  c: PixelCanvas,
  spec: ScreenSpec,
  texts: readonly TextOp[],
  hits: HitBox[],
  actions: Record<string, PointerActionMapping>,
  grade: number,
): RenderedScreen {
  const phys = c.scaleNearest(spec.artScale);
  for (const t of texts) {
    drawTextPhysical(phys, t.x, t.y, t.text, t.font, t.scale, t.color);
  }
  return {
    width: phys.width,
    height: phys.height,
    rgba: phys.data,
    hits,
    actions,
    grade,
  };
}

function navHeight(spec: ScreenSpec): number {
  return spec.round ? 16 : 24; // 48 px physical on both VoCat (3x) and BOX-3 (2x)
}

function drawNavBar(
  c: PixelCanvas,
  spec: ScreenSpec,
  texts: TextOp[],
  page: number,
  totalPages: number,
  border: RGBA,
): { hits: HitBox[]; actions: Record<string, PointerActionMapping> } {
  const s = spec.artScale;
  const navH = navHeight(spec);
  const y = spec.safe.y1 - navH;
  const x0 = spec.safe.x0;
  const w = rectW(spec.safe);
  const gap = 3;
  const btnW = Math.trunc((w - 2 * gap) / 3);

  const leftRect = makeRect(x0, y, x0 + btnW, y + navH);
  const midRect = makeRect(x0 + btnW + gap, y, x0 + 2 * btnW + gap, y + navH);
  const rightRect = makeRect(x0 + 2 * (btnW + gap), y, x0 + w, y + navH);

  const hits: HitBox[] = [];
  const actions: Record<string, PointerActionMapping> = {
    "menu-back": { kind: "menu-back" },
  };
  addHit(hits, spec, "menu-back", midRect);

  if (page > 0) {
    c.panel(leftRect.x0, leftRect.y0, rectW(leftRect), rectH(leftRect), PX_TILE_BG, border);
    addCenteredText(texts, physicalRect(leftRect, s), "< Prev", DOGICA_REGULAR, spec.bodyTextScale, PX_INK);
    addHit(hits, spec, "menu-prev", leftRect);
    actions["menu-prev"] = { kind: "menu-page", value: String(page - 1) };
  } else if (totalPages > 1) {
    addCenteredText(
      texts,
      physicalRect(leftRect, s),
      `${page + 1}/${totalPages}`,
      DOGICA_REGULAR,
      spec.bodyTextScale,
      PX_MUTED,
    );
  }

  c.panel(midRect.x0, midRect.y0, rectW(midRect), rectH(midRect), PX_TILE_BG, border);
  addCenteredText(texts, physicalRect(midRect, s), "Back", DOGICA_REGULAR, spec.bodyTextScale, PX_INK);

  if (page + 1 < totalPages) {
    c.panel(rightRect.x0, rightRect.y0, rectW(rightRect), rectH(rightRect), PX_TILE_BG, border);
    addCenteredText(texts, physicalRect(rightRect, s), "Next >", DOGICA_REGULAR, spec.bodyTextScale, PX_INK);
    addHit(hits, spec, "menu-next", rightRect);
    actions["menu-next"] = { kind: "menu-page", value: String(page + 1) };
  } else if (page > 0 && totalPages > 1) {
    addCenteredText(
      texts,
      physicalRect(rightRect, s),
      `${page + 1}/${totalPages}`,
      DOGICA_REGULAR,
      spec.bodyTextScale,
      PX_MUTED,
    );
  }

  return { hits, actions };
}

function blitCenteredBG(c: PixelCanvas, bg: RGBAImage | null | undefined): void {
  if (bg == null) {
    drawDefaultPixelBackground(c);
    return;
  }
  const ox = Math.trunc((c.width - bg.width) / 2);
  const oy = Math.trunc((c.height - bg.height) / 2);
  c.blit(ox, oy, bg);
}

export function poseIndexForStatus(status: string | undefined): 0 | 2 | 3 {
  if (status === "thinking") return 3;
  if (status === "speaking") return 2;
  return 0;
}

export function renderHome(
  spec: ScreenSpec,
  bg: RGBAImage | null,
  poseImg: RGBAImage | null,
  grade: number,
  options: HomeRenderOptions = {},
): RenderedScreen {
  const status = options.status ?? "";
  const caption = options.caption ?? "";
  const showIntercom = options.showIntercom !== false;

  const isCompactTopCaption =
    caption !== "" && (status === "" || status === "idle" || status === "recording");

  const c = new PixelCanvas(spec.logicalW, spec.logicalH);
  blitCenteredBG(c, bg);
  if (poseImg !== null) {
    const px = Math.trunc((spec.logicalW - poseImg.width) / 2);
    const py =
      caption !== "" && !isCompactTopCaption
        ? Math.max(4, spec.safe.y0 - 4)
        : isCompactTopCaption
          ? spec.safe.y0 + 8
          : spec.safe.y0 + 2;
    c.blit(px, py, poseImg);
  }

  // Atmosphere grade applies only to the world and companion, never UI chrome.
  c.applyLut(grade);

  const texts: TextOp[] = [];
  const s = spec.artScale;

  // Status icon badge in top-right corner of the safe area.
  const statusSprite = STATUS_SPRITES[status];
  if (statusSprite !== undefined) {
    const sx = spec.safe.x1 - 11;
    const sy = spec.safe.y0 + 1;
    c.panel(sx - 1, sy - 1, 10, 10, PX_PANEL_BG, PX_PANEL_BORDER);
    c.blitSprite(sx, sy, statusSprite, PX_ICON_PALETTE, 1);
  }

  const hits: HitBox[] = [];
  const actions: Record<string, PointerActionMapping> = {};
  const btnH = navHeight(spec);

  if (status === "recording") {
    const y = spec.safe.y1 - btnH;
    const gap = 4;
    const bw = Math.trunc((rectW(spec.safe) - gap) / 2);
    const left = makeRect(spec.safe.x0, y, spec.safe.x0 + bw, y + btnH);
    const right = makeRect(spec.safe.x0 + bw + gap, y, spec.safe.x1, y + btnH);
    addHit(hits, spec, "rec-cancel", left);
    addHit(hits, spec, "rec-send", right);
    actions["rec-cancel"] = { kind: "rec-cancel" };
    actions["rec-send"] = { kind: "rec-send" };
    c.panel(left.x0, left.y0, rectW(left), rectH(left), PX_TILE_BG, DANGER);
    c.panel(right.x0, right.y0, rectW(right), rectH(right), PX_TILE_BG, MINT);
    addCenteredText(texts, physicalRect(left, s), "Cancel", DOGICA_REGULAR, spec.bodyTextScale, DANGER);
    addCenteredText(texts, physicalRect(right, s), "Send", DOGICA_BOLD, spec.bodyTextScale, MINT);
  } else if (status === "thinking" || status === "speaking") {
    const btnW = spec.round ? 42 : 48;
    const bx0 = Math.trunc((spec.logicalW - btnW) / 2);
    const btn = makeRect(bx0, spec.safe.y1 - btnH, bx0 + btnW, spec.safe.y1);
    addHit(hits, spec, "stop", btn);
    actions["stop"] = { kind: "stop" };
    if (caption === "") {
      c.panel(btn.x0, btn.y0, rectW(btn), rectH(btn), PX_PANEL_BG, DANGER);
      addCenteredText(texts, physicalRect(btn, s), "Stop", DOGICA_REGULAR, spec.bodyTextScale, DANGER);
    }
  } else {
    // Idle home: full-screen listen hit box FIRST (lowest priority in reverse scan).
    addHit(hits, spec, "listen", makeRect(0, 0, spec.logicalW, spec.logicalH));
    actions["listen"] = { kind: "listen" };

    const y = spec.safe.y1 - btnH;
    if (showIntercom) {
      const intercomW = spec.round ? 36 : 54;
      const intercomRect = makeRect(spec.safe.x0, y, spec.safe.x0 + intercomW, spec.safe.y1);
      c.panel(
        intercomRect.x0,
        intercomRect.y0,
        rectW(intercomRect),
        rectH(intercomRect),
        PX_PANEL_BG,
        PEACH,
      );
      let textX0: number;
      if (spec.round) {
        c.blitSprite(intercomRect.x0 + 3, intercomRect.y0 + Math.trunc((btnH - 8) / 2), MINI_INTERCOM_SPRITE, PX_ICON_PALETTE, 1);
        textX0 = intercomRect.x0 + 12;
      } else {
        const sprite = MENU_SPRITES["intercom"];
        if (sprite !== undefined) {
          c.blitSprite(intercomRect.x0 + 4, intercomRect.y0 + Math.trunc((btnH - 12) / 2), sprite, PX_ICON_PALETTE, 1);
        }
        textX0 = intercomRect.x0 + 17;
      }
      addCenteredText(
        texts,
        physicalRect(makeRect(textX0, intercomRect.y0, intercomRect.x1 - 2, intercomRect.y1), s),
        "Call",
        DOGICA_REGULAR,
        spec.bodyTextScale,
        PEACH,
      );
      addHit(hits, spec, "intercom", intercomRect);
      actions["intercom"] = { kind: "menu-open", value: "intercom" };
    }

    const menuW = spec.round ? 28 : 40;
    const menuRect = makeRect(spec.safe.x1 - menuW, y, spec.safe.x1, spec.safe.y1);
    c.panel(menuRect.x0, menuRect.y0, rectW(menuRect), rectH(menuRect), PX_PANEL_BG, PX_PANEL_BORDER);
    addCenteredText(texts, physicalRect(menuRect, s), "Menu", DOGICA_REGULAR, spec.bodyTextScale, PX_INK);
    addHit(hits, spec, "menu", menuRect);
    actions["menu"] = { kind: "menu-open", value: "menu" };
  }

  if (isCompactTopCaption) {
    const pillH = spec.round ? 10 : 12;
    const pillX1 = statusSprite !== undefined ? spec.safe.x1 - 13 : spec.safe.x1;
    const pill = makeRect(spec.safe.x0, spec.safe.y0, pillX1, spec.safe.y0 + pillH);
    const border = status === "recording" ? PEACH : PX_PANEL_BORDER;
    const ink = status === "recording" ? PEACH : PX_INK;
    c.panel(pill.x0, pill.y0, rectW(pill), rectH(pill), PX_PANEL_BG, border);
    const physPill = physicalRect(pill, s);
    const label = truncateEllipsisPx(caption, DOGICA_REGULAR, spec.bodyTextScale, Math.max(8, rectW(physPill) - 10));
    addCenteredText(texts, physPill, label, DOGICA_REGULAR, spec.bodyTextScale, ink);
  } else if (caption !== "") {
    const boxH = spec.round ? 30 : 34;
    const box = makeRect(spec.safe.x0, spec.safe.y1 - boxH, spec.safe.x1, spec.safe.y1);
    c.panel(box.x0, box.y0, rectW(box), rectH(box), PX_PANEL_BG, PX_PANEL_BORDER);
    const physBox = physicalRect(box, s);
    const padX = 8;
    const padY = 8;
    const maxW = rectW(physBox) - 2 * padX;
    const lineH = DOGICA_REGULAR.lineHeight * spec.bodyTextScale;
    const maxLines = Math.max(1, Math.trunc((rectH(physBox) - 2 * padY) / lineH));
    let lines = wrapTextPx(caption, DOGICA_REGULAR, spec.bodyTextScale, maxW);
    if (lines.length > maxLines) {
      lines = lines.slice(0, maxLines);
      const last = lines[maxLines - 1] ?? "";
      lines[maxLines - 1] = truncateEllipsisPx(`${last} \u2026`, DOGICA_REGULAR, spec.bodyTextScale, maxW);
    }
    for (let i = 0; i < lines.length; i++) {
      texts.push({
        x: physBox.x0 + padX,
        y: physBox.y0 + padY + i * lineH,
        text: lines[i]!,
        font: DOGICA_REGULAR,
        scale: spec.bodyTextScale,
        color: PX_INK,
      });
    }
  }

  return finishScreen(c, spec, texts, hits, actions, grade);
}

function renderMenuGrid<Id extends string>(
  spec: ScreenSpec,
  title: string,
  items: readonly MenuItem<Id>[],
  pageInput: number,
  theme: Theme,
  activeId: string,
  actionFn: (item: MenuItem<Id>) => { readonly id: HitId; readonly action: PointerActionMapping },
): RenderedScreen {
  const th = theme.border.a === 0 ? defaultTheme() : theme;
  const c = new PixelCanvas(spec.logicalW, spec.logicalH);
  darkenBackground(c, th.bg);
  const s = spec.artScale;
  const texts: TextOp[] = [];

  const titleH = 12;
  const titleRect = makeRect(spec.safe.x0, spec.safe.y0, spec.safe.x1, spec.safe.y0 + titleH);
  addCenteredText(texts, physicalRect(titleRect, s), title, DOGICA_BOLD, spec.titleTextScale, th.accent);

  const cols = spec.round ? 1 : 2;
  const rows = 3;
  const navH = navHeight(spec);
  const perPage = cols * rows;
  const totalPages = Math.max(1, Math.ceil(items.length / perPage));
  const page = Math.max(0, Math.min(Math.trunc(pageInput), totalPages - 1));

  const gridTop = spec.safe.y0 + titleH + 2;
  const gridBottom = spec.safe.y1 - navH - 2;
  const gapX = spec.round ? 4 : 2;
  const gapY = 2;
  const tileW = Math.trunc((rectW(spec.safe) - (cols - 1) * gapX) / cols);
  const tileH = Math.trunc((gridBottom - gridTop - (rows - 1) * gapY) / rows);

  const { hits, actions } = drawNavBar(c, spec, texts, page, totalPages, th.border);
  const start = page * perPage;

  for (let idx = 0; idx < perPage; idx++) {
    const itemIdx = start + idx;
    if (itemIdx >= items.length) break;
    const item = items[itemIdx]!;
    const col = idx % cols;
    const row = Math.trunc(idx / cols);
    const tx = spec.safe.x0 + col * (tileW + gapX);
    const ty = gridTop + row * (tileH + gapY);
    const active = activeId !== "" && item.id === activeId;
    const border = active ? MINT : th.border;
    const ink = active ? MINT : PX_INK;

    c.panel(tx, ty, tileW, tileH, PX_TILE_BG, border);
    const mapped = actionFn(item);
    addHit(hits, spec, mapped.id, makeRect(tx, ty, tx + tileW, ty + tileH));
    actions[mapped.id] = mapped.action;

    const iconX = spec.round ? tx + 4 : tx + 3;
    const labelX = spec.round ? tx + 19 : tx + 17;
    const sprite = MENU_SPRITES[item.icon];
    if (sprite !== undefined) {
      c.blitSprite(iconX, ty + Math.trunc((tileH - 12) / 2), sprite, PX_ICON_PALETTE, 1);
    }
    const labelBox = physicalRect(makeRect(labelX, ty + 1, tx + tileW - 2, ty + tileH - 1), s);
    const label = truncateEllipsisPx(item.label, DOGICA_REGULAR, spec.bodyTextScale, rectW(labelBox));
    const thPx = DOGICA_REGULAR.ascent * spec.bodyTextScale;
    texts.push({
      x: labelBox.x0,
      y: labelBox.y0 + Math.trunc((rectH(labelBox) - thPx) / 2),
      text: label,
      font: DOGICA_REGULAR,
      scale: spec.bodyTextScale,
      color: ink,
    });
  }

  return finishScreen(c, spec, texts, hits, actions, GradeDay);
}

export function renderMenu(spec: ScreenSpec, page: number, theme: Theme): RenderedScreen {
  return renderMenuGrid(spec, "Menu", HOME_MENU_SPECS, page, theme, "", (item) => ({
    id: `menu-${item.id}`,
    action: { kind: "menu-open", value: item.id },
  }));
}

export function renderVoice(
  spec: ScreenSpec,
  voices: readonly ScreenVoice[],
  current: string,
  page: number,
  theme: Theme,
): RenderedScreen {
  const items: MenuItem[] = voices.map((v) => ({
    id: v.id,
    label: v.label,
    icon: "voice",
  }));
  return renderMenuGrid(spec, "Voice", items, page, theme, current, (item) => ({
    id: `voice-${item.id}`,
    action: { kind: "voice-set", value: item.id },
  }));
}

export interface ListEntry<Id extends string = string> {
  readonly id: Id;
  readonly label: string;
  readonly detail?: string;
  readonly icon?: string;
  readonly action?: PointerActionMapping;
}

export function renderList(
  spec: ScreenSpec,
  title: string,
  items: readonly (ScreenItem | ListEntry)[],
  emptyText: string,
  pageInput: number,
  theme: Theme,
  accent: RGBA,
): RenderedScreen {
  const th = theme.border.a === 0 ? defaultTheme() : theme;
  const c = new PixelCanvas(spec.logicalW, spec.logicalH);
  darkenBackground(c, th.bg);
  const s = spec.artScale;
  const texts: TextOp[] = [];

  const titleH = 12;
  const titleRect = makeRect(spec.safe.x0, spec.safe.y0, spec.safe.x1, spec.safe.y0 + titleH);
  const titleBox = physicalRect(titleRect, s);
  const clippedTitle = truncateEllipsisPx(title, DOGICA_BOLD, spec.titleTextScale, rectW(titleBox));
  addCenteredText(texts, titleBox, clippedTitle, DOGICA_BOLD, spec.titleTextScale, accent);

  const perPage = spec.round ? 2 : 3;
  const navH = navHeight(spec);
  const totalPages = Math.max(1, Math.ceil(items.length / perPage));
  const page = Math.max(0, Math.min(Math.trunc(pageInput), totalPages - 1));

  const listTop = spec.safe.y0 + titleH + 2;
  const listBottom = spec.safe.y1 - navH - 3;
  const gapY = 3;
  const rowH = Math.trunc((listBottom - listTop - (perPage - 1) * gapY) / perPage);

  const { hits, actions } = drawNavBar(c, spec, texts, page, totalPages, th.border);

  if (items.length === 0) {
    const panel = makeRect(spec.safe.x0, listTop, spec.safe.x1, listBottom);
    c.panel(panel.x0, panel.y0, rectW(panel), rectH(panel), PX_TILE_BG, th.border);
    addCenteredText(texts, physicalRect(panel, s), emptyText, DOGICA_REGULAR, spec.bodyTextScale, PX_MUTED);
    return finishScreen(c, spec, texts, hits, actions, GradeDay);
  }

  const start = page * perPage;
  for (let i = 0; i < perPage; i++) {
    const idx = start + i;
    if (idx >= items.length) break;
    const it = items[idx]!;
    const ry = listTop + i * (rowH + gapY);
    const rx = spec.safe.x0;
    const rw = rectW(spec.safe);
    const rowRect = makeRect(rx, ry, rx + rw, ry + rowH);
    c.panel(rx, ry, rw, rowH, PX_TILE_BG, th.border);

    if (it.id !== "") {
      pushHitRect(hits, spec, it.id, rowRect);
      const customAction = "action" in it ? it.action : undefined;
      actions[it.id] = customAction ?? { kind: it.id, value: it.id };
    }

    const sprite = it.icon !== undefined ? MENU_SPRITES[it.icon] : undefined;
    if (sprite !== undefined) {
      c.blitSprite(rx + 4, ry + Math.trunc((rowH - 12) / 2), sprite, PX_ICON_PALETTE, 1);
    }
    const textX = sprite !== undefined ? rx + 19 : rx + 4;
    const physText = physicalRect(makeRect(textX, ry + 2, rx + rw - 3, ry + rowH - 2), s);
    const lbl = truncateEllipsisPx(it.label, DOGICA_BOLD, spec.bodyTextScale, rectW(physText));

    if (it.detail !== undefined && it.detail !== "") {
      const det = truncateEllipsisPx(it.detail, DOGICA_REGULAR, spec.bodyTextScale, rectW(physText));
      const lineH = DOGICA_REGULAR.lineHeight * spec.bodyTextScale;
      const topY = physText.y0 + Math.max(0, Math.trunc((rectH(physText) - 2 * lineH) / 2));
      texts.push(
        { x: physText.x0, y: topY, text: lbl, font: DOGICA_BOLD, scale: spec.bodyTextScale, color: PX_INK },
        { x: physText.x0, y: topY + lineH, text: det, font: DOGICA_REGULAR, scale: spec.bodyTextScale, color: PX_MUTED },
      );
    } else {
      const thPx = DOGICA_BOLD.ascent * spec.bodyTextScale;
      texts.push({
        x: physText.x0,
        y: physText.y0 + Math.trunc((rectH(physText) - thPx) / 2),
        text: lbl,
        font: DOGICA_BOLD,
        scale: spec.bodyTextScale,
        color: PX_INK,
      });
    }
  }

  return finishScreen(c, spec, texts, hits, actions, GradeDay);
}

export function renderVolume(
  spec: ScreenSpec,
  level: number,
  page: number,
  theme: Theme,
): RenderedScreen {
  const vol = Math.max(0, Math.min(100, Math.round(level)));
  const items: ListEntry<StaticHitId>[] = [
    {
      id: "vol-down",
      label: "Quieter (-10)",
      detail: `Level ${vol}%`,
      icon: "volume",
      action: { kind: "volume-step", value: "-10" },
    },
    {
      id: "vol-up",
      label: "Louder (+10)",
      detail: `Level ${vol}%`,
      icon: "volume",
      action: { kind: "volume-step", value: "10" },
    },
  ];
  return renderList(spec, "Volume", items, "", page, theme, theme.accent2);
}

export function renderStats(
  spec: ScreenSpec,
  items: readonly ScreenItem[],
  page: number,
  theme: Theme,
): RenderedScreen {
  const entries: ListEntry[] = items.map((it, idx) => ({
    id: it.id !== "" ? it.id : `stat-${idx}`,
    label: it.label,
    ...(it.detail !== undefined ? { detail: it.detail } : {}),
    icon: it.icon ?? "stats",
    action: { kind: "stat", value: it.id !== "" ? it.id : `stat-${idx}` },
  }));
  return renderList(spec, "Stats", entries, "No stats", page, theme, theme.accent2);
}

export function renderDetail(
  spec: ScreenSpec,
  title: string,
  heading: string,
  body: string,
  theme: Theme,
): RenderedScreen {
  const th = theme.border.a === 0 ? defaultTheme() : theme;
  const c = new PixelCanvas(spec.logicalW, spec.logicalH);
  darkenBackground(c, th.bg);
  const s = spec.artScale;
  const texts: TextOp[] = [];

  const titleH = 12;
  const titleStr = title !== "" ? title : "Lark";
  const titleBox = physicalRect(makeRect(spec.safe.x0, spec.safe.y0, spec.safe.x1, spec.safe.y0 + titleH), s);
  addCenteredText(
    texts,
    titleBox,
    truncateEllipsisPx(titleStr, DOGICA_BOLD, spec.bodyTextScale, rectW(titleBox)),
    DOGICA_BOLD,
    spec.bodyTextScale,
    th.accent,
  );

  const btnH = navHeight(spec);
  const btnRect = makeRect(spec.safe.x0, spec.safe.y1 - btnH, spec.safe.x1, spec.safe.y1);
  const panelRect = makeRect(spec.safe.x0, spec.safe.y0 + titleH + 2, spec.safe.x1, btnRect.y0 - 3);
  c.panel(panelRect.x0, panelRect.y0, rectW(panelRect), rectH(panelRect), PX_TILE_BG, th.border);

  const fullBody = heading !== "" ? `${heading}\n${body}` : body;
  const physPanel = physicalRect(panelRect, s);
  const lineH = DOGICA_REGULAR.lineHeight * spec.bodyTextScale;
  const lines = wrapTextPx(fullBody, DOGICA_REGULAR, spec.bodyTextScale, rectW(physPanel) - 16);
  const maxLines = Math.max(1, Math.trunc((rectH(physPanel) - 16) / lineH));
  const visible = lines.slice(0, maxLines);
  for (let i = 0; i < visible.length; i++) {
    texts.push({
      x: physPanel.x0 + 8,
      y: physPanel.y0 + 8 + i * lineH,
      text: visible[i]!,
      font: DOGICA_REGULAR,
      scale: spec.bodyTextScale,
      color: PX_INK,
    });
  }

  c.panel(btnRect.x0, btnRect.y0, rectW(btnRect), rectH(btnRect), PX_TILE_BG, th.border);
  addCenteredText(texts, physicalRect(btnRect, s), "OK", DOGICA_BOLD, spec.bodyTextScale, PX_INK);

  const hits: HitBox[] = [];
  addHit(hits, spec, "menu-back", makeRect(0, 0, spec.logicalW, spec.logicalH));
  const actions: Record<string, PointerActionMapping> = {
    "menu-back": { kind: "menu-back" },
  };
  return finishScreen(c, spec, texts, hits, actions, GradeDay);
}

export interface PairQRLayout {
  readonly modules: number;
  readonly quiet: number;
  readonly modPx: number;
  readonly qrRect: Rect;
  readonly matrix: { readonly size: number; get(row: number, col: number): number };
}

export function computePairQRLayout(spec: ScreenSpec, invite: string): PairQRLayout {
  if (invite.trim() === "") {
    throw new Error("pair_qr invite must not be empty");
  }
  const code = QRCode.create(invite, { errorCorrectionLevel: "L" });
  const modules = code.modules.size;
  const physW = spec.logicalW * spec.artScale;
  const physH = spec.logicalH * spec.artScale;
  const availSide = spec.round ? Math.floor(physW / Math.SQRT2) : physH;

  let quiet = 2;
  const modPx2 = Math.max(1, Math.trunc(availSide / (modules + 2 * 2)));
  const modPx4 = Math.max(1, Math.trunc(availSide / (modules + 2 * 4)));
  const modPx = modPx2;
  if (modPx4 === modPx2) {
    quiet = 4;
  }
  const qrSide = (modules + 2 * quiet) * modPx;
  const qx0 = Math.trunc((physW - qrSide) / 2);
  const qy0 = Math.trunc((physH - qrSide) / 2);

  return {
    modules,
    quiet,
    modPx,
    qrRect: makeRect(qx0, qy0, qx0 + qrSide, qy0 + qrSide),
    matrix: code.modules,
  };
}

export function renderPairQR(
  spec: ScreenSpec,
  companionName: string,
  invite: string,
): RenderedScreen {
  const c = new PixelCanvas(spec.logicalW, spec.logicalH);
  c.fill(PX_PANEL_BG);
  const phys = c.scaleNearest(spec.artScale);
  const hits: HitBox[] = [];
  addHit(hits, spec, "pair-close", makeRect(0, 0, spec.logicalW, spec.logicalH));
  const actions: Record<string, PointerActionMapping> = {
    "pair-close": { kind: "menu-back" },
  };

  if (invite.trim() === "") {
    const safePhys = physicalRect(spec.safe, spec.artScale);
    const msg = "No invite";
    const tw = measureTextPx(msg, DOGICA_BOLD, spec.bodyTextScale);
    const th = DOGICA_BOLD.ascent * spec.bodyTextScale;
    drawTextPhysical(
      phys,
      safePhys.x0 + Math.trunc((rectW(safePhys) - tw) / 2),
      safePhys.y0 + Math.trunc((rectH(safePhys) - th) / 2),
      msg,
      DOGICA_BOLD,
      spec.bodyTextScale,
      PX_MUTED,
    );
    return {
      width: phys.width,
      height: phys.height,
      rgba: phys.data,
      hits,
      actions,
      grade: GradeDay,
    };
  }

  const layout = computePairQRLayout(spec, invite);
  const r = layout.qrRect;
  const data = phys.data;
  const physW = phys.width;

  // Pure white quiet zone and pure black modules; never graded or tinted.
  for (let y = r.y0; y < r.y1; y++) {
    for (let x = r.x0; x < r.x1; x++) {
      const off = (y * physW + x) * 4;
      data[off] = 255;
      data[off + 1] = 255;
      data[off + 2] = 255;
      data[off + 3] = 255;
    }
  }
  for (let my = 0; my < layout.modules; my++) {
    for (let mx = 0; mx < layout.modules; mx++) {
      if (layout.matrix.get(my, mx) === 0) continue;
      const px0 = r.x0 + (mx + layout.quiet) * layout.modPx;
      const py0 = r.y0 + (my + layout.quiet) * layout.modPx;
      for (let dy = 0; dy < layout.modPx; dy++) {
        const rowOff = (py0 + dy) * physW;
        for (let dx = 0; dx < layout.modPx; dx++) {
          const off = (rowOff + px0 + dx) * 4;
          data[off] = 0;
          data[off + 1] = 0;
          data[off + 2] = 0;
          data[off + 3] = 255;
        }
      }
    }
  }

  // Draw small back indicator and companion name in BOX-3 left margin if room permits.
  if (!spec.round) {
    const sideW = r.x0;
    if (sideW >= 24) {
      drawTextPhysical(phys, 6, 6, "<", DOGICA_BOLD, 2, PX_MUTED);
    }
    if (companionName !== "" && sideW >= 20) {
      const nameW2 = measureTextPx(companionName, DOGICA_REGULAR, 2);
      if (nameW2 <= sideW - 8) {
        const ny = Math.trunc((phys.height - DOGICA_REGULAR.ascent * 2) / 2);
        drawTextPhysical(phys, Math.trunc((sideW - nameW2) / 2), ny, companionName, DOGICA_REGULAR, 2, PX_INK);
      } else {
        const nameW1 = measureTextPx(companionName, DOGICA_REGULAR, 1);
        if (nameW1 <= sideW - 6) {
          const ny = Math.trunc((phys.height - DOGICA_REGULAR.ascent) / 2);
          drawTextPhysical(phys, Math.trunc((sideW - nameW1) / 2), ny, companionName, DOGICA_REGULAR, 1, PX_INK);
        }
      }
    }
  }

  return {
    width: phys.width,
    height: phys.height,
    rgba: phys.data,
    hits,
    actions,
    grade: GradeDay,
  };
}
