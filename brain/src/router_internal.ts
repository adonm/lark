// State shared by the router facade and its voice/UI modules. Keeping the
// shapes here avoids a runtime import cycle between router.ts, router_ui.ts
// and router_voice.ts.
import type { EdgeTelemetry, EdgeTerminal } from "./edge_client.ts";
import type { Story, StoryValue } from "./stories.ts";
import type { DeltaCapture } from "./speech.ts";
import type { SpeculationHandle } from "./opencode.ts";

/** What the companion says when a turn produced no speakable reply. */
export const NOT_CAUGHT_LINE = "I didn't catch that.";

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
