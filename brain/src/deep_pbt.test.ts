// Deep property-based tests covering parsers, codecs, matchers, timers,
// sanitization, URL validation, capture pruning, and cross-layer contracts.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { captureOwner, pruneCaptures } from "./capture.ts";
import { parseSlashCommand } from "./dc_commands.ts";
import { shortenDeltaChatInvite } from "./deltachat.ts";
import { TTS_MAX_LEAD_MS } from "./edge/playback.ts";
import { VOICE_CATALOG } from "./edge/voices.ts";
import { matchFastPath } from "./fast_path.ts";
import { formatModelSpec, parseModelSpec } from "./opencode.ts";
import { parseRouteOutput } from "./remote.ts";
import { VOICES } from "./router_ui.ts";
import { DeltaCapture, SpeechStream, sanitizeSpeech } from "./speech.ts";
import { formatLocalTime, nextRecurringFireAt, parseTimerAt } from "./timers.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

const strFrom = (alphabet: string, minLength: number, maxLength: number) =>
  gen
    .array(gen.constantFrom(...alphabet.split("")), { minLength, maxLength })
    .map((chars) => chars.join(""));

propTest(
  "PBT: sanitizeSpeech is idempotent and strips all forbidden syntax",
  property(
    strFrom("abcXYZ 0123\n\t*_#`>[]silentSILENT().,!?", 0, 160),
    (text) => {
      const once = sanitizeSpeech(text);
      const twice = sanitizeSpeech(once);
      assert.equal(twice, once, `not idempotent: ${JSON.stringify(once)} -> ${JSON.stringify(twice)}`);
      assert.equal(once, once.trim(), "leading/trailing whitespace survived");
      assert.ok(!/[*_#`>]/.test(once), `forbidden markdown char survived in ${JSON.stringify(once)}`);
      assert.ok(!/\[silent\]/i.test(once), `[silent] survived in ${JSON.stringify(once)}`);
      assert.ok(!/\s{2,}/.test(once), `collapsed whitespace failed in ${JSON.stringify(once)}`);
    },
  ),
);

const modelToken = strFrom("abcdefghijklmnopqrstuvwxyz0123456789._-", 1, 20);

propTest(
  "PBT: parseModelSpec and formatModelSpec round-trip cleanly",
  property(
    modelToken,
    modelToken,
    gen.option(modelToken),
    (provider, model, variant) => {
      const raw = variant === null ? `${provider}/${model}` : `${provider}/${model}#${variant}`;
      const parsed = parseModelSpec(raw);
      assert.equal(parsed.providerID, provider);
      assert.equal(parsed.id, model);
      assert.equal(parsed.variant, variant === null ? undefined : variant);
      assert.equal(formatModelSpec(parsed), raw);
    },
  ),
);

propTest(
  "PBT: parseModelSpec rejects malformed strings without crashing",
  property(
    strFrom("ab/# \t\n:", 0, 40),
    (raw) => {
      let ok = false;
      try {
        const spec = parseModelSpec(raw);
        ok = true;
        assert.ok(spec.providerID.length > 0 && spec.id.length > 0);
        assert.equal(parseModelSpec(formatModelSpec(spec)).providerID, spec.providerID);
      } catch {
        assert.equal(ok, false);
      }
    },
  ),
);

propTest(
  "PBT: parseSlashCommand invariants on arbitrary text",
  property(
    strFrom("/abcXYZ 123\t\n\r!?", 0, 70),
    (text) => {
      const cmd = parseSlashCommand(text);
      const trimmed = text.trim();
      if (!trimmed.startsWith("/")) {
        assert.equal(cmd.name, "");
        assert.equal(cmd.arg, trimmed);
      } else {
        assert.ok(cmd.name.startsWith("/"));
        assert.equal(cmd.name, cmd.name.toLowerCase());
        assert.ok(!/[ \t\n\r]/.test(cmd.name));
        assert.equal(cmd.arg, cmd.arg.trim());
      }
    },
  ),
);

propTest(
  "PBT: parseTimerAt and formatLocalTime round-trip for valid local timestamps",
  property(
    gen.int({ min: 2025, max: 2035 }),
    gen.int({ min: 1, max: 12 }),
    gen.int({ min: 1, max: 28 }),
    gen.int({ min: 0, max: 23 }),
    gen.int({ min: 0, max: 59 }),
    gen.int({ min: 0, max: 59 }),
    (year, month, day, hour, minute, second) => {
      const pad = (n: number) => String(n).padStart(2, "0");
      const raw = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}`;
      const parsed = parseTimerAt(raw);
      assert.equal(formatLocalTime(parsed), raw);
    },
  ),
);

propTest(
  "PBT: parseRouteOutput only accepts valid HTTPS DNS hostnames",
  property(
    strFrom("https:/a-z0-9. \n<>\"'@!_", 0, 90),
    (raw) => {
      const parsed = parseRouteOutput(raw);
      if (parsed !== undefined) {
        assert.ok(parsed.url.startsWith("https://"));
        const host = parsed.url.slice("https://".length);
        assert.ok(host.includes("."));
        assert.ok(!/[<>'"\s]/.test(parsed.url));
        assert.ok(parsed.routeName.length > 0);
        assert.ok(!/^\d+\.\d+\.\d+\.\d+$/.test(host), `accepted IP literal ${host}`);
      }
    },
  ),
);

propTest(
  "PBT: shortenDeltaChatInvite is idempotent and never crashes",
  property(
    strFrom("abcdefghijklmnopqrstuvwxyz0123456789:?=&/#._-", 0, 60),
    (code) => {
      const out = shortenDeltaChatInvite(code);
      assert.equal(typeof out, "string");
      assert.equal(shortenDeltaChatInvite(out), out, "shortenDeltaChatInvite should be idempotent");
    },
  ),
);

propTest(
  "PBT: pruneCaptures enforces maxBytes and never deletes unrelated files",
  property(
    gen.array(gen.int({ min: 10, max: 200 }), { minLength: 1, maxLength: 8 }),
    gen.int({ min: 0, max: 500 }),
    (sizes, maxBytes) => {
      const dir = mkdtempSync(join(tmpdir(), "lark-pbt-prune-"));
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "keep-me.txt"), "do not delete");
        const now = Date.now();
        sizes.forEach((size, idx) => {
          const base = `capture-cake-20260101-00000${idx}`;
          const wav = join(dir, `${base}.wav`);
          writeFileSync(wav, Buffer.alloc(size));
          const ts = new Date(now - (sizes.length - idx) * 1000);
          utimesSync(wav, ts, ts);
        });
        pruneCaptures(dir, 60_000, maxBytes);
        const remaining = readdirSync(dir);
        assert.ok(remaining.includes("keep-me.txt"), "unrelated file was deleted");
        let capBytes = 0;
        for (const name of remaining) {
          if (captureOwner(name) !== undefined) {
            const idx = Number(name.slice(-5, -4));
            capBytes += sizes[idx] ?? 0;
          }
        }
        assert.ok(capBytes <= maxBytes, `remaining capture bytes ${capBytes} > maxBytes ${maxBytes}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  ),
);

// ---- Streaming speech conservation PBT --------------------------------------

const sentenceWordGen = gen.constantFrom(
  "hello", "pterodactyl", "Orca", "Slicer", "3MF", "Printables", "MakerWorld",
  "world", "compass", "lantern", "clockwork", "friendly", "Bazzite",
);
const punctGen = gen.constantFrom(" ", ", ", "; ", ". ", "! ", "? ", "—", " ", "\n");

propTest(
  "PBT: SpeechStream + DeltaCapture conserves all words across long texts and random delta splits",
  property(
    gen.array(gen.tuple(sentenceWordGen, punctGen), { minLength: 1, maxLength: 90 }),
    gen.int({ min: 0, max: 30 }),
    gen.array(gen.int({ min: 1, max: 35 }), { minLength: 1, maxLength: 40 }),
    async (pairs, preCommitPieces, sliceLens) => {
      const full = pairs.map(([w, p]) => `${w}${p}`).join("");
      const deltas: string[] = [];
      let pos = 0;
      let li = 0;
      while (pos < full.length) {
        const step = sliceLens[li % sliceLens.length] ?? 7;
        deltas.push(full.slice(pos, pos + step));
        pos += step;
        li++;
      }

      const ops: string[] = [];
      const chunks: string[] = [];
      const edge = {
        speakStart: () => {
          ops.push("start");
        },
        speakChunk: (_t: string, _s: number, text: string) => {
          ops.push("chunk");
          chunks.push(text);
        },
        speakEnd: () => {
          ops.push("end");
        },
      };
      const stream = new SpeechStream(edge, "t1", "juniper", 1);
      const capture = new DeltaCapture();
      const splitAt = Math.min(preCommitPieces, deltas.length);
      for (let i = 0; i < splitAt; i++) capture.push(deltas[i] ?? "");
      capture.commit(stream);
      for (let i = splitAt; i < deltas.length; i++) capture.push(deltas[i] ?? "");
      await stream.end();

      const expected = sanitizeSpeech(full);
      if (expected === "") {
        assert.deepEqual(ops, []);
        return;
      }
      assert.equal(ops[0], "start");
      assert.equal(ops.at(-1), "end");
      assert.equal(ops.filter((o) => o === "start").length, 1);
      for (const c of chunks) {
        assert.ok(c.length > 0 && c === sanitizeSpeech(c), `unsanitized chunk ${JSON.stringify(c)}`);
      }
      assert.equal(chunks.join(" ").replace(/\s+/g, " ").trim(), expected);
    },
  ),
);

// ---- Cross-layer architectural contracts ------------------------------------
// Guard invariants spanning TS edge, C firmware, Brain UI, CLI, and agent prompt.

test("Contract: TS edge TTS_MAX_LEAD_MS stays safely inside firmware TTS_BUFFER_MS", () => {
  const mediaC = readFileSync(join(REPO_ROOT, "firmware/main/media.c"), "utf8");
  const bufMatch = /TTS_BUFFER_MS\s*=\s*(\d+)/.exec(mediaC);
  assert.ok(bufMatch !== null, "TTS_BUFFER_MS constant missing from firmware/main/media.c");
  const bufMs = Number(bufMatch[1]);
  assert.ok(TTS_MAX_LEAD_MS > 0, `TTS_MAX_LEAD_MS must be > 0, got ${TTS_MAX_LEAD_MS}ms`);
  assert.ok(
    TTS_MAX_LEAD_MS + 4000 <= bufMs,
    `TTS_MAX_LEAD_MS (${TTS_MAX_LEAD_MS}ms) leaves <4s headroom inside firmware TTS_BUFFER_MS (${bufMs}ms)`,
  );
});

test("Contract: firmware never passes a sub-tick literal (<10ms at 100Hz) to pdMS_TO_TICKS", () => {
  const dir = join(REPO_ROOT, "firmware/main");
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".c") && !name.endsWith(".h")) continue;
    const raw = readFileSync(join(dir, name), "utf8");
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const match of code.matchAll(/pdMS_TO_TICKS\(\s*(\d+)\s*\)/g)) {
      const ms = Number(match[1]);
      assert.ok(
        ms >= 10,
        `firmware/main/${name} calls pdMS_TO_TICKS(${ms}) which evaluates to 0 ticks at CONFIG_FREERTOS_HZ=100`,
      );
    }
  }
});

test("Contract: voice catalog stays in sync across edge/voices.ts, router_ui.ts, and agents/lark.md", () => {
  const agentMd = readFileSync(join(REPO_ROOT, "agents/lark.md"), "utf8");
  const edgeIds = VOICE_CATALOG.map((v) => v.id);
  const brainIds = VOICES.map((v) => v.id);
  assert.deepEqual(brainIds, edgeIds, "Brain VOICES and edge VOICE_CATALOG diverged");
  for (const voice of VOICES) {
    assert.ok(
      agentMd.includes(`\`${voice.id}\``),
      `agents/lark.md is missing voice ID \`${voice.id}\``,
    );
  }
});

test("Contract: speech model names stay in sync across edge/edge.ts and Brain CLI", () => {
  const edgeTs = readFileSync(join(REPO_ROOT, "brain/src/edge/edge.ts"), "utf8");
  const brainCli = readFileSync(join(REPO_ROOT, "brain/src/cli.ts"), "utf8");

  const edgeBlock = /MODEL_NAMES\s*:\s*readonly\s+ModelName\[\]\s*=\s*\[([^\]]+)\]/.exec(edgeTs);
  const cliBlock = /for\s*\(\s*const\s+name\s+of\s+\[([^\]]+)\]\s*\)/.exec(brainCli);
  assert.ok(edgeBlock !== null, "MODEL_NAMES missing in brain/src/edge/edge.ts");
  assert.ok(cliBlock !== null, "model list missing in brain/src/cli.ts");
  const edgeNames = [...edgeBlock[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const cliNames = [...cliBlock[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(cliNames, edgeNames, "Brain CLI model list and edge MODEL_NAMES diverged");
});

// ---- Fast-path PBTs (including 3-way Intercom voice triggers) ---------------

const safeMessageGen = gen
  .tuple(
    strFrom("abcdefghijklmnopqrstuvwxyz", 1, 10),
    strFrom("abcdefghijklmnopqrstuvwxyz 0123456789'?!.,", 0, 70),
  )
  .map(([head, tail]) => `${head}${tail}`.trim());

propTest(
  "PBT: matchFastPath is bounded and never false-positives on conversational questions",
  property(
    strFrom("abcdefghijklmnopqrstuvwxyz 0123456789'?!.,", 0, 100),
    (utterance) => {
      const cmd = matchFastPath(utterance);
      if (cmd !== undefined && cmd.kind === "volume_set") {
        assert.ok(cmd.level >= 0 && cmd.level <= 100, `out of range volume ${cmd.level}`);
      }
      if (cmd !== undefined && cmd.kind === "intercom") {
        assert.ok(cmd.message.length > 0 && cmd.message.length <= 240);
        assert.ok(cmd.target.length > 0);
      }
      for (const pronoun of ["me", "us", "a", "the", "about"]) {
        assert.equal(
          matchFastPath(`tell ${pronoun} ${utterance || "a joke"}`),
          undefined,
          `tell ${pronoun} falsely matched intercom`,
        );
      }
    },
  ),
);

propTest(
  "PBT: matchFastPath intercom broadcast and targeted commands parse deterministically and enforce 240-char cap",
  property(
    gen.constantFrom("tell everyone", "tell all rooms", "announce to everyone", "announce all rooms", "intercom everyone", "page all rooms"),
    gen.constantFrom("tell", "intercom", "page"),
    gen.constantFrom("Mint", "Leo", "Greg", "Cake", "George", "Sam", "José"),
    safeMessageGen,
    (broadcastPrefix, targetedVerb, targetName, msg) => {
      const normalized = msg.replace(/\s+/g, " ");
      const b = matchFastPath(`${broadcastPrefix} ${msg}`);
      assert.deepEqual(b, { kind: "intercom", target: "all", message: normalized });
      assert.deepEqual(matchFastPath(`${broadcastPrefix} ${msg}`), b);

      const t = matchFastPath(`${targetedVerb} ${targetName} ${msg}`);
      assert.deepEqual(t, { kind: "intercom", target: targetName.toLowerCase(), message: normalized });

      const tooLong = "x".repeat(241);
      assert.equal(matchFastPath(`${broadcastPrefix} ${tooLong}`), undefined);
      assert.equal(matchFastPath(`${targetedVerb} ${targetName} ${tooLong}`), undefined);
    },
  ),
);

test("matchFastPath rejects bare announce without a broadcast target and matches multi-word targets", () => {
  assert.equal(matchFastPath("announce when the timer is done"), undefined);
  assert.equal(matchFastPath("announce the winner"), undefined);
  assert.deepEqual(matchFastPath("announce everyone dinner is ready"), {
    kind: "intercom",
    target: "all",
    message: "dinner is ready",
  });
  assert.deepEqual(
    matchFastPath("Tell Mary Jane come downstairs", { intercomTargets: ["Mary", "Mary Jane"] }),
    { kind: "intercom", target: "mary jane", message: "come downstairs" },
  );
  assert.deepEqual(
    matchFastPath("Tell José García, lunch is ready", { intercomTargets: ["José García"] }),
    { kind: "intercom", target: "josé garcía", message: "lunch is ready" },
  );
});

propTest(
  "PBT: nextRecurringFireAt always advances strictly after now with exact local H:M:S and weekday rules",
  property(
    gen.int({ min: 1, max: 28 }),
    gen.int({ min: 0, max: 23 }),
    gen.int({ min: 0, max: 59 }),
    gen.int({ min: 0, max: 59 }),
    gen.constantFrom("daily" as const, "weekdays" as const, "weekends" as const),
    gen.int({ min: 0, max: 14 }),
    (day, hour, minute, second, recur, offsetDays) => {
      const prev = new Date(2026, 5, day, hour, minute, second, 0);
      const now = new Date(prev.getTime() + offsetDays * 86_400_000 + 1000);
      const next = nextRecurringFireAt(prev, recur, now);
      assert.ok(next.getTime() > now.getTime(), "next occurrence must be strictly in the future");
      assert.equal(next.getHours(), hour);
      assert.equal(next.getMinutes(), minute);
      assert.equal(next.getSeconds(), second);
      const dow = next.getDay();
      if (recur === "weekdays") assert.ok(dow >= 1 && dow <= 5, `weekday rule picked day ${dow}`);
      if (recur === "weekends") assert.ok(dow === 0 || dow === 6, `weekend rule picked day ${dow}`);
    },
  ),
);
