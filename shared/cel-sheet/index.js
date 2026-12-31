"use strict";

const fs = require("fs");
const path = require("path");
const schema = require("./cel-schema");
const player = require("./cel-player");
const ontology = require("./animation-ontology");
const biomeVault = require("./biome-vault");
const ecologyGraph = require("./ecology-graph");
const heightScale = require("./height-scale");

const CAST_REGISTRY_PATH = path.join(__dirname, "cast-registry.json");

function loadCastRegistry(customPath) {
  const candidates = [];
  if (customPath) candidates.push(customPath);
  candidates.push(CAST_REGISTRY_PATH);
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) {
        return JSON.parse(fs.readFileSync(p, "utf8"));
      }
    } catch {}
  }
  return { schemaVersion: 1, entries: {} };
}

module.exports = {
  ...schema,
  ...player,
  ...ontology,
  ...biomeVault,
  ...ecologyGraph,
  ...heightScale,
  COMPILER_PATH: path.join(__dirname, "compile-cel-sheet.py"),
  VERIFIER_PATH: path.join(__dirname, "verify-cel-sheet.py"),
  PLAYER_PATH: path.resolve(__dirname, "..", "b2e-engine", "runtime", "cel-player.js"),
  GLB_BAKER_PATH: path.join(__dirname, "bake-glb-cel.mjs"),
  NANO_RESTYLER_PATH: path.join(__dirname, "restyle-glb-nano.mjs"),
  CLIP_REDESIGNER_PATH: path.join(__dirname, "redesign-clip-nano.mjs"),
  QUALITY_GRADER_PATH: path.join(__dirname, "grade-animation-quality.py"),
  PACK_IMPORTER_PATH: path.join(__dirname, "import-pack-cel.py"),
  CAST_REGISTRY_PATH,
  loadCastRegistry,
};
