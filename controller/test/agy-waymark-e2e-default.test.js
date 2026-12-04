"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "../..");
const { isWaymarkWorkspace, buildEffectivePrompt } = require("../../agent/agy-core");
const WAYMARK_RUN_TESTS = process.env.WAYMARK_REPO
  ? path.join(path.resolve(process.env.WAYMARK_REPO), "scripts", "run-tests.js")
  : path.resolve(REPO_ROOT, "..", "Waymark", "scripts", "run-tests.js");
const waymarkHelper = fs.existsSync(WAYMARK_RUN_TESTS) ? require(WAYMARK_RUN_TESTS) : null;

function run() {
  // 1. isWaymarkWorkspace
  assert.strictEqual(isWaymarkWorkspace("/workspace/Waymark"), true);
  assert.strictEqual(isWaymarkWorkspace("/workspace/waymark"), true);
  assert.strictEqual(isWaymarkWorkspace("/workspace/pocket-cloud"), false);
  assert.strictEqual(isWaymarkWorkspace(""), false);

  // 2. buildEffectivePrompt Waymark hint injection & 5-min throttle
  const sess = { workspace: "/workspace/Waymark" };
  const t0 = 1_700_000_000_000;
  const first = buildEffectivePrompt({ cleanPrompt: "Fix bug in budget template", session: sess, nowMs: t0 });
  assert.strictEqual(first.injected, false);
  assert.strictEqual(first.waymarkHintInjected, true);
  assert(first.effectivePrompt.includes("[Pocket Cloud AGY workspace hint — Waymark]"));
  assert(first.effectivePrompt.includes("npm test"));

  sess.waymarkE2eHintInjectedAt = new Date(t0).toISOString();
  const throttled = buildEffectivePrompt({ cleanPrompt: "Follow up", session: sess, nowMs: t0 + 60_000 });
  assert.strictEqual(throttled.waymarkHintInjected, false);
  assert(!throttled.effectivePrompt.includes("[Pocket Cloud AGY workspace hint — Waymark]"));

  const expired = buildEffectivePrompt({ cleanPrompt: "Re-run tests", session: sess, nowMs: t0 + 300_001 });
  assert.strictEqual(expired.waymarkHintInjected, true);
  assert(expired.effectivePrompt.includes("[Pocket Cloud AGY workspace hint — Waymark]"));

  // Non-Waymark workspace does not get Waymark hint
  const otherSess = { workspace: "/workspace/pocket-cloud" };
  const otherRes = buildEffectivePrompt({ cleanPrompt: "Check something", session: otherSess, nowMs: t0 });
  assert.strictEqual(otherRes.waymarkHintInjected, false);

  if (!waymarkHelper) {
    console.log("agy-waymark-e2e-default.test.js: sibling Waymark repo not present; skipped Waymark run-tests routing check");
    return;
  }
  const { isPocketCloudAgy, decideTestRoute, buildChildEnv } = waymarkHelper;

  // 3. Waymark scripts/run-tests.js routing
  assert.strictEqual(isPocketCloudAgy({ POCKET_CLOUD_AGY: "1" }), true);
  assert.strictEqual(
    isPocketCloudAgy({ NODE_PLATFORM: "linux", SERVICE_MANAGER: "systemd-user", BRIDGE_ENABLED: "0" }),
    true
  );
  assert.strictEqual(isPocketCloudAgy({}), false);

  const agyEnv = { POCKET_CLOUD_AGY: "1", POCKET_CLOUD_CLUSTER_REPO: "/opt/cluster" };

  // Normal Pocket Cloud AGY routing
  const normal = decideTestRoute(["tests/e2e/budget.spec.js"], agyEnv, true);
  assert.strictEqual(normal.mode, "cluster");
  assert.strictEqual(normal.args[0], path.join("/opt/cluster", "controller", "clusterctl.js"));
  assert(normal.args.includes("e2e"));
  assert(normal.args.includes("run"));
  assert(normal.args.includes("tests/e2e/budget.spec.js"));

  // --e2e-only and --ignore-pattern unit-* translate to --e2e-only
  const e2eOnly = decideTestRoute(["--e2e-only", "-g", "budget", "--workers", "4"], agyEnv, true);
  assert.strictEqual(e2eOnly.mode, "cluster");
  assert(e2eOnly.args.includes("--e2e-only"));
  assert(e2eOnly.args.includes("--grep"));
  assert(e2eOnly.args.includes("budget"));
  assert(e2eOnly.args.includes("--local-workers"));
  assert(e2eOnly.args.includes("4"));

  const ignoreUnit = decideTestRoute(["--ignore-pattern", "unit-*"], agyEnv, true);
  assert.strictEqual(ignoreUnit.mode, "cluster");
  assert(ignoreUnit.args.includes("--e2e-only"));

  // Local fallbacks
  assert.strictEqual(decideTestRoute(["--headed"], agyEnv, true).mode, "local");
  assert.strictEqual(decideTestRoute(["--debug"], agyEnv, true).mode, "local");
  assert.strictEqual(decideTestRoute(["--ui"], agyEnv, true).mode, "local");
  assert.strictEqual(decideTestRoute(["--some-unknown-flag"], agyEnv, true).mode, "local");
  assert.strictEqual(
    decideTestRoute([], { ...agyEnv, WAYMARK_E2E_LOCAL_ONLY: "1" }, true).mode,
    "local"
  );
  assert.strictEqual(
    decideTestRoute([], { ...agyEnv, CI: "true" }, true).mode,
    "local"
  );
  assert.strictEqual(decideTestRoute([], agyEnv, false).mode, "local");
  assert.strictEqual(decideTestRoute([], {}, true).mode, "local");

  // --e2e-only in local fallback translates back to --ignore-pattern unit-*
  const localE2e = decideTestRoute(["--e2e-only"], { ...agyEnv, WAYMARK_E2E_LOCAL_ONLY: "1" }, true);
  assert.strictEqual(localE2e.mode, "local");
  assert(localE2e.args.includes("--ignore-pattern"));
  assert(localE2e.args.includes("unit-*"));

  // buildChildEnv strips inherited cluster-agent PORT=8080 inside Pocket Cloud AGY
  const stripped = buildChildEnv({ ...agyEnv, PORT: "8080" });
  assert.strictEqual(stripped.PORT, undefined);
  assert.strictEqual(stripped.WAYMARK_LOCAL, "true");
  const preserved = buildChildEnv({ ...agyEnv, PORT: "3098" });
  assert.strictEqual(preserved.PORT, "3098");

  console.log("agy-waymark-e2e-default.test.js: all assertions passed");
}

run();
