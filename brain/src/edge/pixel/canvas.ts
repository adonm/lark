// Logical-pixel canvas, display geometry specs, and nearest-neighbor scaler.

import { applyAtmosphereLut } from "./lut.ts";

export interface RGBA {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export interface RGBAImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface Rect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

export interface ScreenSpec {
  readonly logicalW: number;
  readonly logicalH: number;
  readonly artScale: number;
  readonly bodyTextScale: number;
  readonly titleTextScale: number;
  readonly safe: Rect;
  readonly round: boolean;
}

export function rgba(r: number, g: number, b: number, a = 255): RGBA {
  return { r, g, b, a };
}

export function makeRect(x0: number, y0: number, x1: number, y1: number): Rect {
  return { x0, y0, x1, y1 };
}

export function rectW(r: Rect): number {
  return Math.max(0, r.x1 - r.x0);
}

export function rectH(r: Rect): number {
  return Math.max(0, r.y1 - r.y0);
}

export function physicalRect(r: Rect, artScale: number): Rect {
  return {
    x0: r.x0 * artScale,
    y0: r.y0 * artScale,
    x1: r.x1 * artScale,
    y1: r.y1 * artScale,
  };
}

export const SpecVoCat: ScreenSpec = {
  logicalW: 120,
  logicalH: 120,
  artScale: 3,
  bodyTextScale: 2,
  titleTextScale: 3,
  safe: { x0: 18, y0: 18, x1: 102, y1: 102 },
  round: true,
};

export const SpecBox3: ScreenSpec = {
  logicalW: 160,
  logicalH: 120,
  artScale: 2,
  bodyTextScale: 2,
  titleTextScale: 2,
  safe: { x0: 4, y0: 4, x1: 156, y1: 116 },
  round: false,
};

export function specForGeometry(width: number, height: number, shape: "round" | "rect" | string): ScreenSpec {
  if (shape === "rect" || width !== height) {
    return SpecBox3;
  }
  return SpecVoCat;
}

export function createRGBAImage(width: number, height: number): RGBAImage {
  return {
    width,
    height,
    data: new Uint8Array(width * height * 4),
  };
}

export function getRGBA(img: RGBAImage, x: number, y: number): RGBA {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) {
    return { r: 0, g: 0, b: 0, a: 0 };
  }
  const off = (y * img.width + x) * 4;
  return {
    r: img.data[off]!,
    g: img.data[off + 1]!,
    b: img.data[off + 2]!,
    a: img.data[off + 3]!,
  };
}

export function setRGBA(img: RGBAImage, x: number, y: number, col: RGBA): void {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const off = (y * img.width + x) * 4;
  img.data[off] = col.r;
  img.data[off + 1] = col.g;
  img.data[off + 2] = col.b;
  img.data[off + 3] = col.a;
}

export class PixelCanvas {
  readonly width: number;
  readonly height: number;
  readonly image: RGBAImage;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.image = createRGBAImage(width, height);
  }

  fill(col: RGBA): void {
    this.rect(0, 0, this.width, this.height, col);
  }

  set(x: number, y: number, col: RGBA): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || col.a === 0) {
      return;
    }
    const data = this.image.data;
    const off = (y * this.width + x) * 4;
    if (col.a === 255) {
      data[off] = col.r;
      data[off + 1] = col.g;
      data[off + 2] = col.b;
      data[off + 3] = 255;
      return;
    }
    const a = col.a;
    const inv = 255 - a;
    data[off] = Math.trunc((col.r * a + data[off]! * inv + 127) / 255);
    data[off + 1] = Math.trunc((col.g * a + data[off + 1]! * inv + 127) / 255);
    data[off + 2] = Math.trunc((col.b * a + data[off + 2]! * inv + 127) / 255);
    data[off + 3] = 255;
  }

  rect(x: number, y: number, w: number, h: number, col: RGBA): void {
    if (w <= 0 || h <= 0 || col.a === 0) return;
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const x1 = Math.min(this.width, x + w);
    const y1 = Math.min(this.height, y + h);
    if (x0 >= x1 || y0 >= y1) return;
    const data = this.image.data;
    if (col.a === 255) {
      for (let py = y0; py < y1; py++) {
        let off = (py * this.width + x0) * 4;
        for (let px = x0; px < x1; px++) {
          data[off] = col.r;
          data[off + 1] = col.g;
          data[off + 2] = col.b;
          data[off + 3] = 255;
          off += 4;
        }
      }
      return;
    }
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        this.set(px, py, col);
      }
    }
  }

  panel(x: number, y: number, w: number, h: number, bg: RGBA, border: RGBA): void {
    if (w < 2 || h < 2) return;
    this.rect(x + 1, y + 1, w - 2, h - 2, bg);
    this.rect(x + 1, y, w - 2, 1, border);
    this.rect(x + 1, y + h - 1, w - 2, 1, border);
    this.rect(x, y + 1, 1, h - 2, border);
    this.rect(x + w - 1, y + 1, 1, h - 2, border);
  }

  blit(x: number, y: number, src: RGBAImage | null | undefined): void {
    if (src == null) return;
    const sw = src.width;
    const sh = src.height;
    const sdata = src.data;
    for (let sy = 0; sy < sh; sy++) {
      const dy = y + sy;
      if (dy < 0 || dy >= this.height) continue;
      for (let sx = 0; sx < sw; sx++) {
        const dx = x + sx;
        if (dx < 0 || dx >= this.width) continue;
        const off = (sy * sw + sx) * 4;
        const a = sdata[off + 3]!;
        if (a > 0) {
          this.set(dx, dy, {
            r: sdata[off]!,
            g: sdata[off + 1]!,
            b: sdata[off + 2]!,
            a,
          });
        }
      }
    }
  }

  blitSprite(
    x: number,
    y: number,
    rows: readonly string[],
    palette: Readonly<Record<string, RGBA>>,
    scale = 1,
  ): void {
    const sc = Math.max(1, Math.trunc(scale));
    for (let j = 0; j < rows.length; j++) {
      const row = rows[j]!;
      for (let i = 0; i < row.length; i++) {
        const key = row[i]!;
        const col = palette[key];
        if (col === undefined || col.a === 0) continue;
        this.rect(x + i * sc, y + j * sc, sc, sc, col);
      }
    }
  }

  applyLut(grade: number): void {
    applyAtmosphereLut(this.image, grade);
  }

  scaleNearest(scale: number): RGBAImage {
    const sc = Math.max(1, Math.trunc(scale));
    const outW = this.width * sc;
    const outH = this.height * sc;
    const out = createRGBAImage(outW, outH);
    const src = this.image.data;
    const dst = out.data;
    if (sc === 1) {
      dst.set(src);
      return out;
    }
    const srcStride = this.width * 4;
    const dstStride = outW * 4;
    for (let y = 0; y < this.height; y++) {
      const sRowOff = y * srcStride;
      const firstDstRowOff = y * sc * dstStride;
      let dOff = firstDstRowOff;
      for (let x = 0; x < this.width; x++) {
        const si = sRowOff + x * 4;
        const r = src[si]!;
        const g = src[si + 1]!;
        const b = src[si + 2]!;
        const a = src[si + 3]!;
        for (let sx = 0; sx < sc; sx++) {
          dst[dOff] = r;
          dst[dOff + 1] = g;
          dst[dOff + 2] = b;
          dst[dOff + 3] = a;
          dOff += 4;
        }
      }
      // Replicate the scaled scanline across the remaining (sc - 1) rows.
      const rowSlice = dst.subarray(firstDstRowOff, firstDstRowOff + dstStride);
      for (let sy = 1; sy < sc; sy++) {
        dst.set(rowSlice, firstDstRowOff + sy * dstStride);
      }
    }
    return out;
  }
}
