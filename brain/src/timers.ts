// Timer storage, two-minute duplicate collapse, local-time deadlines, and the
// active scheduler. The row shape matches the Go server's `timers` table.
import { randomBytes } from "node:crypto";
import type { LarkDb, TimerRow } from "./db.ts";
import type { TuneNote } from "./edge/types.ts";
import { pad2 } from "./util.ts";

export const TIMER_DEDUP_WINDOW_MS = 2 * 60 * 1000;
export const TIMER_EXPIRY_MS = 2 * 60 * 1000;
export const TIMER_GRACE_MS = 2000;
export const TIMER_MAX_SECONDS = 86400;
export const TIMER_WAKE_MIN_SECONDS = 30;
export const TIMER_LIMIT_PER_DEVICE = 8;
export const TIMER_LIMIT_TOTAL = 32;
export const TIMER_RECENT_MS = 10 * 60 * 1000;
const TIMER_RECENT_MAX = 64;

export const CHIMES = ["tap", "think", "intercom", "celebrate"] as const;
export type Chime = (typeof CHIMES)[number];

export const RECUR_KINDS = ["", "daily", "weekdays", "weekends"] as const;
export type RecurKind = (typeof RECUR_KINDS)[number];

export class TimerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "TimerError";
    this.status = status;
  }
}

export interface Timer {
  id: string;
  companionId: string;
  label: string;
  say: string;
  chime: string;
  wakeAgent: boolean;
  notes: string[];
  recur: RecurKind;
  createdAt: Date;
  fireAt: Date;
}

export interface TimerState {
  id: string;
  companion_id: string;
  label: string;
  say: string;
  notes: string[];
  recur?: RecurKind;
  wake_agent: boolean;
  created_at: Date;
  chime: string;
  fire_at: Date;
  fire_at_local: string;
  remaining_s: number;
}

export interface TimerEdit {
  id?: string;
  inSeconds?: number;
  at?: string;
  label?: string;
  say?: string;
  chime?: string;
  wakeAgent?: boolean;
  notes?: string | readonly string[];
  recur?: RecurKind;
}

export interface SetTimerInput extends TimerEdit {
  companionId: string;
}

export interface SchedulerOptions {
  onFire: (timer: Timer) => void;
  onChange?: () => void;
  now?: () => Date;
  /** Shortest accepted in_seconds; tests lower it, production keeps 1. */
  minSeconds?: number;
  dedupWindowMs?: number;
  maxPerDevice?: number;
  maxTotal?: number;
}

function randomID(): string {
  return randomBytes(12).toString("hex");
}

function normalizeLabel(label: string): string {
  return label.trim().toLowerCase();
}

function parseRecur(value: string | undefined): RecurKind {
  if (value === undefined || value === "") return "";
  if ((RECUR_KINDS as readonly string[]).includes(value)) return value as RecurKind;
  throw new TimerError(400, "recur must be daily, weekdays, weekends, or empty");
}

/** Advance a recurring timer to the next matching local wall-clock occurrence strictly after `now`. */
export function nextRecurringFireAt(previous: Date, recur: Exclude<RecurKind, "">, now: Date): Date {
  const hour = previous.getHours();
  const minute = previous.getMinutes();
  const second = previous.getSeconds();
  const candidate = new Date(
    Math.max(previous.getTime(), now.getTime()),
  );
  candidate.setHours(hour, minute, second, 0);
  if (candidate.getTime() <= now.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
    candidate.setHours(hour, minute, second, 0);
  }
  for (let i = 0; i < 8; i++) {
    const day = candidate.getDay(); // 0=Sun .. 6=Sat
    const matches =
      recur === "daily" ||
      (recur === "weekdays" && day >= 1 && day <= 5) ||
      (recur === "weekends" && (day === 0 || day === 6));
    if (matches && candidate.getTime() > now.getTime()) return candidate;
    candidate.setDate(candidate.getDate() + 1);
    candidate.setHours(hour, minute, second, 0);
  }
  return candidate;
}

function toTimer(row: TimerRow): Timer {
  return {
    id: row.id,
    companionId: row.companionId,
    label: row.label,
    say: row.say,
    chime: row.chime,
    wakeAgent: row.wakeAgent,
    notes: row.notes,
    recur: (RECUR_KINDS as readonly string[]).includes(row.recur) ? (row.recur as RecurKind) : "",
    createdAt: new Date(row.createdAt),
    fireAt: new Date(row.fireAt),
  };
}

function toRow(timer: Timer): TimerRow {
  return {
    id: timer.id,
    companionId: timer.companionId,
    label: timer.label,
    say: timer.say,
    chime: timer.chime,
    wakeAgent: timer.wakeAgent,
    notes: timer.notes,
    recur: timer.recur,
    createdAt: timer.createdAt.toISOString(),
    fireAt: timer.fireAt.toISOString(),
  };
}

export function formatLocalTime(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function timerState(timer: Timer, now = new Date()): TimerState {
  const remaining = Math.max(0, timer.fireAt.getTime() - now.getTime());
  return {
    id: timer.id,
    companion_id: timer.companionId,
    label: timer.label,
    say: timer.say,
    notes: timer.notes,
    ...(timer.recur === "" ? {} : { recur: timer.recur }),
    wake_agent: timer.wakeAgent,
    created_at: timer.createdAt,
    chime: timer.chime,
    fire_at: timer.fireAt,
    fire_at_local: formatLocalTime(timer.fireAt),
    remaining_s: Math.ceil(remaining / 1000),
  };
}

export function timerStateFromRow(row: TimerRow, now = new Date()): TimerState {
  return timerState(toTimer(row), now);
}

function localParts(raw: string): number[] | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (match === null) return undefined;
  return [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6] ?? 0),
  ];
}

/** RFC3339 or a local wall-clock time (`2026-11-26T07:30`, space allowed). */
export function parseTimerAt(raw: string): Date {
  const value = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const parts = localParts(value);
  if (parts !== undefined) {
    const [year, month, day, hour, minute, second] = parts as [number, number, number, number, number, number];
    const date = new Date(year, month - 1, day, hour, minute, second, 0);
    if (
      date.getFullYear() !== year ||
      date.getMonth() !== month - 1 ||
      date.getDate() !== day ||
      date.getHours() !== hour ||
      date.getMinutes() !== minute ||
      date.getSeconds() !== second
    ) {
      throw new TimerError(400, "at must be a valid local time");
    }
    return date;
  }
  throw new TimerError(400, "invalid timer timestamp");
}

export const TIMER_TUNE_TEMPO = 120;
const TIMER_DEFAULT_NOTE_MS = 250;
const TIMER_MS_PER_BEAT = 60_000 / TIMER_TUNE_TEMPO;
const TIMER_NOTE_RE = /^(?:([A-Ga-g][#b]?[0-8])|(R|r|rest))(?::(\d{1,5}))?$/;

function parseNotes(value: string | readonly string[] | undefined): string[] {
  if (value === undefined) return [];
  const parts = typeof value === "string" ? value.split(/\s+/).filter(Boolean) : [...value];
  const out: string[] = [];
  for (const raw of parts) {
    const match = TIMER_NOTE_RE.exec(raw.trim());
    if (match === null) {
      throw new TimerError(400, "timer notes must look like C5, R, or C5:150 E5:150");
    }
    const note = match[1] !== undefined ? match[1] : "R";
    if (match[3] !== undefined) {
      const ms = Number.parseInt(match[3], 10);
      if (!Number.isInteger(ms) || ms < 1) {
        throw new TimerError(400, "timer notes must look like C5, R, or C5:150 E5:150");
      }
      out.push(`${note}:${ms}`);
    } else {
      out.push(`${note}:${TIMER_DEFAULT_NOTE_MS}`);
    }
  }
  return out;
}

/** Convert stored timer notes (`NOTE:MS` or `NOTE`) into TuneNote entries at 120 BPM. */
export function timerNotesToTune(notes: readonly string[]): TuneNote[] {
  const out: TuneNote[] = [];
  let totalBeats = 0;
  for (const raw of notes) {
    if (out.length >= 64) break;
    const match = TIMER_NOTE_RE.exec(raw.trim());
    if (match === null) continue;
    const note = match[1] !== undefined ? match[1] : "R";
    const ms = match[3] !== undefined ? Number.parseInt(match[3], 10) : TIMER_DEFAULT_NOTE_MS;
    const beats = Math.max(
      0.25,
      Math.min(4, (Number.isFinite(ms) && ms > 0 ? ms : TIMER_DEFAULT_NOTE_MS) / TIMER_MS_PER_BEAT),
    );
    if (totalBeats + beats > 60) break;
    totalBeats += beats;
    out.push({ note, beats });
  }
  return out;
}

function parseChime(value: string): Chime {
  if (!CHIMES.includes(value as Chime)) throw new TimerError(400, "Unknown chime kind");
  return value as Chime;
}

function shortText(value: string, max: number): string {
  return value.trim().replace(/\s+/g, " ").slice(0, max);
}

export class TimerScheduler {
  readonly #db: LarkDb;
  readonly #onFire: (timer: Timer) => void;
  readonly #onChange: (() => void) | undefined;
  readonly #now: () => Date;
  readonly #minSeconds: number;
  readonly #dedupWindowMs: number;
  readonly #maxPerDevice: number;
  readonly #maxTotal: number;
  readonly #handles = new Map<string, ReturnType<typeof setTimeout>>();
  // Timers the scheduler has just fired, so a late update/cancel can explain
  // that the deadline already passed instead of "not found".
  readonly #recentlyFired = new Map<string, { companionId: string; label: string; firedAtMs: number }>();
  #started = false;
  #closed = false;

  constructor(db: LarkDb, options: SchedulerOptions) {
    this.#db = db;
    this.#onFire = options.onFire;
    this.#onChange = options.onChange;
    this.#now = options.now ?? (() => new Date());
    this.#minSeconds = Math.max(0.001, options.minSeconds ?? 1);
    this.#dedupWindowMs = options.dedupWindowMs ?? TIMER_DEDUP_WINDOW_MS;
    this.#maxPerDevice = options.maxPerDevice ?? TIMER_LIMIT_PER_DEVICE;
    this.#maxTotal = options.maxTotal ?? TIMER_LIMIT_TOTAL;
  }

  /** Restore persisted timers and arm every deadline. */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    const now = this.#now();
    for (const row of this.#db.listTimers()) {
      const timer = toTimer(row);
      const delay = timer.fireAt.getTime() - now.getTime();
      if (delay < -TIMER_EXPIRY_MS) {
        if (timer.recur !== "") {
          const next = { ...timer, fireAt: nextRecurringFireAt(timer.fireAt, timer.recur, now) };
          this.#db.updateTimer(toRow(next));
          this.#arm(next.id, next.fireAt.getTime() - now.getTime());
        } else {
          this.#db.deleteTimer(timer.id);
        }
      } else if (delay <= 0) {
        this.#arm(timer.id, TIMER_GRACE_MS);
      } else {
        this.#arm(timer.id, delay);
      }
    }
  }

  stop(): void {
    this.#closed = true;
    for (const timer of this.#handles.values()) clearTimeout(timer);
    this.#handles.clear();
  }

  list(companionId?: string): TimerState[] {
    return this.#db
      .listTimers(companionId)
      .map(toTimer)
      .sort((a, b) => a.fireAt.getTime() - b.fireAt.getTime())
      .map((timer) => this.state(timer));
  }

  get(id: string): Timer | undefined {
    const row = this.#db.getTimer(id);
    return row === undefined ? undefined : toTimer(row);
  }

  state(timer: Timer, now = this.#now()): TimerState {
    return timerState(timer, now);
  }

  #persistAndArm(timer: Timer, now: Date, insert: boolean): TimerState {
    if (insert) this.#db.insertTimer(toRow(timer));
    else this.#db.updateTimer(toRow(timer));
    this.#arm(timer.id, Math.max(0, timer.fireAt.getTime() - now.getTime()));
    this.#onChange?.();
    return this.state(timer, now);
  }

  /** Set a new timer, collapsing a same-label deadline within two minutes. */
  set(input: SetTimerInput): TimerState {
    if (this.#closed) throw new TimerError(503, "Timers unavailable");
    const now = this.#now();
    const companionId = input.companionId.toLowerCase();
    const fireAt = this.#deadline(input, now);
    const label = shortText(input.label ?? "Timer", 60) || "Timer";
    const chime = parseChime(input.chime ?? "celebrate");
    const say = shortText(input.say ?? "", 600);
    const wakeAgent = input.wakeAgent ?? false;
    this.#validateWake(wakeAgent, fireAt, now);
    const notes = parseNotes(input.notes);
    const recur = parseRecur(input.recur);

    const normalized = normalizeLabel(label);
    if (normalized !== "") {
      for (const row of this.#db.listTimers(companionId)) {
        const other = toTimer(row);
        if (normalizeLabel(other.label) !== normalized) continue;
        if (Math.abs(other.fireAt.getTime() - fireAt.getTime()) > this.#dedupWindowMs) continue;
        // Two near-identical spoken requests are one timer; the later deadline wins.
        return this.#persistAndArm({ ...other, label, say, chime, wakeAgent, fireAt, notes, recur }, now, false);
      }
    }

    if (this.#db.countTimers(companionId) >= this.#maxPerDevice || this.#db.countTimers() >= this.#maxTotal) {
      throw new TimerError(409, `Timer limit reached (${this.#maxPerDevice} per device, ${this.#maxTotal} total)`);
    }

    return this.#persistAndArm(
      { id: randomID(), companionId, label, say, chime, wakeAgent, notes, recur, createdAt: now, fireAt },
      now,
      true,
    );
  }

  update(id: string, companionId: string, edit: TimerEdit): TimerState {
    if (this.#closed) throw new TimerError(503, "Timers unavailable");
    const existing = this.get(id);
    if (existing === undefined) throw this.#missing(id, companionId);
    if (existing.companionId !== companionId.toLowerCase()) {
      throw new TimerError(403, "Companion out of scope");
    }
    const now = this.#now();
    const timer = { ...existing };
    if (edit.inSeconds !== undefined || edit.at !== undefined) {
      timer.fireAt = this.#deadline(edit, now);
    }
    if (edit.wakeAgent !== undefined) timer.wakeAgent = edit.wakeAgent;
    this.#validateWake(timer.wakeAgent, timer.fireAt, now);
    if (edit.label !== undefined) timer.label = shortText(edit.label, 60) || "Timer";
    if (edit.say !== undefined) timer.say = shortText(edit.say, 600);
    if (edit.chime !== undefined) timer.chime = parseChime(edit.chime);
    if (edit.notes !== undefined) timer.notes = parseNotes(edit.notes);
    if (edit.recur !== undefined) timer.recur = parseRecur(edit.recur);
    return this.#persistAndArm(timer, now, false);
  }

  cancel(companionId: string, options: { id?: string; all?: boolean } = {}): string[] {
    if (this.#closed) throw new TimerError(503, "Timers unavailable");
    const id = options.id;
    const all = options.all === true;
    if (all === Boolean(id)) throw new TimerError(400, "Provide exactly one of id or all=true");
    if (!all && id !== undefined) {
      const timer = this.get(id);
      if (timer === undefined) throw this.#missing(id, companionId);
      if (timer.companionId !== companionId.toLowerCase()) {
        throw new TimerError(403, "Companion out of scope");
      }
      this.#db.deleteTimer(id);
      this.#disarm(id);
      this.#onChange?.();
      return [id];
    }
    const ids = this.#db
      .listTimers(companionId)
      .map((row) => row.id);
    for (const timerId of ids) {
      this.#db.deleteTimer(timerId);
      this.#disarm(timerId);
    }
    if (ids.length > 0) this.#onChange?.();
    return ids;
  }

  #rememberFired(timer: Timer): void {
    const firedAtMs = this.#now().getTime();
    this.#recentlyFired.delete(timer.id);
    this.#recentlyFired.set(timer.id, { companionId: timer.companionId, label: timer.label, firedAtMs });
    while (this.#recentlyFired.size > TIMER_RECENT_MAX) {
      const oldest = this.#recentlyFired.keys().next().value;
      if (oldest === undefined) break;
      this.#recentlyFired.delete(oldest);
    }
  }

  #missing(id: string, companionId: string): TimerError {
    const recent = this.#recentlyFired.get(id);
    if (recent === undefined) return new TimerError(404, "Timer not found");
    const ageMs = this.#now().getTime() - recent.firedAtMs;
    if (ageMs > TIMER_RECENT_MS) {
      this.#recentlyFired.delete(id);
      return new TimerError(404, "Timer not found");
    }
    if (recent.companionId !== companionId.toLowerCase()) {
      return new TimerError(404, "Timer not found");
    }
    const ago = Math.max(0, Math.round(ageMs / 1000));
    return new TimerError(404, `Timer "${recent.label}" already finished ${ago}s ago; set a new timer instead`);
  }

  #deadline(edit: TimerEdit, now: Date): Date {
    if ((edit.inSeconds !== undefined) === (edit.at !== undefined)) {
      throw new TimerError(400, "Provide exactly one of in_seconds or at");
    }
    if (edit.inSeconds !== undefined) {
      const seconds = edit.inSeconds;
      if (!Number.isFinite(seconds) || seconds < this.#minSeconds || seconds > TIMER_MAX_SECONDS) {
        throw new TimerError(400, `in_seconds must be ${this.#minSeconds}–${TIMER_MAX_SECONDS}`);
      }
      return new Date(now.getTime() + seconds * 1000);
    }
    const fireAt = parseTimerAt(edit.at!);
    const delay = fireAt.getTime() - now.getTime();
    if (delay <= 0 || delay > 24 * 60 * 60 * 1000) {
      throw new TimerError(400, "at must be RFC3339 or local time within the next 24 hours");
    }
    return fireAt;
  }

  #validateWake(wakeAgent: boolean, fireAt: Date, now: Date): void {
    if (!wakeAgent) return;
    if (fireAt.getTime() - now.getTime() < TIMER_WAKE_MIN_SECONDS * 1000) {
      throw new TimerError(400, "wake_agent requires in_seconds of at least 30");
    }
  }

  #arm(id: string, delay: number): void {
    this.#disarm(id);
    const safeDelay = Math.max(0, Math.min(2 ** 31 - 1, Math.round(delay)));
    const timer = setTimeout(() => {
      this.#handles.delete(id);
      const claimed = this.#db.claimTimer(id);
      if (claimed === undefined) return;
      const fired = toTimer(claimed);
      this.#rememberFired(fired);
      if (fired.recur !== "" && !this.#closed) {
        const now = this.#now();
        const next: Timer = {
          ...fired,
          fireAt: nextRecurringFireAt(fired.fireAt, fired.recur, now),
        };
        this.#db.insertTimer(toRow(next));
        this.#arm(next.id, Math.max(0, next.fireAt.getTime() - now.getTime()));
      }
      this.#onChange?.();
      this.#onFire(fired);
    }, safeDelay);
    this.#handles.set(id, timer);
  }

  #disarm(id: string): void {
    const timer = this.#handles.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#handles.delete(id);
    }
  }
}
