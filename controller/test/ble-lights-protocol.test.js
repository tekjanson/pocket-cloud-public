"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { execFileSync } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "../..");

test("ble-lights Python syntax and Surplife protocol unit tests pass", () => {
  execFileSync(
    "python3",
    [
      "-m",
      "py_compile",
      path.join(REPO_ROOT, "ble-lights/surplife_protocol.py"),
      path.join(REPO_ROOT, "ble-lights/pocket-ble-lights.py"),
    ],
    { cwd: REPO_ROOT, stdio: "pipe" }
  );

  const out = execFileSync(
    "python3",
    ["-m", "unittest", "discover", "-s", "ble-lights/test"],
    { cwd: REPO_ROOT, encoding: "utf8" }
  );
  assert.ok(out !== undefined);
});
