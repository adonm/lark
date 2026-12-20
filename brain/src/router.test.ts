import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LarkDb } from "./db.ts";
import { Router, sanitizeSpeech, type RouterDc } from "./router.ts";
import { FakeBrain, FakeEdge, settle } from "./testfakes.ts";

const TERMINAL = {
  terminal_id: "vocat-1",
  board: "esp-vocat",
  firmware: "0.21.0",
  width: 360,
  height: 360,
  shape: "round" as const,
  ip: "127.0.0.1",
  reconnects: 0,
};

const TERMINAL_MINT = {
  terminal_id: "vocat-2",
  board: "esp-vocat",
  firmware: "0.21.0",
  width: 360,
  height: 360,
  shape: "round" as const,
  ip: "127.0.0.2",
  reconnects: 0,
};

class FakeDc implements RouterDc {
  readonly sent: Array<{ accountId: number; chatId: number; text: string }> = [];
  readonly unpaired: number[] = [];
  paired = [{ id: 10, name: "Sam", address: "sam@example.org" }];
  invite = "https://i.delta.chat/#abc&a=greg";

  async sendText(accountId: number, chatId: number, text: string): Promise<void> {
    this.sent.push({ accountId, chatId, text });
  }

  async listPairedContacts(): Promise<Array<{ id: number; name: string; address: string }>> {
    return this.paired;
  }

  async unpairContact(_companionId: string, contactId: number): Promise<void> {
    this.unpaired.push(contactId);
    this.paired = this.paired.filter((contact) => contact.id !== contactId);
  }

  async pairInvite(): Promise<string> {
    return this.invite;
  }

  accountForCompanion(): number {
    return 1;
  }
}

interface Harness {
  dir: string;
  db: LarkDb;
  edge: FakeEdge;
  brain: FakeBrain;
  dc: FakeDc;
  router: Router;
  now: { value: number };
}

function harness(options: { portrait?: string; ownerName?: string; withMint?: boolean } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "lark-router-test-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({
    id: "greg",
    name: "Greg",
    ownerName: options.ownerName ?? "",
    form: "an old chameleon",
    personality: "dry",
    voice: "juniper",
    configured: true,
    portraitId: options.portrait ?? "",
  });
  if (options.withMint) {
    db.upsertCompanion({
      id: "mint",
      name: "Mint",
      ownerName: "Leo",
      form: "a moss frog",
      personality: "sunny",
      voice: "sterling",
      configured: true,
    });
    db.upsertTerminal({
      id: "vocat-1",
      kind: "esp-vocat",
      companionId: "greg",
      ip: "127.0.0.1",
      port: 0,
      lastSeen: 1,
      createdAt: "2026-01-01T00:00:00Z",
    });
    db.upsertTerminal({
      id: "vocat-2",
      kind: "esp-vocat",
      companionId: "mint",
      ip: "127.0.0.2",
      port: 0,
      lastSeen: 1,
      createdAt: "2026-01-01T00:00:00Z",
    });
  }
  const edge = new FakeEdge();
  const brain = new FakeBrain();
  const dc = new FakeDc();
  const now = { value: 1_760_000_000_000 };
  const router = new Router({
    db,
    edge,
    brain,
    dc,
    ...(options.portrait === undefined
      ? {}
      : { portraits: { dirFor: (portraitId: string) => join(dir, "portraits", portraitId), request: async () => options.portrait ?? "" } }),
    now: () => now.value,
    log: () => undefined,
  });
  return { dir, db, edge, brain, dc, router, now };
}

async function connect(h: Harness, alsoMint = false): Promise<void> {
  h.edge.emit("ready", {
    models: {
      stt: { state: "ready" },
      tts: { state: "ready" },
      smart_turn: { state: "ready" },
      silero: { state: "ready" },
    },
  });
  h.edge.emit("terminal.connected", TERMINAL);
  if (alsoMint) h.edge.emit("terminal.connected", TERMINAL_MINT);
  await settle();
}

test("connected terminal renders the pixel home screen with intercom button", async () => {
  const h = harness();
  await connect(h);
  const screen = h.edge.lastScreen();
  assert.equal(screen?.kind, "home");
  assert.equal(screen?.companion_name, "Greg");
  assert.equal(screen?.status, "idle");
  assert.equal(screen?.show_intercom, true);
  assert.equal(h.db.getTerminal("vocat-1")?.companionId, "greg");
});

test("1-tap Screen Intercom delivers zero-LLM TTS in target companion Phonon voice", async () => {
  const h = harness({ ownerName: "Sam", withMint: true });
  await connect(h, true);

  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "menu-open", value: "intercom" });
  await settle();
  const list = h.edge.lastScreen("vocat-1");
  assert.equal(list?.kind, "list");
  assert.equal(list?.title, "Intercom");
  assert.equal(list?.items?.[1]?.label, "Leo (Mint)");

  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "intercom-mint", value: "intercom-mint" });
  await settle();
  assert.deepEqual(h.edge.recStarts, ["vocat-1"]);
  assert.equal(h.edge.lastScreen("vocat-1")?.caption, "To Leo…");

  h.edge.emit("turn.commit", {
    terminal_id: "vocat-1",
    seq: 1,
    transcript: "Come eat lunch",
    speech_at_ms: 0,
    audio_ms: 600,
  });
  await settle(20);

  assert.equal(h.brain.inputs.length, 0);
  assert.equal(h.edge.starts.find((s) => s.terminalId === "vocat-2")?.voice, "sterling");
  assert.equal(
    h.edge.spoken.filter((s) => s.terminalId === "vocat-2").map((s) => s.text).join(" "),
    "Sam says: Come eat lunch",
  );
  assert.equal(
    h.edge.spoken.filter((s) => s.terminalId === "vocat-1").map((s) => s.text).join(" "),
    "Sent to Leo.",
  );
});

test("a committed turn streams speech and speculation is promoted", async () => {
  const h = harness();
  await connect(h);
  h.brain.nextTurn("Hello there. How are you?", ["Hello ", "there. ", "How are you?"]);

  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "listen", value: "" });
  await settle();
  assert.equal(h.edge.lastScreen()?.status, "recording");

  h.edge.emit("turn.speculate", {
    terminal_id: "vocat-1",
    seq: 1,
    transcript: "hello greg",
    speech_at_ms: 100,
  });
  await settle();
  assert.equal(h.brain.speculated.length, 1);

  h.edge.emit("turn.commit", {
    terminal_id: "vocat-1",
    seq: 1,
    transcript: "hello greg",
    speech_at_ms: 100,
    audio_ms: 900,
  });
  await settle(20);

  assert.ok(h.brain.inputs.at(-1)?.text.includes("hello greg"));
  assert.equal(h.brain.promoted.length, 1);
  assert.ok(h.brain.promoted[0]?.includes("hello greg"));
  assert.ok(h.edge.starts.length >= 1);
  const text = h.edge.spoken.map((chunk) => chunk.text).join(" ");
  assert.match(text, /Hello/);
  assert.match(text, /How are you/);
  assert.ok(h.edge.ends.length >= 1);
  assert.equal(h.edge.lastScreen()?.status, "speaking");

  h.edge.emit("playback.done", { terminal_id: "vocat-1", stream_id: 1, aborted: false, underruns_delta: 0 });
  await settle();
  assert.equal(h.edge.lastScreen()?.status, "idle");
});

test("leaving speaking clears the stale caption and restores the menu", async () => {
  const h = harness();
  await connect(h);
  h.brain.nextTurn("Hello there.", ["Hello there."]);

  h.edge.emit("turn.commit", {
    terminal_id: "vocat-1",
    seq: 1,
    transcript: "hello greg",
    speech_at_ms: 0,
    audio_ms: 700,
  });
  await settle(20);
  assert.equal(h.edge.lastScreen()?.status, "speaking");
  assert.equal(h.edge.lastScreen()?.caption, "Hello there.");

  await h.router.refreshCompanion("greg");
  assert.equal(h.edge.lastScreen()?.caption, "Hello there.");

  h.edge.emit("playback.done", { terminal_id: "vocat-1", stream_id: 1, aborted: false, underruns_delta: 0 });
  await settle();
  assert.equal(h.edge.lastScreen()?.status, "idle");
  assert.equal(h.edge.lastScreen()?.caption, "");

  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "listen", value: "" });
  await settle();
  assert.equal(h.edge.lastScreen()?.status, "recording");
  assert.equal(h.edge.lastScreen()?.caption, "");
  h.edge.emit("turn.cancel", { terminal_id: "vocat-1", seq: 1, reason: "user" });
  await settle();
  assert.equal(h.edge.lastScreen()?.status, "idle");
  assert.equal(h.edge.lastScreen()?.caption, "");
});

test("refreshing a companion resyncs persisted session instructions including ownerName", async () => {
  const h = harness();
  h.db.putSession({
    companionId: "greg",
    sessionId: "sess-greg",
    updatedAt: 1,
    contractHash: "",
    contextAfterMs: 0,
  });
  h.db.patchCompanion("greg", { name: "Gregory", ownerName: "Sam", personality: "a calm new lizard" });

  await h.router.refreshCompanion("greg");

  assert.deepEqual(h.brain.companionUpdates, [{
    sessionID: "sess-greg",
    companion: { id: "greg", name: "Gregory", ownerName: "Sam", personality: "a calm new lizard" },
  }]);
});

test("a stale stored session binding is replaced", async () => {
  const h = harness({ ownerName: "Sam" });
  h.db.putSession({ companionId: "greg", sessionId: "ses_stale", updatedAt: 1, contractHash: "", contextAfterMs: 0 });
  h.brain.missingSessions.add("ses_stale");
  h.brain.nextTurn("Fresh session reply.", ["Fresh session reply."]);
  await connect(h);
  h.edge.emit("turn.commit", {
    terminal_id: "vocat-1",
    seq: 1,
    transcript: "hello greg",
    speech_at_ms: 0,
    audio_ms: 500,
  });
  await settle(20);
  assert.deepEqual(h.brain.sessions, [{ id: "greg", name: "Greg", ownerName: "Sam", personality: "dry" }]);
  assert.equal(h.db.getSession("greg"), undefined, "the stale row is dropped");
  assert.equal(h.brain.inputs.at(-1)?.sessionID, "sess-greg");
  assert.match(h.edge.spoken.map((chunk) => chunk.text).join(" "), /Fresh session/);
});

test("a healthy stored session is trusted without a per-turn probe", async () => {
  const h = harness();
  h.db.putSession({ companionId: "greg", sessionId: "ses_live", updatedAt: 1, contractHash: "", contextAfterMs: 0 });
  h.brain.nextTurn("Reused session reply.", ["Reused session reply."]);
  await connect(h);
  h.edge.emit("turn.commit", {
    terminal_id: "vocat-1",
    seq: 1,
    transcript: "hello again",
    speech_at_ms: 0,
    audio_ms: 500,
  });
  await settle(20);
  assert.deepEqual(h.brain.sessions, []);
  assert.equal(h.brain.inputs.at(-1)?.sessionID, "ses_live");
  assert.match(h.edge.spoken.map((chunk) => chunk.text).join(" "), /Reused session/);
});

test("a mismatched commit aborts speculation and runs a fresh turn", async () => {
  const h = harness();
  await connect(h);
  h.brain.nextTurn("Wrong guess reply.", ["Wrong guess reply."]);
  h.edge.emit("turn.speculate", { terminal_id: "vocat-1", seq: 4, transcript: "wrong guess", speech_at_ms: 0 });
  await settle();
  h.brain.nextTurn("A fresh reply.", ["A fresh reply."]);
  h.edge.emit("turn.commit", {
    terminal_id: "vocat-1",
    seq: 4,
    transcript: "right question",
    speech_at_ms: 0,
    audio_ms: 500,
  });
  await settle(20);
  assert.equal(h.brain.aborted.length, 1);
  assert.ok(h.brain.aborted[0]?.includes("wrong guess"));
  assert.deepEqual(h.brain.promoted, []);
  assert.ok(h.brain.inputs.at(-1)?.text.includes("right question"));
  assert.match(h.edge.spoken.map((chunk) => chunk.text).join(" "), /A fresh reply/);
});

test("not-caught speaks the fixed recovery line and clears intercom/speculation state", async () => {
  const h = harness({ ownerName: "Sam", withMint: true });
  await connect(h, true);

  // Start a 1-tap Screen Intercom recording, then fail with turn.not_caught.
  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "menu-open", value: "intercom" });
  await settle();
  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "intercom-mint", value: "intercom-mint" });
  await settle();
  assert.equal(h.router.liveState("greg"), "recording");

  h.edge.emit("turn.not_caught", { terminal_id: "vocat-1" });
  await settle();
  assert.match(h.edge.spoken.map((chunk) => chunk.text).join(" "), /didn't catch that/);
  const diag = h.router.diagnostics();
  assert.equal(diag.terminals.find((t) => t.id === "vocat-1")?.recording, false);

  // Subsequent normal turn must go to OpenCode, not remain stuck in intercom mode.
  h.edge.emit("playback.done", { terminal_id: "vocat-1", stream_id: 1, aborted: false, underruns_delta: 0 });
  await settle();
  h.brain.nextTurn("Normal LLM reply.");
  h.edge.emit("turn.commit", {
    terminal_id: "vocat-1",
    seq: 2,
    transcript: "tell me a joke",
    speech_at_ms: 0,
    audio_ms: 500,
  });
  await settle(20);
  assert.equal(h.brain.inputs.length, 1);
  assert.equal(h.edge.spoken.filter((s) => s.terminalId === "vocat-2").length, 0);
});

test("spoken sanitising", () => {
  assert.equal(sanitizeSpeech("**Hi** [silent] there"), "Hi there");
});

test("one voice turn writes exactly one user row", async () => {
  const h = harness();
  await connect(h);
  h.brain.nextTurn("A single reply.", ["A single reply."]);
  h.edge.emit("turn.commit", {
    terminal_id: "vocat-1",
    seq: 1,
    transcript: "hello greg",
    speech_at_ms: 0,
    audio_ms: 500,
  });
  await settle(20);
  const rows = h.db.listMessages({ companionId: "greg", limit: 50 }).messages;
  assert.equal(rows.filter((row) => row.role === "user").length, 1);
  assert.equal(rows.filter((row) => row.role === "assistant").length, 1);
  assert.equal(rows.find((row) => row.role === "user")?.text, "hello greg");
});

test("polling snapshots reuse cached portrait and include owner_name, timers, memories, household", async () => {
  const portraitId = "a".repeat(32);
  const h = harness({ portrait: portraitId, ownerName: "Sam", withMint: true });
  const dir = join(h.dir, "portraits", portraitId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "sheet.png"), Buffer.from("portrait-bytes"));
  h.db.putMemory({ scope: "companion:greg", key: "tea", value: "earl grey" });
  h.db.putMemory({ scope: "shared", key: "dinner", value: "6pm" });
  h.db.insertTimer({
    id: "tm1",
    companionId: "greg",
    label: "Tea",
    say: "Tea ready",
    chime: "tap",
    wakeAgent: false,
    createdAt: new Date(h.now.value).toISOString(),
    fireAt: new Date(h.now.value + 120_000).toISOString(),
    notes: [],
  });

  const first = h.router.snapshot("greg");
  assert.equal(first.companion.owner_name, "Sam");
  assert.equal(first.companion.portraitUrl, `/remote/api/portrait?v=${portraitId}`);
  assert.equal(first.timers.length, 1);
  assert.equal(first.timers[0]?.label, "Tea");
  assert.equal(first.memories.length, 2);
  assert.equal(first.household?.find((r) => r.companion_id === "mint")?.owner_name, "Leo");

  rmSync(join(dir, "sheet.png"));
  assert.equal(h.router.snapshot("greg").companion.portraitUrl, first.companion.portraitUrl);
  assert.equal(h.router.snapshot("greg").companion.portraitUrl?.includes("base64"), false);
});

test("a device reply within the 60 s window is sent back to Delta Chat", async () => {
  const h = harness();
  await connect(h);
  await h.router.notifyDcTurn({
    companionId: "greg",
    text: "how is the garden",
    sender: "Sam",
    peer: "sam@example.org",
    private: false,
    accountId: 1,
    chatId: 77,
  });
  await settle();
  assert.match(
    h.brain.inputs.at(-1)?.text ?? "",
    /^Speaker: Sam via Delta Chat \(public\)\nhow is the garden\n\[state: now: .* · form: an old chameleon · voice: juniper · volume: 55% · timers: none\]$/,
  );
  h.edge.emit("playback.done", { terminal_id: "vocat-1", stream_id: 1, aborted: false, underruns_delta: 0 });
  await settle();
  h.brain.nextTurn("The tomatoes are ripe.", ["The tomatoes are ripe."]);
  h.edge.emit("turn.commit", {
    terminal_id: "vocat-1",
    seq: 1,
    transcript: "tell Sam the tomatoes are ripe",
    speech_at_ms: 0,
    audio_ms: 500,
  });
  await settle(20);
  assert.deepEqual(h.dc.sent.at(-1), { accountId: 1, chatId: 77, text: "The tomatoes are ripe." });
  const routed = h.db
    .listMessages({ companionId: "greg", channel: "deltachat", limit: 10 })
    .messages.find((message) => message.text === "The tomatoes are ripe.");
  assert.equal(routed?.peer, "sam@example.org");
  assert.equal(routed?.role, "assistant");
});

test("private Delta Chat turns are marked private and offline terminals explicit", async () => {
  const h = harness();
  await h.router.notifyDcTurn({
    companionId: "greg",
    text: "a secret",
    sender: "Sam",
    peer: "sam@example.org",
    private: true,
  });
  assert.match(
    h.brain.inputs.at(-1)?.text ?? "",
    /^Speaker: Sam via Delta Chat \(private\)\na secret\n\[state: .* · terminal: offline · timers: none\]$/,
  );
});

test("volume, voice and unpair menus call shared commands", async () => {
  const h = harness();
  await connect(h);
  h.db.setTerminalVolume("vocat-1", 50);

  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "menu-open", value: "menu" });
  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "menu-open", value: "volume" });
  await settle();
  assert.equal(h.edge.lastScreen()?.kind, "volume");

  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "volume-step", value: "10" });
  await settle();
  assert.equal(h.db.getTerminalVolume("vocat-1"), 60);
  assert.equal(h.edge.volumes.at(-1)?.level, 60);

  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "menu-back", value: "" });
  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "menu-open", value: "voice" });
  await settle();
  assert.equal(h.edge.lastScreen()?.kind, "voice");
  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "voice-set", value: "sterling" });
  await settle();
  assert.equal(h.db.getCompanion("greg")?.voice, "sterling");
  assert.equal(h.edge.previews.at(-1)?.voice, "sterling");

  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "menu-back", value: "" });
  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "menu-open", value: "unpair" });
  await settle();
  const list = h.edge.lastScreen();
  assert.equal(list?.title, "Unpair");
  assert.equal(list?.items?.[0]?.id, "unpair-10");
  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "unpair-10", value: "10" });
  await settle();
  assert.deepEqual(h.dc.unpaired, [10]);
});

test("pair menu raises brightness and shows the invite", async () => {
  const h = harness();
  await connect(h);
  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "menu-open", value: "menu" });
  h.edge.emit("pointer.action", { terminal_id: "vocat-1", action: "menu-open", value: "pair" });
  await settle();
  assert.equal(h.edge.lastScreen()?.kind, "pair_qr");
  assert.equal(h.edge.lastScreen()?.invite, "https://i.delta.chat/#abc&a=greg");
  assert.equal(h.edge.powers.at(-1)?.brightness, 100);
});

test("lark_audio metronome and tune captions end in a clean home screen", async () => {
  const h = harness();
  await connect(h);

  const metro = await h.router.audioMetronome("greg", 100, 4, 10);
  assert.equal(metro.caption, "Metronome · 100 BPM (4/4)");
  assert.deepEqual(h.edge.metronomes, [{ terminalId: "vocat-1", bpm: 100, beats: 4, durationS: 10 }]);
  assert.equal(h.edge.lastScreen()?.status, "speaking");
  assert.equal(h.edge.lastScreen()?.caption, "Metronome · 100 BPM (4/4)");

  h.edge.emit("playback.done", { terminal_id: "vocat-1", stream_id: 1, aborted: false, underruns_delta: 0 });
  await settle();
  assert.equal(h.edge.lastScreen()?.status, "idle");

  const tune = await h.router.audioTune("greg", 120, "hum", [{ note: "C4", beats: 1 }], "Twinkle");
  assert.equal(tune.caption, "Tune · Twinkle (hum)");
  assert.equal(h.edge.tunes.length, 1);
  assert.deepEqual(h.edge.tunes[0]?.notes, [{ note: "C4", beats: 1 }]);
  assert.equal(h.edge.lastScreen()?.status, "speaking");

  await h.router.audioStop("greg");
  assert.equal(h.edge.lastScreen()?.status, "idle");
});

test("connecting restores default panel brightness so offline-dimmed boards wake", async () => {
  const h = harness();
  await connect(h);
  assert.deepEqual(h.edge.powers, [{ terminalId: "vocat-1", brightness: 85 }]);
});

test("local fast-path handles clock, volume, timers, and intercom without calling the LLM", async () => {
  const h = harness({ ownerName: "Sam", withMint: true });
  await connect(h, true);
  h.db.insertTimer({
    id: "t-fast",
    companionId: "greg",
    label: "Pasta",
    say: "Pasta done",
    chime: "celebrate",
    wakeAgent: false,
    createdAt: new Date(h.now.value).toISOString(),
    fireAt: new Date(h.now.value + 5 * 60_000).toISOString(),
    notes: [],
  });
  await h.router.refreshTimerCaptions();
  assert.equal(h.edge.lastScreen("vocat-1")?.caption, "Pasta · 5m");

  h.edge.emit("turn.commit", { terminal_id: "vocat-1", seq: 1, transcript: "What time is it?", speech_at_ms: 0, audio_ms: 500 });
  await settle(25);
  assert.equal(h.brain.inputs.length, 0);
  assert.match(h.edge.spoken.map((s) => s.text).join(" "), /It's \d+/);

  h.edge.emit("turn.commit", { terminal_id: "vocat-1", seq: 2, transcript: "Set volume to 40 percent", speech_at_ms: 0, audio_ms: 500 });
  await settle(25);
  assert.equal(h.brain.inputs.length, 0);
  assert.equal(h.db.getTerminalVolume("vocat-1"), 40);

  h.edge.emit("turn.commit", { terminal_id: "vocat-1", seq: 3, transcript: "How long left on the timer?", speech_at_ms: 0, audio_ms: 500 });
  await settle(25);
  assert.equal(h.brain.inputs.length, 0);
  assert.match(h.edge.spoken.map((s) => s.text).join(" "), /Pasta timer has 5m left/);

  h.edge.emit("turn.commit", { terminal_id: "vocat-1", seq: 4, transcript: "Tell Mint movie night starts now", speech_at_ms: 0, audio_ms: 500 });
  await settle(25);
  assert.equal(h.brain.inputs.length, 0);
  assert.equal(
    h.edge.spoken.filter((s) => s.terminalId === "vocat-2").map((s) => s.text).join(" "),
    "Sam says: movie night starts now",
  );
});

test("audioAmbient, broadcast, and household snapshot work across rooms", async () => {
  const h = harness({ ownerName: "Sam", withMint: true });
  await connect(h, true);
  const amb = await h.router.audioAmbient("greg", "rain", 300, true);
  assert.equal(amb.kind, "rain");
  assert.equal(amb.sleep_dim, true);
  assert.equal(h.edge.ambients.length, 1);
  assert.equal(h.edge.powers.at(-1)?.brightness, 0);

  const bc = await h.router.broadcast("Dinner is ready.");
  assert.equal(bc.count, 2);
  assert.ok(h.edge.chimes.some((c) => c.kind === "intercom"));

  const snap = h.router.snapshot("greg");
  assert.ok(Array.isArray(snap.household) && snap.household.length === 2);
});

test("background timer caption ticks never wake sleeping or unplugged battery terminals", async () => {
  const h = harness();
  await connect(h);
  h.db.insertTimer({
    id: "t-sleep",
    companionId: "greg",
    label: "Alarm",
    say: "Wake up",
    chime: "celebrate",
    wakeAgent: false,
    createdAt: new Date(h.now.value).toISOString(),
    fireAt: new Date(h.now.value + 60 * 60_000).toISOString(),
    notes: [],
  });
  await h.router.refreshTimerCaptions();
  assert.equal(h.edge.lastScreen()?.caption, "Alarm · 1h");
  const afterInitial = h.edge.screens.length;

  await h.router.refreshTimerCaptions();
  assert.equal(h.edge.screens.length, afterInitial);

  h.edge.emit("terminal.telemetry", {
    terminal_id: "vocat-1", wifi_rssi: -55, battery_pct: 80, charging: false, sleeping: false, cpu_pct: 10, free_heap: 100000, uptime_s: 60,
  });
  h.now.value += 5 * 60_000;
  await h.router.refreshTimerCaptions(true);
  assert.equal(h.edge.screens.length, afterInitial);

  h.edge.emit("terminal.telemetry", {
    terminal_id: "vocat-1", wifi_rssi: -55, battery_pct: 80, charging: true, sleeping: true, cpu_pct: 10, free_heap: 100000, uptime_s: 120,
  });
  await h.router.refreshTimerCaptions(true);
  assert.equal(h.edge.screens.length, afterInitial);

  h.edge.emit("terminal.telemetry", {
    terminal_id: "vocat-1", wifi_rssi: -55, battery_pct: 81, charging: true, sleeping: false, cpu_pct: 10, free_heap: 100000, uptime_s: 180,
  });
  await h.router.refreshTimerCaptions(true);
  assert.equal(h.edge.screens.length, afterInitial + 1);
  assert.equal(h.edge.lastScreen()?.caption, "Alarm · 55m");
});

test("opening intercom/menu or tapping listen while speaking stops audio and keeps modes exclusive", async () => {
  const h = harness({ ownerName: "Sam", withMint: true });
  await connect(h, true);

  // Start speaking via intercom on vocat-2, then open intercom drawer on vocat-2 (Bug #1).
  await h.router.deliverIntercom({ fromLabel: "Sam", fromCompanionId: "greg", target: "mint", message: "Lunch!" });
  const speakingDiag = h.router.diagnostics().terminals.find((t) => t.id === "vocat-2");
  assert.equal(speakingDiag?.speaking, true);
  assert.equal(speakingDiag?.drawer, "");

  h.edge.stopAudios.length = 0;
  h.edge.emit("pointer.action", { terminal_id: "vocat-2", action: "intercom", value: "intercom" });
  await settle();
  assert.deepEqual(h.edge.stopAudios, ["vocat-2"]);
  const drawerDiag = h.router.diagnostics().terminals.find((t) => t.id === "vocat-2");
  assert.equal(drawerDiag?.drawer, "intercom");
  assert.equal(drawerDiag?.speaking, false);
  assert.equal(drawerDiag?.recording, false);

  // Start speaking again on vocat-2, then tap listen (Bug #2).
  await h.router.deliverIntercom({ fromLabel: "Sam", fromCompanionId: "greg", target: "mint", message: "Now!" });
  h.edge.stopAudios.length = 0;
  h.edge.emit("pointer.action", { terminal_id: "vocat-2", action: "listen", value: "" });
  await settle();
  assert.deepEqual(h.edge.stopAudios, ["vocat-2"]);
  const recDiag = h.router.diagnostics().terminals.find((t) => t.id === "vocat-2");
  assert.equal(recDiag?.recording, true);
  assert.equal(recDiag?.speaking, false);
  assert.equal(recDiag?.drawer, "");
});

test("router delegates stream ID allocation exclusively to Edge.nextStreamId()", async () => {
  const h = harness();
  await connect(h);
  const pre = h.edge.nextStreamId();
  assert.equal(pre, 1);
  await h.router.speakPhrase("vocat-1", "First line.");
  const startId = h.edge.starts.at(-1)?.streamId;
  assert.equal(startId, 2);
  const post = h.edge.nextStreamId();
  assert.equal(post, 3);
});
