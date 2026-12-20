// 48-slot time-of-day atmosphere LUTs (30-minute buckets with 2-hour crossfades).
// Applied only to the world background and companion sprite so UI chrome stays crisp.

import type { RGBAImage } from "./canvas.ts";

export const GradeDay = 0;
export const GradeDawn = 1;
export const GradeDusk = 2;
export const GradeNight = 3;
export const GRADE_BLEND = 4;

export interface AtmosphereEdge {
  readonly minute: number;
  readonly before: number;
  readonly after: number;
}

export const ATMOSPHERE_EDGES: readonly AtmosphereEdge[] = [
  { minute: 5 * 60 + 30, before: GradeNight, after: GradeDawn },
  { minute: 8 * 60 + 30, before: GradeDawn, after: GradeDay },
  { minute: 17 * 60, before: GradeDay, after: GradeDusk },
  { minute: 20 * 60 + 30, before: GradeDusk, after: GradeNight },
];

export type ColorLut = readonly [Uint8Array, Uint8Array, Uint8Array];

const TOTAL_SLOTS = 48;
const TOTAL_TABLES = GRADE_BLEND + TOTAL_SLOTS;

function buildAtmosphere(): { readonly tables: readonly ColorLut[]; readonly keys: Uint8Array } {
  const tables: ColorLut[] = [];
  for (let t = 0; t < TOTAL_TABLES; t++) {
    tables.push([new Uint8Array(256), new Uint8Array(256), new Uint8Array(256)]);
  }
  const keys = new Uint8Array(TOTAL_SLOTS);

  // Dark and light endpoints per channel for the world + companion layer.
  const shadow: readonly (readonly [number, number, number])[] = [
    [0, 0, 0],
    [22, 8, 10],
    [26, 8, 18],
    [2, 4, 24],
  ];
  const light: readonly (readonly [number, number, number])[] = [
    [255, 255, 255],
    [255, 224, 194],
    [255, 198, 152],
    [105, 125, 195],
  ];

  for (let phase = 0; phase < GRADE_BLEND; phase++) {
    const lut = tables[phase]!;
    const sh = shadow[phase]!;
    const li = light[phase]!;
    for (let c = 0; c < 3; c++) {
      const ch = lut[c]!;
      const sVal = sh[c]!;
      const lVal = li[c]!;
      for (let i = 0; i < 256; i++) {
        ch[i] = Math.trunc((sVal * (255 - i) + lVal * i + 127) / 255);
      }
    }
  }

  for (let slot = 0; slot < TOTAL_SLOTS; slot++) {
    const m = slot * 30 + 15;
    let phase = GradeNight;
    for (const edge of ATMOSPHERE_EDGES) {
      if (m >= edge.minute) {
        phase = edge.after;
      }
      const weight = m - edge.minute + 60;
      if (weight > 0 && weight < 120) {
        phase = GRADE_BLEND + slot;
        const dstLut = tables[phase]!;
        const beforeLut = tables[edge.before]!;
        const afterLut = tables[edge.after]!;
        for (let c = 0; c < 3; c++) {
          const dstCh = dstLut[c]!;
          const bCh = beforeLut[c]!;
          const aCh = afterLut[c]!;
          for (let i = 0; i < 256; i++) {
            const a = bCh[i]!;
            const b = aCh[i]!;
            dstCh[i] = Math.trunc((a * (120 - weight) + b * weight + 60) / 120);
          }
        }
        break;
      }
    }
    keys[slot] = phase;
  }

  return { tables, keys };
}

const ATMOSPHERE = buildAtmosphere();

/** Return the atmosphere grade key for a minute-of-day in [0, 1440). */
export function gradeForMinutes(minuteOfDay: number): number {
  const wrapped = ((Math.trunc(minuteOfDay) % 1440) + 1440) % 1440;
  const slot = Math.trunc(wrapped / 30);
  return ATMOSPHERE.keys[slot] ?? GradeDay;
}

/** Return the atmosphere grade key for local wall-clock time `now`. */
export function gradeForTime(now: Date = new Date()): number {
  return gradeForMinutes(now.getHours() * 60 + now.getMinutes());
}

/** Return the 3-channel 256-entry color LUT for `grade`. */
export function getAtmosphereLut(grade: number): ColorLut {
  return ATMOSPHERE.tables[grade] ?? ATMOSPHERE.tables[GradeDay]!;
}

/** Return all 48 half-hour slot grade keys. */
export function atmosphereSlotKeys(): Uint8Array {
  return ATMOSPHERE.keys;
}

/** Apply the atmosphere LUT in-place to an RGBA image or pixel buffer. */
export function applyAtmosphereLut(target: RGBAImage | Uint8Array, grade: number): void {
  if (grade === GradeDay) return;
  const lut = ATMOSPHERE.tables[grade];
  if (lut === undefined) return;
  const pix = target instanceof Uint8Array ? target : target.data;
  const rLut = lut[0];
  const gLut = lut[1];
  const bLut = lut[2];
  for (let i = 0; i + 2 < pix.length; i += 4) {
    pix[i] = rLut[pix[i]!]!;
    pix[i + 1] = gLut[pix[i + 1]!]!;
    pix[i + 2] = bLut[pix[i + 2]!]!;
  }
}
