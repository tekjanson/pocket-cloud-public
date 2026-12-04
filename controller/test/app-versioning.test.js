"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  parseSemver,
  compareSemver,
  bumpSemver,
  resolveAppVersion,
  loadVersionHistory,
  bumpAppVersion,
} = require("../lib/apps");

function main() {
  // Pure semver helpers
  assert.deepStrictEqual(parseSemver("1.2.3"), { major: 1, minor: 2, patch: 3 });
  assert.deepStrictEqual(parseSemver("v2.0.10"), { major: 2, minor: 0, patch: 10 });
  assert.strictEqual(parseSemver("invalid"), null);

  assert.strictEqual(compareSemver("1.2.0", "1.1.9"), 1);
  assert.strictEqual(compareSemver("1.2.0", "1.2.0"), 0);
  assert.strictEqual(compareSemver("1.2.0", "2.0.0"), -1);

  assert.strictEqual(bumpSemver("1.0.0", "patch"), "1.0.1");
  assert.strictEqual(bumpSemver("1.0.9", "minor"), "1.1.0");
  assert.strictEqual(bumpSemver("1.9.4", "major"), "2.0.0");
  assert.throws(() => bumpSemver("1.0.0", "bogus"));

  // Repo + sibling external app filesystem test
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "app-ver-test-"));
  const repoRoot = path.join(root, "cluster-repo");
  const extDir = path.join(root, "Waymark");
  const inRepoDir = path.join(repoRoot, "apps", "demo");
  const catalogPath = path.join(repoRoot, "apps", "catalog.json");

  try {
    fs.mkdirSync(inRepoDir, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });

    fs.writeFileSync(
      path.join(inRepoDir, "package.json"),
      JSON.stringify({ name: "demo", version: "1.0.0" }, null, 2) + "\n"
    );
    fs.writeFileSync(
      path.join(extDir, "package.json"),
      JSON.stringify({ name: "waymark", version: "1.0.0" }, null, 2) + "\n"
    );
    fs.writeFileSync(
      catalogPath,
      JSON.stringify(
        {
          apps: {
            demo: { name: "demo", sourceDir: "apps/demo", version: "1.0.0" },
            waymark: { name: "waymark", sourceDir: "../Waymark", version: "1.0.0" },
          },
        },
        null,
        2
      ) + "\n"
    );

    // 1. In-repo app bump updates package.json, catalog.json, and version-history.json
    const historyPath = path.join(repoRoot, "apps", "version-history.json");
    const b1 = bumpAppVersion("demo", { bump: "patch", catalogPath, historyPath, repoRoot });
    assert.strictEqual(b1.previousVersion, "1.0.0");
    assert.strictEqual(b1.version, "1.0.1");
    assert.strictEqual(b1.updatedFiles.length, 3);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(inRepoDir, "package.json"), "utf8")).version, "1.0.1");
    assert.strictEqual(JSON.parse(fs.readFileSync(catalogPath, "utf8")).apps.demo.version, "1.0.1");

    // 2. Minor & major bumps
    const b2 = bumpAppVersion("demo", { bump: "minor", catalogPath, historyPath, repoRoot });
    assert.strictEqual(b2.version, "1.1.0");
    const b3 = bumpAppVersion("demo", { bump: "major", catalogPath, historyPath, repoRoot });
    assert.strictEqual(b3.version, "2.0.0");

    // 3. Explicit version override
    const b4 = bumpAppVersion("demo", { version: "2.5.3", catalogPath, historyPath, repoRoot });
    assert.strictEqual(b4.version, "2.5.3");
    assert.strictEqual(b4.bump, "explicit");

    // Verify history ledger accumulated all 4 releases
    const hist = loadVersionHistory(historyPath);
    assert.strictEqual(hist.apps.demo.currentVersion, "2.5.3");
    assert.strictEqual(hist.apps.demo.releases.length, 4);

    // 4. External sibling app updates catalog.json + history without mutating ../Waymark/package.json
    const w1 = bumpAppVersion("waymark", { bump: "patch", catalogPath, historyPath, repoRoot });
    assert.strictEqual(w1.version, "1.0.1");
    assert.strictEqual(w1.updatedFiles.length, 2);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(extDir, "package.json"), "utf8")).version, "1.0.0");
    assert.strictEqual(JSON.parse(fs.readFileSync(catalogPath, "utf8")).apps.waymark.version, "1.0.1");
    assert.strictEqual(resolveAppVersion(extDir, "1.0.1"), "1.0.1");

    console.log("PASS controller/test/app-versioning.test.js");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main();
