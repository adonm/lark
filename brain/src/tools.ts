// The seven native tools handed to the embedded OpenCode host (exposed in
// psychoscript Code Mode under `tools.lark.*`).
import { Plugin } from "@opencode/plugin";
import type { Tool } from "@opencode/schema/tool";

type ToolSchema = Tool.ValueSchema;
import type { CompanionPatch, LarkDb } from "./db.ts";
import type { Library, SourceChoice } from "./library.ts";
import { formatLocalTime, timerStateFromRow, type TimerEdit, type TimerScheduler } from "./timers.ts";
import type { CompanionInstruction, EmitEvent } from "./opencode.ts";
import type { SpeculationGate } from "./oc_plugins.ts";
import type { CustomAccent, LedCommand, LedMode, Screen, TuneNote } from "./edge/types.ts";
import type { PortraitSpec } from "./portraits.ts";
import type { TerminalHardwareInfo } from "./router.ts";
import { VOICES } from "./router_ui.ts";
import { resolveCompanionTarget } from "./router_voice.ts";
import { clockParts } from "./util.ts";

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

// ---- field schemas ------------------------------------------------------

// One declaration per field drives both the JSON Schema the model sees and
// the strict runtime parser. Objects always advertise additionalProperties
// so unknown keys reach the handler; the parser then rejects them by name.
interface Field<T> {
  readonly schema: Record<string, unknown>;
  readonly required: boolean;
  parse(value: unknown, name: string): T;
  optional(): Field<T | undefined>;
}

function field<T>(schema: Record<string, unknown>, parse: (value: unknown, name: string) => T): Field<T> {
  return {
    schema,
    required: true,
    parse,
    optional(): Field<T | undefined> {
      const optionalField: Field<T | undefined> = {
        schema,
        required: false,
        parse: (value, name) => (value === undefined ? undefined : parse(value, name)),
        optional: () => optionalField,
      };
      return optionalField;
    },
  };
}

interface Limits {
  min?: number;
  max?: number;
  description?: string;
}

function rangeText(limits: Limits): string {
  if (limits.min !== undefined && limits.max !== undefined) return ` from ${limits.min} to ${limits.max}`;
  if (limits.min !== undefined) return ` at least ${limits.min}`;
  if (limits.max !== undefined) return ` at most ${limits.max}`;
  return "";
}

function expectObject(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ToolInputError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function str(limits: Limits = {}): Field<string> {
  const schema: Record<string, unknown> = { type: "string" };
  if (limits.min !== undefined) schema.minLength = limits.min;
  if (limits.max !== undefined) schema.maxLength = limits.max;
  if (limits.description !== undefined) schema.description = limits.description;
  return field(schema, (value, name) => {
    if (typeof value !== "string") throw new ToolInputError(`${name} must be a string`);
    if (limits.min !== undefined && value.length < limits.min) {
      throw new ToolInputError(`${name} must be at least ${limits.min} characters`);
    }
    if (limits.max !== undefined && value.length > limits.max) {
      throw new ToolInputError(`${name} exceeds ${limits.max} characters`);
    }
    return value;
  });
}

function numberField(integer: boolean, limits: Limits = {}): Field<number> {
  const kind = integer ? "integer" : "number";
  const schema: Record<string, unknown> = { type: kind };
  if (limits.min !== undefined) schema.minimum = limits.min;
  if (limits.max !== undefined) schema.maximum = limits.max;
  if (limits.description !== undefined) schema.description = limits.description;
  return field(schema, (value, name) => {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new ToolInputError(`${name} must be a number`);
    if (integer && !Number.isInteger(value)) throw new ToolInputError(`${name} must be an integer`);
    if ((limits.min !== undefined && value < limits.min) || (limits.max !== undefined && value > limits.max)) {
      throw new ToolInputError(`${name} must be ${integer ? "an integer" : "a number"}${rangeText(limits)}`);
    }
    return value;
  });
}

const num = (limits?: Limits): Field<number> => numberField(false, limits);
const int = (limits?: Limits): Field<number> => numberField(true, limits);

function bool(description?: string): Field<boolean> {
  return field({ type: "boolean", ...(description === undefined ? {} : { description }) }, (value, name) => {
    if (typeof value !== "boolean") throw new ToolInputError(`${name} must be a boolean`);
    return value;
  });
}

function oneOf<const T extends string>(values: readonly T[], description?: string): Field<T> {
  return field(
    { type: "string", enum: [...values], ...(description === undefined ? {} : { description }) },
    (value, name) => {
      if (typeof value !== "string" || !(values as readonly string[]).includes(value)) {
        throw new ToolInputError(`${name} must be one of ${values.map((entry) => JSON.stringify(entry)).join(", ")}`);
      }
      return value as T;
    },
  );
}

interface ArrayLimits {
  min?: number;
  max?: number;
  description?: string;
}

function arr<T>(item: Field<T>, limits: ArrayLimits = {}): Field<T[]> {
  const schema: Record<string, unknown> = { type: "array", items: item.schema };
  if (limits.min !== undefined) schema.minItems = limits.min;
  if (limits.max !== undefined) schema.maxItems = limits.max;
  if (limits.description !== undefined) schema.description = limits.description;
  return field(schema, (value, name) => {
    if (!Array.isArray(value)) throw new ToolInputError(`${name} must be an array`);
    if (limits.min !== undefined && value.length < limits.min) {
      throw new ToolInputError(`${name} must contain at least ${limits.min} entries`);
    }
    if (limits.max !== undefined && value.length > limits.max) {
      throw new ToolInputError(`${name} must contain at most ${limits.max} entries`);
    }
    return value.map((entry, index) => item.parse(entry, `${name}[${index}]`));
  });
}

type Shape = Record<string, Field<any>>;
type Parsed<S extends Shape> = { [K in keyof S]: ReturnType<S[K]["parse"]> };

function obj<S extends Shape>(shape: S, description?: string): Field<Parsed<S>> {
  const entries = Object.entries(shape);
  const schema: Record<string, unknown> = {
    type: "object",
    properties: Object.fromEntries(entries.map(([key, value]) => [key, value.schema])),
    required: entries.filter(([, value]) => value.required).map(([key]) => key),
    additionalProperties: true,
    ...(description === undefined ? {} : { description }),
  };
  return field(schema, (value, name) => {
    const raw = expectObject(value, name);
    for (const key of Object.keys(raw)) {
      if (!Object.hasOwn(shape, key)) {
        throw new ToolInputError(`${name} has unknown field ${JSON.stringify(key)}`);
      }
    }
    const parsed: Record<string, unknown> = {};
    for (const [key, entry] of entries) parsed[key] = entry.parse(raw[key], `${name}.${key}`);
    return parsed as Parsed<S>;
  });
}

/** Any JSON value, used for memory values whose shape is caller-defined. */
function json(): Field<unknown> {
  return field({}, (value) => value);
}

/** A single string or an array of strings, as accepted by timer/emit notes. */
function strOrList(limits: { itemMax?: number; maxItems?: number } = {}): Field<string | string[]> {
  const list = arr(str({ max: limits.itemMax ?? 512 }), { max: limits.maxItems ?? 32 });
  return field({ anyOf: [{ type: "string" }, list.schema] }, (value, name) =>
    typeof value === "string" ? value : list.parse(value, name),
  );
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], name: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new ToolInputError(`${name} has unknown field ${JSON.stringify(key)}`);
  }
}

function inputSchema(schema: Field<unknown>): ToolSchema {
  return schema.schema as unknown as ToolSchema;
}

// ---- native tools -------------------------------------------------------

export interface AudioOps {
  metronome(companionId: string, bpm: number, beats: number, durationS: number): Promise<Record<string, unknown>>;
  tune(
    companionId: string,
    tempo: number,
    style: string,
    notes: TuneNote[],
    title?: string,
  ): Promise<Record<string, unknown>>;
  ambient?(companionId: string, kind: string, durationS: number, sleepDim?: boolean): Promise<Record<string, unknown>>;
  stop(companionId: string): Promise<Record<string, unknown>>;
}

export interface DisplayOps {
  show(
    companionId: string,
    screen: Screen,
    durationS: number,
  ): Promise<object> | object;
  brightness(
    companionId: string,
    level: number,
  ): Promise<object> | object;
  clear(companionId: string): Promise<object> | object;
}

export interface LedOps {
  set(
    companionId: string,
    cmd: LedCommand,
    durationS?: number,
  ): Promise<object> | object;
}

const SHARED_SCOPE_ALIASES = new Set(["shared", "family", "household", "house", "all", "board"]);
const PERSONAL_SCOPE_ALIASES = new Set(["", "mine", "self", "personal", "companion", "private"]);
const MAX_MEMORY_BYTES = 16_384;

/** Normalize a memory scope to either `"shared"` (family board) or `"companion:<id>"`. */
export function resolveMemoryScope(raw: string | undefined, companionId: string): string {
  const id = companionId.toLowerCase();
  if (raw === undefined) return `companion:${id}`;
  const normalized = raw.trim().toLowerCase();
  if (SHARED_SCOPE_ALIASES.has(normalized)) return "shared";
  if (PERSONAL_SCOPE_ALIASES.has(normalized) || normalized === id || normalized === `companion:${id}`) {
    return `companion:${id}`;
  }
  throw new ToolInputError(`memory.scope must be "shared" (family board) or "mine" (got ${JSON.stringify(raw)})`);
}

export interface ToolDeps {
  db: LarkDb;
  library?: Library;
  timers?: TimerScheduler;
  gate: SpeculationGate;
  emit?: (event: EmitEvent) => void;
  audio?: AudioOps;
  display?: DisplayOps;
  led?: LedOps;
  hardwareInfo?: (terminalId: string) => TerminalHardwareInfo | undefined;
  companionFor: (sessionID: string) => string | undefined;
  setCompanion: (sessionID: string, companion: CompanionInstruction) => Promise<void>;
  terminalForCompanion?: (companionId: string) => string | undefined;
  setVolume?: (terminalId: string, volume: number) => void;
  refreshCompanion?: (companionId: string) => Promise<void>;
  onMemoryChange?: () => void;
  requestPortrait?: (companionId: string, spec: PortraitSpec) => Promise<void> | void;
  /** Injectable clock so state reads stay deterministic in tests. */
  now?: () => number;
}

const OBJECT_OUTPUT = { type: "object", additionalProperties: true } as unknown as ToolSchema;
const LARK_TOOL_OPTIONS = { namespace: "lark", codemode: { pinned: true } } as const;

type ToolContext = { sessionID: string; signal: AbortSignal };
type ToolOutput = { output: Record<string, unknown>; content: string };

export interface NativeTool {
  name: string;
  description: string;
  input: ToolSchema;
  output: ToolSchema;
  options: { readonly namespace: "lark"; readonly codemode: { readonly pinned: true } };
  execute: (input: unknown, context: ToolContext) => Promise<ToolOutput>;
}

function textResult(value: object): ToolOutput {
  return { output: value as Record<string, unknown>, content: JSON.stringify(value) };
}

function defineTool<T>(
  name: string,
  description: string,
  schema: Field<T>,
  handler: (args: T, context: ToolContext, raw: unknown) => Promise<ToolOutput> | ToolOutput,
): NativeTool {
  return {
    name,
    description,
    input: inputSchema(schema),
    output: OBJECT_OUTPUT,
    options: LARK_TOOL_OPTIONS,
    execute: async (input, context) => await handler(schema.parse(input, name), context, input),
  };
}

/** The native tools in registration order; the plugin and tests share it. */
export function nativeTools(deps: ToolDeps): NativeTool[] {
  return [
    stateTool(deps),
    patchTool(deps),
    libraryTool(deps),
    emitTool(deps),
    audioTool(deps),
    displayTool(deps),
    ledTool(deps),
  ];
}

export function toolPlugin(deps: ToolDeps): Plugin.Plugin {
  return Plugin.define({
    id: "lark.tools",
    async setup(ctx) {
      await ctx.tool.transform((editor) => {
        editor.namespace({
          name: "lark",
          description: "Companion state, patches, offline library, speech, audio, display, and LED tools",
        });
        for (const tool of nativeTools(deps)) editor.add(tool);
      });
    },
  });
}

const STATE_INPUT = obj({
  companion_id: str({ max: 64 }).optional(),
  include: arr(
    oneOf(["me", "companions", "terminals", "messages", "memory", "timers"]),
    { max: 6 },
  ).optional(),
  messages_limit: int({ min: 1, max: 30 }).optional(),
  messages_cursor: obj({
    before_ts: int(),
    before_id: str({ max: 512 }),
  }).optional(),
  channel: str({ max: 64 }).optional(),
  sender: str({ max: 128 }).optional(),
  memory_query: str({ max: 200 }).optional(),
  memory_scope: oneOf(["all", "shared", "mine"]).optional(),
});

function stateTool(deps: ToolDeps): NativeTool {
  return defineTool(
    "state",
    "Read companion, terminal, message, memory (shared family board + personal), and timer state. Pass memory_query to search memories.",
    STATE_INPUT,
    (args, context) => {
      const companionId = args.companion_id === undefined
        ? deps.companionFor(context.sessionID)
        : args.companion_id.toLowerCase();
      if (companionId === undefined) throw new ToolInputError("companion_id is required");
      const include = args.include ?? (
        args.memory_query !== undefined || args.memory_scope !== undefined
          ? ["memory"]
          : ["me", "messages", "memory", "timers"]
      );
      const nowDate = new Date((deps.now ?? (() => Date.now()))());
      const clock = clockParts(nowDate.getTime());
      const out: Record<string, unknown> = {
        companion_id: companionId,
        now: {
          local: formatLocalTime(nowDate),
          weekday: clock.weekday,
          date: clock.date,
          time: clock.time,
          timezone: clock.timezone,
        },
      };
      if (include.includes("me")) {
        const me = deps.db.getCompanion(companionId);
        if (me === undefined) throw new ToolInputError(`companion ${companionId} not found`);
        out.me = me;
      }
      if (include.includes("companions")) out.companions = deps.db.listCompanions();
      const activeTermId = deps.terminalForCompanion?.(companionId);
      const activeHw = activeTermId === undefined ? undefined : deps.hardwareInfo?.(activeTermId);
      if (activeHw !== undefined) {
        out.capabilities = activeHw.capabilities;
        if (activeHw.sensors !== undefined) out.sensors = activeHw.sensors;
      }
      if (include.includes("terminals")) {
        const rows = deps.db.listTerminalsWithVolume(companionId);
        out.terminals = rows.map((row) => {
          const hw = deps.hardwareInfo?.(row.id);
          if (hw === undefined) return row;
          return {
            ...row,
            online: hw.online,
            capabilities: hw.capabilities,
            ...(hw.sensors === undefined ? {} : { sensors: hw.sensors }),
          };
        });
      }
      if (include.includes("messages")) {
        const limit = args.messages_limit ?? 10;
        let cursor: { beforeTs: number; beforeId: string } | undefined;
        if (args.messages_cursor !== undefined) {
          const { before_ts: beforeTs, before_id: beforeId } = args.messages_cursor;
          if (beforeId === "") throw new ToolInputError("messages_cursor requires before_ts and before_id");
          cursor = { beforeTs, beforeId };
        }
        const page = deps.db.listMessages({
          companionId,
          limit,
          ...(cursor === undefined ? {} : { cursor }),
          ...(args.channel === undefined ? {} : { channel: args.channel }),
          ...(args.sender === undefined ? {} : { sender: args.sender }),
        });
        out.messages = page.messages;
        out.messages_has_more = page.hasMore;
        if (page.nextCursor !== undefined) {
          out.messages_next_cursor = { before_ts: page.nextCursor.beforeTs, before_id: page.nextCursor.beforeId };
        }
      }
      if (include.includes("memory") || args.memory_query !== undefined || args.memory_scope !== undefined) {
        const scopes =
          args.memory_scope === "shared"
            ? ["shared"]
            : args.memory_scope === "mine"
              ? [`companion:${companionId}`]
              : ["shared", `companion:${companionId}`];
        if (args.memory_query !== undefined && args.memory_query.trim() !== "") {
          out.memory = deps.db.searchMemory(scopes, args.memory_query);
        } else {
          out.memory = scopes.flatMap((scope) => deps.db.listMemory(scope));
        }
      }
      if (include.includes("timers")) {
        out.timers = deps.timers?.list(companionId) ?? deps.db.listTimers(companionId).map((row) => timerStateFromRow(row, nowDate));
      }
      return textResult(out);
    },
  );
}

/** Optional timer fields shared by set and update. */
function timerEdit(raw: NonNullable<ReturnType<typeof PATCH_INPUT.parse>["timer"]>): TimerEdit {
  return {
    ...(raw.in_seconds === undefined ? {} : { inSeconds: raw.in_seconds }),
    ...(raw.at === undefined ? {} : { at: raw.at }),
    ...(raw.label === undefined ? {} : { label: raw.label }),
    ...(raw.say === undefined ? {} : { say: raw.say }),
    ...(raw.chime === undefined ? {} : { chime: raw.chime }),
    ...(raw.notes === undefined ? {} : { notes: raw.notes }),
    ...(raw.wake_agent === undefined ? {} : { wakeAgent: raw.wake_agent }),
    ...(raw.recur === undefined ? {} : { recur: raw.recur }),
  };
}

const PATCH_INPUT = obj({
  companion_id: str({ max: 64 }).optional(),
  companion: obj({
    name: str({ max: 80 }).optional(),
    owner_name: str({ max: 80 }).optional(),
    personality: str({ max: 2000 }).optional(),
    voice: str({ max: 64 }).optional(),
    form: str({ max: 80 }).optional(),
    portrait_id: str({ max: 128 }).optional(),
    portrait: obj({
      prompt: str({ max: 600 }),
      form: str({ max: 160 }).optional(),
      recolor: str({ max: 200 }).optional(),
      edit: bool().optional(),
      style: oneOf(["pixel"]).optional(),
    }).optional(),
    configured: bool().optional(),
  }).optional(),
  memory: obj({
    op: oneOf(["set", "append", "remove", "delete"]).optional(),
    scope: str({ max: 64 }).optional(),
    key: str({ min: 1, max: 128 }),
    value: json().optional(),
    expected_version: int({ min: 0 }).optional(),
  }).optional(),
  timer: obj({
    op: oneOf(["set", "update", "cancel"]).optional(),
    id: str({ max: 64 }).optional(),
    all: bool().optional(),
    in_seconds: num({ min: 1, max: 86400 }).optional(),
    at: str({ max: 64 }).optional(),
    label: str({ max: 60 }).optional(),
    say: str({ max: 600 }).optional(),
    chime: oneOf(["tap", "think", "intercom", "celebrate"]).optional(),
    notes: strOrList().optional(),
    wake_agent: bool().optional(),
    recur: oneOf(["", "daily", "weekdays", "weekends"]).optional(),
  }).optional(),
  terminal: obj({
    terminal_id: str({ max: 128 }).optional(),
    volume: int({ min: 0, max: 100 }),
  }).optional(),
});

function patchTool(deps: ToolDeps): NativeTool {
  return defineTool(
    "patch",
    "Update a companion, portrait, terminal volume, memory entry, or timer. Every field is validated; unknown fields are rejected.",
    PATCH_INPUT,
    (args, context) => {
      const companionId = args.companion_id === undefined
        ? deps.companionFor(context.sessionID)
        : args.companion_id.toLowerCase();
      if (companionId === undefined) throw new ToolInputError("companion_id is required");
      if (args.companion === undefined && args.memory === undefined && args.timer === undefined && args.terminal === undefined) {
        throw new ToolInputError("patch needs one of companion, memory, timer, or terminal");
      }

      return deps.gate.mutate(context.sessionID, context.signal, async () => {
        const out: Record<string, unknown> = { companion_id: companionId };
        if (args.companion !== undefined) {
          const patch: CompanionPatch = {};
          if (args.companion.name !== undefined) {
            const name = args.companion.name.trim();
            if (name === "") throw new ToolInputError("companion.name cannot be empty");
            patch.name = name;
          }
          if (args.companion.owner_name !== undefined) {
            patch.ownerName = args.companion.owner_name.trim();
          }
          if (args.companion.personality !== undefined) patch.personality = args.companion.personality;
          if (args.companion.voice !== undefined) {
            if (!VOICES.some((voice) => voice.id === args.companion!.voice)) {
              throw new ToolInputError(
                `companion.voice must be one of ${VOICES.map((voice) => JSON.stringify(voice.id)).join(", ")}`,
              );
            }
            patch.voice = args.companion.voice;
          }
          if (args.companion.form !== undefined) patch.form = args.companion.form;
          if (args.companion.portrait_id !== undefined) patch.portraitId = args.companion.portrait_id;
          if (args.companion.configured !== undefined) patch.configured = args.companion.configured;
          if (deps.db.getCompanion(companionId) === undefined) {
            throw new ToolInputError(`companion ${companionId} not found`);
          }
          let portraitSpec: PortraitSpec | undefined;
          if (args.companion.portrait !== undefined) {
            const prompt = args.companion.portrait.prompt.trim();
            if (prompt === "") throw new ToolInputError("companion.portrait.prompt cannot be empty");
            if (deps.requestPortrait === undefined) throw new ToolInputError("portrait generation is unavailable");
            portraitSpec = {
              prompt,
              ...(args.companion.portrait.form === undefined ? {} : { form: args.companion.portrait.form }),
              ...(args.companion.portrait.recolor === undefined ? {} : { recolor: args.companion.portrait.recolor }),
              ...(args.companion.portrait.edit === undefined ? {} : { edit: args.companion.portrait.edit }),
              ...(args.companion.portrait.style === undefined ? {} : { style: args.companion.portrait.style }),
            };
          }
          if (portraitSpec !== undefined) {
            // Validate and queue the portrait before writing portrait.form so
            // an unavailable image generator never leaves a half-applied form.
            await deps.requestPortrait!(companionId, portraitSpec);
            out.portrait = { queued: true };
            if (portraitSpec.form !== undefined && patch.form === undefined) {
              const trimmedForm = portraitSpec.form.trim();
              if (trimmedForm !== "") patch.form = trimmedForm;
            }
          }
          const saved = deps.db.patchCompanion(companionId, patch);
          if (saved === undefined) throw new ToolInputError(`companion ${companionId} not found`);
          out.companion = saved;
          if (
            (patch.name !== undefined || patch.personality !== undefined || patch.ownerName !== undefined) &&
            deps.companionFor(context.sessionID) === saved.id
          ) {
            await deps.setCompanion(context.sessionID, {
              id: saved.id,
              name: saved.name,
              personality: saved.personality,
              ownerName: saved.ownerName,
            });
          }
          if (
            patch.name !== undefined ||
            patch.ownerName !== undefined ||
            patch.personality !== undefined ||
            patch.form !== undefined ||
            patch.voice !== undefined ||
            patch.portraitId !== undefined
          ) {
            await deps.refreshCompanion?.(companionId);
          }
        }

        if (args.memory !== undefined) {
          const scope = resolveMemoryScope(args.memory.scope, companionId);
          const key = args.memory.key.trim();
          if (key === "") throw new ToolInputError("memory.key cannot be empty");
          const op = args.memory.op ?? "set";
          const callerId = deps.companionFor(context.sessionID) ?? companionId;
          const updatedBy = deps.db.getCompanion(callerId)?.name.trim() || callerId;
          const now = (deps.now ?? (() => Date.now()))();
          if (op === "delete") {
            deps.db.deleteMemory(scope, key);
            out.memory = { scope, key, deleted: true };
          } else if (op === "append") {
            if (args.memory.value === undefined) throw new ToolInputError("memory.value is required for append");
            try {
              out.memory = deps.db.appendMemory({
                scope,
                key,
                value: args.memory.value,
                updatedAt: now,
                updatedBy,
                maxBytes: MAX_MEMORY_BYTES,
                ...(args.memory.expected_version === undefined ? {} : { expectedVersion: args.memory.expected_version }),
              });
            } catch (error) {
              if (error instanceof Error && error.message.includes("exceeds")) {
                throw new ToolInputError(error.message);
              }
              throw error;
            }
          } else if (op === "remove") {
            if (args.memory.value === undefined) throw new ToolInputError("memory.value is required for remove");
            const res = deps.db.removeMemoryItem({
              scope,
              key,
              value: args.memory.value,
              updatedAt: now,
              updatedBy,
              ...(args.memory.expected_version === undefined ? {} : { expectedVersion: args.memory.expected_version }),
            });
            out.memory = { scope, key, removed: res.removed, ...(res.row === undefined ? { deleted: true } : { entry: res.row }) };
          } else {
            if (args.memory.value === undefined) throw new ToolInputError("memory.value is required for set");
            if (Buffer.byteLength(JSON.stringify(args.memory.value), "utf8") > MAX_MEMORY_BYTES) {
              throw new ToolInputError(`memory.value exceeds ${MAX_MEMORY_BYTES} bytes`);
            }
            const saved = deps.db.putMemory({
              scope,
              key,
              value: args.memory.value,
              updatedAt: now,
              updatedBy,
              ...(args.memory.expected_version === undefined ? {} : { expectedVersion: args.memory.expected_version }),
            });
            out.memory = saved;
          }
          deps.onMemoryChange?.();
        }

        if (args.terminal !== undefined) {
          const terminalId =
            args.terminal.terminal_id ??
            deps.terminalForCompanion?.(companionId) ??
            deps.db.listTerminals().find((row) => row.companionId === companionId)?.id;
          if (terminalId === undefined) throw new ToolInputError("no terminal attached to this companion");
          if (deps.setVolume !== undefined) {
            deps.setVolume(terminalId, args.terminal.volume);
          } else {
            deps.db.setTerminalVolume(terminalId, args.terminal.volume);
          }
          out.terminal = { terminal_id: terminalId, volume: args.terminal.volume };
        }

        if (args.timer !== undefined) {
          if (deps.timers === undefined) throw new ToolInputError("timers are unavailable");
          const op = args.timer.op ?? "set";
          if (op === "set") {
            out.timer = deps.timers.set({ companionId, ...timerEdit(args.timer) });
          } else if (op === "update") {
            if (args.timer.id === undefined) throw new ToolInputError("timer.id is required");
            out.timer = deps.timers.update(args.timer.id, companionId, timerEdit(args.timer));
          } else {
            out.cancelled = deps.timers.cancel(companionId, {
              ...(args.timer.id === undefined ? {} : { id: args.timer.id }),
              ...(args.timer.all === undefined ? {} : { all: args.timer.all }),
            });
          }
        }
        return textResult(out);
      });
    },
  );
}

const LIBRARY_INPUT = obj({
  op: oneOf(["search", "read", "list", "random", "stats"]),
  query: str({ max: 500 }).optional(),
  topic: str({ max: 200 }).optional(),
  source: oneOf(["auto", "simple", "enwiki", "gutenberg"]).optional(),
  ref: str({ max: 500 }).optional(),
  section: int({ min: 0 }).optional(),
  limit: int({ min: 1, max: 30 }).optional(),
});

function libraryTool(deps: ToolDeps): NativeTool {
  return defineTool(
    "library",
    "Search, read, list, sample random/trivia entries, or inspect stats for the offline library (Simple Wikipedia, English Wikipedia, and Project Gutenberg).",
    LIBRARY_INPUT,
    (args) => {
      const library = deps.library;
      if (library === undefined) throw new ToolInputError("library is unavailable");
      const source: SourceChoice = args.source ?? "auto";
      if (args.op === "search") {
        if (args.query === undefined) throw new ToolInputError("query is required");
        return textResult(
          library.search(args.query, { source, ...(args.limit === undefined ? {} : { limit: args.limit }) }),
        );
      }
      if (args.op === "read") {
        if (args.ref === undefined) throw new ToolInputError("ref is required");
        return textResult(library.read(source, args.ref, args.section ?? 0));
      }
      if (args.op === "list") return textResult(library.list(source, args.limit ?? 20));
      if (args.op === "random") {
        return textResult(
          library.random({ source, ...(args.topic === undefined ? {} : { topic: args.topic }) }),
        );
      }
      return textResult(library.stats());
    },
  );
}

const NOTE_PATTERN = /^(?:[A-Ga-g](?:#|b)?[0-8]|R|rest)$/;

function tuneNotes(notes: readonly TuneNote[] | undefined): TuneNote[] {
  if (notes === undefined) throw new ToolInputError("notes must contain 1 to 64 entries");
  return notes.map((entry, index) => {
    if (!NOTE_PATTERN.test(entry.note)) {
      throw new ToolInputError(`notes[${index}].note must look like C4, F#4, Bb3, or R`);
    }
    return { note: entry.note, beats: entry.beats };
  });
}

const AUDIO_INPUT = obj({
  op: oneOf(["metronome", "tune", "ambient", "stop"]),
  bpm: int({ min: 30, max: 240 }).optional(),
  beats: int({ min: 1, max: 12 }).optional(),
  duration_s: int({ min: 5, max: 3600 }).optional(),
  kind: oneOf(["rain", "pink", "brown", "ocean", "campfire", "lullaby"]).optional(),
  sleep_dim: bool().optional(),
  style: oneOf(["hum", "chime", "pluck"]).optional(),
  tempo: int({ min: 40, max: 240 }).optional(),
  notes: arr(
    obj({
      note: str({ max: 8 }),
      beats: num({ min: 0.25, max: 8 }),
    }),
    { min: 1, max: 64 },
  ).optional(),
  title: str({ max: 80 }).optional(),
});

function audioTool(deps: ToolDeps): NativeTool {
  return defineTool(
    "audio",
    "Play a sample-exact metronome, a short hum/chime/pluck tune, or a procedural ambient soundscape (rain, pink, brown, ocean, campfire, lullaby), or stop current playback.",
    AUDIO_INPUT,
    (args, context, raw) => {
      const fields: Record<string, readonly string[]> = {
        metronome: ["op", "bpm", "beats", "duration_s"],
        tune: ["op", "style", "tempo", "notes", "title"],
        ambient: ["op", "kind", "duration_s", "sleep_dim"],
        stop: ["op"],
      };
      onlyKeys(expectObject(raw, "audio"), fields[args.op] ?? ["op"], "audio");
      const companionId = deps.companionFor(context.sessionID);
      if (companionId === undefined) throw new ToolInputError("companion_id is required");

      return deps.gate.mutate(context.sessionID, context.signal, async () => {
        const audio = deps.audio;
        if (audio === undefined) throw new ToolInputError("audio is unavailable");
        if (args.op === "metronome") {
          if (args.bpm === undefined) throw new ToolInputError("bpm is required");
          const dur = args.duration_s ?? 120;
          if (dur > 300) throw new ToolInputError("audio.duration_s must be an integer from 5 to 300");
          return textResult(
            await audio.metronome(companionId, args.bpm, args.beats ?? 4, dur),
          );
        }
        if (args.op === "tune") {
          return textResult(
            await audio.tune(
              companionId,
              args.tempo ?? 100,
              args.style ?? "hum",
              tuneNotes(args.notes),
              args.title,
            ),
          );
        }
        if (args.op === "ambient") {
          if (audio.ambient === undefined) throw new ToolInputError("ambient audio is unavailable");
          const dur = args.duration_s ?? 600;
          if (dur < 10 || dur > 3600) throw new ToolInputError("audio.duration_s must be an integer from 10 to 3600");
          return textResult(
            await audio.ambient(companionId, args.kind ?? "rain", dur, args.sleep_dim ?? false),
          );
        }
        return textResult(await audio.stop(companionId));
      });
    },
  );
}

const EMIT_INPUT = obj({
  to: str({ max: 128 }).optional(),
  say: str({ max: 1000 }).optional(),
});

function emitTool(deps: ToolDeps): NativeTool {
  return defineTool("emit", "Emit a spoken line to a companion (by ID, name, or owner name) or all rooms.", EMIT_INPUT, (args, context) => {
    const event: EmitEvent = {};
    if (args.to !== undefined) {
      const raw = args.to.trim();
      const lower = raw.toLowerCase();
      if (lower === "all" || lower === "everyone" || lower === "all rooms") {
        event.to = "all";
      } else if (raw !== "") {
        const matched = resolveCompanionTarget(deps.db, raw);
        event.to = matched !== undefined ? matched.id : raw;
      }
    }
    if (event.to === undefined) {
      const self = deps.companionFor(context.sessionID);
      if (self !== undefined) event.to = self;
    }
    if (args.say !== undefined) event.say = args.say;
    if (event.say === undefined) throw new ToolInputError("emit needs say");
    return deps.gate.mutate(context.sessionID, context.signal, () => {
      deps.emit?.(event);
      return textResult({ ok: true, ...event });
    });
  });
}

const CUSTOM_ACCENTS = ["mint", "peach", "sky", "warn", "danger"] as const satisfies readonly CustomAccent[];
const LED_MODES = ["off", "on", "blink_slow", "blink_fast", "pulse"] as const satisfies readonly LedMode[];
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function paletteField(): Field<Record<string, string>> {
  return field(
    {
      type: "object",
      additionalProperties: { type: "string" },
      description: "Optional single-character to #RGB/#RRGGBB color map",
    },
    (value, name) => {
      const raw = expectObject(value, name);
      const entries = Object.entries(raw);
      if (entries.length > 32) {
        throw new ToolInputError(`${name} must contain at most 32 entries`);
      }
      const out: Record<string, string> = {};
      for (const [key, entry] of entries) {
        if (key.length !== 1) {
          throw new ToolInputError(`${name} key ${JSON.stringify(key)} must be a single character`);
        }
        if (typeof entry !== "string" || !HEX_COLOR.test(entry.trim())) {
          throw new ToolInputError(`${name}.${key} must be a #RGB or #RRGGBB hex color`);
        }
        out[key] = entry.trim();
      }
      return out;
    },
  );
}

const DISPLAY_INPUT = obj({
  action: oneOf(["card", "canvas", "brightness", "clear"]),
  heading: str({ min: 1, max: 120 }).optional(),
  title: str({ max: 60 }).optional(),
  body: str({ max: 500 }).optional(),
  caption: str({ max: 120 }).optional(),
  accent: oneOf(CUSTOM_ACCENTS).optional(),
  progress: int({ min: 0, max: 100 }).optional(),
  grid: arr(str({ max: 24 }), { min: 1, max: 24 }).optional(),
  palette: paletteField().optional(),
  level: int({ min: 0, max: 100 }).optional(),
  duration_s: num({ min: 0, max: 300 }).optional(),
});

function displayTool(deps: ToolDeps): NativeTool {
  return defineTool(
    "display",
    "Render a temporary status card or 24x24 pixel-art canvas on the companion screen, set display brightness (0..100), or clear a custom screen.",
    DISPLAY_INPUT,
    (args, context, raw) => {
      const allowedFields: Record<string, readonly string[]> = {
        card: ["action", "heading", "title", "body", "accent", "progress", "duration_s"],
        canvas: ["action", "grid", "title", "caption", "accent", "palette", "duration_s"],
        brightness: ["action", "level"],
        clear: ["action"],
      };
      onlyKeys(expectObject(raw, "display"), allowedFields[args.action] ?? ["action"], "display");
      const companionId = deps.companionFor(context.sessionID);
      if (companionId === undefined) throw new ToolInputError("companion_id is required");

      if (args.action === "card") {
        if (args.heading === undefined || args.heading.trim() === "") {
          throw new ToolInputError("display.heading is required for card");
        }
      } else if (args.action === "canvas") {
        if (args.grid === undefined || !args.grid.some((row) => row.length > 0)) {
          throw new ToolInputError("display.grid must contain at least one non-empty row");
        }
      } else if (args.action === "brightness") {
        if (args.level === undefined) {
          throw new ToolInputError("display.level is required for brightness");
        }
      }

      return deps.gate.mutate(context.sessionID, context.signal, async () => {
        const display = deps.display;
        if (display === undefined) throw new ToolInputError("display is unavailable");
        if (args.action === "card") {
          const screen: Screen = {
            kind: "custom_card",
            heading: args.heading!.trim(),
            ...(args.title === undefined ? {} : { title: args.title }),
            ...(args.body === undefined ? {} : { body: args.body }),
            ...(args.accent === undefined ? {} : { accent: args.accent }),
            ...(args.progress === undefined ? {} : { progress: args.progress }),
          };
          return textResult(await display.show(companionId, screen, args.duration_s ?? 30));
        }
        if (args.action === "canvas") {
          const screen: Screen = {
            kind: "custom_canvas",
            grid: args.grid!,
            ...(args.title === undefined ? {} : { title: args.title }),
            ...(args.caption === undefined ? {} : { caption: args.caption }),
            ...(args.accent === undefined ? {} : { accent: args.accent }),
            ...(args.palette === undefined ? {} : { palette: args.palette }),
          };
          return textResult(await display.show(companionId, screen, args.duration_s ?? 30));
        }
        if (args.action === "brightness") {
          return textResult(await display.brightness(companionId, args.level!));
        }
        return textResult(await display.clear(companionId));
      });
    },
  );
}

const LED_INPUT = obj({
  mode: oneOf(LED_MODES),
  r: int({ min: 0, max: 255 }).optional(),
  g: int({ min: 0, max: 255 }).optional(),
  b: int({ min: 0, max: 255 }).optional(),
  period_ms: int({ min: 100, max: 10000 }).optional(),
  duration_s: num({ min: 0, max: 300 }).optional(),
});

function ledTool(deps: ToolDeps): NativeTool {
  return defineTool(
    "led",
    "Control the companion hardware LED (off, on, blink_slow, blink_fast, pulse) with optional RGB color, period_ms, and auto-off duration_s.",
    LED_INPUT,
    (args, context) => {
      const companionId = deps.companionFor(context.sessionID);
      if (companionId === undefined) throw new ToolInputError("companion_id is required");

      return deps.gate.mutate(context.sessionID, context.signal, async () => {
        const led = deps.led;
        if (led === undefined) throw new ToolInputError("led is unavailable");
        const cmd: LedCommand = {
          mode: args.mode,
          ...(args.r === undefined ? {} : { r: args.r }),
          ...(args.g === undefined ? {} : { g: args.g }),
          ...(args.b === undefined ? {} : { b: args.b }),
          ...(args.period_ms === undefined ? {} : { period_ms: args.period_ms }),
        };
        return textResult(await led.set(companionId, cmd, args.duration_s));
      });
    },
  );
}
