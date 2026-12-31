(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) {
    root.BlinkHeightScale = api;
    root.BlinkEngineModules = root.BlinkEngineModules || {};
    root.BlinkEngineModules.heightScale = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var MAIN_CHARACTER_ID = "hero-marcy";
  var MAIN_CHARACTER_HEIGHT_M = 1.65;
  var MAIN_CHARACTER_PAINTED_PX = 80;

  // Canonical standing / upright vertical height in meters for every sprite in the KG.
  // Anchored to hero-marcy = 1.65m (1.000x, hitRadius 28, 80 painted px at sc=1.0).
  var HEIGHT_M_REGISTRY = {
    // Heroes & Humanoids
    "hero-marcy": 1.65,
    "hero-lexi": 1.68,
    "hero-miller": 1.72,
    "hero-arthur": 1.85,
    "glb-knight": 1.82,
    "glb-king": 1.85,
    "glb-swat": 1.80,
    "glb-witch": 1.68,

    // Campaign Enemies & Mechs
    "enemy-swarmer": 1.15,
    "enemy-orbiter": 1.25,
    "enemy-dive-hawk": 1.50,
    "enemy-sniper": 1.70,
    "enemy-charger": 1.75,
    "enemy-sky-striker": 1.85,
    "enemy-elite": 2.05,
    "enemy-brute": 2.45,
    "glb-cyber-drone": 1.20,
    "glb-cyber-walker": 2.60,
    "glb-george-mech": 2.90,
    "glb-leela-mech": 2.75,
    "glb-mike-mech": 3.00,
    "glb-stan-mech": 2.95,

    // Tiny / Small Creatures (< 0.75m)
    "bark-scorpion": 0.06,
    "glb-clownfish": 0.08,
    "grasshopper-mouse": 0.09,
    "glb-frog": 0.10,
    "glb-spider": 0.10,
    "glb-rat": 0.12,
    "sparrow-pip": 0.15,
    "glb-piranha": 0.16,
    "glb-blobfish": 0.18,
    "glb-crab": 0.18,
    "glb-pufferfish": 0.22,
    "glb-lionfish": 0.24,
    "glb-snake": 0.25,
    "cat-milo": 0.30,
    "glb-anglerfish": 0.35,
    "mouse-scorpion-clash": 0.35,
    "glb-shiba": 0.42,
    "glb-fox": 0.45,
    "glb-cobra": 0.55,
    "glb-husky": 0.62,

    // Medium / Large / Giant / Colossal Creatures
    "glb-wolf": 0.85,
    "glb-swordfish": 0.90,
    "glb-dolphin": 0.95,
    "glb-donkey": 1.25,
    "glb-deer": 1.35,
    "glb-alpaca": 1.45,
    "glb-manta-ray": 1.50,
    "glb-cow": 1.55,
    "glb-stag": 1.65,
    "glb-velociraptor": 1.75,
    "glb-bull": 1.90,
    "glb-goblin-shark": 1.90,
    "glb-horse": 2.05,
    "glb-shark": 2.10,
    "glb-great-shark": 2.50,
    "glb-parasaurolophus": 2.80,
    "glb-stegosaurus": 2.90,
    "glb-triceratops": 3.00,
    "glb-trex": 4.20,
    "glb-whale": 4.60,
    "glb-apatosaurus": 5.50,

    // Canonical Book World Props (all 11)
    "prop-cookie-tin-plinth": 0.14,
    "prop-oil-drum": 0.90,
    "prop-arthur-bench": 0.95,
    "prop-book-seed-vault": 1.25,
    "prop-clinic-kiosk": 1.85,
    "prop-book-brass-orrery": 2.10,
    "prop-salvage-stall": 2.20,
    "prop-book-mirror-rack": 2.30,
    "prop-book-cryo-tank": 2.50,
    "prop-book-yellow-bus": 3.10,
    "prop-book-welding-arm": 3.20,

    // Biome World Props
    "prop-survival-bonfire": 0.75,
    "prop-cyber-terminal": 1.70,
    "prop-reef-dock": 1.80,
    "prop-reef-boat": 2.10,
    "prop-street-lamp": 3.60,
    "prop-scifi-column": 3.80,
    "prop-cyber-antenna": 4.40,
    "prop-birch-autumn": 4.80,
    "prop-birch-green": 4.80,
    "prop-boston-building": 6.50,
    "prop-street-bridge": 6.80,

    // VFX
    "fx-slash-arc": 1.65,
    "fx-blink-burst": 1.80,
    "vfx-kenney-explosion": 2.20,
    "vfx-kenney-smoke": 1.80,
  };

  var FAMILY_HEIGHT_M = {
    insect: 0.08,
    arachnid: 0.10,
    hopper: 0.12,
    avian: 0.22,
    crustacean: 0.20,
    serpentine: 0.35,
    aquatic: 0.45,
    cephalopod: 0.90,
    quadruped: 1.15,
    biped: 1.65,
    vfx: 1.65,
    prop: 2.00,
    mech: 2.85,
  };

  function heightMetersToScale(heightM) {
    var h = Math.max(0.03, Number(heightM) || MAIN_CHARACTER_HEIGHT_M);
    var r = h / MAIN_CHARACTER_HEIGHT_M;
    if (r < 0.45) {
      return Number((0.20 + 0.25 * Math.pow(r / 0.45, 0.55)).toFixed(3));
    }
    if (r <= 3.0) {
      return Number(r.toFixed(3));
    }
    return Number((3.0 + Math.pow(r - 3.0, 0.65) * 0.6).toFixed(3));
  }

  function heightMetersToHitRadius(heightM) {
    return Math.round(Math.max(14, Math.min(96, 28 * heightMetersToScale(heightM))));
  }

  function heightMetersToPaintedPx(heightM, sc) {
    return MAIN_CHARACTER_PAINTED_PX * heightMetersToScale(heightM) * (Number(sc) || 1);
  }

  function heightMetersToTier(heightM) {
    var h = Math.max(0.03, Number(heightM) || MAIN_CHARACTER_HEIGHT_M);
    if (h < 0.35) return "tiny";
    if (h < 0.75) return "small";
    if (h < 1.95) return "medium";
    if (h < 3.20) return "large";
    if (h < 5.00) return "giant";
    return "colossal";
  }

  function getSpriteHeightM(id, family) {
    var key = String(id || "");
    if (Object.prototype.hasOwnProperty.call(HEIGHT_M_REGISTRY, key)) {
      return HEIGHT_M_REGISTRY[key];
    }
    if (/^(prop|biome)-/.test(key)) return FAMILY_HEIGHT_M.prop;
    if (/^hero-/.test(key)) return MAIN_CHARACTER_HEIGHT_M;
    var fam = String(family || "").toLowerCase();
    if (Object.prototype.hasOwnProperty.call(FAMILY_HEIGHT_M, fam)) {
      return FAMILY_HEIGHT_M[fam];
    }
    return MAIN_CHARACTER_HEIGHT_M;
  }

  function getSpriteScaleMetrics(id, family) {
    var heightM = getSpriteHeightM(id, family);
    return {
      heightM: heightM,
      relativeToMainChar: Number((heightM / MAIN_CHARACTER_HEIGHT_M).toFixed(3)),
      scaleMult: heightMetersToScale(heightM),
      hitRadius: heightMetersToHitRadius(heightM),
      sizeTier: heightMetersToTier(heightM),
      referenceId: MAIN_CHARACTER_ID,
      referenceHeightM: MAIN_CHARACTER_HEIGHT_M,
    };
  }

  return {
    MAIN_CHARACTER_ID: MAIN_CHARACTER_ID,
    MAIN_CHARACTER_HEIGHT_M: MAIN_CHARACTER_HEIGHT_M,
    MAIN_CHARACTER_PAINTED_PX: MAIN_CHARACTER_PAINTED_PX,
    HEIGHT_M_REGISTRY: HEIGHT_M_REGISTRY,
    FAMILY_HEIGHT_M: FAMILY_HEIGHT_M,
    heightMetersToScale: heightMetersToScale,
    heightMetersToHitRadius: heightMetersToHitRadius,
    heightMetersToPaintedPx: heightMetersToPaintedPx,
    heightMetersToTier: heightMetersToTier,
    getSpriteHeightM: getSpriteHeightM,
    getSpriteScaleMetrics: getSpriteScaleMetrics,
  };
});
