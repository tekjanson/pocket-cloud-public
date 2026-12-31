"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { KnowledgeGraphStore } = require("../graph-store");
const { collectorRegistry } = require("../collectors");
const { BUILTIN_ACTIONS } = require("../builtin-actions");
const capMod = require("../capability-summarizer");

test("b2e-engine KG collector indexes API metadata, harness tool, guide topic, and links", async () => {
  const repoRoot = path.resolve(__dirname, "..", "..", "..");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kg-b2e-test-"));
  const store = new KnowledgeGraphStore({ filePath: path.join(tmp, "graph.json") });

  store.upsertNode({ id: "shared_lib:cel-sheet", type: "shared_lib", label: "cel-sheet" });
  store.upsertNode({ id: "shared_lib:paper-motion", type: "shared_lib", label: "paper-motion" });
  store.upsertNode({ id: "app:waymark", type: "app", label: "waymark" });
  store.upsertNode({ id: "app:blink-breaker", type: "app", label: "blink-breaker" });
  store.upsertNode({ id: "app:video-studio", type: "app", label: "video-studio" });

  const res = await collectorRegistry.runCollectors(store, {
    repoRoot,
    only: ["b2e-engine"],
  });

  assert.equal(res["b2e-engine"].ok, true);
  assert.equal(res["b2e-engine"].engineVersion, "1.1.0");
  assert.equal(res["b2e-engine"].apiVersion, "1.1");
  assert.equal(res["b2e-engine"].moduleCount, 12);

  const lib = store.getNode("shared_lib:b2e-engine");
  assert.ok(lib, "shared_lib:b2e-engine node must exist");
  assert.equal(lib.attrs.engineVersion, "1.1.0");
  assert.equal(lib.attrs.apiVersion, "1.1");
  assert.deepEqual(lib.attrs.excludes, ["drive-skinning-packs"]);
  assert.ok(lib.attrs.capabilities.includes("waymark-auth"));
  assert.ok(lib.attrs.capabilities.includes("drive-cold-storage-snapshots"));
  assert.ok(lib.attrs.skillPath.includes("pocket-cloud-b2e-engine"));

  assert.ok(store.getNode("tool:b2e-engine-harness"), "tool:b2e-engine-harness must exist");
  assert.ok(store.getNode("topic:b2e-engine-guide"), "topic:b2e-engine-guide must exist");

  const curated = capMod.CURATED_OWNER_PROFILES["shared_lib:b2e-engine"];
  assert.ok(curated, "CURATED_OWNER_PROFILES must include shared_lib:b2e-engine");
  assert.ok(curated.providesPrimitives.includes("waymark-oauth-client"));
  assert.ok(curated.providesPrimitives.includes("drive-cold-storage-world-snapshots"));

  const b2eAction = BUILTIN_ACTIONS.find((a) => a.id === "b2e.info");
  assert.ok(b2eAction, "b2e.info cached action must be registered");
});
