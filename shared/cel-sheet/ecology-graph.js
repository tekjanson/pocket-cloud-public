"use strict";

const {
  MAIN_CHARACTER_ID,
  MAIN_CHARACTER_HEIGHT_M,
  MAIN_CHARACTER_PAINTED_PX,
  getSpriteScaleMetrics,
} = require("./height-scale");
const { isWorldPropPack } = require("./biome-vault");

/**
 * Pocket Cloud Ecological Knowledge Graph Ontology
 * (shared/cel-sheet/ecology-graph.js).
 *
 * Single source of truth for species combat traits (maxHp, damage, speed,
 * sight, attack, flee, role, territorial) and directed biological relationship
 * edges (`HUNTS`, `FEARS`, `HERDS_WITH`, `TERRITORIAL_AGAINST`, `CURIOUS_OF`).
 * Height/scale traits (`heightM`, `relativeToMainChar`, `scaleMult`,
 * `hitRadius`, `sizeTier`) are derived from `shared/cel-sheet/height-scale.js`
 * anchored to `hero-marcy` (1.65 m, 80 painted px at sc=1.0).
 *
 * Consumed by:
 *   - shared/cel-sheet/animation-ontology.js -> /video-studio/api/animation-graph
 *   - shared/knowledge-graph/collectors.js   -> master Knowledge Graph
 *   - apps/blink-breaker/public/js/ab-ecosystem-ai.js -> live KG-driven NPC AI
 */

const SPECIES_ECOLOGY_NODES = Object.freeze(Object.fromEntries(Object.entries({
  "grasshopper-mouse": { role: "fearless_hunter", maxHp: 95, damage: 28, speed: 175, sight: 460, attack: 95, flee: 230, hunts: ["bark-scorpion", "glb-cobra", "glb-snake", "glb-spider", "insect", "arachnid"], fears: ["glb-trex", "glb-wolf", "cat-milo"] },
  "cat-milo": { role: "ambush", maxHp: 115, damage: 28, speed: 168, sight: 430, attack: 95, flee: 250, hunts: ["glb-rat", "grasshopper-mouse", "sparrow-pip", "glb-frog", "glb-clownfish"], fears: ["glb-wolf", "glb-husky", "glb-trex", "glb-velociraptor"], curiousOf: ["player"] },
  "bark-scorpion": { role: "ambush", maxHp: 90, damage: 26, speed: 125, sight: 370, attack: 88, flee: 250, hunts: ["glb-rat", "glb-frog", "sparrow-pip", "insect"], fears: ["grasshopper-mouse", "glb-trex", "glb-triceratops", "glb-bull"] },
  "glb-wolf": { role: "pack_hunter", maxHp: 165, damage: 34, speed: 185, sight: 500, attack: 105, flee: 240, hunts: ["glb-deer", "glb-alpaca", "glb-rat", "glb-frog", "cat-milo", "glb-cow", "glb-donkey", "glb-fox"], fears: ["glb-trex", "glb-triceratops"], herdsWith: ["glb-wolf", "glb-husky"] },
  "glb-fox": { role: "ambush", maxHp: 120, damage: 26, speed: 176, sight: 430, attack: 92, flee: 290, hunts: ["glb-rat", "glb-frog", "sparrow-pip", "grasshopper-mouse"], fears: ["glb-wolf", "glb-trex", "glb-velociraptor"] },
  "glb-husky": { role: "companion", maxHp: 145, damage: 28, speed: 172, sight: 420, attack: 98, flee: 200, hunts: ["glb-rat", "glb-cobra"], fears: ["glb-trex"], herdsWith: ["glb-husky", "glb-shiba", "glb-wolf"], curiousOf: ["player"] },
  "glb-shiba": { role: "companion", maxHp: 125, damage: 24, speed: 168, sight: 410, attack: 92, flee: 250, hunts: ["glb-rat"], fears: ["glb-trex", "glb-wolf"], herdsWith: ["glb-shiba", "glb-husky"], curiousOf: ["player"] },
  "glb-trex": { role: "apex", maxHp: 380, damage: 58, speed: 155, sight: 560, attack: 130, flee: 0, hunts: ["glb-triceratops", "glb-stegosaurus", "glb-apatosaurus", "glb-parasaurolophus", "glb-deer", "glb-cow", "glb-bull", "glb-horse", "glb-wolf", "glb-velociraptor", "glb-cobra", "cat-milo", "player"], fears: [] },
  "glb-velociraptor": { role: "pack_hunter", maxHp: 155, damage: 34, speed: 198, sight: 520, attack: 105, flee: 240, hunts: ["glb-parasaurolophus", "glb-deer", "glb-rat", "glb-frog", "glb-alpaca", "cat-milo", "grasshopper-mouse"], fears: ["glb-trex", "glb-triceratops"], herdsWith: ["glb-velociraptor"] },
  "glb-triceratops": { role: "territorial", maxHp: 310, damage: 44, speed: 138, sight: 420, attack: 120, flee: 240, territorial: true, territorialAgainst: ["glb-trex", "glb-velociraptor"], herdsWith: ["glb-triceratops", "glb-stegosaurus", "glb-apatosaurus"], fears: ["glb-trex", "glb-velociraptor"] },
  "glb-stegosaurus": { role: "territorial", maxHp: 280, damage: 40, speed: 128, sight: 400, attack: 118, flee: 230, territorial: true, territorialAgainst: ["glb-trex", "glb-velociraptor"], herdsWith: ["glb-stegosaurus", "glb-triceratops", "glb-apatosaurus"], fears: ["glb-trex", "glb-velociraptor"] },
  "glb-bull": { role: "territorial", maxHp: 240, damage: 36, speed: 148, sight: 380, attack: 110, flee: 220, territorial: true, territorialAgainst: ["glb-wolf", "glb-trex", "glb-cobra"], herdsWith: ["glb-cow", "glb-bull"], fears: ["glb-trex"] },
  "glb-stag": { role: "territorial", maxHp: 170, damage: 30, speed: 170, sight: 420, attack: 104, flee: 220, territorial: true, territorialAgainst: ["glb-wolf", "glb-fox"], herdsWith: ["glb-deer", "glb-stag"], fears: ["glb-wolf", "glb-trex", "glb-velociraptor"] },
  "glb-deer": { role: "grazer", maxHp: 110, damage: 16, speed: 195, sight: 440, attack: 75, flee: 340, fears: ["glb-wolf", "glb-fox", "glb-trex", "glb-velociraptor", "glb-cobra", "cat-milo"], herdsWith: ["glb-deer", "glb-stag", "glb-alpaca", "glb-horse"] },
  "glb-alpaca": { role: "grazer", maxHp: 120, damage: 16, speed: 162, sight: 390, attack: 75, flee: 300, fears: ["glb-wolf", "glb-trex", "glb-velociraptor"], herdsWith: ["glb-alpaca", "glb-deer", "glb-cow"] },
  "glb-cow": { role: "grazer", maxHp: 190, damage: 20, speed: 122, sight: 360, attack: 80, flee: 270, fears: ["glb-wolf", "glb-trex", "glb-velociraptor"], herdsWith: ["glb-cow", "glb-bull", "glb-donkey"] },
  "glb-horse": { role: "grazer", maxHp: 175, damage: 24, speed: 205, sight: 450, attack: 88, flee: 330, fears: ["glb-wolf", "glb-trex", "glb-velociraptor"], herdsWith: ["glb-horse", "glb-donkey", "glb-deer"] },
  "glb-donkey": { role: "grazer", maxHp: 155, damage: 22, speed: 145, sight: 380, attack: 88, flee: 280, fears: ["glb-wolf", "glb-trex"], herdsWith: ["glb-donkey", "glb-horse", "glb-cow"] },
  "glb-apatosaurus": { role: "grazer", maxHp: 420, damage: 46, speed: 96, sight: 420, attack: 135, flee: 190, fears: ["glb-trex"], herdsWith: ["glb-apatosaurus", "glb-triceratops", "glb-stegosaurus", "glb-parasaurolophus"] },
  "glb-parasaurolophus": { role: "grazer", maxHp: 210, damage: 22, speed: 168, sight: 440, attack: 82, flee: 330, fears: ["glb-trex", "glb-velociraptor"], herdsWith: ["glb-parasaurolophus", "glb-triceratops", "glb-apatosaurus"] },
  "glb-cobra": { role: "ambush", maxHp: 105, damage: 30, speed: 142, sight: 400, attack: 100, flee: 260, hunts: ["glb-rat", "glb-frog", "sparrow-pip", "grasshopper-mouse"], fears: ["glb-trex", "glb-triceratops", "glb-wolf", "glb-bull"] },
  "glb-snake": { role: "ambush", maxHp: 90, damage: 24, speed: 136, sight: 380, attack: 94, flee: 270, hunts: ["glb-rat", "glb-frog", "sparrow-pip"], fears: ["grasshopper-mouse", "glb-trex", "glb-wolf", "cat-milo"] },
  "glb-spider": { role: "ambush", maxHp: 85, damage: 22, speed: 146, sight: 390, attack: 92, flee: 250, hunts: ["glb-rat", "glb-frog", "sparrow-pip", "insect"], fears: ["grasshopper-mouse", "glb-trex", "glb-bull", "cat-milo"] },
  "glb-crab": { role: "territorial", maxHp: 105, damage: 22, speed: 122, sight: 360, attack: 82, flee: 220, territorial: true, territorialAgainst: ["glb-clownfish"], hunts: ["insect"], fears: ["glb-great-shark", "glb-trex"] },
  "glb-rat": { role: "small_prey", maxHp: 55, damage: 12, speed: 192, sight: 390, attack: 60, flee: 320, fears: ["cat-milo", "glb-cobra", "glb-snake", "glb-fox", "glb-wolf", "glb-spider", "glb-trex", "bark-scorpion"], herdsWith: ["glb-rat"] },
  "glb-frog": { role: "small_prey", maxHp: 50, damage: 10, speed: 170, sight: 370, attack: 60, flee: 300, hunts: ["insect"], fears: ["glb-cobra", "glb-snake", "cat-milo", "glb-fox", "glb-spider", "glb-wolf"], herdsWith: ["glb-frog"] },
  "sparrow-pip": { role: "small_prey", maxHp: 55, damage: 12, speed: 210, sight: 440, attack: 60, flee: 340, hunts: ["insect"], fears: ["cat-milo", "glb-cobra", "glb-snake", "glb-fox", "bark-scorpion", "glb-trex"], herdsWith: ["sparrow-pip"] },
  "glb-great-shark": { role: "marine_apex", maxHp: 300, damage: 46, speed: 185, sight: 540, attack: 122, flee: 190, hunts: ["glb-clownfish", "glb-pufferfish", "glb-blobfish", "glb-lionfish", "glb-anglerfish", "glb-manta-ray", "glb-swordfish", "glb-dolphin"], fears: ["glb-whale"] },
  "glb-shark": { role: "marine_apex", maxHp: 240, damage: 38, speed: 178, sight: 500, attack: 112, flee: 220, hunts: ["glb-clownfish", "glb-pufferfish", "glb-blobfish", "glb-lionfish", "glb-manta-ray"], fears: ["glb-great-shark", "glb-whale"] },
  "glb-goblin-shark": { role: "marine_apex", maxHp: 210, damage: 36, speed: 152, sight: 460, attack: 110, flee: 220, hunts: ["glb-clownfish", "glb-blobfish", "glb-anglerfish", "glb-piranha"], fears: ["glb-great-shark", "glb-whale"] },
  "glb-piranha": { role: "marine_pack", maxHp: 75, damage: 22, speed: 194, sight: 440, attack: 88, flee: 180, hunts: ["glb-clownfish", "glb-blobfish", "glb-manta-ray", "glb-dolphin", "glb-great-shark"], fears: ["glb-whale"], herdsWith: ["glb-piranha"] },
  "glb-dolphin": { role: "marine_pack", maxHp: 175, damage: 30, speed: 196, sight: 490, attack: 100, flee: 0, hunts: ["glb-clownfish", "glb-piranha", "glb-great-shark"], fears: [], herdsWith: ["glb-dolphin", "glb-whale"], curiousOf: ["player"] },
  "glb-whale": { role: "marine_gentle", maxHp: 460, damage: 42, speed: 94, sight: 460, attack: 130, flee: 0, hunts: [], fears: [], herdsWith: ["glb-whale", "glb-dolphin", "glb-manta-ray"] },
  "glb-manta-ray": { role: "marine_gentle", maxHp: 145, damage: 16, speed: 148, sight: 410, attack: 75, flee: 280, fears: ["glb-great-shark", "glb-shark"], herdsWith: ["glb-manta-ray", "glb-whale"] },
  "glb-clownfish": { role: "marine_prey", maxHp: 45, damage: 8, speed: 162, sight: 360, attack: 55, flee: 280, fears: ["glb-great-shark", "glb-shark", "glb-piranha", "glb-anglerfish", "glb-goblin-shark", "glb-swordfish", "cat-milo"], herdsWith: ["glb-clownfish"] },
  "glb-pufferfish": { role: "marine_prey", maxHp: 75, damage: 22, speed: 118, sight: 320, attack: 84, flee: 200, territorial: true, territorialAgainst: ["glb-great-shark", "glb-shark", "glb-piranha"], fears: ["glb-great-shark", "glb-shark", "glb-piranha"] },
  "glb-blobfish": { role: "marine_prey", maxHp: 50, damage: 8, speed: 88, sight: 300, attack: 55, flee: 220, fears: ["glb-great-shark", "glb-shark", "glb-goblin-shark", "glb-piranha"] },
  "glb-anglerfish": { role: "ambush", maxHp: 115, damage: 28, speed: 116, sight: 360, attack: 96, flee: 230, hunts: ["glb-clownfish", "glb-blobfish", "glb-pufferfish"], fears: ["glb-great-shark", "glb-whale"] },
  "glb-lionfish": { role: "marine_prey", maxHp: 80, damage: 24, speed: 124, sight: 340, attack: 86, flee: 210, territorial: true, territorialAgainst: ["glb-great-shark", "glb-shark"], hunts: ["glb-clownfish"], fears: ["glb-great-shark", "glb-shark"] },
  "glb-swordfish": { role: "marine_apex", maxHp: 195, damage: 34, speed: 206, sight: 500, attack: 108, flee: 220, hunts: ["glb-clownfish", "glb-piranha", "glb-blobfish"], fears: ["glb-great-shark", "glb-whale"] },
  "glb-knight": { role: "companion", maxHp: 195, damage: 34, speed: 158, sight: 440, attack: 108, flee: 0, hunts: ["glb-cobra", "glb-snake", "glb-spider", "glb-trex", "enemy-brute", "enemy-swarmer", "enemy-charger"], fears: [], curiousOf: ["player"] },
}).map(([id, def]) => [id, Object.freeze({ ...def, ...getSpriteScaleMetrics(id) })])));

const FAMILY_ECOLOGY_DEFAULTS = Object.freeze(Object.fromEntries(Object.entries({
  quadruped: { role: "grazer", maxHp: 125, damage: 22, speed: 156, sight: 400, attack: 85, flee: 280, hunts: [], fears: ["glb-trex", "glb-wolf"] },
  serpentine: { role: "ambush", maxHp: 95, damage: 26, speed: 138, sight: 390, attack: 95, flee: 260, hunts: ["glb-rat", "glb-frog", "sparrow-pip"], fears: ["grasshopper-mouse", "glb-trex"] },
  arachnid: { role: "ambush", maxHp: 85, damage: 24, speed: 136, sight: 370, attack: 90, flee: 250, hunts: ["insect", "glb-rat", "glb-frog"], fears: ["grasshopper-mouse", "glb-trex"] },
  insect: { role: "small_prey", maxHp: 60, damage: 14, speed: 162, sight: 350, attack: 60, flee: 270, hunts: [], fears: ["grasshopper-mouse", "glb-frog", "sparrow-pip", "cat-milo"] },
  crustacean: { role: "territorial", maxHp: 110, damage: 24, speed: 126, sight: 360, attack: 88, flee: 220, territorial: true, hunts: ["insect"], fears: ["glb-great-shark", "glb-trex"] },
  cephalopod: { role: "ambush", maxHp: 115, damage: 24, speed: 148, sight: 390, attack: 90, flee: 260, hunts: ["glb-clownfish"], fears: ["glb-great-shark", "glb-shark"] },
  aquatic: { role: "marine_prey", maxHp: 80, damage: 16, speed: 140, sight: 370, attack: 70, flee: 260, hunts: [], fears: ["glb-great-shark", "glb-shark"] },
  avian: { role: "companion", maxHp: 80, damage: 18, speed: 185, sight: 440, attack: 88, flee: 240, hunts: ["insect"], fears: ["glb-trex"] },
  hopper: { role: "small_prey", maxHp: 65, damage: 14, speed: 168, sight: 380, attack: 62, flee: 290, hunts: ["insect"], fears: ["glb-cobra", "glb-snake", "cat-milo", "glb-fox"] },
  mech: { role: "mech_guard", maxHp: 220, damage: 34, speed: 148, sight: 460, attack: 112, flee: 0, hunts: ["glb-trex", "glb-great-shark", "glb-cobra"], fears: [], curiousOf: ["player"] },
  biped: { role: "companion", maxHp: 145, damage: 26, speed: 158, sight: 420, attack: 96, flee: 220, hunts: ["enemy-brute", "enemy-swarmer", "enemy-charger"], fears: ["glb-trex"], curiousOf: ["player"] },
  vfx: { role: "vfx", maxHp: 40, damage: 0, speed: 0, sight: 0, attack: 0, flee: 0, hunts: [], fears: [] },
  prop: { role: "world_prop", maxHp: 0, damage: 0, speed: 0, sight: 0, attack: 0, flee: 0, hunts: [], fears: [] },
}).map(([fam, def]) => [fam, Object.freeze({ ...def, ...getSpriteScaleMetrics("", fam) })])));

const ECOSYSTEM_PRESETS = Object.freeze([
  { id: "woodland", label: "WOODLAND", biomeId: "new-england-autumn", packs: ["glb-wolf", "glb-deer", "glb-fox", "glb-rat", "glb-cobra", "glb-frog"] },
  { id: "dino", label: "DINO", biomeId: "desert-ruins", packs: ["glb-trex", "glb-triceratops", "glb-velociraptor", "glb-apatosaurus", "glb-stegosaurus"] },
  { id: "desert", label: "DESERT", biomeId: "desert-ruins", packs: ["grasshopper-mouse", "bark-scorpion", "glb-cobra", "sparrow-pip", "cat-milo"] },
  { id: "ocean", label: "OCEAN", biomeId: "coastal-reef", packs: ["glb-great-shark", "glb-dolphin", "glb-whale", "glb-clownfish", "glb-piranha", "glb-manta-ray"] },
]);

const KNOWN_FAMILIES = new Set(Object.keys(FAMILY_ECOLOGY_DEFAULTS));
const BRAVE_ROLES = new Set(["apex", "fearless_hunter", "mech_guard", "marine_gentle"]);

function targetNodeId(target, packIds) {
  if (!target) return null;
  if (target === "player") return "entity:player";
  if (KNOWN_FAMILIES.has(target)) return `anim_family:${target}`;
  if (packIds.has(target) || SPECIES_ECOLOGY_NODES[target]) return `cel:${target}`;
  return `cel:${target}`;
}

function buildEcologyGraph(packs = []) {
  const packIds = new Set(packs.map((p) => p.id));
  const traitsById = {};
  const edgeMap = new Map();

  function addEdge(from, to, type, weight = 1, reason = "") {
    if (!from || !to || from === to) return;
    const key = `${from}|${type}|${to}`;
    if (!edgeMap.has(key)) {
      edgeMap.set(key, { from, to, type, weight, reason: reason || type });
    }
  }

  for (const p of packs) {
    const id = p.id;
    const fam = String(p.family || "quadruped").toLowerCase();
    if (isWorldPropPack(p)) {
      traitsById[id] = {
        role: "world_prop", maxHp: 0, damage: 0, speed: 0,
        sight: 0, attack: 0, flee: 0, territorial: false,
        ...getSpriteScaleMetrics(id, "prop"),
      };
      continue;
    }
    const spec = SPECIES_ECOLOGY_NODES[id];
    const base = FAMILY_ECOLOGY_DEFAULTS[fam] || FAMILY_ECOLOGY_DEFAULTS.quadruped;
    const isHero = /^hero-/.test(id);
    const isEnemy = /^enemy-/.test(id) || /^glb-.*(mech|drone|walker)/.test(id);
    const scaleMetrics = getSpriteScaleMetrics(id, fam);
    const t = spec
      ? {
          role: spec.role, maxHp: spec.maxHp, damage: spec.damage, speed: spec.speed,
          sight: spec.sight, attack: spec.attack, flee: spec.flee, territorial: Boolean(spec.territorial),
          ...scaleMetrics,
        }
      : isHero
        ? { role: "companion", maxHp: 160, damage: 30, speed: 165, sight: 450, attack: 105, flee: 0, territorial: false, ...scaleMetrics }
        : isEnemy
          ? { role: "mech_guard", maxHp: 185, damage: 30, speed: 152, sight: 460, attack: 112, flee: 0, territorial: false, ...scaleMetrics }
          : {
              role: base.role, maxHp: base.maxHp, damage: base.damage, speed: base.speed,
              sight: base.sight, attack: base.attack, flee: base.flee, territorial: Boolean(base.territorial),
              ...scaleMetrics,
            };
    traitsById[id] = t;

    const src = `cel:${id}`;
    const lists = spec || (isHero ? { hunts: ["enemy-brute", "enemy-swarmer", "enemy-charger"], curiousOf: ["player"] } : (isEnemy ? { hunts: ["glb-trex", "glb-wolf", "glb-velociraptor"], curiousOf: ["player"] } : null));
    if (!lists) continue;

    for (const h of lists.hunts || []) {
      const to = targetNodeId(h, packIds);
      if (to) addEdge(src, to, "HUNTS", 1.0, `${id} hunts ${h}`);
    }
    for (const f of lists.fears || []) {
      const to = targetNodeId(f, packIds);
      if (to) addEdge(src, to, "FEARS", 1.0, `${id} fears ${f}`);
    }
    for (const hd of lists.herdsWith || []) {
      const to = targetNodeId(hd, packIds);
      if (to) addEdge(src, to, "HERDS_WITH", 0.9, `${id} herds with ${hd}`);
    }
    for (const ta of lists.territorialAgainst || []) {
      const to = targetNodeId(ta, packIds);
      if (to) addEdge(src, to, "TERRITORIAL_AGAINST", 0.95, `${id} defends against ${ta}`);
    }
    for (const cu of lists.curiousOf || []) {
      const to = targetNodeId(cu, packIds);
      if (to) addEdge(src, to, "CURIOUS_OF", 0.7, `${id} curious of ${cu}`);
    }
  }

  // Family-level default ecological links so any new pack automatically inherits behavior from KG
  for (const [fam, def] of Object.entries(FAMILY_ECOLOGY_DEFAULTS)) {
    const fSrc = `anim_family:${fam}`;
    for (const h of def.hunts || []) addEdge(fSrc, targetNodeId(h, packIds), "HUNTS", 0.65, `${fam} family hunts ${h}`);
    for (const f of def.fears || []) addEdge(fSrc, targetNodeId(f, packIds), "FEARS", 0.65, `${fam} family fears ${f}`);
    for (const cu of def.curiousOf || []) addEdge(fSrc, targetNodeId(cu, packIds), "CURIOUS_OF", 0.5, `${fam} family curious of ${cu}`);
  }

  // Auto-infer inverse FEARS when A HUNTS B (unless B is apex / fearless_hunter / mech_guard / marine_gentle)
  for (const e of [...edgeMap.values()]) {
    if (e.type !== "HUNTS" || !e.from.startsWith("cel:") || !e.to.startsWith("cel:")) continue;
    const preyId = e.to.slice(4);
    const preyTraits = traitsById[preyId];
    if (preyTraits && !BRAVE_ROLES.has(preyTraits.role)) {
      addEdge(e.to, e.from, "FEARS", 0.85, `inferred fear of hunter ${e.from.slice(4)}`);
    }
  }

  return {
    heightScale: {
      referenceId: MAIN_CHARACTER_ID,
      referenceHeightM: MAIN_CHARACTER_HEIGHT_M,
      paintedPxAt1x: MAIN_CHARACTER_PAINTED_PX,
    },
    presets: ECOSYSTEM_PRESETS,
    familyTraits: FAMILY_ECOLOGY_DEFAULTS,
    traitsById,
    edges: [...edgeMap.values()],
  };
}

module.exports = {
  SPECIES_ECOLOGY_NODES,
  FAMILY_ECOLOGY_DEFAULTS,
  ECOSYSTEM_PRESETS,
  buildEcologyGraph,
};
