// Screens, drawers, menus, intercom picker, pair/unpair, and volume/voice
// settings. The router facade owns lifecycle and state; these functions only
// mutate the terminal state they are handed and call back into the edge.
import { isStaticHitId, type ScreenItem, type StaticHitId } from "./edge/types.ts";
import { DEFAULT_VOICE, VOICE_CATALOG } from "./edge/voices.ts";
import type { Companion } from "./db.ts";
import {
  formatRemaining,
  sortedActiveTimers,
  statusOf,
  transitionMode,
  type BaseRouterContext,
  type DrawerName,
  type LiveStatus,
  type TerminalState,
} from "./router_internal.ts";
import { errMessage } from "./util.ts";

export { DEFAULT_VOICE };

export const VOICES: ReadonlyArray<{ readonly id: string; readonly name: string }> = VOICE_CATALOG.map((v) => ({
  id: v.id,
  name: v.name,
}));

export interface UiContext extends BaseRouterContext {
  portraits: { dirFor(id: string): string | undefined } | undefined;
  clearPortraitCache: () => void;
}

export function portraitDir(ctx: UiContext, companion: Companion | undefined): string | undefined {
  if (companion === undefined || companion.portraitId === "") return undefined;
  return ctx.portraits?.dirFor(companion.portraitId);
}

export function timerCountdownPill(ctx: UiContext, companionId: string): string {
  const now = ctx.now();
  const next = sortedActiveTimers(ctx.db, companionId, now)[0];
  if (next === undefined) return "";
  const rem = formatRemaining(next.fireAt - now, 1);
  const name = next.label.trim();
  return name === "" || name.toLowerCase() === "timer" ? `Timer · ${rem}` : `${name} · ${rem}`;
}

export async function renderHome(
  ctx: UiContext,
  state: TerminalState,
  status: LiveStatus,
  caption?: string,
): Promise<void> {
  const companion = ctx.db.getCompanion(state.companionId);
  if (companion === undefined) return;
  // Speaking keeps its reply caption; idle shows an active timer countdown pill
  // when no explicit caption overrides it.
  const speakingCaption = state.mode.kind === "speaking" ? state.mode.caption : "";
  const text =
    caption ??
    (status === "speaking"
      ? speakingCaption
      : status === "idle"
        ? timerCountdownPill(ctx, state.companionId)
        : "");
  state.idleCaption = status === "idle" ? text : "";
  const dir = portraitDir(ctx, companion);
  ctx.edge.render(state.id, {
    kind: "home",
    ...(dir === undefined ? {} : { asset_dir: dir }),
    companion_name: companion.name,
    status,
    caption: text,
    show_intercom: status === "idle",
  });
}

export async function refreshCompanion(ctx: UiContext, companionId: string): Promise<void> {
  // A completed portrait replaces the sheet behind a new id; drop the cached
  // presence entries so a same-id rewrite is also picked up.
  ctx.clearPortraitCache();
  for (const state of ctx.terminals()) {
    if (state.companionId !== companionId) continue;
    if (state.mode.kind !== "drawer" && state.mode.kind !== "custom") {
      await renderHome(ctx, state, statusOf(state));
    }
  }
  ctx.notify();
}

async function handleBack(ctx: UiContext, state: TerminalState): Promise<void> {
  if (state.mode.kind === "custom") {
    transitionMode(ctx, state, { kind: "idle" });
    await renderHome(ctx, state, "idle");
    ctx.notify();
    return;
  }
  if (state.pendingCustom !== undefined) {
    delete state.pendingCustom;
    transitionMode(ctx, state, { kind: "idle" }, "stopped");
    await renderHome(ctx, state, "idle");
    ctx.notify();
    return;
  }
  if (state.mode.kind !== "drawer") return;
  const { drawer, returnTo } = state.mode;
  if (drawer === "menu" || (drawer === "intercom" && returnTo === "")) {
    transitionMode(ctx, state, { kind: "idle" });
    await renderHome(ctx, state, "idle");
    return;
  }
  const nextDrawer: DrawerName =
    drawer === "detail"
      ? (returnTo !== undefined && returnTo !== "" ? returnTo : "memories")
      : "menu";
  transitionMode(ctx, state, { kind: "drawer", drawer: nextDrawer, page: 0 });
  await renderDrawer(ctx, state);
}

async function handlePage(
  ctx: UiContext,
  state: TerminalState,
  fallbackDelta: 1 | -1,
  value: string,
): Promise<void> {
  if (state.mode.kind !== "drawer") return;
  const parsed = value === "" ? Number.NaN : Number.parseInt(value, 10);
  const nextPage = Number.isFinite(parsed)
    ? Math.max(0, parsed)
    : Math.max(0, state.mode.page + fallbackDelta);
  state.mode = { ...state.mode, page: nextPage };
  await renderDrawer(ctx, state);
}

async function handleVolumeStep(ctx: UiContext, state: TerminalState, delta: number): Promise<void> {
  if (!Number.isFinite(delta)) return;
  const level = Math.max(0, Math.min(100, ctx.db.getTerminalVolume(state.id) + delta));
  ctx.db.setTerminalVolume(state.id, level);
  ctx.edge.volume(state.id, level);
  await renderVolume(ctx, state, level);
  ctx.notify();
}

async function handleStaticHit(
  ctx: UiContext,
  state: TerminalState,
  hit: StaticHitId,
  value: string,
): Promise<void> {
  switch (hit) {
    case "listen":
      if (state.sensors?.muted === true) {
        ctx.edge.cancelRec(state.id);
        ctx.edge.chime(state.id, "cancel");
        await renderHome(ctx, state, "idle", "Mic switch is muted");
        ctx.notify();
        return;
      }
      // The edge opens the tap-to-talk capture itself; the brain mirrors the
      // recording state so Cancel/Send appear.
      transitionMode(ctx, state, { kind: "recording" }, "rec_ended");
      await renderHome(ctx, state, "recording");
      ctx.edge.chime(state.id, "tap");
      ctx.notify();
      return;
    case "stop": {
      const wasSpeaking = state.mode.kind === "speaking";
      delete state.reply;
      transitionMode(ctx, state, { kind: "idle" }, "stopped");
      if (!wasSpeaking) ctx.edge.stopAudio(state.id);
      await renderHome(ctx, state, "idle");
      ctx.notify();
      return;
    }
    case "menu":
      transitionMode(ctx, state, { kind: "drawer", drawer: "menu", page: 0 });
      await renderDrawer(ctx, state);
      return;
    case "intercom": {
      const fromHome = state.mode.kind !== "drawer";
      transitionMode(ctx, state, {
        kind: "drawer",
        drawer: "intercom",
        returnTo: fromHome ? "" : "menu",
        page: 0,
      });
      await renderDrawer(ctx, state);
      return;
    }
    case "menu-back":
    case "pair-close":
      await handleBack(ctx, state);
      return;
    case "menu-prev":
      await handlePage(ctx, state, -1, value);
      return;
    case "menu-next":
      await handlePage(ctx, state, 1, value);
      return;
    case "vol-up":
      await handleVolumeStep(ctx, state, 10);
      return;
    case "vol-down":
      await handleVolumeStep(ctx, state, -10);
      return;
    case "rec-cancel":
    case "rec-send":
      // Handled directly by the edge capture controller.
      return;
    default: {
      const exhaustive: never = hit;
      return exhaustive;
    }
  }
}

export async function handlePointer(
  ctx: UiContext,
  state: TerminalState,
  hit: string,
  value: string,
): Promise<void> {
  const companion = ctx.db.getCompanion(state.companionId);
  if (companion === undefined) return;

  if (isStaticHitId(hit)) {
    await handleStaticHit(ctx, state, hit, value);
    return;
  }
  if (hit === "menu-open" && value === "menu") {
    await handleStaticHit(ctx, state, "menu", value);
    return;
  }
  if (hit === "menu-open" && value === "intercom") {
    await handleStaticHit(ctx, state, "intercom", value);
    return;
  }
  if (hit === "close") {
    await handleBack(ctx, state);
    return;
  }
  if (hit === "menu-page") {
    await handlePage(ctx, state, -1, value);
    return;
  }
  if (hit === "volume-step") {
    await handleVolumeStep(ctx, state, Number.parseInt(value, 10));
    return;
  }

  // Intercom target selection: 1 tap starts recording immediately for that room or all rooms.
  if (state.mode.kind === "drawer" && state.mode.drawer === "intercom") {
    const raw = value !== "" ? value : hit;
    if (raw === "intercom-all" || raw === "all" || raw.startsWith("intercom-")) {
      const target = raw === "intercom-all" || raw === "all" ? "all" : raw.slice("intercom-".length);
      let targetLabel = "All rooms";
      if (target !== "all") {
        const dest = ctx.db.getCompanion(target);
        if (dest === undefined) return;
        targetLabel = dest.ownerName.trim() !== "" ? dest.ownerName.trim() : dest.name;
      }
      ctx.edge.stopAudio(state.id);
      transitionMode(ctx, state, { kind: "recording", intercomTarget: target });
      ctx.edge.startRec(state.id);
      ctx.edge.chime(state.id, "tap");
      await renderHome(ctx, state, "recording", `To ${targetLabel}…`);
      ctx.notify();
      return;
    }
  }

  if (hit === "voice-set" || (state.mode.kind === "drawer" && state.mode.drawer === "voice")) {
    const raw = value !== "" ? value : hit;
    const voiceId = raw.startsWith("voice-") ? raw.slice("voice-".length) : raw;
    if (VOICES.some((voice) => voice.id === voiceId)) {
      await setVoice(ctx, companion.id, voiceId, true);
      await renderVoice(ctx, state);
      return;
    }
  }

  if ((state.mode.kind === "drawer" && state.mode.drawer === "volume") || hit.startsWith("volume")) {
    await renderVolume(ctx, state, ctx.db.getTerminalVolume(state.id));
    return;
  }

  const actionValue = value !== "" ? value : hit.startsWith("menu-") ? hit.slice("menu-".length) : hit;
  if (
    actionValue === "intercom" ||
    actionValue === "memories" ||
    actionValue === "voice" ||
    actionValue === "volume" ||
    actionValue === "pair" ||
    actionValue === "unpair" ||
    actionValue === "stats"
  ) {
    const fromHome = state.mode.kind !== "drawer";
    transitionMode(ctx, state, {
      kind: "drawer",
      drawer: actionValue,
      returnTo: actionValue === "intercom" && fromHome ? "" : "menu",
      page: 0,
    });
    await renderDrawer(ctx, state);
    return;
  }

  if (state.mode.kind === "drawer" && state.mode.drawer === "unpair" && (hit.startsWith("unpair-") || value !== "")) {
    const raw = value !== "" ? value : hit;
    const contactId = Number.parseInt(raw.replace(/^unpair-/, ""), 10);
    if (Number.isFinite(contactId)) await unpair(ctx, state, contactId);
    return;
  }
  if (state.mode.kind === "drawer" && state.mode.drawer === "memories") {
    const memId = hit.startsWith("memory-") ? hit : value;
    if (memId.startsWith("memory-")) {
      transitionMode(ctx, state, { kind: "drawer", drawer: "detail", returnTo: "memories", page: 0 });
      await renderDetail(ctx, state, memId);
      return;
    }
  }
  if (actionValue === "companion" || actionValue === "dismiss" || actionValue === "close-card") {
    if (state.mode.kind === "drawer" || state.mode.kind === "custom") {
      transitionMode(ctx, state, { kind: "idle" });
    }
    await renderHome(ctx, state, statusOf(state));
  }
}

function intercomItems(ctx: UiContext, senderCompanionId: string): ScreenItem[] {
  const onlineCompanions = new Set<string>();
  for (const term of ctx.terminals()) onlineCompanions.add(term.companionId);
  const others = ctx.db.listCompanions().filter((c) => c.id !== senderCompanionId);
  const onlineOthers = others.filter((c) => onlineCompanions.has(c.id)).length;
  const items: ScreenItem[] = [
    {
      id: "intercom-all",
      label: "All rooms",
      detail: onlineOthers > 0 ? `${onlineOthers} online` : "Offline",
      icon: "intercom",
    },
  ];
  for (const c of others) {
    const owner = c.ownerName.trim();
    const label = owner !== "" ? `${owner} (${c.name})` : c.name;
    items.push({
      id: `intercom-${c.id}`,
      label,
      detail: onlineCompanions.has(c.id) ? "Online" : "Offline",
      icon: "intercom",
    });
  }
  return items;
}

export async function renderDrawer(ctx: UiContext, state: TerminalState): Promise<void> {
  if (state.mode.kind !== "drawer") return;
  const companion = ctx.db.getCompanion(state.companionId);
  if (companion === undefined) return;
  const dir = portraitDir(ctx, companion);
  const asset = dir === undefined ? {} : { asset_dir: dir };
  const { drawer, page } = state.mode;
  switch (drawer) {
    case "menu":
      ctx.edge.render(state.id, { kind: "menu", ...asset, page });
      return;
    case "intercom":
      ctx.edge.render(state.id, {
        kind: "list",
        ...asset,
        title: "Intercom",
        page,
        items: intercomItems(ctx, companion.id),
      });
      return;
    case "volume":
      await renderVolume(ctx, state, ctx.db.getTerminalVolume(state.id));
      return;
    case "voice":
      await renderVoice(ctx, state);
      return;
    case "stats":
      ctx.edge.render(state.id, {
        kind: "stats",
        ...asset,
        page,
        items: statsItems(ctx, state),
      });
      return;
    case "pair": {
      if (ctx.dc === undefined) {
        await renderDetail(ctx, state, "pair", "Pairing unavailable", "Delta Chat is not running.");
        return;
      }
      ctx.edge.power(state.id, 100);
      try {
        const invite = await ctx.dc.pairInvite(companion.id);
        if (state.mode.kind !== "drawer" || state.mode.drawer !== "pair") return;
        ctx.edge.render(state.id, {
          kind: "pair_qr",
          companion_name: companion.name,
          invite,
        });
      } catch (error) {
        if (state.mode.kind !== "drawer" || state.mode.drawer !== "pair") return;
        await renderDetail(ctx, state, "pair", "Pairing unavailable", errMessage(error));
      }
      return;
    }
    case "unpair": {
      const contacts = ctx.dc === undefined ? [] : await ctx.dc.listPairedContacts(companion.id);
      if (state.mode.kind !== "drawer" || state.mode.drawer !== "unpair") return;
      ctx.edge.render(state.id, {
        kind: "list",
        ...asset,
        title: "Unpair",
        page,
        items: contacts.map((contact) => ({
          id: `unpair-${contact.id}`,
          label: contact.name,
          detail: contact.address,
          icon: "unpair",
        })),
      });
      return;
    }
    case "memories":
      ctx.edge.render(state.id, {
        kind: "list",
        ...asset,
        title: "Memories",
        page,
        items: memories(ctx, companion.id),
      });
      return;
    case "detail":
      await renderDetail(ctx, state, "detail");
      return;
  }
}

export async function renderVolume(ctx: UiContext, state: TerminalState, level: number): Promise<void> {
  const companion = ctx.db.getCompanion(state.companionId);
  const dir = portraitDir(ctx, companion);
  ctx.edge.volume(state.id, level);
  ctx.edge.render(state.id, {
    kind: "volume",
    ...(dir === undefined ? {} : { asset_dir: dir }),
    level,
    page: state.mode.kind === "drawer" ? state.mode.page : 0,
  });
}

export async function renderVoice(ctx: UiContext, state: TerminalState): Promise<void> {
  const companion = ctx.db.getCompanion(state.companionId);
  const dir = portraitDir(ctx, companion);
  ctx.edge.render(state.id, {
    kind: "voice",
    ...(dir === undefined ? {} : { asset_dir: dir }),
    current: companion?.voice === "" ? DEFAULT_VOICE : companion?.voice ?? DEFAULT_VOICE,
    page: state.mode.kind === "drawer" ? state.mode.page : 0,
    voices: VOICES.map((voice) => ({ id: voice.id, label: voice.name })),
  });
}

function formatMemoryPreview(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 80);
  if (Array.isArray(value)) {
    const joined = value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(", ");
    return joined.slice(0, 80);
  }
  return JSON.stringify(value).slice(0, 80);
}

function formatMemoryDetail(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((item) => `- ${typeof item === "string" ? item : JSON.stringify(item)}`).join("\n");
  }
  return JSON.stringify(value, null, 2);
}

function memories(ctx: UiContext, companionId: string): ScreenItem[] {
  const rows = [...ctx.db.listMemory("shared"), ...ctx.db.listMemory(`companion:${companionId}`)];
  return rows.slice(0, 24).map((row) => ({
    id: `memory-${row.scope}-${row.key}`,
    label: row.scope === "shared" ? `Family: ${row.key}` : row.key,
    detail: formatMemoryPreview(row.value),
    icon: "memories",
  }));
}

function statsItems(ctx: UiContext, state: TerminalState): ScreenItem[] {
  const companion = ctx.db.getCompanion(state.companionId);
  const items: ScreenItem[] = [
    { id: "stat-companion", label: "Companion", detail: companion?.name ?? "—", icon: "stats" },
  ];
  if (companion !== undefined && companion.ownerName.trim() !== "") {
    items.push({ id: "stat-owner", label: "Owner", detail: companion.ownerName.trim(), icon: "stats" });
  }
  const voiceId = companion?.voice === "" ? DEFAULT_VOICE : companion?.voice ?? DEFAULT_VOICE;
  const voiceName = VOICES.find((v) => v.id === voiceId)?.name ?? voiceId;
  items.push(
    { id: "stat-voice", label: "Voice", detail: voiceName, icon: "voice" },
    {
      id: "stat-terminal",
      label: "Terminal",
      detail: state.info.board === "" ? state.id : `${state.info.board} · ${state.info.firmware}`,
      icon: "stats",
    },
    { id: "stat-volume", label: "Volume", detail: `${ctx.db.getTerminalVolume(state.id)}%`, icon: "volume" },
    { id: "stat-timers", label: "Timers", detail: String(ctx.db.countTimers(state.companionId)), icon: "stats" },
  );
  if (state.telemetry !== undefined) {
    if (state.telemetry.battery_pct >= 0) {
      items.push({
        id: "stat-battery",
        label: "Battery",
        detail: `${state.telemetry.battery_pct}%${state.telemetry.charging ? " charging" : ""}`,
        icon: "stats",
      });
    }
    items.push({ id: "stat-wifi", label: "Wi-Fi", detail: `${state.telemetry.wifi_rssi} dBm`, icon: "stats" });
  }
  if (state.sensors?.env_valid) {
    const env: string[] = [];
    if (state.sensors.temp_c !== undefined) env.push(`${state.sensors.temp_c.toFixed(1)}C`);
    if (state.sensors.humidity_pct !== undefined) env.push(`${Math.round(state.sensors.humidity_pct)}%`);
    if (env.length > 0) {
      items.push({ id: "stat-env", label: "Room", detail: env.join(" · "), icon: "stats" });
    }
  }
  if (state.sensors?.muted) {
    items.push({ id: "stat-mic", label: "Mic", detail: "Muted", icon: "stats" });
  }
  return items;
}

export async function renderDetail(
  ctx: UiContext,
  state: TerminalState,
  id: string,
  heading?: string,
  body?: string,
): Promise<void> {
  const companion = ctx.db.getCompanion(state.companionId);
  const dir = portraitDir(ctx, companion);
  let title = heading ?? "Details";
  let text = body ?? "";
  if (id.startsWith("memory-")) {
    const row = [...ctx.db.listMemory("shared"), ...ctx.db.listMemory(`companion:${state.companionId}`)].find(
      (memory) => `memory-${memory.scope}-${memory.key}` === id,
    );
    if (row !== undefined) {
      title = row.scope === "shared" ? `Family: ${row.key}` : row.key;
      const attribution = row.updatedBy === "" ? "" : `Saved by ${row.updatedBy}\n\n`;
      text = `${attribution}${formatMemoryDetail(row.value)}`;
    }
  }
  ctx.edge.render(state.id, {
    kind: "detail",
    ...(dir === undefined ? {} : { asset_dir: dir }),
    title,
    heading: title,
    body: text,
  });
}

async function unpair(ctx: UiContext, state: TerminalState, contactId: number): Promise<void> {
  if (ctx.dc === undefined) return;
  try {
    await ctx.dc.unpairContact(state.companionId, contactId);
    ctx.edge.chime(state.id, "tap");
  } catch (error) {
    ctx.log(`unpair: ${errMessage(error)}`);
  }
  if (state.mode.kind === "drawer" && state.mode.drawer === "unpair") {
    await renderDrawer(ctx, state);
  }
}

export async function setVoice(
  ctx: UiContext,
  companionId: string,
  voiceId: string,
  preview: boolean,
): Promise<void> {
  if (!VOICES.some((voice) => voice.id === voiceId)) throw new Error("Unknown voice");
  ctx.db.patchCompanion(companionId, { voice: voiceId });
  for (const state of ctx.terminals()) {
    if (state.companionId !== companionId) continue;
    if (preview) ctx.edge.previewVoice(state.id, voiceId);
    if (state.mode.kind === "drawer" && state.mode.drawer === "voice") await renderVoice(ctx, state);
  }
  ctx.notify();
}
