// UI palette, 12x12 menu sprites, 8x8 status/shortcut sprites, and default pixel scenery.

import { rgba, type PixelCanvas, type RGBA } from "./canvas.ts";

// UI palette for pixel-art screens (drawn after atmosphere LUT grading).
export const PX_PANEL_BG: RGBA = rgba(30, 26, 43, 255);
export const PX_PANEL_BORDER: RGBA = rgba(141, 121, 148, 255);
export const PX_TILE_BG: RGBA = rgba(42, 35, 56, 255);
export const PX_TILE_BORDER: RGBA = rgba(112, 95, 124, 255);
export const PX_INK: RGBA = rgba(250, 240, 246, 255);
export const PX_MUTED: RGBA = rgba(197, 182, 204, 255);
export const PEACH: RGBA = rgba(255, 193, 168, 255);
export const MINT: RGBA = rgba(154, 229, 195, 255);
export const PX_WARN: RGBA = rgba(255, 208, 142, 255);
export const DANGER: RGBA = rgba(255, 175, 194, 255);
export const SKY: RGBA = rgba(156, 191, 232, 255);

export const PX_ICON_PALETTE: Readonly<Record<string, RGBA>> = {
  ".": rgba(0, 0, 0, 0),
  w: PX_INK,
  m: MINT,
  p: PEACH,
  y: PX_WARN,
  r: DANGER,
  s: SKY,
  d: PX_PANEL_BORDER,
  k: PX_PANEL_BG,
};

// Crisp 12x12 pixel sprites for Menu tiles and lists.
export const MENU_SPRITES: Readonly<Record<string, readonly string[]>> = {
  intercom: [
    "..y.........",
    "..p....s....",
    "..p..s..s...",
    ".ppppp.s..s.",
    ".pwwwp.s..s.",
    ".pkwkp.s..s.",
    ".ppppp..s...",
    ".ppmpp......",
    ".ppmpp......",
    ".ppppp......",
    "..ddd.......",
    "............",
  ],
  memories: [
    "............",
    "..rrr..rrr..",
    ".rrrrrrrrrr.",
    ".rrwrrrrrrr.",
    ".rrrrrrrrrr.",
    ".rrrrrrrrrr.",
    "..rrrrrrrr..",
    "...rrrrrr...",
    "....rrrr....",
    ".....rr.....",
    "............",
    "............",
  ],
  voice: [
    "............",
    ".....mm.....",
    "....mmmm....",
    "....mwwm....",
    "....mwwm....",
    "..m.mmmm.m..",
    "..m..mm..m..",
    "...mmmmmm...",
    ".....mm.....",
    "....mmmm....",
    "............",
    "............",
  ],
  volume: [
    "............",
    ".....ss.....",
    "....sss..s..",
    ".ssssss.s.s.",
    ".swwwws...s.",
    ".swwwws.s.s.",
    ".ssssss..s..",
    "....sss.....",
    ".....ss.....",
    "............",
    "............",
    "............",
  ],
  pair: [
    ".pppp..pppp.",
    ".pkkp..pkkp.",
    ".pkkp..pkkp.",
    ".pppp..pppp.",
    "............",
    ".pppp..p..p.",
    ".pkkp...pp..",
    ".pkkp..p..p.",
    ".pppp..p.pp.",
    "............",
    "............",
    "............",
  ],
  unpair: [
    ".rrrr..rrrr.",
    ".r..r..r..r.",
    ".rrrr..rrrr.",
    "....r..r....",
    "...rr..rr...",
    "..r......r..",
    ".rr......rr.",
    ".r........r.",
    "............",
    "............",
    "............",
    "............",
  ],
  stats: [
    "............",
    ".........mm.",
    "........mmm.",
    ".....yy.mmm.",
    "....yyy.mmm.",
    ".pp.yyy.mmm.",
    ".pp.yyy.mmm.",
    ".pp.yyy.mmm.",
    ".dddddddddd.",
    "............",
    "............",
    "............",
  ],
  more: [
    "............",
    "............",
    "............",
    "............",
    ".wp..wm..ws.",
    ".pp..mm..ss.",
    ".dd..dd..dd.",
    "............",
    "............",
    "............",
    "............",
    "............",
  ],
};

// Crisp 8x8 pixel status icons for Home corner.
export const STATUS_SPRITES: Readonly<Record<string, readonly string[]>> = {
  recording: [
    "...rr...",
    "..rwwr..",
    "..rwwr..",
    "..rrrr..",
    ".r.rr.r.",
    "..rrrr..",
    "...rr...",
    "..rrrr..",
  ],
  thinking: [
    "..yyyy..",
    ".ywwwwy.",
    "ywywywyy",
    ".ywwwwy.",
    "..yyyy..",
    "...yy...",
    "..y.....",
    "........",
  ],
  speaking: [
    "...m..m.",
    "..mm...m",
    "mmmm.m.m",
    "mwwm.m.m",
    "mmmm.m.m",
    "..mm...m",
    "...m..m.",
    "........",
  ],
};

// Compact 8x8 walkie-talkie sprite for the 1-tap Home Intercom button.
export const MINI_INTERCOM_SPRITE: readonly string[] = [
  ".y...s..",
  ".p..s.s.",
  "pppp..s.",
  "pwwp.s..",
  "pkpp....",
  "pmpp....",
  "pppp....",
  ".dd.....",
];

/** Draw the procedural pixel-art sky, clouds, and rolling hills fallback background. */
export function drawDefaultPixelBackground(c: PixelCanvas): void {
  const w = c.width;
  const h = c.height;
  const skyBands: readonly RGBA[] = [
    rgba(154, 198, 236, 255),
    rgba(175, 214, 242, 255),
    rgba(198, 228, 246, 255),
    rgba(222, 239, 247, 255),
    rgba(242, 242, 234, 255),
  ];
  const horizonY = Math.trunc((h * 2) / 3);
  for (let y = 0; y < horizonY; y++) {
    const band = Math.min(skyBands.length - 1, Math.trunc((y * skyBands.length) / horizonY));
    c.rect(0, y, w, 1, skyBands[band]!);
  }

  // Soft pixel clouds.
  const cloud = rgba(252, 250, 246, 255);
  const drawCloud = (cx: number, cy: number, cw: number): void => {
    c.rect(cx, cy, cw, 4, cloud);
    c.rect(cx + 2, cy - 2, cw - 4, 2, cloud);
    c.rect(cx + 4, cy - 3, Math.trunc(cw / 2), 1, cloud);
  };
  drawCloud(Math.trunc(w / 6), Math.trunc(h / 6), 18);
  drawCloud(Math.trunc((w * 2) / 3), Math.trunc(h / 4), 22);

  // Distant hills and foreground meadow.
  const farHill = rgba(144, 186, 168, 255);
  const midHill = rgba(118, 168, 134, 255);
  const nearMeadow = rgba(96, 148, 108, 255);
  const grassTop = rgba(132, 184, 132, 255);

  for (let x = 0; x < w; x++) {
    const yFar = horizonY - 8 - Math.round(6 * Math.sin(x * 0.06));
    c.rect(x, yFar, 1, h - yFar, farHill);

    const yMid = horizonY - 2 - Math.round(5 * Math.cos(x * 0.08 + 1.1));
    c.rect(x, yMid, 1, h - yMid, midHill);

    const yNear = horizonY + 8 + Math.round(3 * Math.sin(x * 0.05 + 2.0));
    c.rect(x, yNear, 1, 2, grassTop);
    c.rect(x, yNear + 2, 1, h - yNear - 2, nearMeadow);
  }
}
