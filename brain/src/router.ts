// Voice turns, device menus, intercom and companion state. The router is
// the only place that knows how edge events map to a companion; HTTP, Delta
// Chat and the CLI all call the same methods here.
//
// Lifecycle, state and the public facade live in this file. Voice/turn policy
// is in router_voice.ts, and every screen/menu action is in router_ui.ts;
// both modules receive a small context object from the constructor.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  EdgeApi,
  LedCommand,
  LedMode,
  PointerActionEvent,
  Screen,
  TerminalCapabilities,
  TerminalConnectedEvent,
  TerminalInputEvent,
  TerminalSensorsEvent,
  TerminalTelemetryEvent,
  TuneNote,
} from "./edge/types.ts";
import type { Companion, LarkDb, Message } from "./db.ts";
import type { DcPeerTurn } from "./deltachat.ts";
import type { CompanionInstruction, SpeculationHandle, TurnDelta, TurnResult } from "./opencode.ts";
import { timerStateFromRow, type Timer } from "./timers.ts";
import type { PortraitManager } from "./portraits.ts";
import { sanitizeSpeech } from "./speech.ts";
import {
  NOT_CAUGHT_LINE,
  abortTerminal,
  capabilitiesOf,
  clearCustomTimer,
  clearLedTimer,
  defaultCapabilities,
  statusOf,
  transitionMode,
  type DrawerName,
  type TerminalSensorsSnapshot,
  type TerminalState,
} from "./router_internal.ts";
import { Notifier, errMessage } from "./util.ts";
import * as ui from "./router_ui.ts";
import * as voice from "./router_voice.ts";

export { sanitizeSpeech };
export { DEFAULT_VOICE, VOICES } from "./router_ui.ts";
export { REPLY_CONTEXT_MS, resolveCompanionTarget, type IntercomRequest, type IntercomResult } from "./router_voice.ts";

export type { TurnDelta, TurnResult };
export type TurnHandle = SpeculationHandle;

export { NOT_CAUGHT_LINE };
export type { TerminalCapabilities, TerminalSensorsSnapshot };
const DEFAULT_BRIGHTNESS = 85;
const PORTRAIT_PATH = "/remote/api/portrait";
const MAX_CUSTOM_DURATION_S = 300;
const MAX_LED_DURATION_S = 300;
const SENSOR_TEMP_NOTIFY_DELTA = 0.2;
const SENSOR_HUMIDITY_NOTIFY_DELTA = 1;

export interface TerminalHardwareInfo {
  online: boolean;
  capabilities: TerminalCapabilities;
  sensors?: TerminalSensorsSnapshot;
}

export interface CustomScreenResult {
  ok: boolean;
  terminal_id?: string;
  duration_s?: number;
  error?: string;
}

export interface ClearCustomResult {
  ok: boolean;
  cleared: boolean;
  terminal_id?: string;
  error?: string;
}

export interface BrightnessResult {
  ok: boolean;
  terminal_id?: string;
  level?: number;
  error?: string;
}

export interface LedResult {
  ok: boolean;
  terminal_id?: string;
  mode?: LedMode;
  duration_s?: number;
  error?: string;
}

export interface TurnBrain {
  createSession(companion: CompanionInstruction): Promise<string>;
  /** Re-attach the companion instruction to a persisted session. */
  setCompanion(sessionID: string, companion: CompanionInstruction): Promise<void>;
  runTurn(input: { sessionID: string; text: string }, signal?: AbortSignal): AsyncGenerator<TurnDelta, TurnResult>;
  startSpeculate(input: { sessionID: string; text: string }, onDelta?: (delta: string) => void): TurnHandle;
}

export interface RouterDc {
  sendText(accountId: number, chatId: number, text: string): Promise<void>;
  listPairedContacts(companionId: string): Promise<Array<{ id: number; name: string; address: string }>>;
  unpairContact(companionId: string, contactId: number): Promise<void>;
  pairInvite(companionId: string): Promise<string>;
  accountForCompanion(companionId: string): number;
}

export interface RemoteTerminal {
  id: string;
  name: string;
  online: boolean;
  volume: number;
  battery_pct?: number;
  charging?: boolean;
  capabilities?: TerminalCapabilities;
  sensors?: TerminalSensorsSnapshot;
}

export interface HouseholdRoom {
  companion_id: string;
  name: string;
  owner_name: string;
  online: boolean;
  live_state: string;
  volume?: number;
  battery_pct?: number;
  charging?: boolean;
  sensors?: TerminalSensorsSnapshot;
}

export interface RemoteTimerEntry {
  id: string;
  label: string;
  say: string;
  chime: string;
  fire_at: string;
  fire_at_local: string;
  remaining_s: number;
  recur?: string;
}

export interface RemoteMemoryEntry {
  scope: string;
  key: string;
  value: unknown;
  version: number;
  updated_at: number;
  updated_by?: string;
}

export interface RemoteSnapshot {
  companion: {
    id: string;
    name: string;
    owner_name: string;
    form: string;
    voice: string;
    live_state: string;
    /** Compact token-scoped URL; the PNG itself is served separately. */
    portraitUrl?: string;
  };
  terminals: RemoteTerminal[];
  timers: RemoteTimerEntry[];
  memories: RemoteMemoryEntry[];
  voices: Array<{ id: string; name: string }>;
  household?: HouseholdRoom[];
  models?: {
    primary: string;
    fallback: string;
    deep: string;
    defaults: { primary: string; fallback: string; deep: string };
  };
}

export interface TerminalDiagnostic {
  id: string;
  companion_id: string;
  reconnects: number;
  recording: boolean;
  busy: boolean;
  speaking: boolean;
  drawer: DrawerName | "";
  custom: boolean;
  capabilities: TerminalCapabilities;
  sensors?: TerminalSensorsSnapshot;
}

export interface DiagnosticsSnapshot {
  companions: number;
  terminals: TerminalDiagnostic[];
  models: Record<string, string>;
  timers: number;
}

export interface RouterOptions {
  db: LarkDb;
  edge: EdgeApi;
  brain: TurnBrain;
  dc?: RouterDc;
  portraits?: Pick<PortraitManager, "request" | "dirFor">;
  now?: () => number;
  log?: (line: string) => void;
}

export class Router {
  readonly #db: LarkDb;
  readonly #edge: EdgeApi;
  readonly #brain: TurnBrain;
  readonly #portraits: RouterOptions["portraits"];
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #terminals = new Map<string, TerminalState>();
  readonly #models = new Map<string, string>();
  readonly #portraitCache = new Map<string, boolean>();
  readonly #changes = new Notifier();
  readonly #ctx: ui.UiContext & voice.VoiceContext;
  #timerTick: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(options: RouterOptions) {
    this.#db = options.db;
    this.#edge = options.edge;
    this.#brain = options.brain;
    this.#portraits = options.portraits;
    this.#now = options.now ?? (() => Date.now());
    this.#log = options.log ?? (() => undefined);
    this.#ctx = {
      db: this.#db,
      edge: this.#edge,
      brain: this.#brain,
      dc: options.dc,
      portraits: this.#portraits,
      terminals: () => this.#terminals.values(),
      terminal: (terminalId) => this.#terminals.get(terminalId),
      onlineTerminals: (companionId) => this.onlineTerminals(companionId),
      now: this.#now,
      log: this.#log,
      notify: () => this.#changes.notify(),
      closed: () => this.#closed,
      clearPortraitCache: () => this.#portraitCache.clear(),
      renderHome: (state, status, caption) => ui.renderHome(this.#ctx, state, status, caption),
      activatePendingCustom: (state) => this.#activatePendingCustom(state),
      setVolume: (terminalId, level) => this.setVolume(terminalId, level),
      nextStream: () => this.#edge.nextStreamId(),
    };
    this.#bind();
  }

  #bind(): void {
    this.#edge.on("ready", (event) => {
      for (const [name, state] of Object.entries(event.models)) this.#models.set(name, state.state);
    });
    this.#edge.on("terminal.connected", (event) => {
      this.#log(
        `terminal.connected id=${event.terminal_id} board=${event.board} fw=${event.firmware} ip=${event.ip} reconnects=${event.reconnects ?? 0}`,
      );
      void this.#connected(event);
    });
    this.#edge.on("terminal.disconnected", (event) => {
      this.#log(`terminal.disconnected id=${event.terminal_id}`);
      void this.#disconnected(event.terminal_id);
    });
    this.#edge.on("terminal.telemetry", (event) => this.#telemetry(event));
    this.#edge.on("terminal.sensors", (event) => this.#sensors(event));
    this.#edge.on("terminal.input", (event) => {
      void this.#input(event).catch((error: unknown) => this.#log(`input: ${String(error)}`));
    });
    this.#edge.on("pointer.action", (event) => {
      void this.#pointer(event).catch((error: unknown) => this.#log(`pointer: ${String(error)}`));
    });
    this.#edge.on("turn.speculate", (event) => {
      void voice.speculate(this.#ctx, event).catch((error: unknown) => this.#log(`speculate: ${String(error)}`));
    });
    this.#edge.on("turn.commit", (event) => {
      void voice.commit(this.#ctx, event).catch((error: unknown) => this.#log(`commit: ${String(error)}`));
    });
    this.#edge.on("turn.cancel", (event) => void voice.cancel(this.#ctx, event.terminal_id, event.reason));
    this.#edge.on("turn.not_caught", (event) => void voice.notCaught(this.#ctx, event.terminal_id));
    this.#edge.on("playback.done", (event) => void voice.playbackDone(this.#ctx, event));
  }

  get models(): Map<string, string> {
    return new Map(this.#models);
  }

  /** Listen for state mutations; HTTP coalesces bursts into one SSE event. */
  subscribe(listener: () => void): () => void {
    return this.#changes.subscribe(listener);
  }

  /** Trigger SSE listeners after an out-of-band DB edit (e.g. memories or timers). */
  notify(): void {
    this.#changes.notify();
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timerTick !== undefined) {
      clearInterval(this.#timerTick);
      this.#timerTick = undefined;
    }
    this.#changes.clear();
    for (const terminal of this.#terminals.values()) abortTerminal(terminal);
    this.#terminals.clear();
  }

  // ---- public state -------------------------------------------------------

  defaultCompanion(): Companion | undefined {
    return this.#db.listCompanions()[0];
  }

  companionForTerminal(terminalId: string): Companion | undefined {
    const state = this.#terminals.get(terminalId);
    if (state !== undefined) return this.#db.getCompanion(state.companionId);
    const row = this.#db.getTerminal(terminalId);
    if (row?.companionId != null) return this.#db.getCompanion(row.companionId);
    return this.defaultCompanion();
  }

  terminalForCompanion(companionId: string): string | undefined {
    for (const state of this.#terminals.values()) {
      if (state.companionId === companionId) return state.id;
    }
    return undefined;
  }

  onlineTerminals(companionId?: string): TerminalState[] {
    return [...this.#terminals.values()].filter(
      (state) => companionId === undefined || state.companionId === companionId,
    );
  }

  liveState(companionId: string): string {
    const state = this.onlineTerminals(companionId)[0];
    return state === undefined ? "offline" : statusOf(state);
  }

  remoteTerminals(companionId: string): RemoteTerminal[] {
    const out: RemoteTerminal[] = [];
    const seen = new Set<string>();
    const rows = this.#db.listTerminalsWithVolume(companionId);
    const volume = new Map(rows.map((row) => [row.id, row.volume]));
    const missing = [...this.#terminals.values()]
      .filter((state) => state.companionId === companionId && !volume.has(state.id))
      .map((state) => state.id);
    for (const [id, level] of this.#db.getTerminalVolumes(missing)) volume.set(id, level);
    for (const state of this.#terminals.values()) {
      if (state.companionId !== companionId) continue;
      seen.add(state.id);
      out.push({
        id: state.id,
        name: state.id,
        online: true,
        volume: volume.get(state.id) ?? 55,
        ...(state.telemetry === undefined
          ? {}
          : { battery_pct: state.telemetry.battery_pct, charging: state.telemetry.charging }),
        capabilities: { ...capabilitiesOf(state) },
        ...(state.sensors === undefined ? {} : { sensors: { ...state.sensors } }),
      });
    }
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      out.push({ id: row.id, name: row.id, online: false, volume: row.volume });
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }

  /** The portrait id is a content key; only its presence needs caching. */
  #portraitUrl(companion: Companion | undefined): string | undefined {
    if (companion === undefined || companion.portraitId === "") return undefined;
    const id = companion.portraitId;
    let present = this.#portraitCache.get(id);
    if (present === undefined) {
      const dir = this.#portraits?.dirFor(id);
      present = dir !== undefined && existsSync(join(dir, "sheet.png"));
      this.#portraitCache.set(id, present);
    }
    if (!present) return undefined;
    return `${PORTRAIT_PATH}?v=${encodeURIComponent(id)}`;
  }

  householdSnapshot(): HouseholdRoom[] {
    const rooms: HouseholdRoom[] = [];
    for (const companion of this.#db.listCompanions()) {
      const terms = this.remoteTerminals(companion.id);
      if (terms.length === 0) continue;
      const primary = terms.find((t) => t.online) ?? terms[0]!;
      rooms.push({
        companion_id: companion.id,
        name: companion.name,
        owner_name: companion.ownerName,
        online: terms.some((t) => t.online),
        live_state: this.liveState(companion.id),
        volume: primary.volume,
        ...(primary.battery_pct === undefined ? {} : { battery_pct: primary.battery_pct }),
        ...(primary.charging === undefined ? {} : { charging: primary.charging }),
        ...(primary.sensors === undefined ? {} : { sensors: { ...primary.sensors } }),
      });
    }
    return rooms;
  }

  snapshot(companionId: string): RemoteSnapshot {
    const companion = this.#db.getCompanion(companionId) ?? this.defaultCompanion();
    const household = this.householdSnapshot();
    if (companion === undefined) {
      return {
        companion: {
          id: companionId,
          name: "Lark",
          owner_name: "",
          form: "",
          voice: ui.DEFAULT_VOICE,
          live_state: "offline",
        },
        terminals: [],
        timers: [],
        memories: [],
        voices: ui.VOICES.map((v) => ({ ...v })),
        ...(household.length > 0 ? { household } : {}),
      };
    }
    const portraitUrl = this.#portraitUrl(companion);
    const nowDate = new Date(this.#now());
    const timers: RemoteTimerEntry[] = this.#db.listTimers(companion.id).map((row) => {
      const st = timerStateFromRow(row, nowDate);
      return {
        id: st.id,
        label: st.label,
        say: st.say,
        chime: st.chime,
        fire_at: st.fire_at.toISOString(),
        fire_at_local: st.fire_at_local,
        remaining_s: st.remaining_s,
        ...(st.recur === undefined ? {} : { recur: st.recur }),
      };
    });
    const memories: RemoteMemoryEntry[] = [
      ...this.#db.listMemory("shared"),
      ...this.#db.listMemory(`companion:${companion.id}`),
    ].map((row) => ({
      scope: row.scope,
      key: row.key,
      value: row.value,
      version: row.version,
      updated_at: row.updatedAt,
      ...(row.updatedBy === "" ? {} : { updated_by: row.updatedBy }),
    }));
    return {
      companion: {
        id: companion.id,
        name: companion.name,
        owner_name: companion.ownerName,
        form: companion.form,
        voice: companion.voice === "" ? ui.DEFAULT_VOICE : companion.voice,
        live_state: this.liveState(companion.id),
        ...(portraitUrl === undefined ? {} : { portraitUrl }),
      },
      terminals: this.remoteTerminals(companion.id),
      timers,
      memories,
      voices: ui.VOICES.map((v) => ({ ...v })),
      ...(household.length > 0 ? { household } : {}),
    };
  }

  diagnostics(): DiagnosticsSnapshot {
    return {
      companions: this.#db.listCompanions().length,
      terminals: [...this.#terminals.values()].map((state): TerminalDiagnostic => ({
        id: state.id,
        companion_id: state.companionId,
        reconnects: state.info.reconnects ?? 0,
        recording: state.mode.kind === "recording",
        busy:
          state.mode.kind === "thinking" ||
          (state.mode.kind === "speaking" && state.mode.turn !== undefined),
        speaking: state.mode.kind === "speaking",
        drawer: state.mode.kind === "drawer" ? state.mode.drawer : "",
        custom: state.mode.kind === "custom",
        capabilities: { ...capabilitiesOf(state) },
        ...(state.sensors === undefined ? {} : { sensors: { ...state.sensors } }),
      })),
      models: Object.fromEntries(this.#models),
      timers: this.#db.listTimers().length,
    };
  }

  stateSummary(terminalId: string): string {
    const state = this.#terminals.get(terminalId);
    const companion = this.companionForTerminal(terminalId);
    if (companion === undefined) {
      return `[state: ${voice.terminalSummaryParts(this.#ctx, state).join(" · ")}]`;
    }
    return voice.formatStateFooter(this.#ctx, companion, state);
  }

  hardwareInfo(terminalId: string): TerminalHardwareInfo | undefined {
    const state = this.#terminals.get(terminalId);
    if (state === undefined) return undefined;
    return {
      online: true,
      capabilities: { ...capabilitiesOf(state) },
      ...(state.sensors === undefined ? {} : { sensors: { ...state.sensors } }),
    };
  }

  // ---- terminal lifecycle -------------------------------------------------

  #terminalCompanion(terminalId: string): string | undefined {
    const row = this.#db.getTerminal(terminalId);
    if (row?.companionId != null && this.#db.getCompanion(row.companionId) !== undefined) return row.companionId;
    return this.defaultCompanion()?.id;
  }

  async #connected(info: TerminalConnectedEvent): Promise<void> {
    const companionId = this.#terminalCompanion(info.terminal_id);
    if (companionId === undefined) return;
    const previous = this.#terminals.get(info.terminal_id);
    if (previous !== undefined) abortTerminal(previous, "disconnect");
    const state: TerminalState = {
      id: info.terminal_id,
      companionId,
      info,
      capabilities:
        info.capabilities === undefined
          ? defaultCapabilities(info.board)
          : { ...info.capabilities },
      mode: { kind: "idle" },
      idleCaption: "",
      previousBrightness: DEFAULT_BRIGHTNESS,
      specSeq: 0,
    };
    this.#terminals.set(info.terminal_id, state);
    this.#edge.power(info.terminal_id, DEFAULT_BRIGHTNESS);
    this.#db.upsertTerminal({
      id: info.terminal_id,
      kind: info.board === "" ? "terminal" : info.board,
      companionId,
      ip: info.ip,
      port: 0,
      lastSeen: this.#now(),
      createdAt: new Date(this.#now()).toISOString(),
    });
    const savedVolume = this.#db.getTerminalVolume(info.terminal_id);
    this.#db.setTerminalVolume(info.terminal_id, savedVolume);
    this.#edge.volume(info.terminal_id, savedVolume);
    await ui.renderHome(this.#ctx, state, "idle");
    this.#changes.notify();
  }

  async attachTerminal(terminalId: string, companionId: string): Promise<void> {
    const state = this.#terminals.get(terminalId);
    if (state === undefined) {
      this.#changes.notify();
      return;
    }
    state.companionId = companionId;
    delete state.reply;
    if (state.mode.kind === "drawer" || state.mode.kind === "recording" || state.mode.kind === "custom") {
      transitionMode(this.#ctx, state, { kind: "idle" });
    }
    await ui.renderHome(this.#ctx, state, statusOf(state));
    this.#changes.notify();
  }

  detachTerminal(terminalId: string): void {
    const state = this.#terminals.get(terminalId);
    if (state !== undefined) {
      const fallback = this.defaultCompanion()?.id;
      if (fallback !== undefined) state.companionId = fallback;
      delete state.reply;
    }
    this.#changes.notify();
  }

  removeTerminal(terminalId: string): void {
    const state = this.#terminals.get(terminalId);
    if (state !== undefined) {
      abortTerminal(state);
      this.#terminals.delete(terminalId);
    }
    this.#changes.notify();
  }

  async #disconnected(terminalId: string): Promise<void> {
    const state = this.#terminals.get(terminalId);
    if (state !== undefined) {
      abortTerminal(state);
      const existing = this.#db.getTerminal(state.id);
      this.#db.upsertTerminal({
        id: state.id,
        kind: state.info.board,
        companionId: existing !== undefined ? existing.companionId : state.companionId,
        ip: state.info.ip,
        port: 0,
        lastSeen: this.#now(),
        createdAt: existing?.createdAt || new Date(this.#now()).toISOString(),
      });
    }
    this.#terminals.delete(terminalId);
    this.#changes.notify();
  }

  #telemetry(event: TerminalTelemetryEvent): void {
    const state = this.#terminals.get(event.terminal_id);
    if (state !== undefined) {
      state.telemetry = event;
      this.#changes.notify();
    }
  }

  #sensors(event: TerminalSensorsEvent): void {
    const state = this.#terminals.get(event.terminal_id);
    if (state === undefined) return;
    const prev = state.sensors;
    const next: TerminalSensorsSnapshot = {
      ...(event.temp_c === undefined ? {} : { temp_c: event.temp_c }),
      ...(event.humidity_pct === undefined ? {} : { humidity_pct: event.humidity_pct }),
      ...(event.battery_mv === undefined ? {} : { battery_mv: event.battery_mv }),
      muted: event.muted,
      env_valid: event.env_valid,
      imu_valid: event.imu_valid,
      updated_at: new Date(this.#now()).toISOString(),
    };
    state.sensors = next;
    const tempChanged =
      prev === undefined ||
      (prev.temp_c === undefined) !== (next.temp_c === undefined) ||
      (prev.temp_c !== undefined &&
        next.temp_c !== undefined &&
        Math.abs(next.temp_c - prev.temp_c) >= SENSOR_TEMP_NOTIFY_DELTA);
    const humidityChanged =
      prev === undefined ||
      (prev.humidity_pct === undefined) !== (next.humidity_pct === undefined) ||
      (prev.humidity_pct !== undefined &&
        next.humidity_pct !== undefined &&
        Math.abs(next.humidity_pct - prev.humidity_pct) >= SENSOR_HUMIDITY_NOTIFY_DELTA);
    if (
      prev === undefined ||
      prev.muted !== next.muted ||
      prev.env_valid !== next.env_valid ||
      prev.imu_valid !== next.imu_valid ||
      tempChanged ||
      humidityChanged
    ) {
      this.#changes.notify();
    }
  }

  async #input(event: TerminalInputEvent): Promise<void> {
    const state = this.#terminals.get(event.terminal_id);
    if (state === undefined) return;
    this.#log(`terminal.input id=${state.id} kind=${event.kind} btn=${event.id} value=${event.value}`);

    switch (event.kind) {
      case "button_click": {
        if (event.id === 0) {
          if (state.mode.kind === "speaking" || state.mode.kind === "thinking") {
            await ui.handlePointer(this.#ctx, state, "stop", "");
            return;
          }
          if (state.mode.kind === "recording") {
            transitionMode(this.#ctx, state, { kind: "idle" });
            await ui.renderHome(this.#ctx, state, "idle");
            this.#changes.notify();
            return;
          }
          if (state.mode.kind === "drawer" || state.mode.kind === "custom") {
            transitionMode(this.#ctx, state, { kind: "idle" });
            await ui.renderHome(this.#ctx, state, "idle");
            this.#changes.notify();
            return;
          }
          if (state.sensors?.muted === true) {
            this.#edge.chime(state.id, "cancel");
            await ui.renderHome(this.#ctx, state, "idle", "Mic switch is muted");
            this.#changes.notify();
            return;
          }
          transitionMode(this.#ctx, state, { kind: "recording" });
          this.#edge.startRec(state.id);
          this.#edge.chime(state.id, "tap");
          await ui.renderHome(this.#ctx, state, "recording");
          this.#changes.notify();
          return;
        }
        if (event.id === 1) {
          if (state.mode.kind === "idle") {
            await ui.handlePointer(this.#ctx, state, "menu-intercom", "");
            this.#changes.notify();
            return;
          }
          delete state.reply;
          transitionMode(this.#ctx, state, { kind: "idle" }, "stopped");
          await ui.renderHome(this.#ctx, state, "idle");
          this.#changes.notify();
        }
        return;
      }
      case "button_long": {
        const stoppedByTransition =
          state.mode.kind === "speaking" ||
          (state.mode.kind === "thinking" && state.mode.streamId !== undefined);
        delete state.reply;
        transitionMode(this.#ctx, state, { kind: "idle" }, "stopped");
        if (!stoppedByTransition) this.#edge.stopAudio(state.id);
        this.#edge.chime(state.id, "cancel");
        await ui.renderHome(this.#ctx, state, "idle");
        this.#changes.notify();
        return;
      }
      case "mute_changed": {
        const muted = event.value !== 0;
        const prev = state.sensors;
        state.sensors = {
          ...(prev?.temp_c === undefined ? {} : { temp_c: prev.temp_c }),
          ...(prev?.humidity_pct === undefined ? {} : { humidity_pct: prev.humidity_pct }),
          ...(prev?.battery_mv === undefined ? {} : { battery_mv: prev.battery_mv }),
          muted,
          env_valid: prev?.env_valid ?? false,
          imu_valid: prev?.imu_valid ?? false,
          updated_at: new Date(this.#now()).toISOString(),
        };
        if (muted && state.mode.kind === "recording") {
          transitionMode(this.#ctx, state, { kind: "idle" });
          this.#edge.chime(state.id, "cancel");
          await ui.renderHome(this.#ctx, state, "idle", "Mic switch is muted");
        }
        this.#changes.notify();
        return;
      }
      case "imu_shake": {
        if (state.telemetry?.sleeping === true) {
          this.#edge.power(state.id, state.previousBrightness || DEFAULT_BRIGHTNESS);
        }
        this.#edge.chime(state.id, "tap");
        return;
      }
      case "imu_flip": {
        if (event.value === 1 && state.mode.kind === "speaking") {
          delete state.reply;
          transitionMode(this.#ctx, state, { kind: "idle" }, "stopped");
          await ui.renderHome(this.#ctx, state, "idle");
          this.#changes.notify();
        }
        return;
      }
    }
  }

  #armCustomTimer(state: TerminalState, durationS: number): void {
    clearCustomTimer(state);
    if (durationS <= 0 || this.#closed) return;
    const terminalId = state.id;
    const timer = setTimeout(() => {
      if (state.customTimer === timer) delete state.customTimer;
      if (this.#closed || this.#terminals.get(terminalId) !== state) return;
      if (state.mode.kind !== "custom") return;
      transitionMode(this.#ctx, state, { kind: "idle" });
      void ui.renderHome(this.#ctx, state, "idle").catch(() => undefined);
      this.#changes.notify();
    }, Math.round(durationS * 1000));
    timer.unref?.();
    state.customTimer = timer;
  }

  #activatePendingCustom(state: TerminalState): void {
    const pending = state.pendingCustom;
    delete state.pendingCustom;
    if (pending === undefined || this.#closed || this.#terminals.get(state.id) !== state) return;
    transitionMode(this.#ctx, state, { kind: "custom", screen: pending.screen }, "turn_complete");
    this.#edge.render(state.id, pending.screen);
    this.#armCustomTimer(state, pending.durationS);
    this.#changes.notify();
  }

  showCustomScreen(terminalId: string, screen: Screen, durationS = 30): CustomScreenResult {
    const state = this.#terminals.get(terminalId);
    if (state === undefined) return { ok: false, error: "terminal is offline" };
    const clampedDuration = Number.isFinite(durationS)
      ? Math.max(0, Math.min(MAX_CUSTOM_DURATION_S, durationS))
      : 30;
    const companion = this.#db.getCompanion(state.companionId);
    const dir = ui.portraitDir(this.#ctx, companion);
    const resolved: Screen =
      screen.asset_dir !== undefined || dir === undefined
        ? screen
        : { ...screen, asset_dir: dir };

    // If an LLM turn is actively running on this terminal, render immediately
    // without aborting the turn and arm custom mode once the turn settles.
    const activeTurn =
      state.mode.kind === "thinking" ||
      (state.mode.kind === "speaking" && state.mode.turn !== undefined);
    if (activeTurn) {
      state.pendingCustom = { screen: resolved, durationS: clampedDuration };
      this.#edge.render(terminalId, resolved);
      this.#changes.notify();
      return { ok: true, terminal_id: terminalId, duration_s: clampedDuration };
    }

    clearCustomTimer(state);
    transitionMode(this.#ctx, state, { kind: "custom", screen: resolved });
    this.#edge.render(terminalId, resolved);
    this.#armCustomTimer(state, clampedDuration);
    this.#changes.notify();
    return { ok: true, terminal_id: terminalId, duration_s: clampedDuration };
  }

  clearCustomScreen(terminalId: string): ClearCustomResult {
    const state = this.#terminals.get(terminalId);
    if (state === undefined) return { ok: false, cleared: false, error: "terminal is offline" };
    const hadPending = state.pendingCustom !== undefined;
    delete state.pendingCustom;
    if (state.mode.kind === "custom") {
      transitionMode(this.#ctx, state, { kind: "idle" });
      void ui.renderHome(this.#ctx, state, "idle").catch(() => undefined);
      this.#changes.notify();
      return { ok: true, cleared: true, terminal_id: terminalId };
    }
    if (hadPending) {
      void ui.renderHome(this.#ctx, state, statusOf(state)).catch(() => undefined);
      this.#changes.notify();
      return { ok: true, cleared: true, terminal_id: terminalId };
    }
    return { ok: true, cleared: false, terminal_id: terminalId };
  }

  setTerminalBrightness(terminalId: string, level: number): BrightnessResult {
    const state = this.#terminals.get(terminalId);
    if (state === undefined) return { ok: false, error: "terminal is offline" };
    const clamped = Math.max(0, Math.min(100, Math.round(level)));
    if (clamped > 0) state.previousBrightness = clamped;
    this.#edge.power(terminalId, clamped);
    this.#changes.notify();
    return { ok: true, terminal_id: terminalId, level: clamped };
  }

  setTerminalLed(terminalId: string, cmd: LedCommand, durationS?: number): LedResult {
    const state = this.#terminals.get(terminalId);
    if (state === undefined) return { ok: false, error: "terminal is offline" };
    if (!capabilitiesOf(state).led) {
      return {
        ok: false,
        terminal_id: terminalId,
        error: "This companion's hardware does not have a controllable LED.",
      };
    }
    clearLedTimer(state);
    const normalized: LedCommand = {
      mode: cmd.mode,
      ...(cmd.r === undefined ? {} : { r: Math.max(0, Math.min(255, Math.round(cmd.r))) }),
      ...(cmd.g === undefined ? {} : { g: Math.max(0, Math.min(255, Math.round(cmd.g))) }),
      ...(cmd.b === undefined ? {} : { b: Math.max(0, Math.min(255, Math.round(cmd.b))) }),
      ...(cmd.period_ms === undefined
        ? {}
        : { period_ms: Math.max(100, Math.min(10000, Math.round(cmd.period_ms))) }),
    };
    this.#edge.led(terminalId, normalized);
    const clampedDuration =
      durationS !== undefined && Number.isFinite(durationS)
        ? Math.max(0, Math.min(MAX_LED_DURATION_S, durationS))
        : 0;
    if (normalized.mode !== "off" && clampedDuration > 0 && !this.#closed) {
      const timer = setTimeout(() => {
        if (state.ledTimer === timer) delete state.ledTimer;
        if (this.#closed || this.#terminals.get(terminalId) !== state) return;
        this.#edge.led(terminalId, { mode: "off" });
      }, Math.round(clampedDuration * 1000));
      timer.unref?.();
      state.ledTimer = timer;
    }
    return {
      ok: true,
      terminal_id: terminalId,
      mode: normalized.mode,
      ...(clampedDuration > 0 && normalized.mode !== "off" ? { duration_s: clampedDuration } : {}),
    };
  }

  async #pointer(event: PointerActionEvent): Promise<void> {
    const state = this.#terminals.get(event.terminal_id);
    if (state === undefined) return;
    await ui.handlePointer(this.#ctx, state, event.action, event.value);
  }

  async refreshCompanion(companionId: string): Promise<void> {
    const companion = this.#db.getCompanion(companionId);
    if (companion !== undefined) {
      for (const session of this.#db.listSessions()) {
        if (session.companionId !== companion.id.toLowerCase()) continue;
        try {
          await this.#brain.setCompanion(session.sessionId, {
            id: companion.id,
            name: companion.name,
            personality: companion.personality,
            ownerName: companion.ownerName,
          });
        } catch (error) {
          // A stale session from an old store must not block the screen refresh.
          this.#log(`companion.refresh failed session=${session.sessionId}: ${errMessage(error)}`);
        }
      }
    }
    await ui.refreshCompanion(this.#ctx, companionId);
  }

  // ---- procedural audio and intercom --------------------------------------

  async audioMetronome(companionId: string, bpm: number, beats: number, durationS: number): Promise<Record<string, unknown>> {
    return await voice.audioMetronome(this.#ctx, companionId, bpm, beats, durationS);
  }

  async audioTune(
    companionId: string,
    tempo: number,
    style: string,
    notes: TuneNote[],
    title?: string,
  ): Promise<Record<string, unknown>> {
    return await voice.audioTune(this.#ctx, companionId, tempo, style, notes, title);
  }

  async audioAmbient(
    companionId: string,
    kind: string,
    durationS: number,
    sleepDim = false,
  ): Promise<Record<string, unknown>> {
    return await voice.audioAmbient(this.#ctx, companionId, kind, durationS, sleepDim);
  }

  async deliverIntercom(req: voice.IntercomRequest): Promise<voice.IntercomResult> {
    return await voice.deliverIntercom(this.#ctx, req);
  }

  async broadcast(text: string): Promise<{ count: number; companions: string[] }> {
    return await voice.broadcast(this.#ctx, text);
  }

  async audioStop(companionId: string): Promise<Record<string, unknown>> {
    return await voice.audioStop(this.#ctx, companionId);
  }

  // ---- shared commands ----------------------------------------------------

  async sayNow(companionId: string, text: string): Promise<boolean> {
    return await voice.sayNow(this.#ctx, companionId, text);
  }

  async speakPhrase(terminalId: string, text: string): Promise<void> {
    await voice.speakPhrase(this.#ctx, terminalId, text);
  }

  async wakeTimer(timer: Timer): Promise<void> {
    await voice.wakeTimer(this.#ctx, timer);
  }

  setVolume(terminalId: string, level: number): void {
    const clamped = Math.max(0, Math.min(100, Math.round(level)));
    this.#db.setTerminalVolume(terminalId, clamped);
    this.#edge.volume(terminalId, clamped);
    this.#changes.notify();
  }

  /** Redraw idle Home screens whose active timer countdown caption changed. */
  async refreshTimerCaptions(background = false): Promise<void> {
    if (this.#closed) return;
    let hasActiveTimer = false;
    for (const state of this.#terminals.values()) {
      const timers = this.#db.listTimers(state.companionId);
      if (timers.length > 0) hasActiveTimer = true;
      if (state.mode.kind !== "idle") continue;
      // Incoming frames wake the ESP32 panel and disable Wi-Fi modem sleep.
      // Never send periodic background ticks to sleeping or unplugged battery
      // terminals, and skip any redraw when the formatted caption is unchanged.
      if (background) {
        if (state.telemetry?.sleeping === true) continue;
        if (state.info.board === "esp-vocat" && state.telemetry?.charging !== true) continue;
      }
      const next = ui.timerCountdownPill(this.#ctx, state.companionId);
      if (next === state.idleCaption) continue;
      await ui.renderHome(this.#ctx, state, "idle", next);
      this.#changes.notify();
    }
    if (hasActiveTimer && this.#timerTick === undefined && !this.#closed) {
      this.#timerTick = setInterval(() => {
        void this.refreshTimerCaptions(true).catch(() => undefined);
      }, 15_000);
      this.#timerTick.unref?.();
    } else if (!hasActiveTimer && this.#timerTick !== undefined) {
      clearInterval(this.#timerTick);
      this.#timerTick = undefined;
    }
  }

  async setVoice(companionId: string, voiceId: string, preview: boolean): Promise<void> {
    await ui.setVoice(this.#ctx, companionId, voiceId, preview);
  }

  async notifyDcTurn(turn: DcPeerTurn & { accountId?: number; chatId?: number }): Promise<string | undefined> {
    return await voice.notifyDcTurn(this.#ctx, turn);
  }

  history(
    companionId: string,
    channel: "all" | "in_person" | "deltachat",
    contact: string,
    q: string,
    limit: number,
    cursor?: { beforeTs: number; beforeId: string },
  ): { items: Array<Record<string, unknown>>; has_more: boolean; next_cursor?: string } {
    const page = this.#db.listRemoteMessages({
      companionId,
      channel,
      contact,
      q,
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    });
    const companion = this.#db.getCompanion(companionId);
    const items = page.messages.map((message: Message) => ({
      id: message.id,
      role: message.role,
      speaker:
        message.role === "assistant" || String(message.role) === "companion"
          ? companion?.name ?? "Companion"
          : message.sender,
      channel: message.channel,
      text: message.text.trim(),
      ts_ms: message.tsMs,
    }));
    return {
      items,
      has_more: page.hasMore,
      ...(page.nextCursor === undefined
        ? {}
        : {
            next_cursor: Buffer.from(`${page.nextCursor.beforeTs}:${page.nextCursor.beforeId}`).toString("base64url"),
          }),
    };
  }
}
