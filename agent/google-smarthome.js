"use strict";

/**
 * Google Smart Home Cloud-to-Cloud fulfillment bridge (Lights Only).
 *
 * Dynamically exposes the curated `voiceLights.lightTargets` from
 * `~/.cluster/site-config.json` (via `voice-lights.js`), resolves capabilities
 * and live state from Home Hub's `/api/overview`, and executes commands through
 * `voiceLights.executeVoiceLightCommand` while strictly excluding door locks
 * and critical infrastructure plugs.
 */

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const voiceLights = require("./voice-lights");

const DEVICE_ID_PREFIX = "pc-light:";
const BUILTIN_CRITICAL_RE = /\b(cluster[\s_-]?power|freezer[\s_-]?power|ev[\s_-]?charger|workstation[\s_-]?power|office[\s_-]?power)\b/i;
const HOUSE_WIDE_TARGET_IDS = new Set(["all_lights", "downstairs_lamps"]);
const OMIT_NICKNAMES = new Set(["everything", "the house", "all"]);
const BRIGHTNESS_WEIGHT_STEP_PCT = 15;
const MIN_TEMP_K = 2000;
const MAX_TEMP_K = 6500;
const OVERVIEW_CACHE_TTL_MS = 5000;
const OVERVIEW_STALE_FALLBACK_MS = 10 * 60 * 1000;
const overviewCache = new Map();

function clearOverviewCache() {
  overviewCache.clear();
}

function loadSmartHomeSiteConfig() {
  try {
    return require("../shared/app-kit/site-config").loadSiteConfig();
  } catch {
    const raw = process.env.POCKET_CLOUD_SITE_CONFIG;
    if (raw === "none" || raw === "0") return {};
    const p = raw
      ? path.resolve(raw)
      : path.join(process.env.HOME || os.homedir() || "/tmp", ".cluster", "site-config.json");
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {}
    return {};
  }
}

function normKey(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function slugKey(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function titleCaseLabel(label) {
  const words = String(label || "").trim().split(/\s+/).filter(Boolean);
  return words
    .map((w) => {
      if (/[A-Z]/.test(w.slice(0, 1))) return w;
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(" ");
}

function collectCriticalMatchers(siteConfig) {
  const list = [];
  const raw = siteConfig && siteConfig.houseProfile && siteConfig.houseProfile.criticalDevices;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (Array.isArray(item) && item[0]) {
        list.push(normKey(item[0]));
      } else if (typeof item === "string" && item.trim()) {
        list.push(normKey(item));
      } else if (item && typeof item === "object") {
        if (item.id) list.push(normKey(item.id));
        if (item.name) list.push(normKey(item.name));
        if (item.entityId) list.push(normKey(item.entityId));
        if (Array.isArray(item.aliases)) {
          for (const a of item.aliases) {
            if (a) list.push(normKey(a));
          }
        }
      }
    }
  }
  return list.filter(Boolean);
}

function isCriticalTargetName(name, siteConfig = loadSmartHomeSiteConfig()) {
  const clean = normKey(name);
  if (!clean) return false;
  if (BUILTIN_CRITICAL_RE.test(clean)) return true;
  const matchers = collectCriticalMatchers(siteConfig);
  for (const m of matchers) {
    if (clean === m || clean.includes(m)) return true;
  }
  return false;
}

function toGoogleDeviceId(targetId) {
  return `${DEVICE_ID_PREFIX}${String(targetId || "").trim()}`;
}

function fromGoogleDeviceId(deviceId) {
  const s = String(deviceId || "").trim();
  if (!s.startsWith(DEVICE_ID_PREFIX)) return null;
  return s.slice(DEVICE_ID_PREFIX.length) || null;
}

function getSafeLightTargets(siteConfig = loadSmartHomeSiteConfig()) {
  const rawTargets = voiceLights.getVoiceLightTargets() || [];
  const safe = [];
  for (const t of rawTargets) {
    if (!t || !t.id) continue;
    if (t.googleExclude === true) continue;
    if (isCriticalTargetName(t.id, siteConfig) || isCriticalTargetName(t.label, siteConfig)) continue;
    const z2mTargets = (Array.isArray(t.z2mTargets) ? t.z2mTargets : [])
      .map((x) => String(x || ""))
      .filter((x) => x.trim() && !isCriticalTargetName(x, siteConfig));
    const haEntities = (Array.isArray(t.haEntities) ? t.haEntities : [])
      .map((x) => String(x || "").trim())
      .filter((x) => x && !isCriticalTargetName(x, siteConfig));
    if (z2mTargets.length === 0 && haEntities.length === 0) continue;
    safe.push({
      ...t,
      z2mTargets,
      haEntities,
    });
  }
  return safe;
}

function buildOverviewIndexes(overview) {
  const z2mDevicesByName = new Map();
  const z2mGroupsByName = new Map();
  const haLightsById = new Map();

  if (!overview || typeof overview !== "object") {
    return { z2mDevicesByName, z2mGroupsByName, haLightsById, hasOverview: false };
  }

  const z2mDevices = (overview.zigbee && Array.isArray(overview.zigbee.devices) ? overview.zigbee.devices : []) || [];
  for (const dev of z2mDevices) {
    if (!dev || !dev.name) continue;
    z2mDevicesByName.set(normKey(dev.name), dev);
  }

  const z2mGroups = (overview.zigbee && Array.isArray(overview.zigbee.groups) ? overview.zigbee.groups : []) || [];
  for (const grp of z2mGroups) {
    const name = grp && (grp.friendlyName || grp.name);
    if (!name) continue;
    z2mGroupsByName.set(normKey(name), grp);
  }

  const haLights =
    (overview.homeAssistant &&
      overview.homeAssistant.sections &&
      Array.isArray(overview.homeAssistant.sections.lights) &&
      overview.homeAssistant.sections.lights) ||
    [];
  for (const ent of haLights) {
    if (!ent || !ent.entityId) continue;
    haLightsById.set(String(ent.entityId).trim().toLowerCase(), ent);
  }

  const hasOverview = z2mDevices.length > 0 || z2mGroups.length > 0 || haLights.length > 0;
  return { z2mDevicesByName, z2mGroupsByName, haLightsById, hasOverview };
}

function collectBackingEntities(target, indexes) {
  const z2mGroups = [];
  const z2mDevices = [];
  const haLights = [];
  const seenDev = new Set();
  const seenGrp = new Set();
  const seenHa = new Set();

  for (const rawName of target.z2mTargets || []) {
    const key = normKey(rawName);
    if (!key) continue;
    const grp = indexes.z2mGroupsByName.get(key);
    if (grp) {
      const gk = normKey(grp.friendlyName || grp.name);
      if (!seenGrp.has(gk)) {
        seenGrp.add(gk);
        z2mGroups.push(grp);
      }
      for (const mName of Array.isArray(grp.members) ? grp.members : []) {
        const mk = normKey(mName);
        const memberDev = indexes.z2mDevicesByName.get(mk);
        if (memberDev && !seenDev.has(mk)) {
          seenDev.add(mk);
          z2mDevices.push(memberDev);
        }
      }
      continue;
    }
    const dev = indexes.z2mDevicesByName.get(key);
    if (dev && !seenDev.has(key)) {
      seenDev.add(key);
      z2mDevices.push(dev);
    }
  }

  for (const rawEid of target.haEntities || []) {
    const ek = String(rawEid || "").trim().toLowerCase();
    if (!ek || seenHa.has(ek)) continue;
    const ent = indexes.haLightsById.get(ek);
    if (ent) {
      seenHa.add(ek);
      haLights.push(ent);
    }
  }

  return { z2mGroups, z2mDevices, haLights };
}

function isFloorOrHouseWideTarget(target, siteConfig) {
  if (!target) return false;
  if (HOUSE_WIDE_TARGET_IDS.has(target.id)) return true;
  const floors = (siteConfig && siteConfig.houseProfile && Array.isArray(siteConfig.houseProfile.floors))
    ? siteConfig.houseProfile.floors
    : [];
  const tid = normKey(target.id);
  for (const fl of floors) {
    if (!fl) continue;
    if (fl.id && normKey(fl.id) === tid) return true;
    if (fl.name && normKey(fl.name) === tid) return true;
  }
  return false;
}

function formatRoomNameById(roomId, rooms) {
  const clean = slugKey(roomId);
  if (!clean || clean === "utility" || clean === "unknown") return null;
  const match = rooms.find((r) => r && slugKey(r.id) === clean);
  if (match && match.name) return String(match.name).trim();
  return titleCaseLabel(String(roomId).replace(/[_-]+/g, " "));
}

function resolveRoomHint(target, siteConfig, indexes) {
  if (typeof target.roomHint === "string" && target.roomHint.trim()) {
    return target.roomHint.trim();
  }
  if (isFloorOrHouseWideTarget(target, siteConfig)) return null;

  const rooms = (siteConfig && siteConfig.houseProfile && Array.isArray(siteConfig.houseProfile.rooms))
    ? siteConfig.houseProfile.rooms
    : [];

  const candidatePhrases = [
    target.id,
    target.label,
    ...(Array.isArray(target.aliases) ? target.aliases : []),
  ]
    .map((x) => normKey(x))
    .filter(Boolean);

  for (const r of rooms) {
    if (!r || !r.name) continue;
    const roomKeys = new Set([
      normKey(r.id),
      slugKey(r.id),
      normKey(r.name),
      ...((Array.isArray(r.aliases) ? r.aliases : []).map((a) => normKey(a))),
    ]);
    for (const p of candidatePhrases) {
      if (roomKeys.has(p) || roomKeys.has(slugKey(p))) {
        return String(r.name).trim();
      }
    }
  }

  // Fallback: inspect live devices/entities in overview
  if (indexes && indexes.hasOverview) {
    const backing = collectBackingEntities(target, indexes);
    for (const dev of backing.z2mDevices) {
      const rName = formatRoomNameById(dev.roomId, rooms);
      if (rName) return rName;
    }
    for (const ent of backing.haLights) {
      const byAreaId = formatRoomNameById(ent.areaId, rooms);
      if (byAreaId) return byAreaId;
      if (ent.areaName && String(ent.areaName).trim()) {
        return titleCaseLabel(String(ent.areaName).trim());
      }
    }
  }

  // Fallback: match target.id prefix against room IDs (e.g. kitchen_sink -> Kitchen)
  const targetSlug = slugKey(target.id);
  if (targetSlug) {
    const sortedRooms = rooms
      .filter((r) => r && r.id && r.name)
      .slice()
      .sort((a, b) => slugKey(b.id).length - slugKey(a.id).length);
    for (const r of sortedRooms) {
      const rSlug = slugKey(r.id);
      if (rSlug && (targetSlug === rSlug || targetSlug.startsWith(`${rSlug}_`))) {
        return String(r.name).trim();
      }
    }
  }

  return null;
}

function buildDeviceNames(target, usedNicknames) {
  const displayName =
    typeof target.googleName === "string" && target.googleName.trim()
      ? target.googleName.trim()
      : titleCaseLabel(target.label || target.id);
  const hasExplicitNicknames = Array.isArray(target.googleNicknames) && target.googleNicknames.length > 0;
  const candidates = hasExplicitNicknames
    ? target.googleNicknames
    : [target.label, ...(Array.isArray(target.aliases) ? target.aliases : [])];
  const nicknames = [];
  const localSeen = new Set();

  for (const raw of candidates) {
    const clean = String(raw || "").trim().replace(/\s+/g, " ");
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (!hasExplicitNicknames && OMIT_NICKNAMES.has(lower)) continue;
    if (localSeen.has(lower) || usedNicknames.has(lower)) continue;
    localSeen.add(lower);
    usedNicknames.add(lower);
    nicknames.push(clean);
    if (nicknames.length >= 8) break;
  }

  if (nicknames.length === 0) {
    nicknames.push(displayName);
  }

  return {
    defaultNames: [`Pocket Cloud ${displayName}`],
    name: displayName,
    nicknames,
  };
}

function haHasColorModes(ent, modeList) {
  const modes = ent && ent.attributes && Array.isArray(ent.attributes.supported_color_modes)
    ? ent.attributes.supported_color_modes.map((m) => String(m || "").toLowerCase())
    : [];
  return modes.some((m) => modeList.includes(m));
}

function resolveTargetCapabilities(target, indexes) {
  if (!indexes || !indexes.hasOverview) {
    return {
      traits: [
        "action.devices.traits.OnOff",
        "action.devices.traits.Brightness",
        "action.devices.traits.ColorSetting",
      ],
      attributes: {
        colorTemperatureRange: {
          temperatureMinK: MIN_TEMP_K,
          temperatureMaxK: MAX_TEMP_K,
        },
      },
      hasBrightness: true,
      hasColorTemp: true,
      hasRgb: false,
    };
  }

  const backing = collectBackingEntities(target, indexes);
  let hasBrightness = false;
  let hasColorTemp = false;
  let hasRgb = false;

  for (const dev of backing.z2mDevices) {
    const cap = (dev && dev.capabilities) || {};
    const st = (dev && dev.state) || {};
    if (cap.hasColor) {
      hasRgb = true;
      hasColorTemp = true;
      hasBrightness = true;
    }
    if (cap.hasColorTemp || typeof st.color_temp === "number") {
      hasColorTemp = true;
      hasBrightness = true;
    }
    if (cap.hasBrightness || typeof st.brightness === "number") {
      hasBrightness = true;
    }
  }

  for (const grp of backing.z2mGroups) {
    const st = (grp && grp.state) || {};
    if (typeof st.brightness === "number") hasBrightness = true;
    if (typeof st.color_temp === "number") {
      hasColorTemp = true;
      hasBrightness = true;
    }
    if (st.color && typeof st.color === "object") {
      hasRgb = true;
      hasColorTemp = true;
      hasBrightness = true;
    }
  }

  for (const ent of backing.haLights) {
    const attrs = (ent && ent.attributes) || {};
    if (haHasColorModes(ent, ["rgb", "rgbw", "rgbww", "hs", "xy"])) {
      hasRgb = true;
      hasColorTemp = true;
      hasBrightness = true;
    }
    if (haHasColorModes(ent, ["color_temp"]) || typeof attrs.color_temp_kelvin === "number") {
      hasColorTemp = true;
      hasBrightness = true;
    }
    if (haHasColorModes(ent, ["brightness"]) || typeof attrs.brightness === "number") {
      hasBrightness = true;
    }
  }

  // Fallback if target wasn't matched in live overview (e.g. partial overview): assume dimmable
  if (backing.z2mDevices.length === 0 && backing.z2mGroups.length === 0 && backing.haLights.length === 0) {
    hasBrightness = true;
  }

  const traits = ["action.devices.traits.OnOff"];
  const attributes = {};
  if (hasBrightness) {
    traits.push("action.devices.traits.Brightness");
  }
  if (hasColorTemp || hasRgb) {
    traits.push("action.devices.traits.ColorSetting");
    if (hasRgb) {
      attributes.colorModel = "rgb";
    }
    if (hasColorTemp) {
      attributes.colorTemperatureRange = {
        temperatureMinK: MIN_TEMP_K,
        temperatureMaxK: MAX_TEMP_K,
      };
    }
  }

  return { traits, attributes, hasBrightness, hasColorTemp, hasRgb };
}

function miredsToKelvin(mireds) {
  const n = Number(mireds);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(MIN_TEMP_K, Math.min(MAX_TEMP_K, Math.round(1000000 / n)));
}

function rgbArrayToInt(rgb) {
  if (!Array.isArray(rgb) || rgb.length < 3) return null;
  const r = Math.max(0, Math.min(255, Math.round(Number(rgb[0]) || 0)));
  const g = Math.max(0, Math.min(255, Math.round(Number(rgb[1]) || 0)));
  const b = Math.max(0, Math.min(255, Math.round(Number(rgb[2]) || 0)));
  return (r << 16) + (g << 8) + b;
}

function intToRgbArray(rgbInt) {
  const n = Math.max(0, Math.min(0xffffff, Math.round(Number(rgbInt) || 0)));
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function briToPct(bri) {
  const n = Number(bri);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(1, Math.min(100, Math.round((n / 254) * 100)));
}

function pctToBri(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(1, Math.min(254, Math.round((Math.min(100, n) / 100) * 254)));
}

function computeTargetLiveState(target, indexes, caps) {
  if (!indexes || !indexes.hasOverview) {
    return {
      status: "SUCCESS",
      online: true,
      on: false,
      ...(caps.hasBrightness ? { brightness: 0 } : {}),
    };
  }

  const backing = collectBackingEntities(target, indexes);
  let onlineCount = 0;
  let totalCount = 0;
  let anyOn = false;
  const briPcts = [];
  let spectrumRgb = null;
  let temperatureK = null;

  const inspectState = (isOnline, isOn, briVal, ctKelvin, rgbArr) => {
    totalCount += 1;
    if (!isOnline) return;
    onlineCount += 1;
    if (isOn) {
      anyOn = true;
      if (typeof briVal === "number" && Number.isFinite(briVal)) {
        const p = briToPct(briVal);
        if (p > 0) briPcts.push(p);
      }
      if (spectrumRgb === null && rgbArr) {
        spectrumRgb = rgbArrayToInt(rgbArr);
      }
      if (temperatureK === null && typeof ctKelvin === "number" && Number.isFinite(ctKelvin)) {
        temperatureK = Math.max(MIN_TEMP_K, Math.min(MAX_TEMP_K, Math.round(ctKelvin)));
      }
    }
  };

  for (const grp of backing.z2mGroups) {
    const st = (grp && grp.state) || {};
    const isOnline = grp.availability !== "offline";
    const isOn = String(st.state || "").toUpperCase() === "ON";
    const rgbArr = st.color && typeof st.color.r === "number" ? [st.color.r, st.color.g, st.color.b] : null;
    const ctK = typeof st.color_temp === "number" ? miredsToKelvin(st.color_temp) : null;
    inspectState(isOnline, isOn, st.brightness, ctK, rgbArr);
  }

  for (const dev of backing.z2mDevices) {
    const st = (dev && dev.state) || {};
    const isOnline = dev.availability !== "offline";
    const isOn = String(st.state || "").toUpperCase() === "ON";
    const rgbArr = st.color && typeof st.color.r === "number" ? [st.color.r, st.color.g, st.color.b] : null;
    const ctK = typeof st.color_temp === "number" ? miredsToKelvin(st.color_temp) : null;
    inspectState(isOnline, isOn, st.brightness, ctK, rgbArr);
  }

  for (const ent of backing.haLights) {
    const stStr = String(ent.state || "").toLowerCase();
    const isOnline = stStr !== "unavailable" && stStr !== "unknown";
    const isOn = stStr === "on";
    const attrs = (ent && ent.attributes) || {};
    const rgbArr = Array.isArray(attrs.rgb_color) && attrs.rgb_color.length >= 3 ? attrs.rgb_color : null;
    const ctK =
      typeof attrs.color_temp_kelvin === "number"
        ? attrs.color_temp_kelvin
        : typeof attrs.color_temp === "number"
          ? miredsToKelvin(attrs.color_temp)
          : null;
    inspectState(isOnline, isOn, attrs.brightness, ctK, rgbArr);
  }

  const online = totalCount === 0 ? true : onlineCount > 0;
  const out = {
    status: "SUCCESS",
    online,
    on: online ? anyOn : false,
  };
  if (caps.hasBrightness) {
    out.brightness = anyOn ? (briPcts.length ? Math.round(briPcts.reduce((a, b) => a + b, 0) / briPcts.length) : 100) : 0;
  }
  if ((caps.hasColorTemp || caps.hasRgb) && anyOn) {
    if (spectrumRgb !== null && caps.hasRgb) {
      out.color = { spectrumRgb };
    } else if (temperatureK !== null && caps.hasColorTemp) {
      out.color = { temperatureK };
    }
  }
  return out;
}

async function fetchHomeHubOverview({
  homeHubBaseUrl = "http://127.0.0.1:8080/home-hub",
  clusterToken = "",
  fetchImpl = global.fetch,
  timeoutMs = 5000,
  disableOverviewCache = false,
} = {}) {
  const root = String(homeHubBaseUrl || "http://127.0.0.1:8080/home-hub").replace(/\/+$/, "");
  const now = Date.now();
  const cached = !disableOverviewCache ? overviewCache.get(root) : null;
  if (cached && now - cached.atMs <= OVERVIEW_CACHE_TTL_MS) {
    return cached.data;
  }

  if (typeof fetchImpl !== "function") {
    return cached && now - cached.atMs <= OVERVIEW_STALE_FALLBACK_MS ? cached.data : null;
  }

  const headers = { "Accept-Encoding": "gzip" };
  if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
  try {
    const res = await fetchImpl(`${root}/api/overview`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return cached && now - cached.atMs <= OVERVIEW_STALE_FALLBACK_MS ? cached.data : null;
    }
    const data = await res.json().catch(() => null);
    if (data && typeof data === "object") {
      if (!disableOverviewCache) {
        overviewCache.set(root, { data, atMs: Date.now() });
      }
      return data;
    }
    return cached && now - cached.atMs <= OVERVIEW_STALE_FALLBACK_MS ? cached.data : null;
  } catch {
    return cached && now - cached.atMs <= OVERVIEW_STALE_FALLBACK_MS ? cached.data : null;
  }
}

function dedupeTargetsForBatch(targets) {
  const z2mSeen = new Set();
  const z2mTargets = [];
  const haSeen = new Set();
  const haEntities = [];

  for (const t of targets) {
    for (const rawZ of t.z2mTargets || []) {
      const key = normKey(rawZ);
      if (!key || z2mSeen.has(key)) continue;
      z2mSeen.add(key);
      z2mTargets.push(rawZ);
    }
    for (const rawH of t.haEntities || []) {
      const clean = String(rawH || "").trim();
      const key = clean.toLowerCase();
      if (!key || haSeen.has(key)) continue;
      haSeen.add(key);
      haEntities.push(clean);
    }
  }

  return { z2mTargets, haEntities };
}

/**
 * Handle Google Smart Home `action.devices.SYNC` intent.
 */
async function handleSync(requestId, opts = {}) {
  const siteConfig = opts.siteConfig || loadSmartHomeSiteConfig();
  const overview = opts.overview !== undefined ? opts.overview : await fetchHomeHubOverview(opts);
  const indexes = buildOverviewIndexes(overview);
  const targets = getSafeLightTargets(siteConfig);
  const usedNicknames = new Set();
  const agentUserId = String(opts.agentUserId || "pocket-cloud-home").trim() || "pocket-cloud-home";

  const devices = targets.map((t) => {
    const caps = resolveTargetCapabilities(t, indexes);
    const roomHint = resolveRoomHint(t, siteConfig, indexes);
    const dev = {
      id: toGoogleDeviceId(t.id),
      type: "action.devices.types.LIGHT",
      traits: caps.traits,
      name: buildDeviceNames(t, usedNicknames),
      willReportState: Boolean(opts.willReportState),
      deviceInfo: {
        manufacturer: "Pocket Cloud",
        model: "Voice Lights Bridge",
        hwVersion: "1.0",
        swVersion: "1.0",
      },
    };
    if (roomHint) {
      dev.roomHint = roomHint;
    }
    if (caps.attributes && Object.keys(caps.attributes).length > 0) {
      dev.attributes = caps.attributes;
    }
    return dev;
  });

  return {
    requestId,
    payload: {
      agentUserId,
      devices,
    },
  };
}

/**
 * Handle Google Smart Home `action.devices.QUERY` intent.
 */
async function handleQuery(requestId, payload = {}, opts = {}) {
  const siteConfig = opts.siteConfig || loadSmartHomeSiteConfig();
  const overview = opts.overview !== undefined ? opts.overview : await fetchHomeHubOverview(opts);
  const indexes = buildOverviewIndexes(overview);
  const targets = getSafeLightTargets(siteConfig);
  const byId = new Map(targets.map((t) => [toGoogleDeviceId(t.id), t]));
  const reqDevices = Array.isArray(payload.devices) ? payload.devices : [];
  const devicesOut = {};

  for (const item of reqDevices) {
    const devId = String((item && item.id) || "").trim();
    if (!devId) continue;
    const target = byId.get(devId);
    if (!target) {
      devicesOut[devId] = {
        status: "ERROR",
        errorCode: "deviceNotFound",
      };
      continue;
    }
    const caps = resolveTargetCapabilities(target, indexes);
    devicesOut[devId] = computeTargetLiveState(target, indexes, caps);
  }

  return {
    requestId,
    payload: {
      devices: devicesOut,
    },
  };
}

/**
 * Handle Google Smart Home `action.devices.EXECUTE` intent.
 */
async function handleExecute(requestId, payload = {}, opts = {}) {
  const siteConfig = opts.siteConfig || loadSmartHomeSiteConfig();
  const targets = getSafeLightTargets(siteConfig);
  const byId = new Map(targets.map((t) => [toGoogleDeviceId(t.id), t]));
  const commandsIn = Array.isArray(payload.commands) ? payload.commands : [];
  const commandsOut = [];
  const executeFn = opts.executeVoiceLightCommand || voiceLights.executeVoiceLightCommand;

  let cachedOverview = opts.overview;
  const ensureOverview = async () => {
    if (cachedOverview === undefined) {
      cachedOverview = await fetchHomeHubOverview(opts);
    }
    return cachedOverview;
  };

  for (const cmdGroup of commandsIn) {
    const reqDevices = Array.isArray(cmdGroup && cmdGroup.devices) ? cmdGroup.devices : [];
    const executions = Array.isArray(cmdGroup && cmdGroup.execution) ? cmdGroup.execution : [];

    const validTargets = [];
    const validIds = [];
    const unknownIds = [];

    for (const d of reqDevices) {
      const devId = String((d && d.id) || "").trim();
      if (!devId) continue;
      const t = byId.get(devId);
      if (t) {
        validTargets.push(t);
        validIds.push(devId);
      } else {
        unknownIds.push(devId);
      }
    }

    if (unknownIds.length > 0) {
      commandsOut.push({
        ids: unknownIds,
        status: "ERROR",
        errorCode: "deviceNotFound",
      });
    }

    if (validTargets.length === 0) continue;

    const { z2mTargets, haEntities } = dedupeTargetsForBatch(validTargets);
    const batchLabel = validTargets.map((t) => t.label || t.id).join(" + ");

    for (const exec of executions) {
      const commandName = String((exec && exec.command) || "").trim();
      const params = (exec && exec.params && typeof exec.params === "object") ? exec.params : {};
      let syntheticCmd = null;
      let reportedState = null;

      if (commandName === "action.devices.commands.OnOff") {
        const on = Boolean(params.on);
        syntheticCmd = {
          kind: "light",
          targetId: validTargets.map((t) => t.id).join(","),
          label: batchLabel,
          state: on ? "ON" : "OFF",
          z2mTargets,
          haEntities,
        };
        reportedState = { online: true, on };
      } else if (commandName === "action.devices.commands.BrightnessAbsolute") {
        const pct = Math.max(0, Math.min(100, Math.round(Number(params.brightness) || 0)));
        const on = pct > 0;
        syntheticCmd = {
          kind: "light",
          targetId: validTargets.map((t) => t.id).join(","),
          label: batchLabel,
          state: on ? "ON" : "OFF",
          ...(on ? { brightness: pctToBri(pct) } : {}),
          z2mTargets,
          haEntities,
        };
        reportedState = { online: true, on, brightness: pct };
      } else if (commandName === "action.devices.commands.BrightnessRelative") {
        const ov = await ensureOverview();
        const indexes = buildOverviewIndexes(ov);
        const curPcts = validTargets.map((t) => {
          const st = computeTargetLiveState(t, indexes, { hasBrightness: true, hasColorTemp: false, hasRgb: false });
          return typeof st.brightness === "number" ? st.brightness : 50;
        });
        const basePct = curPcts.length
          ? Math.round(curPcts.reduce((a, b) => a + b, 0) / curPcts.length)
          : 50;
        const delta =
          typeof params.brightnessRelativePercent === "number"
            ? Math.round(params.brightnessRelativePercent)
            : Math.round((Number(params.brightnessRelativeWeight) || 0) * BRIGHTNESS_WEIGHT_STEP_PCT);
        const nextPct = Math.max(0, Math.min(100, basePct + delta));
        const on = nextPct > 0;
        syntheticCmd = {
          kind: "light",
          targetId: validTargets.map((t) => t.id).join(","),
          label: batchLabel,
          state: on ? "ON" : "OFF",
          ...(on ? { brightness: pctToBri(nextPct) } : {}),
          z2mTargets,
          haEntities,
        };
        reportedState = { online: true, on, brightness: nextPct };
      } else if (commandName === "action.devices.commands.ColorAbsolute") {
        const colorParam = (params.color && typeof params.color === "object") ? params.color : {};
        if (typeof colorParam.temperature === "number" && Number.isFinite(colorParam.temperature)) {
          const kelvin = Math.max(MIN_TEMP_K, Math.min(MAX_TEMP_K, Math.round(colorParam.temperature)));
          const mireds = Math.round(1000000 / kelvin);
          syntheticCmd = {
            kind: "light",
            targetId: validTargets.map((t) => t.id).join(","),
            label: batchLabel,
            state: "ON",
            colorTemp: mireds,
            colorTempKelvin: kelvin,
            colorTempLabel: `${kelvin}K`,
            z2mTargets,
            haEntities,
          };
          reportedState = { online: true, on: true, color: { temperatureK: kelvin } };
        } else if (typeof colorParam.spectrumRGB === "number" && Number.isFinite(colorParam.spectrumRGB)) {
          const rgbInt = Math.max(0, Math.min(0xffffff, Math.round(colorParam.spectrumRGB)));
          const rgb = intToRgbArray(rgbInt);
          syntheticCmd = {
            kind: "light",
            targetId: validTargets.map((t) => t.id).join(","),
            label: batchLabel,
            state: "ON",
            color: { name: "rgb", rgb },
            z2mTargets,
            haEntities,
          };
          reportedState = { online: true, on: true, color: { spectrumRgb: rgbInt } };
        } else {
          commandsOut.push({
            ids: validIds,
            status: "ERROR",
            errorCode: "notSupported",
          });
          continue;
        }
      } else {
        commandsOut.push({
          ids: validIds,
          status: "ERROR",
          errorCode: "functionNotSupported",
        });
        continue;
      }

      const execRes = await executeFn(syntheticCmd, {
        baseUrl: opts.homeHubBaseUrl || "http://127.0.0.1:8080/home-hub",
        token: opts.clusterToken || "",
        fetchImpl: opts.fetchImpl || global.fetch,
        timeoutMs: opts.timeoutMs || 4500,
      });

      const subResults = Array.isArray(execRes && execRes.results) ? execRes.results : [];
      const anyOk = Boolean((execRes && execRes.ok) || subResults.some((r) => r && r.ok));
      if (!anyOk) {
        commandsOut.push({
          ids: validIds,
          status: "ERROR",
          errorCode: "deviceOffline",
        });
      } else {
        commandsOut.push({
          ids: validIds,
          status: "SUCCESS",
          states: reportedState,
        });
      }
    }
  }

  return {
    requestId,
    payload: {
      commands: commandsOut,
    },
  };
}

/**
 * Dispatch a Google Smart Home Cloud-to-Cloud fulfillment request.
 * @param {object} body
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
async function handleFulfillment(body, opts = {}) {
  const requestId = String((body && body.requestId) || "");
  const inputs = Array.isArray(body && body.inputs) ? body.inputs : [];
  const first = inputs[0] || {};
  const intent = String(first.intent || "").trim();
  const payload = first.payload && typeof first.payload === "object" ? first.payload : {};

  if (intent === "action.devices.SYNC") {
    return handleSync(requestId, opts);
  }
  if (intent === "action.devices.QUERY") {
    return handleQuery(requestId, payload, opts);
  }
  if (intent === "action.devices.EXECUTE") {
    return handleExecute(requestId, payload, opts);
  }
  if (intent === "action.devices.DISCONNECT") {
    return {};
  }

  return {
    requestId,
    payload: {
      errorCode: "notSupported",
      debugString: `Unsupported intent '${intent || "unknown"}'`,
    },
  };
}

/**
 * Build a HomeGraph `reportStateAndNotification` device states map from Home Hub overview.
 * Returns `{ hasOverview: false, deviceCount: 0, states: {} }` when overview is unavailable
 * so callers never push bogus all-off states to Google Home Graph.
 */
function buildReportStatePayload({ siteConfig, overview } = {}) {
  const cfg = siteConfig || loadSmartHomeSiteConfig();
  const indexes = buildOverviewIndexes(overview);
  if (!indexes.hasOverview) {
    return { hasOverview: false, deviceCount: 0, states: {} };
  }
  const targets = getSafeLightTargets(cfg);
  const states = {};
  for (const t of targets) {
    const caps = resolveTargetCapabilities(t, indexes);
    const live = computeTargetLiveState(t, indexes, caps);
    const entry = {
      online: Boolean(live.online),
      on: Boolean(live.on),
    };
    if (typeof live.brightness === "number") {
      entry.brightness = live.brightness;
    }
    if (live.color && typeof live.color === "object") {
      entry.color = live.color;
    }
    states[toGoogleDeviceId(t.id)] = entry;
  }
  return {
    hasOverview: true,
    deviceCount: Object.keys(states).length,
    states,
  };
}

/**
 * Deterministic SHA-256 fingerprint over curated Google Home light targets.
 * Changes whenever targets are added, removed, renamed, re-aliased, or re-mapped.
 */
function computeTargetsFingerprint(siteConfig = loadSmartHomeSiteConfig()) {
  const targets = getSafeLightTargets(siteConfig)
    .slice()
    .sort((a, b) => String(a.id || "").localeCompare(String(b.id || "")));
  const canonical = targets.map((t) => ({
    id: String(t.id || ""),
    name: typeof t.googleName === "string" && t.googleName.trim() ? t.googleName.trim() : String(t.label || ""),
    nicknames: Array.isArray(t.googleNicknames) && t.googleNicknames.length > 0
      ? t.googleNicknames.map((x) => String(x || "").trim())
      : (Array.isArray(t.aliases) ? t.aliases.map((x) => String(x || "").trim()) : []),
    roomHint: typeof t.roomHint === "string" ? t.roomHint.trim() : "",
    z2mTargets: (Array.isArray(t.z2mTargets) ? t.z2mTargets : []).map((x) => String(x || "")).sort(),
    haEntities: (Array.isArray(t.haEntities) ? t.haEntities : []).map((x) => String(x || "").trim().toLowerCase()).sort(),
  }));
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

module.exports = {
  DEVICE_ID_PREFIX,
  toGoogleDeviceId,
  fromGoogleDeviceId,
  isCriticalTargetName,
  getSafeLightTargets,
  resolveRoomHint,
  resolveTargetCapabilities,
  clearOverviewCache,
  buildReportStatePayload,
  computeTargetsFingerprint,
  handleSync,
  handleQuery,
  handleExecute,
  handleFulfillment,
};
