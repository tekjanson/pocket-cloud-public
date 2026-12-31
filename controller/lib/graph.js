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

async function syncGraph({ live = true, forceCodeIndex = false } = {}) {
  const store = new KnowledgeGraphStore({
    filePath: process.env.POCKET_CLOUD_GRAPH_PATH || path.join(REPO_ROOT, ".cluster", "knowledge-graph.json"),
  });
  store.load();

  // Refresh federated code-graph.db before collectors run whenever missing or git HEAD drifted
  try {
    const { standards } = require("../../shared/knowledge-graph");
    const cStore = standards.createCodeStore();
    if (cStore.isAvailable() && fs.existsSync(path.join(REPO_ROOT, "apps"))) {
      let gitHead = null;
      try {
        gitHead = require("child_process")
          .execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "--short", "HEAD"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          })
          .trim();
      } catch {}
      const stats = cStore.getStats();
      if (forceCodeIndex || !stats.exists || stats.fileCount === 0 || (gitHead && stats.gitHead !== gitHead)) {
        const dStore = standards.createDiscourseStore();
        const indexed = standards.codeBridge.indexCodebase({
          rootDir: REPO_ROOT,
          discourseStore: dStore.isAvailable() ? dStore : null,
          gitHead,
        });
        cStore.replaceIndex(indexed);
      }
    }
  } catch {}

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
  const syncRes = await syncKnowledgeGraph({
    store,
    repoRoot: REPO_ROOT,
    live,
    fleetOverview,
  });

  if (live) {
    await pushWorkstationOverlayToPeers(store, fleetOverview).catch(() => {});
  }
  return syncRes;
}

const OVERLAY_NODE_TYPES = new Set([
  "person",
  "identity",
  "drive_document",
  "drive_folder",
  "waymark_sheet",
  "memory",
  "call_session",
  "notebook",
  "ai_thread",
  "discourse_doc",
  "doc_entity",
]);

async function pushWorkstationOverlayToPeers(store, fleetOverview) {
  const token = (getClusterConfig().clusterToken || "").trim();
  if (!token) return { pushed: 0, skipped: "missing clusterToken" };

  const nodes = Object.values(store.state.nodes || {}).filter(
    (n) => n && (OVERLAY_NODE_TYPES.has(n.type) || n.id === "integration:google-drive")
  );
  if (!nodes.length) return { pushed: 0 };

  const overlayIds = new Set(nodes.map((n) => n.id));
  const edges = (store.state.edges || []).filter(
    (e) => e && (overlayIds.has(e.from) || overlayIds.has(e.to))
  );
  const payload = { syncedAt: new Date().toISOString(), nodes, edges };

  const peerUrls = new Set(["http://pocket-cloud.local:8080/knowledge-graph/api/snapshot/sync"]);
  const kgApp = ((fleetOverview && fleetOverview.apps) || []).find((a) => a && a.name === "knowledge-graph");
  for (const inst of (kgApp && kgApp.instances) || []) {
    if (!inst || !inst.online || (inst.state && inst.state !== "run")) continue;
    const host = inst.lanIp || inst.tailscaleIp;
    if (host) peerUrls.add(`http://${host}:3300/knowledge-graph/api/snapshot/sync`);
  }
  for (const baseUrl of resolveAppBaseUrls("knowledge-graph", 3300, "/knowledge-graph")) {
    peerUrls.add(`${baseUrl.replace(/\/+$/, "")}/api/snapshot/sync`);
  }

  let pushed = 0;
  await Promise.all(
    Array.from(peerUrls).map(async (url) => {
      try {
        await fetchJsonHttp(url, {
          method: "POST",
          headers: { "X-Cluster-Token": token },
          body: payload,
          timeoutMs: 6000,
        });
        pushed += 1;
      } catch {}
    })
  );

  // Also replicate federated GUMBridge doc-discourse.db + benchmark report to peers
  try {
    const { standards } = require("../../shared/knowledge-graph");
    const dStore = standards.createDiscourseStore();
    const docList =
      dStore.isAvailable() && fs.existsSync(dStore.dbPath)
        ? typeof dStore.listDocsBalanced === "function"
          ? dStore.listDocsBalanced({ perSourceLimit: 40, totalLimit: 250, excludeVault: true })
          : dStore.listDocs({ limit: 250, excludeVault: true })
        : [];
    const fullDocs = docList.map((d) => dStore.getDoc(d.docId)).filter(Boolean);
    const os = require("os");
    const benchPath =
      process.env.POCKET_CLOUD_GUMBRIDGE_BENCH ||
      path.join(os.homedir(), ".cluster", "data", "knowledge-graph", "gumbridge-benchmark.json");
    let benchmark = null;
    if (fs.existsSync(benchPath)) {
      try {
        benchmark = JSON.parse(fs.readFileSync(benchPath, "utf8"));
      } catch {}
    }
    if (fullDocs.length > 0 || benchmark) {
      const discPayload = { syncedAt: new Date().toISOString(), docs: fullDocs, benchmark };
      await Promise.all(
        Array.from(peerUrls).map(async (snapUrl) => {
          const discUrl = snapUrl.replace(/\/api\/snapshot\/sync$/, "/api/discourse/sync");
          try {
            await fetchJsonHttp(discUrl, {
              method: "POST",
              headers: { "X-Cluster-Token": token },
              body: discPayload,
              timeoutMs: 8000,
            });
          } catch {}
        })
      );
    }
  } catch {}

  // Also replicate federated code-graph.db to peers
  try {
    const { standards } = require("../../shared/knowledge-graph");
    const cStore = standards.createCodeStore();
    if (cStore.isAvailable() && fs.existsSync(cStore.dbPath)) {
      const codeBundle = cStore.exportSyncBundle();
      if (codeBundle && Array.isArray(codeBundle.files) && codeBundle.files.length > 0) {
        const codePayload = { syncedAt: new Date().toISOString(), ...codeBundle };
        await Promise.all(
          Array.from(peerUrls).map(async (snapUrl) => {
            const codeUrl = snapUrl.replace(/\/api\/snapshot\/sync$/, "/api/code/sync");
            try {
              await fetchJsonHttp(codeUrl, {
                method: "POST",
                headers: { "X-Cluster-Token": token },
                body: codePayload,
                timeoutMs: 25000,
              });
            } catch {}
          })
        );
      }
    }
  } catch {}

  return { pushed, peers: peerUrls.size };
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
    return await callFirstBaseUrl(baseUrls, "/api/eject", { method: "POST", body: {}, timeoutMs: 35000 });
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
  color = null,
  rgbColor = null,
  temperature = null,
  hvacMode = null,
  operationMode = null,
  source = null,
  domain = null,
  service = null,
  serviceData = null,
  integration = null,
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
    if (source) qs.set("source", source);
    if (domain) qs.set("domain", domain);
    if (integration) qs.set("integration", integration);
    return await callFirstBaseUrl(baseUrls, `/api/entities?${qs.toString()}`, { headers });
  }
  if (act === "ha_devices" || act === "ha-devices") {
    const qs = new URLSearchParams();
    if (room) qs.set("room", room);
    if (device) qs.set("q", device);
    if (domain) qs.set("domain", domain);
    if (integration) qs.set("integration", integration);
    return await callFirstBaseUrl(baseUrls, `/api/ha/devices?${qs.toString()}`, { headers });
  }
  if (act === "ha_service" || act === "ha-service") {
    if (!domain || !service) throw new Error("Missing domain or service for ha_service");
    const data = { ...(serviceData && typeof serviceData === "object" ? serviceData : {}) };
    if (device && !data.entity_id) data.entity_id = device;
    const entityId = String(data.entity_id || "");
    const crit = entityId ? isCriticalDeviceTarget(entityId) : { critical: false };
    const isPowerOff =
      ["turn_off", "toggle"].includes(String(service).toLowerCase()) ||
      String(domain).toLowerCase() === "switch";
    if (crit.critical && isPowerOff && confirmCritical !== true) {
      return {
        ok: false,
        requiresConfirmation: true,
        target: entityId,
        warning: crit.reason,
        hint: "Re-run with confirmCritical: true after explicit user confirmation.",
      };
    }
    return await callFirstBaseUrl(baseUrls, "/api/ha/service", {
      method: "POST",
      body: { domain, service, data, confirmCritical: Boolean(confirmCritical) },
      headers,
    });
  }
  if (act === "lock_all" || act === "lock-all") {
    return await callFirstBaseUrl(baseUrls, "/api/z2m/lock-all", { method: "POST", body: {}, headers });
  }
  if (act === "control") {
    const normState = state ? String(state).toUpperCase() : "";
    if (!device && room) {
      const body = { roomId: room, state: normState || "ON" };
      if (typeof brightness === "number") body.brightness = brightness;
      if (typeof colorTemp === "number") body.colorTemp = colorTemp;
      if (color) body.color = color;
      if (Array.isArray(rgbColor)) body.rgbColor = rgbColor;
      return await callFirstBaseUrl(baseUrls, "/api/z2m/room-lights", { method: "POST", body, headers });
    }
    if (!device) throw new Error("Missing device or room for control");

    const crit = isCriticalDeviceTarget(device);
    const effectiveState = normState || (color || Array.isArray(rgbColor) || typeof brightness === "number" || typeof colorTemp === "number" ? "ON" : "");
    const isOff = effectiveState === "OFF" || effectiveState === "TOGGLE";
    if (crit.critical && isOff && confirmCritical !== true) {
      return {
        ok: false,
        requiresConfirmation: true,
        target: device,
        warning: crit.reason,
        hint: "Re-run with confirmCritical: true after explicit user confirmation.",
      };
    }

    const controlBody = {
      target: device,
      confirmCritical: Boolean(confirmCritical),
    };
    if (source) controlBody.source = source;
    if (state) controlBody.state = state;
    else if (effectiveState) controlBody.state = effectiveState;
    if (typeof brightness === "number") controlBody.brightness = brightness;
    if (typeof colorTemp === "number") controlBody.colorTemp = colorTemp;
    if (color) controlBody.color = color;
    if (Array.isArray(rgbColor)) controlBody.rgbColor = rgbColor;
    if (typeof temperature === "number") controlBody.temperature = temperature;
    if (hvacMode) controlBody.hvacMode = hvacMode;
    if (operationMode) controlBody.operationMode = operationMode;

    try {
      return await callFirstBaseUrl(baseUrls, "/api/control", {
        method: "POST",
        body: controlBody,
        headers,
      });
    } catch (err) {
      if (err && err.status === 404 && !source && (!err.data || !err.data.error || /Cannot POST/i.test(String(err.data.error)))) {
        const payload = { state: effectiveState || "ON" };
        if (typeof brightness === "number") payload.brightness = brightness;
        if (typeof colorTemp === "number") payload.color_temp = colorTemp;
        return await callFirstBaseUrl(baseUrls, "/api/z2m/control", {
          method: "POST",
          body: { target: device, payload, confirmCritical: Boolean(confirmCritical) },
          headers,
        });
      }
      throw err;
    }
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
  commandDispatcher = null,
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
      } else if (step.kind === "bus_cmd") {
        if (typeof commandDispatcher === "function") {
          const res = await commandDispatcher(step.actionId, step.params || {}, { confirmCritical: Boolean(confirmCritical) });
          results.push({ kind: "bus_cmd", actionId: step.actionId, result: res });
        } else {
          const { clusterToken } = getClusterConfig();
          const headers = clusterToken ? { "X-Cluster-Token": clusterToken } : {};
          const urls = [
            process.env.CLUSTER_AGENT_URL ? `${process.env.CLUSTER_AGENT_URL.replace(/\/+$/, "")}/api/cmd/dispatch` : null,
            "http://127.0.0.1:8080/api/cmd/dispatch",
            "http://pocket-cloud.local:8080/api/cmd/dispatch",
          ].filter(Boolean);
          let res = null;
          let lastErr = null;
          for (const u of urls) {
            try {
              res = await fetchJsonHttp(u, {
                method: "POST",
                headers,
                body: {
                  actionId: step.actionId,
                  params: step.params || {},
                  source: { surface: "mcp", actor: "knowledge-graph" },
                  options: { confirmCritical: Boolean(confirmCritical) },
                },
                timeoutMs: 10000,
              });
              break;
            } catch (e) {
              lastErr = e;
            }
          }
          if (!res) throw lastErr || new Error(`Failed dispatching bus_cmd '${step.actionId}'`);
          results.push({ kind: "bus_cmd", actionId: step.actionId, result: res });
        }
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
