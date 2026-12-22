import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LarkDb } from "./db.ts";
import { FakeBrain, FakeEdge } from "./testfakes.ts";
import type { VoiceContext } from "./router_voice.ts";
import {
  cancel,
  commit,
  deliverIntercom,
  formatTurnPrompt,
  notCaught,
  notifyDcTurn,
  playbackDone,
  resolveCompanionTarget,
  speakPhrase,
  speculate,
  wakeTimer,
} from "./router_voice.ts";
import type { Timer } from "./timers.ts";
import { NOT_CAUGHT_LINE, type TerminalState } from "./router_internal.ts";

function harness(): {
  ctx: VoiceContext;
  state: TerminalState;
  mintState: TerminalState;
  edge: FakeEdge;
  brain: FakeBrain;
  db: LarkDb;
  now: { value: number };
} {
  const dir = mkdtempSync(join(tmpdir(), "lark-voice-test-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({
    id: "greg",
    name: "Greg",
    ownerName: "",
    form: "a chameleon",
    voice: "juniper",
    configured: true,
  });
  db.upsertCompanion({
    id: "mint",
    name: "Mint",
    ownerName: "Leo",
    form: "a moss frog",
    voice: "sterling",
    configured: true,
  });
  const edge = new FakeEdge();
  const brain = new FakeBrain();
  const now = { value: 1_760_000_000_000 };
  const state: TerminalState = {
    id: "vocat-1",
    companionId: "greg",
    info: { terminal_id: "vocat-1", board: "esp-vocat", firmware: "0.24.0", width: 360, height: 360, shape: "round", ip: "", reconnects: 0 },
    mode: { kind: "idle" },
    idleCaption: "",
    previousBrightness: 85,
    specSeq: 0,
  };
  const mintState: TerminalState = {
    id: "vocat-2",
    companionId: "mint",
    info: { terminal_id: "vocat-2", board: "esp-vocat", firmware: "0.24.0", width: 360, height: 360, shape: "round", ip: "", reconnects: 0 },
    mode: { kind: "idle" },
    idleCaption: "",
    previousBrightness: 85,
    specSeq: 0,
  };
  const all = [state, mintState];
  const ctx: VoiceContext = {
    db,
    edge,
    brain,
    dc: undefined,
    terminals: () => all,
    terminal: (id) => all.find((t) => t.id === id),
    onlineTerminals: (companionId) => (companionId === undefined ? all : all.filter((t) => t.companionId === companionId)),
    now: () => now.value,
    log: () => undefined,
    notify: () => undefined,
    closed: () => false,
    renderHome: async (target, status, caption) => {
      target.idleCaption = status === "idle" ? (caption ?? "") : "";
      edge.render(target.id, { kind: "home", status, ...(caption === undefined ? {} : { caption }) });
    },
    nextStream: () => edge.nextStreamId(),
  };
  return { ctx, state, mintState, edge, brain, db, now };
}

test("speculation ignores blank, busy and screen-intercom turns and replaces the previous guess", async () => {
  const h = harness();
  const base = { terminal_id: "vocat-1", seq: 1, speech_at_ms: 0 };
  await speculate(h.ctx, { ...base, transcript: "   " });
  assert.equal(h.brain.speculated.length, 0);

  h.state.mode = { kind: "thinking", turn: new AbortController() };
  await speculate(h.ctx, { ...base, transcript: "hello" });
  assert.equal(h.brain.speculated.length, 0);

  h.state.mode = { kind: "recording", intercomTarget: "mint" };
  await speculate(h.ctx, { ...base, transcript: "dinner is ready" });
  assert.equal(h.brain.speculated.length, 0);

  h.state.mode = { kind: "recording" };
  await speculate(h.ctx, { ...base, transcript: " first guess " });
  assert.equal(h.brain.speculated.length, 1);
  assert.equal(h.state.speculation?.transcript, "first guess");
  assert.ok(h.brain.speculated[0]?.transcript.includes("first guess"));

  await speculate(h.ctx, { ...base, seq: 2, transcript: "second guess" });
  assert.equal(h.brain.speculated.length, 2);
  assert.equal(h.brain.aborted.length, 1);
  assert.ok(h.brain.aborted[0]?.includes("first guess"));
});

test("Entry 1 screen intercom delivers zero-LLM TTS in target Phonon voice and confirms on sender", async () => {
  const h = harness();
  h.db.patchCompanion("greg", { ownerName: "Sam" });
  h.state.mode = { kind: "recording", intercomTarget: "mint" };

  await commit(h.ctx, {
    terminal_id: "vocat-1",
    seq: 1,
    transcript: "Dinner is ready!",
    speech_at_ms: 0,
    audio_ms: 600,
  });

  assert.equal(h.brain.inputs.length, 0, "intercom must make zero LLM calls");
  assert.equal(h.state.mode.kind, "speaking");
  assert.ok(h.edge.chimes.some((c) => c.terminalId === "vocat-2" && c.kind === "intercom"));
  const targetStart = h.edge.starts.find((s) => s.terminalId === "vocat-2");
  assert.equal(targetStart?.voice, "sterling", "uses target companion's Phonon voice");
  const targetSpoken = h.edge.spoken.filter((s) => s.terminalId === "vocat-2").map((s) => s.text).join(" ");
  assert.equal(targetSpoken, "Sam says: Dinner is ready!");
  assert.equal(h.edge.lastScreen("vocat-2")?.caption, "From Sam");
  const senderConfirm = h.edge.spoken.filter((s) => s.terminalId === "vocat-1").map((s) => s.text).join(" ");
  assert.equal(senderConfirm, "Sent to Leo.");
});

test("Entry 2 voice fast-path intercom handles room/owner/all and falls through for unknown targets", async () => {
  const h = harness();
  h.db.patchCompanion("greg", { ownerName: "Sam" });

  // Match by owner name ("Leo") -> zero LLM calls.
  await commit(h.ctx, {
    terminal_id: "vocat-1",
    seq: 1,
    transcript: "Tell Leo come downstairs",
    speech_at_ms: 0,
    audio_ms: 600,
  });
  assert.equal(h.brain.inputs.length, 0);
  const leoText = h.edge.spoken.filter((s) => s.terminalId === "vocat-2").map((s) => s.text).join(" ");
  assert.equal(leoText, "Sam says: come downstairs");

  // Match "tell everyone ..." -> zero LLM calls, excludes sender companion.
  h.edge.spoken.length = 0;
  await commit(h.ctx, {
    terminal_id: "vocat-1",
    seq: 2,
    transcript: "Tell everyone time for bed",
    speech_at_ms: 0,
    audio_ms: 600,
  });
  assert.equal(h.brain.inputs.length, 0);
  assert.equal(
    h.edge.spoken.filter((s) => s.terminalId === "vocat-2").map((s) => s.text).join(" "),
    "Sam says: time for bed",
  );
  assert.equal(
    h.edge.spoken.filter((s) => s.terminalId === "vocat-1").map((s) => s.text).join(" "),
    "Sent to all rooms.",
  );

  // Pronoun ("tell me a joke") and unknown name ("tell Santa hi") fall through to OpenCode!
  h.brain.nextTurn("Why did the frog cross the road?");
  await commit(h.ctx, {
    terminal_id: "vocat-1",
    seq: 3,
    transcript: "tell me a joke",
    speech_at_ms: 0,
    audio_ms: 600,
  });
  assert.equal(h.brain.inputs.length, 1);

  h.brain.nextTurn("Ho ho ho!");
  await commit(h.ctx, {
    terminal_id: "vocat-1",
    seq: 4,
    transcript: "tell Santa hi",
    speech_at_ms: 0,
    audio_ms: 600,
  });
  assert.equal(h.brain.inputs.length, 2);
});

test("deliverIntercom excludes sender when fromCompanionId is set and includes all rooms from remote", async () => {
  const h = harness();
  const fromDevice = await deliverIntercom(h.ctx, {
    fromLabel: "Sam",
    fromCompanionId: "greg",
    target: "all",
    message: "Movie starts in five",
  });
  assert.equal(fromDevice.matched, true);
  assert.equal(fromDevice.count, 1);
  assert.deepEqual(fromDevice.terminals, ["vocat-2"]);

  const fromRemote = await deliverIntercom(h.ctx, {
    fromLabel: "Mom",
    target: "all",
    message: "Home soon",
  });
  assert.equal(fromRemote.matched, true);
  assert.equal(fromRemote.count, 2);
  assert.deepEqual(fromRemote.terminals, ["vocat-1", "vocat-2"]);
});

test("playback.done ignores stale streams and clears on the live one", async () => {
  const h = harness();
  h.state.mode = { kind: "speaking", streamId: 7, audio: "tune", caption: "Tune · hum" };
  await playbackDone(h.ctx, { terminal_id: "vocat-1", stream_id: 3, aborted: false, underruns_delta: 0 });
  assert.equal(h.state.mode.kind, "speaking", "a replaced stream must not end the tune");
  assert.equal(h.state.mode.audio, "tune", "a replaced stream must not end the tune");

  await playbackDone(h.ctx, { terminal_id: "vocat-1", stream_id: 7, aborted: false, underruns_delta: 0 });
  assert.deepEqual(h.state.mode, { kind: "idle" });
  assert.equal(h.edge.lastScreen("vocat-1")?.status, "idle");
});

test("cancel aborts in-flight speculation and turn work", async () => {
  const h = harness();
  await speculate(h.ctx, { terminal_id: "vocat-1", seq: 1, transcript: "guess", speech_at_ms: 0 });
  const controller = new AbortController();
  h.state.mode = { kind: "thinking", turn: controller };
  await cancel(h.ctx, "vocat-1", "user stopped");
  assert.equal(h.brain.aborted.length, 1);
  assert.ok(h.brain.aborted[0]?.includes("guess"));
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(h.state.mode, { kind: "idle" });
  assert.equal(h.edge.lastScreen("vocat-1")?.status, "idle");
});

test("overlapping speculation starts only the newest and never after commit", async () => {
  const h = harness();
  const base = { terminal_id: "vocat-1", speech_at_ms: 0 };
  await Promise.all([
    speculate(h.ctx, { ...base, seq: 1, transcript: "first guess" }),
    speculate(h.ctx, { ...base, seq: 2, transcript: "second guess" }),
  ]);
  assert.equal(h.brain.speculated.length, 1);
  assert.ok(h.brain.speculated[0]?.transcript.includes("second guess"));

  const pending = speculate(h.ctx, { ...base, seq: 3, transcript: "late guess" });
  const committed = commit(h.ctx, {
    ...base,
    seq: 4,
    transcript: "hello there",
    audio_ms: 600,
  });
  await Promise.all([pending, committed]);
  assert.equal(h.brain.speculated.length, 1, "a stale speculation started after commit");
  assert.ok(h.brain.inputs.at(-1)?.text.includes("hello there"));
});

test("an empty matched speculation falls back to a fresh turn", async () => {
  const h = harness();
  const event = { terminal_id: "vocat-1", seq: 1, transcript: "what is it", speech_at_ms: 0, audio_ms: 600 };
  h.brain.nextTurn("", []);
  await speculate(h.ctx, event);
  h.brain.nextTurn("Recovered.");
  await commit(h.ctx, event);
  assert.equal(h.brain.inputs.length, 2, "the turn was dropped instead of retried");
  assert.ok(h.brain.inputs.at(-1)?.text.includes("what is it"));
  assert.equal(h.state.mode.kind, "speaking");
  assert.equal(h.state.mode.caption, "Recovered.");
  assert.ok(h.edge.spoken.some((line) => line.text.includes("Recovered")));
});

test("a failed matched speculation falls back to a fresh turn", async () => {
  const h = harness();
  const event = { terminal_id: "vocat-1", seq: 1, transcript: "what is it", speech_at_ms: 0, audio_ms: 600 };
  h.brain.speculationErrors.push(new Error("provider exploded"));
  await speculate(h.ctx, event);
  h.brain.nextTurn("Recovered after failure.");
  await commit(h.ctx, event);
  assert.equal(h.brain.inputs.length, 2);
  assert.equal(h.state.mode.kind, "speaking");
  assert.equal(h.state.mode.caption, "Recovered after failure.");
});

test("an empty reply says it was not caught instead of staying silent", async () => {
  const h = harness();
  h.brain.nextTurn("", []);
  await commit(h.ctx, {
    terminal_id: "vocat-1",
    seq: 1,
    transcript: "hello?",
    speech_at_ms: 0,
    audio_ms: 500,
  });
  assert.equal(h.state.mode.kind, "speaking");
  assert.equal(h.state.mode.caption, NOT_CAUGHT_LINE);
  assert.ok(h.edge.spoken.some((line) => line.text.includes(NOT_CAUGHT_LINE)));
});

test("turn prompts carry ownerName when set, live clock, form, volume, battery and timers", async () => {
  const h = harness();
  h.db.patchCompanion("greg", { voice: "sterling", ownerName: "Sam" });
  h.db.setTerminalVolume("vocat-1", 60);
  h.state.telemetry = {
    terminal_id: "vocat-1",
    wifi_rssi: -40,
    battery_pct: 82,
    charging: true,
    sleeping: false,
    cpu_pct: 5,
    free_heap: 1,
    uptime_s: 1,
  };
  h.db.insertTimer({
    id: "t1",
    companionId: "greg",
    label: "Pasta",
    say: "",
    chime: "tap",
    wakeAgent: true,
    createdAt: new Date(h.now.value).toISOString(),
    fireAt: new Date(h.now.value + 4 * 60_000).toISOString(),
    notes: [],
  });
  const companion = h.db.getCompanion("greg");
  assert.ok(companion !== undefined);
  const lines = formatTurnPrompt(h.ctx, { text: "what now", companion, state: h.state }).split("\n");
  assert.equal(lines[0], "Speaker: in person (likely Sam, your primary user)");
  assert.equal(lines[1], "what now");
  assert.match(
    lines[2] ?? "",
    /^\[state: now: \w{3} \d{4}-\d{2}-\d{2} \d{1,2}:\d{2} (AM|PM) \(.+\) · form: a chameleon · voice: sterling · owner: Sam · volume: 60% · battery: 82% charging · timers: 1 active: "Pasta" 4m left\]$/,
  );

  // In-person message rows record ownerName as sender.
  h.brain.nextTurn("Boiling away!");
  await commit(h.ctx, { terminal_id: "vocat-1", seq: 1, transcript: "how is pasta", speech_at_ms: 0, audio_ms: 500 });
  const stored = h.db.listMessages({ companionId: "greg", limit: 5 }).messages.find((m) => m.role === "user");
  assert.equal(stored?.sender, "Sam");
});

test("a BOX-3 on USB reports USB instead of a negative battery reading", () => {
  const h = harness();
  h.state.info = { ...h.state.info, board: "esp-box-3" };
  h.state.telemetry = {
    terminal_id: "vocat-1",
    wifi_rssi: -40,
    battery_pct: -1,
    charging: false,
    sleeping: false,
    cpu_pct: 5,
    free_heap: 1,
    uptime_s: 1,
  };
  const companion = h.db.getCompanion("greg");
  assert.ok(companion !== undefined);
  const prompt = formatTurnPrompt(h.ctx, { text: "hi", companion, state: h.state });
  assert.match(prompt, /· battery: USB ·/);
  assert.equal(prompt.includes("battery: -1%"), false);
});

test("state values cannot terminate the footer and an offline terminal is explicit", () => {
  const h = harness();
  h.db.patchCompanion("greg", { form: "a fox ] in a box" });
  const companion = h.db.getCompanion("greg");
  assert.ok(companion !== undefined);
  const prompt = formatTurnPrompt(h.ctx, { text: "hi", companion, replyTo: "Sam" });
  assert.ok(prompt.startsWith("Speaker: in person (name unknown), replying to Sam (Delta Chat)\nhi\n[state: "));
  assert.match(prompt, /· form: a fox \) in a box ·/);
  assert.equal(prompt.match(/\[state: /g)?.length, 1);
  assert.ok(prompt.endsWith("]"));
  assert.match(prompt, /· terminal: offline · timers: none\]$/);
});

test("an armed Delta Chat reply names the contact on the next voice turn", async () => {
  const h = harness();
  h.state.reply = {
    accountId: 1,
    chatId: 77,
    contact: "Sam",
    peer: "sam@example.org",
    armedUntil: h.now.value + 60_000,
  };
  await commit(h.ctx, {
    terminal_id: "vocat-1",
    seq: 1,
    transcript: "tell Sam hello",
    speech_at_ms: 0,
    audio_ms: 500,
  });
  assert.match(
    h.brain.inputs.at(-1)?.text ?? "",
    /^Speaker: in person \(name unknown\), replying to Sam \(Delta Chat\)\ntell Sam hello\n\[state: /,
  );
  const stored = h.db
    .listMessages({ companionId: "greg", limit: 5 })
    .messages.find((message) => message.role === "user");
  assert.equal(stored?.text, "tell Sam hello", "history keeps only the clean transcript");
});

test("a wake-agent timer runs an event turn and falls back to its line", async () => {
  const h = harness();
  const timer: Timer = {
    id: "t1",
    companionId: "greg",
    label: "Pasta",
    say: "Tea is ready.",
    chime: "tap",
    wakeAgent: true,
    notes: [],
    createdAt: new Date(h.now.value),
    fireAt: new Date(h.now.value),
    recur: "",
  };
  h.brain.nextTurn("Your pasta is done.", ["Your pasta is done."]);
  await wakeTimer(h.ctx, timer);
  assert.match(
    h.brain.inputs.at(-1)?.text ?? "",
    /^Event: timer "Pasta" fired: Tea is ready\.\n\n\[state: /,
  );
  assert.ok(h.edge.spoken.some((line) => line.text.includes("Your pasta is done")));

  h.brain.nextTurn("", []);
  await wakeTimer(h.ctx, timer);
  assert.ok(h.edge.spoken.at(-1)?.text.includes("Tea is ready."));
});

test("cancel with reason=speech aborts speculation without clearing recording", async () => {
  const h = harness();
  h.state.mode = { kind: "recording" };
  h.brain.nextTurn("Half guess.", ["Half guess."]);
  await speculate(h.ctx, { terminal_id: "vocat-1", seq: 4, transcript: "half", speech_at_ms: 0 });
  await cancel(h.ctx, "vocat-1", "speech");
  assert.equal(h.brain.aborted.length, 1);
  assert.ok(h.brain.aborted[0]?.includes("half"));
  assert.deepEqual(h.state.mode, { kind: "recording" });
  assert.equal(h.edge.lastScreen("vocat-1"), undefined);

  await cancel(h.ctx, "vocat-1", "noise");
  assert.deepEqual(h.state.mode, { kind: "idle" });
  assert.equal(h.edge.lastScreen("vocat-1")?.status, "idle");
});

test("Delta Chat reply context arms only for the announcement and clears after one reply", async () => {
  const sent: string[] = [];
  const h = harness();
  h.ctx.dc = {
    sendText: async (_accountId: number, _chatId: number, text: string) => {
      sent.push(text);
    },
    listPairedContacts: async () => [],
    unpairContact: async () => undefined,
    pairInvite: async () => "",
    accountForCompanion: () => 1,
  };
  h.brain.nextTurn("Hi Sam!");
  h.brain.nextTurn("Reply one.");
  h.brain.nextTurn("Private room chat.");
  await notifyDcTurn(h.ctx, {
    companionId: "greg",
    text: "Dinner is ready",
    sender: "Sam",
    peer: "sam@example.org",
    private: false,
    accountId: 1,
    chatId: 9,
  });
  const announceStreamId = h.state.reply?.announceStreamId;
  assert.ok(announceStreamId !== undefined);
  await playbackDone(h.ctx, { terminal_id: "vocat-1", stream_id: announceStreamId, aborted: false, underruns_delta: 0 });
  assert.ok((h.state.reply?.armedUntil ?? 0) > h.now.value);

  await commit(h.ctx, { terminal_id: "vocat-1", seq: 1, transcript: "Coming!", speech_at_ms: 0, audio_ms: 400 });
  assert.deepEqual(sent, ["Reply one."]);
  assert.equal(h.state.reply, undefined);

  await playbackDone(h.ctx, {
    terminal_id: "vocat-1",
    stream_id: h.state.mode.kind === "speaking" ? h.state.mode.streamId : 99,
    aborted: false,
    underruns_delta: 0,
  });
  await commit(h.ctx, {
    terminal_id: "vocat-1",
    seq: 2,
    transcript: "Just talking to myself",
    speech_at_ms: 0,
    audio_ms: 400,
  });
  assert.deepEqual(sent, ["Reply one."]);
});

test("notCaught aborts speculation, clears intercomTarget and recording, and speaks recovery line", async () => {
  const h = harness();
  h.state.mode = { kind: "recording" };
  await speculate(h.ctx, { terminal_id: "vocat-1", seq: 1, transcript: "half guess", speech_at_ms: 0 });
  h.state.mode = { kind: "recording", intercomTarget: "mint" };
  let notified = 0;
  h.ctx.notify = () => { notified++; };

  await notCaught(h.ctx, "vocat-1");

  assert.equal(h.brain.aborted.length, 1);
  assert.equal(h.state.speculation, undefined);
  assert.equal(h.state.mode.kind, "speaking");
  assert.ok(notified >= 1);
  assert.ok(h.edge.spoken.some((s) => s.text.includes(NOT_CAUGHT_LINE)));
});

test("deliverIntercom skips recording targets, stops prior audio, clears drawers, and chimes after speakStart", async () => {
  const h = harness();
  // Skip actively recording target cleanly so count stays 0.
  h.mintState.mode = { kind: "recording" };
  const skipped = await deliverIntercom(h.ctx, {
    fromLabel: "Sam",
    fromCompanionId: "greg",
    target: "mint",
    message: "Dinner is ready",
  });
  assert.equal(skipped.matched, true);
  assert.equal(skipped.count, 0);
  assert.equal(h.edge.stopAudios.length, 0);
  assert.equal(h.edge.starts.length, 0);

  // Ready target in pair drawer: stopAudio -> clear drawer + restore brightness -> speakStart -> chime("intercom").
  h.mintState.mode = { kind: "drawer", drawer: "pair", returnTo: "menu", page: 0 };
  h.mintState.previousBrightness = 55;
  const order: string[] = [];
  const origStop = h.edge.stopAudio.bind(h.edge);
  const origStart = h.edge.speakStart.bind(h.edge);
  const origChime = h.edge.chime.bind(h.edge);
  h.edge.stopAudio = (id) => { order.push(`stop:${id}`); origStop(id); };
  h.edge.speakStart = (id, sid, voice) => { order.push(`start:${id}`); origStart(id, sid, voice); };
  h.edge.chime = (id, kind) => { order.push(`chime:${id}:${kind}`); origChime(id, kind); };

  const ok = await deliverIntercom(h.ctx, {
    fromLabel: "Sam",
    fromCompanionId: "greg",
    target: "mint",
    message: "Dinner is ready",
  });
  assert.equal(ok.count, 1);
  assert.equal(h.mintState.mode.kind, "speaking");
  assert.equal(h.edge.powers.at(-1)?.brightness, 55);
  assert.deepEqual(order, ["stop:vocat-2", "start:vocat-2", "chime:vocat-2:intercom"]);

  // speakPhrase also clears an open pair drawer and restores brightness.
  h.state.mode = { kind: "drawer", drawer: "pair", returnTo: "menu", page: 0 };
  h.state.previousBrightness = 42;
  await speakPhrase(h.ctx, "vocat-1", "Hello.");
  assert.equal(h.state.mode.kind, "speaking");
  assert.equal(h.edge.powers.at(-1)?.brightness, 42);
});

test("voice fast-path supports multi-word/Unicode owner names, disambiguates non-self/online, rejects bare announce, and sleeps without waking", async () => {
  const h = harness();
  h.db.patchCompanion("greg", { ownerName: "Sam Smith" });
  h.db.patchCompanion("mint", { ownerName: "José García" });
  h.db.upsertCompanion({ id: "cake", name: "Cake", ownerName: "Mary Jane", form: "a cat", voice: "zoey", configured: true });

  // Bare "announce ..." must fall through to OpenCode, not broadcast.
  h.brain.nextTurn("I will let you know when it finishes.");
  await commit(h.ctx, { terminal_id: "vocat-1", seq: 1, transcript: "announce when the timer is done", speech_at_ms: 0, audio_ms: 500 });
  assert.equal(h.brain.inputs.length, 1);

  // Explicit "announce to everyone ..." triggers zero-LLM broadcast.
  await commit(h.ctx, { terminal_id: "vocat-1", seq: 2, transcript: "announce to everyone snacks are ready", speech_at_ms: 0, audio_ms: 500 });
  assert.equal(h.brain.inputs.length, 1);
  assert.ok(h.edge.spoken.some((s) => s.terminalId === "vocat-2" && s.text.includes("snacks are ready")));

  // Multi-word & Unicode owner name matching ("Tell José García ...").
  h.edge.spoken.length = 0;
  await commit(h.ctx, { terminal_id: "vocat-1", seq: 3, transcript: "Tell José García dinner is ready", speech_at_ms: 0, audio_ms: 500 });
  assert.equal(h.brain.inputs.length, 1);
  assert.equal(
    h.edge.spoken.filter((s) => s.terminalId === "vocat-2").map((s) => s.text).join(" "),
    "Sam Smith says: dinner is ready",
  );

  // Disambiguation: prefer non-self and online when two companions share a first name.
  h.db.patchCompanion("cake", { ownerName: "Sam Jones" });
  assert.equal(
    resolveCompanionTarget(h.db, "Sam", { excludeCompanionId: "greg" })?.id,
    "cake",
  );
  h.db.patchCompanion("mint", { ownerName: "Sam Lee" });
  assert.equal(
    resolveCompanionTarget(h.db, "Sam", { excludeCompanionId: "greg", onlineCompanionIds: new Set(["mint"]) })?.id,
    "mint",
  );

  // "go to sleep" chimes cancel + dims to 0 without speaking or rendering after power(0).
  h.edge.spoken.length = 0;
  h.edge.screens.length = 0;
  h.edge.chimes.length = 0;
  h.edge.powers.length = 0;
  await commit(h.ctx, { terminal_id: "vocat-1", seq: 4, transcript: "go to sleep", speech_at_ms: 0, audio_ms: 400 });
  assert.equal(h.brain.inputs.length, 1);
  assert.deepEqual(h.edge.chimes, [{ terminalId: "vocat-1", kind: "cancel" }]);
  assert.deepEqual(h.edge.powers, [{ terminalId: "vocat-1", brightness: 0 }]);
  assert.equal(h.edge.spoken.length, 0);
  assert.equal(h.edge.screens.length, 0);
});

test("history rows record assistant reply strictly after user message even on a fixed clock", async () => {
  const h = harness();
  // Normal LLM turn on fixed clock.
  h.brain.nextTurn("Hello back.");
  await commit(h.ctx, { terminal_id: "vocat-1", seq: 1, transcript: "hello", speech_at_ms: 0, audio_ms: 400 });
  let msgs = h.db.listMessages({ companionId: "greg", limit: 10 }).messages;
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0]?.role, "user");
  assert.equal(msgs[1]?.role, "assistant");
  assert.ok((msgs[1]?.tsMs ?? 0) > (msgs[0]?.tsMs ?? 0));

  // Fast-path turn on fixed clock.
  h.now.value += 1000;
  await commit(h.ctx, { terminal_id: "vocat-1", seq: 2, transcript: "what time is it", speech_at_ms: 0, audio_ms: 400 });
  msgs = h.db.listMessages({ companionId: "greg", limit: 10 }).messages;
  assert.equal(msgs.at(-2)?.role, "user");
  assert.equal(msgs.at(-1)?.role, "assistant");
  assert.ok((msgs.at(-1)?.tsMs ?? 0) > (msgs.at(-2)?.tsMs ?? 0));

  // Intercom turn on fixed clock.
  h.now.value += 1000;
  await commit(h.ctx, { terminal_id: "vocat-1", seq: 3, transcript: "Tell Leo dinner", speech_at_ms: 0, audio_ms: 400 });
  msgs = h.db.listMessages({ companionId: "greg", limit: 10 }).messages;
  assert.equal(msgs.at(-2)?.role, "user");
  assert.equal(msgs.at(-1)?.role, "assistant");
  assert.ok((msgs.at(-1)?.tsMs ?? 0) > (msgs.at(-2)?.tsMs ?? 0));
});

test("turn prompt footer indexes active family and personal memory keys without dumping values", () => {
  const h = harness();
  const companion = h.db.getCompanion("greg");
  assert.ok(companion !== undefined);

  // Empty DB omits family: and mem: completely.
  const emptyFooter = formatTurnPrompt(h.ctx, { text: "hi", companion, state: h.state });
  assert.doesNotMatch(emptyFooter, /family:/);
  assert.doesNotMatch(emptyFooter, /mem:/);

  h.db.putMemory({ scope: "shared", key: "groceries", value: ["milk", "eggs"], updatedBy: "Mint" });
  h.db.putMemory({ scope: "shared", key: "wifi_guest", value: "sunflower", updatedBy: "Sam" });
  h.db.putMemory({ scope: "companion:greg", key: "favorite_tea", value: "earl grey", updatedBy: "Greg" });

  const footer = formatTurnPrompt(h.ctx, { text: "what is on the grocery list", companion, state: h.state });
  assert.match(footer, /family: groceries, wifi_guest/);
  assert.match(footer, /mem: favorite_tea/);
  assert.doesNotMatch(footer, /sunflower|earl grey/, "values must stay out of the compact index");

  // Long family list caps at 12 keys with +N more.
  for (let i = 1; i <= 12; i++) {
    h.db.putMemory({ scope: "shared", key: `z_note_${String(i).padStart(2, "0")}`, value: i });
  }
  const capped = formatTurnPrompt(h.ctx, { text: "hi", companion, state: h.state });
  assert.match(capped, /family: .*\+2 more/);
});
