"use strict";

/**
 * Pocket Cloud Animation Stack Ontology & Relationship Graph Analyzer
 * (shared/cel-sheet/animation-ontology.js).
 *
 * Models biomechanical families, canonical moveset archetypes, directed
 * choreography grammar (`TRANSITIONS_TO`, `PAIRS_WITH`, `COUNTERS_MOVESET`),
 * and scans live cel packs, motion references, Omni director studies, and
 * BVH MotionSkeletonClips into a single queryable graph + gap report.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { analyzeBiomes } = require("./biome-vault");
const { buildEcologyGraph } = require("./ecology-graph");
const {
  MAIN_CHARACTER_ID,
  MAIN_CHARACTER_HEIGHT_M,
  MAIN_CHARACTER_PAINTED_PX,
  getSpriteScaleMetrics,
} = require("./height-scale");

const ANIMATION_FAMILIES = Object.freeze([
  { id: "quadruped", label: "Quadruped", topology: "4-legged spine-flex", contactOrgans: ["nose", "mouth", "footLeft", "footRight", "tailTip"], retargetCompatible: ["hopper"] },
  { id: "arachnid", label: "Arachnid", topology: "8-legged exoskeletal", contactOrgans: ["stingerTip", "pincerTip", "tailGrab", "headCenter"], retargetCompatible: ["insect", "crustacean"] },
  { id: "insect", label: "Insect", topology: "6-legged tripod-gait", contactOrgans: ["mouth", "frontTip", "stingerTip", "rearTip"], retargetCompatible: ["arachnid", "crustacean"] },
  { id: "crustacean", label: "Crustacean", topology: "armored segmented multi-limb", contactOrgans: ["frontTip", "pincerTip", "headCenter", "rearTip"], retargetCompatible: ["arachnid", "insect"] },
  { id: "biped", label: "Biped / Humanoid", topology: "2-legged upright articulated", contactOrgans: ["headCenter", "mouth", "weaponTip", "footLeft", "footRight"], retargetCompatible: ["mech", "avian"] },
  { id: "avian", label: "Avian / Flyer", topology: "winged bipedal glider", contactOrgans: ["frontTip", "headCenter", "footLeft", "footRight"], retargetCompatible: ["biped"] },
  { id: "serpentine", label: "Serpentine / Reptile", topology: "elongated S-curve body", contactOrgans: ["mouth", "frontTip", "tailTip", "headCenter"], retargetCompatible: ["aquatic"] },
  { id: "aquatic", label: "Aquatic / Swimmer", topology: "fin-propelled fluid body", contactOrgans: ["mouth", "frontTip", "tailTip", "headCenter"], retargetCompatible: ["serpentine", "cephalopod"] },
  { id: "cephalopod", label: "Cephalopod", topology: "soft-body tentacular jet", contactOrgans: ["frontTip", "headCenter", "rearTip"], retargetCompatible: ["aquatic"] },
  { id: "hopper", label: "Hopper / Leaper", topology: "high-impulse hind-limb vault", contactOrgans: ["mouth", "frontTip", "footLeft", "footRight", "tailTip"], retargetCompatible: ["quadruped"] },
  { id: "mech", label: "Mech / Heavy Construct", topology: "heavy articulated armature", contactOrgans: ["weaponTip", "frontTip", "footLeft", "footRight", "headCenter"], retargetCompatible: ["biped"] },
  { id: "vfx", label: "VFX / Particle Burst", topology: "non-skeletal radial/directional effect", contactOrgans: ["headCenter", "topTip"], retargetCompatible: [] },
]);

const MOVESET_ARCHETYPES = Object.freeze([
  // --- Anticipation / Idle ---
  {
    id: "alert-idle", label: "Alert Idle / Survey", phase: "anticipation",
    families: ["quadruped", "biped", "arachnid", "insect", "crustacean", "avian", "serpentine", "aquatic", "cephalopod", "hopper", "mech"],
    clipAliases: ["idle", "survey", "stand", "breath", "alert", "rest"],
    requiredLandmarks: ["headCenter"], cameraGrammar: "wide-establish",
    transitionsTo: ["cautious-stalk", "aim-telegraph", "quadruped-walk", "evade-dart"],
    pairsWith: ["cautious-stalk"], counters: [],
  },
  {
    id: "alert-rear", label: "Threat Rear / Intimidation", phase: "anticipation",
    families: ["arachnid", "quadruped", "biped", "insect", "serpentine", "mech"],
    clipAliases: ["rear", "threat", "alert-rear", "taunt", "chest-beat"],
    requiredLandmarks: ["headCenter", "topTip"], cameraGrammar: "low-angle-push",
    transitionsTo: ["tail-stinger-strike", "heavy-telegraph-slam", "ballistic-lunge", "chemical-spray-recoil"],
    pairsWith: ["cautious-stalk", "evade-dart"], counters: [],
  },
  {
    id: "aim-telegraph", label: "Aim / Windup Telegraph", phase: "anticipation",
    families: ["quadruped", "biped", "insect", "avian", "serpentine", "aquatic", "cephalopod", "mech"],
    clipAliases: ["aim", "telegraph", "charge-up", "windup", "coil", "lock-on"],
    requiredLandmarks: ["frontTip", "headCenter"], cameraGrammar: "tight-push-in",
    transitionsTo: ["ballistic-tongue-snipe", "ranged-water-jet", "ranged-web-shot", "charger-bull-rush", "spring-launch-leap", "raptorial-grab", "ambush-lunge"],
    pairsWith: ["evade-dart", "blink-dash-evade"], counters: [],
  },
  {
    id: "crouch-telegraph", label: "Crouch Load / Coiled Prep", phase: "anticipation",
    families: ["hopper", "arachnid", "quadruped", "biped"],
    clipAliases: ["crouch", "coil", "prep"],
    requiredLandmarks: ["footLeft", "footRight", "headCenter"], cameraGrammar: "tight-push-in",
    transitionsTo: ["hopper-leap", "ballistic-lunge", "aerial-glide"],
    pairsWith: ["alert-idle"], counters: [],
  },

  // --- Locomotion ---
  {
    id: "quadruped-walk", label: "Quadruped Walk / Trot", phase: "locomotion",
    families: ["quadruped", "insect"],
    clipAliases: ["walk", "trot", "march", "crawl", "waddle"],
    requiredLandmarks: ["footLeft", "footRight", "bodyLengthNorm"], cameraGrammar: "side-tracking-pan",
    transitionsTo: ["cautious-stalk", "quadruped-gallop", "alert-idle", "defensive-curl-block"],
    pairsWith: ["alert-idle"], counters: [],
  },
  {
    id: "quadruped-gallop", label: "High-Speed Gallop / Sprint", phase: "locomotion",
    families: ["quadruped", "hopper"],
    clipAliases: ["run", "gallop", "sprint", "chase", "dash"],
    requiredLandmarks: ["footLeft", "footRight", "bodyLengthNorm"], cameraGrammar: "whip-tracking-pan",
    transitionsTo: ["sprint-drift-turn", "ballistic-lunge", "evade-dart"],
    pairsWith: ["evade-dart"], counters: [],
  },
  {
    id: "sprint-drift-turn", label: "High-Speed Counterbalance Drift", phase: "locomotion",
    families: ["quadruped"],
    clipAliases: ["drift", "turn", "bank", "juke"],
    requiredLandmarks: ["footLeft", "footRight", "tailTip"], cameraGrammar: "whip-tracking-pan",
    transitionsTo: ["ballistic-lunge", "quadruped-gallop"],
    pairsWith: ["evade-dart"], counters: ["charger-bull-rush"],
  },
  {
    id: "cautious-stalk", label: "Cautious Prowl / Stalk", phase: "locomotion",
    families: ["quadruped", "arachnid", "insect", "crustacean", "serpentine", "biped"],
    clipAliases: ["stalk", "creep", "prowl", "sneak"],
    requiredLandmarks: ["frontTip", "bodyLengthNorm"], cameraGrammar: "slow-push-in",
    transitionsTo: ["ballistic-lunge", "aim-telegraph", "paired-clash", "cavitation-punch", "raptorial-grab"],
    pairsWith: ["alert-rear", "alert-idle"], counters: [],
  },
  {
    id: "tripod-scurry", label: "Tripod Scurry / Exoskeletal Rush", phase: "locomotion",
    families: ["insect", "arachnid", "crustacean"],
    clipAliases: ["scurry", "scuttle", "tripod"],
    requiredLandmarks: ["frontTip", "rearTip", "bodyLengthNorm"], cameraGrammar: "side-tracking-pan",
    transitionsTo: ["alert-rear", "retreat-scurry", "paired-clash"],
    pairsWith: ["cautious-stalk"], counters: [],
  },
  {
    id: "biped-stalk", label: "Biped Stalk / Measured Stride", phase: "locomotion",
    families: ["biped", "avian", "mech"],
    clipAliases: ["biped-walk", "strut", "mech-walk"],
    requiredLandmarks: ["footLeft", "footRight"], cameraGrammar: "side-tracking-pan",
    transitionsTo: ["biped-sprint", "rapid-stomp-kick", "slash-combo"],
    pairsWith: ["alert-idle"], counters: [],
  },
  {
    id: "biped-sprint", label: "Biped Sprint / Charge Run", phase: "locomotion",
    families: ["biped", "avian"],
    clipAliases: ["biped-sprint", "sprint", "run"],
    requiredLandmarks: ["footLeft", "footRight"], cameraGrammar: "whip-tracking-pan",
    transitionsTo: ["aerial-drop-kick", "slash-combo", "evade-dart"],
    pairsWith: ["evade-dart"], counters: [],
  },
  {
    id: "wingbeat-cruise", label: "Wingbeat Cruise / Aerial Patrol", phase: "locomotion",
    families: ["avian", "insect"],
    clipAliases: ["fly", "flap", "wingbeat", "patrol"],
    requiredLandmarks: ["headCenter", "topTip"], cameraGrammar: "sky-tracking-pan",
    transitionsTo: ["aerial-dive-stoop", "aerial-intercept", "wing-flare-brake"],
    pairsWith: ["evade-dart"], counters: [],
  },
  {
    id: "aerial-glide", label: "Silent Glide / Membrane Float", phase: "locomotion",
    families: ["avian", "hopper"],
    clipAliases: ["glide", "soar", "float"],
    requiredLandmarks: ["headCenter", "rearTip"], cameraGrammar: "sky-tracking-pan",
    transitionsTo: ["aerial-dive-stoop", "wing-flare-brake"],
    pairsWith: ["alert-idle"], counters: [],
  },
  {
    id: "serpentine-swim", label: "Serpentine Swim / S-Curve Glide", phase: "locomotion",
    families: ["aquatic", "serpentine"],
    clipAliases: ["swim", "slither", "undulate"],
    requiredLandmarks: ["headCenter", "tailTip"], cameraGrammar: "side-tracking-pan",
    transitionsTo: ["ambush-lunge", "shock-discharge", "wave-surge-strike"],
    pairsWith: ["evade-dart"], counters: [],
  },
  {
    id: "hover-glide", label: "Hover Glide / Station Keeping", phase: "locomotion",
    families: ["cephalopod", "aquatic", "avian", "insect", "mech"],
    clipAliases: ["hover", "drift"],
    requiredLandmarks: ["headCenter"], cameraGrammar: "wide-establish",
    transitionsTo: ["ink-jet-evade", "evade-dart", "aim-telegraph", "tail-stinger-strike", "shock-discharge"],
    pairsWith: ["ambush-lunge"], counters: [],
  },
  {
    id: "hopper-leap", label: "Parabolic Leap / Vault", phase: "locomotion",
    families: ["hopper", "biped", "quadruped", "arachnid"],
    clipAliases: ["jump", "leap", "hop", "vault", "pounce"],
    requiredLandmarks: ["footLeft", "footRight", "headCenter"], cameraGrammar: "arc-follow",
    transitionsTo: ["aerial-dive-slash", "ballistic-tongue-snipe", "eat-chew", "hit-recoil"],
    pairsWith: ["heavy-telegraph-slam"], counters: ["heavy-telegraph-slam"],
  },

  // --- Engagement & Evasion ---
  {
    id: "evade-dart", label: "Quick Evade / Sidestep Juke", phase: "engagement",
    families: ["quadruped", "biped", "avian", "insect", "aquatic", "serpentine", "hopper"],
    clipAliases: ["evade", "dodge", "juke", "sidestep", "dart"],
    requiredLandmarks: ["headCenter"], cameraGrammar: "reaction-cut",
    transitionsTo: ["ballistic-lunge", "slash-combo", "hover-glide", "alert-idle"],
    pairsWith: ["charger-bull-rush", "aim-telegraph"], counters: ["aim-telegraph", "ambush-lunge", "charger-bull-rush"],
  },
  {
    id: "blink-dash-evade", label: "Blink Dash / Phase Through", phase: "engagement",
    families: ["biped"],
    clipAliases: ["blink", "dash", "blink-dash", "phase"],
    requiredLandmarks: ["headCenter", "footLeft"], cameraGrammar: "snap-whip-cut",
    transitionsTo: ["slash-combo", "parry-counter"],
    pairsWith: ["heavy-telegraph-slam"], counters: ["heavy-telegraph-slam", "charger-bull-rush", "ranged-water-jet"],
  },
  {
    id: "defensive-curl-block", label: "Armor Curl / Guard Shell", phase: "engagement",
    families: ["quadruped", "crustacean", "arachnid"],
    clipAliases: ["block", "guard", "curl", "shell"],
    requiredLandmarks: ["headCenter", "topTip"], cameraGrammar: "impact-hold",
    transitionsTo: ["tail-swipe-counter", "hit-recoil", "alert-idle"],
    pairsWith: ["cavitation-punch", "ballistic-lunge"], counters: ["bite-grapple"],
  },
  {
    id: "ink-jet-evade", label: "Jet Propulsion / Smoke Disengage", phase: "engagement",
    families: ["cephalopod", "aquatic"],
    clipAliases: ["ink", "jet", "ink-jet"],
    requiredLandmarks: ["frontTip", "rearTip"], cameraGrammar: "snap-whip-cut",
    transitionsTo: ["shape-shift-flare", "hover-glide"],
    pairsWith: ["ambush-lunge"], counters: ["ambush-lunge"],
  },
  {
    id: "retreat-scurry", label: "Retreat / Disengage Rush", phase: "recovery",
    families: ["insect", "arachnid", "quadruped", "serpentine"],
    clipAliases: ["retreat", "flee", "back-off"],
    requiredLandmarks: ["rearTip", "bodyLengthNorm"], cameraGrammar: "wide-establish",
    transitionsTo: ["alert-idle"],
    pairsWith: ["victory-howl"], counters: [],
  },

  // --- Contact / Strike ---
  {
    id: "ballistic-lunge", label: "Ballistic Lunge / Snap Strike", phase: "contact",
    families: ["quadruped", "arachnid", "serpentine", "avian", "biped", "cephalopod"],
    clipAliases: ["lunge", "strike", "attack", "pounce", "bite"],
    requiredLandmarks: ["frontTip", "mouth"], cameraGrammar: "action-push",
    transitionsTo: ["paired-clash", "bite-grapple", "hit-recoil"],
    pairsWith: ["evade-dart", "defensive-curl-block"], counters: ["cautious-stalk"],
  },
  {
    id: "ambush-lunge", label: "Ambush Eruption / Snap Jaw", phase: "contact",
    families: ["quadruped", "aquatic", "serpentine", "insect"],
    clipAliases: ["ambush", "snap", "chomp"],
    requiredLandmarks: ["mouth", "frontTip"], cameraGrammar: "impact-hold",
    transitionsTo: ["bite-grapple", "eat-chew", "hit-recoil"],
    pairsWith: ["evade-dart"], counters: ["alert-idle"],
  },
  {
    id: "bite-grapple", label: "Bite Lock / Shake Grapple", phase: "contact",
    families: ["quadruped", "serpentine", "aquatic"],
    clipAliases: ["grapple", "bite", "clamp", "death-roll"],
    requiredLandmarks: ["mouth", "headCenter"], cameraGrammar: "tight-push-in",
    transitionsTo: ["hit-recoil", "victory-howl", "paired-clash"],
    pairsWith: ["tail-stinger-strike", "hit-recoil"], counters: [],
  },
  {
    id: "paired-clash", label: "Paired Two-Actor Clash / Grapple", phase: "contact",
    families: ["quadruped", "arachnid", "insect", "crustacean", "biped", "avian", "cephalopod", "hopper"],
    clipAliases: ["clash", "clash-4", "duel", "tussle", "wrestle"],
    requiredLandmarks: ["frontTip", "headCenter"], cameraGrammar: "action-push",
    transitionsTo: ["hit-recoil", "closeup-react", "victory-howl"],
    pairsWith: ["paired-clash"], counters: [],
  },
  {
    id: "tail-stinger-strike", label: "Curved Tail / Stinger Strike", phase: "contact",
    families: ["arachnid", "insect"],
    clipAliases: ["sting", "stinger", "tail-strike"],
    requiredLandmarks: ["stingerTip", "tailGrab"], cameraGrammar: "action-push",
    transitionsTo: ["hit-recoil", "paired-clash"],
    pairsWith: ["bite-grapple", "alert-rear"], counters: [],
  },
  {
    id: "tail-swipe-counter", label: "Tail Whip / Spiny Counter", phase: "contact",
    families: ["quadruped", "serpentine"],
    clipAliases: ["tail-swipe", "tail-whip", "quill"],
    requiredLandmarks: ["tailTip", "rearTip"], cameraGrammar: "impact-hold",
    transitionsTo: ["hit-recoil", "alert-idle"],
    pairsWith: ["ballistic-lunge"], counters: ["ballistic-lunge"],
  },
  {
    id: "cavitation-punch", label: "Explosive Cavitation / Club Strike", phase: "contact",
    families: ["crustacean"],
    clipAliases: ["punch", "cavitation", "club-strike"],
    requiredLandmarks: ["frontTip", "pincerTip"], cameraGrammar: "impact-hold",
    transitionsTo: ["hit-recoil", "victory-flare"],
    pairsWith: ["defensive-curl-block"], counters: ["defensive-curl-block"],
  },
  {
    id: "shockwave-snap", label: "Acoustic Shockwave Snap", phase: "contact",
    families: ["crustacean"],
    clipAliases: ["shockwave", "snap-blast"],
    requiredLandmarks: ["frontTip"], cameraGrammar: "impact-hold",
    transitionsTo: ["hit-recoil"],
    pairsWith: ["evade-dart"], counters: ["evade-dart"],
  },
  {
    id: "chemical-spray-recoil", label: "Boiling / Defensive Spray Jet", phase: "contact",
    families: ["insect", "quadruped"],
    clipAliases: ["spray", "acid", "squirt", "steam"],
    requiredLandmarks: ["rearTip", "frontTip"], cameraGrammar: "reaction-cut",
    transitionsTo: ["tripod-scurry", "retreat-scurry"],
    pairsWith: ["cautious-stalk", "hit-recoil"], counters: ["bite-grapple", "cautious-stalk"],
  },
  {
    id: "ranged-water-jet", label: "Pressurized Ranged Shot / Beam", phase: "contact",
    families: ["aquatic", "mech", "biped"],
    clipAliases: ["jet", "water-jet", "shoot", "snipe", "laser", "fire"],
    requiredLandmarks: ["mouth", "weaponTip"], cameraGrammar: "arc-follow",
    transitionsTo: ["ballistic-lunge", "alert-idle"],
    pairsWith: ["evade-dart", "hit-recoil"], counters: ["hover-glide"],
  },
  {
    id: "ranged-web-shot", label: "Silk / Slime Pinning Shot", phase: "contact",
    families: ["serpentine", "arachnid"],
    clipAliases: ["web", "glue", "slime", "silk"],
    requiredLandmarks: ["frontTip", "mouth"], cameraGrammar: "side-tracking-pan",
    transitionsTo: ["cautious-stalk"],
    pairsWith: ["hopper-leap"], counters: ["evade-dart"],
  },
  {
    id: "ballistic-tongue-snipe", label: "Ballistic Tongue / Tentacle Snipe", phase: "contact",
    families: ["serpentine", "hopper", "cephalopod"],
    clipAliases: ["tongue", "snatch", "tentacle-shot"],
    requiredLandmarks: ["mouth", "frontTip"], cameraGrammar: "tight-push-in",
    transitionsTo: ["eat-chew"],
    pairsWith: ["evade-dart"], counters: ["hover-glide"],
  },
  {
    id: "raptorial-grab", label: "Raptorial Foreleg Clamp", phase: "contact",
    families: ["insect", "crustacean"],
    clipAliases: ["grab", "clamp", "snag"],
    requiredLandmarks: ["frontTip", "pincerTip"], cameraGrammar: "tight-push-in",
    transitionsTo: ["paired-clash", "eat-chew"],
    pairsWith: ["hopper-leap"], counters: ["evade-dart"],
  },
  {
    id: "shock-discharge", label: "Radial Bio/Tech Shock Discharge", phase: "contact",
    families: ["aquatic", "biped", "mech"],
    clipAliases: ["shock", "electric", "aoe", "burst-attack"],
    requiredLandmarks: ["headCenter"], cameraGrammar: "impact-hold",
    transitionsTo: ["serpentine-swim", "victory-flare", "alert-idle"],
    pairsWith: ["hit-recoil", "bite-grapple"], counters: ["bite-grapple"],
  },
  {
    id: "rapid-stomp-kick", label: "Vertical Stomp / Drop Kick", phase: "contact",
    families: ["avian", "hopper"],
    clipAliases: ["stomp", "kick", "drop-kick"],
    requiredLandmarks: ["footLeft", "footRight"], cameraGrammar: "action-push",
    transitionsTo: ["victory-flare", "hit-recoil"],
    pairsWith: ["ballistic-lunge"], counters: ["ballistic-lunge"],
  },
  {
    id: "tail-balance-kick", label: "Tail-Supported Double Kick", phase: "contact",
    families: ["hopper"],
    clipAliases: ["kangaroo-kick", "double-kick"],
    requiredLandmarks: ["tailTip", "footLeft", "footRight"], cameraGrammar: "impact-hold",
    transitionsTo: ["hit-recoil"],
    pairsWith: ["paired-clash"], counters: ["paired-clash"],
  },
  {
    id: "aerial-drop-kick", label: "Flying Double Drop-Kick", phase: "contact",
    families: ["avian", "biped"],
    clipAliases: ["aerial-kick", "jump-kick"],
    requiredLandmarks: ["footLeft", "footRight"], cameraGrammar: "arc-follow",
    transitionsTo: ["hit-recoil", "victory-flare"],
    pairsWith: ["evade-dart"], counters: ["defensive-curl-block"],
  },
  {
    id: "aerial-dive-stoop", label: "High-Speed Aerial Dive Stoop", phase: "contact",
    families: ["avian"],
    clipAliases: ["dive", "stoop", "swoop"],
    requiredLandmarks: ["frontTip", "footLeft"], cameraGrammar: "arc-follow",
    transitionsTo: ["wing-flare-brake", "paired-clash"],
    pairsWith: ["evade-dart", "parry-counter"], counters: ["evade-dart"],
  },
  {
    id: "aerial-intercept", label: "Mid-Air Target Intercept", phase: "contact",
    families: ["insect", "avian"],
    clipAliases: ["intercept", "air-grab"],
    requiredLandmarks: ["frontTip", "headCenter"], cameraGrammar: "sky-tracking-pan",
    transitionsTo: ["wingbeat-cruise"],
    pairsWith: ["evade-dart"], counters: ["wingbeat-cruise"],
  },
  {
    id: "water-skim-snatch", label: "Surface Skim Talon Snatch", phase: "contact",
    families: ["avian"],
    clipAliases: ["skim", "snatch"],
    requiredLandmarks: ["footLeft", "footRight"], cameraGrammar: "side-tracking-pan",
    transitionsTo: ["wingbeat-cruise"],
    pairsWith: [], counters: ["serpentine-swim"],
  },
  {
    id: "wave-surge-strike", label: "Hydrodynamic Wave-Wash Strike", phase: "contact",
    families: ["aquatic"],
    clipAliases: ["wave", "surge"],
    requiredLandmarks: ["frontTip", "tailTip"], cameraGrammar: "wide-establish",
    transitionsTo: ["serpentine-swim"],
    pairsWith: ["hit-recoil"], counters: ["alert-idle"],
  },
  {
    id: "spring-launch-leap", label: "Ballistic Mandible Spring Launch", phase: "contact",
    families: ["insect"],
    clipAliases: ["spring-launch", "catapult"],
    requiredLandmarks: ["frontTip", "headCenter"], cameraGrammar: "arc-follow",
    transitionsTo: ["tripod-scurry"],
    pairsWith: ["paired-clash"], counters: ["cautious-stalk"],
  },
  {
    id: "charger-bull-rush", label: "Heavy Bull-Rush Charge", phase: "contact",
    families: ["quadruped", "mech", "biped"],
    clipAliases: ["charge", "bull-rush", "ram"],
    requiredLandmarks: ["frontTip", "footLeft", "footRight"], cameraGrammar: "whip-tracking-pan",
    transitionsTo: ["hit-recoil", "alert-idle"],
    pairsWith: ["blink-dash-evade", "parry-counter"], counters: ["defensive-curl-block"],
  },
  {
    id: "heavy-telegraph-slam", label: "Heavy Overhead Ground Slam", phase: "contact",
    families: ["quadruped", "biped", "mech"],
    clipAliases: ["slam", "pound", "smash", "ground-slam"],
    requiredLandmarks: ["frontTip", "footLeft", "footRight"], cameraGrammar: "impact-hold",
    transitionsTo: ["alert-idle", "hit-recoil"],
    pairsWith: ["blink-dash-evade", "hopper-leap"], counters: ["defensive-curl-block"],
  },
  {
    id: "slash-combo", label: "Multi-Hit Melee Slash Combo", phase: "contact",
    families: ["biped", "mech"],
    clipAliases: ["slash", "combo", "sword", "3-hit"],
    requiredLandmarks: ["weaponTip", "headCenter"], cameraGrammar: "action-push",
    transitionsTo: ["blink-dash-evade", "parry-counter", "victory-flare"],
    pairsWith: ["hit-recoil", "paired-clash"], counters: ["alert-rear"],
  },
  {
    id: "aerial-dive-slash", label: "Aerial Dive-Slash Finisher", phase: "contact",
    families: ["biped"],
    clipAliases: ["dive-slash", "air-slash"],
    requiredLandmarks: ["weaponTip", "footLeft"], cameraGrammar: "arc-follow",
    transitionsTo: ["slash-combo", "hit-recoil"],
    pairsWith: ["hit-recoil"], counters: ["heavy-telegraph-slam"],
  },
  {
    id: "parry-counter", label: "Deflect Parry & Counter-Thrust", phase: "contact",
    families: ["biped", "mech"],
    clipAliases: ["parry", "deflect", "counter"],
    requiredLandmarks: ["weaponTip", "headCenter"], cameraGrammar: "impact-hold",
    transitionsTo: ["slash-combo"],
    pairsWith: ["charger-bull-rush", "aerial-dive-stoop"], counters: ["charger-bull-rush", "aerial-dive-stoop", "slash-combo"],
  },

  // --- Recovery / Payoff / Reaction ---
  {
    id: "hit-recoil", label: "Impact Hit-Stop & Recoil", phase: "recovery",
    families: ["quadruped", "arachnid", "insect", "crustacean", "biped", "avian", "serpentine", "aquatic", "cephalopod", "hopper", "mech"],
    clipAliases: ["hurt", "hit", "recoil", "stagger", "death", "die", "knockback"],
    requiredLandmarks: ["headCenter"], cameraGrammar: "reaction-cut",
    transitionsTo: ["alert-idle", "retreat-scurry", "closeup-react"],
    pairsWith: ["ballistic-lunge", "slash-combo"], counters: [],
  },
  {
    id: "wing-flare-brake", label: "Wing Flare / Air Brake Landing", phase: "recovery",
    families: ["avian", "hopper"],
    clipAliases: ["brake", "land", "flare-land"],
    requiredLandmarks: ["footLeft", "footRight"], cameraGrammar: "wide-establish",
    transitionsTo: ["alert-idle", "victory-flare"],
    pairsWith: [], counters: [],
  },
  {
    id: "eat-chew", label: "Feed / Reward Cycle", phase: "payoff",
    families: ["quadruped", "serpentine", "aquatic", "hopper", "insect", "cephalopod"],
    clipAliases: ["eat", "feed", "chew", "graze"],
    requiredLandmarks: ["mouth", "headCenter"], cameraGrammar: "tight-push-in",
    transitionsTo: ["alert-idle"],
    pairsWith: [], counters: [],
  },
  {
    id: "closeup-react", label: "Tight 3/4 Facial Reaction Cut", phase: "payoff",
    families: ["quadruped", "biped", "arachnid", "avian"],
    clipAliases: ["closeup", "closeup-react", "closeup-react-4", "react", "expression"],
    requiredLandmarks: ["headCenter"], cameraGrammar: "closeup-panel",
    transitionsTo: ["victory-howl", "alert-idle"],
    pairsWith: ["paired-clash"], counters: [],
  },
  {
    id: "victory-howl", label: "Victory Howl / Signature Call", phase: "payoff",
    families: ["quadruped", "biped", "hopper"],
    clipAliases: ["howl", "howl-4", "roar", "victory", "celebrate"],
    requiredLandmarks: ["mouth", "headCenter", "topTip"], cameraGrammar: "low-angle-push",
    transitionsTo: ["alert-idle"],
    pairsWith: ["retreat-scurry"], counters: [],
  },
  {
    id: "victory-flare", label: "Display Flare / Victorious Pose", phase: "payoff",
    families: ["avian", "crustacean", "biped", "mech", "quadruped"],
    clipAliases: ["flare", "display", "victory-pose", "pose"],
    requiredLandmarks: ["headCenter", "topTip"], cameraGrammar: "wide-establish",
    transitionsTo: ["alert-idle"],
    pairsWith: ["hit-recoil"], counters: [],
  },
  {
    id: "shape-shift-flare", label: "Camouflage / Silhouette Shift", phase: "payoff",
    families: ["cephalopod"],
    clipAliases: ["shape-shift", "camo", "flatten"],
    requiredLandmarks: ["headCenter"], cameraGrammar: "wide-establish",
    transitionsTo: ["hover-glide"],
    pairsWith: [], counters: ["ambush-lunge"],
  },

  // --- VFX ---
  {
    id: "vfx-burst", label: "Impact / Explosion / Smoke VFX Burst", phase: "vfx",
    families: ["vfx"],
    clipAliases: ["burst", "explode", "explosion", "puff", "smoke", "slash-arc", "flash", "spark", "play"],
    requiredLandmarks: [], cameraGrammar: "overlay-fx",
    transitionsTo: [],
    pairsWith: ["paired-clash", "cavitation-punch", "heavy-telegraph-slam", "slash-combo"], counters: [],
  },
]);

const FAMILY_BY_ID = new Map(ANIMATION_FAMILIES.map((f) => [f.id, f]));
const MOVESET_BY_ID = new Map(MOVESET_ARCHETYPES.map((m) => [m.id, m]));

function inferFamily(meta = {}) {
  const explicit = String(meta.family || "").toLowerCase().trim();
  if (FAMILY_BY_ID.has(explicit)) return explicit;
  const blob = `${meta.id || ""} ${meta.label || ""} ${meta.template || ""} ${meta.subject || ""} ${meta.creature || ""} ${meta.creatureA || ""}`.toLowerCase();
  if (/(^vfx|^fx-|explosion|smoke|slash-arc|burst|spark|particle)/.test(blob)) return "vfx";
  if (/(scorpion|spider|tarantula|arachnid)/.test(blob)) return "arachnid";
  if (/(mantis|beetle|ant|dragonfly|wasp|bee|cricket|locust|fly|tardigrade|bug|insect)/.test(blob)) return "insect";
  if (/(shrimp|crab|lobster|crustacean)/.test(blob)) return "crustacean";
  if (/(octopus|cuttlefish|squid|cephalopod)/.test(blob)) return "cephalopod";
  if (/(shark|angler|whale|dolphin|manta|piranha|puffer|clown|swordfish|catfish|lionfish|blobfish|fish|eel|orca|ray|salmon|tuna|koi|aquatic)/.test(blob)) return "aquatic";
  if (/(snake|cobra|viper|crocodile|komodo|chameleon|gecko|worm|serpent|lizard|reptile)/.test(blob)) return "serpentine";
  if (/(sparrow|bird|falcon|owl|eagle|hawk|roadrunner|cassowary|hummingbird|flyer|raptor|wing)/.test(blob)) return "avian";
  if (/(frog|kangaroo|squirrel|hopper|leap)/.test(blob)) return "hopper";
  if (/(mech|george|leela|mike|stan|robot|boss|charger|brute|sniper|drone|walker|swarm|elite|turret)/.test(blob)) return "mech";
  if (/(hero|marcy|arthur|lexi|miller|gorilla|human|biped|knight|witch|king|swat|punk|adventurer|parasaurolophus|soldier)/.test(blob)) return "biped";
  if (/(mouse|cat|fox|wolf|stag|deer|horse|bull|cow|alpaca|donkey|husky|shiba|rat|triceratops|stegosaurus|apatosaurus|dog|bear|cheetah|badger|mongoose|porcupine|pangolin|hippo|wolverine|quadruped|dino|trex)/.test(blob)) return "quadruped";
  return "quadruped";
}

function classifyClipToMovesets(clipName = "", meta = {}) {
  const cname = String(clipName || "").toLowerCase().trim();
  const fam = inferFamily(meta);
  if (fam === "vfx") return ["vfx-burst"];
  if (Array.isArray(meta.movesets) && meta.movesets.length && !clipName) {
    return meta.movesets.filter((m) => MOVESET_BY_ID.has(m));
  }
  const hits = [];
  for (const ms of MOVESET_ARCHETYPES) {
    if (ms.id === cname) {
      hits.push(ms.id);
      continue;
    }
    if (ms.clipAliases.some((a) => cname === a || cname.includes(a))) {
      // Disambiguate generic "walk"/"run" slightly by family
      if (ms.id === "quadruped-walk" && (fam === "biped" || fam === "mech")) continue;
      if (ms.id === "quadruped-gallop" && fam === "biped") continue;
      hits.push(ms.id);
    }
  }
  if (!hits.length && fam === "quadruped" && cname === "walk") hits.push("quadruped-walk");
  return [...new Set(hits)];
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function analyzeAnimationStack({
  celStoreRoot = path.join(os.homedir(), ".cluster", "data", "cel-sheets"),
  motionRefsRoot = path.join(os.homedir(), ".cluster", "data", "video-studio", "motion-references"),
  motionClipsDir = path.resolve(__dirname, "..", "..", "apps", "video-studio", "assets", "motion-clips"),
  omniLibraryRoot = path.join(os.homedir(), ".cluster", "data", "video-studio", "omni-director-library"),
} = {}) {
  const packs = [];
  const motionRefs = [];
  const omniDirectors = [];
  const motionClips = [];
  const edges = [];
  const sourceBreakdown = { "nano-banana": 0, "glb-toon-bake": 0, "glb-nano-restyle": 0, "glb-prop-bake": 0, "glb-prop-nano": 0, "premade-2d-import": 0, "omni-director": 0, "video-ref": 0, "bvh-clip": 0 };

  // 1. Scan compiled Cel Packs
  if (celStoreRoot && fs.existsSync(celStoreRoot)) {
    for (const entry of fs.readdirSync(celStoreRoot).sort()) {
      const dir = path.join(celStoreRoot, entry);
      if (!fs.statSync(dir).isDirectory()) continue;
      const meta = readJsonSafe(path.join(dir, `${entry}-cel12.json`));
      if (!meta) continue;
      const spec = readJsonSafe(path.join(dir, "spec.json")) || {};
      const qa = readJsonSafe(path.join(dir, `${entry}-cel12-qa.json`));
      const sourceType = meta.sourceType || spec.sourceType || "nano-banana";
      sourceBreakdown[sourceType] = (sourceBreakdown[sourceType] || 0) + 1;
      const family = inferFamily({ ...spec, ...meta, id: entry });
      const clipNames = Object.keys(meta.clips || {});
      const movesetSet = new Set();
      for (const cn of clipNames) {
        for (const ms of classifyClipToMovesets(cn, { ...spec, ...meta, family })) movesetSet.add(ms);
      }
      const sourceRefId = meta.motionProfile && (meta.motionProfile.sourceRefId || meta.motionProfile.refId) || null;
      const pack = {
        id: entry,
        label: meta.label || spec.label || entry,
        family,
        sourceType,
        license: meta.license || spec.license || "Internal Generated",
        sourceUrl: meta.sourceUrl || spec.sourceUrl || "",
        frameCount: meta.frameCount || 0,
        frameW: meta.frameW || 256,
        frameH: meta.frameH || 256,
        hd: (meta.frameW || 256) >= 480,
        clips: clipNames,
        movesets: [...movesetSet],
        calibrated: Boolean(meta.motionProfile),
        sourceRefId,
        qaScore: qa && typeof qa.score === "number" ? qa.score : null,
        qaPass: qa && typeof qa.pass === "boolean" ? qa.pass : null,
        qualityScore: typeof meta.qualityScore === "number" ? meta.qualityScore : null,
        qualityGrade: meta.qualityGrade || null,
        qualityWorstClip: meta.qualityWorstClip || null,
        qualityDefects: Array.isArray(meta.qualityDefects) ? meta.qualityDefects : [],
        qualityRemediation: meta.qualityRemediation || null,
        ...getSpriteScaleMetrics(entry, family),
      };
      packs.push(pack);
      edges.push({ from: `cel:${entry}`, to: `anim_family:${family}`, type: "BELONGS_TO_FAMILY" });
      for (const ms of pack.movesets) {
        edges.push({ from: `cel:${entry}`, to: `moveset:${ms}`, type: "USES_MOVESET" });
      }
      if (sourceRefId) {
        edges.push({ from: `cel:${entry}`, to: `mref:${sourceRefId}`, type: "CALIBRATED_BY" });
      }
    }
  }

  // 2. Scan Omni Director Library
  const omniByRefId = new Map();
  if (omniLibraryRoot && fs.existsSync(omniLibraryRoot)) {
    for (const entry of fs.readdirSync(omniLibraryRoot).sort()) {
      const dir = path.join(omniLibraryRoot, entry);
      if (!fs.statSync(dir).isDirectory()) continue;
      const prof = readJsonSafe(path.join(dir, "director-profile.json"));
      if (!prof) continue;
      sourceBreakdown["omni-director"] += 1;
      const family = inferFamily(prof);
      const msList = Array.isArray(prof.movesets)
        ? prof.movesets.filter((m) => MOVESET_BY_ID.has(m))
        : classifyClipToMovesets(prof.action || "", { ...prof, family });
      const rec = {
        id: entry,
        refId: prof.refId || entry,
        label: `${prof.creatureA || entry} vs ${prof.creatureB || "Target"} (${prof.action || "clash"})`,
        family,
        action: prof.action || "clash",
        movesets: msList,
        costUsd: Number(prof.costUsd) || null,
        contactAtSec: prof.interactionProfile ? prof.interactionProfile.contactAtSec : null,
        clashWindow: prof.interactionProfile ? prof.interactionProfile.clashWindow : null,
        source: prof.source || "gemini-omni-1.2-flash",
      };
      omniDirectors.push(rec);
      if (prof.refId) omniByRefId.set(prof.refId, rec);
    }
  }

  // 3. Scan Motion References
  if (motionRefsRoot && fs.existsSync(motionRefsRoot)) {
    for (const entry of fs.readdirSync(motionRefsRoot).sort()) {
      const dir = path.join(motionRefsRoot, entry);
      if (!fs.statSync(dir).isDirectory()) continue;
      const meta = readJsonSafe(path.join(dir, "meta.json"));
      if (!meta) continue;
      const omni = omniByRefId.get(entry) || null;
      if (!omni) sourceBreakdown["video-ref"] += 1;
      const family = omni ? omni.family : inferFamily({ ...meta, id: entry });
      const msList = omni ? omni.movesets : classifyClipToMovesets(meta.action || meta.label || "", { ...meta, family });
      const mref = {
        id: entry,
        label: omni ? omni.label : (meta.label || entry),
        family,
        action: meta.action || "",
        sourceKind: omni ? "omni-director" : "video-ref",
        license: meta.license || "",
        durationSec: meta.durationSec || null,
        costUsd: omni ? omni.costUsd : 0,
        contactAtSec: omni ? omni.contactAtSec : null,
        movesets: msList,
      };
      motionRefs.push(mref);
      edges.push({ from: `mref:${entry}`, to: `anim_family:${family}`, type: "BELONGS_TO_FAMILY" });
      for (const ms of msList) {
        edges.push({ from: `mref:${entry}`, to: `moveset:${ms}`, type: "DIRECTS_MOVESET" });
      }
      // Retarget edges to compatible uncalibrated cel packs in same family
      for (const p of packs) {
        if (!p.calibrated && p.family === family && p.family !== "vfx") {
          edges.push({ from: `mref:${entry}`, to: `cel:${p.id}`, type: "RETARGETS_TO" });
        }
      }
    }
  }

  // 4. Scan BVH MotionSkeletonClips
  if (motionClipsDir && fs.existsSync(motionClipsDir)) {
    for (const file of fs.readdirSync(motionClipsDir).sort()) {
      if (!file.endsWith(".motion.json")) continue;
      const clip = readJsonSafe(path.join(motionClipsDir, file));
      if (!clip) continue;
      sourceBreakdown["bvh-clip"] += 1;
      const id = clip.id || file.replace(/\.motion\.json$/, "");
      const family = inferFamily({ id, family: clip.family || clip.species, label: clip.label || id });
      const msList = classifyClipToMovesets(id, { family });
      motionClips.push({
        id,
        label: clip.label || id,
        family,
        durationSec: clip.durationSec || clip.duration || null,
        movesets: msList,
      });
      edges.push({ from: `mclip:${id}`, to: `anim_family:${family}`, type: "BELONGS_TO_FAMILY" });
      for (const ms of msList) {
        edges.push({ from: `mclip:${id}`, to: `moveset:${ms}`, type: "DIRECTS_MOVESET" });
      }
    }
  }

  // 5. Moveset Grammar Edges (TRANSITIONS_TO / PAIRS_WITH / COUNTERS_MOVESET / BELONGS_TO_FAMILY)
  for (const ms of MOVESET_ARCHETYPES) {
    for (const fam of ms.families) {
      edges.push({ from: `moveset:${ms.id}`, to: `anim_family:${fam}`, type: "BELONGS_TO_FAMILY" });
    }
    for (const t of ms.transitionsTo) {
      if (MOVESET_BY_ID.has(t)) edges.push({ from: `moveset:${ms.id}`, to: `moveset:${t}`, type: "TRANSITIONS_TO" });
    }
    for (const p of ms.pairsWith) {
      if (MOVESET_BY_ID.has(p)) edges.push({ from: `moveset:${ms.id}`, to: `moveset:${p}`, type: "PAIRS_WITH" });
    }
    for (const c of ms.counters) {
      if (MOVESET_BY_ID.has(c)) edges.push({ from: `moveset:${ms.id}`, to: `moveset:${c}`, type: "COUNTERS_MOVESET" });
    }
  }

  // 6. Family Coverage Matrix & Prioritized Gaps
  const familyStats = ANIMATION_FAMILIES.map((f) => {
    const fPacks = packs.filter((p) => p.family === f.id);
    const fRefs = motionRefs.filter((r) => r.family === f.id);
    const fClips = motionClips.filter((c) => c.family === f.id);
    const coveredMovesets = new Set();
    for (const p of fPacks) for (const m of p.movesets) coveredMovesets.add(m);
    for (const r of fRefs) for (const m of r.movesets) coveredMovesets.add(m);
    return {
      ...f,
      celPackCount: fPacks.length,
      hdCelPackCount: fPacks.filter((p) => p.hd).length,
      calibratedPackCount: fPacks.filter((p) => p.calibrated).length,
      motionRefCount: fRefs.length,
      motionClipCount: fClips.length,
      movesetsCovered: coveredMovesets.size,
    };
  });

  const coverageGaps = familyStats
    .filter((f) => f.celPackCount === 0 || (f.id !== "vfx" && f.motionRefCount === 0))
    .map((f) => ({
      family: f.id,
      label: f.label,
      needCelPack: f.celPackCount === 0,
      needMotionRef: f.id !== "vfx" && f.motionRefCount === 0,
      priority: f.celPackCount === 0 && f.motionRefCount > 0 ? "high" : (f.celPackCount === 0 ? "medium" : "low"),
      reason: f.celPackCount === 0 && f.motionRefCount > 0
        ? `Has ${f.motionRefCount} motion ref(s) ready to retarget, needs first cel pack`
        : f.celPackCount === 0
          ? "No cel sprite pack yet"
          : "Has cel pack(s), missing real/Omni motion calibration ref",
    }))
    .sort((a, b) => ({ high: 0, medium: 1, low: 2 }[a.priority] - { high: 0, medium: 1, low: 2 }[b.priority]));

  const biomeReport = analyzeBiomes({ celStoreRoot });
  const ecology = buildEcologyGraph(packs);
  for (const p of packs) {
    p.ecology = ecology.traitsById[p.id] || null;
  }
  const validNodeIds = new Set([
    ...packs.map((p) => `cel:${p.id}`),
    ...ANIMATION_FAMILIES.map((f) => `anim_family:${f.id}`),
    "entity:player",
  ]);
  const ecologyEdges = ecology.edges.filter((e) => validNodeIds.has(e.from) && validNodeIds.has(e.to));
  for (const e of ecologyEdges) {
    edges.push(e);
  }

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    summary: {
      familyCount: ANIMATION_FAMILIES.length,
      movesetCount: MOVESET_ARCHETYPES.length,
      celPackCount: packs.length,
      hdCelPackCount: packs.filter((p) => p.hd).length,
      totalCelFrames: packs.reduce((acc, p) => acc + (Number(p.frameCount) || 0), 0),
      motionRefCount: motionRefs.length,
      omniDirectorCount: omniDirectors.length,
      motionClipCount: motionClips.length,
      biomeCount: biomeReport.biomeCount,
      worldPropCount: biomeReport.worldPropCount,
      biomeGapCount: biomeReport.biomeGaps.length,
      ecologyEdgeCount: ecologyEdges.length,
      edgeCount: edges.length,
      gapCount: coverageGaps.length,
    },
    sourceBreakdown,
    families: familyStats,
    movesets: MOVESET_ARCHETYPES,
    biomes: biomeReport.biomes,
    worldProps: biomeReport.worldProps,
    biomeGaps: biomeReport.biomeGaps,
    heightScale: {
      referenceId: MAIN_CHARACTER_ID,
      referenceHeightM: MAIN_CHARACTER_HEIGHT_M,
      paintedPxAt1x: MAIN_CHARACTER_PAINTED_PX,
    },
    ecology: {
      heightScale: ecology.heightScale,
      presets: ecology.presets,
      familyTraits: ecology.familyTraits,
      traitsById: ecology.traitsById,
      edges: ecologyEdges,
    },
    packs,
    motionRefs,
    omniDirectors,
    motionClips,
    edges,
    coverageGaps,
  };
}

module.exports = {
  ANIMATION_FAMILIES,
  MOVESET_ARCHETYPES,
  inferFamily,
  classifyClipToMovesets,
  analyzeAnimationStack,
};
