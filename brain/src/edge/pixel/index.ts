// Public entrypoint for the edge pixel rendering, font, portrait, and frame-encoding pipeline.

import type { Screen } from "../types.ts";
import {
  createRGBAImage,
  PixelCanvas,
  SpecBox3,
  specForGeometry,
  SpecVoCat,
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
  paginateLines,
  truncateEllipsisPx,
  wrapTextPx,
  type DogicaFont,
  type Glyph,
} from "./dogica.ts";
import {
  computeDirtyRect,
  FrameEncoder,
  lz4CompressBlock,
  pack565BE,
  rgbaToRgb565BE,
  type DirtyRect,
  type EncodeFrameOptions,
} from "./encode.ts";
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
  PX_TILE_BORDER,
  PX_WARN,
  SKY,
  STATUS_SPRITES,
} from "./icons.ts";
import {
  applyAtmosphereLut,
  atmosphereSlotKeys,
  getAtmosphereLut,
  GradeDawn,
  GradeDay,
  GradeDusk,
  gradeForMinutes,
  gradeForTime,
  GradeNight,
} from "./lut.ts";
import {
  defaultTheme,
  deriveTheme,
  loadBackground,
  loadOrNormalizePoses,
  normalizePortraitDir,
  normalizePortraitSheet,
  placeholderPoses,
  placeholderTheme,
  PORTRAIT_HEIGHT,
  POSES,
  type PoseName,
  type PoseTuple,
  type Theme,
} from "./portrait.ts";
import {
  computePairQRLayout,
  CUSTOM_CANVAS_PALETTE,
  hitTest,
  HOME_MENU_ITEMS,
  poseIndexForStatus,
  renderCustomCanvas,
  renderCustomCard,
  renderDetail,
  renderHome,
  renderList,
  renderMenu,
  renderPairQR,
  renderStats,
  renderVoice,
  renderVolume,
  resolveHit,
  type HomeRenderOptions,
  type ListEntry,
  type MenuItem,
  type PairQRLayout,
  type RenderedScreen,
} from "./screens.ts";

interface CachedAssetEntry {
  readonly poses: PoseTuple;
  readonly baseTheme: Theme;
  readonly bgBySize: Map<string, RGBAImage | null>;
}

/**
 * Bounded LRU cache of companion portrait poses, backgrounds, and derived themes,
 * with a unified async declarative `renderScreen` entrypoint.
 */
export class AssetCache {
  readonly #maxEntries: number;
  readonly #entries = new Map<string, CachedAssetEntry>();

  constructor(maxEntries = 32) {
    this.#maxEntries = Math.max(1, Math.trunc(maxEntries));
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Evict cached assets for a companion directory (e.g. after portrait regeneration). */
  evict(dir: string): void {
    this.#entries.delete(dir);
  }

  /** Clear all cached companion entries. */
  clear(): void {
    this.#entries.clear();
  }

  async #assetsFor(
    dir: string | undefined,
    logicalW: number,
    logicalH: number,
  ): Promise<{ readonly bg: RGBAImage | null; readonly poses: PoseTuple; readonly theme: Theme }> {
    if (dir === undefined || dir === "") {
      return { bg: null, poses: placeholderPoses(), theme: placeholderTheme() };
    }

    const sizeKey = `${logicalW}x${logicalH}`;
    let entry = this.#entries.get(dir);
    if (entry !== undefined) {
      // Refresh LRU order.
      this.#entries.delete(dir);
      this.#entries.set(dir, entry);
      if (!entry.bgBySize.has(sizeKey)) {
        const bg = await loadBackground(dir, logicalW, logicalH);
        entry.bgBySize.set(sizeKey, bg);
      }
      const bg = entry.bgBySize.get(sizeKey) ?? null;
      return { bg, poses: entry.poses, theme: { ...entry.baseTheme, bg } };
    }

    let poses: PoseTuple;
    try {
      poses = await loadOrNormalizePoses(dir, PORTRAIT_HEIGHT);
    } catch {
      poses = placeholderPoses();
    }
    const bg = await loadBackground(dir, logicalW, logicalH);
    const baseTheme = deriveTheme(poses, null);
    const bgBySize = new Map<string, RGBAImage | null>([[sizeKey, bg]]);
    entry = { poses, baseTheme, bgBySize };

    if (!this.#entries.has(dir) && this.#entries.size >= this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.#entries.delete(oldestKey);
      }
    }
    this.#entries.set(dir, entry);
    return { bg, poses, theme: { ...baseTheme, bg } };
  }

  async renderScreen(
    screen: Screen,
    width: number,
    height: number,
    shape: "round" | "rect",
    now: Date = new Date(),
  ): Promise<RenderedScreen> {
    const spec = specForGeometry(width, height, shape);

    if (screen.kind === "pair_qr") {
      return renderPairQR(spec, screen.companion_name ?? "", screen.invite ?? "");
    }

    const { bg, poses, theme } = await this.#assetsFor(screen.asset_dir, spec.logicalW, spec.logicalH);
    const grade = screen.grade !== undefined ? screen.grade : gradeForTime(now);

    switch (screen.kind) {
      case "":
      case "home":
      case "caption": {
        const pose = poses[poseIndexForStatus(screen.status)];
        return renderHome(spec, bg, pose, grade, {
          ...(screen.status !== undefined ? { status: screen.status } : {}),
          ...(screen.caption !== undefined ? { caption: screen.caption } : {}),
          ...(screen.show_intercom !== undefined ? { showIntercom: screen.show_intercom } : {}),
        });
      }
      case "menu":
        return renderMenu(spec, screen.page ?? 0, theme);
      case "list":
        return renderList(
          spec,
          screen.title ?? "List",
          screen.items ?? [],
          "Nothing here",
          screen.page ?? 0,
          theme,
          theme.accent2,
        );
      case "voice":
        return renderVoice(spec, screen.voices ?? [], screen.current ?? "", screen.page ?? 0, theme);
      case "volume":
        return renderVolume(spec, screen.level ?? 50, screen.page ?? 0, theme);
      case "stats":
        return renderStats(spec, screen.items ?? [], screen.page ?? 0, theme);
      case "detail":
        return renderDetail(spec, screen.title ?? "Lark", screen.heading ?? "", screen.body ?? "", theme);
      case "custom_card":
        return renderCustomCard(spec, screen, theme);
      case "custom_canvas":
        return renderCustomCanvas(spec, screen, theme);
    }
  }
}

export {
  applyAtmosphereLut,
  atmosphereSlotKeys,
  computeDirtyRect,
  computePairQRLayout,
  createRGBAImage,
  CUSTOM_CANVAS_PALETTE,
  DANGER,
  defaultTheme,
  deriveTheme,
  DOGICA_BOLD,
  DOGICA_REGULAR,
  drawDefaultPixelBackground,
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
  MINI_INTERCOM_SPRITE,
  MINT,
  normalizePortraitDir,
  normalizePortraitSheet,
  pack565BE,
  paginateLines,
  PEACH,
  PixelCanvas,
  placeholderPoses,
  placeholderTheme,
  PORTRAIT_HEIGHT,
  poseIndexForStatus,
  POSES,
  PX_ICON_PALETTE,
  PX_INK,
  PX_MUTED,
  PX_PANEL_BG,
  PX_PANEL_BORDER,
  PX_TILE_BG,
  PX_TILE_BORDER,
  PX_WARN,
  renderCustomCanvas,
  renderCustomCard,
  renderDetail,
  renderHome,
  renderList,
  renderMenu,
  renderPairQR,
  renderStats,
  renderVoice,
  renderVolume,
  resolveHit,
  rgbaToRgb565BE,
  SKY,
  SpecBox3,
  specForGeometry,
  SpecVoCat,
  STATUS_SPRITES,
  truncateEllipsisPx,
  wrapTextPx,
};

export type {
  DirtyRect,
  DogicaFont,
  EncodeFrameOptions,
  Glyph,
  HomeRenderOptions,
  ListEntry,
  MenuItem,
  PairQRLayout,
  PoseName,
  PoseTuple,
  Rect,
  RenderedScreen,
  RGBA,
  RGBAImage,
  ScreenSpec,
  Theme,
};
