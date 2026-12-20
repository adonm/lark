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
  recording: boolean;
  page: number;
  drawer: string;
  /** Drawer to return to on Back when it differs from the default menu parent. */
  drawerReturn?: string;
  /** When set, the active recording delivers a zero-LLM intercom to this target ("all" or companion id). */
  intercomTarget?: string;
  busy: boolean;
  speaking: boolean;
  caption: string;
  audio?: "metronome" | "tune" | "ambient" | "intercom";
  audioStreamId?: number;
  reply?: ReplyContext;
  previousBrightness: number;
  speculation?: { transcript: string; stream: DeltaCapture; handle: SpeculationHandle };
  turn?: AbortController;
  /** Bumped by every speculate/commit/cancel/disconnect; stale guesses stop. */
  specSeq: number;
}

export function statusOf(state: Pick<TerminalState, "speaking" | "busy" | "recording">): LiveStatus {
  if (state.speaking) return "speaking";
  if (state.busy) return "thinking";
  if (state.recording) return "recording";
  return "idle";
}

export function abortTerminal(state: TerminalState, reason?: string): void {
  state.specSeq++;
  state.speculation?.handle.abort(reason === undefined ? undefined : new Error(reason));
  state.speculation = undefined;
  state.turn?.abort();
  state.turn = undefined;
  state.intercomTarget = undefined;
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
