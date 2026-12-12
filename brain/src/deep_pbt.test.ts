// Deep property-based tests covering parsers, codecs, matchers, timers,
// sanitization, URL validation, and capture pruning across Lark brain.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { captureOwner, pruneCaptures } from "./capture.ts";
import { parseSlashCommand } from "./dc_commands.ts";
import { shortenDeltaChatInvite } from "./deltachat.ts";
import { formatModelSpec, parseModelSpec } from "./opencode.ts";
import { parseRouteOutput } from "./remote.ts";
import { sanitizeSpeech } from "./speech.ts";
import { evalPassage, flagsMap, flagsSlice, matchChoice, parseTwee, slugFromTitle } from "./stories.ts";
import { formatLocalTime, parseTimerAt } from "./timers.ts";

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

const flagNameGen = gen
  .tuple(
    gen.constantFrom("a", "b", "c", "d", "_"),
    strFrom("abcdefgh012_", 0, 7),
  )
  .map(([head, tail]) => `${head}${tail}`);

const flagValGen = gen.oneOf(
  gen.bool(),
  gen.int({ min: -50, max: 50 }),
);

const nonBlankText = strFrom("abcdefghijklmnopqrstuvwxyz 0123.,!?", 1, 50).map((s) =>
  s.trim() === "" ? "text" : s,
);

propTest(
  "PBT: parseTwee + evalPassage + flagsMap/flagsSlice round-trip on generated graphs",
  property(
    nonBlankText,
    flagNameGen,
    flagNameGen,
    flagValGen,
    flagValGen,
    nonBlankText,
    nonBlankText,
    (title, flagA, flagB, valA, valB, bodyStart, bodyEnd) => {
      const twee = [
        ":: StoryTitle",
        title,
        "",
        ":: Start",
        `<<set $${flagA} to ${String(valA)}>>`,
        `<<if $${flagA}>>${bodyStart}<<else>>Fallback text.<<endif>>`,
        "[[Go -> Ending]]",
        "",
        ':: Ending {"end": true}',
        `<<set $${flagB} to ${String(valB)}>>`,
        bodyEnd,
      ].join("\n");
      const story = parseTwee(twee);
      assert.equal(story.title, title.trim());
      assert.equal(story.passages.length, 2);

      const flags = flagsSlice(story);
      const startEval = evalPassage(story, story.start, flags);
      assert.equal(startEval.choices.length, 1);
      const nextTarget = startEval.choices[0]?.target ?? -1;
      assert.equal(nextTarget, 1);

      const serialized = flagsMap(story, flags);
      const restored = flagsSlice(story, serialized);
      const endEval = evalPassage(story, nextTarget, restored);
      assert.equal(endEval.choices.length, 0);
      assert.ok(endEval.text.includes(bodyEnd.trim()));

      const slug = slugFromTitle(title);
      assert.ok(slug.length > 0 && slug.length <= 40);
    },
  ),
);

propTest(
  "PBT: parseTwee rejects non-finite numbers and arbitrary malformed inputs cleanly",
  property(
    gen.oneOf(
      strFrom("abc: []<>{}\"$0123\n|->/!trefalse", 0, 140),
      gen.constantFrom(
        ":: StoryTitle\nInf\n\n:: Start {\"end\": true}\n<<set $x to Infinity>>\nDone.\n",
        ":: StoryTitle\nNegInf\n\n:: Start {\"end\": true}\n<<set $x to -Infinity>>\nDone.\n",
        ":: StoryTitle\nSpaces\n\n:: Start {\"end\": true}\n<<set $x to 1e999>>\nDone.\n",
      ),
    ),
    (raw) => {
      let story: ReturnType<typeof parseTwee> | undefined;
      try {
        story = parseTwee(raw);
      } catch (err) {
        assert.ok(err instanceof Error);
        return;
      }
      assert.ok(story.title.length > 0);
      assert.ok(story.passages.length >= 1 && story.passages.length <= 64);
      assert.ok(story.start >= 0 && story.start < story.passages.length);
      const flags = flagsSlice(story);
      for (let i = 0; i < story.passages.length; i++) {
        const res = evalPassage(story, i, flags);
        assert.ok(res.choices.length <= 3);
      }
      const map = flagsMap(story, flags);
      for (const v of Object.values(map)) {
        if (typeof v === "number") assert.ok(Number.isFinite(v), `non-finite number flag ${v} in story`);
      }
    },
  ),
);

propTest(
  "PBT: matchChoice always returns valid bounds and is deterministic",
  property(
    gen.array(
      strFrom("abcdefghijklmnopqrstuvwxyz '", 3, 28).map((s) => (s.trim().length < 3 ? "choice" : s)),
      { minLength: 1, maxLength: 3 },
    ),
    strFrom("abcdefghijklmnopqrstuvwxyz 123'!?.,-", 0, 50),
    (labels, utterance) => {
      const choices = labels.map((label, i) => ({ label, target: i }));
      const res = matchChoice(utterance, choices);
      if (res.matched) {
        assert.ok(res.index >= 0 && res.index < choices.length, `out of bounds index ${res.index}`);
      } else {
        assert.equal(res.index, 0);
      }
      assert.deepEqual(matchChoice(utterance, choices), res);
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
