"use strict";

/**
 * Pocket Cloud Cross-Studio Biome & World Prop Vault (shared/cel-sheet/biome-vault.js).
 *
 * Defines 6 canonical biomes shared between Blink the End (10 book floors + Sky Course)
 * and Video Studio Shorts, infers biome assignment for props and characters, and scans
 * compiled cel packs (`prop-*` / `biome-*` / `--biome`) into a queryable coverage matrix.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { getSpriteScaleMetrics } = require("./height-scale");

const BIOME_CATALOG = Object.freeze([
  {
    id: "boston-industrial",
    label: "Boston Industrial Streets",
    summary: "Brick warehouses, steel girders, lamp posts, crates, vents, and rain-slick overpass edges.",
    blinkFloors: ["F1", "F2", "F3", "F4"],
    palette: ["#1e293b", "#475569", "#d97706", "#38bdf8", "#94a3b8"],
    families: ["biped", "mech", "insect", "vfx"],
    propTags: ["building", "lamp", "girder", "crate", "vent", "industrial", "brick", "barrel", "yellow-bus", "welding-arm"],
  },
  {
    id: "cyber-server-vault",
    label: "Cyber Server Vault",
    summary: "Subterranean mainframe bays, glowing terminals, antennas, sci-fi columns, and cable conduits.",
    blinkFloors: ["F5", "F6", "F7", "F8"],
    palette: ["#0f172a", "#1e1b4b", "#a855f7", "#22d3ee", "#facc15"],
    families: ["biped", "mech", "vfx"],
    propTags: ["terminal", "computer", "antenna", "column", "scifi", "server", "cyber", "cable", "cryo-tank", "brass-orrery", "mirror-rack"],
  },
  {
    id: "new-england-forest",
    label: "New England Autumn Woods",
    summary: "Birch and pine groves, rocky clearings, campfires, fallen logs, and crisp autumn foliage.",
    blinkFloors: ["Exterior", "Prologue"],
    palette: ["#14532d", "#ca8a04", "#ea580c", "#78350f", "#fef3c7"],
    families: ["quadruped", "avian", "hopper", "insect", "vfx"],
    propTags: ["birch", "tree", "foliage", "bonfire", "fire", "forest", "pine", "leaf", "seed-vault"],
  },
  {
    id: "arid-desert-mesa",
    label: "Arid Desert Mesa",
    summary: "Sun-baked red clay, sandstone ruins, dry scrub tufts, and crisp high-contrast shadow bands.",
    blinkFloors: [],
    palette: ["#7c2d12", "#c2410c", "#f59e0b", "#fde68a", "#fef9c3"],
    families: ["quadruped", "arachnid", "serpentine", "avian", "hopper", "vfx"],
    propTags: ["desert", "mesa", "ruins", "sand", "cactus", "sketch", "stone"],
  },
  {
    id: "coastal-reef-ocean",
    label: "Coastal Reef & Ocean",
    summary: "Clear sunlit shallows, sandy seafloor ridges, coral silhouettes, docks, and caustic water shimmer.",
    blinkFloors: [],
    palette: ["#0c4a6e", "#0284c7", "#22d3ee", "#fde68a", "#115e59"],
    families: ["aquatic", "crustacean", "cephalopod", "vfx"],
    propTags: ["reef", "coral", "ocean", "dock", "kelp", "shell", "water", "coastal"],
  },
  {
    id: "sky-overpass-ruins",
    label: "Sky Overpass & Ruins",
    summary: "High-altitude bridge spans, cloud banks, distant mountain silhouettes, and updraft wind layers.",
    blinkFloors: ["F9", "F10", "Sky Course"],
    palette: ["#1d4ed8", "#38bdf8", "#bae6fd", "#64748b", "#f8fafc"],
    families: ["avian", "biped", "mech", "vfx"],
    propTags: ["bridge", "cloud", "sky", "mountain", "hills", "parallax", "overpass"],
  },
]);

const BIOME_BY_ID = new Map(BIOME_CATALOG.map((b) => [b.id, b]));

function inferBiome(meta = {}) {
  const explicit = String(meta.biome || "").toLowerCase().trim();
  if (BIOME_BY_ID.has(explicit)) return explicit;
  const blob = `${meta.id || ""} ${meta.label || ""} ${meta.sourceGlb || ""} ${meta.subject || ""}`.toLowerCase();
  for (const b of BIOME_CATALOG) {
    if (b.propTags.some((tag) => blob.includes(tag))) return b.id;
  }
  return "boston-industrial";
}

function isWorldPropPack(meta = {}) {
  const st = String(meta.sourceType || "");
  const fam = String(meta.family || "").toLowerCase();
  const id = String(meta.id || "").toLowerCase();
  return st === "glb-prop-bake" || st === "glb-prop-nano" || fam === "prop" || /^(prop|biome)-/.test(id) || Boolean(meta.biome);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function analyzeBiomes({
  celStoreRoot = path.join(os.homedir(), ".cluster", "data", "cel-sheets"),
} = {}) {
  const worldProps = [];
  if (celStoreRoot && fs.existsSync(celStoreRoot)) {
    for (const entry of fs.readdirSync(celStoreRoot).sort()) {
      const dir = path.join(celStoreRoot, entry);
      if (!fs.statSync(dir).isDirectory()) continue;
      const meta = readJsonSafe(path.join(dir, `${entry}-cel12.json`));
      if (!meta) continue;
      const spec = readJsonSafe(path.join(dir, "spec.json")) || {};
      const merged = { ...spec, ...meta, id: entry };
      if (!isWorldPropPack(merged)) continue;
      const qa = readJsonSafe(path.join(dir, `${entry}-cel12-qa.json`));
      const biome = inferBiome(merged);
      worldProps.push({
        id: entry,
        label: meta.label || spec.label || entry,
        biome,
        sourceType: meta.sourceType || spec.sourceType || "premade-2d-import",
        license: meta.license || spec.license || "CC0",
        sourceUrl: meta.sourceUrl || spec.sourceUrl || "",
        frameCount: meta.frameCount || 0,
        frameW: meta.frameW || 256,
        frameH: meta.frameH || 256,
        hd: (meta.frameW || 256) >= 480,
        clips: Object.keys(meta.clips || {}),
        qaScore: qa && typeof qa.score === "number" ? qa.score : null,
        qaPass: qa && typeof qa.pass === "boolean" ? qa.pass : null,
        requiredFloors: Array.isArray(meta.requiredFloors) ? meta.requiredFloors : (Array.isArray(spec.requiredFloors) ? spec.requiredFloors : []),
        chapterRef: meta.chapterRef || spec.chapterRef || "",
        ...getSpriteScaleMetrics(entry, "prop"),
      });
    }
  }

  const biomes = BIOME_CATALOG.map((b) => {
    const props = worldProps.filter((p) => p.biome === b.id);
    return {
      ...b,
      propCount: props.length,
      hdPropCount: props.filter((p) => p.hd).length,
      propIds: props.map((p) => p.id),
    };
  });

  const biomeGaps = biomes
    .filter((b) => b.propCount === 0)
    .map((b) => ({
      biome: b.id,
      label: b.label,
      priority: b.blinkFloors.length ? "high" : "medium",
      reason: "No prop/layer packs imported yet",
    }));

  return {
    biomes,
    worldProps,
    biomeCount: biomes.length,
    worldPropCount: worldProps.length,
    biomeGaps,
  };
}

module.exports = {
  BIOME_CATALOG,
  inferBiome,
  isWorldPropPack,
  analyzeBiomes,
};
