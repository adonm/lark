// Voice turns: sessions, speculation, speech playback, music and song
// identification. Everything here mutates the terminal state passed in; the
// router owns lifecycle and screens.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EdgeCaptureDone,
  EdgeCommit,
  EdgePlayback,
  EdgeSpeculate,
  TuneNote,
} from "./edge_client.ts";
import type { Companion, LarkDb } from "./db.ts";
import type { DcPeerTurn } from "./deltachat.ts";
import type { RouterDc, RouterEdge, TurnBrain } from "./router.ts";
import type { SongMatch } from "./song_id.ts";
import { NOT_CAUGHT_LINE, type TerminalState } from "./router_internal.ts";
import { DEFAULT_VOICE } from "./router_ui.ts";
import type { TurnResult } from "./opencode.ts";
import type { Timer } from "./timers.ts";
import { DeltaCapture, SpeechStream, sanitizeSpeech } from "./speech.ts";
import { formatSpokenDate, formatSpokenTime, matchFastPath } from "./fast_path.ts";
import { clockParts, drain, errMessage } from "./util.ts";

export const REPLY_CONTEXT_MS = 60_000;

export interface VoiceContext {
  db: LarkDb;
  edge: RouterEdge;
  brain: TurnBrain;
  dc: RouterDc | undefined;
  identifySong: ((wavPath: string) => Promise<SongMatch>) | undefined;
  terminals: () => Iterable<TerminalState>;
  terminal: (terminalId: string) => TerminalState | undefined;
  onlineTerminals: (companionId?: string) => TerminalState[];
  now: () => number;
  log: (line: string) => void;
  notify: () => void;
  closed: () => boolean;
  renderHome: (state: TerminalState, status: string, caption?: string) => Promise<void>;
  spokenStoryChoice: (state: TerminalState, transcript: string) => Promise<boolean>;
  speakStoryPassage?: (state: TerminalState) => Promise<void>;
  setVolume?: (terminalId: string, level: number) => void;
  nextStream: () => number;
}

function isSessionNotFound(error: unknown): boolean {
  return /session not found/i.test(errMessage(error));
}

/**
 * Keep values inside the single-line `[state: ...]` footer.
 */
function stateValue(value: string): string {
  return value.replace(/]/g, ")").replace(/\s+/g, " ").trim();
}

function remainingLabel(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds}s left`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m left`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h left` : `${hours}h ${rest}m left`;
}

function timerSummary(ctx: Pick<VoiceContext, "db" | "now">, companionId: string): string {
  const timers = ctx.db
    .listTimers(companionId)
    .map((row) => ({ label: row.label, fireAt: Date.parse(row.fireAt) }))
    .filter((row) => Number.isFinite(row.fireAt))
    .sort((a, b) => a.fireAt - b.fireAt);
  if (timers.length === 0) return "none";
  const shown = timers
    .slice(0, 3)
    .map((row) => `"${stateValue(row.label === "" ? "timer" : row.label)}" ${remainingLabel(row.fireAt - ctx.now())}`);
  const more = timers.length > 3 ? ` +${timers.length - 3} more` : "";
  return `${timers.length} active: ${shown.join(", ")}${more}`;
}

function terminalParts(ctx: Pick<VoiceContext, "db">, state: TerminalState | undefined): string[] {
  if (state === undefined) return ["terminal: offline"];
  const parts = [`volume: ${ctx.db.getTerminalVolume(state.id)}%`];
  const battery = state.telemetry?.battery_pct;
  if (state.info.board === "esp-box-3") {
    // The BOX-3 has no battery ADC; its firmware reports -1 when on USB.
    if (battery !== undefined && battery >= 0) {
      parts.push(`battery: ${battery}%${state.telemetry?.charging ? " charging" : ""}`);
    } else {
      parts.push("battery: USB");
    }
  } else if (battery !== undefined) {
    parts.push(`battery: ${battery}%${state.telemetry?.charging ? " charging" : ""}`);
  }
  return parts;
}

export interface TurnPrompt {
  /** Raw user text; the header and state footer are added around it. */
  text: string;
  companion: Companion;
  /** Live terminal whose volume and battery belong to this turn. */
  state?: TerminalState;
  /** Header after "Speaker: "; defaults to an unknown in-person speaker. */
  speaker?: string;
  /** Timer event header; takes precedence over speaker. */
  event?: string;
  /** Armed Delta Chat contact an in-person turn replies to. */
  replyTo?: string;
}

/** The `Speaker:`/`Event:` header, raw text, and live `[state: ...]` footer. */
export function formatTurnPrompt(ctx: Pick<VoiceContext, "db" | "now">, turn: TurnPrompt): string {
  const clock = clockParts(ctx.now());
  let header: string;
  if (turn.event !== undefined) {
    header = `Event: ${turn.event}`;
  } else {
    const reply = turn.replyTo === undefined ? "" : `, replying to ${turn.replyTo} (Delta Chat)`;
    header = `Speaker: ${turn.speaker ?? "in person (name unknown)"}${reply}`;
  }
  const parts = [
    `now: ${clock.weekdayShort} ${clock.date} ${clock.time} (${clock.timezone})`,
    `form: ${stateValue(turn.companion.form === "" ? "none" : turn.companion.form)}`,
    `voice: ${stateValue(turn.companion.voice === "" ? DEFAULT_VOICE : turn.companion.voice)}`,
  ];
  if (!turn.companion.configured) parts.push("setup: pending");
  parts.push(...terminalParts(ctx, turn.state));
  parts.push(`timers: ${timerSummary(ctx, turn.companion.id)}`);
  return `${header}\n${turn.text}\n[state: ${parts.join(" · ")}]`;
}

async function sessionFor(ctx: VoiceContext, companionId: string): Promise<string> {
  // The sessions table is authoritative. A stale id from an old OpenCode
  // store is only discovered when prompt fails, then runTurn rebinds.
  const stored = ctx.db.getSession(companionId);
  if (stored !== undefined) return stored.sessionId;
  const companion = ctx.db.getCompanion(companionId);
  if (companion === undefined) return Promise.reject(new Error(`companion ${companionId} not found`));
  return ctx.brain.createSession({ id: companion.id, name: companion.name, personality: companion.personality });
}

export async function runTurn(
  ctx: VoiceContext,
  companionId: string,
  text: string,
  onDelta?: (delta: string) => void,
  signal?: AbortSignal,
): Promise<TurnResult> {
  const sessionID = await sessionFor(ctx, companionId);
  try {
    return await drain(ctx.brain.runTurn({ sessionID, text }, signal), (delta) => onDelta?.(delta.text));
  } catch (error) {
    if (signal?.aborted || !isSessionNotFound(error)) throw error;
    // The persisted session predates this OpenCode store. Drop it and retry
    // once with a fresh session; every later turn trusts the table again.
    ctx.db.deleteSession(companionId);
    const fresh = await sessionFor(ctx, companionId);
    return await drain(ctx.brain.runTurn({ sessionID: fresh, text }, signal), (delta) => onDelta?.(delta.text));
  }
}

export async function speculate(ctx: VoiceContext, event: EdgeSpeculate): Promise<void> {
  const state = ctx.terminal(event.terminal_id);
  if (state === undefined) return;
  // Every event invalidates earlier guesses, including ones still waiting for
  // a session; only the newest may start after the await.
  const seq = ++state.specSeq;
  const transcript = event.transcript.trim();
  if (state.busy || state.drawer === "story-reader" || transcript === "") return;
  const companion = ctx.db.getCompanion(state.companionId);
  if (companion === undefined) return;
  const sessionID = await sessionFor(ctx, state.companionId);
  if (state.specSeq !== seq || state.busy || ctx.closed()) return;
  state.speculation?.handle.abort();
  const capture = new DeltaCapture();
  const text = formatTurnPrompt(ctx, {
    text: transcript,
    companion,
    state,
    ...(state.reply !== undefined && ctx.now() <= state.reply.armedUntil
      ? { replyTo: state.reply.contact }
      : {}),
  });
  const handle = ctx.brain.startSpeculate({ sessionID, text }, (delta) => capture.push(delta));
  state.speculation = { transcript, stream: capture, handle };
  void handle.result.catch(() => undefined);
}

export async function commit(ctx: VoiceContext, event: EdgeCommit): Promise<void> {
  const state = ctx.terminal(event.terminal_id);
  if (state === undefined || ctx.closed() || state.busy) return;
  // A commit supersedes every speculation that has not started yet.
  state.specSeq++;
  const companion = ctx.db.getCompanion(state.companionId);
  if (companion === undefined) return;
  state.recording = false;
  ctx.notify();

  // Story reader handles spoken choices plus read-aloud / silent toggles.
  if (state.drawer === "story-reader") {
    if (state.story !== undefined && /\b(read aloud|read it to me|read this|read to me)\b/i.test(event.transcript)) {
      state.story.readAloud = true;
      await ctx.speakStoryPassage?.(state);
      return;
    }
    if (state.story !== undefined && /\b(read silently|silent mode|quiet mode|mute story)\b/i.test(event.transcript)) {
      state.story.readAloud = false;
      await ctx.edge.stopAudio(state.id).catch(() => undefined);
      return;
    }
    const advanced = await ctx.spokenStoryChoice(state, event.transcript);
    if (advanced) return;
    if (/\b(stop|menu|home)\b/i.test(event.transcript)) {
      if (state.story?.readAloud) {
        await ctx.edge.stopAudio(state.id).catch(() => undefined);
      }
      state.story = undefined;
      state.drawer = "";
      await ctx.renderHome(state, "idle");
    }
    return;
  }

  const transcript = event.transcript.trim();
  if (transcript === "" || /^\[silent\]$/i.test(transcript)) {
    await ctx.renderHome(state, "idle");
    ctx.notify();
    return;
  }

  // Zero-LLM local fast-path for unambiguous device, clock, and timer commands
  // when not replying to an armed Delta Chat message.
  const armedReply = state.reply !== undefined && ctx.now() <= state.reply.armedUntil;
  if (!armedReply) {
    const fast = matchFastPath(transcript);
    if (fast !== undefined) {
      const speculation = state.speculation;
      state.speculation = undefined;
      speculation?.handle.abort();
      let replyText = "";
      switch (fast.kind) {
        case "time":
          replyText = formatSpokenTime(ctx.now());
          break;
        case "date":
          replyText = formatSpokenDate(ctx.now());
          break;
        case "volume_delta": {
          const cur = ctx.db.getTerminalVolume(state.id);
          const next = Math.max(0, Math.min(100, cur + fast.delta));
          if (ctx.setVolume !== undefined) ctx.setVolume(state.id, next);
          else {
            ctx.db.setTerminalVolume(state.id, next);
            ctx.edge.volume(state.id, next);
          }
          replyText = `Volume ${next} percent.`;
          break;
        }
        case "volume_set": {
          if (ctx.setVolume !== undefined) ctx.setVolume(state.id, fast.level);
          else {
            ctx.db.setTerminalVolume(state.id, fast.level);
            ctx.edge.volume(state.id, fast.level);
          }
          replyText = `Volume ${fast.level} percent.`;
          break;
        }
        case "timers": {
          const timers = ctx.db
            .listTimers(companion.id)
            .map((row) => ({ label: row.label, fireAt: Date.parse(row.fireAt) }))
            .filter((row) => Number.isFinite(row.fireAt))
            .sort((a, b) => a.fireAt - b.fireAt);
          if (timers.length === 0) {
            replyText = "You have no active timers.";
          } else {
            const first = timers[0]!;
            const name = first.label === "" ? "Your timer" : `Your ${first.label} timer`;
            const extra = timers.length > 1 ? ` You also have ${timers.length - 1} more.` : "";
            replyText = `${name} has ${remainingLabel(first.fireAt - ctx.now())}.${extra}`;
          }
          break;
        }
        case "sleep":
          ctx.edge.power(state.id, 0);
          replyText = "Goodnight.";
          break;
        case "wake":
          ctx.edge.power(state.id, state.previousBrightness || 85);
          replyText = "I'm awake.";
          break;
        case "stop":
          await ctx.edge.stopAudio(state.id).catch(() => undefined);
          await ctx.renderHome(state, "idle");
          ctx.notify();
          return;
      }
      ctx.log(`turn.fastpath companion=${state.companionId} kind=${fast.kind}`);
      await speakPhrase(ctx, state.id, replyText);
      const ts = ctx.now();
      ctx.db.appendMessage({
        id: `turn:${state.id}:${ts}:user`,
        companionId: state.companionId,
        role: "user",
        sender: "Someone",
        text: transcript,
        source: "voice",
        channel: "in_person",
        cardTitle: "",
        tsMs: ts,
        peer: "",
      });
      ctx.db.appendMessage({
        id: `turn:${state.id}:${ts}:reply`,
        companionId: state.companionId,
        role: "assistant",
        sender: companion.name,
        text: replyText,
        source: "voice",
        channel: "in_person",
        cardTitle: "",
        tsMs: ts,
        peer: "",
      });
      return;
    }
  }
  const prompt = formatTurnPrompt(ctx, {
    text: transcript,
    companion,
    state,
    ...(state.reply !== undefined && ctx.now() <= state.reply.armedUntil
      ? { replyTo: state.reply.contact }
      : {}),
  });

  const controller = new AbortController();
  state.busy = true;
  state.turn = controller;
  ctx.notify();

  const speculation = state.speculation;
  state.speculation = undefined;
  const matching = speculation !== undefined && speculation.transcript === transcript;
  if (speculation !== undefined && !matching) speculation.handle.abort();

  let streamId = 0;
  let speech: SpeechStream | undefined;
  try {
    await ctx.renderHome(state, "thinking");
    if (controller.signal.aborted || ctx.closed()) {
      if (matching) speculation.handle.abort();
      return;
    }
    ctx.edge.chime(state.id, "think");

    const voiceId = companion.voice === "" ? DEFAULT_VOICE : companion.voice;
    streamId = ctx.nextStream();
    speech = new SpeechStream(ctx.edge, state.id, voiceId, streamId);
    let capture = matching ? speculation.stream : new DeltaCapture();
    state.audioStreamId = streamId;
    if (matching) speculation.handle.promote();
    // Both paths stream through the same sentence splitter: promotion flushes
    // the speculative text already produced, a fresh turn forwards live deltas.
    capture.commit(speech);

    let full = "";
    let turnResult: TurnResult | undefined;
    let usedSpeculation = false;
    const resetSpeech = async (): Promise<void> => {
      if (speech?.started) {
        await ctx.edge.stopAudio(state.id).catch(() => undefined);
      }
      streamId = ctx.nextStream();
      speech = new SpeechStream(ctx.edge, state.id, voiceId, streamId);
      capture = new DeltaCapture();
      state.audioStreamId = streamId;
      capture.commit(speech);
    };
    const freshTurn = async (): Promise<string> => {
      const result = await runTurn(ctx, state.companionId, prompt, (delta) => {
        if (!controller.signal.aborted) capture.push(delta);
      }, controller.signal);
      turnResult = result;
      return result.text;
    };
    try {
      if (matching) {
        let speculated = false;
        try {
          const result = await speculation.handle.result;
          turnResult = result;
          full = result.text;
          speculated = true;
          usedSpeculation = true;
        } catch (error) {
          if (!controller.signal.aborted) {
            // A failed speculation must not drop the turn: a stale binding
            // rebinds, any other failure just runs fresh once.
            if (isSessionNotFound(error)) ctx.db.deleteSession(state.companionId);
            else ctx.log(`turn: ${errMessage(error)}`);
            await resetSpeech();
            try {
              full = await freshTurn();
            } catch (retryError) {
              if (!controller.signal.aborted) ctx.log(`turn: ${errMessage(retryError)}`);
            }
          }
        }
        if (speculated && full.trim() === "" && !/\[silent\]/i.test(full) && !controller.signal.aborted) {
          ctx.log("turn: speculative reply was empty; running the turn again");
          usedSpeculation = false;
          await resetSpeech();
          try {
            full = await freshTurn();
          } catch (error) {
            if (!controller.signal.aborted) ctx.log(`turn: ${errMessage(error)}`);
          }
        }
      } else {
        full = await freshTurn();
      }
    } catch (error) {
      if (!controller.signal.aborted) ctx.log(`turn: ${errMessage(error)}`);
    }

    if (controller.signal.aborted || ctx.closed()) {
      if (speech.started) await ctx.edge.stopAudio(state.id).catch(() => undefined);
      if (state.audioStreamId === streamId) state.audioStreamId = undefined;
      return;
    }

    if (turnResult !== undefined) {
      ctx.log(
        `turn companion=${state.companionId} model=${turnResult.model.providerID}/${turnResult.model.id} speculated=${usedSpeculation} first_ms=${turnResult.llmFirstMs} total_ms=${turnResult.llmTotalMs}`,
      );
    }

    let spoken = sanitizeSpeech(full);
    if (spoken === "" && !/\[silent\]/i.test(full)) {
      // Never drop a spoken turn silently; say so instead of leaving it silent.
      ctx.log(`turn: empty reply for ${JSON.stringify(transcript)}`);
      full = NOT_CAUGHT_LINE;
      spoken = NOT_CAUGHT_LINE;
      capture.push(NOT_CAUGHT_LINE);
    }
    if (spoken !== "") {
      state.caption = spoken.slice(0, 120);
      state.speaking = true;
      ctx.notify();
    }
    await speech.end();
    if (controller.signal.aborted || ctx.closed()) {
      if (speech.started) await ctx.edge.stopAudio(state.id).catch(() => undefined);
      if (state.audioStreamId === streamId) state.audioStreamId = undefined;
      return;
    }
    ctx.db.appendMessage({
      id: `turn:${state.id}:${ctx.now()}:user`,
      companionId: state.companionId,
      role: "user",
      sender: "Someone",
      text: transcript,
      source: "voice",
      channel: "in_person",
      cardTitle: "",
      tsMs: ctx.now(),
      peer: "",
    });
    if (spoken === "") {
      if (state.audioStreamId === streamId) state.audioStreamId = undefined;
      state.speaking = false;
      await ctx.renderHome(state, "idle");
      ctx.notify();
      return;
    }

    ctx.db.appendMessage({
      id: `turn:${state.id}:${ctx.now()}:reply`,
      companionId: state.companionId,
      role: "assistant",
      sender: companion.name,
      text: full,
      source: "voice",
      channel: "in_person",
      cardTitle: "",
      tsMs: ctx.now(),
      peer: "",
    });
    // Only render "speaking" if playback.done has not already settled this stream.
    if (state.audioStreamId === streamId && state.speaking) {
      await ctx.renderHome(state, "speaking", state.caption);
    }

    if (state.reply !== undefined && ctx.now() <= state.reply.armedUntil) {
      await routeReply(ctx, state, full);
      state.reply = undefined;
    } else if (state.reply !== undefined && state.reply.announceStreamId === undefined && ctx.now() > state.reply.armedUntil) {
      state.reply = undefined;
    }
  } finally {
    if (state.turn === controller) {
      state.turn = undefined;
      state.busy = false;
      ctx.notify();
    }
  }
}

async function routeReply(ctx: VoiceContext, state: TerminalState, text: string): Promise<void> {
  const reply = state.reply;
  if (reply === undefined || ctx.dc === undefined) return;
  try {
    await ctx.dc.sendText(reply.accountId, reply.chatId, text);
    ctx.db.appendMessage({
      id: `dc:${reply.accountId}:${reply.chatId}:${ctx.now()}:reply`,
      companionId: state.companionId,
      role: "assistant",
      sender: ctx.db.getCompanion(state.companionId)?.name ?? "Companion",
      text,
      source: "deltachat",
      channel: "deltachat",
      cardTitle: "",
      tsMs: ctx.now(),
      peer: reply.peer,
    });
    ctx.notify();
  } catch (error) {
    ctx.log(`reply routing: ${errMessage(error)}`);
  }
}

export async function playbackDone(ctx: VoiceContext, event: EdgePlayback): Promise<void> {
  const state = ctx.terminal(event.terminal_id);
  if (state === undefined) return;
  // Identify has no playback stream; a stale stop event must not close the
  // song-identify screen. A replaced metronome/tune stream is likewise ignored.
  if (state.audio === "identify") return;
  if (state.audioStreamId !== undefined && event.stream_id !== state.audioStreamId) return;
  state.audio = undefined;
  state.audioStreamId = undefined;
  state.speaking = false;
  if (event.aborted) {
    state.busy = false;
    state.reply = undefined;
    await ctx.renderHome(state, "idle");
    ctx.notify();
    return;
  }
  if (state.reply !== undefined && state.reply.announceStreamId !== undefined && state.reply.announceStreamId === event.stream_id) {
    state.reply.announceStreamId = undefined;
    state.reply.armedUntil = ctx.now() + REPLY_CONTEXT_MS;
  } else if (state.reply !== undefined && state.reply.announceStreamId === undefined && ctx.now() > state.reply.armedUntil) {
    state.reply = undefined;
  }
  await ctx.renderHome(state, "idle");
  ctx.notify();
}

export async function cancel(ctx: VoiceContext, terminalId: string, reason: string): Promise<void> {
  const state = ctx.terminal(terminalId);
  if (state === undefined) return;
  state.specSeq++;
  state.speculation?.handle.abort(new Error(reason));
  state.speculation = undefined;
  // "speech" only aborts a mid-pause speculation when the speaker resumes;
  // keep the recording screen active until the utterance commits or ends.
  if (reason === "speech") return;
  state.turn?.abort();
  state.turn = undefined;
  state.busy = false;
  state.speaking = false;
  state.recording = false;
  state.audioStreamId = undefined;
  state.reply = undefined;
  await ctx.renderHome(state, "idle");
  ctx.notify();
}

function audioTerminal(ctx: VoiceContext, companionId: string): TerminalState {
  const state = ctx.onlineTerminals(companionId)[0];
  if (state === undefined) throw new Error("terminal is offline");
  return state;
}

export async function audioMetronome(
  ctx: VoiceContext,
  companionId: string,
  bpm: number,
  beats: number,
  durationS: number,
): Promise<Record<string, unknown>> {
  const state = audioTerminal(ctx, companionId);
  state.identifyAbort?.abort();
  state.identifyAbort = undefined;
  if (state.audio === "identify") await ctx.edge.captureStop(state.id).catch(() => undefined);
  await ctx.edge.stopAudio(state.id);
  const caption = `Metronome · ${bpm} BPM (${beats}/4)`;
  const pendingStreamId = -ctx.nextStream();
  state.audio = "metronome";
  state.audioStreamId = pendingStreamId;
  state.speaking = true;
  state.recording = false;
  state.drawer = "";
  state.story = undefined;
  await ctx.renderHome(state, "speaking", caption);
  const streamId = await ctx.edge.metronome(state.id, bpm, beats, durationS);
  if (state.audioStreamId === pendingStreamId) {
    state.audioStreamId = streamId;
  } else {
    await ctx.edge.stopAudio(state.id).catch(() => undefined);
  }
  ctx.notify();
  return { terminal_id: state.id, caption, bpm, beats, duration_s: durationS, stream_id: streamId };
}

export async function audioTune(
  ctx: VoiceContext,
  companionId: string,
  tempo: number,
  style: string,
  notes: TuneNote[],
  title?: string,
): Promise<Record<string, unknown>> {
  const state = audioTerminal(ctx, companionId);
  state.identifyAbort?.abort();
  state.identifyAbort = undefined;
  if (state.audio === "identify") await ctx.edge.captureStop(state.id).catch(() => undefined);
  await ctx.edge.stopAudio(state.id);
  const caption = title === undefined || title === "" ? `Tune · ${style}` : `Tune · ${title} (${style})`;
  const pendingStreamId = -ctx.nextStream();
  state.audio = "tune";
  state.audioStreamId = pendingStreamId;
  state.speaking = true;
  state.recording = false;
  state.drawer = "";
  state.story = undefined;
  await ctx.renderHome(state, "speaking", caption);
  const streamId = await ctx.edge.playTune(state.id, tempo, style, notes);
  if (state.audioStreamId === pendingStreamId) {
    state.audioStreamId = streamId;
  } else {
    await ctx.edge.stopAudio(state.id).catch(() => undefined);
  }
  ctx.notify();
  return { terminal_id: state.id, caption, tempo, style, notes: notes.length, stream_id: streamId };
}

export async function audioAmbient(
  ctx: VoiceContext,
  companionId: string,
  kind: string,
  durationS: number,
  sleepDim = false,
): Promise<Record<string, unknown>> {
  const state = audioTerminal(ctx, companionId);
  if (ctx.edge.ambient === undefined) throw new Error("ambient soundscapes are unavailable");
  state.identifyAbort?.abort();
  state.identifyAbort = undefined;
  if (state.audio === "identify") await ctx.edge.captureStop(state.id).catch(() => undefined);
  await ctx.edge.stopAudio(state.id);
  const label = kind.charAt(0).toUpperCase() + kind.slice(1);
  const mins = Math.max(1, Math.round(durationS / 60));
  const caption = durationS >= 60 ? `${label} · ${mins}m` : `${label} · ${durationS}s`;
  const pendingStreamId = -ctx.nextStream();
  state.audio = "ambient";
  state.audioStreamId = pendingStreamId;
  state.speaking = true;
  state.recording = false;
  state.drawer = "";
  state.story = undefined;
  await ctx.renderHome(state, "speaking", caption);
  const streamId = await ctx.edge.ambient(state.id, kind, durationS);
  if (state.audioStreamId === pendingStreamId) {
    state.audioStreamId = streamId;
    if (sleepDim) ctx.edge.power(state.id, 0);
  } else {
    await ctx.edge.stopAudio(state.id).catch(() => undefined);
  }
  ctx.notify();
  return { terminal_id: state.id, caption, kind, duration_s: durationS, sleep_dim: sleepDim, stream_id: streamId };
}

/** Speak an announcement across all online rooms with the intercom chime. */
export async function broadcast(
  ctx: VoiceContext,
  text: string,
): Promise<{ count: number; companions: string[] }> {
  const clean = sanitizeSpeech(text);
  if (clean === "") return { count: 0, companions: [] };
  const delivered: string[] = [];
  const seen = new Set<string>();
  for (const state of ctx.onlineTerminals()) {
    if (seen.has(state.id)) continue;
    seen.add(state.id);
    ctx.edge.chime(state.id, "intercom");
    await speakPhrase(ctx, state.id, clean);
    delivered.push(state.companionId);
  }
  return { count: delivered.length, companions: delivered };
}

/** Relay a recorded 16 kHz WAV directly to one companion or all other online boards. */
export async function relayWav(
  ctx: VoiceContext,
  fromCompanionId: string,
  wavPath: string,
  to?: string,
): Promise<{ count: number; terminals: string[] }> {
  if (ctx.edge.playWav === undefined) throw new Error("intercom relay is unavailable");
  const target = to?.trim().toLowerCase();
  const recipients = target !== undefined && target !== "" && target !== "all"
    ? ctx.onlineTerminals(target)
    : ctx.onlineTerminals().filter((state) => state.companionId !== fromCompanionId.toLowerCase());
  const delivered: string[] = [];
  for (const state of recipients) {
    await ctx.edge.stopAudio(state.id).catch(() => undefined);
    const streamId = await ctx.edge.playWav(state.id, wavPath, "intercom");
    state.audio = "intercom";
    state.audioStreamId = streamId;
    state.speaking = true;
    await ctx.renderHome(state, "speaking", "Intercom");
    delivered.push(state.id);
  }
  if (delivered.length > 0) ctx.notify();
  return { count: delivered.length, terminals: delivered };
}

export async function audioIdentify(
  ctx: VoiceContext,
  companionId: string,
  seconds: number,
): Promise<SongMatch & Record<string, unknown>> {
  const state = audioTerminal(ctx, companionId);
  if (ctx.identifySong === undefined) throw new Error("song recognition is unavailable");
  const dir = mkdtempSync(join(tmpdir(), "lark-song-"));
  const wav = join(dir, "capture.wav");
  const controller = new AbortController();
  state.identifyAbort?.abort();
  state.identifyAbort = controller;
  try {
    await ctx.edge.stopAudio(state.id);
    if (controller.signal.aborted || ctx.closed()) throw new Error("song recognition cancelled");
    state.audio = "identify";
    state.audioStreamId = undefined;
    state.speaking = false;
    state.recording = false;
    state.drawer = "";
    state.story = undefined;
    // Identify is an audio capture, so a Stop tap cancels it; it is not a
    // voice turn and has no recording UI.
    await ctx.renderHome(state, "speaking", "Listening to music...");
    if (controller.signal.aborted || ctx.closed()) throw new Error("song recognition cancelled");
    let cleanupCapture: () => void = () => undefined;
    const captured = new Promise<EdgeCaptureDone>((resolve, reject) => {
      let off: () => void = () => undefined;
      const onAbort = (): void => {
        cleanupCapture();
        reject(new Error("song recognition cancelled"));
      };
      const timer = setTimeout(() => {
        cleanupCapture();
        reject(new Error("music capture timed out"));
      }, (seconds + 8) * 1000);
      cleanupCapture = () => {
        clearTimeout(timer);
        off();
        controller.signal.removeEventListener("abort", onAbort);
      };
      controller.signal.addEventListener("abort", onAbort, { once: true });
      off = ctx.edge.on("capture.done", (event) => {
        if (event.terminal_id !== state.id || event.path !== wav) return;
        cleanupCapture();
        resolve(event);
      });
    });
    void captured.catch(() => undefined);
    try {
      await ctx.edge.captureStart(state.id, wav, seconds);
    } catch (error) {
      cleanupCapture();
      throw error;
    }
    const done = await captured;
    if (done.error !== undefined && done.error !== "") throw new Error(done.error);
    if (controller.signal.aborted || ctx.closed()) throw new Error("song recognition cancelled");
    return { ...(await ctx.identifySong(wav)), terminal_id: state.id, seconds };
  } finally {
    if (state.identifyAbort === controller) {
      state.identifyAbort = undefined;
      if (state.audio === "identify") {
        state.audio = undefined;
        state.audioStreamId = undefined;
        if (!ctx.closed()) await ctx.renderHome(state, "idle", "").catch(() => undefined);
      }
    }
    rmSync(dir, { recursive: true, force: true });
    ctx.notify();
  }
}

export async function audioStop(ctx: VoiceContext, companionId: string): Promise<Record<string, unknown>> {
  const state = audioTerminal(ctx, companionId);
  const stopped = state.audio !== undefined;
  state.identifyAbort?.abort();
  state.identifyAbort = undefined;
  if (state.audio === "identify") await ctx.edge.captureStop(state.id).catch(() => undefined);
  state.audio = undefined;
  state.audioStreamId = undefined;
  state.recording = false;
  state.speaking = false;
  await ctx.edge.stopAudio(state.id);
  await ctx.renderHome(state, "idle", "");
  ctx.notify();
  return { terminal_id: state.id, stopped };
}

export async function sayNow(ctx: VoiceContext, companionId: string, text: string): Promise<boolean> {
  const state = ctx.onlineTerminals(companionId)[0];
  if (state === undefined) return false;
  await speakPhrase(ctx, state.id, text);
  return true;
}

/** A wake-agent timer runs a model turn; speech failure falls back to its line. */
export async function wakeTimer(ctx: VoiceContext, timer: Timer): Promise<void> {
  const state = ctx.onlineTerminals(timer.companionId)[0];
  if (state === undefined) return;
  const companion = ctx.db.getCompanion(timer.companionId);
  if (companion === undefined) return;
  const fallback = timer.say.trim() === "" ? timer.label : timer.say;
  let reply = "";
  try {
    const event = `timer "${stateValue(timer.label)}" fired${timer.say === "" ? "" : `: ${stateValue(timer.say)}`}`;
    const result = await runTurn(ctx, timer.companionId, formatTurnPrompt(ctx, { text: "", companion, state, event }));
    reply = sanitizeSpeech(result.text);
  } catch (error) {
    ctx.log(`timer turn: ${errMessage(error)}`);
  }
  await speakPhrase(ctx, state.id, reply === "" ? fallback : reply);
}

export async function speakPhrase(
  ctx: VoiceContext,
  terminalId: string,
  text: string,
  explicitStreamId?: number,
): Promise<number | undefined> {
  const state = ctx.terminal(terminalId);
  if (state === undefined) return undefined;
  const companion = ctx.db.getCompanion(state.companionId);
  const streamId = explicitStreamId ?? ctx.nextStream();
  const stream = new SpeechStream(
    ctx.edge,
    terminalId,
    companion?.voice === "" ? DEFAULT_VOICE : companion?.voice ?? DEFAULT_VOICE,
    streamId,
  );
  state.audioStreamId = streamId;
  state.speaking = true;
  state.caption = sanitizeSpeech(text).slice(0, 120);
  ctx.notify();
  stream.push(text);
  await stream.end();
  if (state.audioStreamId === streamId && state.speaking) {
    await ctx.renderHome(state, "speaking", state.caption);
  }
  return streamId;
}

export async function notifyDcTurn(
  ctx: VoiceContext,
  turn: DcPeerTurn & { accountId?: number; chatId?: number },
): Promise<string | undefined> {
  const companion = ctx.db.getCompanion(turn.companionId);
  if (companion === undefined) return undefined;
  const state = ctx.onlineTerminals(turn.companionId)[0];
  if (state !== undefined && !turn.private) {
    const streamId = ctx.nextStream();
    if (turn.accountId !== undefined && turn.chatId !== undefined) {
      state.reply = {
        accountId: turn.accountId,
        chatId: turn.chatId,
        contact: turn.sender,
        peer: turn.peer,
        armedUntil: 0,
        announceStreamId: streamId,
      };
    }
    await speakPhrase(ctx, state.id, `Message from ${turn.sender}: ${turn.text}`, streamId);
  }
  const kind = turn.private ? "private" : "public";
  const prompt = formatTurnPrompt(ctx, {
    text: turn.text,
    companion,
    ...(state === undefined ? {} : { state }),
    speaker: `${turn.sender} via Delta Chat (${kind})`,
  });
  try {
    const result = await runTurn(ctx, turn.companionId, prompt);
    return sanitizeSpeech(result.text);
  } catch (error) {
    ctx.log(`dc turn: ${errMessage(error)}`);
    return undefined;
  }
}
