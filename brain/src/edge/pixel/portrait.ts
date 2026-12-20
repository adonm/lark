// Portrait sheet normalization (4x 512x512 quadrants -> 4 quantized pixel poses),
// background loading, companion theme derivation, and built-in placeholder creature.

import { randomBytes } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import {
  createRGBAImage,
  PixelCanvas,
  rgba,
  type RGBA,
  type RGBAImage,
  type Rect,
} from "./canvas.ts";
import { MINT, PEACH, PX_PANEL_BG, PX_TILE_BORDER } from "./icons.ts";

export const SHEET_SIDE = 1024;
export const PORTRAIT_HEIGHT = 80;
export const PIXEL_PORTRAIT_MAX_W = 84;
export const PIXEL_MAX_COLORS = 32;

export const POSES = ["idle", "blink", "talk", "think"] as const;
export type PoseName = (typeof POSES)[number];
export type PoseTuple = readonly [RGBAImage, RGBAImage, RGBAImage, RGBAImage];

export interface Theme {
  readonly bg: RGBAImage | null;
  readonly accent: RGBA;
  readonly accent2: RGBA;
  readonly border: RGBA;
}

export function poseFilename(pose: PoseName): string {
  return `pixel_${pose}.png`;
}

export function colorDiffSq(a: RGBA, b: RGBA): number {
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  return dr * dr + dg * dg + db * db;
}

function cornerColor(img: RGBAImage, cell: Rect): RGBA {
  const ch0: number[] = [];
  const ch1: number[] = [];
  const ch2: number[] = [];
  const data = img.data;
  const w = img.width;
  const xs = [cell.x0 + 8, cell.x1 - 13];
  const ys = [cell.y0 + 8, cell.y1 - 13];
  for (const bx of xs) {
    for (const by of ys) {
      for (let j = 0; j < 5; j++) {
        for (let i = 0; i < 5; i++) {
          const off = ((by + j) * w + (bx + i)) * 4;
          ch0.push(data[off]!);
          ch1.push(data[off + 1]!);
          ch2.push(data[off + 2]!);
        }
      }
    }
  }
  ch0.sort((a, b) => a - b);
  ch1.sort((a, b) => a - b);
  ch2.sort((a, b) => a - b);
  return rgba(ch0[50]!, ch1[50]!, ch2[50]!, 255);
}

function poseBounds(img: RGBAImage, r: Rect, bg: RGBA): Rect | null {
  const w = r.x1 - r.x0;
  const h = r.y1 - r.y0;
  const mask = new Uint8Array(w * h);
  const data = img.data;
  const imgW = img.width;
  const thresh = 25 * 25;

  for (let y = 0; y < h; y++) {
    const rowBase = (r.y0 + y) * imgW + r.x0;
    for (let x = 0; x < w; x++) {
      const off = (rowBase + x) * 4;
      const dr = data[off]! - bg.r;
      const dg = data[off + 1]! - bg.g;
      const db = data[off + 2]! - bg.b;
      if (dr * dr + dg * dg + db * db > thresh) {
        mask[y * w + x] = 1;
      }
    }
  }

  let bestX0 = 0;
  let bestY0 = 0;
  let bestX1 = 0;
  let bestY1 = 0;
  let largest = 0;
  const queue = new Int32Array(w * h);

  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === 0) continue;
    mask[i] = 0;
    let tail = 0;
    queue[tail++] = i;
    let minX = w;
    let minY = h;
    let maxX = 0;
    let maxY = 0;

    for (let head = 0; head < tail; head++) {
      const pos = queue[head]!;
      const x = pos % w;
      const y = Math.trunc(pos / w);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + 1 > maxX) maxX = x + 1;
      if (y + 1 > maxY) maxY = y + 1;

      if (x > 0 && mask[pos - 1] !== 0) {
        mask[pos - 1] = 0;
        queue[tail++] = pos - 1;
      }
      if (x + 1 < w && mask[pos + 1] !== 0) {
        mask[pos + 1] = 0;
        queue[tail++] = pos + 1;
      }
      if (y > 0 && mask[pos - w] !== 0) {
        mask[pos - w] = 0;
        queue[tail++] = pos - w;
      }
      if (y + 1 < h && mask[pos + w] !== 0) {
        mask[pos + w] = 0;
        queue[tail++] = pos + w;
      }
    }

    if (tail > largest) {
      largest = tail;
      bestX0 = minX + r.x0;
      bestY0 = minY + r.y0;
      bestX1 = maxX + r.x0;
      bestY1 = maxY + r.y0;
    }
  }

  if (largest < 1024 || bestX1 - bestX0 < 70 || bestY1 - bestY0 < 70) {
    return null;
  }
  return { x0: bestX0, y0: bestY0, x1: bestX1, y1: bestY1 };
}

function bilinearDownscale(src: RGBAImage, dstW: number, dstH: number): RGBAImage {
  const dst = createRGBAImage(dstW, dstH);
  const sData = src.data;
  const dData = dst.data;
  const sw = src.width;
  const sh = src.height;
  const scaleX = sw / dstW;
  const scaleY = sh / dstH;

  for (let dy = 0; dy < dstH; dy++) {
    const sy = Math.max(0, Math.min(sh - 1, (dy + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const fy = sy - y0;
    const invFy = 1 - fy;

    for (let dx = 0; dx < dstW; dx++) {
      const sx = Math.max(0, Math.min(sw - 1, (dx + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const fx = sx - x0;
      const invFx = 1 - fx;

      const w00 = invFx * invFy;
      const w10 = fx * invFy;
      const w01 = invFx * fy;
      const w11 = fx * fy;

      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;

      const out = (dy * dstW + dx) * 4;
      dData[out] = Math.round(
        sData[i00]! * w00 + sData[i10]! * w10 + sData[i01]! * w01 + sData[i11]! * w11,
      );
      dData[out + 1] = Math.round(
        sData[i00 + 1]! * w00 + sData[i10 + 1]! * w10 + sData[i01 + 1]! * w01 + sData[i11 + 1]! * w11,
      );
      dData[out + 2] = Math.round(
        sData[i00 + 2]! * w00 + sData[i10 + 2]! * w10 + sData[i01 + 2]! * w01 + sData[i11 + 2]! * w11,
      );
      dData[out + 3] = Math.round(
        sData[i00 + 3]! * w00 + sData[i10 + 3]! * w10 + sData[i01 + 3]! * w01 + sData[i11 + 3]! * w11,
      );
    }
  }
  return dst;
}

function channelRange(pts: readonly RGBA[]): { ch: 0 | 1 | 2; span: number } {
  let minR = 255;
  let maxR = 0;
  let minG = 255;
  let maxG = 0;
  let minB = 255;
  let maxB = 0;
  for (const p of pts) {
    if (p.r < minR) minR = p.r;
    if (p.r > maxR) maxR = p.r;
    if (p.g < minG) minG = p.g;
    if (p.g > maxG) maxG = p.g;
    if (p.b < minB) minB = p.b;
    if (p.b > maxB) maxB = p.b;
  }
  const rSpan = maxR - minR;
  const gSpan = maxG - minG;
  const bSpan = maxB - minB;
  if (rSpan >= gSpan && rSpan >= bSpan) return { ch: 0, span: rSpan };
  if (gSpan >= bSpan) return { ch: 1, span: gSpan };
  return { ch: 2, span: bSpan };
}

export function medianCutPalette(samples: readonly RGBA[], maxColors: number): RGBA[] {
  if (samples.length === 0) return [];
  const cap = Math.max(2, Math.trunc(maxColors));
  const boxes: RGBA[][] = [samples.slice()];

  while (boxes.length < cap) {
    let bestIdx = -1;
    let bestCh: 0 | 1 | 2 = 0;
    let bestSpan = 0;
    for (let i = 0; i < boxes.length; i++) {
      const pts = boxes[i]!;
      if (pts.length < 2) continue;
      const { ch, span } = channelRange(pts);
      if (span > bestSpan) {
        bestIdx = i;
        bestCh = ch;
        bestSpan = span;
      }
    }
    if (bestIdx < 0 || bestSpan === 0) break;

    const pts = boxes[bestIdx]!;
    if (bestCh === 0) {
      pts.sort((a, b) => a.r - b.r);
    } else if (bestCh === 1) {
      pts.sort((a, b) => a.g - b.g);
    } else {
      pts.sort((a, b) => a.b - b.b);
    }
    const mid = Math.trunc(pts.length / 2);
    boxes[bestIdx] = pts.slice(0, mid);
    boxes.push(pts.slice(mid));
  }

  const palette: RGBA[] = [];
  for (const pts of boxes) {
    if (pts.length === 0) continue;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (const p of pts) {
      sumR += p.r;
      sumG += p.g;
      sumB += p.b;
    }
    const n = pts.length;
    const half = Math.trunc(n / 2);
    palette.push(
      rgba(
        Math.trunc((sumR + half) / n),
        Math.trunc((sumG + half) / n),
        Math.trunc((sumB + half) / n),
        255,
      ),
    );
  }
  return palette;
}

function nearestColor(r: number, g: number, b: number, palette: readonly RGBA[]): RGBA {
  let best = palette[0]!;
  let dr = r - best.r;
  let dg = g - best.g;
  let db = b - best.b;
  let bestDist = dr * dr + dg * dg + db * db;
  for (let i = 1; i < palette.length; i++) {
    const p = palette[i]!;
    dr = r - p.r;
    dg = g - p.g;
    db = b - p.b;
    const d = dr * dr + dg * dg + db * db;
    if (d < bestDist) {
      best = p;
      bestDist = d;
    }
  }
  return best;
}

export function quantizePortraitPoses(
  imgs: readonly (RGBAImage | null | undefined)[],
  maxColors = PIXEL_MAX_COLORS,
): void {
  const samples: RGBA[] = [];
  for (const img of imgs) {
    if (img == null) continue;
    const data = img.data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3]! >= 128) {
        samples.push(rgba(data[i]!, data[i + 1]!, data[i + 2]!, 255));
      }
    }
  }
  if (samples.length === 0) return;

  const palette = medianCutPalette(samples, maxColors);
  if (palette.length === 0) return;

  for (const img of imgs) {
    if (img == null) continue;
    const data = img.data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3]! < 128) {
        data[i] = 0;
        data[i + 1] = 0;
        data[i + 2] = 0;
        data[i + 3] = 0;
        continue;
      }
      const mapped = nearestColor(data[i]!, data[i + 1]!, data[i + 2]!, palette);
      data[i] = mapped.r;
      data[i + 1] = mapped.g;
      data[i + 2] = mapped.b;
      data[i + 3] = 255;
    }
  }
}

/**
 * Normalize a 1024x1024 4-quadrant RGBA sheet ([idle, blink, talk, think]) into
 * four uniformly scaled, background-stripped, jointly 32-color quantized poses.
 */
export function normalizePortraitSheet(
  sheet: RGBAImage,
  targetH = PORTRAIT_HEIGHT,
): PoseTuple {
  if (sheet.width !== SHEET_SIDE || sheet.height !== SHEET_SIDE) {
    throw new Error(`portrait sheet must be ${SHEET_SIDE}x${SHEET_SIDE}`);
  }
  const effTargetH = targetH < 16 ? PORTRAIT_HEIGHT : targetH;
  const side = SHEET_SIDE / 2;

  const crops: Rect[] = [];
  const bgs: RGBA[] = [];
  let maxCropW = 1;
  let maxCropH = 1;

  for (let i = 0; i < POSES.length; i++) {
    const cx0 = (i % 2) * side;
    const cy0 = Math.trunc(i / 2) * side;
    const cell: Rect = { x0: cx0, y0: cy0, x1: cx0 + side, y1: cy0 + side };
    const bg = cornerColor(sheet, cell);
    bgs.push(bg);
    const inner: Rect = { x0: cell.x0 + 10, y0: cell.y0 + 10, x1: cell.x1 - 10, y1: cell.y1 - 10 };
    const found = poseBounds(sheet, inner, bg);
    if (found === null) {
      throw new Error(`portrait ${POSES[i]!} has no silhouette`);
    }
    const padded: Rect = {
      x0: Math.max(cell.x0, found.x0 - 2),
      y0: Math.max(cell.y0, found.y0 - 2),
      x1: Math.min(cell.x1, found.x1 + 2),
      y1: Math.min(cell.y1, found.y1 + 2),
    };
    crops.push(padded);
    maxCropW = Math.max(maxCropW, padded.x1 - padded.x0);
    maxCropH = Math.max(maxCropH, padded.y1 - padded.y0);
  }

  const scale = Math.min(effTargetH / maxCropH, PIXEL_PORTRAIT_MAX_W / maxCropW);
  const outPoses: RGBAImage[] = [];
  const sData = sheet.data;
  const tightThresh = 18 * 18;

  for (let i = 0; i < POSES.length; i++) {
    const crop = crops[i]!;
    const bg = bgs[i]!;
    const cx0 = (i % 2) * side;
    const cy0 = Math.trunc(i / 2) * side;
    const cw = side;
    const ch = side;

    // Foreground mask with tighter tolerance (18) + 2 px outline gap sealing.
    const fg = new Uint8Array(cw * ch);
    for (let ly = 0; ly < ch; ly++) {
      const rowOff = (cy0 + ly) * SHEET_SIDE + cx0;
      for (let lx = 0; lx < cw; lx++) {
        const off = (rowOff + lx) * 4;
        if (sData[off + 3]! >= 128) {
          const dr = sData[off]! - bg.r;
          const dg = sData[off + 1]! - bg.g;
          const db = sData[off + 2]! - bg.b;
          if (dr * dr + dg * dg + db * db > tightThresh) {
            fg[ly * cw + lx] = 1;
          }
        }
      }
    }

    const sealed = new Uint8Array(fg);
    for (let ly = 2; ly < ch - 2; ly++) {
      const row = ly * cw;
      for (let lx = 2; lx < cw - 2; lx++) {
        const idx = row + lx;
        if (sealed[idx] !== 0) continue;
        if (
          ((fg[idx - 1] !== 0 || fg[idx - 2] !== 0) && (fg[idx + 1] !== 0 || fg[idx + 2] !== 0)) ||
          ((fg[idx - cw] !== 0 || fg[idx - 2 * cw] !== 0) && (fg[idx + cw] !== 0 || fg[idx + 2 * cw] !== 0))
        ) {
          sealed[idx] = 1;
        }
      }
    }

    // Flood-fill background from all 4 borders of the quadrant.
    const bgMask = new Uint8Array(cw * ch);
    const q = new Int32Array(cw * ch);
    let tail = 0;
    const tryPush = (lx: number, ly: number): void => {
      if (lx < 0 || ly < 0 || lx >= cw || ly >= ch) return;
      const idx = ly * cw + lx;
      if (bgMask[idx] !== 0 || sealed[idx] !== 0) return;
      bgMask[idx] = 1;
      q[tail++] = idx;
    };

    for (let lx = 0; lx < cw; lx++) {
      tryPush(lx, 0);
      tryPush(lx, ch - 1);
    }
    for (let ly = 0; ly < ch; ly++) {
      tryPush(0, ly);
      tryPush(cw - 1, ly);
    }
    for (let head = 0; head < tail; head++) {
      const pos = q[head]!;
      const lx = pos % cw;
      const ly = Math.trunc(pos / cw);
      tryPush(lx - 1, ly);
      tryPush(lx + 1, ly);
      tryPush(lx, ly - 1);
      tryPush(lx, ly + 1);
    }

    const cropW = crop.x1 - crop.x0;
    const cropH = crop.y1 - crop.y0;
    const masked = createRGBAImage(cropW, cropH);
    const mData = masked.data;
    for (let y = crop.y0; y < crop.y1; y++) {
      const ly = y - cy0;
      const dstY = y - crop.y0;
      for (let x = crop.x0; x < crop.x1; x++) {
        const lx = x - cx0;
        if (bgMask[ly * cw + lx] !== 0) continue;
        const sOff = (y * SHEET_SIDE + x) * 4;
        const dOff = (dstY * cropW + (x - crop.x0)) * 4;
        mData[dOff] = sData[sOff]!;
        mData[dOff + 1] = sData[sOff + 1]!;
        mData[dOff + 2] = sData[sOff + 2]!;
        mData[dOff + 3] = 255;
      }
    }

    const dstW = Math.max(1, Math.round(cropW * scale));
    const dstH = Math.max(1, Math.round(cropH * scale));
    const dst = bilinearDownscale(masked, dstW, dstH);
    const dData = dst.data;

    // Snap alpha to 0 or 255 and un-premultiply edge pixels to prevent dark halos.
    for (let p = 0; p < dData.length; p += 4) {
      const a = dData[p + 3]!;
      if (a < 128) {
        dData[p] = 0;
        dData[p + 1] = 0;
        dData[p + 2] = 0;
        dData[p + 3] = 0;
        continue;
      }
      if (a < 255) {
        dData[p] = Math.min(255, Math.trunc((dData[p]! * 255) / a));
        dData[p + 1] = Math.min(255, Math.trunc((dData[p + 1]! * 255) / a));
        dData[p + 2] = Math.min(255, Math.trunc((dData[p + 2]! * 255) / a));
      }
      dData[p + 3] = 255;
    }

    // Strip isolated 1 px fringe specks.
    for (let y = 0; y < dstH; y++) {
      for (let x = 0; x < dstW; x++) {
        const off = (y * dstW + x) * 4;
        if (dData[off + 3]! === 0) continue;
        let neighbors = 0;
        if (x > 0 && dData[off - 4 + 3]! > 0) neighbors++;
        if (x + 1 < dstW && dData[off + 4 + 3]! > 0) neighbors++;
        if (y > 0 && dData[off - dstW * 4 + 3]! > 0) neighbors++;
        if (y + 1 < dstH && dData[off + dstW * 4 + 3]! > 0) neighbors++;
        if (neighbors <= 1) {
          dData[off] = 0;
          dData[off + 1] = 0;
          dData[off + 2] = 0;
          dData[off + 3] = 0;
        }
      }
    }

    outPoses.push(dst);
  }

  quantizePortraitPoses(outPoses, PIXEL_MAX_COLORS);
  return [outPoses[0]!, outPoses[1]!, outPoses[2]!, outPoses[3]!];
}

async function decodePngRGBA(path: string): Promise<RGBAImage> {
  const { data, info } = await sharp(path)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    width: info.width,
    height: info.height,
    data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
  };
}

async function writePngAtomic(path: string, img: RGBAImage): Promise<void> {
  const pngBuf = await sharp(Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength), {
    raw: { width: img.width, height: img.height, channels: 4 },
  })
    .png()
    .toBuffer();
  const tmpPath = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tmpPath, pngBuf, { mode: 0o600 });
    await rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export async function saveNormalizedPoses(dir: string, poses: PoseTuple): Promise<void> {
  for (let i = 0; i < POSES.length; i++) {
    const pose = POSES[i]!;
    await writePngAtomic(join(dir, poseFilename(pose)), poses[i]!);
  }
}

/**
 * Read `sheet.png` in `dir`, normalize into 4 quantized pixel poses, and
 * atomically write `pixel_idle.png`, `pixel_blink.png`, `pixel_talk.png`, `pixel_think.png`.
 */
export async function normalizePortraitDir(dir: string, targetH = PORTRAIT_HEIGHT): Promise<void> {
  const sheet = await decodePngRGBA(join(dir, "sheet.png"));
  const poses = normalizePortraitSheet(sheet, targetH);
  await saveNormalizedPoses(dir, poses);
}

/**
 * Load the four normalized pose PNGs from `dir`, or normalize `sheet.png` on demand.
 */
export async function loadOrNormalizePoses(
  dir: string,
  targetH = PORTRAIT_HEIGHT,
): Promise<PoseTuple> {
  try {
    const loaded = await Promise.all(
      POSES.map((pose) => decodePngRGBA(join(dir, poseFilename(pose)))),
    );
    return [loaded[0]!, loaded[1]!, loaded[2]!, loaded[3]!];
  } catch {
    // Fall through to normalize sheet.png.
  }
  const sheet = await decodePngRGBA(join(dir, "sheet.png"));
  const poses = normalizePortraitSheet(sheet, targetH);
  await saveNormalizedPoses(dir, poses).catch(() => undefined);
  return poses;
}

/**
 * Load `bg.png` from `dir`, cover-cropped to `w x h` when positive dimensions are given.
 * Returns `null` if no background file exists or it cannot be decoded.
 */
export async function loadBackground(
  dir: string,
  w = 0,
  h = 0,
): Promise<RGBAImage | null> {
  try {
    let pipeline = sharp(join(dir, "bg.png"));
    if (w > 0 && h > 0) {
      pipeline = pipeline.resize(w, h, { fit: "cover", position: "centre" });
    }
    const { data, info } = await pipeline
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return {
      width: info.width,
      height: info.height,
      data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    };
  } catch {
    return null;
  }
}

export function defaultTheme(): Theme {
  return {
    bg: null,
    accent: PEACH,
    accent2: MINT,
    border: PX_TILE_BORDER,
  };
}

function ensureBrightAccent(c: RGBA): RGBA {
  const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  if (lum < 145) {
    const mix = (165 - lum) / Math.max(1, 255 - lum);
    return rgba(
      Math.min(255, Math.trunc(c.r + (255 - c.r) * mix)),
      Math.min(255, Math.trunc(c.g + (255 - c.g) * mix)),
      Math.min(255, Math.trunc(c.b + (255 - c.b) * mix)),
      255,
    );
  }
  return rgba(c.r, c.g, c.b, 255);
}

interface ColorBucket {
  r: number;
  g: number;
  b: number;
  count: number;
  score: number;
}

export function deriveTheme(
  poses: readonly (RGBAImage | null | undefined)[],
  bg: RGBAImage | null = null,
): Theme {
  const base = defaultTheme();
  const buckets = new Map<number, ColorBucket>();

  for (const img of poses) {
    if (img == null) continue;
    const data = img.data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3]! < 128) continue;
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      let bk = buckets.get(key);
      if (bk === undefined) {
        bk = { r: 0, g: 0, b: 0, count: 0, score: 0 };
        buckets.set(key, bk);
      }
      bk.r += r;
      bk.g += g;
      bk.b += b;
      bk.count++;
    }
  }

  if (buckets.size === 0) {
    return { ...base, bg };
  }

  const list: ColorBucket[] = [];
  for (const bk of buckets.values()) {
    const r = bk.r / bk.count;
    const g = bk.g / bk.count;
    const bl = bk.b / bk.count;
    const maxC = Math.max(r, g, bl);
    const minC = Math.min(r, g, bl);
    const sat = maxC - minC;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    if (lum < 35 || lum > 245) continue;
    bk.score = sat * 2.0 + Math.sqrt(bk.count);
    list.push(bk);
  }

  if (list.length === 0) {
    return { ...base, bg };
  }

  list.sort((a, b) => b.score - a.score);
  const avgColor = (bk: ColorBucket): RGBA =>
    rgba(Math.trunc(bk.r / bk.count), Math.trunc(bk.g / bk.count), Math.trunc(bk.b / bk.count), 255);

  const c1 = ensureBrightAccent(avgColor(list[0]!));
  const border = rgba(
    Math.trunc((c1.r * 3 + PX_PANEL_BG.r * 5) / 8),
    Math.trunc((c1.g * 3 + PX_PANEL_BG.g * 5) / 8),
    Math.trunc((c1.b * 3 + PX_PANEL_BG.b * 5) / 8),
    255,
  );
  let accent2 = base.accent2;
  for (let i = 1; i < list.length; i++) {
    const c2 = ensureBrightAccent(avgColor(list[i]!));
    if (colorDiffSq(c1, c2) > 55 * 55) {
      accent2 = c2;
      break;
    }
  }
  return { bg, accent: c1, accent2, border };
}

let cachedPlaceholderPoses: PoseTuple | null = null;
let cachedPlaceholderTheme: Theme | null = null;

function buildPlaceholderPoses(): PoseTuple {
  const body = [
    "....kkkkkkkk....",
    "..kkmmmmmmmmkk..",
    ".kmmmmmmmmmmmmk.",
    ".kmmwwwwmmmmmmk.",
    "kmmwmmmmmmmmmmmk",
    "kmmmkmmmmmmkmmmk",
    "kmmmkmmmmmmkmmmk",
    "kmmmmmmmmmmmmmmk",
    "kmmmmppmmppmmmmk",
    "kmmmmmmkkmmmmmmk",
    ".kmmmmmmmmmmmmk.",
    ".kmmmmmmmmmmmmk.",
    "..kkmmmmmmmmkk..",
    "...kmmk..kmmk...",
    "...kkk....kkk...",
    "................",
  ];
  const blink = [...body];
  blink[5] = "kmmkkmmmmmmkkmmk";
  blink[6] = "kmmmmmmmmmmmmmmk";

  const talk = [...body];
  talk[9] = "kmmmmmkkkkmmmmmk";
  talk[10] = ".kmmmmkrrkmmmmk.";

  const think = [...body];
  think[5] = "kmmmmkmmmmmmkmmk";
  think[6] = "kmmmmkmmmmmmkmmk";
  think[9] = "kmmmmmmkmmmmmmmk";

  const pal: Readonly<Record<string, RGBA>> = {
    ".": rgba(0, 0, 0, 0),
    k: rgba(52, 40, 58, 255),
    m: rgba(154, 229, 195, 255),
    w: rgba(235, 252, 245, 255),
    p: rgba(255, 193, 168, 255),
    r: rgba(235, 130, 145, 255),
  };

  const sprites = [body, blink, talk, think] as const;
  const poses: RGBAImage[] = [];
  for (const rows of sprites) {
    const c = new PixelCanvas(64, 64);
    c.blitSprite(0, 0, rows, pal, 4);
    poses.push(c.image);
  }
  return [poses[0]!, poses[1]!, poses[2]!, poses[3]!];
}

/** Return the shared 64x64 (16x16 @ 4x) placeholder creature poses. */
export function placeholderPoses(): PoseTuple {
  if (cachedPlaceholderPoses === null) {
    cachedPlaceholderPoses = buildPlaceholderPoses();
  }
  return cachedPlaceholderPoses;
}

/** Return the theme derived from the placeholder creature poses. */
export function placeholderTheme(): Theme {
  if (cachedPlaceholderTheme === null) {
    cachedPlaceholderTheme = deriveTheme(placeholderPoses(), null);
  }
  return cachedPlaceholderTheme;
}

/** Center-crop `bg` to `c` and darken toward `PX_PANEL_BG` so UI panels remain readable. */
export function darkenBackground(c: PixelCanvas, bg: RGBAImage | null | undefined): void {
  if (bg == null) {
    c.fill(PX_PANEL_BG);
    return;
  }
  const bw = bg.width;
  const bh = bg.height;
  const sData = bg.data;
  const ox = Math.trunc((bw - c.width) / 2);
  const oy = Math.trunc((bh - c.height) / 2);

  for (let y = 0; y < c.height; y++) {
    const sy = Math.max(0, Math.min(bh - 1, oy + y));
    for (let x = 0; x < c.width; x++) {
      const sx = Math.max(0, Math.min(bw - 1, ox + x));
      const off = (sy * bw + sx) * 4;
      c.set(
        x,
        y,
        rgba(
          Math.trunc((sData[off]! * 26 + PX_PANEL_BG.r * 74) / 100),
          Math.trunc((sData[off + 1]! * 26 + PX_PANEL_BG.g * 74) / 100),
          Math.trunc((sData[off + 2]! * 26 + PX_PANEL_BG.b * 74) / 100),
          255,
        ),
      );
    }
  }
}
