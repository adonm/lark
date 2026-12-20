import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import QRCode from "qrcode";
import sharp from "sharp";
import { FrameCodec } from "../proto.ts";
import type { HitBox, Screen } from "../types.ts";
import {
  applyAtmosphereLut,
  AssetCache,
  atmosphereSlotKeys,
  computeDirtyRect,
  computePairQRLayout,
  createRGBAImage,
  CUSTOM_CANVAS_PALETTE,
  DANGER,
  deriveTheme,
  DOGICA_BOLD,
  DOGICA_REGULAR,
  drawTextPhysical,
  FrameEncoder,
  getAtmosphereLut,
  GradeDawn,
  GradeDay,
  GradeDusk,
  gradeForMinutes,
  gradeForTime,
  GradeNight,
  hitTest,
  HOME_MENU_ITEMS,
  loadBackground,
  loadOrNormalizePoses,
  lz4CompressBlock,
  measureTextPx,
  MENU_SPRITES,
  MINT,
  normalizePortraitDir,
  pack565BE,
  PEACH,
  PixelCanvas,
  placeholderPoses,
  PX_PANEL_BG,
  PX_WARN,
  renderCustomCanvas,
  renderCustomCard,
  resolveHit,
  rgbaToRgb565BE,
  SKY,
  SpecBox3,
  specForGeometry,
  SpecVoCat,
  STATUS_SPRITES,
  truncateEllipsisPx,
  wrapTextPx,
} from "./index.ts";
import { ATMOSPHERE_EDGES } from "./lut.ts";
import { physicalRect, rgba } from "./canvas.ts";

/**
 * Independent strict standard LZ4 block decompressor mirroring `firmware/main/frame.c`
 * and `LZ4_decompress_safe` semantics.
 */
function lz4DecompressBlock(src: Uint8Array, expectedLen: number): Uint8Array {
  const dst = new Uint8Array(expectedLen);
  let ip = 0;
  let op = 0;
  const iend = src.length;

  while (ip < iend) {
    const token = src[ip++]!;
    let litLen = token >>> 4;
    if (litLen === 15) {
      let s: number;
      do {
        assert.ok(ip < iend, "truncated LZ4 literal length");
        s = src[ip++]!;
        litLen += s;
      } while (s === 255);
    }
    assert.ok(ip + litLen <= iend, "LZ4 literal overflows input");
    assert.ok(op + litLen <= expectedLen, "LZ4 literal overflows output");
    if (litLen > 0) {
      dst.set(src.subarray(ip, ip + litLen), op);
      ip += litLen;
      op += litLen;
    }
    if (ip === iend) {
      assert.equal(token & 0x0f, 0, "final LZ4 sequence must have zero match nibble");
      break;
    }
    assert.ok(ip + 2 <= iend, "truncated LZ4 offset");
    const offset = src[ip]! | (src[ip + 1]! << 8);
    ip += 2;
    assert.ok(offset > 0 && offset <= op, `invalid LZ4 offset ${offset} at op=${op}`);

    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let s: number;
      do {
        assert.ok(ip < iend, "truncated LZ4 match length");
        s = src[ip++]!;
        matchLen += s;
      } while (s === 255);
    }
    assert.ok(op + matchLen <= expectedLen, "LZ4 match overflows output");
    // Byte-by-byte copy preserves overlapping RLE-style matches (offset < matchLen).
    let matchPos = op - offset;
    for (let i = 0; i < matchLen; i++) {
      dst[op++] = dst[matchPos++]!;
    }
  }

  assert.equal(op, expectedLen, `LZ4 decoded ${op} bytes, want ${expectedLen}`);
  return dst;
}

function rectsOverlap(a: HitBox, b: HitBox): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

test("dogica Regular and Bold match golden glyphs.txt bit-for-bit", async () => {
  const goldenPath = resolve(import.meta.dirname, "testdata/glyphs.txt");
  const raw = await readFile(goldenPath, "utf8");
  const fonts = new Map([
    ["Regular", DOGICA_REGULAR],
    ["Bold", DOGICA_BOLD],
  ]);
  const seen = new Map<string, number>([
    ["Regular", 0],
    ["Bold", 0],
  ]);

  const lines = raw.trim().split("\n");
  assert.equal(lines.length, 396);

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const fields = lines[lineIdx]!.split("\t");
    assert.ok(fields.length >= 7, `line ${lineIdx + 1} has too few fields`);
    const fontName = fields[0]!;
    const font = fonts.get(fontName);
    assert.ok(font !== undefined, `unknown font ${fontName}`);
    const cp = Number.parseInt(fields[1]!.replace(/^U\+/, ""), 16);
    const glyph = font.lookup(cp);
    assert.ok(glyph !== undefined, `${fontName} missing U+${cp.toString(16)}`);

    const wantAdvance = Number.parseInt(fields[2]!, 10);
    const wantWidth = Number.parseInt(fields[3]!, 10);
    const wantHeight = Number.parseInt(fields[4]!, 10);
    const wantXOff = Number.parseInt(fields[5]!, 10);
    const wantYOff = Number.parseInt(fields[6]!, 10);
    const wantRows = fields.slice(7).map((h) => Number.parseInt(h, 16));

    assert.equal(glyph.advance, wantAdvance, `${fontName} U+${cp.toString(16)} advance`);
    assert.equal(glyph.width, wantWidth, `${fontName} U+${cp.toString(16)} width`);
    assert.equal(glyph.height, wantHeight, `${fontName} U+${cp.toString(16)} height`);
    assert.equal(glyph.xOff, wantXOff, `${fontName} U+${cp.toString(16)} xOff`);
    assert.equal(glyph.yOff, wantYOff, `${fontName} U+${cp.toString(16)} yOff`);
    assert.deepEqual([...glyph.rows], wantRows, `${fontName} U+${cp.toString(16)} rows`);
    seen.set(fontName, (seen.get(fontName) ?? 0) + 1);
  }

  assert.equal(seen.get("Regular"), DOGICA_REGULAR.glyphCount);
  assert.equal(seen.get("Bold"), DOGICA_BOLD.glyphCount);
  assert.equal(DOGICA_REGULAR.ascent, 7);
  assert.equal(DOGICA_REGULAR.lineHeight, 10);
  assert.equal(DOGICA_BOLD.ascent, 7);
  assert.equal(DOGICA_BOLD.lineHeight, 10);
});

test("dogica measurement, wrapping, truncation, and physical rasterization", () => {
  const img = createRGBAImage(100, 30);
  drawTextPhysical(img, 2, 3, "Hi!", DOGICA_BOLD, 2, rgba(255, 200, 100, 255));
  // Verify pixels were actually plotted for 'H' (width 6, xOff 1 -> starts at x = 2 + 2 = 4).
  const off = (3 * 100 + 4) * 4;
  assert.deepEqual([img.data[off], img.data[off + 1], img.data[off + 2], img.data[off + 3]], [255, 200, 100, 255]);

  assert.equal(measureTextPx("Menu", DOGICA_REGULAR, 2), (8 + 7 + 7 + 7) * 2);
  assert.equal(measureTextPx("?", DOGICA_REGULAR, 1), measureTextPx("\u2603", DOGICA_REGULAR, 1));

  const wrapped = wrapTextPx("Hello brave new world supercalifragilistic", DOGICA_REGULAR, 2, 80);
  assert.ok(wrapped.length >= 4);
  for (const line of wrapped) {
    assert.ok(measureTextPx(line, DOGICA_REGULAR, 2) <= 80, `line overflowed: ${line}`);
  }

  const trunc = truncateEllipsisPx("Very long companion label", DOGICA_REGULAR, 2, 80);
  assert.ok(trunc.endsWith("\u2026"));
  assert.ok(measureTextPx(trunc, DOGICA_REGULAR, 2) <= 80);
});

test("atmosphere LUT phases, smoothness, monotonicity, and visual contrast", () => {
  assert.equal(gradeForMinutes(7 * 60), GradeDawn);
  assert.equal(gradeForMinutes(12 * 60), GradeDay);
  assert.equal(gradeForMinutes(19 * 60), GradeDusk);
  assert.equal(gradeForMinutes(23 * 60), GradeNight);

  // Local Date lookup matches hour/minute buckets.
  assert.equal(gradeForTime(new Date(2026, 0, 1, 12, 15, 0)), GradeDay);
  assert.equal(gradeForTime(new Date(2026, 0, 1, 5, 1, 0)), gradeForTime(new Date(2026, 0, 1, 5, 29, 0)));

  // Smooth transitions across every atmosphere edge.
  for (const edge of ATMOSPHERE_EDGES) {
    for (let c = 0; c < 3; c++) {
      let prev = 0;
      const offsets = [-61, -45, -15, 15, 45, 61];
      for (let j = 0; j < offsets.length; j++) {
        const g = gradeForMinutes(edge.minute + offsets[j]!);
        const val = getAtmosphereLut(g)[c]![160]!;
        if (j > 0) {
          assert.ok(Math.abs(val - prev) <= 36, `abrupt jump at edge ${edge.minute} ch=${c}: ${prev} -> ${val}`);
        }
        prev = val;
      }
    }
  }

  // Monotonicity and Day identity across all 48 slots.
  for (const g of atmosphereSlotKeys()) {
    const lut = getAtmosphereLut(g);
    for (let c = 0; c < 3; c++) {
      for (let i = 1; i < 256; i++) {
        const x = lut[c]![i]!;
        assert.ok(x >= lut[c]![i - 1]!, `non-monotonic LUT grade=${g} c=${c} i=${i}`);
        if (g === GradeDay) assert.equal(x, i);
      }
    }
  }

  // Luminance & hue check for Day vs Dawn vs Dusk vs Night.
  const stats = (g: number) => {
    const c = new PixelCanvas(32, 32);
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        const v = 40 + (x + y) * 3;
        c.set(x, y, rgba(v, v, v, 255));
      }
    }
    applyAtmosphereLut(c.image, g);
    let sumL = 0;
    let sumR = 0;
    let sumB = 0;
    const n = 32 * 32;
    for (let i = 0; i < c.image.data.length; i += 4) {
      const r = c.image.data[i]!;
      const gr = c.image.data[i + 1]!;
      const b = c.image.data[i + 2]!;
      sumR += r;
      sumB += b;
      sumL += 0.2126 * r + 0.7152 * gr + 0.0722 * b;
    }
    return { lum: sumL / n, r: sumR / n, b: sumB / n };
  };

  const day = stats(GradeDay);
  const dawn = stats(GradeDawn);
  const dusk = stats(GradeDusk);
  const night = stats(GradeNight);
  assert.ok(night.lum < day.lum * 0.65, "night should be significantly darker than day");
  assert.ok(night.b - night.r > day.b - day.r + 10, "night should be blue-shifted");
  assert.ok(dawn.r - dawn.b > 15, "dawn should be warm");
  assert.ok(dusk.r - dusk.b > 20, "dusk should be warm");
});

test("icons and HOME_MENU_ITEMS include Intercom first and drop books/stories", () => {
  assert.equal("books" in MENU_SPRITES, false, "books sprite must be removed");
  assert.equal("more" in MENU_SPRITES, false, "more sprite must be removed");
  for (const name of ["intercom", "memories", "voice", "volume", "pair", "unpair", "stats"]) {
    const rows = MENU_SPRITES[name];
    assert.ok(rows !== undefined, `missing menu sprite ${name}`);
    assert.equal(rows.length, 12, `${name} height`);
    for (const row of rows) {
      assert.equal(row.length, 12, `${name} width`);
    }
  }
  for (const name of ["recording", "thinking", "speaking"]) {
    const rows = STATUS_SPRITES[name];
    assert.ok(rows !== undefined, `missing status sprite ${name}`);
    assert.equal(rows.length, 8);
    for (const row of rows) assert.equal(row.length, 8);
  }

  assert.equal(HOME_MENU_ITEMS[0]?.id, "intercom");
  assert.deepEqual(
    HOME_MENU_ITEMS.map((m) => m.id),
    ["intercom", "memories", "voice", "volume", "pair", "unpair", "stats"],
  );
  assert.equal(
    HOME_MENU_ITEMS.some((m) => m.id === "stories"),
    false,
  );
});

test("LZ4 block compressor round-trips edge cases, random data, and real screens with strong compression", async () => {
  const verifyRoundTrip = (buf: Uint8Array, label: string): Buffer => {
    const comp = lz4CompressBlock(buf);
    const dec = lz4DecompressBlock(comp, buf.length);
    assert.deepEqual(dec, buf, `LZ4 round-trip mismatch on ${label}`);
    return comp;
  };

  // Edge lengths: empty, tiny, literal length boundaries (15, 270, 525).
  verifyRoundTrip(new Uint8Array(0), "empty");
  for (const len of [1, 2, 4, 5, 11, 12, 13, 14, 15, 16, 17, 269, 270, 271, 525]) {
    const a = new Uint8Array(len);
    for (let i = 0; i < len; i++) a[i] = (i * 37 + 11) & 0xff;
    verifyRoundTrip(a, `incompressible-${len}`);
  }

  // Constant run (1-byte overlap) and 2-byte RGB565 run (2-byte overlap).
  const solid = new Uint8Array(20000).fill(0xab);
  assert.ok(verifyRoundTrip(solid, "solid-20k").length < 200);

  const pxRun = new Uint8Array(16384);
  for (let i = 0; i < pxRun.length; i += 2) {
    pxRun[i] = 0x12;
    pxRun[i + 1] = 0x34;
  }
  assert.ok(verifyRoundTrip(pxRun, "rgb565-run").length < 200);

  // > 65535 offset window crossing + pseudo-random high-entropy data.
  const large = new Uint8Array(80000);
  let rng = 0x9e3779b9;
  for (let i = 0; i < large.length; i++) {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    large[i] = (rng >>> 24) & 0xff;
  }
  // Inject a repeating pattern past 65535 bytes to test MAX_DISTANCE handling.
  large.set(large.subarray(0, 200), 70000);
  verifyRoundTrip(large, "random-80k");

  // Real rendered screens on VoCat (360x360) and BOX-3 (320x240): LZ4 must beat RAW dramatically!
  const cache = new AssetCache();
  for (const geom of [
    { name: "vocat", w: 360, h: 360, shape: "round" as const },
    { name: "box3", w: 320, h: 240, shape: "rect" as const },
  ]) {
    for (const screen of [
      { kind: "home", status: "idle" } satisfies Screen,
      { kind: "menu", page: 0 } satisfies Screen,
    ]) {
      const rendered = await cache.renderScreen(screen, geom.w, geom.h, geom.shape, new Date(2026, 0, 1, 12, 0));
      const raw565 = rgbaToRgb565BE(rendered.rgba);
      const comp = verifyRoundTrip(raw565, `${geom.name}-${screen.kind}`);
      const ratio = comp.length / raw565.length;
      assert.ok(
        ratio < 0.25,
        `${geom.name} ${screen.kind} LZ4 ratio ${(ratio * 100).toFixed(1)}% (${comp.length}/${raw565.length}) expected < 25%`,
      );
    }
  }
});

test("pack565BE, dirty rect even-X alignment, no-op skip, and RAW vs LZ4 selection", () => {
  // Pure red (255,0,0) -> 0xf800; pure green (0,255,0) -> 0x07e0; pure blue (0,0,255) -> 0x001f.
  assert.deepEqual(pack565BE(255, 0, 0), [0xf8, 0x00]);
  assert.deepEqual(pack565BE(0, 255, 0), [0x07, 0xe0]);
  assert.deepEqual(pack565BE(0, 0, 255), [0x00, 0x1f]);
  assert.deepEqual(pack565BE(255, 255, 255), [0xff, 0xff]);

  const w = 64;
  const h = 48;
  const fbA = new Uint8Array(w * h * 4);
  for (let i = 0; i < fbA.length; i += 4) {
    fbA[i] = 30;
    fbA[i + 1] = 26;
    fbA[i + 2] = 43;
    fbA[i + 3] = 255;
  }

  const enc = new FrameEncoder(w, h);
  const first = enc.encode(fbA, { grade: GradeDay });
  assert.ok(first !== null);
  assert.equal(first.x, 0);
  assert.equal(first.y, 0);
  assert.equal(first.w, w);
  assert.equal(first.h, h);
  assert.equal(first.revLo, 1);
  assert.equal(first.codec, FrameCodec.LZ4);

  // Unchanged frame with same grade returns null.
  assert.equal(enc.encode(fbA, { grade: GradeDay }), null);

  // Change a single pixel at odd X=5, Y=17 -> dirty rect must round outward to x=4, w=2.
  const fbB = new Uint8Array(fbA);
  const pOff = (17 * w + 5) * 4;
  fbB[pOff] = 255;
  fbB[pOff + 1] = 0;
  fbB[pOff + 2] = 0;

  const delta = enc.encode(fbB, { grade: GradeDay });
  assert.ok(delta !== null);
  assert.equal(delta.x, 4);
  assert.equal(delta.y, 17);
  assert.equal(delta.w, 2);
  assert.equal(delta.h, 1);
  assert.equal(delta.x % 2, 0);
  assert.equal(delta.w % 2, 0);
  assert.equal(delta.revLo, 2);
  // 2 pixels = 4 bytes -> RAW is smaller than LZ4.
  assert.equal(delta.codec, FrameCodec.Raw);
  assert.equal(delta.data.length, 4);

  // Verify computeDirtyRect directly for odd start and odd end (x=3..10 -> x=2, x1=12, w=10).
  const r565a = rgbaToRgb565BE(fbA);
  const r565b = new Uint8Array(r565a);
  const idxA = (10 * w + 3) * 2;
  const idxB = (12 * w + 10) * 2;
  r565b[idxA] = r565b[idxA]! ^ 0xff;
  r565b[idxB] = r565b[idxB]! ^ 0xff;
  const dirty = computeDirtyRect(r565a, r565b, w, h);
  assert.deepEqual(dirty, { x: 2, y: 10, w: 10, h: 3 });

  // Grade change without pixel delta sends minimal even-aligned 2x1 rect, then skips on repeat.
  const gradeTick = enc.encode(fbB, { grade: GradeNight });
  assert.ok(gradeTick !== null);
  assert.equal(gradeTick.w % 2, 0);
  assert.equal(gradeTick.w, 2);
  assert.equal(gradeTick.h, 1);
  assert.equal(enc.encode(fbB, { grade: GradeNight }), null);

  // reset() forces a full frame on the next encode call.
  enc.reset();
  const afterReset = enc.encode(fbB, { grade: GradeNight });
  assert.ok(afterReset !== null);
  assert.equal(afterReset.w, w);
  assert.equal(afterReset.h, h);

  // Full flag forces full frame even when pixels are unchanged.
  const forced = enc.encode(fbB, { full: true, grade: GradeNight });
  assert.ok(forced !== null);
  assert.equal(forced.x, 0);
  assert.equal(forced.y, 0);
  assert.equal(forced.w, w);
  assert.equal(forced.h, h);

  // Simulated framebuffer reconstruction matches exact RGB565 pixels.
  const decoded = forced.codec === FrameCodec.LZ4 ? lz4DecompressBlock(forced.data, w * h * 2) : forced.data;
  assert.deepEqual(decoded, rgbaToRgb565BE(fbB));
});

test("all 8 screens render cleanly on VoCat (360x360 round) and BOX-3 (320x240 rect) with valid non-overlapping hitboxes", async () => {
  const cache = new AssetCache();
  const invite =
    "https://i.delta.chat/#72120f6660ef1a2151b318904197b15e&i=abcdef1234567890&s=1234567890abcdef&a=greg%40example.org";
  const voices = [
    { id: "juniper", label: "Juniper" },
    { id: "sterling", label: "Sterling" },
    { id: "imogen", label: "Imogen" },
    { id: "zoey", label: "Zoey" },
    { id: "pippa", label: "Pippa" },
    { id: "toby", label: "Toby" },
    { id: "marlowe", label: "Marlowe" },
  ];
  const noon = new Date(2026, 0, 1, 12, 0, 0);

  const geometries = [
    { name: "vocat", w: 360, h: 360, shape: "round" as const, spec: SpecVoCat },
    { name: "box3", w: 320, h: 240, shape: "rect" as const, spec: SpecBox3 },
  ];

  for (const g of geometries) {
    assert.deepEqual(specForGeometry(g.w, g.h, g.shape), g.spec);
    const safePhys = physicalRect(g.spec.safe, g.spec.artScale);

    const cases: Array<{ name: string; screen: Screen; checkSafeOnly: boolean }> = [
      { name: "home-idle", screen: { kind: "home", status: "idle" }, checkSafeOnly: false },
      { name: "home-idle-timer", screen: { kind: "home", status: "idle", caption: "Pasta · 5m", show_intercom: true }, checkSafeOnly: false },
      { name: "home-no-intercom", screen: { kind: "home", status: "idle", show_intercom: false }, checkSafeOnly: false },
      { name: "home-recording", screen: { kind: "home", status: "recording" }, checkSafeOnly: false },
      { name: "home-recording-intercom", screen: { kind: "home", status: "recording", caption: "To Leo…" }, checkSafeOnly: false },
      { name: "home-thinking", screen: { kind: "home", status: "thinking" }, checkSafeOnly: false },
      { name: "home-speaking", screen: { kind: "home", status: "speaking" }, checkSafeOnly: false },
      {
        name: "home-caption",
        screen: {
          kind: "caption",
          status: "speaking",
          caption: "Message from Mum: dinner is on the table, come downstairs whenever you are ready!",
        },
        checkSafeOnly: false,
      },
      { name: "menu-p0", screen: { kind: "menu", page: 0 }, checkSafeOnly: true },
      { name: "menu-p1", screen: { kind: "menu", page: 1 }, checkSafeOnly: true },
      {
        name: "list-items",
        screen: {
          kind: "list",
          title: "Intercom",
          items: [
            { id: "room-kitchen", label: "Kitchen", detail: "Online", icon: "intercom" },
            { id: "room-study", label: "Study", detail: "Online", icon: "intercom" },
            { id: "room-bedroom", label: "Bedroom", detail: "Sleeping", icon: "intercom" },
          ],
          page: 0,
        },
        checkSafeOnly: true,
      },
      { name: "list-empty", screen: { kind: "list", title: "Memories", items: [] }, checkSafeOnly: true },
      { name: "voice-p0", screen: { kind: "voice", voices, current: "juniper", page: 0 }, checkSafeOnly: true },
      { name: "voice-p1", screen: { kind: "voice", voices, current: "juniper", page: 1 }, checkSafeOnly: true },
      { name: "volume", screen: { kind: "volume", level: 65 }, checkSafeOnly: true },
      { name: "pair_qr", screen: { kind: "pair_qr", companion_name: "Greg", invite }, checkSafeOnly: false },
      {
        name: "stats",
        screen: {
          kind: "stats",
          items: [
            { id: "s1", label: "Companion", detail: "Greg" },
            { id: "s2", label: "Battery", detail: "88%" },
            { id: "s3", label: "Wi-Fi", detail: "-54 dBm" },
          ],
        },
        checkSafeOnly: true,
      },
      {
        name: "detail",
        screen: {
          kind: "detail",
          title: "Favourite Food",
          heading: "Stored memory",
          body: "Loves crunchy apples and warm cinnamon toast on rainy mornings.",
        },
        checkSafeOnly: true,
      },
      {
        name: "custom_card-progress",
        screen: {
          kind: "custom_card",
          title: "Kitchen",
          heading: "23.5 C",
          body: "Comfortable humidity at 51%. Window slightly open.",
          accent: "mint",
          progress: 64,
        },
        checkSafeOnly: true,
      },
      {
        name: "custom_card-plain",
        screen: {
          kind: "custom_card",
          heading: "Bedtime Story",
          body: "Once upon a quiet starry night, a tiny owl listened to the wind.",
          accent: "peach",
        },
        checkSafeOnly: true,
      },
      {
        name: "custom_canvas-16x16",
        screen: {
          kind: "custom_canvas",
          title: "Heart",
          caption: "Pixel badge",
          grid: Array.from({ length: 16 }, (_, r) =>
            r === 0 || r === 15 ? "..rrrrrrrrrrrr.." : ".r..wwwwwwww..r.",
          ),
        },
        checkSafeOnly: true,
      },
      {
        name: "custom_canvas-empty",
        screen: {
          kind: "custom_canvas",
          title: "Blank",
          grid: [],
        },
        checkSafeOnly: true,
      },
    ];

    for (const tc of cases) {
      const rendered = await cache.renderScreen(tc.screen, g.w, g.h, g.shape, noon);
      assert.equal(rendered.width, g.w, `${g.name} ${tc.name} width`);
      assert.equal(rendered.height, g.h, `${g.name} ${tc.name} height`);
      assert.equal(rendered.rgba.length, g.w * g.h * 4, `${g.name} ${tc.name} rgba len`);
      assert.ok(rendered.hits.length > 0, `${g.name} ${tc.name} must have hitboxes`);

      // Check every hit box is strictly in-bounds and has a mapped action.
      for (const hb of rendered.hits) {
        assert.ok(hb.x >= 0 && hb.y >= 0 && hb.w > 0 && hb.h > 0, `${g.name} ${tc.name} invalid hit ${hb.id}`);
        assert.ok(hb.x + hb.w <= g.w && hb.y + hb.h <= g.h, `${g.name} ${tc.name} out-of-bounds hit ${hb.id}`);
        assert.ok(Object.hasOwn(rendered.actions, hb.id), `${g.name} ${tc.name} missing action for ${hb.id}`);
      }

      // Non-fullscreen buttons must stay inside safe area and never overlap each other.
      const buttons = rendered.hits.filter((hb) => !(hb.x === 0 && hb.y === 0 && hb.w === g.w && hb.h === g.h));
      for (let i = 0; i < buttons.length; i++) {
        const a = buttons[i]!;
        assert.ok(
          a.x >= safePhys.x0 && a.y >= safePhys.y0 && a.x + a.w <= safePhys.x1 && a.y + a.h <= safePhys.y1,
          `${g.name} ${tc.name} hit ${a.id} outside safe area`,
        );
        if (g.spec.round) {
          const cx = g.w / 2;
          const cy = g.h / 2;
          const radius = g.w / 2;
          for (const [px, py] of [
            [a.x, a.y],
            [a.x + a.w - 1, a.y],
            [a.x, a.y + a.h - 1],
            [a.x + a.w - 1, a.y + a.h - 1],
          ] as const) {
            const dist = Math.hypot(px - cx, py - cy);
            assert.ok(dist <= radius, `${g.name} ${tc.name} hit ${a.id} corner (${px},${py}) outside round circle`);
          }
        }
        for (let j = i + 1; j < buttons.length; j++) {
          const b = buttons[j]!;
          assert.equal(rectsOverlap(a, b), false, `${g.name} ${tc.name} hits ${a.id} and ${b.id} overlap`);
        }
      }

      // On UI screens without a backdrop, nothing may draw outside safe area.
      if (tc.checkSafeOnly) {
        for (let y = 0; y < g.h; y++) {
          for (let x = 0; x < g.w; x++) {
            if (x >= safePhys.x0 && x < safePhys.x1 && y >= safePhys.y0 && y < safePhys.y1) continue;
            const off = (y * g.w + x) * 4;
            assert.equal(rendered.rgba[off], PX_PANEL_BG.r, `${g.name} ${tc.name} R outside safe at (${x},${y})`);
            assert.equal(rendered.rgba[off + 1], PX_PANEL_BG.g, `${g.name} ${tc.name} G outside safe at (${x},${y})`);
            assert.equal(rendered.rgba[off + 2], PX_PANEL_BG.b, `${g.name} ${tc.name} B outside safe at (${x},${y})`);
          }
        }
      }
    }

    // Home idle layering test: listen FIRST (lowest priority), then intercom, then menu.
    const homeIdle = await cache.renderScreen({ kind: "home", status: "idle" }, g.w, g.h, g.shape, noon);
    assert.deepEqual(
      homeIdle.hits.map((h) => h.id),
      ["listen", "intercom", "menu"],
    );
    const intercomHit = homeIdle.hits[1]!;
    const menuHit = homeIdle.hits[2]!;
    assert.deepEqual(
      resolveHit(homeIdle.hits, homeIdle.actions, intercomHit.x + 10, intercomHit.y + 10),
      { id: "intercom", action: { kind: "menu-open", value: "intercom" } },
    );
    assert.deepEqual(
      resolveHit(homeIdle.hits, homeIdle.actions, menuHit.x + 10, menuHit.y + 10),
      { id: "menu", action: { kind: "menu-open", value: "menu" } },
    );
    assert.deepEqual(
      resolveHit(homeIdle.hits, homeIdle.actions, Math.trunc(g.w / 2), Math.trunc(g.h / 2)),
      { id: "listen", action: { kind: "listen" } },
    );

    // Home with show_intercom: false omits the intercom hit box.
    const homeNoIntercom = await cache.renderScreen(
      { kind: "home", status: "idle", show_intercom: false },
      g.w,
      g.h,
      g.shape,
      noon,
    );
    assert.deepEqual(
      homeNoIntercom.hits.map((h) => h.id),
      ["listen", "menu"],
    );

    // Home recording exposes rec-cancel and rec-send; thinking/speaking expose stop.
    const homeRec = await cache.renderScreen({ kind: "home", status: "recording" }, g.w, g.h, g.shape, noon);
    assert.deepEqual(
      homeRec.hits.map((h) => h.id),
      ["rec-cancel", "rec-send"],
    );
    assert.deepEqual(homeRec.actions["rec-cancel"], { kind: "rec-cancel" });
    assert.deepEqual(homeRec.actions["rec-send"], { kind: "rec-send" });

    const homeThink = await cache.renderScreen({ kind: "home", status: "thinking" }, g.w, g.h, g.shape, noon);
    assert.deepEqual(
      homeThink.hits.map((h) => h.id),
      ["stop"],
    );
    assert.deepEqual(homeThink.actions["stop"], { kind: "stop" });

    // Menu pagination verifies Intercom is tile #1 on page 0 and final page has Prev without Next.
    const menuP0 = await cache.renderScreen({ kind: "menu", page: 0 }, g.w, g.h, g.shape, noon);
    const menuIds = menuP0.hits.filter(
      (h) => h.id.startsWith("menu-") && h.id !== "menu-back" && h.id !== "menu-next" && h.id !== "menu-prev",
    );
    assert.equal(menuIds[0]?.id, "menu-intercom");
    assert.deepEqual(menuP0.actions["menu-intercom"], { kind: "menu-open", value: "intercom" });
    assert.ok(menuP0.hits.some((h) => h.id === "menu-next"));

    const lastMenuPage = g.spec.round ? 2 : 1;
    const menuLast = await cache.renderScreen({ kind: "menu", page: lastMenuPage }, g.w, g.h, g.shape, noon);
    assert.ok(menuLast.hits.some((h) => h.id === "menu-prev"));
    assert.ok(menuLast.hits.some((h) => h.id === "menu-back"));
    assert.equal(menuLast.hits.some((h) => h.id === "menu-next"), false);
    assert.ok(menuLast.hits.some((h) => h.id === "menu-stats"));

    // Detail screen exposes menu-back hit matching drawNavBar so router dismisses it cleanly.
    const detail = await cache.renderScreen(
      { kind: "detail", title: "Favourite Food", heading: "Stored memory", body: "Crunchy apples." },
      g.w,
      g.h,
      g.shape,
      noon,
    );
    assert.deepEqual(
      detail.hits.map((h) => h.id),
      ["menu-back"],
    );
    assert.deepEqual(detail.actions["menu-back"], { kind: "menu-back" });
    assert.deepEqual(resolveHit(detail.hits, detail.actions, 10, 10), {
      id: "menu-back",
      action: { kind: "menu-back" },
    });

    // Empty pair_qr invite renders gracefully with pair-close hit instead of throwing.
    const emptyQr = await cache.renderScreen({ kind: "pair_qr", invite: "" }, g.w, g.h, g.shape, noon);
    assert.equal(hitTest(emptyQr.hits, 10, 10), "pair-close");

    // Pair QR exact module-by-module verification (pure #FFFFFF quiet zone + pure #000000 modules).
    const qrRendered = await cache.renderScreen(
      { kind: "pair_qr", companion_name: "Greg", invite },
      g.w,
      g.h,
      g.shape,
      noon,
    );
    const layout = computePairQRLayout(g.spec, invite);
    const expectedCode = QRCode.create(invite, { errorCorrectionLevel: "L" });
    assert.equal(layout.modules, expectedCode.modules.size);
    for (let my = 0; my < layout.modules; my++) {
      for (let mx = 0; mx < layout.modules; mx++) {
        const want = expectedCode.modules.get(my, mx) !== 0 ? 0 : 255;
        const px = layout.qrRect.x0 + (mx + layout.quiet) * layout.modPx;
        const py = layout.qrRect.y0 + (my + layout.quiet) * layout.modPx;
        const off = (py * g.w + px) * 4;
        assert.equal(qrRendered.rgba[off], want, `${g.name} QR module (${mx},${my})`);
        assert.equal(qrRendered.rgba[off + 1], want);
        assert.equal(qrRendered.rgba[off + 2], want);
      }
    }
    // Verify quiet zone corner is pure white.
    const qOff = (layout.qrRect.y0 * g.w + layout.qrRect.x0) * 4;
    assert.deepEqual([qrRendered.rgba[qOff], qrRendered.rgba[qOff + 1], qrRendered.rgba[qOff + 2]], [255, 255, 255]);
    assert.equal(hitTest(qrRendered.hits, 10, 10), "pair-close");
  }
});

test("portrait normalization, 32-color median cut, deriveTheme, and AssetCache lifecycle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lark-pixel-test-"));
  try {
    // Build a synthetic 1024x1024 4-quadrant PNG with a clean sky backdrop and rich multi-color creature.
    const side = 1024;
    const raw = Buffer.alloc(side * side * 4);
    for (let i = 0; i < raw.length; i += 4) {
      raw[i] = 240;
      raw[i + 1] = 244;
      raw[i + 2] = 248;
      raw[i + 3] = 255;
    }

    for (let q = 0; q < 4; q++) {
      const qx0 = (q % 2) * 512;
      const qy0 = Math.trunc(q / 2) * 512;
      const cx = qx0 + 256;
      const cy = qy0 + 260;
      for (let y = qy0 + 80; y < qy0 + 430; y++) {
        for (let x = qx0 + 96; x < qx0 + 416; x++) {
          const dx = (x - cx) / 150;
          const dy = (y - cy) / 165;
          const dist = dx * dx + dy * dy;
          if (dist > 1) continue;
          const off = (y * side + x) * 4;
          if (dist > 0.85) {
            // Crisp dark colored outline.
            raw[off] = 48;
            raw[off + 1] = 32;
            raw[off + 2] = 72;
            raw[off + 3] = 255;
          } else {
            // Smooth multi-hue gradient (> 200 distinct colors) so quantization is thoroughly exercised.
            raw[off] = Math.min(255, 70 + Math.trunc(((x - qx0) / 512) * 165));
            raw[off + 1] = Math.min(255, 110 + Math.trunc(((y - qy0) / 512) * 120));
            raw[off + 2] = Math.min(255, 60 + q * 35 + Math.trunc(((x + y) % 40) * 2));
            raw[off + 3] = 255;
          }
        }
      }
    }

    await sharp(raw, { raw: { width: side, height: side, channels: 4 } })
      .png()
      .toFile(join(dir, "sheet.png"));

    // Also create a synthetic background PNG.
    const bgRaw = Buffer.alloc(256 * 256 * 4);
    for (let i = 0; i < bgRaw.length; i += 4) {
      bgRaw[i] = 80;
      bgRaw[i + 1] = 140;
      bgRaw[i + 2] = 190;
      bgRaw[i + 3] = 255;
    }
    await sharp(bgRaw, { raw: { width: 256, height: 256, channels: 4 } })
      .png()
      .toFile(join(dir, "bg.png"));

    await normalizePortraitDir(dir);

    for (const pose of ["idle", "blink", "talk", "think"]) {
      const info = await stat(join(dir, `pixel_${pose}.png`));
      assert.ok(info.size > 0, `pixel_${pose}.png must be non-empty`);
    }

    const poses = await loadOrNormalizePoses(dir);
    assert.equal(poses.length, 4);

    const distinctColors = new Set<number>();
    for (const pose of poses) {
      assert.ok(pose.width > 0 && pose.width <= 84, `pose width ${pose.width}`);
      assert.ok(pose.height > 0 && pose.height <= 80, `pose height ${pose.height}`);
      // Corner of normalized pose must be transparent (background stripped).
      assert.equal(pose.data[3], 0, "corner pixel should be transparent");
      let opaqueCount = 0;
      for (let i = 0; i < pose.data.length; i += 4) {
        const a = pose.data[i + 3]!;
        assert.ok(a === 0 || a === 255, `alpha must be snapped to 0 or 255, got ${a}`);
        if (a === 255) {
          opaqueCount++;
          distinctColors.add((pose.data[i]! << 16) | (pose.data[i + 1]! << 8) | pose.data[i + 2]!);
        }
      }
      assert.ok(opaqueCount > 500, "pose should have substantial opaque silhouette");
    }

    assert.ok(distinctColors.size >= 2 && distinctColors.size <= 32, `got ${distinctColors.size} distinct colors, want <= 32`);

    const theme = deriveTheme(poses);
    const accentLum = 0.2126 * theme.accent.r + 0.7152 * theme.accent.g + 0.0722 * theme.accent.b;
    assert.ok(accentLum >= 145, `derived accent luminance ${accentLum.toFixed(1)} should be bright`);

    const loadedBg = await loadBackground(dir, 160, 120);
    assert.ok(loadedBg !== null);
    assert.equal(loadedBg.width, 160);
    assert.equal(loadedBg.height, 120);

    // Placeholder poses sanity check.
    const placeholders = placeholderPoses();
    assert.equal(placeholders.length, 4);
    for (const p of placeholders) {
      assert.equal(p.width, 64);
      assert.equal(p.height, 64);
    }

    // AssetCache render + evict + bounded capacity.
    const cache = new AssetCache(2);
    const rendered = await cache.renderScreen(
      { kind: "home", asset_dir: dir, status: "idle" },
      360,
      360,
      "round",
      new Date(2026, 0, 1, 12, 0),
    );
    assert.equal(rendered.width, 360);
    assert.equal(rendered.height, 360);
    assert.equal(cache.size, 1);

    // Evicting removes the entry cleanly.
    cache.evict(dir);
    assert.equal(cache.size, 0);

    // LRU cap respected across distinct asset dirs.
    await cache.renderScreen({ kind: "home", asset_dir: dir }, 360, 360, "round");
    await cache.renderScreen({ kind: "home", asset_dir: join(dir, "missing-1") }, 360, 360, "round");
    await cache.renderScreen({ kind: "home", asset_dir: join(dir, "missing-2") }, 360, 360, "round");
    assert.equal(cache.size, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function hasColorPixel(rgbaData: Uint8Array, r: number, g: number, b: number): boolean {
  for (let i = 0; i < rgbaData.length; i += 4) {
    if (rgbaData[i] === r && rgbaData[i + 1] === g && rgbaData[i + 2] === b) {
      return true;
    }
  }
  return false;
}

test("custom_card renders accents, progress bar clamping, and safe menu-back hit on VoCat and BOX-3", async () => {
  const cache = new AssetCache();
  const noon = new Date(2026, 0, 1, 12, 0, 0);
  const geometries = [
    { name: "vocat", w: 360, h: 360, shape: "round" as const, spec: SpecVoCat },
    { name: "box3", w: 320, h: 240, shape: "rect" as const, spec: SpecBox3 },
  ];
  const accents = [
    ["mint", MINT],
    ["peach", PEACH],
    ["sky", SKY],
    ["warn", PX_WARN],
    ["danger", DANGER],
  ] as const;

  for (const g of geometries) {
    const safePhys = physicalRect(g.spec.safe, g.spec.artScale);

    // Default accent matches explicit "mint" byte-for-byte.
    const defaultCard = await cache.renderScreen(
      { kind: "custom_card", title: "Room", heading: "21.0 C", body: "Steady breeze." },
      g.w,
      g.h,
      g.shape,
      noon,
    );
    const mintCard = await cache.renderScreen(
      { kind: "custom_card", title: "Room", heading: "21.0 C", body: "Steady breeze.", accent: "mint" },
      g.w,
      g.h,
      g.shape,
      noon,
    );
    assert.deepEqual(defaultCard.rgba, mintCard.rgba, `${g.name} default accent should equal mint`);

    // Every accent renders distinct tinted pixels and places menu-back strictly inside safe bounds.
    for (const [name, col] of accents) {
      const rendered = renderCustomCard(g.spec, {
        kind: "custom_card",
        title: "Status",
        heading: "42%",
        body: "Battery charge level looks great.",
        accent: name,
        progress: 42,
      });
      assert.equal(rendered.width, g.w);
      assert.equal(rendered.height, g.h);
      assert.ok(hasColorPixel(rendered.rgba, col.r, col.g, col.b), `${g.name} missing ${name} accent pixel`);

      const back = rendered.hits.find((h) => h.id === "menu-back");
      assert.ok(back !== undefined, `${g.name} ${name} missing menu-back hit`);
      assert.ok(
        back.x >= safePhys.x0 &&
          back.y >= safePhys.y0 &&
          back.x + back.w <= safePhys.x1 &&
          back.y + back.h <= safePhys.y1,
        `${g.name} ${name} menu-back hit outside safe area`,
      );
      if (g.spec.round) {
        const r = g.w / 2;
        for (const [px, py] of [
          [back.x, back.y],
          [back.x + back.w - 1, back.y],
          [back.x, back.y + back.h - 1],
          [back.x + back.w - 1, back.y + back.h - 1],
        ] as const) {
          assert.ok(Math.hypot(px - r, py - r) <= r, `${g.name} menu-back corner outside circle`);
        }
      }
      assert.deepEqual(
        resolveHit(rendered.hits, rendered.actions, back.x + 4, back.y + 4),
        { id: "menu-back", action: { kind: "menu-back" } },
      );
    }

    // Progress bar clamping: -20 equals 0, 150 equals 100, and 0 differs from 100 and from omitted progress.
    const noProg = renderCustomCard(g.spec, { kind: "custom_card", heading: "Timer", body: "Ready" });
    const prog0 = renderCustomCard(g.spec, { kind: "custom_card", heading: "Timer", body: "Ready", progress: 0 });
    const progNeg = renderCustomCard(g.spec, { kind: "custom_card", heading: "Timer", body: "Ready", progress: -25 });
    const prog100 = renderCustomCard(g.spec, { kind: "custom_card", heading: "Timer", body: "Ready", progress: 100 });
    const progOver = renderCustomCard(g.spec, { kind: "custom_card", heading: "Timer", body: "Ready", progress: 180 });
    assert.deepEqual(progNeg.rgba, prog0.rgba, `${g.name} negative progress should clamp to 0`);
    assert.deepEqual(progOver.rgba, prog100.rgba, `${g.name} >100 progress should clamp to 100`);
    assert.notEqual(Buffer.compare(prog0.rgba, noProg.rgba), 0, `${g.name} progress=0 should draw bar`);
    assert.notEqual(Buffer.compare(prog0.rgba, prog100.rgba), 0, `${g.name} progress=100 should fill bar`);
  }
});

test("custom_canvas renders 16x16, 24x24, custom palettes, oversized/malformed grids, and safe menu-back", async () => {
  const cache = new AssetCache();
  const noon = new Date(2026, 0, 1, 12, 0, 0);
  const geometries = [
    { name: "vocat", w: 360, h: 360, shape: "round" as const, spec: SpecVoCat },
    { name: "box3", w: 320, h: 240, shape: "rect" as const, spec: SpecBox3 },
  ];

  const grid16 = Array.from({ length: 16 }, (_, r) =>
    r === 0 ? "wkroygbpcmsXZ..." : r === 1 ? " . . . . . . . ." : ".".repeat(16),
  );
  const grid24 = Array.from({ length: 24 }, (_, r) =>
    Array.from({ length: 24 }, (_, c) => ((r + c) % 2 === 0 ? "g" : "b")).join(""),
  );
  const oversized = Array.from({ length: 40 }, () => "r".repeat(40));

  for (const g of geometries) {
    const safePhys = physicalRect(g.spec.safe, g.spec.artScale);

    // 16x16 with custom #RRGGBB ("X") and #RGB ("Z") palette overrides + built-in colors.
    const r16 = await cache.renderScreen(
      {
        kind: "custom_canvas",
        title: "Palette",
        caption: "Custom art",
        grid: grid16,
        palette: { X: "#123456", Z: "#f0a", bad: "not-a-hex" },
      },
      g.w,
      g.h,
      g.shape,
      noon,
    );
    assert.equal(r16.width, g.w);
    assert.equal(r16.height, g.h);
    assert.ok(hasColorPixel(r16.rgba, 0x12, 0x34, 0x56), `${g.name} missing custom #RRGGBB pixel`);
    assert.ok(hasColorPixel(r16.rgba, 0xff, 0x00, 0xaa), `${g.name} missing custom #RGB pixel`);
    const green = CUSTOM_CANVAS_PALETTE["g"]!;
    const red = CUSTOM_CANVAS_PALETTE["r"]!;
    assert.ok(hasColorPixel(r16.rgba, green.r, green.g, green.b), `${g.name} missing built-in g pixel`);
    assert.ok(hasColorPixel(r16.rgba, red.r, red.g, red.b), `${g.name} missing built-in r pixel`);

    // menu-back hit box is strictly inside safe bounds and round circle.
    const back = r16.hits.find((h) => h.id === "menu-back");
    assert.ok(back !== undefined, `${g.name} custom_canvas missing menu-back hit`);
    assert.ok(
      back.x >= safePhys.x0 &&
        back.y >= safePhys.y0 &&
        back.x + back.w <= safePhys.x1 &&
        back.y + back.h <= safePhys.y1,
      `${g.name} custom_canvas menu-back outside safe bounds`,
    );
    if (g.spec.round) {
      const radius = g.w / 2;
      for (const [px, py] of [
        [back.x, back.y],
        [back.x + back.w - 1, back.y],
        [back.x, back.y + back.h - 1],
        [back.x + back.w - 1, back.y + back.h - 1],
      ] as const) {
        assert.ok(Math.hypot(px - radius, py - radius) <= radius);
      }
    }

    // 24x24 grid renders both checkerboard colors and stays inside safe bounds.
    const r24 = renderCustomCanvas(g.spec, {
      kind: "custom_canvas",
      title: "24x24",
      caption: "Max size",
      grid: grid24,
    });
    const blue = CUSTOM_CANVAS_PALETTE["b"]!;
    assert.ok(hasColorPixel(r24.rgba, green.r, green.g, green.b));
    assert.ok(hasColorPixel(r24.rgba, blue.r, blue.g, blue.b));

    // Oversized 40x40 grid clamps to exact same pixels as a 24x24 grid of "r".
    const rOver = renderCustomCanvas(g.spec, { kind: "custom_canvas", grid: oversized });
    const rMax = renderCustomCanvas(g.spec, {
      kind: "custom_canvas",
      grid: Array.from({ length: 24 }, () => "r".repeat(24)),
    });
    assert.deepEqual(rOver.rgba, rMax.rgba, `${g.name} oversized grid must clamp to 24x24`);

    // Malformed / ragged / empty grids render cleanly without throwing and never leak outside safe area.
    for (const malformed of [
      { kind: "custom_canvas" as const },
      { kind: "custom_canvas" as const, grid: [] },
      { kind: "custom_canvas" as const, grid: ["", "   "] },
      { kind: "custom_canvas" as const, grid: ["r", "???", "g  b"], palette: { "?": "invalid" } },
    ]) {
      const rendered = renderCustomCanvas(g.spec, malformed);
      assert.equal(rendered.width, g.w);
      assert.equal(rendered.height, g.h);
      for (let y = 0; y < g.h; y++) {
        for (let x = 0; x < g.w; x++) {
          if (x >= safePhys.x0 && x < safePhys.x1 && y >= safePhys.y0 && y < safePhys.y1) continue;
          const off = (y * g.w + x) * 4;
          assert.equal(rendered.rgba[off], PX_PANEL_BG.r);
          assert.equal(rendered.rgba[off + 1], PX_PANEL_BG.g);
          assert.equal(rendered.rgba[off + 2], PX_PANEL_BG.b);
        }
      }
    }
  }
});
