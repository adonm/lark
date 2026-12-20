// State shared by the router facade and its voice/UI modules. Keeping the
// shapes here avoids a runtime import cycle between router.ts, router_ui.ts
// and router_voice.ts.
import type { EdgeApi, TerminalConnectedEvent, TerminalTelemetryEvent } from "./edge/types.ts";
import type { LarkDb } from "./db.ts";
import type { RouterDc } from "./router.ts";
import type { DeltaCapture } from "./speech.ts";
import type { SpeculationHandle } from "./opencode.ts";

/** What the companion says when a turn produced no speakable reply. */
export const NOT_CAUGHT_LINE = "I didn't catch that.";

export type LiveStatus = "idle" | "recording" | "thinking" | "speaking";

export type DrawerName =
  | "menu"
  | "intercom"
  | "memories"
  | "voice"
  | "volume"
  | "pair"
  | "unpair"
  | "stats"
  | "detail";

export type AudioKind = "metronome" | "tune" | "ambient" | "intercom";

export type TerminalMode =
  | { kind: "idle" }
  | { kind: "drawer"; drawer: DrawerName; returnTo?: DrawerName | ""; page: number }
  | { kind: "recording"; intercomTarget?: string }
  | { kind: "thinking"; turn: AbortController; streamId?: number }
  | { kind: "speaking"; streamId: number; audio?: AudioKind; caption: string; turn?: AbortController };

export interface BaseRouterContext {
  db: LarkDb;
  edge: EdgeApi;
  dc: RouterDc | undefined;
  terminals: () => Iterable<TerminalState>;
  now: () => number;
  log: (line: string) => void;
  notify: () => void;
  nextStream?: () => number;
}

export interface ReplyContext {
  accountId: number;
  chatId: number;
  contact: string;
  /** Lowercased Delta Chat address; scopes history to this conversation. */
  peer: string;
  armedUntil: number;
  /** Stream ID of the inbound Delta Chat announcement that arms this reply window. */
  announceStreamId?: number;
}

export interface TerminalState {
  id: string;
  companionId: string;
  info: TerminalConnectedEvent;
  telemetry?: TerminalTelemetryEvent;
  mode: TerminalMode;
  /** Last rendered idle timer countdown pill caption (for diffing periodic ticks). */
  idleCaption: string;
  reply?: ReplyContext;
  previousBrightness: number;
  speculation?: { transcript: string; stream: DeltaCapture; handle: SpeculationHandle };
  /** Bumped by every speculate/commit/cancel/disconnect; stale guesses stop. */
  specSeq: number;
}

export function statusOf(state: Pick<TerminalState, "mode">): LiveStatus {
  switch (state.mode.kind) {
    case "idle":
    case "drawer":
      return "idle";
    case "recording":
      return "recording";
    case "thinking":
      return "thinking";
    case "speaking":
      return "speaking";
  }
}

export function clearSpeculation(state: TerminalState, reason?: string): void {
  state.specSeq++;
  if (state.speculation !== undefined) {
    state.speculation.handle.abort(reason === undefined ? undefined : new Error(reason));
    delete state.speculation;
  }
}

/**
 * Single transition gate for `state.mode`. Automatically performs all outgoing
 * cleanup (pair brightness restore, audio stop, turn abort, speculation/capture
 * cancellation) whenever a terminal leaves its prior mode.
 */
export function transitionMode(
  ctx: Pick<BaseRouterContext, "edge">,
  state: TerminalState,
  next: TerminalMode,
  reason?: string,
): void {
  const prev = state.mode;

  // 1. Leaving the pairing QR drawer restores prior panel brightness.
  if (
    prev.kind === "drawer" &&
    prev.drawer === "pair" &&
    !(next.kind === "drawer" && next.drawer === "pair") &&
    reason !== "disconnect"
  ) {
    ctx.edge.power(state.id, state.previousBrightness);
  }

  // 2. Leaving an active audio stream stops hardware playback unless continuing
  //    the same stream, playback already finished on hardware, or disconnecting.
  if (prev.kind === "speaking") {
    const sameStream =
      (next.kind === "speaking" || next.kind === "thinking") &&
      next.streamId !== undefined &&
      next.streamId === prev.streamId;
    if (!sameStream && reason !== "playback_done" && reason !== "disconnect") {
      ctx.edge.stopAudio(state.id);
    }
  } else if (prev.kind === "thinking" && prev.streamId !== undefined) {
    const sameStream =
      (next.kind === "speaking" || next.kind === "thinking") &&
      next.streamId !== undefined &&
      next.streamId === prev.streamId;
    if (
      !sameStream &&
      reason !== "playback_done" &&
      reason !== "turn_complete" &&
      reason !== "disconnect"
    ) {
      ctx.edge.stopAudio(state.id);
    }
  }

  // 3. Leaving a mode that owns an active turn aborts it unless the next mode
  //    retains the same controller or the turn just completed normally.
  const prevTurn =
    prev.kind === "thinking" || prev.kind === "speaking" ? prev.turn : undefined;
  const nextTurn =
    next.kind === "thinking" || next.kind === "speaking" ? next.turn : undefined;
  if (prevTurn !== undefined && prevTurn !== nextTurn && reason !== "turn_complete") {
    prevTurn.abort();
  }

  // 4. Leaving recording (or entering any non-thinking mode) cancels in-flight
  //    speculation and stops hardware mic capture unless capture already ended.
  if (next.kind !== "thinking") {
    clearSpeculation(state, reason);
  }
  if (
    prev.kind === "recording" &&
    next.kind !== "thinking" &&
    next.kind !== "recording" &&
    reason !== "rec_ended" &&
    reason !== "disconnect"
  ) {
    ctx.edge.cancelRec(state.id);
  }

  state.mode = next;
}

export function abortTerminal(state: TerminalState, reason?: string): void {
  clearSpeculation(state, reason);
  if (state.mode.kind === "thinking" || state.mode.kind === "speaking") {
    state.mode.turn?.abort();
  }
  state.mode = { kind: "idle" };
  delete state.reply;
}

export interface ActiveTimer {
  label: string;
  fireAt: number;
}

export function sortedActiveTimers(
  db: Pick<LarkDb, "listTimers">,
  companionId: string,
  afterMs?: number,
): ActiveTimer[] {
  return db
    .listTimers(companionId)
    .map((row) => ({ label: row.label, fireAt: Date.parse(row.fireAt) }))
    .filter((row) => Number.isFinite(row.fireAt) && (afterMs === undefined || row.fireAt > afterMs))
    .sort((a, b) => a.fireAt - b.fireAt);
}

export function formatRemaining(ms: number, minSeconds = 0): string {
  const seconds = Math.max(minSeconds, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}
