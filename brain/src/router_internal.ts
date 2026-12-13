// State shared by the router facade and its voice/UI modules. Keeping the
// shapes here avoids a runtime import cycle between router.ts, router_ui.ts
// and router_voice.ts.
import type { EdgeTelemetry, EdgeTerminal } from "./edge_client.ts";
import type { LarkDb } from "./db.ts";
import type { RouterDc, RouterEdge } from "./router.ts";
import type { Story, StoryValue } from "./stories.ts";
import type { DeltaCapture } from "./speech.ts";
import type { SpeculationHandle } from "./opencode.ts";

/** What the companion says when a turn produced no speakable reply. */
export const NOT_CAUGHT_LINE = "I didn't catch that.";

export interface BaseRouterContext {
  db: LarkDb;
  edge: RouterEdge;
  dc: RouterDc | undefined;
  terminals: () => Iterable<TerminalState>;
  now: () => number;
  log: (line: string) => void;
  notify: () => void;
  nextStream?: () => number;
}

export interface StoryRun {
  id: string;
  story: Story;
  passage: number;
  flags: StoryValue[];
  title: string;
  body: string;
  choices: Array<{ label: string; target: number }>;
  page: number;
  readAloud?: boolean;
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
  info: EdgeTerminal;
  telemetry?: EdgeTelemetry;
  recording: boolean;
  page: number;
  drawer: string;
  story?: StoryRun;
  busy: boolean;
  speaking: boolean;
  caption: string;
  audio?: "metronome" | "tune" | "ambient" | "intercom" | "identify";
  audioStreamId?: number;
  reply?: ReplyContext;
  previousBrightness: number;
  speculation?: { transcript: string; stream: DeltaCapture; handle: SpeculationHandle };
  turn?: AbortController;
  identifyAbort?: AbortController;
  /** Bumped by every speculate/commit/cancel/disconnect; stale guesses stop. */
  specSeq: number;
}

export function statusOf(state: Pick<TerminalState, "speaking" | "busy" | "recording" | "audio">): string {
  if (state.speaking || state.audio === "identify") return "speaking";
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
  state.identifyAbort?.abort();
  state.identifyAbort = undefined;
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
