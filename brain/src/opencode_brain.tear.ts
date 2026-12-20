// Deep Tear model driving the REAL embedded @opencode/sdk Brain, SQLite,
// SpeculationGate, psychoscript Code Mode, stall/error failover, and live
// model hot-swapping under concurrency: 2.
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { LarkDb } from "./db.ts";
import { Brain, SpeculationAbortedError } from "./opencode.ts";
import { TimerScheduler } from "./timers.ts";

interface WireMessage {
  role: string;
  content?: string | Array<{ type: string; text?: string }>;
}

interface WireRequest {
  model?: string;
  messages?: WireMessage[];
  tools?: Array<{ function?: { name?: string } }>;
}

function textOf(message: WireMessage | undefined): string {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => (part.type === "text" ? part.text ?? "" : "")).join("");
  }
  return "";
}

function lastPromptIndex(request: WireRequest): number {
  const messages = request.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    if (textOf(message).startsWith("<system-update>")) continue;
    return i;
  }
  return -1;
}

function lastUser(request: WireRequest): string {
  const index = lastPromptIndex(request);
  return index < 0 ? "" : textOf((request.messages ?? [])[index]);
}

function afterLastUserTool(request: WireRequest): boolean {
  const messages = request.messages ?? [];
  return messages.slice(lastPromptIndex(request) + 1).some((message) => message.role === "tool");
}

class ControllableMockLLM {
  readonly requests: WireRequest[] = [];
  readonly #server: http.Server;
  baseURL = "";
  #callSeq = 0;

  constructor() {
    this.#server = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        let parsed: WireRequest = {};
        try {
          parsed = JSON.parse(body) as WireRequest;
        } catch {
          parsed = {};
        }
        this.requests.push(parsed);
        response.on("error", () => undefined);

        const prompt = lastUser(parsed);
        // Simulate HTTP 503 on primary for FAILOVER_503 prompts
        if (prompt.includes("FAILOVER_503") && parsed.model === "m1") {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "overloaded" } }));
          return;
        }

        response.writeHead(200, { "content-type": "text/event-stream" });
        const send = (chunk: unknown): void => {
          if (!response.destroyed) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
        };
        const base = { id: "chatcmpl-tear", object: "chat.completion.chunk", created: 1, model: parsed.model ?? "mock" };
        const finish = (): void => {
          send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
          response.write("data: [DONE]\n\n");
          response.end();
        };

        const tools = parsed.tools ?? [];
        if (tools.length === 0) {
          send({ ...base, choices: [{ index: 0, delta: { content: "Title" }, finish_reason: null }] });
          finish();
          return;
        }

        if (afterLastUserTool(parsed)) {
          send({ ...base, choices: [{ index: 0, delta: { content: "Tool done." }, finish_reason: null }] });
          finish();
          return;
        }

        const call = (name: string, args: unknown): void => {
          send({
            ...base,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_${++this.#callSeq}`,
                      type: "function",
                      function: { name, arguments: JSON.stringify(args) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          });
          send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
          response.write("data: [DONE]\n\n");
          response.end();
        };

        if (prompt.includes("STALL_PRIMARY") && parsed.model === "m1") {
          setTimeout(() => {
            if (response.destroyed) return;
            send({ ...base, choices: [{ index: 0, delta: { content: "too late" }, finish_reason: null }] });
            finish();
          }, 1800);
          return;
        }

        if (prompt.includes("SLOW_ABORT")) {
          send({ ...base, choices: [{ index: 0, delta: { content: "Half" }, finish_reason: null }] });
          setTimeout(() => {
            if (response.destroyed) return;
            send({ ...base, choices: [{ index: 0, delta: { content: " way." }, finish_reason: null }] });
            finish();
          }, 250);
          return;
        }

        if (prompt.includes("CODEMODE_PATCH")) {
          call("execute", {
            code: `
              const s = await tools.lark.state({ include: ["me"] });
              await tools.lark.patch({ companion: { form: "silver fox" } });
              return s.me.name;
            `,
          });
          return;
        }

        if (prompt.includes("SPEC_ABORT_")) {
          call("lark_patch", { companion: { name: "BAD_ABORTED_NAME" } });
          return;
        }

        if (prompt.includes("SPEC_PROMOTE")) {
          call("lark_patch", { companion: { form: "promoted owl" } });
          return;
        }

        send({ ...base, choices: [{ index: 0, delta: { content: `OK(${parsed.model ?? "?"})` }, finish_reason: null }] });
        finish();
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => this.#server.listen(0, "127.0.0.1", r));
    const address = this.#server.address();
    if (address === null || typeof address === "string") throw new Error("mock server has no port");
    this.baseURL = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.#server.close(() => r()));
  }

  reset(): void {
    this.requests.length = 0;
  }
}

async function drainTurn(gen: AsyncGenerator<{ type: "delta"; text: string }, { text: string; model: { id: string } }>): Promise<{ text: string; modelId: string }> {
  let step = await gen.next();
  while (!step.done) step = await gen.next();
  return { text: step.value.text, modelId: step.value.model.id };
}

interface BrainApp {
  dir: string;
  db: LarkDb;
  timers: TimerScheduler;
  llm: ControllableMockLLM;
  brain: Brain;
  sessA: string;
  sessB: string;
  turnSeq: number;
  abortedSpecMarkers: string[];
  stateViolation: string | undefined;
}

type BrainAction =
  | { op: "turn_plain"; session: "A" | "B" }
  | { op: "turn_codemode" }
  | { op: "turn_stall" }
  | { op: "turn_503" }
  | { op: "turn_abort_midstream" }
  | { op: "spec_abort"; delayMs: 0 | 60 }
  | { op: "spec_promote" }
  | { op: "swap_models"; swap: boolean }
  | { op: "set_companion" };

interface BrainSnap {
  cakeName: string;
  cakeForm: string;
  primaryModel: string;
  dbPrimaryMeta: string | undefined;
  stateViolation: string | undefined;
  abortedMarkerInHistory: string | undefined;
  duplicateStallUserCount: number;
}

const brainHost = host<BrainApp, BrainAction, Record<string, unknown>, BrainSnap>({
  async open() {
    const dir = mkdtempSync(join(tmpdir(), "lark-tear-brain-"));
    const db = new LarkDb(join(dir, "lark.db"));
    db.upsertCompanion({ id: "cake", name: "Cake", form: "cat", personality: "bright", voice: "juniper", configured: true });
    db.upsertCompanion({ id: "moss", name: "Moss", form: "turtle", personality: "calm", voice: "sterling", configured: true });
    const timers = new TimerScheduler(db, { onFire: () => undefined, minSeconds: 0.01 });
    const llm = new ControllableMockLLM();
    await llm.start();
    const brain = await Brain.create({
      directory: dir,
      dataDir: join(dir, "data"),
      db,
      timers,
      agentFile: resolve(import.meta.dirname, "../../agents/lark.md"),
      provider: { id: "mock", baseURL: llm.baseURL, models: ["m1", "m2", "m3"] },
      models: { primary: "mock/m1", fallback: "mock/m2", deep: "mock/m3" },
      stallMs: 650,
    });
    const sessA = await brain.createSession({ id: "cake", name: "Cake", ownerName: "Sam", personality: "bright" });
    const sessB = await brain.createSession({ id: "moss", name: "Moss", ownerName: "Leo", personality: "calm" });
    return {
      dir,
      db,
      timers,
      llm,
      brain,
      sessA,
      sessB,
      turnSeq: 0,
      abortedSpecMarkers: [],
      stateViolation: undefined,
    };
  },

  async close(app) {
    app.timers.stop();
    await app.brain.close();
    app.db.close();
    await app.llm.stop();
    rmSync(app.dir, { recursive: true, force: true });
  },

  async act(app, action) {
    const seq = ++app.turnSeq;
    const footer = `[state: now: Tue 2026-12-01 10:${String(seq % 60).padStart(2, "0")} AM (UTC) · seq: ${seq}]`;
    const checkStateFooters = (): void => {
      for (const req of app.llm.requests) {
        if ((req.tools ?? []).length === 0) continue;
        const users = (req.messages ?? []).filter((m) => m.role === "user" && !textOf(m).startsWith("<system-update>"));
        let count = 0;
        for (const u of users) {
          if (textOf(u).includes("[state:")) count++;
        }
        if (count > 1) {
          app.stateViolation = `found ${count} [state:...] blocks across ${users.length} user messages`;
        }
      }
    };

    try {
      switch (action.op) {
        case "turn_plain": {
          const sid = action.session === "A" ? app.sessA : app.sessB;
          const res = await drainTurn(app.brain.runTurn({ sessionID: sid, text: `Hello ${seq}\n${footer}` }));
          checkStateFooters();
          return { text: res.text, model: res.modelId };
        }
        case "turn_codemode": {
          const res = await drainTurn(app.brain.runTurn({ sessionID: app.sessA, text: `CODEMODE_PATCH ${seq}\n${footer}` }));
          checkStateFooters();
          return { text: res.text };
        }
        case "turn_stall": {
          const res = await drainTurn(app.brain.runTurn({ sessionID: app.sessA, text: `STALL_PRIMARY_${seq}\n${footer}` }));
          checkStateFooters();
          return { text: res.text, model: res.modelId };
        }
        case "turn_503": {
          const res = await drainTurn(app.brain.runTurn({ sessionID: app.sessA, text: `FAILOVER_503_${seq}\n${footer}` }));
          checkStateFooters();
          return { text: res.text, model: res.modelId };
        }
        case "turn_abort_midstream": {
          const controller = new AbortController();
          const gen = app.brain.runTurn({ sessionID: app.sessA, text: `SLOW_ABORT_${seq}\n${footer}` }, controller.signal);
          setTimeout(() => controller.abort(new Error("user cancel")), 40);
          try {
            await drainTurn(gen);
          } catch {
            // Expected abort error.
          }
          checkStateFooters();
          return { aborted: true };
        }
        case "spec_abort": {
          const marker = `SPEC_ABORT_${seq}`;
          app.abortedSpecMarkers.push(marker);
          const handle = app.brain.startSpeculate({ sessionID: app.sessA, text: `${marker}\n${footer}` });
          if (action.delayMs > 0) await new Promise((r) => setTimeout(r, action.delayMs));
          handle.abort(new SpeculationAbortedError("tear abort"));
          try {
            await handle.result;
          } catch {
            // Expected SpeculationAbortedError.
          }
          // Wait briefly for revert cleanup to settle
          await new Promise((r) => setTimeout(r, 80));
          checkStateFooters();
          return { abortedMarker: marker };
        }
        case "spec_promote": {
          const handle = app.brain.startSpeculate({ sessionID: app.sessA, text: `SPEC_PROMOTE_${seq}\n${footer}` });
          await new Promise((r) => setTimeout(r, 40));
          handle.promote();
          const res = await handle.result;
          checkStateFooters();
          return { text: res.text };
        }
        case "swap_models": {
          const cfg = action.swap
            ? app.brain.setModels({ primary: "mock/m2", fallback: "mock/m1" })
            : app.brain.setModels({ reset: true });
          return { primary: cfg.primary };
        }
        case "set_companion": {
          await app.brain.setCompanion(app.sessA, { id: "cake", name: "Cake", ownerName: `Sam${seq}`, personality: `bright v${seq}` });
          return { updated: true };
        }
      }
    } catch (error) {
      checkStateFooters();
      return { error: error instanceof Error ? error.message : String(error) };
    }
  },

  async observe(app) {
    const cake = app.db.getCompanion("cake");
    const models = app.brain.models();
    const msgs = await app.brain.sessionMessages(app.sessA);
    const serialized = JSON.stringify(msgs);
    const abortedMarkerInHistory = app.abortedSpecMarkers.find((m) => serialized.includes(m));
    // Check if any STALL_PRIMARY_N marker appears more than once in user messages
    const stallMatches = serialized.match(/STALL_PRIMARY_\d+/g) ?? [];
    const seen = new Set<string>();
    let duplicateStallUserCount = 0;
    for (const m of stallMatches) {
      if (seen.has(m)) duplicateStallUserCount++;
      seen.add(m);
    }
    return {
      cakeName: cake?.name ?? "",
      cakeForm: cake?.form ?? "",
      primaryModel: models.primary,
      dbPrimaryMeta: app.db.getMeta("model:primary"),
      stateViolation: app.stateViolation,
      abortedMarkerInHistory,
      duplicateStallUserCount,
    };
  },
});

export default test<BrainAction, undefined, { brain: typeof brainHost }>({
  id: "opencode-brain-live",
  concurrency: 2,
  maxSteps: 8,
  hosts: { brain: brainHost },
  choices(): Choice<BrainAction>[] {
    return [
      choice({ op: "turn_plain", session: "A" }, 3),
      choice({ op: "turn_plain", session: "B" }, 2),
      choice({ op: "turn_codemode" }, 2),
      choice({ op: "turn_stall" }),
      choice({ op: "turn_503" }),
      choice({ op: "turn_abort_midstream" }),
      choice({ op: "spec_abort", delayMs: 0 }, 2),
      choice({ op: "spec_abort", delayMs: 60 }, 2),
      choice({ op: "spec_promote" }),
      choice({ op: "swap_models", swap: true }),
      choice({ op: "swap_models", swap: false }),
      choice({ op: "set_companion" }),
    ];
  },
  act(w, a) {
    w.hosts.brain.send(a);
  },
  check(w) {
    const snap = w.snapshots.brain;
    assert(
      snap.cakeName !== "BAD_ABORTED_NAME",
      "aborted-speculation-never-mutates-db",
      "aborted speculation mutated companion name to BAD_ABORTED_NAME",
    );
    expect(snap.stateViolation, "single-state-footer-per-request").toEqual(undefined);
    expect(snap.abortedMarkerInHistory, "aborted-speculation-reverted-from-session").toEqual(undefined);
    expect(snap.duplicateStallUserCount, "stall-failover-no-duplicate-prompts").toEqual(0);
    if (snap.dbPrimaryMeta !== undefined) {
      expect(snap.primaryModel, "model-override-matches-db").toEqual(snap.dbPrimaryMeta);
    }
  },
});
