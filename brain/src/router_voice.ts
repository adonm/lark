// Voice turns: sessions, speculation, speech playback, zero-LLM intercom, and
// procedural audio. Everything here mutates the terminal state passed in; the
// router owns lifecycle and screens.
import type {
  AmbientSpec,
  PlaybackDoneEvent,
  TuneNote,
  TurnCommitEvent,
  TurnSpeculateEvent,
} from "./edge/types.ts";
import type { Companion, LarkDb } from "./db.ts";
import type { DcPeerTurn } from "./deltachat.ts";
import type { TurnBrain } from "./router.ts";
import {
  NOT_CAUGHT_LINE,
  capabilitiesOf,
  clearSpeculation,
  formatRemaining,
  sortedActiveTimers,
  transitionMode,
  type BaseRouterContext,
  type LiveStatus,
  type TerminalState,
} from "./router_internal.ts";
import { DEFAULT_VOICE } from "./router_ui.ts";
import type { TurnResult } from "./opencode.ts";
import type { Timer } from "./timers.ts";
import { DeltaCapture, SpeechStream, sanitizeSpeech } from "./speech.ts";
import { formatSpokenDate, formatSpokenTime, matchFastPath } from "./fast_path.ts";
import { clockParts, drain, errMessage } from "./util.ts";

export const REPLY_CONTEXT_MS = 60_000;

export interface VoiceContext extends BaseRouterContext {
  brain: TurnBrain;
  terminal: (terminalId: string) => TerminalState | undefined;
  onlineTerminals: (companionId?: string) => TerminalState[];
  closed: () => boolean;
  renderHome: (state: TerminalState, status: LiveStatus, caption?: string) => Promise<void>;
  activatePendingCustom?: (state: TerminalState) => void;
  setVolume?: (terminalId: string, level: number) => void;
  nextStream: () => number;
}

export interface IntercomRequest {
  fromLabel: string;
  fromCompanionId?: string;
  target: string;
  message: string;
}

export interface IntercomResult {
  count: number;
  companions: string[];
  terminals: string[];
  targetLabel: string;
  matched: boolean;
}

export interface TargetResolveOptions {
  excludeCompanionId?: string;
  onlineCompanionIds?: ReadonlySet<string>;
}

function normalizeTargetName(raw: string): string {
  return raw.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

function pickBestCompanion(
  matches: readonly Companion[],
  options?: TargetResolveOptions,
): Companion | undefined {
  if (matches.length === 0) return undefined;
  if (matches.length === 1) return matches[0];
  let candidates = [...matches];
  if (options?.excludeCompanionId !== undefined) {
    const excluded = options.excludeCompanionId.toLowerCase();
    const nonSelf = candidates.filter((c) => c.id.toLowerCase() !== excluded);
    if (nonSelf.length === 1) return nonSelf[0];
    if (nonSelf.length > 1) candidates = nonSelf;
  }
  if (options?.onlineCompanionIds !== undefined) {
    const online = candidates.filter((c) => options.onlineCompanionIds!.has(c.id));
    if (online.length === 1) return online[0];
    if (online.length > 1) candidates = online;
  }
  return undefined;
}

/**
 * Resolve a companion by ID, display name, or primary user (owner) name
 * (case-insensitive, Unicode-aware, multi-word safe). Falls back to an
 * unambiguous first-name match on `ownerName`, preferring non-self and online
 * companions when preferences are provided.
 */
export function resolveCompanionTarget(
  db: Pick<LarkDb, "listCompanions">,
  raw: string,
  options?: TargetResolveOptions,
): Companion | undefined {
  const query = normalizeTargetName(raw);
  if (query === "") return undefined;
  const all = db.listCompanions();
  const byId = all.find((c) => c.id.toLowerCase() === query);
  if (byId !== undefined) return byId;
  const byName = all.filter((c) => normalizeTargetName(c.name) === query);
  if (byName.length > 0) {
    const picked = pickBestCompanion(byName, options);
    if (picked !== undefined) return picked;
  }
  const byOwner = all.filter((c) => c.ownerName.trim() !== "" && normalizeTargetName(c.ownerName) === query);
  if (byOwner.length > 0) {
    const picked = pickBestCompanion(byOwner, options);
    if (picked !== undefined) return picked;
  }
  const firstWordMatches = all.filter((c) => {
    const first = normalizeTargetName(c.ownerName).split(" ")[0] ?? "";
    return first !== "" && first === query;
  });
  return pickBestCompanion(firstWordMatches, options);
}

function canSpeculate(state: TerminalState): boolean {
  return (
    state.mode.kind === "idle" ||
    (state.mode.kind === "recording" && state.mode.intercomTarget === undefined)
  );
}

function isTurnActive(state: TerminalState): boolean {
  return (
    state.mode.kind === "thinking" ||
    (state.mode.kind === "speaking" && state.mode.turn !== undefined)
  );
}

function knownIntercomTargets(db: Pick<LarkDb, "listCompanions">): string[] {
  const targets: string[] = [];
  for (const c of db.listCompanions()) {
    targets.push(c.id);
    const name = c.name.trim();
    if (name !== "") targets.push(name);
    const owner = c.ownerName.trim();
    if (owner !== "") {
      targets.push(owner);
      const first = owner.split(/\s+/)[0] ?? "";
      if (first !== "" && first !== owner) targets.push(first);
    }
  }
  return targets;
}

function recordMessage(
  ctx: Pick<VoiceContext, "db" | "now">,
  msg: {
    id: string;
    companionId: string;
    role: "user" | "assistant";
    sender: string;
    text: string;
    channel?: "in_person" | "deltachat";
    source?: string;
    cardTitle?: string;
    tsMs?: number;
    peer?: string;
  },
): void {
  const channel = msg.channel ?? "in_person";
  ctx.db.appendMessage({
    id: msg.id,
    companionId: msg.companionId,
    role: msg.role,
    sender: msg.sender,
    text: msg.text,
    source: msg.source ?? (channel === "deltachat" ? "deltachat" : "voice"),
    channel,
    cardTitle: msg.cardTitle ?? "",
    tsMs: msg.tsMs ?? ctx.now(),
    peer: msg.peer ?? "",
  });
}

function isSessionNotFound(error: unknown): boolean {
  return /session not found/i.test(errMessage(error));
}

/** Keep values inside the single-line `[state: ...]` footer. */
function stateValue(value: string): string {
  return value.replace(/]/g, ")").replace(/\s+/g, " ").trim();
}

function timerSummary(ctx: Pick<VoiceContext, "db" | "now">, companionId: string): string {
  const timers = sortedActiveTimers(ctx.db, companionId);
  if (timers.length === 0) return "none";
  const shown = timers
    .slice(0, 3)
    .map((row) => `"${stateValue(row.label === "" ? "timer" : row.label)}" ${formatRemaining(row.fireAt - ctx.now())} left`);
  const more = timers.length > 3 ? ` +${timers.length - 3} more` : "";
  return `${timers.length} active: ${shown.join(", ")}${more}`;
}

export function terminalSummaryParts(ctx: Pick<VoiceContext, "db">, state: TerminalState | undefined): string[] {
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
  } else if (battery !== undefined && battery >= 0) {
    parts.push(`battery: ${battery}%${state.telemetry?.charging ? " charging" : ""}`);
  }
  if (state.sensors?.env_valid) {
    const env: string[] = [];
    if (state.sensors.temp_c !== undefined) env.push(`temp=${state.sensors.temp_c.toFixed(1)}C`);
    if (state.sensors.humidity_pct !== undefined) env.push(`${Math.round(state.sensors.humidity_pct)}%RH`);
    if (env.length > 0) parts.push(env.join(" "));
  }
  if (state.sensors?.muted) parts.push("MIC MUTED");
  if (capabilitiesOf(state).led) parts.push("led");
  return parts;
}

export interface TurnPrompt {
  /** Raw user text; the header and state footer are added around it. */
  text: string;
  companion: Companion;
  /** Live terminal whose volume and battery belong to this turn. */
  state?: TerminalState;
  /** Header after "Speaker: "; defaults to the primary user or unknown in-person speaker. */
  speaker?: string;
  /** Timer event header; takes precedence over speaker. */
  event?: string;
  /** Armed Delta Chat contact an in-person turn replies to. */
  replyTo?: string;
}

function memoryIndexSummary(rows: readonly { key: string }[], limit: number): string | undefined {
  if (rows.length === 0) return undefined;
  const shown = rows.slice(0, limit).map((row) => stateValue(row.key));
  const more = rows.length > limit ? ` +${rows.length - limit} more` : "";
  return `${shown.join(", ")}${more}`;
}

/** The live `[state: ...]` prompt footer for a companion and optional terminal. */
export function formatStateFooter(
  ctx: Pick<VoiceContext, "db" | "now">,
  companion: Companion,
  state?: TerminalState,
): string {
  const clock = clockParts(ctx.now());
  const owner = companion.ownerName.trim();
  const parts = [
    `now: ${clock.weekdayShort} ${clock.date} ${clock.time} (${clock.timezone})`,
    `form: ${stateValue(companion.form === "" ? "none" : companion.form)}`,
    `voice: ${stateValue(companion.voice === "" ? DEFAULT_VOICE : companion.voice)}`,
  ];
  if (owner !== "") parts.push(`owner: ${stateValue(owner)}`);
  if (!companion.configured) parts.push("setup: pending");
  parts.push(...terminalSummaryParts(ctx, state));
  parts.push(`timers: ${timerSummary(ctx, companion.id)}`);
  const familyKeys = memoryIndexSummary(ctx.db.listMemory("shared"), 12);
  if (familyKeys !== undefined) parts.push(`family: ${familyKeys}`);
  const personalKeys = memoryIndexSummary(ctx.db.listMemory(`companion:${companion.id}`), 8);
  if (personalKeys !== undefined) parts.push(`mem: ${personalKeys}`);
  return `[state: ${parts.join(" · ")}]`;
}

/** The `Speaker:`/`Event:` header, raw text, and live `[state: ...]` footer. */
export function formatTurnPrompt(ctx: Pick<VoiceContext, "db" | "now">, turn: TurnPrompt): string {
  const owner = turn.companion.ownerName.trim();
  let header: string;
  if (turn.event !== undefined) {
    header = `Event: ${turn.event}`;
  } else {
    const reply = turn.replyTo === undefined ? "" : `, replying to ${turn.replyTo} (Delta Chat)`;
    const defaultSpeaker =
      owner !== "" ? `in person (likely ${stateValue(owner)}, your primary user)` : "in person (name unknown)";
    header = `Speaker: ${turn.speaker ?? defaultSpeaker}${reply}`;
  }
  return `${header}\n${turn.text}\n${formatStateFooter(ctx, turn.companion, turn.state)}`;
}

async function sessionFor(ctx: VoiceContext, companionId: string): Promise<string> {
  // The sessions table is authoritative. A stale id from an old OpenCode
  // store is only discovered when prompt fails, then runTurn rebinds.
  const stored = ctx.db.getSession(companionId);
  if (stored !== undefined) return stored.sessionId;
  const companion = ctx.db.getCompanion(companionId);
  if (companion === undefined) return Promise.reject(new Error(`companion ${companionId} not found`));
  return ctx.brain.createSession({
    id: companion.id,
    name: companion.name,
    personality: companion.personality,
    ownerName: companion.ownerName,
  });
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

/**
 * Zero-LLM Phonon-TTS intercom delivery. Speaks `"${fromLabel} says: ${message}"`
 * on each target terminal in the target companion's voice preceded by the
 * intercom chime. Never invokes OpenCode.
 */
export async function deliverIntercom(
  ctx: VoiceContext,
  req: IntercomRequest,
): Promise<IntercomResult> {
  const clean = sanitizeSpeech(req.message);
  const rawTarget = req.target.trim();
  const lowerTarget = rawTarget.toLowerCase();
  const isAll = lowerTarget === "all" || lowerTarget === "everyone" || lowerTarget === "all rooms";

  if (clean === "") {
    return { count: 0, companions: [], terminals: [], targetLabel: isAll ? "all rooms" : rawTarget, matched: isAll };
  }

  let recipients: TerminalState[];
  let targetLabel: string;
  if (isAll) {
    targetLabel = "all rooms";
    const fromId = req.fromCompanionId?.toLowerCase();
    recipients = ctx.onlineTerminals().filter((state) => fromId === undefined || state.companionId !== fromId);
  } else {
    const onlineCompanionIds = new Set(ctx.onlineTerminals().map((state) => state.companionId));
    const dest = resolveCompanionTarget(ctx.db, rawTarget, {
      ...(req.fromCompanionId === undefined ? {} : { excludeCompanionId: req.fromCompanionId }),
      onlineCompanionIds,
    });
    if (dest === undefined) {
      return { count: 0, companions: [], terminals: [], targetLabel: rawTarget, matched: false };
    }
    targetLabel = dest.ownerName.trim() !== "" ? dest.ownerName.trim() : dest.name;
    recipients = ctx.onlineTerminals(dest.id);
  }

  const fromLabel = req.fromLabel.trim();
  const spoken = fromLabel === "" ? clean : `${fromLabel} says: ${clean}`;
  const caption = fromLabel === "" ? "Intercom" : `From ${fromLabel}`;
  const seenTerminals = new Set<string>();
  const deliveredTerminals: string[] = [];
  const deliveredCompanions: string[] = [];
  const seenCompanions = new Set<string>();

  for (const state of recipients) {
    if (seenTerminals.has(state.id)) continue;
    seenTerminals.add(state.id);
    if (state.mode.kind === "recording") continue;

    const targetCompanion = ctx.db.getCompanion(state.companionId);
    const voiceId = targetCompanion?.voice === "" ? DEFAULT_VOICE : targetCompanion?.voice ?? DEFAULT_VOICE;
    const streamId = ctx.nextStream();

    const wasSpeaking = state.mode.kind === "speaking";
    transitionMode(ctx, state, { kind: "speaking", streamId, audio: "intercom", caption });
    if (!wasSpeaking) ctx.edge.stopAudio(state.id);
    const stream = new SpeechStream(ctx.edge, state.id, voiceId, streamId);
    ctx.notify();

    stream.push(spoken);
    await stream.end();
    if (state.mode.kind === "speaking" && state.mode.streamId === streamId) {
      ctx.edge.chime(state.id, "intercom");
      await ctx.renderHome(state, "speaking", state.mode.caption);
    }

    const ts = ctx.now();
    recordMessage(ctx, {
      id: `intercom:${state.id}:${ts}:${streamId}`,
      companionId: state.companionId,
      role: "user",
      sender: fromLabel === "" ? "Intercom" : fromLabel,
      text: clean,
      channel: "in_person",
      source: "intercom",
      cardTitle: "Intercom",
      tsMs: ts,
    });

    deliveredTerminals.push(state.id);
    if (!seenCompanions.has(state.companionId)) {
      seenCompanions.add(state.companionId);
      deliveredCompanions.push(state.companionId);
    }
  }

  if (deliveredTerminals.length > 0) ctx.notify();
  ctx.log(`intercom from=${fromLabel || "system"} target=${rawTarget} delivered=${deliveredTerminals.length}`);
  return {
    count: deliveredTerminals.length,
    companions: deliveredCompanions,
    terminals: deliveredTerminals,
    targetLabel,
    matched: true,
  };
}

export async function speculate(ctx: VoiceContext, event: TurnSpeculateEvent): Promise<void> {
  const state = ctx.terminal(event.terminal_id);
  if (state === undefined) return;
  // Every event invalidates earlier guesses, including ones still waiting for
  // a session; only the newest may start after the await.
  const seq = ++state.specSeq;
  const transcript = event.transcript.trim();
  if (!canSpeculate(state) || transcript === "") return;
  const companion = ctx.db.getCompanion(state.companionId);
  if (companion === undefined) return;
  const sessionID = await sessionFor(ctx, state.companionId);
  if (state.specSeq !== seq || !canSpeculate(state) || ctx.closed()) return;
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

async function finishIntercomTurn(
  ctx: VoiceContext,
  state: TerminalState,
  companion: Companion,
  target: string,
  message: string,
): Promise<void> {
  const fromLabel = companion.ownerName.trim() !== "" ? companion.ownerName.trim() : companion.name;
  const result = await deliverIntercom(ctx, {
    fromLabel,
    fromCompanionId: companion.id,
    target,
    message,
  });
  const label = target === "all" ? "all rooms" : result.targetLabel;
  const confirmation =
    result.count > 0
      ? `Sent to ${label}.`
      : target === "all"
        ? "No other rooms are online right now."
        : `${label} isn't online right now.`;
  await speakPhrase(ctx, state.id, confirmation);
  const userTs = ctx.now();
  const sender = companion.ownerName.trim() || "Someone";
  recordMessage(ctx, {
    id: `turn:${state.id}:${userTs}:user`,
    companionId: state.companionId,
    role: "user",
    sender,
    text: `[Intercom to ${label}] ${message}`,
    source: "intercom",
    cardTitle: "Intercom",
    tsMs: userTs,
  });
  const replyTs = Math.max(ctx.now(), userTs + 1);
  recordMessage(ctx, {
    id: `turn:${state.id}:${replyTs}:reply`,
    companionId: state.companionId,
    role: "assistant",
    sender: companion.name,
    text: confirmation,
    source: "intercom",
    cardTitle: "Intercom",
    tsMs: replyTs,
  });
}

export async function commit(ctx: VoiceContext, event: TurnCommitEvent): Promise<void> {
  const state = ctx.terminal(event.terminal_id);
  if (state === undefined || ctx.closed() || isTurnActive(state)) return;
  // A commit supersedes every speculation that has not started yet.
  state.specSeq++;
  const companion = ctx.db.getCompanion(state.companionId);
  if (companion === undefined) return;

  const intercomTarget =
    state.mode.kind === "recording" ? state.mode.intercomTarget : undefined;
  const transcript = event.transcript.trim();

  // Entry 1: 1-tap Screen Intercom — skip OpenCode completely.
  if (intercomTarget !== undefined) {
    transitionMode(ctx, state, { kind: "idle" }, "rec_ended");
    ctx.notify();
    if (transcript === "" || /^\[silent\]$/i.test(transcript)) {
      await ctx.renderHome(state, "idle");
      ctx.notify();
      return;
    }
    await finishIntercomTurn(ctx, state, companion, intercomTarget, transcript);
    return;
  }

  if (transcript === "" || /^\[silent\]$/i.test(transcript)) {
    transitionMode(ctx, state, { kind: "idle" }, "rec_ended");
    await ctx.renderHome(state, "idle");
    ctx.notify();
    return;
  }

  const sender = companion.ownerName.trim() || "Someone";

  // Zero-LLM local fast-path for unambiguous device, clock, timer, and
  // intercom commands when not replying to an armed Delta Chat message.
  const armedReply = state.reply !== undefined && ctx.now() <= state.reply.armedUntil;
  if (!armedReply) {
    let fast = matchFastPath(transcript, { intercomTargets: knownIntercomTargets(ctx.db) });
    if (fast !== undefined && fast.kind === "intercom" && fast.target !== "all") {
      const onlineCompanionIds = new Set(ctx.onlineTerminals().map((t) => t.companionId));
      const resolved = resolveCompanionTarget(ctx.db, fast.target, {
        excludeCompanionId: companion.id,
        onlineCompanionIds,
      });
      if (resolved === undefined || resolved.id === companion.id) {
        // Unknown target or self-reference: pass through to OpenCode.
        fast = undefined;
      } else {
        fast = { kind: "intercom", target: resolved.id, message: fast.message };
      }
    }
    if (fast !== undefined) {
      const wasSpeaking = state.mode.kind === "speaking";
      transitionMode(ctx, state, { kind: "idle" }, "rec_ended");
      ctx.notify();
      if (fast.kind === "intercom") {
        ctx.log(`turn.fastpath companion=${state.companionId} kind=intercom target=${fast.target}`);
        await finishIntercomTurn(ctx, state, companion, fast.target, fast.message);
        return;
      }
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
          const timers = sortedActiveTimers(ctx.db, companion.id);
          if (timers.length === 0) {
            replyText = "You have no active timers.";
          } else {
            const first = timers[0]!;
            const name = first.label === "" ? "Your timer" : `Your ${first.label} timer`;
            const extra = timers.length > 1 ? ` You also have ${timers.length - 1} more.` : "";
            replyText = `${name} has ${formatRemaining(first.fireAt - ctx.now())} left.${extra}`;
          }
          break;
        }
        case "sleep":
          ctx.log(`turn.fastpath companion=${state.companionId} kind=sleep`);
          ctx.edge.chime(state.id, "cancel");
          ctx.edge.power(state.id, 0);
          ctx.notify();
          return;
        case "wake":
          ctx.edge.power(state.id, state.previousBrightness || 85);
          replyText = "I'm awake.";
          break;
        case "stop":
          if (!wasSpeaking) ctx.edge.stopAudio(state.id);
          await ctx.renderHome(state, "idle");
          ctx.notify();
          return;
      }
      ctx.log(`turn.fastpath companion=${state.companionId} kind=${fast.kind}`);
      await speakPhrase(ctx, state.id, replyText);
      const userTs = ctx.now();
      const replyTs = Math.max(ctx.now(), userTs + 1);
      recordMessage(ctx, { id: `turn:${state.id}:${userTs}:user`, companionId: state.companionId, role: "user", sender, text: transcript, tsMs: userTs });
      recordMessage(ctx, { id: `turn:${state.id}:${replyTs}:reply`, companionId: state.companionId, role: "assistant", sender: companion.name, text: replyText, tsMs: replyTs });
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

  const speculation = state.speculation;
  delete state.speculation;
  const matching = speculation !== undefined && speculation.transcript === transcript;
  if (speculation !== undefined && !matching) speculation.handle.abort();

  const controller = new AbortController();
  transitionMode(ctx, state, { kind: "thinking", turn: controller }, "rec_ended");
  ctx.notify();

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
    if (state.mode.kind === "thinking" && state.mode.turn === controller) {
      state.mode = { kind: "thinking", turn: controller, streamId };
    }
    if (matching) speculation.handle.promote();
    // Both paths stream through the same sentence splitter: promotion flushes
    // the speculative text already produced, a fresh turn forwards live deltas.
    capture.commit(speech);

    let full = "";
    let turnResult: TurnResult | undefined;
    let usedSpeculation = false;
    const resetSpeech = (): void => {
      if (speech?.started) ctx.edge.stopAudio(state.id);
      streamId = ctx.nextStream();
      speech = new SpeechStream(ctx.edge, state.id, voiceId, streamId);
      capture = new DeltaCapture();
      if (state.mode.kind === "thinking" && state.mode.turn === controller) {
        state.mode = { kind: "thinking", turn: controller, streamId };
      }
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
            resetSpeech();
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
          resetSpeech();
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
      if (speech.started && state.mode.kind !== "speaking") ctx.edge.stopAudio(state.id);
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
    const caption = spoken.slice(0, 120);
    if (spoken !== "" && state.mode.kind === "thinking" && state.mode.turn === controller) {
      transitionMode(
        ctx,
        state,
        { kind: "speaking", streamId, caption, turn: controller },
        "turn_complete",
      );
      ctx.notify();
    }
    await speech.end();
    if (controller.signal.aborted || ctx.closed()) {
      if (speech.started && state.mode.kind !== "speaking") ctx.edge.stopAudio(state.id);
      return;
    }
    const userTs = ctx.now();
    recordMessage(ctx, {
      id: `turn:${state.id}:${userTs}:user`,
      companionId: state.companionId,
      role: "user",
      sender,
      text: transcript,
      tsMs: userTs,
    });
    if (spoken === "") {
      if (state.mode.kind === "thinking" && state.mode.turn === controller) {
        if (state.pendingCustom !== undefined && ctx.activatePendingCustom !== undefined) {
          ctx.activatePendingCustom(state);
          return;
        }
        transitionMode(ctx, state, { kind: "idle" }, "turn_complete");
      }
      await ctx.renderHome(state, "idle");
      ctx.notify();
      return;
    }

    const replyTs = Math.max(ctx.now(), userTs + 1);
    recordMessage(ctx, {
      id: `turn:${state.id}:${replyTs}:reply`,
      companionId: state.companionId,
      role: "assistant",
      sender: companion.name,
      text: full,
      tsMs: replyTs,
    });
    // Only render "speaking" if playback.done has not already settled this stream
    // and the turn has not rendered an active custom display card/canvas.
    if (state.mode.kind === "speaking" && state.mode.streamId === streamId && state.pendingCustom === undefined) {
      await ctx.renderHome(state, "speaking", state.mode.caption);
    }

    if (state.reply !== undefined && ctx.now() <= state.reply.armedUntil) {
      await routeReply(ctx, state, full);
      delete state.reply;
    } else if (state.reply !== undefined && state.reply.announceStreamId === undefined && ctx.now() > state.reply.armedUntil) {
      delete state.reply;
    }
  } finally {
    if (state.mode.kind === "speaking" && state.mode.turn === controller) {
      transitionMode(
        ctx,
        state,
        {
          kind: "speaking",
          streamId: state.mode.streamId,
          ...(state.mode.audio === undefined ? {} : { audio: state.mode.audio }),
          caption: state.mode.caption,
        },
        "turn_complete",
      );
      ctx.notify();
    } else if (state.mode.kind === "thinking" && state.mode.turn === controller) {
      if (!controller.signal.aborted && state.pendingCustom !== undefined && ctx.activatePendingCustom !== undefined) {
        ctx.activatePendingCustom(state);
      } else {
        transitionMode(ctx, state, { kind: "idle" }, "turn_complete");
        if (!ctx.closed()) await ctx.renderHome(state, "idle");
        ctx.notify();
      }
    }
  }
}

async function routeReply(ctx: VoiceContext, state: TerminalState, text: string): Promise<void> {
  const reply = state.reply;
  if (reply === undefined || ctx.dc === undefined) return;
  try {
    await ctx.dc.sendText(reply.accountId, reply.chatId, text);
    recordMessage(ctx, {
      id: `dc:${reply.accountId}:${reply.chatId}:${ctx.now()}:reply`,
      companionId: state.companionId,
      role: "assistant",
      sender: ctx.db.getCompanion(state.companionId)?.name ?? "Companion",
      text,
      channel: "deltachat",
      peer: reply.peer,
    });
    ctx.notify();
  } catch (error) {
    ctx.log(`reply routing: ${errMessage(error)}`);
  }
}

export async function playbackDone(ctx: VoiceContext, event: PlaybackDoneEvent): Promise<void> {
  const state = ctx.terminal(event.terminal_id);
  if (state === undefined) return;
  if (event.aborted && state.mode.kind === "thinking" && state.mode.streamId === event.stream_id) {
    delete state.reply;
    transitionMode(ctx, state, { kind: "idle" }, "playback_done");
    await ctx.renderHome(state, "idle");
    ctx.notify();
    return;
  }
  // Only settle the active speaking stream; stale/replaced stream IDs and non-speaking modes are ignored.
  if (state.mode.kind !== "speaking" || state.mode.streamId !== event.stream_id) return;
  if (event.aborted) {
    delete state.reply;
    transitionMode(ctx, state, { kind: "idle" }, "playback_done");
    await ctx.renderHome(state, "idle");
    ctx.notify();
    return;
  }
  if (state.reply !== undefined && state.reply.announceStreamId !== undefined && state.reply.announceStreamId === event.stream_id) {
    delete state.reply.announceStreamId;
    state.reply.armedUntil = ctx.now() + REPLY_CONTEXT_MS;
  } else if (state.reply !== undefined && state.reply.announceStreamId === undefined && ctx.now() > state.reply.armedUntil) {
    delete state.reply;
  }
  if (state.mode.turn !== undefined) {
    // Turn is still finishing; retain thinking with its controller until finally settles to idle.
    transitionMode(ctx, state, { kind: "thinking", turn: state.mode.turn }, "playback_done");
    ctx.notify();
    return;
  }
  if (state.pendingCustom !== undefined && ctx.activatePendingCustom !== undefined) {
    ctx.activatePendingCustom(state);
    return;
  }
  transitionMode(ctx, state, { kind: "idle" }, "playback_done");
  await ctx.renderHome(state, "idle");
  ctx.notify();
}

export async function notCaught(ctx: VoiceContext, terminalId: string): Promise<void> {
  const state = ctx.terminal(terminalId);
  if (state === undefined || ctx.closed()) return;
  transitionMode(ctx, state, { kind: "idle" }, "rec_ended");
  ctx.notify();
  await speakPhrase(ctx, terminalId, NOT_CAUGHT_LINE);
}

export async function cancel(ctx: VoiceContext, terminalId: string, reason: string): Promise<void> {
  const state = ctx.terminal(terminalId);
  if (state === undefined) return;
  // "speech" only aborts a mid-pause speculation when the speaker resumes;
  // keep the recording screen active until the utterance commits or ends.
  if (reason === "speech") {
    clearSpeculation(state, reason);
    return;
  }
  delete state.reply;
  transitionMode(ctx, state, { kind: "idle" }, "rec_ended");
  await ctx.renderHome(state, "idle");
  ctx.notify();
}

function audioTerminal(ctx: VoiceContext, companionId: string): TerminalState {
  const state = ctx.onlineTerminals(companionId)[0];
  if (state === undefined) throw new Error("terminal is offline");
  return state;
}

async function startAudio(
  ctx: VoiceContext,
  state: TerminalState,
  kind: "metronome" | "tune" | "ambient",
  caption: string,
  start: (streamId: number) => number,
  onStarted?: () => void,
): Promise<number> {
  const streamId = ctx.nextStream();
  const wasSpeaking = state.mode.kind === "speaking";
  transitionMode(ctx, state, { kind: "speaking", streamId, audio: kind, caption });
  if (!wasSpeaking) ctx.edge.stopAudio(state.id);
  await ctx.renderHome(state, "speaking", caption);
  if (state.mode.kind !== "speaking" || state.mode.streamId !== streamId) {
    return streamId;
  }
  const assigned = start(streamId);
  if (state.mode.kind === "speaking" && state.mode.streamId === streamId) {
    if (assigned !== streamId) {
      state.mode = { ...state.mode, streamId: assigned };
    }
    onStarted?.();
  } else {
    ctx.edge.stopAudio(state.id);
  }
  ctx.notify();
  return assigned;
}

export async function audioMetronome(
  ctx: VoiceContext,
  companionId: string,
  bpm: number,
  beats: number,
  durationS: number,
): Promise<Record<string, unknown>> {
  const state = audioTerminal(ctx, companionId);
  const caption = `Metronome · ${bpm} BPM (${beats}/4)`;
  const streamId = await startAudio(ctx, state, "metronome", caption, (id) =>
    ctx.edge.metronome(state.id, { bpm, beats, durationS }, id),
  );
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
  const resolvedStyle: "hum" | "chime" | "pluck" =
    style === "chime" || style === "pluck" ? style : "hum";
  const caption = title === undefined || title === "" ? `Tune · ${resolvedStyle}` : `Tune · ${title} (${resolvedStyle})`;
  const streamId = await startAudio(ctx, state, "tune", caption, (id) =>
    ctx.edge.playTune(state.id, notes, tempo, resolvedStyle, id),
  );
  return { terminal_id: state.id, caption, tempo, style: resolvedStyle, notes: notes.length, stream_id: streamId };
}

export async function audioAmbient(
  ctx: VoiceContext,
  companionId: string,
  kind: string,
  durationS: number,
  sleepDim = false,
): Promise<Record<string, unknown>> {
  const state = audioTerminal(ctx, companionId);
  const resolvedKind = kind as AmbientSpec["kind"];
  const label = kind.charAt(0).toUpperCase() + kind.slice(1);
  const mins = Math.max(1, Math.round(durationS / 60));
  const caption = durationS >= 60 ? `${label} · ${mins}m` : `${label} · ${durationS}s`;
  const streamId = await startAudio(
    ctx,
    state,
    "ambient",
    caption,
    (id) => ctx.edge.ambient(state.id, { kind: resolvedKind, durationS }, id),
    sleepDim ? () => ctx.edge.power(state.id, 0) : undefined,
  );
  return { terminal_id: state.id, caption, kind, duration_s: durationS, sleep_dim: sleepDim, stream_id: streamId };
}

/** Speak an announcement across all online rooms with the intercom chime. */
export async function broadcast(
  ctx: VoiceContext,
  text: string,
): Promise<{ count: number; companions: string[] }> {
  const res = await deliverIntercom(ctx, { fromLabel: "", target: "all", message: text });
  return { count: res.count, companions: res.companions };
}

export async function audioStop(ctx: VoiceContext, companionId: string): Promise<Record<string, unknown>> {
  const state = audioTerminal(ctx, companionId);
  const wasSpeaking = state.mode.kind === "speaking";
  const stopped = state.mode.kind === "speaking" && state.mode.audio !== undefined;
  transitionMode(ctx, state, { kind: "idle" }, "stopped");
  if (!wasSpeaking) ctx.edge.stopAudio(state.id);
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
  const caption = sanitizeSpeech(text).slice(0, 120);
  transitionMode(ctx, state, { kind: "speaking", streamId, caption });
  const stream = new SpeechStream(
    ctx.edge,
    terminalId,
    companion?.voice === "" ? DEFAULT_VOICE : companion?.voice ?? DEFAULT_VOICE,
    streamId,
  );
  ctx.notify();
  stream.push(text);
  await stream.end();
  if (state.mode.kind === "speaking" && state.mode.streamId === streamId) {
    await ctx.renderHome(state, "speaking", state.mode.caption);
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
