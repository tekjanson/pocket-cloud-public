"use strict";

const fs = require("fs");
const path = require("path");

const DEFAULT_GROUPS = Object.freeze([
  { id: "smart-home", name: "Smart Home", collapsed: false },
  { id: "media-casting", name: "Media & Casting", collapsed: false },
  { id: "ai-voice", name: "AI & Voice", collapsed: false },
  { id: "work-web", name: "Work & Web", collapsed: false },
  { id: "displays-maker", name: "Displays & Maker", collapsed: false },
  { id: "infrastructure", name: "Infrastructure", collapsed: true },
]);

const MAX_RECENT_EVENTS = 60;
const MAX_GROUPS = 20;
const MAX_PINNED_APPS = 12;
const MAX_HIDDEN_APPS = 100;
const HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_PROXY_COOLDOWN_MS = 5 * 60 * 1000;

function normalizeAppKey(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "")
    .slice(0, 80);
}

function sanitizeGroupId(raw, fallback = "group") {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return /^[a-z0-9][a-z0-9-]{0,39}$/.test(cleaned) ? cleaned : fallback;
}

function sanitizeGroupName(raw, fallback = "Group") {
  const s = String(raw == null ? "" : raw).trim().slice(0, 40);
  return s || fallback;
}

function inferDefaultGroupId(app) {
  if (app && typeof app === "object" && app.system) return "infrastructure";
  const rawName = typeof app === "string" ? app : (app && (app.containerName || app.name)) || "";
  const n = String(rawName).trim().toLowerCase();
  if (!n) return "infrastructure";

  if (
    n === "home-hub" ||
    n === "homeassistant" ||
    n === "frigate" ||
    n === "zigbee2mqtt" ||
    n === "node-red" ||
    n === "mqtt-profiler" ||
    n.includes("home") ||
    n.includes("zigbee") ||
    n.includes("frigate") ||
    n.includes("node-red") ||
    n.includes("sensor")
  ) {
    return "smart-home";
  }

  if (
    n === "media-caster" ||
    n === "sound-caster" ||
    n === "disc-caster" ||
    n === "game-caster" ||
    n === "kodi" ||
    n === "steam" ||
    n.includes("media") ||
    n.includes("disc") ||
    n.includes("sound") ||
    n.includes("game") ||
    n.includes("kodi") ||
    n.includes("plex") ||
    n.includes("jellyfin") ||
    n.includes("steam")
  ) {
    return "media-casting";
  }

  if (
    n === "pocket-call" ||
    n === "vision-lab" ||
    n === "knowledge-graph" ||
    n === "riddles-diary" ||
    n === "ollama" ||
    n === "whisper" ||
    n === "tts" ||
    n === "kokoro" ||
    n === "piper" ||
    n.includes("ollama") ||
    n.includes("whisper") ||
    n.includes("tts") ||
    n.includes("vision") ||
    n.includes("diary") ||
    n.includes("call") ||
    n.includes("graph")
  ) {
    return "ai-voice";
  }

  if (
    n === "waymark" ||
    n === "work-timeline" ||
    n === "site-pulse" ||
    n.includes("waymark") ||
    n.includes("timeline") ||
    n.includes("pulse") ||
    n.includes("blog") ||
    n.includes("notes") ||
    n.includes("docs")
  ) {
    return "work-web";
  }

  if (
    n === "paper-caster" ||
    n === "even-caster" ||
    n === "cad-studio" ||
    n === "esp-flasher" ||
    n === "swift_irons" ||
    n === "swift-irons" ||
    n.includes("paper") ||
    n.includes("even") ||
    n.includes("cad") ||
    n.includes("esp") ||
    n.includes("flash") ||
    n.includes("print")
  ) {
    return "displays-maker";
  }

  return "infrastructure";
}

function emptyHourBuckets() {
  return new Array(24).fill(0);
}

function sanitizeHourBuckets(raw) {
  const out = emptyHourBuckets();
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i < 24; i += 1) {
    const v = Number(raw[i]);
    out[i] = Number.isFinite(v) && v > 0 ? Math.min(1000000, Math.floor(v)) : 0;
  }
  return out;
}

function sanitizeRecentEvents(raw) {
  if (!Array.isArray(raw)) return [];
  const nums = [];
  for (const v of raw) {
    const ts = Number(v);
    if (Number.isFinite(ts) && ts > 0) nums.push(Math.floor(ts));
  }
  nums.sort((a, b) => a - b);
  return nums.slice(-MAX_RECENT_EVENTS);
}

function sanitizeUsageEntry(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const clicks = Number.isFinite(Number(obj.clicks)) && Number(obj.clicks) > 0 ? Math.floor(Number(obj.clicks)) : 0;
  const proxyHits =
    Number.isFinite(Number(obj.proxyHits)) && Number(obj.proxyHits) > 0 ? Math.floor(Number(obj.proxyHits)) : 0;
  let lastUsedAt = null;
  if (typeof obj.lastUsedAt === "string" && obj.lastUsedAt.trim()) {
    const ms = Date.parse(obj.lastUsedAt);
    if (Number.isFinite(ms)) lastUsedAt = new Date(ms).toISOString();
  }
  return {
    clicks,
    proxyHits,
    lastUsedAt,
    recentEvents: sanitizeRecentEvents(obj.recentEvents),
    hourBuckets: sanitizeHourBuckets(obj.hourBuckets),
  };
}

function computeFrecencyScore(entry, nowMs = Date.now()) {
  if (!entry || typeof entry !== "object") return 0;
  const recent = Array.isArray(entry.recentEvents) ? entry.recentEvents : [];
  let decaySum = 0;
  for (const ts of recent) {
    const num = Number(ts);
    if (!Number.isFinite(num) || num <= 0) continue;
    const ageMs = Math.max(0, nowMs - num);
    decaySum += Math.pow(0.5, ageMs / HALF_LIFE_MS);
  }
  const clicks = Number(entry.clicks) || 0;
  const proxyHits = Number(entry.proxyHits) || 0;
  const lifetimeBonus = Math.log2(1 + clicks * 1.5 + proxyHits * 0.75) * 0.6;

  let todBonus = 0;
  const buckets = Array.isArray(entry.hourBuckets) ? entry.hourBuckets : [];
  let totalBucketHits = 0;
  for (let i = 0; i < 24; i += 1) {
    totalBucketHits += Number(buckets[i]) || 0;
  }
  if (totalBucketHits >= 4) {
    const h = new Date(nowMs).getHours();
    const prev = (h + 23) % 24;
    const next = (h + 1) % 24;
    const weighted = (Number(buckets[h]) || 0) + 0.5 * ((Number(buckets[prev]) || 0) + (Number(buckets[next]) || 0));
    todBonus = Math.min(0.35, (weighted / totalBucketHits) * 0.7);
  }

  return Math.round((decaySum + lifetimeBonus + todBonus) * 1000) / 1000;
}

function buildDefaultLayout(nowIso = new Date(0).toISOString()) {
  return {
    updatedAt: nowIso,
    viewMode: "grouped",
    smartRowEnabled: true,
    smartRowLimit: 6,
    pinnedApps: [],
    hiddenApps: [],
    groups: DEFAULT_GROUPS.map((g) => ({ ...g })),
    appGroups: {},
  };
}

function sanitizeKeyList(raw, limit) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const k = normalizeAppKey(item);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
    if (out.length >= limit) break;
  }
  return out;
}

function sanitizeGroups(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const name = sanitizeGroupName(item.name, `Group ${i + 1}`);
    const baseId = sanitizeGroupId(item.id || name, `group-${i + 1}`);
    let id = baseId;
    let suffix = 2;
    while (seen.has(id)) {
      id = sanitizeGroupId(`${baseId}-${suffix}`, `group-${i + 1}-${suffix}`);
      suffix += 1;
    }
    seen.add(id);
    out.push({
      id,
      name,
      collapsed: Boolean(item.collapsed),
    });
    if (out.length >= MAX_GROUPS) break;
  }
  if (!out.length) {
    return DEFAULT_GROUPS.map((g) => ({ ...g }));
  }
  return out;
}

function sanitizeLayout(raw, fallbackIso = new Date().toISOString()) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const viewMode = obj.viewMode === "runtime" ? "runtime" : "grouped";
  const smartRowEnabled = obj.smartRowEnabled !== false;
  const rawLimit = parseInt(obj.smartRowLimit, 10);
  const smartRowLimit = Number.isFinite(rawLimit) ? Math.max(3, Math.min(12, rawLimit)) : 6;
  const pinnedApps = sanitizeKeyList(obj.pinnedApps, MAX_PINNED_APPS);
  const hiddenApps = sanitizeKeyList(obj.hiddenApps, MAX_HIDDEN_APPS);
  const groups = sanitizeGroups(obj.groups);
  const validGroupIds = new Set(groups.map((g) => g.id));
  const appGroups = {};
  if (obj.appGroups && typeof obj.appGroups === "object" && !Array.isArray(obj.appGroups)) {
    for (const [appRaw, gidRaw] of Object.entries(obj.appGroups)) {
      const k = normalizeAppKey(appRaw);
      const gid = sanitizeGroupId(gidRaw, "");
      if (k && gid && validGroupIds.has(gid)) {
        appGroups[k] = gid;
      }
    }
  }
  let updatedAt = fallbackIso;
  if (typeof obj.updatedAt === "string" && obj.updatedAt.trim()) {
    const ms = Date.parse(obj.updatedAt);
    if (Number.isFinite(ms)) updatedAt = new Date(ms).toISOString();
  }
  return {
    updatedAt,
    viewMode,
    smartRowEnabled,
    smartRowLimit,
    pinnedApps,
    hiddenApps,
    groups,
    appGroups,
  };
}

function sanitizeStoreState(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const nowIso = new Date().toISOString();
  let updatedAt = nowIso;
  if (typeof obj.updatedAt === "string" && obj.updatedAt.trim()) {
    const ms = Date.parse(obj.updatedAt);
    if (Number.isFinite(ms)) updatedAt = new Date(ms).toISOString();
  }
  const layout = sanitizeLayout(obj.layout, new Date(0).toISOString());
  const usage = {};
  if (obj.usage && typeof obj.usage === "object" && !Array.isArray(obj.usage)) {
    for (const [rawKey, entry] of Object.entries(obj.usage)) {
      const k = normalizeAppKey(rawKey);
      if (!k) continue;
      usage[k] = sanitizeUsageEntry(entry);
    }
  }
  return {
    version: 1,
    updatedAt,
    layout,
    usage,
  };
}

function createAppDrawerStore({ clusterDir, proxyCooldownMs = DEFAULT_PROXY_COOLDOWN_MS, log = () => {} } = {}) {
  const storeFile = path.join(clusterDir, "app-drawer.json");
  const lastProxyHitMs = new Map();

  function loadStore() {
    try {
      if (fs.existsSync(storeFile)) {
        const raw = JSON.parse(fs.readFileSync(storeFile, "utf8"));
        return sanitizeStoreState(raw);
      }
    } catch (err) {
      log(`[app-drawer-store] failed reading ${storeFile}: ${err.message}`);
    }
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      layout: buildDefaultLayout(new Date(0).toISOString()),
      usage: {},
    };
  }

  function saveStore(nextState) {
    const clean = sanitizeStoreState(nextState);
    try {
      fs.mkdirSync(path.dirname(storeFile), { recursive: true });
      const tmp = `${storeFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, storeFile);
    } catch (err) {
      log(`[app-drawer-store] failed saving ${storeFile}: ${err.message}`);
    }
    return clean;
  }

  let state = loadStore();

  function getSnapshot(nowMs = Date.now()) {
    state = loadStore();
    const scores = {};
    for (const [k, entry] of Object.entries(state.usage)) {
      scores[k] = computeFrecencyScore(entry, nowMs);
    }
    return JSON.parse(
      JSON.stringify({
        version: 1,
        updatedAt: state.updatedAt,
        layout: state.layout,
        usage: state.usage,
        scores,
        defaultGroups: DEFAULT_GROUPS,
      })
    );
  }

  function recordLaunch(appName, { source = "drawer", nowMs = Date.now() } = {}) {
    const key = normalizeAppKey(appName);
    if (!key) return { recorded: false, reason: "invalid_app" };

    const src = source === "proxy" ? "proxy" : "drawer";
    if (src === "proxy") {
      const prevMs = lastProxyHitMs.get(key) || 0;
      if (nowMs - prevMs < proxyCooldownMs) {
        return { recorded: false, throttled: true, key };
      }
      lastProxyHitMs.set(key, nowMs);
    }

    state = loadStore();
    const existing = state.usage[key] ? sanitizeUsageEntry(state.usage[key]) : sanitizeUsageEntry({});
    if (src === "proxy") {
      existing.proxyHits += 1;
    } else {
      existing.clicks += 1;
    }
    const ts = Math.floor(Number(nowMs) || Date.now());
    existing.recentEvents = [...existing.recentEvents, ts].sort((a, b) => a - b).slice(-MAX_RECENT_EVENTS);
    const hour = new Date(ts).getHours();
    existing.hourBuckets[hour] = (existing.hourBuckets[hour] || 0) + 1;

    const tsIso = new Date(ts).toISOString();
    if (!existing.lastUsedAt || tsIso > existing.lastUsedAt) {
      existing.lastUsedAt = tsIso;
    }

    state.usage[key] = existing;
    state.updatedAt = new Date(ts).toISOString();
    state = saveStore(state);
    return {
      recorded: true,
      key,
      source: src,
      entry: JSON.parse(JSON.stringify(state.usage[key])),
      score: computeFrecencyScore(state.usage[key], ts),
    };
  }

  function updateLayout(patch = {}) {
    state = loadStore();
    const nowIso = new Date().toISOString();
    const p = patch && typeof patch === "object" ? patch : {};
    let nextLayout = {
      ...state.layout,
      pinnedApps: [...state.layout.pinnedApps],
      hiddenApps: [...state.layout.hiddenApps],
      groups: state.layout.groups.map((g) => ({ ...g })),
      appGroups: { ...state.layout.appGroups },
    };
    let nextUsage = { ...state.usage };

    if (p.action === "togglePin") {
      const key = normalizeAppKey(p.appName);
      if (key) {
        const idx = nextLayout.pinnedApps.indexOf(key);
        if (idx >= 0) {
          nextLayout.pinnedApps.splice(idx, 1);
        } else {
          nextLayout.pinnedApps.push(key);
          nextLayout.pinnedApps = nextLayout.pinnedApps.slice(0, MAX_PINNED_APPS);
          nextLayout.hiddenApps = nextLayout.hiddenApps.filter((x) => x !== key);
        }
      }
    } else if (p.action === "toggleHidden") {
      const key = normalizeAppKey(p.appName);
      if (key) {
        const idx = nextLayout.hiddenApps.indexOf(key);
        if (idx >= 0) {
          nextLayout.hiddenApps.splice(idx, 1);
        } else {
          nextLayout.hiddenApps.push(key);
          nextLayout.hiddenApps = nextLayout.hiddenApps.slice(0, MAX_HIDDEN_APPS);
          nextLayout.pinnedApps = nextLayout.pinnedApps.filter((x) => x !== key);
        }
      }
    } else if (p.action === "setAppGroup") {
      const key = normalizeAppKey(p.appName);
      if (key) {
        const rawGid = String(p.groupId || "").trim().toLowerCase();
        if (!rawGid || rawGid === "auto") {
          delete nextLayout.appGroups[key];
        } else {
          const gid = sanitizeGroupId(rawGid, "");
          if (gid && nextLayout.groups.some((g) => g.id === gid)) {
            nextLayout.appGroups[key] = gid;
          }
        }
      }
    } else if (p.action === "resetLayout") {
      nextLayout = buildDefaultLayout(nowIso);
    } else if (p.action === "resetUsage") {
      nextUsage = {};
      lastProxyHitMs.clear();
    } else {
      if (p.viewMode !== undefined) nextLayout.viewMode = p.viewMode === "runtime" ? "runtime" : "grouped";
      if (p.smartRowEnabled !== undefined) nextLayout.smartRowEnabled = Boolean(p.smartRowEnabled);
      if (p.smartRowLimit !== undefined) nextLayout.smartRowLimit = p.smartRowLimit;
      if (Array.isArray(p.pinnedApps)) nextLayout.pinnedApps = p.pinnedApps;
      if (Array.isArray(p.hiddenApps)) nextLayout.hiddenApps = p.hiddenApps;
      if (Array.isArray(p.groups)) nextLayout.groups = p.groups;
      if (p.appGroups && typeof p.appGroups === "object" && !Array.isArray(p.appGroups)) {
        nextLayout.appGroups = p.appGroups;
      }
    }

    nextLayout.updatedAt = nowIso;
    state.layout = sanitizeLayout(nextLayout, nowIso);
    state.usage = nextUsage;
    state.updatedAt = nowIso;
    state = saveStore(state);
    return getSnapshot();
  }

  function mergeFromPeer(incoming = {}) {
    if (!incoming || typeof incoming !== "object") {
      return { ok: true, changed: false, snapshot: getSnapshot() };
    }
    state = loadStore();
    const remote = sanitizeStoreState(incoming);
    let changed = false;

    const localLayoutMs = Date.parse(state.layout.updatedAt || "") || 0;
    const remoteLayoutMs = Date.parse(remote.layout.updatedAt || "") || 0;
    let mergedLayout = state.layout;
    if (remoteLayoutMs > localLayoutMs) {
      mergedLayout = remote.layout;
      changed = true;
    }

    const mergedUsage = {};
    const allKeys = new Set([...Object.keys(state.usage), ...Object.keys(remote.usage)]);
    for (const key of allKeys) {
      const a = state.usage[key];
      const b = remote.usage[key];
      if (a && !b) {
        mergedUsage[key] = a;
        continue;
      }
      if (!a && b) {
        mergedUsage[key] = b;
        changed = true;
        continue;
      }
      const clicks = Math.max(a.clicks, b.clicks);
      const proxyHits = Math.max(a.proxyHits, b.proxyHits);
      const recentSet = new Set([...a.recentEvents, ...b.recentEvents]);
      const recentEvents = Array.from(recentSet).sort((x, y) => x - y).slice(-MAX_RECENT_EVENTS);
      const hourBuckets = emptyHourBuckets();
      for (let i = 0; i < 24; i += 1) {
        hourBuckets[i] = Math.max(a.hourBuckets[i] || 0, b.hourBuckets[i] || 0);
      }
      let lastUsedAt = a.lastUsedAt;
      if (b.lastUsedAt && (!lastUsedAt || b.lastUsedAt > lastUsedAt)) {
        lastUsedAt = b.lastUsedAt;
      }
      const nextEntry = { clicks, proxyHits, lastUsedAt, recentEvents, hourBuckets };
      if (
        nextEntry.clicks !== a.clicks ||
        nextEntry.proxyHits !== a.proxyHits ||
        nextEntry.lastUsedAt !== a.lastUsedAt ||
        nextEntry.recentEvents.length !== a.recentEvents.length ||
        nextEntry.recentEvents.some((v, idx) => v !== a.recentEvents[idx]) ||
        nextEntry.hourBuckets.some((v, idx) => v !== a.hourBuckets[idx])
      ) {
        changed = true;
      }
      mergedUsage[key] = nextEntry;
    }

    if (changed) {
      const nextUpdated = remote.updatedAt > state.updatedAt ? remote.updatedAt : state.updatedAt;
      state = saveStore({
        version: 1,
        updatedAt: nextUpdated || new Date().toISOString(),
        layout: mergedLayout,
        usage: mergedUsage,
      });
    }

    return {
      ok: true,
      changed,
      snapshot: getSnapshot(),
    };
  }

  return {
    getSnapshot,
    recordLaunch,
    updateLayout,
    mergeFromPeer,
  };
}

module.exports = {
  DEFAULT_GROUPS,
  DEFAULT_PROXY_COOLDOWN_MS,
  normalizeAppKey,
  sanitizeGroupId,
  inferDefaultGroupId,
  computeFrecencyScore,
  createAppDrawerStore,
};
