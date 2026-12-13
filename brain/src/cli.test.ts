import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { envFileToken, espImageVersion, otaConfirmed, token } from "./cli.ts";

function withEnv(name: string, value: string | undefined, run: () => void): void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

test("envFileToken reads LARK_TOKEN and strips quotes", () => {
  const config = mkdtempSync(join(tmpdir(), "lark-cli-env-"));
  mkdirSync(join(config, "lark"));
  writeFileSync(
    join(config, "lark", "lark.env"),
    "LARK_HOST=0.0.0.0\nLARK_TOKEN='abc123'\nLARK_PORT=8765\n",
  );
  withEnv("XDG_CONFIG_HOME", config, () => {
    assert.equal(envFileToken(), "abc123");
  });
});

test("espImageVersion parses valid ESP-IDF headers and rejects bad magic or non-ASCII", () => {
  const mk = (ver: string): Uint8Array => {
    const buf = new Uint8Array(96);
    buf[0] = 0xe9;
    buf.set([0x32, 0x54, 0xcd, 0xab], 32);
    buf.set(Buffer.from(ver, "latin1").subarray(0, 32), 48);
    return buf;
  };
  assert.equal(espImageVersion(mk("0.27.0")), "0.27.0");
  assert.equal(espImageVersion(mk("a".repeat(32))), "a".repeat(32));
  assert.throws(() => espImageVersion(new Uint8Array(79)), /descriptor/);
  const badMagic = mk("0.27.0");
  badMagic[0] = 0x00;
  assert.throws(() => espImageVersion(badMagic), /descriptor/);
  assert.throws(() => espImageVersion(mk("")), /invalid firmware version/);
  assert.throws(() => espImageVersion(mk("0.27\x01")), /invalid firmware version/);
});

test("otaConfirmed requires matching board, version, connection, cleared pending flag, and flipped slot", () => {
  const ok = { board: "esp-vocat", firmware: "0.28.0", running_partition: "ota_1", connected: true, ota_pending: false };
  assert.equal(otaConfirmed(ok, "esp-vocat", "ota_0", "0.28.0"), true);
  assert.equal(otaConfirmed(ok, "esp-vocat", "ota_1", "0.28.0"), false);
  assert.equal(otaConfirmed({ ...ok, ota_pending: true }, "esp-vocat", "ota_0", "0.28.0"), false);
  assert.equal(otaConfirmed({ ...ok, connected: false }, "esp-vocat", "ota_0", "0.28.0"), false);
  assert.equal(otaConfirmed({ ...ok, running_partition: "factory" }, "esp-vocat", "ota_0", "0.28.0"), false);
});

test("envFileToken tolerates a missing install", () => {
  const config = mkdtempSync(join(tmpdir(), "lark-cli-empty-"));
  withEnv("XDG_CONFIG_HOME", config, () => {
    assert.equal(envFileToken(), "");
  });
});

test("token prefers the process environment, then falls back to lark.env", () => {
  const root = mkdtempSync(join(tmpdir(), "lark-cli-token-"));
  const config = join(root, "config");
  const data = join(root, "data");
  mkdirSync(join(config, "lark"), { recursive: true });
  mkdirSync(data);
  writeFileSync(join(config, "lark", "lark.env"), "LARK_TOKEN=from-file\n");
  withEnv("XDG_CONFIG_HOME", config, () => {
    withEnv("LARK_DATA_DIR", data, () => {
      withEnv("LARK_TOKEN", undefined, () => assert.equal(token(), "from-file"));
      withEnv("LARK_TOKEN", "from-env", () => assert.equal(token(), "from-env"));
    });
  });
});
