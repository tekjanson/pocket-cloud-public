"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { REPO_ROOT, getClusterConfig, loadInventory, localHasTailscale } = require("./cluster");
const { getFleetStatus } = require("./ops");
const {
  KnowledgeGraphStore,
  syncKnowledgeGraph,
  isCriticalDeviceTarget,
} = require("../../shared/knowledge-graph");

const ALLOWED_CLI_SCRIPTS = new Set([
  "scripts/mqtt-ctl.sh",
  "scripts/zigbee2mqtt-ctl.sh",
  "scripts/node-red-ctl.sh",
]);

function getGraphStore({ autoSyncIfEmpty = true } = {}) {
  const store = new KnowledgeGraphStore({
    filePath: process.env.POCKET_CLOUD_GRAPH_PATH || path.join(REPO_ROOT, ".cluster", "knowledge-graph.json"),
  });
  store.load();
  if (autoSyncIfEmpty && Object.keys(store.state.nodes || {}).length === 0) {
    // Synchronous fallback: populate offline repo topology if not yet synced
    syncKnowledgeGraph({ store, repoRoot: REPO_ROOT, live: false }).catch(() => {});
  }
  return store;
}

async function syncGraph({ live = true } = {}) {
  const store = new KnowledgeGraphStore({
    filePath: process.env.POCKET_CLOUD_GRAPH_PATH || path.join(REPO_ROOT, ".cluster", "knowledge-graph.json"),
  });
  store.load();

  let fleetOverview = null;
  if (live) {
    try {
      const liveOv = await fetchJsonHttp("http://pocket-cloud.local:8080/knowledge-graph/api/graph", { timeoutMs: 2500 });
      if (liveOv && liveOv.overrides) {
        store.mergeOverrides(liveOv.overrides);
      }
    } catch {}
    try {
      fleetOverview = await getFleetStatus();
    } catch {}
    try {
      const clusterOv = await fetchJsonHttp("http://pocket-cloud.local:8080/api/cluster/overview", { timeoutMs: 3500 });
      if (clusterOv && typeof clusterOv === "object") {
        if (!fleetOverview) {
          fleetOverview = clusterOv;
        } else {
          if (Array.isArray(clusterOv.apps)) fleetOverview.apps = clusterOv.apps;
          if (clusterOv.ha) fleetOverview.ha = clusterOv.ha;
        }
      }
    } catch {}
  }
  return await syncKnowledgeGraph({
    store,
    repoRoot: REPO_ROOT,
    live,
    fleetOverview,
  });
}

async function fetchJsonHttp(url, { method = "GET", body = null, headers = {}, timeoutMs = 8000 } = {}) {
  const reqHeaders = { Accept: "application/json", ...headers };
  if (body !== null) reqHeaders["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method,
    headers: reqHeaders,
    body: body !== null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(data && data.error ? data.error : `HTTP ${res.status} from ${url}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function resolveAppBaseUrls(appName, defaultPort, defaultPrefix, { preferDirect = false } = {}) {
  const store = getGraphStore({ autoSyncIfEmpty: false });
  const appNode = store.getNode(`app:${appName}`);
  const urls = [];
  if (appNode && appNode.attrs) {
    if (appNode.attrs.url) urls.push(appNode.attrs.url.replace(/\/+$/, ""));
    if (appNode.attrs.directUrl) urls.push(appNode.attrs.directUrl.replace(/\/+$/, ""));
  }

  const inv = loadInventory();
  const onTs = localHasTailscale();
  if (!preferDirect) {
    urls.push(`http://pocket-cloud.local:8080${defaultPrefix}`);
  }
  const nodes = inv.nodes || [];
  const prioritized = appNode && appNode.attrs && appNode.attrs.defaultNode
    ? nodes.filter((n) => n.id === appNode.attrs.defaultNode)
    : nodes.filter((n) => !Array.isArray(n.roles) || !n.roles.length || n.roles.includes("web"));

  for (const n of prioritized) {
    const ips = onTs ? [n.tailscaleIp, n.lanIp, n.mdnsHost] : [n.lanIp, n.mdnsHost, n.tailscaleIp];
    for (const h of ips.filter(Boolean)) {
      urls.push(`http://${h}:${defaultPort}${defaultPrefix}`);
    }
  }
  return Array.from(new Set(urls));
}

async function callFirstBaseUrl(baseUrls, relPath, opts = {}) {
  let lastErr = null;
  for (const base of baseUrls) {
    try {
      return await fetchJsonHttp(`${base}${relPath}`, opts);
    } catch (err) {
      if (err && err.status && err.status >= 400 && err.status < 500) {
        throw err;
      }
      lastErr = err;
    }
  }
  throw lastErr || new Error(`No reachable endpoints for ${relPath}`);
}

async function callMediaApi({
  action = "status",
  target = null,
  title = null,
  resume = "auto",
  command = null,
  sessionId = null,
  value = null,
  mediaId = null,
  fileRel = null,
  source = null,
  startAtSec = null,
  restart = false,
  bitrate = null,
} = {}) {
  const baseUrls = resolveAppBaseUrls("disc-caster", 8095, "/disc-caster", { preferDirect: true });
  const act = String(action || "status").trim();

  if (act === "status") {
    return await callFirstBaseUrl(baseUrls, "/api/state");
  }
  if (act === "targets") {
    const st = await callFirstBaseUrl(baseUrls, "/api/state");
    return { ok: true, targets: st.targets || [], error: st.targetsError || null };
  }
  if (act === "sessions") {
    return await callFirstBaseUrl(baseUrls, "/api/media/sessions");
  }
  if (act === "progress") {
    return await callFirstBaseUrl(baseUrls, "/api/media/progress");
  }
  if (act === "play") {
    const { loadSiteConfig } = require("../../shared/app-kit/site-config");
    const tvId = (loadSiteConfig().nodes && loadSiteConfig().nodes.tvDownstairs) || "media-box-1";
    const resolvedTarget = target || `kodi:${tvId}`;
    const body = {
      targetId: resolvedTarget,
      source: source || (fileRel ? "file" : "disc"),
      resume: resume || "auto",
      restart: Boolean(restart),
    };
    if (fileRel) body.fileRel = fileRel;
    if (title !== null && title !== undefined && title !== "") body.title = Number(title) || title;
    if (typeof startAtSec === "number") body.startAtSec = startAtSec;
    if (bitrate) body.bitrate = bitrate;
    return await callFirstBaseUrl(baseUrls, "/api/cast", { method: "POST", body, timeoutMs: 25000 });
  }
  if (act === "control") {
    const cmd = String(command || "pause").trim();
    if (cmd === "stop" && !sessionId && !target) {
      return await callFirstBaseUrl(baseUrls, "/api/stream/stop", { method: "POST", body: {}, timeoutMs: 12000 });
    }
    const body = { action: cmd };
    if (sessionId) body.sessionId = sessionId;
    if (target) body.targetId = target;
    if (value !== null && value !== undefined && value !== "") {
      const numVal = Number(value);
      if (cmd === "seek") body.seconds = Number.isFinite(numVal) ? numVal : value;
      else if (cmd === "quality") body.bitrate = value;
      else body.value = Number.isFinite(numVal) ? numVal : value;
    }
    return await callFirstBaseUrl(baseUrls, "/api/control", { method: "POST", body, timeoutMs: 15000 });
  }
  if (act === "switch_target" || act === "switch-target") {
    if (!target) throw new Error("Missing target for media switch_target");
    return await callFirstBaseUrl(baseUrls, "/api/media/switch-target", {
      method: "POST",
      body: { targetId: target, sessionId: sessionId || undefined },
      timeoutMs: 20000,
    });
  }
  if (act === "clear_progress" || act === "clear-progress") {
    if (!mediaId) throw new Error("Missing mediaId for clear_progress");
    return await callFirstBaseUrl(baseUrls, `/api/media/progress/${encodeURIComponent(mediaId)}`, { method: "DELETE" });
  }
  if (act === "eject") {
    return await callFirstBaseUrl(baseUrls, "/api/eject", { method: "POST", body: {}, timeoutMs: 15000 });
  }

  throw new Error(`Unsupported cluster_media action '${act}'`);
}

async function callHomeHubApi({
  action = "overview",
  room = null,
  device = null,
  state = null,
  brightness = null,
  colorTemp = null,
  confirmCritical = false,
  ip = null,
  name = null,
} = {}) {
  const { clusterToken } = getClusterConfig();
  const baseUrls = resolveAppBaseUrls("home-hub", 3100, "/home-hub");
  const headers = clusterToken ? { "X-Cluster-Token": clusterToken } : {};
  const act = String(action || "overview").trim();

  if (act === "overview") {
    return await callFirstBaseUrl(baseUrls, "/api/overview", { headers });
  }
  if (act === "media") {
    return await callFirstBaseUrl(baseUrls, "/api/media", { headers });
  }
  if (act === "wifi") {
    return await callFirstBaseUrl(baseUrls, "/api/wifi", { headers });
  }
  if (act === "wifi_refresh") {
    return await callFirstBaseUrl(baseUrls, "/api/wifi/refresh", { method: "POST", body: {}, headers });
  }
  if (act === "wifi_discover") {
    return await callFirstBaseUrl(baseUrls, "/api/wifi/discover", { method: "POST", body: {}, headers });
  }
  if (act === "wifi_puck_meta") {
    if (!ip) throw new Error("Missing ip parameter for wifi_puck_meta");
    return await callFirstBaseUrl(baseUrls, "/api/wifi/puck-meta", {
      method: "POST",
      body: { ip, ...(name ? { name } : {}), ...(room !== undefined ? { roomId: room } : {}) },
      headers,
    });
  }
  if (act === "rooms") {
    const map = await callFirstBaseUrl(baseUrls, "/api/house-map", { headers });
    return {
      ok: true,
      floors: (map.house && map.house.floors ? map.house.floors : []).map((fl) => ({
        id: fl.id,
        name: fl.name,
        rooms: (fl.rooms || []).map((r) => ({ id: r.id, name: r.name, deviceCount: (r.devices || []).length })),
      })),
    };
  }
  if (act === "room") {
    if (!room) throw new Error("Missing room parameter");
    const ov = await callFirstBaseUrl(baseUrls, "/api/overview", { headers });
    const q = String(room).trim().toLowerCase();
    for (const fl of (ov.house && ov.house.floors) || []) {
      for (const r of fl.rooms || []) {
        if (String(r.id).toLowerCase() === q || String(r.name).toLowerCase().includes(q)) {
          return { ok: true, floor: { id: fl.id, name: fl.name }, room: r };
        }
      }
    }
    throw new Error(`Room '${room}' not found in Home Hub`);
  }
  if (act === "devices") {
    const qs = new URLSearchParams();
    if (room) qs.set("room", room);
    if (device) qs.set("q", device);
    return await callFirstBaseUrl(baseUrls, `/api/entities?${qs.toString()}`, { headers });
  }
  if (act === "lock_all" || act === "lock-all") {
    return await callFirstBaseUrl(baseUrls, "/api/z2m/lock-all", { method: "POST", body: {}, headers });
  }
  if (act === "control") {
    const normState = state ? String(state).toUpperCase() : "ON";
    if (!device && room) {
      const body = { roomId: room, state: normState };
      if (typeof brightness === "number") body.brightness = brightness;
      return await callFirstBaseUrl(baseUrls, "/api/z2m/room-lights", { method: "POST", body, headers });
    }
    if (!device) throw new Error("Missing device or room for control");

    const crit = isCriticalDeviceTarget(device);
    const isOff = normState === "OFF" || normState === "TOGGLE";
    if (crit.critical && isOff && confirmCritical !== true) {
      return {
        ok: false,
        requiresConfirmation: true,
        target: device,
        warning: crit.reason,
        hint: "Re-run with confirmCritical: true after explicit user confirmation.",
      };
    }

    const payload = { state: normState };
    if (typeof brightness === "number") payload.brightness = brightness;
    if (typeof colorTemp === "number") payload.color_temp = colorTemp;

    return await callFirstBaseUrl(baseUrls, "/api/z2m/control", {
      method: "POST",
      body: { target: device, payload, confirmCritical: Boolean(confirmCritical) },
      headers,
    });
  }

  throw new Error(`Unsupported cluster_home action '${act}'`);
}

async function callSoundCasterApi({
  action = "status",
  target = null,
  trackId = null,
  presetId = null,
  url = null,
  tone = null,
  title = null,
  text = null,
  chime = "pa",
  volume = null,
  value = null,
  muted = null,
  command = null,
  sessionId = null,
  targetA = null,
  targetB = null,
  name = null,
  channelId = null,
} = {}) {
  const baseUrls = resolveAppBaseUrls("sound-caster", 3600, "/sound-caster", { preferDirect: true });
  const act = String(action || "status").trim().toLowerCase();

  if (act === "status") {
    return await callFirstBaseUrl(baseUrls, "/api/overview");
  }
  if (act === "speakers" || act === "targets") {
    const ov = await callFirstBaseUrl(baseUrls, "/api/overview");
    return { ok: true, groups: ov.groups || [], speakers: ov.speakers || [], targets: ov.targets || [] };
  }
  if (act === "intercoms") {
    return await callFirstBaseUrl(baseUrls, "/api/intercoms");
  }
  if (act === "intercom_create" || act === "intercom-create") {
    const body = { targetA, targetB };
    if (name) body.name = name;
    if (chime) body.chime = chime;
    if (typeof volume === "number") body.volume = volume;
    return await callFirstBaseUrl(baseUrls, "/api/intercoms", { method: "POST", body, timeoutMs: 10000 });
  }
  if (act === "intercom_delete" || act === "intercom-delete") {
    if (!channelId) throw new Error("Missing channelId for intercom_delete");
    return await callFirstBaseUrl(baseUrls, `/api/intercoms/${encodeURIComponent(channelId)}`, { method: "DELETE", timeoutMs: 10000 });
  }
  if (act === "library") {
    return await callFirstBaseUrl(baseUrls, "/api/library");
  }
  if (act === "presets") {
    return await callFirstBaseUrl(baseUrls, "/api/presets");
  }
  if (act === "discover") {
    return await callFirstBaseUrl(baseUrls, "/api/discover", { method: "POST", body: {}, timeoutMs: 10000 });
  }
  if (act === "play") {
    const body = {};
    if (target) body.targetId = target;
    if (trackId) body.trackId = trackId;
    if (presetId) body.presetId = presetId;
    if (url) body.url = url;
    if (tone) body.tone = tone;
    if (title) body.title = title;
    if (typeof volume === "number") body.volume = volume;
    return await callFirstBaseUrl(baseUrls, "/api/play", { method: "POST", body, timeoutMs: 15000 });
  }
  if (act === "announce") {
    const body = { text, chime: chime || "pa" };
    if (target) body.targetId = target;
    if (typeof volume === "number") body.volume = volume;
    return await callFirstBaseUrl(baseUrls, "/api/announce", { method: "POST", body, timeoutMs: 20000 });
  }
  if (act === "switch_target" || act === "switch-target") {
    return await callFirstBaseUrl(baseUrls, "/api/switch-target", {
      method: "POST",
      body: { targetId: target, sessionId: sessionId || undefined },
      timeoutMs: 15000,
    });
  }
  if (["control", "pause", "resume", "stop", "seek", "volume", "mute", "next", "prev", "toggle"].includes(act)) {
    const cmd = act === "control" ? String(command || "pause").trim().toLowerCase() : act;
    const body = { action: cmd };
    if (target) body.targetId = target;
    if (sessionId) body.sessionId = sessionId;
    if (value !== null && value !== undefined && value !== "") {
      const n = Number(value);
      body.value = Number.isFinite(n) ? n : value;
    } else if (typeof volume === "number") {
      body.value = volume;
    }
    if (typeof muted === "boolean") body.muted = muted;
    return await callFirstBaseUrl(baseUrls, "/api/control", { method: "POST", body, timeoutMs: 12000 });
  }

  throw new Error(`Unsupported cluster_sound action '${act}'`);
}

async function executeCachedAction({
  actionId = null,
  intent = null,
  params = {},
  dryRun = false,
  confirmCritical = false,
  toolExecutor = null,
} = {}) {
  const store = getGraphStore({ autoSyncIfEmpty: true });
  const mergedParams = { ...(params || {}), confirmCritical: Boolean(confirmCritical) };
  const resolution = store.resolveAction(actionId || intent || "", mergedParams);

  if (!resolution.matched) {
    return { ok: false, matched: false, error: `No cached action matched '${actionId || intent}'`, resolution };
  }
  if (resolution.requiresConfirmation) {
    return {
      ok: false,
      matched: true,
      requiresConfirmation: true,
      warning: resolution.warning,
      resolution,
    };
  }
  if (dryRun) {
    return { ok: true, dryRun: true, executed: false, resolution };
  }

  const startedAt = Date.now();
  const results = [];
  try {
    for (const step of resolution.steps) {
      if (step.kind === "mcp_tool") {
        if (typeof toolExecutor !== "function") {
          throw new Error(`No toolExecutor available to execute mcp_tool '${step.tool}'`);
        }
        const res = await toolExecutor(step.tool, step.args || {});
        results.push({ kind: "mcp_tool", tool: step.tool, result: res });
      } else if (step.kind === "cli") {
        const relScript = String(step.script || "").replace(/^\.\//, "");
        if (!ALLOWED_CLI_SCRIPTS.has(relScript)) {
          throw new Error(`CLI script '${relScript}' is not in the allowlist`);
        }
        const abs = path.join(REPO_ROOT, relScript);
        if (!fs.existsSync(abs)) throw new Error(`Script not found: ${relScript}`);
        const out = execFileSync(abs, Array.isArray(step.args) ? step.args.map(String) : [], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 15000,
        });
        results.push({ kind: "cli", script: relScript, output: out.trim() });
      } else if (step.kind === "http") {
        const res = await fetchJsonHttp(step.url, {
          method: step.method || "GET",
          body: step.body || null,
          timeoutMs: 10000,
        });
        results.push({ kind: "http", url: step.url, result: res });
      } else {
        throw new Error(`Unsupported step kind '${step.kind}'`);
      }
    }
    const latencyMs = Date.now() - startedAt;
    store.recordActionOutcome(resolution.actionId, { ok: true, latencyMs });
    return { ok: true, executed: true, latencyMs, resolution, results };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    store.recordActionOutcome(resolution.actionId, { ok: false, latencyMs, error: err.message });
    throw err;
  }
}

module.exports = {
  getGraphStore,
  syncGraph,
  callMediaApi,
  callSoundCasterApi,
  callHomeHubApi,
  executeCachedAction,
};
