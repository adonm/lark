import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LarkDb } from "./db.ts";
import { FakeEdge, settle } from "./testfakes.ts";
import type { UiContext } from "./router_ui.ts";
import { handlePointer } from "./router_ui.ts";
import type { TerminalState } from "./router_internal.ts";

function harness(): { ctx: UiContext; state: TerminalState; mintState: TerminalState; edge: FakeEdge; db: LarkDb } {
  const dir = mkdtempSync(join(tmpdir(), "lark-ui-test-"));
  const db = new LarkDb(join(dir, "lark.db"));
  db.upsertCompanion({ id: "greg", name: "Greg", ownerName: "Sam", form: "a chameleon", voice: "juniper", configured: true });
  db.upsertCompanion({ id: "mint", name: "Mint", ownerName: "Leo", form: "a frog", voice: "sterling", configured: true });
  db.upsertCompanion({ id: "cake", name: "Cake", ownerName: "", form: "a cat", voice: "echo", configured: true });
  const edge = new FakeEdge();
  const state: TerminalState = {
    id: "vocat-1",
    companionId: "greg",
    info: { terminal_id: "vocat-1", board: "esp-vocat", firmware: "0.24.0", width: 360, height: 360, shape: "round", ip: "10.0.0.10", reconnects: 0 },
    mode: { kind: "idle" },
    idleCaption: "",
    previousBrightness: 85,
    specSeq: 0,
  };
  const mintState: TerminalState = {
    id: "vocat-2",
    companionId: "mint",
    info: { terminal_id: "vocat-2", board: "esp-vocat", firmware: "0.24.0", width: 360, height: 360, shape: "round", ip: "10.0.0.11", reconnects: 0 },
    mode: { kind: "idle" },
    idleCaption: "",
    previousBrightness: 85,
    specSeq: 0,
  };
  const ctx: UiContext = {
    db,
    edge,
    dc: undefined,
    portraits: undefined,
    terminals: () => [state, mintState],
    now: () => 1_760_000_000_000,
    log: () => undefined,
    notify: () => undefined,
    clearPortraitCache: () => undefined,
  };
  return { ctx, state, mintState, edge, db };
}

test("menu pointer navigation clamps pages and unwinds one drawer at a time", async () => {
  const { ctx, state, edge } = harness();
  await handlePointer(ctx, state, "menu-open", "menu");
  assert.deepEqual(state.mode, { kind: "drawer", drawer: "menu", page: 0 });

  await handlePointer(ctx, state, "menu-prev", "2");
  assert.equal(state.mode.kind === "drawer" ? state.mode.page : -1, 2);
  await handlePointer(ctx, state, "menu-next", "");
  assert.equal(state.mode.kind === "drawer" ? state.mode.page : -1, 3);
  await handlePointer(ctx, state, "menu-prev", "");
  assert.equal(state.mode.kind === "drawer" ? state.mode.page : -1, 2);
  await handlePointer(ctx, state, "menu-page", "-5");
  assert.equal(state.mode.kind === "drawer" ? state.mode.page : -1, 0);

  await handlePointer(ctx, state, "menu-open", "volume");
  assert.deepEqual(state.mode, { kind: "drawer", drawer: "volume", returnTo: "menu", page: 0 });

  await handlePointer(ctx, state, "menu-back", "");
  assert.deepEqual(state.mode, { kind: "drawer", drawer: "menu", page: 0 }, "volume backs out to Menu");
  await handlePointer(ctx, state, "menu-back", "");
  assert.deepEqual(state.mode, { kind: "idle" });
  assert.equal(edge.lastScreen()?.kind, "home");
});

test("volume buttons clamp at both ends and mirror the edge", async () => {
  const { ctx, state, edge, db } = harness();
  db.setTerminalVolume(state.id, 95);
  await handlePointer(ctx, state, "volume-step", "10");
  await handlePointer(ctx, state, "vol-up", "");
  assert.equal(db.getTerminalVolume(state.id), 100);
  assert.equal(edge.volumes.at(-1)?.level, 100);

  db.setTerminalVolume(state.id, 5);
  await handlePointer(ctx, state, "volume-step", "-10");
  await handlePointer(ctx, state, "vol-down", "");
  assert.equal(db.getTerminalVolume(state.id), 0);
  assert.equal(edge.lastScreen()?.kind, "volume");
});

test("1-tap Intercom drawer lists All rooms and household companions and starts recording on tap", async () => {
  const { ctx, state, edge } = harness();
  await handlePointer(ctx, state, "menu-open", "intercom");
  assert.deepEqual(state.mode, { kind: "drawer", drawer: "intercom", returnTo: "", page: 0 });
  const screen = edge.lastScreen();
  assert.equal(screen?.kind, "list");
  assert.equal(screen?.title, "Intercom");
  assert.deepEqual(
    screen?.items?.map((item) => ({ id: item.id, label: item.label, detail: item.detail })),
    [
      { id: "intercom-all", label: "All rooms", detail: "1 online" },
      { id: "intercom-cake", label: "Cake", detail: "Offline" },
      { id: "intercom-mint", label: "Leo (Mint)", detail: "Online" },
    ],
  );

  // Tapping Back when opened from Home returns straight to Home.
  await handlePointer(ctx, state, "menu-back", "");
  assert.deepEqual(state.mode, { kind: "idle" });
  assert.equal(edge.lastScreen()?.kind, "home");

  // Reopen from Menu, then tap Leo (Mint) -> arms intercomTarget + starts recording immediately.
  await handlePointer(ctx, state, "menu-open", "menu");
  await handlePointer(ctx, state, "menu-open", "intercom");
  assert.deepEqual(state.mode, { kind: "drawer", drawer: "intercom", returnTo: "menu", page: 0 });
  await handlePointer(ctx, state, "intercom-mint", "intercom-mint");
  assert.deepEqual(state.mode, { kind: "recording", intercomTarget: "mint" });
  assert.deepEqual(edge.recStarts, ["vocat-1"]);
  assert.equal(edge.chimes.at(-1)?.kind, "tap");
  assert.equal(edge.lastScreen()?.status, "recording");
  assert.equal(edge.lastScreen()?.caption, "To Leo…");
});

test("stats drawer shows owner name and device info as ScreenItem entries", async () => {
  const { ctx, state, edge } = harness();
  await handlePointer(ctx, state, "menu-open", "stats");
  const screen = edge.lastScreen();
  assert.equal(screen?.kind, "stats");
  assert.ok(screen?.items?.some((item) => item.label === "Owner" && item.detail === "Sam"));
  assert.ok(screen?.items?.some((item) => item.label === "Voice" && item.detail === "Juniper"));
});

test("leaving pairing restores brightness (including via close) and tapping Listen shows recording UI", async () => {
  const { ctx, state, edge } = harness();
  state.mode = { kind: "drawer", drawer: "pair", page: 0 };
  state.previousBrightness = 40;
  await handlePointer(ctx, state, "pair-close", "");
  assert.equal(edge.powers.at(-1)?.brightness, 40, "leaving pairing restores brightness");

  state.mode = { kind: "drawer", drawer: "pair", page: 0 };
  state.previousBrightness = 65;
  await handlePointer(ctx, state, "close", "");
  assert.deepEqual(state.mode, { kind: "drawer", drawer: "menu", page: 0 });
  assert.equal(edge.powers.at(-1)?.brightness, 65, "close restores brightness from pair drawer");

  await handlePointer(ctx, state, "listen", "");
  assert.deepEqual(state.mode, { kind: "recording" });
  assert.equal(edge.lastScreen()?.status, "recording");
  await settle();
});

test("opening Intercom or tapping Listen while speaking stops active audio cleanly", async () => {
  const { ctx, state, edge } = harness();
  state.mode = { kind: "speaking", streamId: 9, audio: "ambient", caption: "Rain · 5m" };

  await handlePointer(ctx, state, "intercom", "intercom");
  assert.deepEqual(edge.stopAudios, ["vocat-1"]);
  assert.deepEqual(state.mode, { kind: "drawer", drawer: "intercom", returnTo: "", page: 0 });

  await handlePointer(ctx, state, "intercom-mint", "intercom-mint");
  assert.deepEqual(state.mode, { kind: "recording", intercomTarget: "mint" });
  assert.deepEqual(edge.recStarts, ["vocat-1"]);

  state.mode = { kind: "speaking", streamId: 10, audio: "intercom", caption: "From Leo" };
  edge.stopAudios.length = 0;
  await handlePointer(ctx, state, "listen", "");
  assert.deepEqual(edge.stopAudios, ["vocat-1"]);
  assert.deepEqual(state.mode, { kind: "recording" });
});

test("memories drawer distinguishes Family board entries and detail view shows attribution and list bullets", async () => {
  const { ctx, state, edge, db } = harness();
  db.putMemory({ scope: "shared", key: "groceries", value: ["milk", "eggs"], updatedBy: "Mint" });
  db.putMemory({ scope: "companion:greg", key: "favorite_tea", value: "jasmine", updatedBy: "Greg" });

  await handlePointer(ctx, state, "menu-open", "memories");
  const listScreen = edge.lastScreen();
  assert.equal(listScreen?.kind, "list");
  assert.deepEqual(
    listScreen?.items?.map((item) => ({ id: item.id, label: item.label, detail: item.detail })),
    [
      { id: "memory-shared-groceries", label: "Family: groceries", detail: "milk, eggs" },
      { id: "memory-companion:greg-favorite_tea", label: "favorite_tea", detail: "jasmine" },
    ],
  );

  await handlePointer(ctx, state, "memory-shared-groceries", "memory-shared-groceries");
  const detailScreen = edge.lastScreen();
  assert.equal(detailScreen?.kind, "detail");
  assert.equal(detailScreen?.title, "Family: groceries");
  assert.equal(detailScreen?.body, "Saved by Mint\n\n- milk\n- eggs");
});
