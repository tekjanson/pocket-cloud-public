"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { validateCelManifest, PACK_IMPORTER_PATH } = require("../index");
const ont = require("../animation-ontology");

test("bake-glb-cel exports clip normalization, selection, and bone landmark projection", async () => {
  const mod = await import("../bake-glb-cel.mjs");
  assert.equal(mod.normalizeGlbClipName("Armature|Survey").clipName, "idle");
  assert.equal(mod.normalizeGlbClipName("Gallop").clipName, "run");
  assert.equal(mod.normalizeGlbClipName("Headbutt").clipName, "attack");

  const mapped = mod.mapGlbClips(["Death", "Walk", "Survey", "Run", "Attack", "UnusedFoo"], null, 4);
  assert.deepEqual(mapped.map((m) => m.clipName), ["idle", "walk", "run", "attack"]);

  const lm = mod.projectBoneLandmarks({
    headCenter: { u: 0.751234, v: 0.312345 },
    offscreen: { u: 2.5, v: 0.2 },
    bad: { u: NaN, v: 0.5 },
  });
  assert.deepEqual(lm, { headCenter: [0.7512, 0.3123] });
});

test("import-pack-cel.py normalizes a synthetic 2x1 PNG strip into a valid schemaVersion 2 cel pack", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-import-test-"));
  const strip = path.join(tmp, "strip.png");
  const outDir = path.join(tmp, "pack");
  execFileSync("python3", [
    "-c",
    `
from PIL import Image, ImageDraw
im = Image.new("RGBA", (128, 64), (0, 0, 0, 0))
d = ImageDraw.Draw(im)
d.ellipse([16, 16, 48, 48], fill=(255, 140, 20, 255))
d.ellipse([76, 8, 118, 52], fill=(255, 220, 60, 255))
im.save(${JSON.stringify(strip)})
`,
  ]);

  const stdout = execFileSync("python3", [
    PACK_IMPORTER_PATH,
    "--id", "test-fx",
    "--strip", strip,
    "--cols", "2", "--rows", "1",
    "--clip", "burst",
    "--frame-size", "128",
    "--anchor", "center",
    "--outline-px", "2",
    "--family", "vfx",
    "--out", outDir,
  ], { encoding: "utf8" });
  const res = JSON.parse(stdout.trim());
  assert.equal(res.ok, true);
  assert.equal(res.frameCount, 2);

  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, "test-fx-cel12.json"), "utf8"));
  const v = validateCelManifest(manifest);
  assert.equal(v.ok, true, `Manifest invalid: ${v.errors.join("; ")}`);
  assert.equal(manifest.sourceType, "premade-2d-import");
  assert.ok(manifest.frames[0].landmarks && Array.isArray(manifest.frames[0].landmarks.headCenter));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("animation-ontology classifies families, movesets, and produces connected graph edges + gaps", () => {
  assert.equal(ont.inferFamily({ id: "bark-scorpion" }), "arachnid");
  assert.equal(ont.inferFamily({ id: "glb-fox" }), "quadruped");
  assert.equal(ont.inferFamily({ id: "vfx-kenney-explosion" }), "vfx");
  assert.ok(ont.classifyClipToMovesets("stalk", { family: "arachnid" }).includes("cautious-stalk"));
  assert.ok(ont.classifyClipToMovesets("howl", { family: "quadruped" }).includes("victory-howl"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "anim-ont-test-"));
  const celDir = path.join(tmp, "cel");
  const packDir = path.join(celDir, "test-wolf");
  fs.mkdirSync(packDir, { recursive: true });
  fs.writeFileSync(path.join(packDir, "test-wolf-cel12.json"), JSON.stringify({
    schemaVersion: 2, id: "test-wolf", label: "Test Wolf", image: "a.png",
    sourceType: "glb-toon-bake", frameCount: 12, frameW: 512, frameH: 512,
    clips: { idle: { frames: [0], fps: 6, loop: true }, walk: { frames: [1], fps: 10, loop: true } },
    frames: [],
  }));
  const analysis = ont.analyzeAnimationStack({
    celStoreRoot: celDir,
    motionRefsRoot: path.join(tmp, "refs"),
    motionClipsDir: path.join(tmp, "clips"),
    omniLibraryRoot: path.join(tmp, "omni"),
  });
  assert.equal(analysis.ok, true);
  assert.equal(analysis.summary.celPackCount, 1);
  assert.equal(analysis.sourceBreakdown["glb-toon-bake"], 1);
  assert.ok(analysis.edges.some((e) => e.from === "cel:test-wolf" && e.type === "USES_MOVESET"));
  assert.ok(analysis.edges.some((e) => e.type === "TRANSITIONS_TO"));
  assert.ok(analysis.edges.some((e) => e.type === "COUNTERS_MOVESET"));
  assert.ok(analysis.ecology && analysis.ecology.traitsById["test-wolf"]);
  assert.ok(analysis.edges.some((e) => e.type === "HUNTS" || e.type === "FEARS"));
  assert.ok(analysis.coverageGaps.length > 0);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("biome-vault catalogs 6 cross-studio biomes and classifies world prop packs", () => {
  const bv = require("../biome-vault");
  assert.equal(bv.BIOME_CATALOG.length, 6);
  assert.equal(bv.inferBiome({ id: "prop-birch-autumn" }), "new-england-forest");
  assert.equal(bv.inferBiome({ id: "prop-cyber-terminal" }), "cyber-server-vault");
  assert.equal(bv.inferBiome({ id: "biome-desert-ruins" }), "arid-desert-mesa");
  assert.equal(bv.isWorldPropPack({ sourceType: "glb-prop-bake", id: "prop-x" }), true);
  assert.equal(bv.isWorldPropPack({ sourceType: "glb-toon-bake", id: "glb-fox", family: "quadruped" }), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "biome-vault-test-"));
  const pdir = path.join(tmp, "prop-birch");
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, "prop-birch-cel12.json"), JSON.stringify({
    schemaVersion: 2, id: "prop-birch", label: "Birch", image: "a.png",
    sourceType: "glb-prop-bake", family: "prop", biome: "new-england-forest",
    frameCount: 4, frameW: 512, frameH: 512, clips: { views: { frames: [0], fps: 2, loop: true } }, frames: [],
  }));
  const rep = bv.analyzeBiomes({ celStoreRoot: tmp });
  assert.equal(rep.biomeCount, 6);
  assert.equal(rep.worldPropCount, 1);
  assert.equal(rep.biomes.find((b) => b.id === "new-england-forest").propCount, 1);
  fs.rmSync(tmp, { recursive: true, force: true });
});
