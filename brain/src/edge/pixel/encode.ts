// RGB565 big-endian packing, pure-TypeScript LZ4 block compressor, and
// stateful dirty-rectangle frame encoder producing proto FrameMsg payloads.

import { FrameCodec, type FrameMsg } from "../proto.ts";

export interface DirtyRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface EncodeFrameOptions {
  readonly full?: boolean;
  readonly grade?: number;
  readonly rev?: number;
}

/** Pack 8-bit RGB channels into big-endian RGB565 `[hi, lo]`. */
export function pack565BE(r: number, g: number, b: number): readonly [number, number] {
  const hi = ((r & 0xf8) | (g >> 5)) & 0xff;
  const lo = (((g & 0x1c) << 3) | (b >> 3)) & 0xff;
  return [hi, lo];
}

/** Convert an RGBA buffer (`4 * pixels` bytes) into big-endian RGB565 (`2 * pixels` bytes). */
export function rgbaToRgb565BE(rgba: Uint8Array, out?: Uint8Array): Uint8Array {
  const pixels = Math.trunc(rgba.length / 4);
  const dst = out !== undefined && out.length >= pixels * 2 ? out : new Uint8Array(pixels * 2);
  let di = 0;
  for (let si = 0; si < pixels * 4; si += 4) {
    const r = rgba[si]!;
    const g = rgba[si + 1]!;
    const b = rgba[si + 2]!;
    dst[di] = (r & 0xf8) | (g >> 5);
    dst[di + 1] = ((g & 0x1c) << 3) | (b >> 3);
    di += 2;
  }
  return dst;
}

// ---- Standard LZ4 block compressor ----------------------------------------

const LZ4_MINMATCH = 4;
const LZ4_LASTLITERALS = 5;
const LZ4_MFLIMIT = 12;
const LZ4_MAX_DISTANCE = 65535;
const LZ4_HASH_LOG = 14;
const LZ4_HASH_SIZE = 1 << LZ4_HASH_LOG;

// Reused synchronously across compress calls to keep frame encoding low-GC.
const LZ4_HASH_TABLE = new Int32Array(LZ4_HASH_SIZE);

function lz4Hash4(src: Uint8Array, pos: number): number {
  const v =
    (src[pos]! | (src[pos + 1]! << 8) | (src[pos + 2]! << 16) | (src[pos + 3]! << 24)) >>> 0;
  return Math.imul(v, 2654435761) >>> (32 - LZ4_HASH_LOG);
}

/**
 * Compress `src` using the standard raw LZ4 block format decoded by
 * `LZ4_decompress_safe` on ESP32 firmware.
 */
export function lz4CompressBlock(src: Uint8Array): Buffer {
  const srcLen = src.length;
  if (srcLen === 0) return Buffer.alloc(0);

  const maxOut = srcLen + Math.trunc(srcLen / 255) + 64;
  const dst = Buffer.allocUnsafe(maxOut);
  let op = 0;

  if (srcLen >= LZ4_MFLIMIT) {
    LZ4_HASH_TABLE.fill(-1);
    const mfLimit = srcLen - LZ4_MFLIMIT;
    const matchLimit = srcLen - LZ4_LASTLITERALS;

    LZ4_HASH_TABLE[lz4Hash4(src, 0)] = 0;
    let anchor = 0;
    let ip = 1;

    while (ip <= mfLimit) {
      const h = lz4Hash4(src, ip);
      let ref = LZ4_HASH_TABLE[h]!;
      LZ4_HASH_TABLE[h] = ip;

      if (
        ref < 0 ||
        ip - ref > LZ4_MAX_DISTANCE ||
        src[ref] !== src[ip] ||
        src[ref + 1] !== src[ip + 1] ||
        src[ref + 2] !== src[ip + 2] ||
        src[ref + 3] !== src[ip + 3]
      ) {
        ip++;
        continue;
      }

      // Extend match backward toward anchor while offset stays constant.
      while (ip > anchor && ref > 0 && src[ip - 1] === src[ref - 1]) {
        ip--;
        ref--;
      }

      // Emit literal length + literals.
      const litLen = ip - anchor;
      const tokenPos = op++;
      let token: number;
      if (litLen >= 15) {
        token = 0xf0;
        let rem = litLen - 15;
        while (rem >= 255) {
          dst[op++] = 255;
          rem -= 255;
        }
        dst[op++] = rem;
      } else {
        token = litLen << 4;
      }

      if (litLen > 0) {
        dst.set(src.subarray(anchor, anchor + litLen), op);
        op += litLen;
      }

      // Emit 16-bit little-endian match offset.
      const offset = ip - ref;
      dst[op++] = offset & 0xff;
      dst[op++] = (offset >> 8) & 0xff;

      // Extend match forward up to matchLimit (preserving LASTLITERALS).
      let matchLen = LZ4_MINMATCH;
      while (ip + matchLen < matchLimit && src[ref + matchLen] === src[ip + matchLen]) {
        matchLen++;
      }

      const mlCode = matchLen - LZ4_MINMATCH;
      if (mlCode >= 15) {
        token |= 0x0f;
        let rem = mlCode - 15;
        while (rem >= 255) {
          dst[op++] = 255;
          rem -= 255;
        }
        dst[op++] = rem;
      } else {
        token |= mlCode;
      }
      dst[tokenPos] = token;

      ip += matchLen;
      anchor = ip;

      if (ip <= mfLimit) {
        LZ4_HASH_TABLE[lz4Hash4(src, ip - 2)] = ip - 2;
        LZ4_HASH_TABLE[lz4Hash4(src, ip - 1)] = ip - 1;
      }
    }

    // Emit final trailing literals (low nibble MUST be 0).
    const lastLit = srcLen - anchor;
    if (lastLit >= 15) {
      dst[op++] = 0xf0;
      let rem = lastLit - 15;
      while (rem >= 255) {
        dst[op++] = 255;
        rem -= 255;
      }
      dst[op++] = rem;
    } else {
      dst[op++] = lastLit << 4;
    }
    if (lastLit > 0) {
      dst.set(src.subarray(anchor, srcLen), op);
      op += lastLit;
    }
  } else {
    // Short input (< 12 bytes): literal-only block.
    dst[op++] = srcLen << 4;
    dst.set(src, op);
    op += srcLen;
  }

  return Buffer.from(dst.subarray(0, op));
}

/**
 * Compute the dirty bounding rectangle between two big-endian RGB565 framebuffers,
 * rounding horizontal bounds outward to even coordinates (`x0 &= ~1`, `x1 = (x1 + 1) & ~1`)
 * so SPI DMA transfers stay 32-bit word aligned. Returns `null` if identical.
 */
export function computeDirtyRect(
  prev: Uint8Array,
  next: Uint8Array,
  width: number,
  height: number,
): DirtyRect | null {
  const expected = width * height * 2;
  if (prev.length !== expected || next.length !== expected) {
    return { x: 0, y: 0, w: width, h: height };
  }
  let minX = width;
  let minY = height;
  let maxX = 0;
  let maxY = 0;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width * 2;
    for (let x = 0; x < width; x++) {
      const i = rowOff + x * 2;
      if (prev[i] !== next[i] || prev[i + 1] !== next[i + 1]) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x + 1 > maxX) maxX = x + 1;
        if (y + 1 > maxY) maxY = y + 1;
      }
    }
  }

  if (minX >= maxX) return null;

  const x0 = minX & ~1;
  const x1 = Math.min(width, (maxX + 1) & ~1);
  return {
    x: x0,
    y: minY,
    w: x1 - x0,
    h: maxY - minY,
  };
}

/**
 * Stateful per-terminal framebuffer differ and RAW/LZ4 encoder.
 */
export class FrameEncoder {
  readonly width: number;
  readonly height: number;
  #prev: Uint8Array | null = null;
  #curr: Uint8Array;
  #rawScratch: Uint8Array;
  #prevGrade: number | null = null;
  #rev = 0;

  constructor(width: number, height: number) {
    if (width <= 0 || height <= 0) {
      throw new Error(`invalid frame geometry ${width}x${height}`);
    }
    this.width = width;
    this.height = height;
    const byteLen = width * height * 2;
    this.#curr = new Uint8Array(byteLen);
    this.#rawScratch = new Uint8Array(byteLen);
  }

  get rev(): number {
    return this.#rev;
  }

  /** Discard previous framebuffer state so the next encode sends a full frame. */
  reset(): void {
    this.#prev = null;
    this.#prevGrade = null;
  }

  encode(rgba: Uint8Array, options?: EncodeFrameOptions): FrameMsg | null;
  encode(rgba: Uint8Array, full?: boolean, grade?: number): FrameMsg | null;
  encode(
    rgba: Uint8Array,
    optionsOrFull?: EncodeFrameOptions | boolean,
    gradeArg?: number,
  ): FrameMsg | null {
    const full = typeof optionsOrFull === "boolean" ? optionsOrFull : optionsOrFull?.full === true;
    const grade = typeof optionsOrFull === "boolean" ? gradeArg : optionsOrFull?.grade;
    const explicitRev = typeof optionsOrFull === "object" ? optionsOrFull?.rev : undefined;

    const expectedRgba = this.width * this.height * 4;
    if (rgba.length < expectedRgba) {
      throw new Error(`rgba buffer too small: got ${rgba.length}, need ${expectedRgba}`);
    }

    rgbaToRgb565BE(rgba.subarray(0, expectedRgba), this.#curr);

    let rect: DirtyRect | null;
    if (full || this.#prev === null) {
      rect = { x: 0, y: 0, w: this.width, h: this.height };
    } else {
      rect = computeDirtyRect(this.#prev, this.#curr, this.width, this.height);
      if (rect === null) {
        if (grade === undefined || this.#prevGrade === null || grade === this.#prevGrade) {
          return null;
        }
        // Grade changed without pixel delta: send minimal even-aligned 2x1 heartbeat rect.
        rect = { x: 0, y: 0, w: Math.min(2, this.width), h: 1 };
      }
    }

    // Copy dirty rectangle into contiguous BE RGB565 slice.
    const rawLen = rect.w * rect.h * 2;
    const rawSub = this.#rawScratch.subarray(0, rawLen);
    if (rect.x === 0 && rect.w === this.width) {
      const startOff = rect.y * this.width * 2;
      rawSub.set(this.#curr.subarray(startOff, startOff + rawLen));
    } else {
      const rowBytes = rect.w * 2;
      let dstOff = 0;
      for (let row = 0; row < rect.h; row++) {
        const srcOff = ((rect.y + row) * this.width + rect.x) * 2;
        rawSub.set(this.#curr.subarray(srcOff, srcOff + rowBytes), dstOff);
        dstOff += rowBytes;
      }
    }

    const lz4Buf = lz4CompressBlock(rawSub);
    const useLz4 = lz4Buf.length < rawLen;
    const codec = useLz4 ? FrameCodec.LZ4 : FrameCodec.Raw;
    const data = useLz4 ? lz4Buf : Buffer.from(rawSub);

    // Swap front/back RGB565 buffers to avoid per-frame allocation.
    if (this.#prev === null) {
      this.#prev = new Uint8Array(this.#curr);
    } else {
      const tmp = this.#prev;
      this.#prev = this.#curr;
      this.#curr = tmp;
    }
    if (grade !== undefined) {
      this.#prevGrade = grade;
    }
    this.#rev = explicitRev ?? this.#rev + 1;

    return {
      x: rect.x,
      y: rect.y,
      w: rect.w,
      h: rect.h,
      revLo: this.#rev & 0xffff,
      codec,
      data,
    };
  }
}
