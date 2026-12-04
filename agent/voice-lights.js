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
  /\b(why|what|how|when|where|which|who|check|status|report|list|code|commit|deploy|git|test|fix|file|build|script|add|update|create|explain|tell\s+me|and\s+then|after|schedule|timer|remind|regex|fast[\s-]?path)\b/i;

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

function stripPoliteWrappers(text) {
  let s = text.replace(/[.!?]+$/g, "").trim();

  let prev;
  do {
    prev = s;
    s = s
      .replace(
        /^(?:hey|ok|okay|alright|yo|please|can\s+you|could\s+you|would\s+you|go\s+ahead\s+and|just|i\s+want(?:ed)?\s+(?:you\s+)?to|i\s+need\s+(?:you\s+)?to|i\s+would\s+like\s+(?:you\s+)?to|i'd\s+like\s+(?:you\s+)?to|let'?s|lets)[\s,]+/i,
        ""
      )
      .trim();
  } while (s !== prev);

  do {
    prev = s;
    s = s
      .replace(/[\s,]+(?:please|right\s+now|now|for\s+me)$/i, "")
      .replace(/[.!?]+$/g, "")
      .trim();
  } while (s !== prev);

  return s;
}

function stripLightingPhrase(phrase) {
  let s = String(phrase || "").toLowerCase().replace(/\s+/g, " ").trim();
  s = s.replace(/^(?:all\s+(?:the\s+)?|the\s+)?(?:lights?|lamps?|overheads?)\s+(?:in|for|on|at)\s+(?:the\s+)?/i, "");
  s = s.replace(/^(?:in|for|on|at)\s+(?:the\s+)?/i, "");
  s = s.replace(/^(?:all\s+(?:the\s+)?|the\s+)/i, "");
  s = s.replace(/\s+(?:lights?|lamps?|overheads?)$/i, "");
  return s.replace(/\s+/g, " ").trim();
}

function findLightTarget(rawTargetPhrase) {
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

function preprocessVoiceCommandText(rawText) {
  const normalized = normalizeText(rawText);
  if (!normalized || normalized.length > 110) return null;

  const words = normalized.split(/\s+/);
  if (words.length > 14) return null;

  if (normalized.includes("?") && !POLITE_QUESTION_PREFIX_RE.test(normalized)) {
    return null;
  }

  if (buildProtectedRe().test(normalized) || COMPLEX_RE.test(normalized) || DELAY_RE.test(normalized)) {
    return null;
  }

  const cleaned = stripPoliteWrappers(normalized);
  return cleaned || null;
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

  if (/^lock\s+up$/i.test(cleaned)) {
    actionState = "LOCK";
    rawTarget = "all doors";
  } else {
    let m = cleaned.match(/^(lock|unlock)\s+(?:up\s+)?(?:the\s+|my\s+|our\s+)?(.+)$/i);
    if (m) {
      actionState = m[1].toUpperCase();
      rawTarget = m[2];
    } else if ((m = cleaned.match(/^(?:deadbolt|bolt|secure)\s+(?:the\s+|my\s+|our\s+)?(.+)$/i))) {
      actionState = "LOCK";
      rawTarget = m[1];
    } else if ((m = cleaned.match(/^unbolt\s+(?:the\s+|my\s+|our\s+)?(.+)$/i))) {
      actionState = "UNLOCK";
      rawTarget = m[1];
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
function parseVoiceLightCommand(rawText) {
  const lockCmd = parseVoiceLockCommand(rawText);
  if (lockCmd) return lockCmd;

  const cleaned = preprocessVoiceCommandText(rawText);
  if (!cleaned) return null;

  let actionState = null;
  let brightness = null;
  let rawTarget = null;
  let requiresLightWordOrInherentlyLight = true;

  let m = cleaned.match(/^(?:set|dim|brighten|turn)\s+(?:the\s+)?(.+?)\s+(?:to|at)\s+(\d{1,3})\s*(?:%|percent)$/i);
  if (m) {
    const pct = parseInt(m[2], 10);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
    rawTarget = m[1];
    requiresLightWordOrInherentlyLight = false;
    if (pct === 0) {
      actionState = "OFF";
    } else {
      actionState = "ON";
      brightness = Math.max(1, Math.min(254, Math.round(pct * 2.54)));
    }
  }

  if (!rawTarget) {
    m = cleaned.match(/^(?:set|put)\s+(?:the\s+)?(.+?)\s+(?:to\s+)?(night\s*mode|low|dim|medium|half|full|max|high|bright)$/i);
    if (m) {
      const presetKey = m[2].toLowerCase().replace(/\s+/g, " ").trim();
      const val = BRIGHTNESS_PRESETS[presetKey];
      if (!val) return null;
      rawTarget = m[1];
      actionState = "ON";
      brightness = val;
      requiresLightWordOrInherentlyLight = false;
    }
  }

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
    m = cleaned.match(/^(?:brighten|max)\s+(?:the\s+)?(.+)$/i);
    if (m) {
      rawTarget = m[1];
      actionState = "ON";
      brightness = BRIGHTNESS_PRESETS.bright;
      requiresLightWordOrInherentlyLight = false;
    }
  }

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

  if (!rawTarget || !actionState) return null;

  const target = findLightTarget(rawTarget);
  if (!target) return null;

  if (requiresLightWordOrInherentlyLight && !LIGHTING_WORD_RE.test(cleaned) && !target.inherentlyLight) {
    return null;
  }

  return {
    kind: "light",
    targetId: target.id,
    label: target.label,
    state: actionState,
    brightness: typeof brightness === "number" ? brightness : null,
    z2mTargets: target.z2mTargets.slice(),
    haEntities: target.haEntities.slice(),
    cleanedText: cleaned,
  };
}

/**
 * Execute a parsed voice lighting command against Home Hub Z2M & HA endpoints in parallel.
 * @param {object} cmd
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
async function executeVoiceLightCommand(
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
  if (typeof cmd.brightness === "number" && cmd.state === "ON") {
    z2mPayload.brightness = cmd.brightness;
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
    if (typeof cmd.brightness === "number" && service === "turn_on") {
      data.brightness = cmd.brightness;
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
  const brightnessNote =
    typeof cmd.brightness === "number" && cmd.state === "ON"
      ? ` (${Math.round((cmd.brightness / 254) * 100)}%)`
      : "";
  const summary = `${cmd.label} -> ${cmd.state}${brightnessNote}`;

  return {
    ok,
    durationMs,
    summary,
    intent: {
      kind: cmd.kind || "light",
      targetId: cmd.targetId,
      label: cmd.label,
      state: cmd.state,
      brightness: cmd.brightness,
      z2mCount: (cmd.z2mTargets || []).length,
      haCount: haEntities.length,
    },
    results,
    ...(ok ? {} : { error: failures.map((f) => f.error).filter(Boolean).join("; ") || "No targets executed" }),
  };
}

module.exports = {
  parseVoiceLightCommand,
  parseVoiceLockCommand,
  parseVoiceCommand: parseVoiceLightCommand,
  executeVoiceLightCommand,
  executeVoiceCommand: executeVoiceLightCommand,
  VOICE_LIGHT_TARGETS,
  VOICE_LOCK_TARGETS,
  getVoiceLightTargets,
  getVoiceLockTargets,
  buildProtectedRe,
  PROTECTED_RE,
};
