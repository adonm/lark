// Deep property-based tests covering parsers, codecs, matchers, timers,
// sanitization, URL validation, capture pruning, and cross-layer contracts.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { CaptureStore, captureOwner, pruneCaptures } from "./capture.ts";
import { LarkDb } from "./db.ts";
import { parseSlashCommand } from "./dc_commands.ts";
import { shortenDeltaChatInvite } from "./deltachat.ts";
import { AssetCache, HOME_MENU_ITEMS, resolveHit } from "./edge/pixel/index.ts";
import { TTS_MAX_LEAD_MS } from "./edge/playback.ts";
import { PROTO_VERSION } from "./edge/proto.ts";
import type { Screen } from "./edge/types.ts";
import { VOICE_CATALOG } from "./edge/voices.ts";
import { matchFastPath } from "./fast_path.ts";
import { startHttp } from "./http.ts";
import { formatModelSpec, parseModelSpec } from "./opencode.ts";
import { RemoteManager, parseRouteOutput } from "./remote.ts";
import { Router, type RouterDc } from "./router.ts";
import type { DrawerName, TerminalState } from "./router_internal.ts";
import { VOICES, handlePointer, renderDrawer, type UiContext } from "./router_ui.ts";
import { DeltaCapture, SpeechStream, sanitizeSpeech } from "./speech.ts";
import { FakeBrain, FakeEdge } from "./testfakes.ts";
import { TimerScheduler, formatLocalTime, nextRecurringFireAt, parseTimerAt } from "./timers.ts";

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

// ---- Poteto Pyramid Architectural Contracts (A, B, C) -----------------------

const VALID_DRAWERS = new Set<DrawerName>([
  "menu",
  "intercom",
  "memories",
  "voice",
  "volume",
  "pair",
  "unpair",
  "stats",
  "detail",
]);

const SAMPLE_INVITE =
  "https://i.delta.chat/#72120f6660ef1a2151b318904197b15e&i=abcdef1234567890&s=1234567890abcdef&a=cake%40example.org";

test("Contract A: Screen reachability, valid bounds/actions, and <=3-tap Back escape on VoCat and BOX-3", async () => {
  const cache = new AssetCache();
  const noon = new Date(2026, 5, 15, 12, 0, 0);
  const geometries = [
    { name: "vocat", board: "esp-vocat", w: 360, h: 360, shape: "round" as const },
    { name: "box3", board: "esp-box-3", w: 320, h: 240, shape: "rect" as const },
  ];
  const voices = VOICES.map((v) => ({ id: v.id, label: v.name }));

  const screenVariants: ReadonlyArray<{ readonly label: string; readonly screen: Screen; readonly isHome: boolean }> = [
    { label: "home-idle", screen: { kind: "home", status: "idle" }, isHome: true },
    { label: "home-idle-timer", screen: { kind: "home", status: "idle", caption: "Pasta · 5m", show_intercom: true }, isHome: true },
    { label: "home-idle-no-intercom", screen: { kind: "home", status: "idle", show_intercom: false }, isHome: true },
    { label: "home-recording", screen: { kind: "home", status: "recording" }, isHome: true },
    { label: "home-recording-intercom", screen: { kind: "home", status: "recording", caption: "To Leo…" }, isHome: true },
    { label: "home-thinking", screen: { kind: "home", status: "thinking" }, isHome: true },
    { label: "home-speaking", screen: { kind: "home", status: "speaking" }, isHome: true },
    { label: "home-speaking-caption", screen: { kind: "home", status: "speaking", caption: "Dinner is ready!" }, isHome: true },
    { label: "menu-p0", screen: { kind: "menu", page: 0 }, isHome: false },
    { label: "menu-p1", screen: { kind: "menu", page: 1 }, isHome: false },
    { label: "menu-p2", screen: { kind: "menu", page: 2 }, isHome: false },
    {
      label: "list-intercom",
      screen: {
        kind: "list",
        title: "Intercom",
        page: 0,
        items: [
          { id: "intercom-all", label: "All rooms", detail: "1 online", icon: "intercom" },
          { id: "intercom-mint", label: "Leo (Mint)", detail: "Online", icon: "intercom" },
        ],
      },
      isHome: false,
    },
    {
      label: "list-memories",
      screen: {
        kind: "list",
        title: "Memories",
        page: 0,
        items: [
          { id: "memory-shared-tea", label: "tea", detail: "chamomile", icon: "memories" },
          { id: "memory-companion:cake-toy", label: "toy", detail: "red ball", icon: "memories" },
        ],
      },
      isHome: false,
    },
    { label: "list-memories-empty", screen: { kind: "list", title: "Memories", page: 0, items: [] }, isHome: false },
    {
      label: "list-unpair",
      screen: {
        kind: "list",
        title: "Unpair",
        page: 0,
        items: [{ id: "unpair-7", label: "Alex", detail: "alex@example.org", icon: "unpair" }],
      },
      isHome: false,
    },
    { label: "list-unpair-empty", screen: { kind: "list", title: "Unpair", page: 0, items: [] }, isHome: false },
    { label: "voice-p0", screen: { kind: "voice", current: "juniper", page: 0, voices }, isHome: false },
    { label: "voice-p1", screen: { kind: "voice", current: "juniper", page: 1, voices }, isHome: false },
    { label: "volume", screen: { kind: "volume", level: 60, page: 0 }, isHome: false },
    { label: "pair-qr", screen: { kind: "pair_qr", companion_name: "Cake", invite: SAMPLE_INVITE }, isHome: false },
    { label: "pair-qr-empty", screen: { kind: "pair_qr", companion_name: "Cake", invite: "" }, isHome: false },
    {
      label: "stats",
      screen: {
        kind: "stats",
        page: 0,
        items: [
          { id: "stat-companion", label: "Companion", detail: "Cake", icon: "stats" },
          { id: "stat-voice", label: "Voice", detail: "Juniper", icon: "voice" },
          { id: "stat-volume", label: "Volume", detail: "60%", icon: "volume" },
        ],
      },
      isHome: false,
    },
    {
      label: "detail",
      screen: {
        kind: "detail",
        title: "tea",
        heading: "tea",
        body: "Likes warm chamomile tea before bed.",
      },
      isHome: false,
    },
    {
      label: "custom-card",
      screen: {
        kind: "custom_card",
        title: "Weather",
        heading: "23.5C",
        body: "Sunny and warm in the living room.",
        accent: "mint",
      },
      isHome: false,
    },
    {
      label: "custom-card-progress",
      screen: {
        kind: "custom_card",
        title: "Reading Goal",
        heading: "13 / 20 min",
        body: "Almost there!",
        accent: "peach",
        progress: 65,
      },
      isHome: false,
    },
    {
      label: "custom-canvas",
      screen: {
        kind: "custom_canvas",
        title: "Heart",
        caption: "Pixel art",
        accent: "sky",
        grid: [
          ".rr..rr.",
          "rrrrrrrr",
          "rrrrrrrr",
          ".rrrrrr.",
          "..rrrr..",
          "...rr...",
        ],
        palette: { r: "#ff4d6d" },
      },
      isHome: false,
    },
    {
      label: "custom-canvas-empty",
      screen: {
        kind: "custom_canvas",
        title: "Blank",
        grid: [],
      },
      isHome: false,
    },
  ];

  // 1. Every screen variant on both geometries has strictly in-bounds, action-backed,
  //    center-resolvable hit boxes and a non-trapping escape path.
  for (const g of geometries) {
    for (const variant of screenVariants) {
      const rendered = await cache.renderScreen(variant.screen, g.w, g.h, g.shape, noon);
      assert.equal(rendered.width, g.w, `${g.name} ${variant.label} width`);
      assert.equal(rendered.height, g.h, `${g.name} ${variant.label} height`);
      assert.ok(rendered.hits.length > 0, `${g.name} ${variant.label} must emit at least one hit box`);

      for (const hb of rendered.hits) {
        assert.ok(
          hb.x >= 0 && hb.y >= 0 && hb.w > 0 && hb.h > 0 && hb.x + hb.w <= g.w && hb.y + hb.h <= g.h,
          `${g.name} ${variant.label} hit ${hb.id} out of bounds: (${hb.x},${hb.y},${hb.w}x${hb.h})`,
        );
        assert.ok(
          Object.hasOwn(rendered.actions, hb.id),
          `${g.name} ${variant.label} hit ${hb.id} has no entry in rendered.actions`,
        );
        const mapping = rendered.actions[hb.id]!;
        assert.ok(mapping.kind.length > 0, `${g.name} ${variant.label} hit ${hb.id} has empty action kind`);
        const cx = hb.x + Math.trunc(hb.w / 2);
        const cy = hb.y + Math.trunc(hb.h / 2);
        const resolved = resolveHit(rendered.hits, rendered.actions, cx, cy);
        assert.deepEqual(
          resolved,
          { id: hb.id, action: mapping },
          `${g.name} ${variant.label} center tap on ${hb.id} failed to resolve`,
        );
      }

      if (!variant.isHome) {
        const backHit = rendered.hits.find((hb) => rendered.actions[hb.id]?.kind === "menu-back");
        assert.ok(
          backHit !== undefined,
          `${g.name} ${variant.label} has no escape hit with action kind "menu-back"`,
        );
      } else {
        const status = variant.screen.status ?? "idle";
        if (status === "recording") {
          assert.ok(rendered.hits.some((hb) => hb.id === "rec-cancel"), `${g.name} ${variant.label} missing rec-cancel`);
          assert.ok(rendered.hits.some((hb) => hb.id === "rec-send"), `${g.name} ${variant.label} missing rec-send`);
        } else if (status === "thinking" || status === "speaking") {
          assert.ok(rendered.hits.some((hb) => hb.id === "stop"), `${g.name} ${variant.label} missing stop`);
        } else {
          assert.ok(rendered.hits.some((hb) => hb.id === "listen"), `${g.name} ${variant.label} missing listen`);
          assert.ok(rendered.hits.some((hb) => hb.id === "menu"), `${g.name} ${variant.label} missing menu`);
        }
      }
    }
  }

  // 2 & 3. Real handlePointer + LarkDb + FakeEdge + AssetCache navigation & escape proofs.
  const dir = mkdtempSync(join(tmpdir(), "lark-contract-a-"));
  const db = new LarkDb(join(dir, "lark.db"));
  try {
    db.upsertCompanion({ id: "cake", name: "Cake", ownerName: "Sam", form: "a cat", voice: "juniper", configured: true });
    db.upsertCompanion({ id: "mint", name: "Mint", ownerName: "Leo", form: "a frog", voice: "sterling", configured: true });
    db.putMemory({ scope: "shared", key: "tea", value: "Warm chamomile tea before bed." });

    const dc: RouterDc = {
      sendText: async () => undefined,
      listPairedContacts: async () => [{ id: 7, name: "Alex", address: "alex@example.org" }],
      unpairContact: async () => undefined,
      pairInvite: async () => SAMPLE_INVITE,
      accountForCompanion: () => 1,
    };

    for (const g of geometries) {
      const edge = new FakeEdge();
      const state: TerminalState = {
        id: `${g.name}-1`,
        companionId: "cake",
        info: {
          terminal_id: `${g.name}-1`,
          board: g.board,
          firmware: "0.28.0",
          width: g.w,
          height: g.h,
          shape: g.shape,
          ip: "10.0.0.10",
          reconnects: 0,
        },
        mode: { kind: "idle" },
        idleCaption: "",
        previousBrightness: 85,
        specSeq: 0,
      };
      const ctx: UiContext = {
        db,
        edge,
        dc,
        portraits: undefined,
        terminals: () => [state],
        now: () => 1_760_000_000_000,
        log: () => undefined,
        notify: () => undefined,
        clearPortraitCache: () => undefined,
      };

      // 2. Escape proof for every non-Home drawer screen (including pair brightness restore).
      const drawerCases: ReadonlyArray<{
        readonly label: string;
        readonly initial: Extract<TerminalState["mode"], { kind: "drawer" }>;
        readonly useDc: boolean;
        readonly expectBrightnessRestore?: number;
      }> = [
        { label: "menu", initial: { kind: "drawer", drawer: "menu", page: 0 }, useDc: true },
        { label: "intercom-from-home", initial: { kind: "drawer", drawer: "intercom", returnTo: "", page: 0 }, useDc: true },
        { label: "intercom-from-menu", initial: { kind: "drawer", drawer: "intercom", returnTo: "menu", page: 0 }, useDc: true },
        { label: "memories", initial: { kind: "drawer", drawer: "memories", returnTo: "menu", page: 0 }, useDc: true },
        { label: "detail", initial: { kind: "drawer", drawer: "detail", returnTo: "memories", page: 0 }, useDc: true },
        { label: "voice", initial: { kind: "drawer", drawer: "voice", returnTo: "menu", page: 0 }, useDc: true },
        { label: "volume", initial: { kind: "drawer", drawer: "volume", returnTo: "menu", page: 0 }, useDc: true },
        { label: "pair-qr", initial: { kind: "drawer", drawer: "pair", returnTo: "menu", page: 0 }, useDc: true, expectBrightnessRestore: 42 },
        { label: "pair-no-dc", initial: { kind: "drawer", drawer: "pair", returnTo: "menu", page: 0 }, useDc: false, expectBrightnessRestore: 37 },
        { label: "unpair", initial: { kind: "drawer", drawer: "unpair", returnTo: "menu", page: 0 }, useDc: true },
        { label: "stats", initial: { kind: "drawer", drawer: "stats", returnTo: "menu", page: 0 }, useDc: true },
      ];

      const currentMode = (): TerminalState["mode"] => state.mode;

      for (const tc of drawerCases) {
        const activeCtx: UiContext = tc.useDc ? ctx : { ...ctx, dc: undefined };
        state.mode = { ...tc.initial };
        edge.powers.length = 0;
        if (tc.expectBrightnessRestore !== undefined) {
          state.previousBrightness = tc.expectBrightnessRestore;
        }
        await renderDrawer(activeCtx, state);
        if (tc.initial.drawer === "pair" && tc.useDc) {
          assert.equal(edge.powers.at(-1)?.brightness, 100, `${g.name} pair QR must boost brightness to 100`);
        }

        let taps = 0;
        while (currentMode().kind !== "idle" && taps < 3) {
          const currentScreen = edge.lastScreen(state.id);
          assert.ok(currentScreen !== undefined, `${g.name} ${tc.label} rendered no screen at tap ${taps}`);
          const rendered = await cache.renderScreen(currentScreen, g.w, g.h, g.shape, noon);
          const backHit = rendered.hits.find((hb) => rendered.actions[hb.id]?.kind === "menu-back");
          assert.ok(backHit !== undefined, `${g.name} ${tc.label} missing menu-back hit at tap ${taps}`);
          if (currentScreen.kind !== "pair_qr") {
            assert.equal(backHit.id, "menu-back", `${g.name} ${tc.label} expected menu-back hit id`);
          }
          const cx = backHit.x + Math.trunc(backHit.w / 2);
          const cy = backHit.y + Math.trunc(backHit.h / 2);
          const resolved = resolveHit(rendered.hits, rendered.actions, cx, cy);
          assert.ok(resolved !== undefined, `${g.name} ${tc.label} back tap failed to resolve`);
          await handlePointer(activeCtx, state, resolved.id, resolved.action.value ?? "");
          taps++;
        }

        assert.equal(currentMode().kind, "idle", `${g.name} ${tc.label} failed to return to idle within 3 taps`);
        assert.ok(taps >= 1 && taps <= 3, `${g.name} ${tc.label} took ${taps} taps`);
        assert.equal(edge.lastScreen(state.id)?.kind, "home", `${g.name} ${tc.label} must return to Home screen`);
        if (tc.expectBrightnessRestore !== undefined) {
          assert.equal(
            edge.powers.at(-1)?.brightness,
            tc.expectBrightnessRestore,
            `${g.name} ${tc.label} must restore previousBrightness (${tc.expectBrightnessRestore}) on exit`,
          );
        }
      }

      // 2b. Escape proof for custom_card and custom_canvas (1 tap via menu-back, timer cleared).
      const customCases: ReadonlyArray<{ readonly label: string; readonly screen: Screen }> = [
        {
          label: "custom_card",
          screen: {
            kind: "custom_card",
            title: "Scoreboard",
            heading: "3 - 2",
            body: "Round 5",
            accent: "mint",
            progress: 80,
          },
        },
        {
          label: "custom_canvas",
          screen: {
            kind: "custom_canvas",
            title: "Star",
            caption: "Gold star",
            accent: "peach",
            grid: ["..y..", ".yyy.", "yyyyy", ".yyy.", "..y.."],
            palette: { y: "#f2c14e" },
          },
        },
      ];
      for (const cc of customCases) {
        state.mode = { kind: "custom", screen: cc.screen };
        state.customTimer = setTimeout(() => undefined, 60_000);
        state.customTimer.unref?.();
        edge.render(state.id, cc.screen);

        const rendered = await cache.renderScreen(cc.screen, g.w, g.h, g.shape, noon);
        const backHit = rendered.hits.find((hb) => rendered.actions[hb.id]?.kind === "menu-back");
        assert.ok(backHit !== undefined, `${g.name} ${cc.label} missing menu-back hit`);
        assert.equal(backHit.id, "menu-back", `${g.name} ${cc.label} expected menu-back hit id`);
        const resolved = resolveHit(
          rendered.hits,
          rendered.actions,
          backHit.x + Math.trunc(backHit.w / 2),
          backHit.y + Math.trunc(backHit.h / 2),
        );
        assert.ok(resolved !== undefined, `${g.name} ${cc.label} back tap failed to resolve`);
        await handlePointer(ctx, state, resolved.id, resolved.action.value ?? "");

        assert.equal(currentMode().kind, "idle", `${g.name} ${cc.label} failed to return to idle in 1 tap`);
        assert.equal(state.customTimer, undefined, `${g.name} ${cc.label} leaked customTimer on back escape`);
        assert.equal(edge.lastScreen(state.id)?.kind, "home", `${g.name} ${cc.label} must return to Home`);
      }

      // 3. Every HOME_MENU_ITEMS tile is reachable via menu pagination and opens a distinct valid DrawerName.
      const opened = new Set<DrawerName>();
      for (const item of HOME_MENU_ITEMS) {
        state.mode = { kind: "drawer", drawer: "menu", page: 0 };
        await renderDrawer(ctx, state);

        let tileHit: { readonly id: string; readonly x: number; readonly y: number; readonly w: number; readonly h: number } | undefined;
        let rendered = await cache.renderScreen(edge.lastScreen(state.id)!, g.w, g.h, g.shape, noon);
        for (let step = 0; step < 5; step++) {
          tileHit = rendered.hits.find((hb) => hb.id === `menu-${item.id}`);
          if (tileHit !== undefined) break;
          const nextHit = rendered.hits.find((hb) => hb.id === "menu-next");
          assert.ok(nextHit !== undefined, `${g.name} menu pagination ran out before finding menu-${item.id}`);
          const resolvedNext = resolveHit(
            rendered.hits,
            rendered.actions,
            nextHit.x + Math.trunc(nextHit.w / 2),
            nextHit.y + Math.trunc(nextHit.h / 2),
          );
          assert.ok(resolvedNext !== undefined);
          await handlePointer(ctx, state, resolvedNext.id, resolvedNext.action.value ?? "");
          rendered = await cache.renderScreen(edge.lastScreen(state.id)!, g.w, g.h, g.shape, noon);
        }
        assert.ok(tileHit !== undefined, `${g.name} menu-${item.id} was never rendered on any menu page`);
        const resolvedTile = resolveHit(
          rendered.hits,
          rendered.actions,
          tileHit.x + Math.trunc(tileHit.w / 2),
          tileHit.y + Math.trunc(tileHit.h / 2),
        );
        assert.ok(resolvedTile !== undefined, `${g.name} tap on menu-${item.id} failed to resolve`);
        await handlePointer(ctx, state, resolvedTile.id, resolvedTile.action.value ?? "");

        const after = currentMode();
        assert.equal(after.kind, "drawer", `${g.name} tapping menu-${item.id} did not stay in drawer mode`);
        assert.notEqual(after.drawer, "menu", `${g.name} tapping menu-${item.id} remained stuck on menu`);
        assert.ok(VALID_DRAWERS.has(after.drawer), `${g.name} menu-${item.id} opened invalid drawer ${after.drawer}`);
        assert.equal(
          opened.has(after.drawer),
          false,
          `${g.name} menu-${item.id} collided with already-opened drawer ${after.drawer}`,
        );
        opened.add(after.drawer);
      }
      assert.equal(opened.size, HOME_MENU_ITEMS.length, `${g.name} opened drawer count must match HOME_MENU_ITEMS`);
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

interface DiscoveredRemoteRoute {
  readonly method: "POST" | "PATCH" | "PUT" | "DELETE";
  readonly key: string;
  readonly path: string;
}

function extractMutatingRemoteRoutes(source: string): DiscoveredRemoteRoute[] {
  const start = source.indexOf("async function handleRemoteApi(");
  assert.ok(start !== -1, "handleRemoteApi function not found in brain/src/http_remote.ts");
  const end = source.indexOf("async function serveCaptureWav(", start);
  const body = (end === -1 ? source.slice(start) : source.slice(start, end))
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");

  const found: DiscoveredRemoteRoute[] = [];
  const seen = new Set<string>();
  const add = (method: DiscoveredRemoteRoute["method"], key: string, path: string): void => {
    const id = `${method} ${key}`;
    if (seen.has(id)) return;
    seen.add(id);
    found.push({ method, key, path });
  };

  const samplePathForPrefix = (prefix: string, suffix = ""): string => {
    if (prefix === "timers/") return `timers/sample-timer-id${suffix}`;
    if (prefix === "memories/") return `memories/companion%3Acake/sample-key${suffix}`;
    if (prefix === "captures/") return `captures/capture-cake-20260101-000000${suffix}`;
    return `${prefix}sample${suffix}`;
  };

  const lines = body.split("\n");
  let activePrefix: string | undefined;
  let prefixDepth = 0;

  for (const line of lines) {
    if (activePrefix !== undefined) {
      const nestedSuffix = /rest\.endsWith\(\s*"([^"]+)"\s*\)\s*&&\s*method\s*===\s*"(POST|PATCH|PUT|DELETE)"/.exec(line);
      if (nestedSuffix !== null) {
        const suffix = nestedSuffix[1]!;
        const method = nestedSuffix[2]! as DiscoveredRemoteRoute["method"];
        add(method, `${activePrefix}*${suffix}`, samplePathForPrefix(activePrefix, suffix));
      } else {
        const bareMethod = /if\s*\(\s*method\s*===\s*"(POST|PATCH|PUT|DELETE)"\s*\)/.exec(line);
        if (bareMethod !== null) {
          const method = bareMethod[1]! as DiscoveredRemoteRoute["method"];
          add(method, `${activePrefix}*`, samplePathForPrefix(activePrefix));
        }
      }
      for (const ch of line) {
        if (ch === "{") prefixDepth++;
        else if (ch === "}") prefixDepth--;
      }
      if (prefixDepth <= 0) {
        activePrefix = undefined;
        prefixDepth = 0;
      }
      continue;
    }

    const exact = /name\s*===\s*"([^"]+)"\s*&&\s*method\s*===\s*"(POST|PATCH|PUT|DELETE)"/.exec(line);
    if (exact !== null) {
      const name = exact[1]!;
      const method = exact[2]! as DiscoveredRemoteRoute["method"];
      add(method, name, name);
      continue;
    }

    const prefixWithMethod = /name\.startsWith\(\s*"([^"]+)"\s*\)\s*&&\s*method\s*===\s*"(POST|PATCH|PUT|DELETE)"/.exec(line);
    if (prefixWithMethod !== null) {
      const prefix = prefixWithMethod[1]!;
      const method = prefixWithMethod[2]! as DiscoveredRemoteRoute["method"];
      add(method, `${prefix}*`, samplePathForPrefix(prefix));
      continue;
    }

    const prefixBlock = /if\s*\(\s*name\.startsWith\(\s*"([^"]+)"\s*\)\s*\)\s*\{/.exec(line);
    if (prefixBlock !== null) {
      activePrefix = prefixBlock[1]!;
      prefixDepth = 0;
      for (const ch of line) {
        if (ch === "{") prefixDepth++;
        else if (ch === "}") prefixDepth--;
      }
    }
  }

  return found;
}

test("Contract B: Exhaustive /remote/api/* CSRF header/Content-Type audit and cross-companion scope isolation", async () => {
  const httpRemoteSrc = readFileSync(join(REPO_ROOT, "brain/src/http_remote.ts"), "utf8");
  const routes = extractMutatingRemoteRoutes(httpRemoteSrc);
  assert.ok(
    routes.length >= 10,
    `expected at least 10 mutating /remote/api/* routes, discovered ${routes.length}: ${routes.map((r) => `${r.method} ${r.key}`).join(", ")}`,
  );

  // Sanity-check that every expected mutating route family was extracted.
  for (const required of [
    "POST say",
    "POST broadcast",
    "POST intercom",
    "POST owner",
    "POST timers",
    "DELETE timers/*",
    "POST memories",
    "DELETE memories/*",
    "POST models",
    "POST volume",
    "POST voice",
    "POST capture",
    "POST captures/*/transcribe",
    "DELETE captures/*",
    "POST revoke",
  ]) {
    assert.ok(
      routes.some((r) => `${r.method} ${r.key}` === required),
      `route extractor missed ${required}`,
    );
  }

  const dir = mkdtempSync(join(tmpdir(), "lark-contract-b-"));
  const db = new LarkDb(join(dir, "lark.db"));
  const edge = new FakeEdge();
  const router = new Router({ db, edge, brain: new FakeBrain(), log: () => undefined });
  const remote = new RemoteManager({
    db,
    localPort: 8765,
    runner: async () => ({ stdout: "", stderr: "", code: 0 }),
  });
  const timers = new TimerScheduler(db, { onFire: () => undefined });
  const capturesDir = join(dir, "debug");
  mkdirSync(capturesDir, { recursive: true });
  const captures = new CaptureStore({
    dir: capturesDir,
    edge,
    terminalForCompanion: (id) => router.terminalForCompanion(id),
    companionForTerminal: (id) => router.companionForTerminal(id)?.id,
  });

  let modelsState = {
    primary: "p/m1",
    fallback: "p/m2",
    deep: "p/m3",
    defaults: { primary: "p/m1", fallback: "p/m2", deep: "p/m3" },
    overrides: {} as Record<string, string>,
  };

  db.upsertCompanion({ id: "cake", name: "Cake", ownerName: "Sam", form: "a cat", voice: "juniper", configured: true });
  db.upsertCompanion({ id: "mint", name: "Mint", ownerName: "Leo", form: "a frog", voice: "sterling", configured: true });
  db.upsertTerminal({
    id: "cake-term",
    kind: "esp-vocat",
    companionId: "cake",
    ip: "10.0.0.10",
    port: 0,
    lastSeen: Date.now(),
    createdAt: "2026-01-01T00:00:00Z",
  });
  db.upsertTerminal({
    id: "mint-term",
    kind: "esp-box-3",
    companionId: "mint",
    ip: "10.0.0.11",
    port: 0,
    lastSeen: Date.now(),
    createdAt: "2026-01-01T00:00:00Z",
  });
  db.setTerminalVolume("mint-term", 55);
  db.putMemory({ scope: "companion:mint", key: "secret", value: "mint-only" });
  const mintTimer = timers.set({ companionId: "mint", inSeconds: 300, label: "Mint Tea" });
  writeFileSync(join(capturesDir, "capture-mint-20260101-000000.wav"), Buffer.alloc(128));

  const http = await startHttp({
    host: "127.0.0.1",
    port: 0,
    adminToken: "admin-secret",
    dataDir: dir,
    db,
    edge,
    router,
    remote,
    captures,
    timers,
    models: {
      get: () => modelsState,
      set: (patch) => {
        modelsState = {
          ...modelsState,
          ...(patch.primary === undefined ? {} : { primary: patch.primary }),
          ...(patch.fallback === undefined ? {} : { fallback: patch.fallback }),
          ...(patch.deep === undefined ? {} : { deep: patch.deep }),
        };
        return modelsState;
      },
    },
  });

  try {
    const base = `http://127.0.0.1:${http.port}`;
    const link = await remote.issueLocal("cake", "sam@example.org", "Sam");
    const token = new URL(link, base).searchParams.get("token") ?? "";
    assert.ok(token.length > 0, "failed to issue scoped remote token for cake");
    const cookieHeader = `lark_remote=${encodeURIComponent(token)}`;

    // 1, 2, 3: Every discovered mutating route enforces header-only auth (no cookie/query) and JSON Content-Type.
    for (const route of routes) {
      const url = `${base}/remote/api/${route.path}`;
      const hasBody = route.method !== "DELETE";

      const cookieRes = await fetch(url, {
        method: route.method,
        headers: {
          cookie: cookieHeader,
          ...(hasBody ? { "content-type": "application/json" } : {}),
        },
        ...(hasBody ? { body: "{}" } : {}),
      });
      assert.equal(cookieRes.status, 401, `${route.method} /remote/api/${route.path} accepted cookie-only auth`);

      const queryRes = await fetch(`${url}?token=${encodeURIComponent(token)}`, {
        method: route.method,
        headers: hasBody ? { "content-type": "application/json" } : {},
        ...(hasBody ? { body: "{}" } : {}),
      });
      assert.equal(queryRes.status, 401, `${route.method} /remote/api/${route.path} accepted query-only auth`);

      const plainRes = await fetch(url, {
        method: route.method,
        headers: {
          "x-lark-remote-token": token,
          "content-type": "text/plain",
        },
        ...(hasBody ? { body: "{}" } : {}),
      });
      assert.ok(
        plainRes.status === 415 || plainRes.status === 401,
        `${route.method} /remote/api/${route.path} accepted text/plain with HTTP ${plainRes.status}`,
      );
      assert.equal(plainRes.status, 415, `${route.method} /remote/api/${route.path} expected 415 for text/plain`);
    }

    // 4: Cross-companion scope isolation (cake token attempting to mutate mint).
    const cakeJson = {
      "x-lark-remote-token": token,
      "content-type": "application/json",
    };

    const ownerCross = await fetch(`${base}/remote/api/owner`, {
      method: "POST",
      headers: cakeJson,
      body: JSON.stringify({ companion_id: "mint", owner_name: "Mallory" }),
    });
    assert.equal(ownerCross.status, 403, "POST /remote/api/owner must reject cross-companion target with 403");
    assert.equal(db.getCompanion("mint")?.ownerName, "Leo");

    const memPostCross = await fetch(`${base}/remote/api/memories`, {
      method: "POST",
      headers: cakeJson,
      body: JSON.stringify({ scope: "companion:mint", key: "secret", value: "pwned" }),
    });
    assert.equal(memPostCross.status, 403, "POST /remote/api/memories must reject cross-companion scope with 403");

    const memDelCross = await fetch(`${base}/remote/api/memories/companion%3Amint/secret`, {
      method: "DELETE",
      headers: { "x-lark-remote-token": token },
    });
    assert.equal(memDelCross.status, 403, "DELETE /remote/api/memories/* must reject cross-companion scope with 403");
    assert.equal(db.listMemory("companion:mint").find((m) => m.key === "secret")?.value, "mint-only");

    const timerDelCross = await fetch(`${base}/remote/api/timers/${encodeURIComponent(mintTimer.id)}`, {
      method: "DELETE",
      headers: { "x-lark-remote-token": token },
    });
    assert.equal(timerDelCross.status, 403, "DELETE /remote/api/timers/* must reject cancelling mint's timer with 403");
    assert.ok(db.getTimer(mintTimer.id) !== undefined, "mint's timer must survive cross-companion delete attempt");

    // POST /remote/api/timers ignores client companion_id and scopes strictly to cake (never mutating mint).
    const mintTimersBefore = db.listTimers("mint").length;
    const timerPostCross = await fetch(`${base}/remote/api/timers`, {
      method: "POST",
      headers: cakeJson,
      body: JSON.stringify({ companion_id: "mint", in_seconds: 180, label: "Spoof" }),
    });
    assert.ok(
      timerPostCross.status === 403 || timerPostCross.status === 200,
      `POST /remote/api/timers unexpected status ${timerPostCross.status}`,
    );
    assert.equal(db.listTimers("mint").length, mintTimersBefore, "POST /remote/api/timers must never create a timer on mint");

    const volumeCross = await fetch(`${base}/remote/api/volume`, {
      method: "POST",
      headers: cakeJson,
      body: JSON.stringify({ terminal: "mint-term", volume: 10 }),
    });
    assert.equal(volumeCross.status, 403, "POST /remote/api/volume must reject mint's terminal with 403");
    assert.equal(db.getTerminalVolume("mint-term"), 55);

    // POST /remote/api/voice scopes strictly to cake (rejects 403 or updates only cake, never mint).
    const voiceCross = await fetch(`${base}/remote/api/voice`, {
      method: "POST",
      headers: cakeJson,
      body: JSON.stringify({ companion_id: "mint", voice: "toby" }),
    });
    assert.ok(
      voiceCross.status === 403 || voiceCross.status === 200,
      `POST /remote/api/voice unexpected status ${voiceCross.status}`,
    );
    assert.equal(db.getCompanion("mint")?.voice, "sterling", "POST /remote/api/voice must never mutate mint's voice");

    // Captures belonging to mint are inaccessible to cake's token.
    const capDelCross = await fetch(`${base}/remote/api/captures/capture-mint-20260101-000000`, {
      method: "DELETE",
      headers: { "x-lark-remote-token": token },
    });
    assert.ok(capDelCross.status === 403 || capDelCross.status === 404);
    assert.ok(readdirSync(capturesDir).includes("capture-mint-20260101-000000.wav"));
  } finally {
    timers.stop();
    await http.close();
    await router.close();
    await remote.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Contract C: Firmware <-> Host protocol version, ES7210 mic gain guard, and single Edge StreamId source", () => {
  // 1. LARK_PROTO_VERSION in firmware/main/proto.h equals PROTO_VERSION in brain/src/edge/proto.ts.
  const protoH = readFileSync(join(REPO_ROOT, "firmware/main/proto.h"), "utf8");
  const verMatch = /\bLARK_PROTO_VERSION\s*=\s*(\d+)/.exec(protoH);
  assert.ok(verMatch !== null, "LARK_PROTO_VERSION missing from firmware/main/proto.h");
  assert.equal(
    Number(verMatch[1]),
    PROTO_VERSION,
    `firmware LARK_PROTO_VERSION (${verMatch[1]}) != host PROTO_VERSION (${PROTO_VERSION})`,
  );

  // 2. BOARD_MIC_GAIN_DB for BOTH BOX-3 and VoCat is in (0, 37.5] and never 33.0 (ES7210 driver bug).
  const boardH = readFileSync(join(REPO_ROOT, "firmware/main/board.h"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  const ifdefMatch = /#ifdef\s+LARK_BOX3([\s\S]*?)#else([\s\S]*?)#endif/.exec(boardH);
  assert.ok(ifdefMatch !== null, "expected #ifdef LARK_BOX3 ... #else ... #endif in firmware/main/board.h");
  const branches: ReadonlyArray<{ readonly board: string; readonly block: string }> = [
    { board: "BOX-3", block: ifdefMatch[1]! },
    { board: "VoCat", block: ifdefMatch[2]! },
  ];
  for (const { board, block } of branches) {
    const gainMatch = /#define\s+BOARD_MIC_GAIN_DB\s+([0-9]+(?:\.[0-9]+)?)f?\b/.exec(block);
    assert.ok(gainMatch !== null, `BOARD_MIC_GAIN_DB missing for ${board} in firmware/main/board.h`);
    const gain = Number.parseFloat(gainMatch[1]!);
    assert.ok(Number.isFinite(gain), `BOARD_MIC_GAIN_DB for ${board} is not a finite number`);
    assert.ok(gain > 0 && gain <= 37.5, `${board} BOARD_MIC_GAIN_DB (${gain}) must be in (0, 37.5]`);
    assert.notEqual(
      gain,
      33.0,
      `${board} BOARD_MIC_GAIN_DB must never be 33.0 (ES7210 driver rounds 33 dB down unexpectedly)`,
    );
  }

  // 3. brain/src/router.ts has no #streamSeq field; StreamId allocation lives strictly in Edge.
  const routerTs = readFileSync(join(REPO_ROOT, "brain/src/router.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  assert.equal(
    /#streamSeq\b/.test(routerTs),
    false,
    "brain/src/router.ts must not define #streamSeq; Edge.nextStreamId() is the single source of truth",
  );
  assert.ok(
    routerTs.includes("this.#edge.nextStreamId()"),
    "brain/src/router.ts must delegate StreamId allocation to this.#edge.nextStreamId()",
  );
});
