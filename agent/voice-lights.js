"use strict";

/**
 * Zero-LLM deterministic voice lighting & door-lock fast-path for Whisper Flow & Atom Echo.
 *
 * Parses concise spoken lighting and door-lock intents into exact Home Hub Z2M/HA targets
 * and executes them in parallel without invoking an AGY LLM turn. Any ambiguous,
 * protected, multi-step, or non-matching utterance returns null so the caller
 * falls through cleanly to AGY.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

function loadVoiceSiteConfig() {
  try {
    return require("../shared/app-kit/site-config").loadSiteConfig();
  } catch {
    const raw = process.env.POCKET_CLOUD_SITE_CONFIG;
    if (raw === "none" || raw === "0") return {};
    const p = raw ? path.resolve(raw) : path.join(process.env.HOME || os.homedir() || "/tmp", ".cluster", "site-config.json");
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {}
    return {};
  }
}

const MAX_SINGLE_CHARS = 140;
const MAX_SINGLE_WORDS = 20;
const MAX_COMPOUND_CHARS = 260;
const MAX_COMPOUND_WORDS = 40;
const MAX_COMPOUND_ACTIONS = 6;
const MAX_MULTI_TARGETS = 8;

const BASE_PROTECTED_WORDS = [
  "freezer",
  "charger",
  "cluster",
  "cluster[\\s-]?power",
  "office\\s+power",
  "workstation\\s+power",
  "server",
  "coffee",
  "camera",
  "music",
  "speaker",
  "volume",
  "thermostat",
];

function buildProtectedRe() {
  const site = loadVoiceSiteConfig();
  const extra = (site.voiceLights && Array.isArray(site.voiceLights.extraProtectedWords))
    ? site.voiceLights.extraProtectedWords.map((w) => String(w || "").trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")).filter(Boolean)
    : [];
  const all = [...BASE_PROTECTED_WORDS, ...extra];
  return new RegExp(`\\b(${all.join("|")})\\b`, "i");
}

const PROTECTED_RE = buildProtectedRe();

const COMPLEX_RE =
  /\b(why|what|how|when|where|which|who|check|status|report|list|code|commit|deploy|git|test|fix|file|build|script|add|update|create|explain|tell\s+me|after|schedule|timer|remind|regex|fast[\s-]?path)\b/i;

const DELAY_RE = /\bin\s+\d+\s*(?:sec|second|min|minute|hour|hr)s?\b/i;

const LIGHTING_WORD_RE = /\b(lights?|lamps?|overheads?)\b/i;

const POLITE_QUESTION_PREFIX_RE = /^(?:hey[\s,]+)?(?:can|could|would)\s+you\b/i;

const BRIGHTNESS_PRESETS = {
  "night mode": 38,
  nightmode: 38,
  low: 38,
  dim: 64,
  medium: 128,
  half: 128,
  full: 254,
  max: 254,
  high: 254,
  bright: 254,
};

const COLOR_PRESETS = {
  red: { rgb: [255, 0, 0], label: "red" },
  crimson: { rgb: [220, 20, 60], label: "crimson" },
  scarlet: { rgb: [255, 36, 0], label: "scarlet" },
  orange: { rgb: [255, 140, 0], label: "orange" },
  amber: { rgb: [255, 191, 0], label: "amber" },
  gold: { rgb: [255, 215, 0], label: "gold" },
  yellow: { rgb: [255, 255, 0], label: "yellow" },
  lime: { rgb: [128, 255, 0], label: "lime" },
  green: { rgb: [0, 255, 0], label: "green" },
  emerald: { rgb: [0, 201, 87], label: "emerald" },
  mint: { rgb: [152, 255, 152], label: "mint" },
  teal: { rgb: [0, 128, 128], label: "teal" },
  cyan: { rgb: [0, 255, 255], label: "cyan" },
  aqua: { rgb: [0, 255, 255], label: "aqua" },
  turquoise: { rgb: [64, 224, 208], label: "turquoise" },
  "sky blue": { rgb: [135, 206, 235], label: "sky blue" },
  "light blue": { rgb: [173, 216, 230], label: "light blue" },
  "ice blue": { rgb: [180, 230, 255], label: "ice blue" },
  blue: { rgb: [0, 0, 255], label: "blue" },
  "dark blue": { rgb: [0, 0, 139], label: "dark blue" },
  navy: { rgb: [0, 0, 128], label: "navy" },
  indigo: { rgb: [75, 0, 130], label: "indigo" },
  violet: { rgb: [148, 0, 211], label: "violet" },
  purple: { rgb: [160, 32, 240], label: "purple" },
  lavender: { rgb: [181, 126, 220], label: "lavender" },
  magenta: { rgb: [255, 0, 255], label: "magenta" },
  fuchsia: { rgb: [255, 0, 255], label: "fuchsia" },
  pink: { rgb: [255, 105, 180], label: "pink" },
  "hot pink": { rgb: [255, 20, 147], label: "hot pink" },
  coral: { rgb: [255, 127, 80], label: "coral" },
  peach: { rgb: [255, 190, 140], label: "peach" },
};

const COLOR_TEMP_PRESETS = {
  candlelight: { mireds: 454, kelvin: 2200, label: "candlelight" },
  candle: { mireds: 454, kelvin: 2200, label: "candlelight" },
  cozy: { mireds: 400, kelvin: 2500, label: "cozy" },
  warm: { mireds: 370, kelvin: 2700, label: "warm white" },
  "warm white": { mireds: 370, kelvin: 2700, label: "warm white" },
  "soft white": { mireds: 357, kelvin: 2800, label: "soft white" },
  normal: { mireds: 333, kelvin: 3000, label: "normal white" },
  "normal white": { mireds: 333, kelvin: 3000, label: "normal white" },
  white: { mireds: 270, kelvin: 3700, label: "white" },
  neutral: { mireds: 250, kelvin: 4000, label: "neutral white" },
  "neutral white": { mireds: 250, kelvin: 4000, label: "neutral white" },
  natural: { mireds: 250, kelvin: 4000, label: "neutral white" },
  "natural white": { mireds: 250, kelvin: 4000, label: "neutral white" },
  cool: { mireds: 200, kelvin: 5000, label: "cool white" },
  "cool white": { mireds: 200, kelvin: 5000, label: "cool white" },
  "bright white": { mireds: 200, kelvin: 5000, label: "cool white" },
  daylight: { mireds: 167, kelvin: 6000, label: "daylight" },
};

const ALL_COLOR_KEYS = [...Object.keys(COLOR_TEMP_PRESETS), ...Object.keys(COLOR_PRESETS)].sort(
  (a, b) => b.length - a.length
);

const DIRECT_COLOR_RE = new RegExp(
  `^(?:set|turn|make|change|put|switch)\\s+(?:the\\s+)?(.+?)\\s+(?:(?:the\\s+)?color\\s+)?(${ALL_COLOR_KEYS.map((k) =>
    k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
  ).join("|")})(?:\\s+(?:at|to)\\s+(\\d{1,3})\\s*(?:%|percent))?$`,
  "i"
);

function resolveColorSpec(rawPhrase) {
  const s = String(rawPhrase || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:the\s+color|color|a)\s+/i, "")
    .replace(/\s+(?:color|lights?|lamps?)$/i, "")
    .trim();
  if (!s) return null;
  if (Object.prototype.hasOwnProperty.call(COLOR_TEMP_PRESETS, s)) {
    const ct = COLOR_TEMP_PRESETS[s];
    return { type: "color_temp", name: ct.label, mireds: ct.mireds, kelvin: ct.kelvin };
  }
  if (Object.prototype.hasOwnProperty.call(COLOR_PRESETS, s)) {
    const c = COLOR_PRESETS[s];
    return { type: "rgb", name: c.label, rgb: c.rgb.slice() };
  }
  return null;
}

// Ordered most-specific aliases first. Generic defaults; overridden by ~/.cluster/site-config.json (voiceLights.lightTargets).
const DEFAULT_VOICE_LIGHT_TARGETS = [
  {
    id: "all_lights",
    label: "all lights",
    inherentlyLight: true,
    aliases: ["all lights", "every light", "everything", "whole house", "house lights", "the house", "all the lights"],
    z2mTargets: ["downstairs lights", "office", "stairs", "foyer light", "pantry light", "office lamp", "bedroom lights", "shed light"],
    haEntities: [],
  },
  {
    id: "downstairs_lamps",
    label: "downstairs lamps",
    inherentlyLight: true,
    aliases: ["downstairs lamps", "sitting and dining lamps", "dining and sitting lamps"],
    z2mTargets: ["sitting and dining lamps"],
    haEntities: [],
  },
  {
    id: "downstairs",
    label: "downstairs lights",
    inherentlyLight: false,
    aliases: ["downstairs", "downstairs lights", "first floor", "main floor", "all downstairs"],
    z2mTargets: ["downstairs lights", "office", "stairs", "foyer light", "pantry light", "office lamp"],
    haEntities: [],
  },
  {
    id: "upstairs",
    label: "upstairs lights",
    inherentlyLight: false,
    aliases: ["upstairs", "upstairs lights", "second floor", "all upstairs"],
    z2mTargets: ["bedroom lights", "bedroom 2 lamp"],
    haEntities: [],
  },
  {
    id: "kitchen_sink",
    label: "kitchen sink light",
    inherentlyLight: true,
    aliases: ["kitchen sink", "sink"],
    z2mTargets: ["kitchen sink light"],
    haEntities: [],
  },
  {
    id: "kitchen_island",
    label: "kitchen island lights",
    inherentlyLight: true,
    aliases: ["kitchen island", "kitchen island fan", "island"],
    z2mTargets: ["kitchen island fan"],
    haEntities: [],
  },
  {
    id: "kitchen_fan",
    label: "kitchen fan light",
    inherentlyLight: true,
    aliases: ["kitchen fan", "kitchen fan light"],
    z2mTargets: ["kitchen fan light", "kitchen island fan"],
    haEntities: [],
  },
  {
    id: "pantry",
    label: "pantry light",
    inherentlyLight: true,
    aliases: ["pantry"],
    z2mTargets: ["pantry light"],
    haEntities: ["light.pantry"],
  },
  {
    id: "kitchen",
    label: "kitchen lights",
    inherentlyLight: false,
    aliases: ["kitchen"],
    z2mTargets: ["kitchen", "pantry light"],
    haEntities: ["light.pantry"],
  },
  {
    id: "dining_room",
    label: "dining room lights",
    inherentlyLight: false,
    aliases: ["dining room", "dining"],
    z2mTargets: ["dining room lights"],
    haEntities: [],
  },
  {
    id: "buffet_lamps",
    label: "living room buffet lamps",
    inherentlyLight: true,
    aliases: ["buffet lamps", "buffet lamp", "sitting room lamps", "living room lamps"],
    z2mTargets: ["living room lamps"],
    haEntities: [],
  },
  {
    id: "sitting_room",
    label: "living room lights",
    inherentlyLight: false,
    aliases: ["sitting room", "living room", "front room", "family room"],
    z2mTargets: ["living room lights"],
    haEntities: [],
  },
  {
    id: "office_architect",
    label: "office architect lamp",
    inherentlyLight: true,
    aliases: ["architect lamp", "office architect lamp", "architect"],
    z2mTargets: ["office architect lamp"],
    haEntities: [],
  },
  {
    id: "office_lamp",
    label: "office lamp",
    inherentlyLight: true,
    aliases: ["office lamp", "desk lamp"],
    z2mTargets: ["office lamp"],
    haEntities: [],
  },
  {
    id: "office_overhead",
    label: "office overhead lights",
    inherentlyLight: true,
    aliases: ["office overhead", "office overheads"],
    z2mTargets: ["office"],
    haEntities: [],
  },
  {
    id: "office",
    label: "office lights",
    inherentlyLight: false,
    aliases: ["office", "home office"],
    z2mTargets: ["office", "office lamp"],
    haEntities: [],
  },
  {
    id: "media_room",
    label: "media room light",
    inherentlyLight: false,
    aliases: ["media room", "tv room", "movie room", "theater"],
    z2mTargets: [],
    haEntities: ["light.media_room_light"],
  },
  {
    id: "foyer",
    label: "foyer light",
    inherentlyLight: true,
    aliases: ["foyer", "entry", "entryway", "front entry", "entry way"],
    z2mTargets: ["foyer light"],
    haEntities: [],
  },
  {
    id: "stairs",
    label: "stairs lights",
    inherentlyLight: false,
    aliases: ["stairs", "staircase", "stairway", "stair", "laundry"],
    z2mTargets: ["stairs"],
    haEntities: [],
  },
  {
    id: "bedroom_lamps",
    label: "bedroom lamps",
    inherentlyLight: true,
    aliases: ["bedroom lamps", "master bedroom lamps"],
    z2mTargets: ["bedroom lights"],
    haEntities: [],
  },
  {
    id: "accent_lamp",
    label: "accent lamp",
    inherentlyLight: true,
    aliases: ["accent", "accent lamp", "hanging lamp"],
    z2mTargets: ["accent lamp"],
    haEntities: [],
  },
  {
    id: "ambient_lamps",
    label: "ambient lamps",
    inherentlyLight: true,
    aliases: ["ambient lamp", "ambient lamps"],
    z2mTargets: ["ambient lamps"],
    haEntities: [],
  },
  {
    id: "bedroom",
    label: "bedroom lights",
    inherentlyLight: false,
    aliases: ["bedroom", "master bedroom", "master", "our bedroom"],
    z2mTargets: ["bedroom lights"],
    haEntities: [],
  },
  {
    id: "bedroom_2",
    label: "bedroom 2 lamp",
    inherentlyLight: false,
    aliases: ["bedroom 2", "guest room", "bedroom 2 lamp"],
    z2mTargets: ["bedroom 2 lamp"],
    haEntities: [],
  },
  {
    id: "upstairs_bathroom",
    label: "upstairs bathroom fan light",
    inherentlyLight: false,
    aliases: ["upstairs bathroom", "bathroom fan", "bathroom"],
    z2mTargets: [],
    haEntities: ["light.bathroom_fan"],
  },
  {
    id: "shed",
    label: "shed light",
    inherentlyLight: false,
    aliases: ["shed"],
    z2mTargets: ["shed light"],
    haEntities: [],
  },
];

// Ordered most-specific aliases first. Generic defaults; overridden by ~/.cluster/site-config.json (voiceLights.lockTargets).
const DEFAULT_VOICE_LOCK_TARGETS = [
  {
    id: "all_doors",
    label: "all door locks",
    z2mTargets: ["front door lock", "back door lock", "garage door lock"],
    aliases: [
      "all doors",
      "all the doors",
      "all of the doors",
      "all door locks",
      "all the door locks",
      "all locks",
      "all the locks",
      "all of the locks",
      "all three doors",
      "all 3 doors",
      "every door",
      "every lock",
      "doors",
      "locks",
      "house",
      "house doors",
      "house locks",
      "everything",
      "all",
      "up",
    ],
  },
  {
    id: "front_door",
    label: "front door lock",
    z2mTargets: ["front door lock"],
    aliases: [
      "front door",
      "front door lock",
      "front lock",
      "front",
      "side door",
      "side door lock",
      "side lock",
      "side",
      "foyer door",
      "foyer door lock",
      "foyer lock",
      "foyer",
      "entry door",
      "entry door lock",
      "entryway door",
      "entryway door lock",
      "main door",
      "main door lock",
      "porch door",
      "side porch door",
    ],
  },
  {
    id: "back_door",
    label: "back door lock",
    z2mTargets: ["back door lock"],
    aliases: [
      "back door",
      "back door lock",
      "back lock",
      "backdoor",
      "backdoor lock",
      "back",
      "rear door",
      "rear door lock",
      "rear lock",
      "patio door",
      "patio door lock",
    ],
  },
  {
    id: "garage_door",
    label: "garage door lock",
    z2mTargets: ["garage door lock"],
    aliases: [
      "garage door",
      "garage door lock",
      "garage lock",
      "garage",
      "garage entry door",
      "garage entry door lock",
      "garage side door",
      "door to the garage",
      "door to garage",
    ],
  },
];

function getVoiceLightTargets() {
  const site = loadVoiceSiteConfig();
  const custom = site.voiceLights && Array.isArray(site.voiceLights.lightTargets) ? site.voiceLights.lightTargets : null;
  return custom && custom.length ? custom : DEFAULT_VOICE_LIGHT_TARGETS;
}

function getVoiceLockTargets() {
  const site = loadVoiceSiteConfig();
  const custom = site.voiceLights && Array.isArray(site.voiceLights.lockTargets) ? site.voiceLights.lockTargets : null;
  return custom && custom.length ? custom : DEFAULT_VOICE_LOCK_TARGETS;
}

const VOICE_LIGHT_TARGETS = getVoiceLightTargets();
const VOICE_LOCK_TARGETS = getVoiceLockTargets();

function normalizeText(raw) {
  return String(raw || "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/'s\b/gi, "s")
    .replace(/\s+/g, " ")
    .trim();
}

function splitWithSeparators(text, sepRe) {
  const src = String(text || "");
  const flags = sepRe.flags.includes("g") ? sepRe.flags : `${sepRe.flags}g`;
  const re = new RegExp(sepRe.source, flags);
  const parts = [];
  const seps = [];
  let lastIdx = 0;
  let match;
  while ((match = re.exec(src)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    parts.push(src.slice(lastIdx, match.index));
    seps.push(match[0]);
    lastIdx = match.index + match[0].length;
  }
  parts.push(src.slice(lastIdx));
  return { parts, seps };
}

function stripOuterPoliteWrappers(text) {
  let s = String(text || "").replace(/[.!?;,]+$/g, "").trim();

  let prev;
  do {
    prev = s;
    s = s
      .replace(
        /^(?:hey\s+(?:even|evan|agy|pocket\s+cloud|tom\s+riddle|riddle(?:'s)?\s+diary|riddle|diary|there)|even|evan|agy|pocket\s+cloud|tom\s+riddle|riddle(?:'s)?\s+diary|riddle|diary|hey|ok|okay|alright|yo|and|also|now|so|well|um|uh|oh|actually|please|will\s+you|can\s+you|could\s+you|would\s+you|go\s+ahead\s+and|just|i\s+want(?:ed)?\s+(?:you\s+)?to|i\s+need\s+(?:you\s+)?to|i\s+would\s+like\s+(?:you\s+)?to|i'd\s+like\s+(?:you\s+)?to|let'?s|lets)[\s,]+/i,
        ""
      )
      .trim();
  } while (s !== prev);

  do {
    prev = s;
    s = s
      .replace(/[\s,]+(?:please|right\s+now|now|for\s+me|thanks|thank\s+you)$/i, "")
      .replace(/[.!?]+$/g, "")
      .trim();
  } while (s !== prev);

  return s;
}

function stripPoliteWrappers(text) {
  let s = String(text || "").replace(/[.!?]+$/g, "").trim();

  // Collapse mid-utterance ASR punctuation (e.g. "In the media room. Light" or "stairs, like")
  // without touching decimal numbers or comma-separated multi-door/multi-room lists.
  s = s.replace(/([a-z])\s*[.;]+\s+(?=[a-z0-9])/gi, "$1 ");
  s = s.replace(/,\s+(?=(?:lights?|lamps?|overheads?|like|please|thanks|thank\s+you|on|off|to|at)\b)/gi, " ");

  return stripOuterPoliteWrappers(s);
}

function normalizeAsrHomophones(text) {
  let s = String(text || "").trim();
  if (!s) return "";

  // Foyer homophones ONLY when paired with explicit light/lamp/door/lock nouns
  s = s.replace(/\b(?:for\s+your|for\s+you|four\s+year|fire|foier)\s+(lights?|lamps?|doors?|locks?)\b/gi, "foyer $1");

  // Trailing "like" -> "light" ONLY when starting with an explicit lighting action verb
  if (/^(?:turn|switch|shut|cut|put|flip|kill|power|dim|brighten|toggle)\b/i.test(s)) {
    s = s.replace(/\blike$/i, "light");
  }

  // Whisper "garage door" mishearings
  s = s.replace(/\b(?:geratoar|garatoar|gerador|garador|garagedoor|garage\s*dore)\b/gi, "garage door");

  return s.replace(/\s+/g, " ").trim();
}

function stripLightingPhrase(phrase) {
  let s = String(phrase || "").toLowerCase().replace(/\s+/g, " ").trim();
  s = s.replace(/^(?:all\s+(?:the\s+)?|the\s+)?(?:lights?|lamps?|overheads?)\s+(?:in|for|on|at)\s+(?:the\s+)?/i, "");
  s = s.replace(/^(?:in|for|on|at)\s+(?:the\s+)?/i, "");
  s = s.replace(/^(?:all\s+(?:the\s+)?|the\s+)/i, "");
  s = s.replace(/\s+(?:lights?|lamps?|overheads?)$/i, "");
  return s.replace(/\s+/g, " ").trim();
}

function findSingleLightTarget(rawTargetPhrase) {
  const fullNorm = String(rawTargetPhrase || "")
    .toLowerCase()
    .replace(/^(?:the\s+)/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const stripped = stripLightingPhrase(rawTargetPhrase);

  for (const candidate of [fullNorm, stripped]) {
    if (!candidate) continue;
    for (const target of getVoiceLightTargets()) {
      if (target.aliases.includes(candidate)) {
        return target;
      }
    }
  }
  return null;
}

function findLightTargets(rawTargetPhrase) {
  const single = findSingleLightTarget(rawTargetPhrase);
  if (single) {
    return {
      targetId: single.id,
      label: single.label,
      inherentlyLight: Boolean(single.inherentlyLight),
      z2mTargets: single.z2mTargets.slice(),
      haEntities: single.haEntities.slice(),
      targets: [single],
    };
  }

  let working = String(rawTargetPhrase || "").trim();
  if (!working) return null;

  let sharedModifier = "";
  const prefixMatch = working.match(
    /^(?:all\s+(?:the\s+)?|the\s+)?(lights?|lamps?|overheads?)\s+(?:in|for|on|at)\s+(?:the\s+)?(.+)$/i
  );
  if (prefixMatch) {
    sharedModifier = prefixMatch[1];
    working = prefixMatch[2].trim();
  } else {
    working = working.replace(/^(?:in|for|on|at)\s+(?:the\s+)?/i, "").trim();
  }

  const { parts, seps } = splitWithSeparators(working, /\s*(?:,\s*and\s+|,\s*|\s+and\s+|\s*&\s*)/i);
  if (parts.length < 2 || parts.length > MAX_MULTI_TARGETS + 2) return null;
  if (parts.some((p) => !p.trim())) return null;

  const n = parts.length;
  const memo = new Map();

  const resolveSpan = (i, j) => {
    let span = parts[i].trim();
    for (let k = i; k < j; k += 1) {
      const joiner = /(?:and|&)/i.test(seps[k]) ? " and " : ", ";
      span += `${joiner}${parts[k + 1].trim()}`;
    }
    if (sharedModifier && !LIGHTING_WORD_RE.test(span)) {
      const withMod = findSingleLightTarget(`${span} ${sharedModifier}`);
      if (withMod) return withMod;
    }
    return findSingleLightTarget(span);
  };

  const solve = (i) => {
    if (i === n) return [];
    if (memo.has(i)) return memo.get(i);
    let best = null;
    const maxJ = Math.min(n - 1, i + 2);
    for (let j = maxJ; j >= i; j -= 1) {
      const target = resolveSpan(i, j);
      if (!target) continue;
      const rest = solve(j + 1);
      if (!rest) continue;
      const cand = [target, ...rest];
      if (!best || cand.length < best.length) {
        best = cand;
      }
    }
    memo.set(i, best);
    return best;
  };

  const rawMatched = solve(0);
  if (!rawMatched || !rawMatched.length) return null;

  const matchedTargets = [];
  const seenIds = new Set();
  for (const t of rawMatched) {
    if (!seenIds.has(t.id)) {
      seenIds.add(t.id);
      matchedTargets.push(t);
    }
  }
  if (matchedTargets.length > MAX_MULTI_TARGETS) return null;

  const z2mTargets = [];
  const seenZ2m = new Set();
  const haEntities = [];
  const seenHa = new Set();
  for (const t of matchedTargets) {
    for (const z of t.z2mTargets || []) {
      if (!seenZ2m.has(z)) {
        seenZ2m.add(z);
        z2mTargets.push(z);
      }
    }
    for (const h of t.haEntities || []) {
      if (!seenHa.has(h)) {
        seenHa.add(h);
        haEntities.push(h);
      }
    }
  }
  if (!z2mTargets.length && !haEntities.length) return null;

  if (matchedTargets.length === 1) {
    return {
      targetId: matchedTargets[0].id,
      label: matchedTargets[0].label,
      inherentlyLight: Boolean(matchedTargets[0].inherentlyLight),
      z2mTargets,
      haEntities,
      targets: matchedTargets,
    };
  }

  return {
    targetId: "multi_lights",
    label: matchedTargets.map((t) => t.label).join(" + "),
    inherentlyLight: matchedTargets.every((t) => Boolean(t.inherentlyLight)),
    z2mTargets,
    haEntities,
    targets: matchedTargets,
  };
}

function findSingleLockTarget(phrase) {
  const norm = String(phrase || "")
    .toLowerCase()
    .replace(/^(?:the|my|our)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!norm) return null;

  for (const target of getVoiceLockTargets()) {
    if (target.aliases.includes(norm)) {
      return target;
    }
  }

  const singular = norm.replace(/\b(doors|locks)$/i, (m) => m.slice(0, -1));
  if (singular !== norm) {
    for (const target of getVoiceLockTargets()) {
      if (target.id === "all_doors") continue;
      if (target.aliases.includes(singular)) {
        return target;
      }
    }
  }
  return null;
}

function findLockTargets(rawTargetPhrase) {
  const single = findSingleLockTarget(rawTargetPhrase);
  if (single) {
    return {
      targetId: single.id,
      label: single.label,
      z2mTargets: single.z2mTargets.slice(),
    };
  }

  const parts = String(rawTargetPhrase || "")
    .split(/\s*(?:,\s*and\s+|,\s*|\s+and\s+|\s*&\s*)/i)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2 || parts.length > 3) return null;

  const matchedTargets = [];
  const seenIds = new Set();
  for (const part of parts) {
    const t = findSingleLockTarget(part);
    if (!t) return null;
    if (!seenIds.has(t.id)) {
      seenIds.add(t.id);
      matchedTargets.push(t);
    }
  }

  const z2mTargets = [];
  const seenZ2m = new Set();
  for (const t of matchedTargets) {
    for (const z of t.z2mTargets) {
      if (!seenZ2m.has(z)) {
        seenZ2m.add(z);
        z2mTargets.push(z);
      }
    }
  }
  if (!z2mTargets.length) return null;

  if (matchedTargets.length === 1) {
    return {
      targetId: matchedTargets[0].id,
      label: matchedTargets[0].label,
      z2mTargets,
    };
  }

  return {
    targetId: "multi_doors",
    label: matchedTargets.map((t) => t.label).join(" + "),
    z2mTargets,
  };
}

function validateVoiceCommandScope(rawText, { maxChars, maxWords }) {
  const normalized = normalizeText(rawText);
  if (!normalized || normalized.length > maxChars) return null;

  const words = normalized.split(/\s+/);
  if (words.length > maxWords) return null;

  if (normalized.includes("?") && !POLITE_QUESTION_PREFIX_RE.test(normalized)) {
    return null;
  }

  if (buildProtectedRe().test(normalized) || COMPLEX_RE.test(normalized) || DELAY_RE.test(normalized)) {
    return null;
  }

  return normalized;
}

function preprocessVoiceCommandText(rawText) {
  const normalized = validateVoiceCommandScope(rawText, {
    maxChars: MAX_SINGLE_CHARS,
    maxWords: MAX_SINGLE_WORDS,
  });
  if (!normalized) return null;
  const cleaned = normalizeAsrHomophones(stripPoliteWrappers(normalized));
  return cleaned || null;
}

function preprocessCompoundText(rawText) {
  const normalized = validateVoiceCommandScope(rawText, {
    maxChars: MAX_COMPOUND_CHARS,
    maxWords: MAX_COMPOUND_WORDS,
  });
  if (!normalized) return null;
  const outer = stripOuterPoliteWrappers(normalized);
  return outer || null;
}

/**
 * Parse a spoken transcript into a deterministic door-lock command.
 * Returns null if the transcript is not a safe, unambiguous lock/unlock command.
 * @param {string} rawText
 * @returns {object|null}
 */
function parseVoiceLockCommand(rawText) {
  const cleaned = preprocessVoiceCommandText(rawText);
  if (!cleaned) return null;
  if (LIGHTING_WORD_RE.test(cleaned)) return null;

  let actionState = null;
  let rawTarget = null;

  if (/^locks?\s+up$/i.test(cleaned)) {
    actionState = "LOCK";
    rawTarget = "all doors";
  } else {
    let m = cleaned.match(/^(locks?|unlocks?)\s+(?:up\s+)?(?:the\s+|my\s+|our\s+)?(.+)$/i);
    if (m) {
      actionState = /^unlock/i.test(m[1]) ? "UNLOCK" : "LOCK";
      rawTarget = m[2];
    } else if ((m = cleaned.match(/^(?:deadbolt|bolt|secure)\s+(?:the\s+|my\s+|our\s+)?(.+)$/i))) {
      actionState = "LOCK";
      rawTarget = m[1];
    } else if ((m = cleaned.match(/^unbolt\s+(?:the\s+|my\s+|our\s+)?(.+)$/i))) {
      actionState = "UNLOCK";
      rawTarget = m[1];
    } else if (
      (m = cleaned.match(
        /^(?:walk|walks|rock|rocks)\s+(?:up\s+)?(?:the\s+|my\s+|our\s+)?(house|all\s+(?:the\s+)?(?:doors|locks)|doors|locks|(?:front(?:\s+side)?|side|back|rear|garage|foyer|entry|main)\s+door(?:\s+lock)?|up)$/i
      ))
    ) {
      // Strictly LOCK only for walk/walks/rock/rocks ASR mishearings on explicit door/house targets
      actionState = "LOCK";
      rawTarget = /^up$/i.test(m[1]) ? "all doors" : m[1];
    }
  }

  if (!actionState || !rawTarget) return null;

  const matched = findLockTargets(rawTarget);
  if (!matched) return null;

  return {
    kind: "lock",
    targetId: matched.targetId,
    label: matched.label,
    state: actionState,
    brightness: null,
    color: null,
    colorTemp: null,
    colorTempKelvin: null,
    colorTempLabel: null,
    z2mTargets: matched.z2mTargets,
    haEntities: [],
    cleanedText: cleaned,
  };
}

/**
 * Parse a spoken transcript into a deterministic lighting or door-lock command.
 * Returns null if the transcript is not a safe, unambiguous smart-home fast-path command.
 * @param {string} rawText
 * @returns {object|null}
 */
function parseSingleLightCommand(rawText) {
  const cleaned = preprocessVoiceCommandText(rawText);
  if (!cleaned) return null;

  let actionState = null;
  let brightness = null;
  let color = null;
  let colorTemp = null;
  let colorTempKelvin = null;
  let colorTempLabel = null;
  let rawTarget = null;
  let requiresLightWordOrInherentlyLight = true;

  const applyPct = (pctStr) => {
    const pct = parseInt(pctStr, 10);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return false;
    if (pct === 0) {
      actionState = "OFF";
      brightness = null;
    } else {
      actionState = "ON";
      brightness = Math.max(1, Math.min(254, Math.round(pct * 2.54)));
    }
    return true;
  };

  const applyColorCandidate = (candidateTarget, candidateColor, pctStr) => {
    const spec = resolveColorSpec(candidateColor);
    if (!spec) return "no_match";
    if (!findLightTargets(candidateTarget)) return "no_match";
    if (pctStr !== undefined && pctStr !== null && pctStr !== "") {
      if (!applyPct(pctStr)) return "invalid";
    } else {
      actionState = "ON";
    }
    rawTarget = candidateTarget;
    requiresLightWordOrInherentlyLight = false;
    if (actionState === "ON") {
      if (spec.type === "rgb") {
        color = { name: spec.name, rgb: spec.rgb };
      } else if (spec.type === "color_temp") {
        colorTemp = spec.mireds;
        colorTempKelvin = spec.kelvin;
        colorTempLabel = spec.name;
      }
    }
    return "matched";
  };

  // 1. Brightness presets (verb or verb-less "to")
  let m = cleaned.match(
    /^(?:set|put|make|change)\s+(?:the\s+)?(.+?)\s+(?:to\s+)?(night\s*mode|low|dim|medium|half|full|max|high|bright)$/i
  );
  if (!m) {
    m = cleaned.match(/^(?:the\s+)?(.+?)\s+to\s+(night\s*mode|low|dim|medium|half|full|max|high|bright)$/i);
  }
  if (m) {
    const presetKey = m[2].toLowerCase().replace(/\s+/g, " ").trim();
    const val = BRIGHTNESS_PRESETS[presetKey];
    if (!val) return null;
    rawTarget = m[1];
    actionState = "ON";
    brightness = val;
    requiresLightWordOrInherentlyLight = false;
  }

  // 2. Color / color-temperature control (explicit preposition, verb-less "to", then direct verb+target+color)
  if (!rawTarget) {
    const colorPatterns = [
      /^(?:set|turn|make|change|put|switch)\s+(?:the\s+)?(.+?)\s+(?:to|on|into)\s+(?:(?:the\s+)?color\s+)?([a-z]+(?:\s+[a-z]+)?)(?:\s+(?:at|to)\s+(\d{1,3})\s*(?:%|percent))?$/i,
      /^(?:the\s+)?(.+?)\s+to\s+(?:(?:the\s+)?color\s+)?([a-z]+(?:\s+[a-z]+)?)(?:\s+(?:at|to)\s+(\d{1,3})\s*(?:%|percent))?$/i,
      DIRECT_COLOR_RE,
    ];
    for (const pat of colorPatterns) {
      const cm = cleaned.match(pat);
      if (!cm) continue;
      const status = applyColorCandidate(cm[1], cm[2], cm[3]);
      if (status === "invalid") return null;
      if (status === "matched") break;
    }
  }

  // 3. Brightness percentage (verb, verb-less "to/at", or verb-less "<target> lights <pct>%")
  if (!rawTarget) {
    m = cleaned.match(
      /^(?:set|dim|brighten|turn|put|make|change|adjust)\s+(?:on\s+)?(?:the\s+)?(.+?)\s+(?:(?:to|at)\s+)?(\d{1,3})\s*(?:%|percent)$/i
    );
    if (!m) {
      m = cleaned.match(/^(?:the\s+)?(.+?)\s+(?:to|at)\s+(\d{1,3})\s*(?:%|percent)$/i);
    }
    if (!m) {
      const lm = cleaned.match(/^(?:the\s+)?(.+?)\s+(lights?|lamps?|overheads?)\s+(\d{1,3})\s*(?:%|percent)$/i);
      if (lm) {
        m = [lm[0], `${lm[1]} ${lm[2]}`, lm[3]];
      }
    }
    if (m) {
      if (!applyPct(m[2])) return null;
      rawTarget = m[1];
      requiresLightWordOrInherentlyLight = false;
    }
  }

  // 4. Dim / brighten / clipped "In the <room> light"
  if (!rawTarget) {
    m = cleaned.match(/^dim\s+(?:the\s+)?(.+)$/i);
    if (m) {
      rawTarget = m[1];
      actionState = "ON";
      brightness = BRIGHTNESS_PRESETS.dim;
      requiresLightWordOrInherentlyLight = false;
    }
  }

  if (!rawTarget) {
    m = cleaned.match(/^(?:in|din|tim)\s+(?:the\s+)?(.+?)\s+(lights?|lamps?|overheads?)$/i);
    if (m) {
      rawTarget = `${m[1]} ${m[2]}`;
      actionState = "ON";
      brightness = BRIGHTNESS_PRESETS.dim;
      requiresLightWordOrInherentlyLight = false;
    }
  }

  if (!rawTarget) {
    m = cleaned.match(/^(?:brighten|max)\s+(?:the\s+)?(.+)$/i);
    if (m) {
      rawTarget = m[1];
      actionState = "ON";
      brightness = BRIGHTNESS_PRESETS.bright;
      requiresLightWordOrInherentlyLight = false;
    }
  }

  // 5. On / Off / Toggle commands
  if (!rawTarget) {
    m = cleaned.match(/^(?:turn|switch|shut|cut|put|flip|kill|power)\s+(on|off)\s+(?:the\s+)?(.+)$/i);
    if (m) {
      actionState = m[1].toUpperCase();
      rawTarget = m[2];
    }
  }

  if (!rawTarget) {
    m = cleaned.match(/^(?:turn|switch|shut|cut|put|flip|kill|power)\s+(?:the\s+)?(.+?)\s+(on|off)$/i);
    if (m) {
      rawTarget = m[1];
      actionState = m[2].toUpperCase();
    }
  }

  if (!rawTarget) {
    m = cleaned.match(/^(?:the\s+)?(lights?|lamps?)\s+(on|off)\s+(?:in\s+(?:the\s+)?|for\s+(?:the\s+)?|on\s+(?:the\s+)?)?(.+)$/i);
    if (m) {
      actionState = m[2].toUpperCase();
      rawTarget = `${m[1]} in ${m[3]}`;
    }
  }

  if (!rawTarget) {
    m = cleaned.match(/^(?:the\s+)?(.+?)\s+(lights?|lamps?|overheads?)\s+(on|off)$/i);
    if (m) {
      rawTarget = `${m[1]} ${m[2]}`;
      actionState = m[3].toUpperCase();
    }
  }

  if (!rawTarget) {
    m = cleaned.match(/^toggle\s+(?:the\s+)?(.+)$/i);
    if (m) {
      rawTarget = m[1];
      actionState = "TOGGLE";
    }
  }

  // Verb-less leading "on|off <target>": strictly require explicit light/lamp/overhead word
  if (!rawTarget) {
    m = cleaned.match(/^(on|off)\s+(?:the\s+)?(.+)$/i);
    if (m && LIGHTING_WORD_RE.test(cleaned)) {
      actionState = m[1].toUpperCase();
      rawTarget = m[2];
    }
  }

  if (!rawTarget || !actionState) return null;

  const target = findLightTargets(rawTarget);
  if (!target) return null;

  if (requiresLightWordOrInherentlyLight && !LIGHTING_WORD_RE.test(cleaned) && !target.inherentlyLight) {
    return null;
  }

  return {
    kind: "light",
    targetId: target.targetId,
    label: target.label,
    state: actionState,
    brightness: typeof brightness === "number" ? brightness : null,
    color,
    colorTemp,
    colorTempKelvin,
    colorTempLabel,
    z2mTargets: target.z2mTargets.slice(),
    haEntities: target.haEntities.slice(),
    cleanedText: cleaned,
  };
}

function parseSingleVoiceCommand(rawText) {
  return parseVoiceLockCommand(rawText) || parseSingleLightCommand(rawText);
}

function parseCompoundSegment(segmentText) {
  const seg = String(segmentText || "").trim();
  if (!seg) return null;

  const single = parseSingleVoiceCommand(seg);
  if (single) return [single];

  const { parts, seps } = splitWithSeparators(seg, /\s*(?:,\s*and\s+|,\s+|\s+and\s+|\s*&\s*)/i);
  if (parts.length < 2 || parts.length > 12) return null;
  if (parts.some((p) => !p.trim())) return null;

  const n = parts.length;
  const memo = new Map();

  const buildChunk = (i, j) => {
    let chunk = parts[i].trim();
    for (let k = i; k < j; k += 1) {
      chunk += `${seps[k]}${parts[k + 1].trim()}`;
    }
    return chunk;
  };

  const solve = (i) => {
    if (i === n) return [];
    if (memo.has(i)) return memo.get(i);
    let best = null;
    const maxJ = Math.min(n - 1, i + 7);
    for (let j = maxJ; j >= i; j -= 1) {
      const cmd = parseSingleVoiceCommand(buildChunk(i, j));
      if (!cmd) continue;
      const rest = solve(j + 1);
      if (!rest) continue;
      const cand = [cmd, ...rest];
      if (cand.length > MAX_COMPOUND_ACTIONS) continue;
      if (!best || cand.length < best.length) {
        best = cand;
      }
    }
    memo.set(i, best);
    return best;
  };

  const res = solve(0);
  return res && res.length ? res : null;
}

const BROAD_LIGHT_GROUP_IDS = new Set(["all_lights", "downstairs", "upstairs"]);

function shouldRunSequentially(actions, usedThen) {
  if (usedThen) return true;
  const lightActions = actions.filter((a) => a.kind === "light");
  if (lightActions.length >= 2 && lightActions.some((a) => BROAD_LIGHT_GROUP_IDS.has(a.targetId))) {
    return true;
  }
  const seenZ2m = new Set();
  const seenHa = new Set();
  for (const a of actions) {
    for (const z of a.z2mTargets || []) {
      if (seenZ2m.has(z)) return true;
      seenZ2m.add(z);
    }
    for (const h of a.haEntities || []) {
      if (seenHa.has(h)) return true;
      seenHa.add(h);
    }
  }
  return false;
}

/**
 * Parse a multi-action compound spoken transcript into deterministic sub-actions.
 * Requires ALL segments to parse cleanly; any unknown/unsafe segment aborts the entire chain.
 * @param {string} rawText
 * @returns {object|null}
 */
function parseCompoundVoiceCommand(rawText) {
  const outer = preprocessCompoundText(rawText);
  if (!outer) return null;

  const usedThen = /\b(?:and\s+then|then)\b/i.test(outer);
  const hardSplit = splitWithSeparators(
    outer,
    /(?:\s*[.;]+\s+|\s*(?:,\s*)?\band\s+then[\s,]+|\s*(?:,\s*)?\bthen[\s,]+|\s*(?:,\s*)?\band\s+also[\s,]+|\s*(?:,\s*)?\balso[\s,]+|\s*(?:,\s*)?\bplus[\s,]+)/i
  );
  const segments = hardSplit.parts;
  if (segments.some((s) => !s.trim())) return null;

  const actions = [];
  for (const seg of segments) {
    const parsed = parseCompoundSegment(seg);
    if (!parsed) return null;
    for (const act of parsed) {
      actions.push(act);
      if (actions.length > MAX_COMPOUND_ACTIONS) return null;
    }
  }

  if (actions.length < 2 || actions.length > MAX_COMPOUND_ACTIONS) return null;

  const z2mTargets = [];
  const seenZ2m = new Set();
  const haEntities = [];
  const seenHa = new Set();
  for (const act of actions) {
    for (const z of act.z2mTargets || []) {
      if (!seenZ2m.has(z)) {
        seenZ2m.add(z);
        z2mTargets.push(z);
      }
    }
    for (const h of act.haEntities || []) {
      if (!seenHa.has(h)) {
        seenHa.add(h);
        haEntities.push(h);
      }
    }
  }

  return {
    kind: "compound",
    targetId: "compound",
    label: actions.map((a) => a.label).join(" + "),
    state: "COMPOUND",
    brightness: null,
    color: null,
    colorTemp: null,
    colorTempKelvin: null,
    colorTempLabel: null,
    z2mTargets,
    haEntities,
    actions,
    sequential: shouldRunSequentially(actions, usedThen),
    cleanedText: outer,
  };
}

/**
 * Parse a spoken transcript into a deterministic lighting, door-lock, or compound command.
 * Returns null if the transcript is not a safe, unambiguous smart-home fast-path command.
 * @param {string} rawText
 * @returns {object|null}
 */
function parseVoiceLightCommand(rawText) {
  return parseSingleVoiceCommand(rawText) || parseCompoundVoiceCommand(rawText);
}

/**
 * Execute a parsed voice lighting command against Home Hub Z2M & HA endpoints in parallel.
 * @param {object} cmd
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
function formatSpokenSummary(cmd, details = []) {
  const label = String((cmd && cmd.label) || "device").trim();
  const state = String((cmd && cmd.state) || "").toUpperCase();
  const detailText = details.length ? ` (${details.join(", ")})` : "";
  if (cmd && cmd.kind === "lock") {
    if (state === "LOCK") return `Locked the ${label}.`;
    if (state === "UNLOCK") return `Unlocked the ${label}.`;
  }
  if (state === "OFF") return `Turned off the ${label}.`;
  if (state === "TOGGLE") return `Toggled the ${label}.`;
  if (state === "ON") {
    if (details.length === 1 && /^\d+%$/.test(details[0])) {
      return `Set the ${label} to ${details[0]}.`;
    }
    return `Turned on the ${label}${detailText}.`;
  }
  return `Updated the ${label}${detailText}.`;
}

async function executeSingleVoiceCommand(
  cmd,
  {
    baseUrl = "http://127.0.0.1:8080/home-hub",
    token = "",
    fetchImpl = global.fetch,
    timeoutMs = 4000,
  } = {}
) {
  const startedAt = Date.now();
  if (!cmd || typeof cmd !== "object") {
    return { ok: false, durationMs: 0, error: "Invalid voice lighting command" };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, durationMs: 0, error: "fetch is not available" };
  }

  const root = String(baseUrl || "http://127.0.0.1:8080/home-hub").replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json" };
  if (token) headers["X-Cluster-Token"] = token;

  const z2mPayload = { state: cmd.state };
  if (cmd.state === "ON") {
    if (typeof cmd.brightness === "number") {
      z2mPayload.brightness = cmd.brightness;
    }
    if (cmd.color && Array.isArray(cmd.color.rgb)) {
      z2mPayload.color = {
        r: cmd.color.rgb[0],
        g: cmd.color.rgb[1],
        b: cmd.color.rgb[2],
      };
    } else if (typeof cmd.colorTemp === "number") {
      z2mPayload.color_temp = cmd.colorTemp;
    }
  }

  const tasks = [];

  for (const target of cmd.z2mTargets || []) {
    tasks.push(
      (async () => {
        try {
          const res = await fetchImpl(`${root}/api/z2m/control`, {
            method: "POST",
            headers,
            body: JSON.stringify({ target, payload: z2mPayload }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          const data = await res.json().catch(() => ({}));
          const ok = res.ok && data.ok !== false;
          return {
            kind: "z2m",
            target,
            status: res.status,
            ok,
            data,
            error: ok ? null : data.error || `HTTP ${res.status}`,
          };
        } catch (err) {
          return {
            kind: "z2m",
            target,
            status: 0,
            ok: false,
            error: err && err.message ? err.message : String(err),
          };
        }
      })()
    );
  }

  const haEntities = Array.isArray(cmd.haEntities) ? cmd.haEntities.filter(Boolean) : [];
  if (haEntities.length > 0) {
    const service =
      cmd.state === "OFF" ? "turn_off" : cmd.state === "TOGGLE" ? "toggle" : "turn_on";
    const data = { entity_id: haEntities };
    if (service === "turn_on") {
      if (typeof cmd.brightness === "number") {
        data.brightness = cmd.brightness;
      }
      if (cmd.color && Array.isArray(cmd.color.rgb)) {
        data.rgb_color = cmd.color.rgb.slice();
      } else if (typeof cmd.colorTempKelvin === "number") {
        data.color_temp_kelvin = cmd.colorTempKelvin;
      }
    }
    tasks.push(
      (async () => {
        try {
          const res = await fetchImpl(`${root}/api/ha/service`, {
            method: "POST",
            headers,
            body: JSON.stringify({ domain: "light", service, data }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          const body = await res.json().catch(() => ({}));
          const ok = res.ok && body.ok !== false;
          return {
            kind: "ha",
            target: haEntities,
            service,
            status: res.status,
            ok,
            data: body,
            error: ok ? null : body.error || `HTTP ${res.status}`,
          };
        } catch (err) {
          return {
            kind: "ha",
            target: haEntities,
            service,
            status: 0,
            ok: false,
            error: err && err.message ? err.message : String(err),
          };
        }
      })()
    );
  }

  const results = await Promise.all(tasks);
  const durationMs = Date.now() - startedAt;
  const failures = results.filter((r) => !r.ok);
  const ok = results.length > 0 && failures.length === 0;
  const details = [];
  if (cmd.state === "ON") {
    if (cmd.color && cmd.color.name) details.push(cmd.color.name);
    else if (cmd.colorTempLabel) details.push(cmd.colorTempLabel);
    if (typeof cmd.brightness === "number") details.push(`${Math.round((cmd.brightness / 254) * 100)}%`);
  }
  const detailNote = details.length > 0 ? ` (${details.join(", ")})` : "";
  const summary = `${cmd.label} -> ${cmd.state}${detailNote}`;
  const spokenSummary = formatSpokenSummary(cmd, details);

  return {
    ok,
    durationMs,
    summary,
    spokenSummary,
    intent: {
      kind: cmd.kind || "light",
      targetId: cmd.targetId,
      label: cmd.label,
      state: cmd.state,
      brightness: cmd.brightness,
      color: cmd.color || null,
      colorTemp: cmd.colorTemp ?? null,
      colorTempKelvin: cmd.colorTempKelvin ?? null,
      colorTempLabel: cmd.colorTempLabel || null,
      z2mCount: (cmd.z2mTargets || []).length,
      haCount: haEntities.length,
    },
    results,
    ...(ok ? {} : { error: failures.map((f) => f.error).filter(Boolean).join("; ") || "No targets executed" }),
  };
}

/**
 * Execute a parsed voice lighting, door-lock, or compound command against Home Hub Z2M & HA endpoints.
 * @param {object} cmd
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
async function executeVoiceLightCommand(cmd, opts = {}) {
  if (!cmd || typeof cmd !== "object") {
    return { ok: false, durationMs: 0, error: "Invalid voice lighting command" };
  }
  if (cmd.kind === "compound" && Array.isArray(cmd.actions) && cmd.actions.length > 0) {
    const startedAt = Date.now();
    const subResults = [];
    if (cmd.sequential) {
      for (const act of cmd.actions) {
        subResults.push(await executeSingleVoiceCommand(act, opts));
      }
    } else {
      const parallel = await Promise.all(cmd.actions.map((act) => executeSingleVoiceCommand(act, opts)));
      subResults.push(...parallel);
    }
    const durationMs = Date.now() - startedAt;
    const ok = subResults.length > 0 && subResults.every((r) => r.ok);
    const errors = subResults.map((r) => r.error).filter(Boolean);
    return {
      ok,
      durationMs,
      summary: subResults.map((r) => r.summary).filter(Boolean).join("; "),
      spokenSummary: subResults.map((r) => r.spokenSummary || r.summary).filter(Boolean).join(" "),
      intent: {
        kind: "compound",
        targetId: "compound",
        label: cmd.label,
        state: "COMPOUND",
        brightness: null,
        color: null,
        colorTemp: null,
        colorTempKelvin: null,
        colorTempLabel: null,
        sequential: Boolean(cmd.sequential),
        actions: subResults.map((r) => r.intent).filter(Boolean),
        z2mCount: (cmd.z2mTargets || []).length,
        haCount: (cmd.haEntities || []).length,
      },
      results: subResults.flatMap((r) => r.results || []),
      ...(ok ? {} : { error: errors.join("; ") || "Compound action failed" }),
    };
  }
  return executeSingleVoiceCommand(cmd, opts);
}

module.exports = {
  parseVoiceLightCommand,
  parseVoiceLockCommand,
  parseCompoundVoiceCommand,
  parseVoiceCommand: parseVoiceLightCommand,
  executeVoiceLightCommand,
  executeVoiceCommand: executeVoiceLightCommand,
  VOICE_LIGHT_TARGETS,
  VOICE_LOCK_TARGETS,
  COLOR_PRESETS,
  COLOR_TEMP_PRESETS,
  resolveColorSpec,
  getVoiceLightTargets,
  getVoiceLockTargets,
  buildProtectedRe,
  PROTECTED_RE,
};
