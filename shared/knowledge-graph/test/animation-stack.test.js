"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { KnowledgeGraphStore } = require("../graph-store");
const { collectorRegistry } = require("../collectors");
const { NODE_TYPES, EDGE_TYPES } = require("../schema");

test("animation-stack schema types and collector link families, movesets, packs, refs, and choreography edges", async () => {
  for (const nt of ["animation_family", "moveset_archetype", "animation_pack", "motion_reference", "motion_clip", "biome", "world_prop"]) {
    assert.ok(NODE_TYPES.includes(nt), `missing NODE_TYPE ${nt}`);
  }
  for (const et of ["USES_MOVESET", "DIRECTS_MOVESET", "CALIBRATED_BY", "RETARGETS_TO", "COUNTERS_MOVESET", "PAIRS_WITH", "BELONGS_TO_FAMILY", "PLACED_IN_BIOME", "INHABITS_BIOME", "HUNTS", "FEARS", "HERDS_WITH", "TERRITORIAL_AGAINST", "CURIOUS_OF"]) {
    assert.ok(EDGE_TYPES.includes(et), `missing EDGE_TYPE ${et}`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kg-anim-test-"));
  const celRoot = path.join(tmp, "cel-sheets");
  const refsRoot = path.join(tmp, "motion-references");
  const clipsDir = path.join(tmp, "motion-clips");
  const omniRoot = path.join(tmp, "omni-director-library");
  fs.mkdirSync(path.join(celRoot, "fox-demo"), { recursive: true });
  fs.mkdirSync(path.join(refsRoot, "ref-fox-run"), { recursive: true });
  fs.mkdirSync(clipsDir, { recursive: true });
  fs.mkdirSync(path.join(omniRoot, "fox-study"), { recursive: true });

  fs.writeFileSync(path.join(celRoot, "fox-demo", "fox-demo-cel12.json"), JSON.stringify({
    schemaVersion: 2, id: "fox-demo", label: "Fox Demo", image: "f.png",
    sourceType: "glb-toon-bake", family: "quadruped",
    frameCount: 12, frameW: 512, frameH: 512,
    clips: { idle: { frames: [0], fps: 6, loop: true }, run: { frames: [1], fps: 12, loop: true } },
    frames: [],
  }));
  fs.writeFileSync(path.join(refsRoot, "ref-fox-run", "meta.json"), JSON.stringify({
    id: "ref-fox-run", label: "Fox Gallop Ref", action: "gallop", family: "quadruped", durationSec: 5,
  }));
  fs.writeFileSync(path.join(omniRoot, "fox-study", "director-profile.json"), JSON.stringify({
    id: "fox-study", refId: "ref-fox-run", creatureA: "Fox", creatureB: "Rabbit",
    family: "quadruped", action: "ballistic-lunge", movesets: ["quadruped-gallop", "ballistic-lunge"],
    costUsd: 0.26, interactionProfile: { contactAtSec: 2.4 },
  }));
  fs.writeFileSync(path.join(clipsDir, "quadruped-trot.motion.json"), JSON.stringify({
    id: "quadruped-trot", label: "Quadruped Trot", family: "quadruped", durationSec: 2,
  }));

  const store = new KnowledgeGraphStore({ filePath: path.join(tmp, "graph.json") });
  store.upsertNode({ id: "shared_lib:cel-sheet", type: "shared_lib", label: "cel-sheet" });
  store.upsertNode({ id: "app:video-studio", type: "app", label: "video-studio" });
  store.upsertEdge({ from: "app:video-studio", to: "shared_lib:cel-sheet", type: "USES_LIB" });

  const results = await collectorRegistry.runCollectors(store, {
    only: ["animation-stack"],
    celStoreRoot: celRoot,
    motionRefsRoot: refsRoot,
    motionClipsDir: clipsDir,
    omniLibraryRoot: omniRoot,
  });
  assert.equal(results["animation-stack"].ok, true);
  assert.equal(results["animation-stack"].celPackCount, 1);
  assert.equal(results["animation-stack"].motionRefCount, 1);
  assert.equal(results["animation-stack"].omniDirectorCount, 1);
  assert.equal(results["animation-stack"].motionClipCount, 1);

  assert.ok(store.getNode("cel:fox-demo"));
  assert.ok(store.getNode("mref:ref-fox-run"));
  assert.ok(store.getNode("mclip:quadruped-trot"));
  assert.ok(store.getNode("moveset:paired-clash"));
  assert.ok(store.getNode("biome:new-england-forest"));

  const audit = store._computeConnectivityMetrics();
  assert.equal(audit.connectedComponents, 1, `Expected 1 component, got ${audit.connectedComponents}`);
  assert.equal(audit.isolatedNodeCount, 0, `Expected 0 isolated nodes, got ${audit.isolatedNodeCount}`);
  fs.rmSync(tmp, { recursive: true, force: true });
});
