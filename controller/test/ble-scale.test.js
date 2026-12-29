"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");

const ROOT_DIR = path.resolve(__dirname, "../..");
const BRIDGE_SCRIPT = path.join(ROOT_DIR, "scripts", "ble-scale-bridge.py");

test("ble-scale-bridge protocol, BIA, and HA MQTT discovery self-test", () => {
  const output = execFileSync("python3", [BRIDGE_SCRIPT, "--self-test"], {
    cwd: ROOT_DIR,
    encoding: "utf8",
  });
  assert.match(output, /ble-scale-bridge self-test PASSED/);
});
