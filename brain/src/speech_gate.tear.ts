import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { SpeculationGate, type Speculation } from "./oc_plugins.ts";
import { DeltaCapture, SpeechStream, sanitizeSpeech } from "./speech.ts";

interface App {
  gate: SpeculationGate;
  specs: Array<{ id: number; spec: Speculation; status: "open" | "promoted" | "aborted" }>;
  nextSpec: number;
  executedMutIds: number[];
  pendingMuts: Array<{ specId: number; promise: Promise<void> }>;
  speechOps: string[];
  failStart: boolean;
}

type Act =
  | { op: "begin" }
  | { op: "mutate_latest" }
  | { op: "promote_oldest" }
  | { op: "abort_oldest" }
  | { op: "abort_latest" }
  | { op: "speech_flow"; failStart: boolean; chunks: string[] };

interface Snap {
  openCount: number;
  executedMutCount: number;
}

const gateHost = host<App, Act, Record<string, unknown>, Snap>({
  open: () => ({
    gate: new SpeculationGate(),
    specs: [],
    nextSpec: 1,
    executedMutIds: [],
    pendingMuts: [],
    speechOps: [],
    failStart: false,
  }),
  act: async (app, a) => {
    switch (a.op) {
      case "begin": {
        try {
          const spec = app.gate.begin("s1");
          const id = app.nextSpec++;
          app.specs.push({ id, spec, status: "open" });
          return { ok: true, id };
        } catch {
          return { ok: false };
        }
      }
      case "mutate_latest": {
        const latest = app.specs.at(-1);
        const specId = latest?.id ?? 0;
        let ran = false;
        const p = app.gate
          .mutate("s1", undefined, async () => {
            await Promise.resolve();
            ran = true;
            app.executedMutIds.push(specId);
          })
          .catch(() => undefined);
        app.pendingMuts.push({ specId, promise: p });
        await new Promise((r) => setTimeout(r, 0));
        return { specId, ranImmediately: ran };
      }
      case "promote_oldest": {
        const entry = app.specs.find((s) => s.status === "open");
        if (entry === undefined) return { skipped: true };
        entry.status = "promoted";
        app.gate.promote(entry.spec);
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true, id: entry.id };
      }
      case "abort_oldest": {
        const entry = app.specs.find((s) => s.status === "open") ?? app.specs[0];
        if (entry === undefined) return { skipped: true };
        if (entry.status === "open") entry.status = "aborted";
        app.gate.abort(entry.spec);
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true, id: entry.id };
      }
      case "abort_latest": {
        const entry = app.specs.at(-1);
        if (entry === undefined) return { skipped: true };
        if (entry.status === "open") entry.status = "aborted";
        app.gate.abort(entry.spec);
        await new Promise((r) => setTimeout(r, 0));
        return { ok: true, id: entry.id };
      }
      case "speech_flow": {
        const ops: string[] = [];
        const edge = {
          speakStart: async () => {
            await Promise.resolve();
            if (a.failStart) throw new Error("edge busy");
            ops.push("start");
          },
          speakChunk: (_t: string, _s: number, text: string) => {
            ops.push(`chunk:${text}`);
          },
          speakEnd: () => {
            ops.push("end");
          },
        };
        const stream = new SpeechStream(edge, "t1", "juniper", 1);
        const cap = new DeltaCapture();
        cap.commit(stream);
        for (const chunk of a.chunks) cap.push(chunk);
        let err = false;
        try {
          await stream.end();
        } catch {
          err = true;
        }
        return { ops, err, failStart: a.failStart, input: a.chunks.join("") };
      }
    }
  },
  observe: (app) => ({
    openCount: app.specs.filter((s) => s.status === "open").length,
    executedMutCount: app.executedMutIds.length,
  }),
  close: (app) => {
    app.gate.close();
  },
});

export default test<Act, Record<string, never>, { gate: typeof gateHost }>({
  id: "speculation-gate-and-speech-stream",
  maxSteps: 14,
  concurrency: 3,
  hosts: { gate: gateHost },
  state: () => ({}),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "begin" }, 2),
      choice<Act>({ op: "mutate_latest" }, 2),
      choice<Act>({ op: "promote_oldest" }),
      choice<Act>({ op: "abort_oldest" }),
      choice<Act>({ op: "abort_latest" }),
      choice<Act>({ op: "speech_flow", failStart: false, chunks: ["Hello. ", "World!"] }),
      choice<Act>({ op: "speech_flow", failStart: true, chunks: ["Hello. ", "World!"] }),
      choice<Act>({ op: "speech_flow", failStart: false, chunks: ["[silent]", "   "] }),
      choice<Act>({
        op: "speech_flow",
        failStart: false,
        chunks: [
          "Try Printables, MakerWorld, or Thingiverse for 3D-printable models; ",
          "MakerWorld often has ready-to-slice 3MF files. ",
          "Orca Slicer can also open STL and 3MF files—what kind of model are you looking for? ",
          "Once upon a time, on a sunny green hill overlooking the sparkling sea, lived a curious little pterodactyl named Pip. ",
          "Pip loved collecting shiny pebbles, smooth shells, and tiny gears after big storms!",
        ],
      }),
    ];
  },
  act(w, a) {
    w.hosts.gate.send(a);
  },
  reply(_w, sent, reply) {
    if (sent.action.op === "speech_flow") {
      const r = reply as { ops: string[]; err: boolean; failStart: boolean; input: string };
      if (r.failStart) {
        assert(r.err === true, "failed-speakStart-rejects-end", "speakStart error was swallowed");
        assert(!r.ops.some((o) => o.startsWith("chunk:")), "no-chunk-after-failed-start", `emitted ${r.ops.join(",")}`);
        assert(!r.ops.includes("end"), "no-end-after-failed-start", `emitted ${r.ops.join(",")}`);
      } else if (r.ops.length > 0) {
        expect(r.ops[0], "speech-starts-first").toEqual("start");
        expect(r.ops.at(-1), "speech-ends-last").toEqual("end");
        const emitted = r.ops
          .filter((o) => o.startsWith("chunk:"))
          .map((o) => o.slice("chunk:".length))
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        expect(emitted, "speech-conserves-full-text").toEqual(sanitizeSpeech(r.input));
      }
    }
  },
  check(w) {
    const app = w.apps.gate;
    // Never execute a mutation whose speculation was aborted!
    for (const spec of app.specs) {
      if (spec.status === "aborted") {
        assert(
          !app.executedMutIds.includes(spec.id),
          "aborted-speculation-never-mutates",
          `aborted speculation #${spec.id} executed a mutation`,
        );
      }
    }
  },
});
