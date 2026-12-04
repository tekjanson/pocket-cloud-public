"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const path = require("path");

const { runAudit } = require("../../scripts/audit-repo");
const { runInteractionAudit } = require("../../scripts/interaction-audit");
const { buildFiles } = require("../../scripts/scaffold-app");

const REPO_ROOT = path.resolve(__dirname, "../..");

test("repository passes Pocket Cloud consistency & pattern audit", () => {
  const res = runAudit({ runGates: false });
  assert.deepEqual(res.issues, [], `Audit violations:\n${res.issues.join("\n")}`);
  assert.equal(res.ok, true);
});

test("repository passes interaction & DOM safety audit", () => {
  const res = runInteractionAudit();
  assert.deepEqual(res.issues, [], `Interaction audit violations:\n${res.issues.join("\n")}`);
  assert.equal(res.ok, true);
});

test("scaffold-app generates a valid app skeleton in --dry-run mode", () => {
  const out = execFileSync(
    process.execPath,
    ["scripts/scaffold-app.js", "sample-widget", "--port", "3999", "--dry-run"],
    { cwd: REPO_ROOT, encoding: "utf8" }
  );
  const parsed = JSON.parse(out);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.appDir, "apps/sample-widget");
  assert.ok(parsed.files.includes("public/styles.css"));
  assert.ok(parsed.files.includes("public/app.js"));
  assert.ok(parsed.catalogEntry.sharedLibs.includes("app-kit"));
  assert.ok(parsed.catalogEntry.sharedLibs.includes("ui-kit"));

  const built = buildFiles({
    name: "sample-widget",
    displayName: "Sample Widget",
    description: "Test widget",
    port: 3999,
    accent: "#38bdf8",
  });
  assert.match(built.files["public/index.html"], /\.\/shared-ui\/tokens\.css/);
  assert.match(built.files["server.js"], /loadShared\("app-kit"\)/);
});
