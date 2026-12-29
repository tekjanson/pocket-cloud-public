"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { CRITICAL_PLUG_IDS, isCriticalDeviceTarget, slugify } = require("./schema");
const { getNodeClass, isUserEndpoint, getPowerMode, getNodePresence } = require("../app-kit");
const { runInferenceEngine } = require("./inference");
const { collectorRegistry } = require("./collectors");
const { applyTemporalScoring } = require("./temporal");

const FALLBACK_APP_SHARED_LIBS = {
  "home-hub": ["event-bus"],
  "mqtt-profiler": ["event-bus"],
  "disc-caster": ["event-bus", "media-core"],
  "knowledge-graph": ["knowledge-graph", "event-bus"],
  "game-caster": ["event-bus"],
  "cad-studio": ["event-bus"],
  "sound-caster": ["event-bus", "media-core"],
  "vision-lab": ["event-bus"],
};

function inspectLocalGitState(repoRoot) {
  try {
    if (!repoRoot || !fs.existsSync(path.join(repoRoot, ".git"))) return null;
    const opts = { cwd: repoRoot, encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "ignore"] };
    const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], opts).trim();
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], opts).trim();
    const statusRaw = execFileSync("git", ["status", "--porcelain"], opts);
    const dirtyPaths = String(statusRaw || "")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.slice(3).trim().replace(/^"|"$/g, ""))
      .filter(Boolean);
    return { head, branch, dirtyPaths };
  } catch {
    return null;
  }
}

function defaultFetchJson(urlStr, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return reject(err);
    }
    const mod = parsed.protocol === "https:" ? https : http;
    const req = mod.request(
      parsed,
      { method: "GET", timeout: timeoutMs, headers: { Accept: "application/json" } },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`HTTP ${res.statusCode} for ${urlStr}`));
          }
          try {
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms: ${urlStr}`));
    });
    req.on("error", reject);
    req.end();
  });
}

function readJsonIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function loadHouseCatalog(repoRoot) {
  try {
    const modelPath = path.join(repoRoot, "apps", "home-hub", "lib", "house-model.js");
    if (fs.existsSync(modelPath)) {
      return require(modelPath);
    }
  } catch {}
  try {
    const site = getKgSyncSiteConfig();
    const hp = (site && site.houseProfile) || {};
    return {
      FLOORS: Array.isArray(hp.floors) ? hp.floors : [],
      ROOMS: Array.isArray(hp.rooms) ? hp.rooms : [],
      DOOR_LOCK_NAMES: Array.isArray(hp.doorLockNames)
        ? hp.doorLockNames
        : ["Front door lock", "Back door lock", "Garage door lock"],
      Z2M_EXACT_ROOM: hp.z2mExactRoom && typeof hp.z2mExactRoom === "object" ? hp.z2mExactRoom : {},
      HA_INTEGRATIONS_CATALOG: Array.isArray(hp.haIntegrations) ? hp.haIntegrations : [],
      HOUSE_AUTOMATIONS_CATALOG: Array.isArray(hp.houseAutomations) ? hp.houseAutomations : [],
    };
  } catch {}
  return {
    FLOORS: [],
    ROOMS: [],
    DOOR_LOCK_NAMES: ["Front door lock", "Back door lock", "Garage door lock"],
    Z2M_EXACT_ROOM: {},
    HA_INTEGRATIONS_CATALOG: [],
    HOUSE_AUTOMATIONS_CATALOG: [],
  };
}

function getKgSyncSiteConfig() {
  try {
    return require("../app-kit/site-config").loadSiteConfig();
  } catch {
    return { nodes: {}, endpoints: {} };
  }
}

function resolveWaymarkBaseUrl(siteConfig) {
  const waymarkCfg = (siteConfig && siteConfig.waymark) || {};
  const raw = String(waymarkCfg.baseUrl || process.env.POCKET_CLOUD_WAYMARK_URL || "").trim();
  if (raw) return raw.replace(/\/+$/, "");
  const redir = String((siteConfig && siteConfig.endpoints && siteConfig.endpoints.waymarkRedirectUri) || "").trim();
  if (redir) {
    try {
      const u = new URL(redir);
      const basePath = u.pathname.replace(/\/(?:auth|oauth|callback).*$/i, "").replace(/\/+$/, "") || "/waymark";
      return `${u.origin}${basePath}`;
    } catch {}
  }
  return "http://pocket-cloud.local:8080/waymark";
}

function httpsJsonRequest(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return reject(err);
    }
    const req = https.request(
      parsed,
      { method, timeout: timeoutMs, headers: { Accept: "application/json", ...headers } },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`HTTP ${res.statusCode} for ${urlStr}`));
          }
          try {
            resolve(raw ? JSON.parse(raw) : {});
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Timeout after ${timeoutMs}ms: ${urlStr}`)));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function extractWaymarkSheetId(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const hashMatch = s.match(/(?:\/#|%23)\/(?:sheet|public)\/([a-zA-Z0-9_-]{15,64})/);
  if (hashMatch) return hashMatch[1];
  const docsMatch = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{15,64})/);
  if (docsMatch) return docsMatch[1];
  if (/^[a-zA-Z0-9_-]{20,64}$/.test(s)) return s;
  return null;
}

function inferWaymarkTemplateHint(name, headers = []) {
  const lowerName = String(name || "").toLowerCase();
  const lowerHeaders = (Array.isArray(headers) ? headers : []).map((h) => String(h || "").trim().toLowerCase());
  const has = (re) => lowerHeaders.some((h) => re.test(h));
  if (lowerName.includes("mental palace")) return "mental-palace";
  if (has(/^(link|url)$/) && has(/^(name|title)$/)) return "linker";
  if (has(/^(title|headline|post)$/) && has(/^(doc|document|google.?doc)$/)) return "blog";
  if (has(/^(task|item|issue)$/) && has(/^(stage|status|column|state)$/)) return "kanban";
  if (has(/^(title|topic)$/) && has(/^(content|body|answer)$/)) return "knowledge";
  if (lowerName.includes("vault") || lowerName.includes("password")) return "vault";
  if (lowerName.includes("floor plan") || lowerName.includes("floorplan")) return "floorplan";
  if (lowerName.includes("tracker") || lowerName.includes("calorie") || lowerName.includes("budget") || lowerName.includes("weight")) return "tracker";
  if (lowerName.includes("recipe") || lowerName.includes("taco") || lowerName.includes("salmon") || lowerName.includes("cookie")) return "recipe";
  if (lowerName.includes("social")) return "social";
  if (lowerName.includes("arcade")) return "arcade";
  if (lowerName.includes("blog")) return "blog";
  if (lowerName.includes("work board") || lowerName.includes("roadmap") || lowerName.includes("upgrades")) return "kanban";
  return "sheet";
}

function summarizeWaymarkRows(templateHint, headers = [], rows = []) {
  const dataRows = Array.isArray(rows) ? rows.slice(1).filter((r) => Array.isArray(r) && r.some((c) => String(c || "").trim())) : [];
  if (templateHint === "blog") {
    const titleIdx = Math.max(0, headers.findIndex((h) => /title|headline|post/i.test(h)));
    const statusIdx = headers.findIndex((h) => /status|state|published/i.test(h));
    const recent = dataRows.slice(-4).reverse().map((r) => {
      const t = String(r[titleIdx] || "").trim().replace(/\s+/g, " ");
      const st = statusIdx >= 0 ? String(r[statusIdx] || "Draft").trim() : "";
      return st ? `${t} (${st})` : t;
    }).filter(Boolean);
    return `${dataRows.length} posts${recent.length ? `: ${recent.join(" | ")}` : ""}`.slice(0, 280);
  }
  if (templateHint === "kanban") {
    const taskIdx = Math.max(0, headers.findIndex((h) => /task|title|name/i.test(h)));
    const stageIdx = headers.findIndex((h) => /stage|status|state/i.test(h));
    const active = dataRows.filter((r) => stageIdx < 0 || !/^(done|rejected|archived|closed)$/i.test(String(r[stageIdx] || "").trim()));
    const sample = active.slice(0, 3).map((r) => String(r[taskIdx] || "").trim().slice(0, 48)).filter(Boolean);
    return `${dataRows.length} items (${active.length} active)${sample.length ? `: ${sample.join(" | ")}` : ""}`.slice(0, 280);
  }
  if (templateHint === "linker") {
    const nameIdx = Math.max(0, headers.findIndex((h) => /name|title/i.test(h)));
    const names = dataRows.map((r) => String(r[nameIdx] || "").trim()).filter(Boolean);
    return `${names.length} linked sheets${names.length ? `: ${names.join(", ")}` : ""}`.slice(0, 280);
  }
  if (templateHint === "knowledge") {
    const titleIdx = Math.max(0, headers.findIndex((h) => /title|topic/i.test(h)));
    const titles = dataRows.map((r) => String(r[titleIdx] || "").trim()).filter(Boolean).slice(0, 4);
    return `${dataRows.length} entries${titles.length ? `: ${titles.join(" | ")}` : ""}`.slice(0, 280);
  }
  return `${dataRows.length} rows (${headers.slice(0, 6).join(", ")})`.slice(0, 280);
}

async function resolveGoogleTokenFromFile(tokenPath, hostTokenData = {}) {
  const tokenData = readJsonIfExists(tokenPath);
  if (!tokenData) return null;
  const expiryMs = Number(tokenData.expiry_date || 0);
  let accessToken = tokenData.access_token || null;
  if (!accessToken || !Number.isFinite(expiryMs) || Date.now() >= expiryMs - 60_000) {
    const clientId = tokenData.client_id || hostTokenData.client_id;
    const clientSecret = tokenData.client_secret || hostTokenData.client_secret;
    if (!tokenData.refresh_token || !clientId || !clientSecret) return accessToken;
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokenData.refresh_token,
      client_id: clientId,
      client_secret: clientSecret,
    }).toString();
    const refreshed = await httpsJsonRequest("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      timeoutMs: 6000,
    });
    if (refreshed && refreshed.access_token) accessToken = refreshed.access_token;
  }
  if (!accessToken) return null;
  const about = await httpsJsonRequest("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)", {
    headers: { Authorization: `Bearer ${accessToken}` },
    timeoutMs: 5000,
  });
  return {
    email: (about && about.user && about.user.emailAddress) || tokenData.account_email || "unknown",
    accessToken,
  };
}

async function collectWaymarkDriveData({ siteConfig = null, gcloudDir = path.join(os.homedir(), ".config", "gcloud") } = {}) {
  if (!fs.existsSync(gcloudDir)) return { ok: false, reason: "gcloud dir missing" };
  const waymarkCfg = (siteConfig && siteConfig.waymark) || {};
  const waymarkBaseUrl = resolveWaymarkBaseUrl(siteConfig);
  const primaryLinkerSheetId = waymarkCfg.primaryLinkerSheetId || null;
  const primaryAccount = waymarkCfg.primaryAccount || null;
  const blogSheetId = waymarkCfg.blogSheetId || null;

  const hostTokenData = readJsonIfExists(path.join(gcloudDir, "waymark-oauth-token.json")) || {};
  const tokenFiles = fs.readdirSync(gcloudDir)
    .filter((f) => f.startsWith("waymark-oauth-token") && f.endsWith(".json"))
    .map((f) => path.join(gcloudDir, f));
  if (!tokenFiles.length) return { ok: false, reason: "no waymark oauth tokens" };

  const accounts = [];
  for (const tf of tokenFiles) {
    try {
      const resolved = await resolveGoogleTokenFromFile(tf, hostTokenData);
      if (resolved && resolved.accessToken && !accounts.some((a) => a.email === resolved.email)) {
        accounts.push(resolved);
      }
    } catch {}
  }
  if (!accounts.length) return { ok: false, reason: "no valid waymark oauth accounts" };
  if (primaryAccount) {
    accounts.sort((a, b) => (a.email === primaryAccount ? -1 : b.email === primaryAccount ? 1 : 0));
  }

  const sheetsById = new Map();
  const linkerLinks = [];
  const tokenBySheetId = new Map();

  for (const acc of accounts) {
    try {
      const q = encodeURIComponent("mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false");
      const fields = encodeURIComponent("files(id,name,modifiedTime,webViewLink)");
      const list = await httpsJsonRequest(
        `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=100&orderBy=modifiedTime%20desc&fields=${fields}`,
        { headers: { Authorization: `Bearer ${acc.accessToken}` }, timeoutMs: 7000 }
      );
      for (const f of Array.isArray(list.files) ? list.files : []) {
        if (!f || !f.id || !f.name) continue;
        if (String(f.name).startsWith(".waymark-")) continue;
        const isPinned = f.id === primaryLinkerSheetId || f.id === blogSheetId;
        if (!isPinned && /(?:\btests?\b|^abe test$)/i.test(String(f.name).trim())) continue;
        if (!tokenBySheetId.has(f.id)) tokenBySheetId.set(f.id, acc.accessToken);
        if (!sheetsById.has(f.id)) {
          sheetsById.set(f.id, {
            id: f.id,
            name: f.name,
            account: acc.email,
            modifiedTime: f.modifiedTime || null,
            sheetsUrl: f.webViewLink || `https://docs.google.com/spreadsheets/d/${f.id}/edit`,
            waymarkUrl: `${waymarkBaseUrl}/#/sheet/${f.id}`,
            isPrimaryLinker: f.id === primaryLinkerSheetId,
            isPrimaryBlog: f.id === blogSheetId,
            linkedFromPrimaryLinker: false,
            templateHint: inferWaymarkTemplateHint(f.name, []),
            headers: [],
            rowCount: null,
            summary: null,
            description: null,
          });
        }
      }
    } catch {}
  }

  const primaryToken = (primaryLinkerSheetId && tokenBySheetId.get(primaryLinkerSheetId)) || accounts[0].accessToken;
  if (primaryLinkerSheetId && primaryToken) {
    try {
      let linkerName = null;
      if (!sheetsById.has(primaryLinkerSheetId)) {
        try {
          const meta = await httpsJsonRequest(
            `https://sheets.googleapis.com/v4/spreadsheets/${primaryLinkerSheetId}?fields=properties.title`,
            { headers: { Authorization: `Bearer ${primaryToken}` }, timeoutMs: 5000 }
          );
          linkerName = meta && meta.properties && meta.properties.title ? meta.properties.title : null;
        } catch {}
      }
      const linkerVals = await httpsJsonRequest(
        `https://sheets.googleapis.com/v4/spreadsheets/${primaryLinkerSheetId}/values/A1:H100`,
        { headers: { Authorization: `Bearer ${primaryToken}` }, timeoutMs: 6000 }
      );
      const rows = Array.isArray(linkerVals.values) ? linkerVals.values : [];
      const headers = Array.isArray(rows[0]) ? rows[0] : [];
      const nameIdx = Math.max(0, headers.findIndex((h) => /name|title/i.test(h)));
      const descIdx = headers.findIndex((h) => /desc/i.test(h));
      const linkIdx = headers.findIndex((h) => /link|url/i.test(h));
      const typeIdx = headers.findIndex((h) => /type/i.test(h));
      const tagsIdx = headers.findIndex((h) => /tag/i.test(h));
      if (!sheetsById.has(primaryLinkerSheetId)) {
        sheetsById.set(primaryLinkerSheetId, {
          id: primaryLinkerSheetId,
          name: linkerName || "Waymark Primary Linker",
          account: primaryAccount || accounts[0].email,
          modifiedTime: null,
          sheetsUrl: `https://docs.google.com/spreadsheets/d/${primaryLinkerSheetId}/edit`,
          waymarkUrl: `${waymarkBaseUrl}/#/sheet/${primaryLinkerSheetId}`,
          isPrimaryLinker: true,
          isPrimaryBlog: false,
          linkedFromPrimaryLinker: false,
          templateHint: "linker",
          headers: [],
          rowCount: null,
          summary: null,
          description: "Primary Waymark Linker hub",
        });
      }
      const existingLinker = sheetsById.get(primaryLinkerSheetId);
      if (existingLinker) {
        existingLinker.isPrimaryLinker = true;
        existingLinker.templateHint = "linker";
        existingLinker.headers = headers;
        existingLinker.rowCount = Math.max(0, rows.length - 1);
        existingLinker.summary = summarizeWaymarkRows("linker", headers, rows);
      }
      for (const r of rows.slice(1)) {
        if (!Array.isArray(r) || linkIdx < 0) continue;
        const targetId = extractWaymarkSheetId(r[linkIdx]);
        if (!targetId) continue;
        const linkName = String(r[nameIdx] || "").trim() || targetId;
        const description = descIdx >= 0 ? String(r[descIdx] || "").trim() : "";
        const linkType = typeIdx >= 0 ? String(r[typeIdx] || "").trim() : "";
        const tags = tagsIdx >= 0 ? String(r[tagsIdx] || "").split(",").map((s) => s.trim()).filter(Boolean) : [];
        linkerLinks.push({ sheetId: targetId, name: linkName, description, linkType, tags });
        const existing = sheetsById.get(targetId);
        if (existing) {
          existing.linkedFromPrimaryLinker = true;
          if (description) existing.description = description;
        } else {
          sheetsById.set(targetId, {
            id: targetId,
            name: linkName,
            account: primaryAccount || accounts[0].email,
            modifiedTime: null,
            sheetsUrl: `https://docs.google.com/spreadsheets/d/${targetId}/edit`,
            waymarkUrl: `${waymarkBaseUrl}/#/sheet/${targetId}`,
            isPrimaryLinker: false,
            isPrimaryBlog: targetId === blogSheetId,
            linkedFromPrimaryLinker: true,
            templateHint: inferWaymarkTemplateHint(linkName, []),
            headers: [],
            rowCount: null,
            summary: null,
            description: description || null,
          });
        }
      }
    } catch {}
  }

  const highSignalRe = /(blog|work board|roadmap|upgrades|knowledge|vault|floor plan|calorie|mental palace|grocery|recipe|organizer|community|social|arcade|ai context|brainstorm inbox)/i;
  const priorityRe = /(ai context|brainstorm inbox)/i;
  const inspectCandidates = [...sheetsById.values()]
    .filter((s) => !s.isPrimaryLinker && (s.isPrimaryBlog || s.linkedFromPrimaryLinker || highSignalRe.test(s.name)))
    .sort((a, b) => {
      const pa = priorityRe.test(a.name) ? 0 : a.isPrimaryBlog ? 1 : a.linkedFromPrimaryLinker ? 2 : 3;
      const pb = priorityRe.test(b.name) ? 0 : b.isPrimaryBlog ? 1 : b.linkedFromPrimaryLinker ? 2 : 3;
      return pa - pb;
    })
    .slice(0, 20);

  for (const sh of inspectCandidates) {
    const tok = tokenBySheetId.get(sh.id) || primaryToken;
    if (!tok) continue;
    try {
      const vals = await httpsJsonRequest(
        `https://sheets.googleapis.com/v4/spreadsheets/${sh.id}/values/A1:H35`,
        { headers: { Authorization: `Bearer ${tok}` }, timeoutMs: 5000 }
      );
      const rows = Array.isArray(vals.values) ? vals.values : [];
      const headers = Array.isArray(rows[0]) ? rows[0] : [];
      sh.headers = headers;
      sh.rowCount = Math.max(0, rows.length - 1);
      sh.templateHint = inferWaymarkTemplateHint(sh.name, headers);
      sh.summary = summarizeWaymarkRows(sh.templateHint, headers, rows);
    } catch {}
  }

  return {
    ok: true,
    primaryLinkerSheetId,
    blogSheetId,
    primaryAccount,
    sheets: [...sheetsById.values()],
    linkerLinks,
  };
}

function getDefaultSingletons() {
  const siteNodes = (getKgSyncSiteConfig().nodes) || {};
  return [
    {
      id: "mosquitto",
      label: "mosquitto",
      defaultHost: siteNodes.mqttNode || "node-1",
      port: 1883,
      script: "scripts/mqtt-ctl.sh",
      description: "Active-standby Mosquitto MQTT broker singleton",
      dependsOn: [],
    },
    {
      id: "zigbee2mqtt",
      label: "zigbee2mqtt",
      defaultHost: siteNodes.z2mNode || "node-2",
      port: 8081,
      script: "scripts/zigbee2mqtt-ctl.sh",
      description: "Active-standby Zigbee2MQTT coordinator singleton (ZStack3x0 via ser2net :6638)",
      dependsOn: ["singleton:mosquitto"],
    },
    {
      id: "node-red",
      label: "node-red",
      defaultHost: siteNodes.nodeRedNode || "node-3",
      port: 1880,
      script: "scripts/node-red-ctl.sh",
      description: "Active-standby Node-RED automation singleton",
      dependsOn: ["singleton:mosquitto"],
    },
  ];
}
const DEFAULT_SINGLETONS = getDefaultSingletons();

const DOCKER_STANDBY_TARGETS = {
  mqtt: "singleton:mosquitto",
  "docker-zigbee2mqtt": "singleton:zigbee2mqtt",
  "docker-node-red": "singleton:node-red",
};

const KNOWN_DOCKER_APPS = new Set([
  "autoheal",
  "frigate",
  "homeassistant",
  "pocket-gamepad",
  "portainer_agent",
  "steam-headless",
  "zigbee2mqtt-ser2net",
  "docker-node-red",
  "docker-zigbee2mqtt",
  "mqtt",
]);

const CANONICAL_TOPICS = [
  { topic: "pocketcloud/v1/media/#", description: "Normalized media provider, target, session & resume state events" },
  { topic: "pocketcloud/v1/events/#", description: "Normalized cluster & smart-home app events" },
  { topic: "pocketcloud/v1/cmd/#", description: "Cross-node command topics for apps, targets & sessions" },
  { topic: "zigbee2mqtt/#", description: "Zigbee2MQTT live device state, bridge, and /set control topics" },
  { topic: "frigate/#", description: "Frigate NVR person/object/face events and camera availability" },
];

const KNOWN_MCP_TOOLS = [
  "cluster_status",
  "node_exec",
  "cluster_broadcast",
  "cluster_dispatch",
  "node_service",
  "node_logs",
  "node_files",
  "node_deploy",
  "cluster_update",
  "node_hardware",
  "node_android",
  "bt_mesh",
  "device_preflight",
  "device_scrub",
  "cluster_sync",
  "cluster_doctor",
  "cluster_verify",
  "cluster_apps",
  "cluster_energy",
  "cluster_cleanup",
  "cluster_agy",
  "cluster_guardian",
  "cluster_mqtt_profile",
  "cluster_graph",
  "cluster_media",
  "cluster_sound",
  "cluster_home",
  "cluster_gamepad",
  "cluster_cad",
];

async function firstSuccessfulJson(urls, fetchJson, timeoutMs = 3500) {
  for (const url of urls.filter(Boolean)) {
    try {
      const data = await fetchJson(url, timeoutMs);
      if (data && typeof data === "object") {
        return { url, data };
      }
    } catch {}
  }
  return null;
}

function normalizeFleetNode(n, invHost) {
  const nodeId = n.nodeId || n.id;
  const s = n.status && typeof n.status === "object" ? n.status : {};
  const inv = n.inventory && typeof n.inventory === "object" ? n.inventory : invHost || {};
  const platform =
    n.platform ||
    s.platform ||
    inv.platform ||
    (String(nodeId || "").startsWith("android-") ? "android" : "linux");
  const lanIp = n.lanIp || s.lanIp || inv.lanIp || null;
  const tailscaleIp = n.tailscaleIp || s.tailscaleIp || inv.tailscaleIp || null;
  const roles = Array.isArray(n.roles) && n.roles.length ? n.roles : inv.roles || [];
  const capabilities =
    Array.isArray(n.capabilities) && n.capabilities.length ? n.capabilities : inv.capabilities || [];
  const agentPort = n.port || n.agentPort || s.port || inv.agentPort || 8080;

  const nodeClass = n.nodeClass || s.nodeClass || inv.nodeClass || getNodeClass({ roles });
  const powerMode = n.powerMode || s.powerMode || inv.powerMode || getPowerMode({ nodeClass, roles });
  const isEndpoint = Boolean(n.isEndpoint || s.isEndpoint || isUserEndpoint({ nodeClass, roles }));
  const online = Boolean(n.online);
  const presence = n.presence || getNodePresence({ online, nodeClass, roles }).state;

  return {
    nodeId,
    online,
    platform,
    lanIp,
    tailscaleIp,
    mdnsHost: n.hostname || inv.mdnsHost || null,
    roles,
    nodeClass,
    powerMode,
    isEndpoint,
    presence,
    capabilities,
    agentPort,
    ramMB: s.ramMB || (n.mem && n.mem.totalMB) || null,
    availRamMB: s.availRamMB || (n.mem && n.mem.availableMB) || null,
    cores: s.cores || (n.cpu && n.cpu.cores) || null,
    battery: s.battery || n.battery || null,
    osModel: n.osModel || inv.model || null,
    agentVersion: n.version || s.version || inv.agentVersion || null,
    hostedApps: Array.isArray(s.hostedApps) ? s.hostedApps : [],
    dockerContainers: Array.isArray(s.dockerContainers) ? s.dockerContainers : [],
  };
}

function resolveCanonicalTargetId(t, store, hostsById) {
  const rawId = String(t.id || "").trim();
  if (!rawId) return null;
  if (rawId.includes(":")) return rawId;
  const kind = String(t.kind || t.driver || "").toLowerCase();
  if (kind === "kodi" && store.getNode(`media_target:kodi:${rawId}`)) {
    return `kodi:${rawId}`;
  }
  if ((kind === "desktop" || kind === "vlc" || kind === "vlc-desktop") && store.getNode(`media_target:vlc:${rawId}`)) {
    return `vlc:${rawId}`;
  }
  if (hostsById.has(rawId) || store.getNode(`host:${rawId}`)) {
    if (kind === "kodi") return `kodi:${rawId}`;
    if (kind === "desktop" || kind === "vlc" || kind === "vlc-desktop") return `vlc:${rawId}`;
    return rawId;
  }
  return rawId;
}

function ensureClusterPowerNode(store) {
  let sitePlug = "";
  try {
    const sc = require("../app-kit/site-config").loadSiteConfig();
    const hp = (sc && sc.houseProfile) || {};
    const topicPlug = sc && sc.energyTopic ? String(sc.energyTopic).split("/").pop() : "";
    sitePlug = hp.clusterPowerPlug || topicPlug || "";
  } catch {}
  if (!store.getNode("device:cluster_power")) {
    const aliases = ["cluster-power", "switch.cluster_power", "Pocket Cloud Cluster Power"];
    if (sitePlug && !aliases.includes(sitePlug)) aliases.push(sitePlug);
    store.upsertNode({
      id: "device:cluster_power",
      type: "device",
      label: sitePlug || "Cluster Power",
      aliases,
      tags: ["z2m", "critical_plug", "energy_meter"],
      attrs: {
        source: "z2m",
        criticalWarning: CRITICAL_PLUG_IDS["cluster-power"] || Object.values(CRITICAL_PLUG_IDS)[0] || "Critical Cluster Power plug",
      },
    });
  }
}

function ingestNodeRedFlows(store, flows) {
  if (!Array.isArray(flows)) return false;
  const tabs = new Map(flows.filter((x) => x && x.type === "tab").map((t) => [t.id, t]));
  const byId = new Map(flows.filter((x) => x && x.id).map((x) => [x.id, x]));
  const subflows = new Map(flows.filter((x) => x && x.type === "subflow").map((s) => [s.id, s]));

  function resolveTopicToNodeId(rawTopic) {
    const clean = String(rawTopic || "")
      .replace(/^zigbee2mqtt\//i, "")
      .replace(/\/set$/i, "")
      .trim();
    if (!clean || clean.includes("#") || clean.includes("ser2net")) return null;
    const slug = slugify(clean);
    if (!slug) return null;
    if (store.getNode(`device_group:${slug}`)) return `device_group:${slug}`;
    if (store.getNode(`device:${slug}`)) return `device:${slug}`;
    return null;
  }

  function resolveHaEntityToNodeId(entityId) {
    const raw = String(entityId || "").trim();
    if (!raw) return null;
    const slug = slugify(raw.includes(".") ? raw.split(".").slice(1).join("_") : raw);
    if (store.getNode(`device:${slug}`)) return `device:${slug}`;
    if (store.getNode(`device_group:${slug}`)) return `device_group:${slug}`;
    return null;
  }

  for (const [tabId, tab] of tabs.entries()) {
    if (tab.disabled) continue;
    const items = flows.filter((x) => x && x.z === tabId);
    const autoId = `automation:nodered_${slugify(tab.label || tabId)}`;
    const isGlobalLockAll = String(tab.label || "").toLowerCase().includes("all buttons lock");

    const triggerDeviceIds = new Set();
    const targetNodeIds = new Set();

    for (const src of items.filter((x) => x.type === "mqtt in")) {
      const triggerId = resolveTopicToNodeId(src.topic);
      if (!triggerId) continue;
      triggerDeviceIds.add(triggerId);

      // BFS downstream from mqtt-in node
      const seen = new Set([src.id]);
      const q = [src.id];
      const perTriggerTargets = new Set();

      while (q.length > 0) {
        const cur = byId.get(q.shift());
        if (!cur) continue;

        if (cur.type === "mqtt out" && cur.topic) {
          const tid = resolveTopicToNodeId(cur.topic);
          if (tid && tid !== triggerId) perTriggerTargets.add(tid);
        }
        if (String(cur.type || "").startsWith("subflow:")) {
          const instanceTopics = new Set();
          for (const envItem of cur.env || []) {
            if (envItem && envItem.value && String(envItem.value).includes("zigbee2mqtt/")) {
              const tid = resolveTopicToNodeId(envItem.value);
              if (tid && tid !== triggerId) instanceTopics.add(tid);
            }
          }
          if (instanceTopics.size === 0) {
            const subDef = subflows.get(cur.type.slice("subflow:".length));
            if (subDef && Array.isArray(subDef.env)) {
              for (const envItem of subDef.env) {
                if (envItem && envItem.value && String(envItem.value).includes("zigbee2mqtt/")) {
                  const tid = resolveTopicToNodeId(envItem.value);
                  if (tid && tid !== triggerId) instanceTopics.add(tid);
                }
              }
            }
            const nameLow = String(cur.name || "").toLowerCase();
            if (nameLow.includes("sitting") && nameLow.includes("dining") && store.getNode("device_group:sitting_and_dining_lamps")) {
              instanceTopics.add("device_group:sitting_and_dining_lamps");
            }
          }
          for (const tid of instanceTopics) perTriggerTargets.add(tid);
        }
        if (cur.type === "api-call-service") {
          for (const eid of cur.entityId || []) {
            const tid = resolveHaEntityToNodeId(eid);
            if (tid) perTriggerTargets.add(tid);
          }
        }
        const scriptText = [cur.func, JSON.stringify(cur.rules || "")].filter(Boolean).join("\n");
        for (const m of scriptText.matchAll(/zigbee2mqtt\/([^"'`\\\n]+?)(?:\/set)?(?=["'`\\]|$)/g)) {
          const tid = resolveTopicToNodeId(m[1]);
          if (tid && tid !== triggerId) perTriggerTargets.add(tid);
        }

        for (const wireGroup of cur.wires || []) {
          for (const nxt of wireGroup || []) {
            if (!seen.has(nxt)) {
              seen.add(nxt);
              q.push(nxt);
            }
          }
        }
      }

      for (const tid of perTriggerTargets) {
        targetNodeIds.add(tid);
        store.upsertEdge({
          from: tid,
          to: triggerId,
          type: "CONTROLLED_BY",
          attrs: {
            source: "node-red",
            tab: tab.label,
            isGlobalLockAll,
            evidence: `Node-RED tab '${tab.label}': ${src.topic} -> ${tid}`,
          },
        });
      }
    }

    if (triggerDeviceIds.size > 0 || targetNodeIds.size > 0) {
      store.upsertNode({
        id: autoId,
        type: "automation",
        label: `Node-RED: ${tab.label}`,
        tags: ["node-red", "live_flow"],
        attrs: {
          source: "Node-RED",
          tabId,
          tabLabel: tab.label,
          triggerCount: triggerDeviceIds.size,
          targetCount: targetNodeIds.size,
        },
      });
      store.upsertEdge({ from: autoId, to: "singleton:node-red", type: "DEPENDS_ON" });
      for (const tr of triggerDeviceIds) {
        store.upsertEdge({ from: tr, to: autoId, type: "TRIGGERS", attrs: { source: "node-red", tab: tab.label } });
      }
      for (const tgt of targetNodeIds) {
        store.upsertEdge({ from: tgt, to: autoId, type: "CONTROLLED_BY", attrs: { source: "node-red", tab: tab.label } });
      }
    }
  }
  return true;
}

async function syncKnowledgeGraph({
  store,
  repoRoot = path.resolve(__dirname, "..", ".."),
  live = true,
  fleetOverview = null,
  homeOverview = null,
  skipInventoryFile = false,
  discState = null,
  soundOverview = null,
  profilerContext = null,
  nodeRedFlows = null,
  floorplan = null,
  bim = null,
  gameCasterOverview = null,
  cadPrinterStatus = null,
  commandCatalog = null,
  palaceData = null,
  waymarkDriveData = null,
  agentStudioChrono = null,
  clusterAgentUrl = process.env.CLUSTER_AGENT_URL || null,
  homeHubUrl = process.env.HOME_HUB_URL || null,
  discCasterUrl = process.env.DISC_CASTER_URL || null,
  soundCasterUrl = process.env.SOUND_CASTER_URL || null,
  mqttProfilerUrl = process.env.MQTT_PROFILER_URL || null,
  nodeRedUrl = process.env.NODERED_URL || null,
  gameCasterUrl = process.env.GAME_CASTER_URL || null,
  cadStudioUrl = process.env.CAD_STUDIO_URL || null,
  evenCasterUrl = process.env.EVEN_CASTER_URL || null,
  fetchJson = defaultFetchJson,
  runCollectors = null,
  disableLocalCollectors = false,
  riddlesDiaryDbPath = null,
  evenCasterPalacePath = null,
  driveIndexDbPath = null,
  householdContactsRows = null,
  householdContactsCachePath = null,
} = {}) {
  if (!store) throw new Error("syncKnowledgeGraph requires store");
  store.resetTopology();
  const sources = {
    inventory: false,
    catalog: false,
    houseModel: false,
    fleetLive: false,
    commandBusLive: false,
    homeHubLive: false,
    homeAssistantLive: false,
    discCasterLive: false,
    soundCasterLive: false,
    mqttProfilerLive: false,
    nodeRedLive: false,
    floorplanLive: false,
    bimLive: false,
    gameCasterLive: false,
    cadStudioLive: false,
    waymarkPalaceLive: false,
    waymarkDriveLive: false,
    agentStudioChrono: false,
  };

  // --- Layer 1: Deterministic Local Repo Ingestion ---
  const inv = skipInventoryFile ? null : readJsonIfExists(path.join(repoRoot, "inventory", "nodes.json"));
  const hostsById = new Map();
  if (inv && Array.isArray(inv.nodes)) {
    sources.inventory = true;
    for (const n of inv.nodes) {
      if (!n || !n.id) continue;
      hostsById.set(n.id, n);
      const nodeClass = getNodeClass(n);
      const powerMode = getPowerMode(n);
      const isEndpoint = isUserEndpoint(n);
      store.upsertNode({
        id: `host:${n.id}`,
        type: "host",
        label: n.id,
        aliases: [n.mdnsHost, n.lanIp, n.tailscaleIp].filter(Boolean),
        tags: [
          n.platform || "android",
          ...(n.roles || []),
          ...(n.capabilities || []),
          isEndpoint ? "user_endpoint" : null,
          isEndpoint && powerMode === "battery-mobile" ? "mobile_battery" : null,
        ].filter(Boolean),
        attrs: {
          nodeId: n.id,
          platform: n.platform || "android",
          nodeClass,
          powerMode,
          isEndpoint,
          roles: n.roles || [],
          capabilities: n.capabilities || [],
          lanIp: n.lanIp || null,
          tailscaleIp: n.tailscaleIp || null,
          mdnsHost: n.mdnsHost || null,
          agentPort: n.agentPort || 8080,
          online: null,
        },
      });
    }
  }

  // House model (floors, rooms, Z2M exact room hints, integrations, automations)
  const house = loadHouseCatalog(repoRoot);
  if (Array.isArray(house.FLOORS) && house.FLOORS.length) {
    sources.houseModel = true;
    for (const fl of house.FLOORS) {
      store.upsertNode({
        id: `floor:${fl.id}`,
        type: "floor",
        label: fl.name,
        attrs: { floorId: fl.id, level: fl.level },
      });
    }
  }
  if (Array.isArray(house.ROOMS)) {
    for (const r of house.ROOMS) {
      store.upsertNode({
        id: `room:${r.id}`,
        type: "room",
        label: r.name,
        aliases: [r.id, ...(r.aliases || [])],
        attrs: { roomId: r.id, floorId: r.floorId },
      });
      if (r.floorId) {
        store.upsertEdge({ from: `room:${r.id}`, to: `floor:${r.floorId}`, type: "LOCATED_IN" });
      }
    }
  }
  if (house.Z2M_EXACT_ROOM && typeof house.Z2M_EXACT_ROOM === "object") {
    for (const [devName, roomId] of Object.entries(house.Z2M_EXACT_ROOM)) {
      const slug = slugify(devName);
      const crit = isCriticalDeviceTarget(devName);
      const isLock = (house.DOOR_LOCK_NAMES || []).some((l) => l.toLowerCase() === devName.toLowerCase());
      store.upsertNode({
        id: `device:${slug}`,
        type: "device",
        label: devName,
        aliases: [slug],
        tags: ["z2m", crit.critical ? "critical_plug" : null, isLock ? "lock" : null].filter(Boolean),
        attrs: {
          source: "z2m",
          roomId,
          criticalWarning: crit.reason,
        },
      });
      store.upsertEdge({ from: `device:${slug}`, to: `room:${roomId}`, type: "LOCATED_IN" });
    }
  }

  // Ensure Cluster Power POWERS edges ONLY to always-on Android cluster phones (not battery-powered mobile endpoints)
  for (const [hostId, h] of hostsById.entries()) {
    const endpoint = isUserEndpoint(h);
    if ((h.platform || "android") === "android" && !endpoint) {
      ensureClusterPowerNode(store);
      store.upsertEdge({ from: "device:cluster_power", to: `host:${hostId}`, type: "POWERS" });
    } else if (endpoint && Array.isArray(store.state.edges)) {
      const targetId = `host:${hostId}`;
      store.state.edges = store.state.edges.filter(
        (e) => !(e && e.from === "device:cluster_power" && e.to === targetId && e.type === "POWERS")
      );
    }
  }

  // Integrations & Automations
  for (const integ of house.HA_INTEGRATIONS_CATALOG || []) {
    const id = `integration:${slugify(integ.name)}`;
    store.upsertNode({
      id,
      type: "integration",
      label: integ.name,
      attrs: { domain: integ.domain, host: integ.host, summary: integ.summary },
    });
  }
  for (const auto of house.HOUSE_AUTOMATIONS_CATALOG || []) {
    const id = `automation:${slugify(auto.name)}`;
    store.upsertNode({
      id,
      type: "automation",
      label: auto.name,
      attrs: { source: auto.source, trigger: auto.trigger, detail: auto.detail },
    });
  }

  // Singletons
  for (const s of DEFAULT_SINGLETONS) {
    const invHost = hostsById.get(s.defaultHost);
    store.upsertNode({
      id: `singleton:${s.id}`,
      type: "singleton",
      label: s.label,
      tags: ["singleton", "ha_active_standby"],
      attrs: {
        activeHost: s.defaultHost,
        lanIp: invHost ? invHost.lanIp : null,
        tailscaleIp: invHost ? invHost.tailscaleIp : null,
        port: s.port,
        script: s.script,
        description: s.description,
      },
    });
    if (invHost) {
      store.upsertEdge({ from: `host:${s.defaultHost}`, to: `singleton:${s.id}`, type: "HOSTS" });
    }
    for (const dep of s.dependsOn || []) {
      store.upsertEdge({ from: `singleton:${s.id}`, to: dep, type: "DEPENDS_ON" });
    }
  }

  // Canonical MQTT topics
  for (const t of CANONICAL_TOPICS) {
    store.upsertNode({
      id: `mqtt_topic:${t.topic}`,
      type: "mqtt_topic",
      label: t.topic,
      attrs: { topic: t.topic, description: t.description },
    });
    store.upsertEdge({ from: `mqtt_topic:${t.topic}`, to: "singleton:mosquitto", type: "DEPENDS_ON" });
  }
  store.upsertEdge({ from: "singleton:zigbee2mqtt", to: "mqtt_topic:zigbee2mqtt/#", type: "PUBLISHES_TO" });

  // Shared Libraries & Local Git / Version History State
  const gitState = inspectLocalGitState(repoRoot);
  const dirtyPaths = (gitState && gitState.dirtyPaths) || [];
  const sharedLibNames = new Set(["event-bus", "media-core", "knowledge-graph"]);
  try {
    const sharedDir = path.join(repoRoot, "shared");
    if (fs.existsSync(sharedDir)) {
      for (const ent of fs.readdirSync(sharedDir, { withFileTypes: true })) {
        if (ent.isDirectory()) sharedLibNames.add(ent.name);
      }
    }
  } catch {}
  for (const libName of sharedLibNames) {
    const prefix = `shared/${libName}/`;
    const libDirty = dirtyPaths.filter((p) => p.startsWith(prefix));
    store.upsertNode({
      id: `shared_lib:${libName}`,
      type: "shared_lib",
      label: libName,
      aliases: [`shared/${libName}`, libName],
      tags: ["shared_lib", libDirty.length > 0 ? "dirty" : "clean"],
      attrs: {
        libName,
        path: `shared/${libName}`,
        dirtyFilesCount: libDirty.length,
        dirtyFiles: libDirty.slice(0, 20),
      },
    });
  }

  // Catalog Apps
  const baseCatalog = readJsonIfExists(path.join(repoRoot, "apps", "catalog.json"));
  const localCatalog = readJsonIfExists(path.join(repoRoot, "inventory", "apps.local.json"));
  const catalog = baseCatalog ? { apps: { ...(baseCatalog.apps || {}) } } : null;
  if (catalog && localCatalog && localCatalog.apps) {
    for (const [k, ov] of Object.entries(localCatalog.apps)) {
      if (catalog.apps[k] && ov && typeof ov === "object") {
        catalog.apps[k] = {
          ...catalog.apps[k],
          ...ov,
          defaultEnv: { ...(catalog.apps[k].defaultEnv || {}), ...(ov.defaultEnv || {}) },
        };
      }
    }
  }
  const versionHistory = readJsonIfExists(path.join(repoRoot, "apps", "version-history.json"));
  const catalogAppNames = new Set();
  if (catalog && catalog.apps) {
    sources.catalog = true;
    for (const [appName, appDef] of Object.entries(catalog.apps)) {
      catalogAppNames.add(appName);
      const appNodeId = `app:${appName}`;
      const defHostId = appDef.defaultNode || null;
      const defHost = defHostId ? hostsById.get(defHostId) : null;
      const fallbackUrl =
        defHost && defHost.lanIp && appDef.port
          ? `http://${defHost.lanIp}:${appDef.port}${appDef.routePrefix || ""}`
          : appDef.routePrefix
            ? `http://pocket-cloud.local:8080${appDef.routePrefix}`
            : null;
      const histEntry = versionHistory && versionHistory.apps && versionHistory.apps[appName];
      const pkgJson = appDef.sourceDir
        ? readJsonIfExists(path.resolve(repoRoot, appDef.sourceDir, "package.json"))
        : null;
      const releases = histEntry && Array.isArray(histEntry.releases) ? histEntry.releases : [];
      const appDirty = dirtyPaths.filter((p) => p.startsWith(`apps/${appName}/`));
      const libs = Array.isArray(appDef.sharedLibs) ? appDef.sharedLibs : [];

      store.upsertNode({
        id: appNodeId,
        type: "app",
        label: appName,
        aliases: [appDef.displayName, appDef.hostname].filter(Boolean),
        tags: ["catalog_app", ...libs, appDirty.length > 0 ? "dirty" : null].filter(Boolean),
        attrs: {
          displayName: appDef.displayName || appName,
          version: appDef.version || (histEntry && histEntry.currentVersion) || null,
          catalogVersion: appDef.version || null,
          packageVersion: (pkgJson && pkgJson.version) || null,
          historyVersion: (histEntry && histEntry.currentVersion) || null,
          releaseCount: releases.length,
          lastRelease: releases.length ? releases[releases.length - 1] : null,
          releases: releases.slice(-8),
          dirtyFilesCount: appDirty.length,
          dirtyFiles: appDirty.slice(0, 20),
          port: appDef.port || null,
          routePrefix: appDef.routePrefix || null,
          healthPath: appDef.healthPath || null,
          defaultRole: appDef.defaultRole || null,
          defaultNode: defHostId,
          primaryHost: defHostId,
          url: fallbackUrl,
          sharedLibs: libs,
        },
      });
      if (defHostId && hostsById.has(defHostId)) {
        store.upsertEdge({ from: `host:${defHostId}`, to: appNodeId, type: "HOSTS" });
      }
      for (const libName of libs) {
        if (store.getNode(`shared_lib:${libName}`)) {
          store.upsertEdge({ from: appNodeId, to: `shared_lib:${libName}`, type: "USES_LIB" });
        }
      }
      if (libs.includes("event-bus") || (appDef.defaultEnv && appDef.defaultEnv.MQTT_HOST)) {
        store.upsertEdge({ from: appNodeId, to: "singleton:mosquitto", type: "DEPENDS_ON" });
        store.upsertEdge({ from: appNodeId, to: "mqtt_topic:pocketcloud/v1/events/#", type: "PUBLISHES_TO" });
      }
    }
  }

  // Canonical Polly (Polly Pocket Cloud) AI Assistant & Voice Copilot Identity
  const pollyAppTargets = [
    ["app:pocket-call", "SERVES"],
    ["app:even-caster", "SERVES"],
    ["app:paper-caster", "SERVES"],
    ["app:knowledge-graph", "SERVES"],
    ["shared_lib:context-router", "DEPENDS_ON"],
  ].filter(([targetId]) => Boolean(store.getNode(targetId)));
  const pollyFallbackHost =
    pollyAppTargets.length === 0
      ? Object.values(store.state.nodes).find((n) => n && n.type === "host")
      : null;
  if (pollyAppTargets.length > 0 || pollyFallbackHost) {
    store.upsertNode({
      id: "integration:polly_ai",
      type: "integration",
      label: "Polly (Polly Pocket Cloud)",
      aliases: [
        "Polly",
        "Polly Pocket Cloud",
        "Pocket Cloud AI",
        "Pocket Call AI",
        "AI Assistant",
        "AI Copilot",
      ],
      tags: ["ai", "assistant", "copilot", "polly", "voice", "pocket-cloud"],
      namespace: "cluster",
      privacyScope: "lan",
      attrs: {
        name: "Polly",
        fullName: "Polly Pocket Cloud",
        role: "Pocket Cloud AI Voice Assistant & Copilot",
        surfaces: ["pocket-call", "even-ai", "even-hud", "paper-caster", "web-agy"],
        summary:
          "Polly (Polly Pocket Cloud) is the canonical AI voice assistant, copilot, and engineering partner across the Pocket Cloud ecosystem.",
        temporalClass: "evergreen",
      },
    });
    for (const [targetId, edgeType] of pollyAppTargets) {
      store.upsertEdge({ from: "integration:polly_ai", to: targetId, type: edgeType });
    }
    if (pollyFallbackHost) {
      store.upsertEdge({ from: "integration:polly_ai", to: pollyFallbackHost.id, type: "RELATES_TO" });
    }
  }

  // Known Media Providers & Targets
  const syncSite = getKgSyncSiteConfig();
  const syncNodes = syncSite.nodes || {};
  const syncEps = syncSite.endpoints || {};
  const macHostId = syncNodes.macHost || "mac-host-1";
  const serverHostId = syncNodes.server || "server-1";
  const tvDownstairsId = syncNodes.tvDownstairs || "media-box-1";
  const tvUpstairsId = syncNodes.tvUpstairs || "media-box-2";
  const workstationHostId = syncNodes.workstation || "workstation-1";

  const macHost = hostsById.get(macHostId) || Array.from(hostsById.values()).find((h) => h.platform === "macos");
  store.upsertNode({
    id: "media_provider:disc-caster",
    type: "media_provider",
    label: "disc-caster",
    aliases: ["Disc Caster", "SuperDrive"],
    tags: ["media", "dvd", "cd", "hls", "resume"],
    attrs: {
      appId: "disc-caster",
      hostId: macHost ? macHost.nodeId : macHostId,
      url: macHost && macHost.lanIp ? `http://${macHost.lanIp}:8095/disc-caster` : (syncEps.discCasterUrl || "http://127.0.0.1:8095/disc-caster"),
    },
  });
  store.upsertEdge({ from: "media_provider:disc-caster", to: "app:disc-caster", type: "DEPENDS_ON" });
  store.upsertEdge({ from: "media_provider:disc-caster", to: "mqtt_topic:pocketcloud/v1/media/#", type: "PUBLISHES_TO" });

  const serverHost = hostsById.get(serverHostId) || Array.from(hostsById.values()).find((h) => (h.roles || []).includes("docker") || h.agentPort === 8088);
  store.upsertNode({
    id: "media_provider:sound-caster",
    type: "media_provider",
    label: "sound-caster",
    aliases: ["Sound Caster", "Whole House Audio", "Google Home Caster", "Intercom"],
    tags: ["media", "audio", "google-cast", "intercom", "tts"],
    attrs: {
      appId: "sound-caster",
      hostId: serverHost ? serverHost.nodeId : serverHostId,
      url: serverHost && serverHost.lanIp ? `http://${serverHost.lanIp}:3600/sound-caster` : (syncEps.soundCasterUrl || "http://127.0.0.1:3600/sound-caster"),
    },
  });
  if (store.getNode("app:sound-caster")) {
    store.upsertEdge({ from: "media_provider:sound-caster", to: "app:sound-caster", type: "DEPENDS_ON" });
  }
  store.upsertEdge({ from: "media_provider:sound-caster", to: "mqtt_topic:pocketcloud/v1/media/#", type: "PUBLISHES_TO" });

  const seededMediaTargets = [
    {
      id: `kodi:${tvDownstairsId}`,
      label: `Downstairs Kodi TV (${tvDownstairsId})`,
      hostId: tvDownstairsId,
      roomId: "sitting_room",
      aliases: ["downstairs tv", "sitting room tv", "living room tv", tvDownstairsId, "kodi downstairs"],
      driver: "kodi",
    },
    {
      id: `kodi:${tvUpstairsId}`,
      label: `Upstairs Kodi TV (${tvUpstairsId})`,
      hostId: tvUpstairsId,
      roomId: "bedroom",
      aliases: ["upstairs tv", "bedroom tv", tvUpstairsId, "kodi upstairs", "upstairs"],
      driver: "kodi",
    },
    {
      id: `vlc:${macHost ? macHost.nodeId : macHostId}`,
      label: "MacBook Pro Desktop VLC",
      hostId: macHost ? macHost.nodeId : macHostId,
      roomId: "office",
      aliases: ["mac vlc", "macbook", "desktop vlc"],
      driver: "vlc-desktop",
    },
    {
      id: "browser:web",
      label: "Browser Web Player",
      hostId: null,
      roomId: null,
      aliases: ["browser", "web player", "iphone", "safari"],
      driver: "browser",
    },
  ];
  for (const mt of seededMediaTargets) {
    const nodeId = `media_target:${mt.id}`;
    store.upsertNode({
      id: nodeId,
      type: "media_target",
      label: mt.label,
      aliases: [mt.id, ...(mt.aliases || [])],
      tags: ["media_target", mt.driver],
      attrs: {
        targetId: mt.id,
        driver: mt.driver,
        hostId: mt.hostId,
        roomId: mt.roomId,
      },
    });
    store.upsertEdge({ from: "media_provider:disc-caster", to: nodeId, type: "CASTS_TO" });
    if (mt.hostId && hostsById.has(mt.hostId)) {
      store.upsertEdge({ from: `host:${mt.hostId}`, to: nodeId, type: "HOSTS" });
    }
    if (mt.roomId) {
      store.upsertEdge({ from: nodeId, to: `room:${mt.roomId}`, type: "LOCATED_IN" });
    }
  }

  for (const toolName of KNOWN_MCP_TOOLS) {
    store.upsertNode({
      id: `tool:${toolName}`,
      type: "tool",
      label: toolName,
      tags: ["mcp_tool"],
      attrs: { server: "android-cluster" },
    });
  }

  // --- Layer 2: Live Cluster & Smart Home Ingestion ---
  let liveFleet = fleetOverview;
  if (live && !liveFleet) {
    const candidates = [
      clusterAgentUrl ? `${clusterAgentUrl.replace(/\/+$/, "")}/api/cluster/overview` : null,
      "http://pocket-cloud.local:8080/api/cluster/overview",
    ];
    for (const h of hostsById.values()) {
      if (h.lanIp && h.platform !== "macos") {
        candidates.push(`http://${h.lanIp}:${h.agentPort || 8080}/api/cluster/overview`);
      }
    }
    const res = await firstSuccessfulJson(candidates, fetchJson, 3500);
    if (res) liveFleet = res.data;
  }

  const webCandidateHosts = [];
  if (liveFleet && Array.isArray(liveFleet.nodes)) {
    sources.fleetLive = true;
    const activeAppUrls = new Map();
    const haLeaderId = liveFleet.ha && liveFleet.ha.leaderNodeId ? liveFleet.ha.leaderNodeId : null;

    for (const rawNode of liveFleet.nodes) {
      const invHost = hostsById.get(rawNode.nodeId || rawNode.id);
      const norm = normalizeFleetNode(rawNode, invHost);
      if (!norm.nodeId) continue;

      const isHaLeader = Boolean(haLeaderId && norm.nodeId === haLeaderId);
      store.upsertNode({
        id: `host:${norm.nodeId}`,
        type: "host",
        label: norm.nodeId,
        aliases: [norm.mdnsHost, norm.lanIp, norm.tailscaleIp].filter(Boolean),
        tags: [
          norm.platform,
          ...norm.roles,
          ...norm.capabilities,
          isHaLeader ? "ha_leader" : null,
          norm.isEndpoint ? "user_endpoint" : null,
          norm.isEndpoint && norm.powerMode === "battery-mobile" ? "mobile_battery" : null,
        ].filter(Boolean),
        attrs: {
          nodeId: norm.nodeId,
          online: norm.online,
          nodeClass: norm.nodeClass,
          powerMode: norm.powerMode,
          isEndpoint: norm.isEndpoint,
          presence: norm.presence,
          lanIp: norm.lanIp,
          tailscaleIp: norm.tailscaleIp,
          mdnsHost: norm.mdnsHost,
          agentPort: norm.agentPort,
          ramMB: norm.ramMB,
          availRamMB: norm.availRamMB,
          cores: norm.cores,
          battery: norm.battery,
          platform: norm.platform,
          roles: norm.roles,
          capabilities: norm.capabilities,
          osModel: norm.osModel,
          agentVersion: norm.agentVersion,
          haLeader: isHaLeader,
        },
      });

      if (norm.platform === "android" && !norm.isEndpoint) {
        ensureClusterPowerNode(store);
        store.upsertEdge({ from: "device:cluster_power", to: `host:${norm.nodeId}`, type: "POWERS" });
      } else if (norm.isEndpoint && Array.isArray(store.state.edges)) {
        const targetId = `host:${norm.nodeId}`;
        store.state.edges = store.state.edges.filter(
          (e) => !(e && e.from === "device:cluster_power" && e.to === targetId && e.type === "POWERS")
        );
      }
      if (norm.online && !norm.isEndpoint && norm.lanIp && norm.roles.includes("web") && norm.platform === "android") {
        webCandidateHosts.push(norm.lanIp);
      }

      // Path A: nested status.hostedApps (getFleetStatus & unit tests)
      for (const ha of norm.hostedApps) {
        if (!ha || !ha.name) continue;
        const running = ha.state === "run" || ha.running === true;
        if (!store.getNode(`app:${ha.name}`)) {
          store.upsertNode({
            id: `app:${ha.name}`,
            type: "app",
            label: ha.name,
            tags: ["hosted_app"],
            attrs: {
              port: ha.port || null,
              routePrefix: ha.routePrefix || `/${ha.name}`,
            },
          });
        }
        if (running) {
          store.upsertEdge({ from: `host:${norm.nodeId}`, to: `app:${ha.name}`, type: "HOSTS", attrs: { port: ha.port || null } });
          if (ha.name === "disc-caster" && norm.lanIp) {
            const url = `http://${norm.lanIp}:${ha.port || 8095}/disc-caster`;
            activeAppUrls.set("disc-caster", { url, host: norm.nodeId, lanIp: norm.lanIp });
          } else if (!activeAppUrls.has(ha.name) && norm.lanIp && ha.port) {
            activeAppUrls.set(ha.name, {
              url: `http://pocket-cloud.local:8080/${ha.name}`,
              directUrl: `http://${norm.lanIp}:${ha.port}/${ha.name}`,
              host: norm.nodeId,
            });
          }
        }
        const singletonMatch = DEFAULT_SINGLETONS.find((ds) => ds.id === ha.name);
        if (singletonMatch) {
          if (running) {
            const hostObj = store.getNode(`host:${norm.nodeId}`);
            store.upsertNode({
              id: `singleton:${singletonMatch.id}`,
              type: "singleton",
              label: singletonMatch.label,
              attrs: {
                activeHost: norm.nodeId,
                lanIp: norm.lanIp || (hostObj && hostObj.attrs && hostObj.attrs.lanIp) || null,
                tailscaleIp: norm.tailscaleIp || (hostObj && hostObj.attrs && hostObj.attrs.tailscaleIp) || null,
                port: singletonMatch.port,
                state: ha.state || "run",
              },
            });
            store.upsertEdge({ from: `host:${norm.nodeId}`, to: `singleton:${singletonMatch.id}`, type: "HOSTS" });
          } else if (ha.state === "down") {
            store.upsertEdge({ from: `host:${norm.nodeId}`, to: `singleton:${singletonMatch.id}`, type: "STANDBY_FOR" });
          }
        }
      }

      // Path A2: nested status.dockerContainers
      for (const dc of norm.dockerContainers) {
        if (!dc || !dc.name) continue;
        const dcId = `docker_container:${norm.nodeId}:${dc.name}`;
        store.upsertNode({
          id: dcId,
          type: "docker_container",
          label: `${dc.name} (${norm.nodeId})`,
          aliases: [dc.name],
          tags: ["docker", dc.state || "unknown"],
          attrs: {
            name: dc.name,
            hostId: norm.nodeId,
            image: dc.image || null,
            state: dc.state || null,
            status: dc.status || null,
          },
        });
        store.upsertEdge({ from: `host:${norm.nodeId}`, to: dcId, type: "HOSTS" });
      }
    }

    // Path B: top-level liveFleet.apps[] (from /api/cluster/overview)
    for (const appEntry of liveFleet.apps || []) {
      if (!appEntry || !appEntry.name || appEntry.name === "pocket-cloud") continue;
      const aName = appEntry.name;
      const instances = Array.isArray(appEntry.instances) ? appEntry.instances : [];
      const singletonMatch = DEFAULT_SINGLETONS.find((ds) => ds.id === aName);

      if (singletonMatch) {
        for (const inst of instances) {
          if (!inst || !inst.nodeId) continue;
          if (inst.state === "run") {
            const hostObj = store.getNode(`host:${inst.nodeId}`);
            store.upsertNode({
              id: `singleton:${singletonMatch.id}`,
              type: "singleton",
              label: singletonMatch.label,
              attrs: {
                activeHost: inst.nodeId,
                lanIp: inst.lanIp || (hostObj && hostObj.attrs && hostObj.attrs.lanIp) || null,
                tailscaleIp: inst.tailscaleIp || (hostObj && hostObj.attrs && hostObj.attrs.tailscaleIp) || null,
                port: appEntry.port || singletonMatch.port,
                version: appEntry.version || null,
                state: "run",
              },
            });
            store.upsertEdge({ from: `host:${inst.nodeId}`, to: `singleton:${singletonMatch.id}`, type: "HOSTS" });
          } else if (inst.state === "down") {
            store.upsertEdge({ from: `host:${inst.nodeId}`, to: `singleton:${singletonMatch.id}`, type: "STANDBY_FOR" });
          }
        }
        continue;
      }

      const isDocker =
        appEntry.runtime === "docker" ||
        KNOWN_DOCKER_APPS.has(aName) ||
        (!catalogAppNames.has(aName) && appEntry.system !== true && !(appEntry.routePrefix && appEntry.routePrefix.startsWith("/" + aName)));

      if (isDocker && !catalogAppNames.has(aName)) {
        for (const inst of instances) {
          if (!inst || !inst.nodeId) continue;
          const dcId = `docker_container:${inst.nodeId}:${aName}`;
          store.upsertNode({
            id: dcId,
            type: "docker_container",
            label: `${aName} (${inst.nodeId})`,
            aliases: [aName],
            tags: ["docker", inst.state || "unknown"],
            attrs: {
              name: aName,
              hostId: inst.nodeId,
              version: appEntry.version || null,
              port: appEntry.port || null,
              url: appEntry.url || inst.directUrl || null,
              state: inst.state || null,
            },
          });
          store.upsertEdge({ from: `host:${inst.nodeId}`, to: dcId, type: "HOSTS", attrs: { port: appEntry.port || null } });
          if (DOCKER_STANDBY_TARGETS[aName]) {
            store.upsertEdge({ from: dcId, to: DOCKER_STANDBY_TARGETS[aName], type: "STANDBY_FOR" });
          }
        }
        continue;
      }

      // Catalog / web app
      const runningInsts = instances.filter((i) => i && i.state === "run");
      const missingInsts = instances.filter((i) => i && i.state === "missing");
      const primaryInst = runningInsts[0] || instances[0] || null;
      const deployed = runningInsts.length > 0 || missingInsts.length === 0;
      const deployedVersions = {};
      for (const inst of instances) {
        if (inst && inst.nodeId && inst.version) {
          deployedVersions[inst.nodeId] = inst.version;
        }
      }
      const existingApp = store.getNode(`app:${aName}`);
      const prevLibs = (existingApp && existingApp.attrs && existingApp.attrs.sharedLibs) || [];
      const fallbackLibs = prevLibs.length ? prevLibs : FALLBACK_APP_SHARED_LIBS[aName] || [];

      store.upsertNode({
        id: `app:${aName}`,
        type: "app",
        label: aName,
        aliases: [appEntry.displayName, appEntry.hostname].filter(Boolean),
        tags: ["catalog_app", ...fallbackLibs],
        attrs: {
          displayName: appEntry.displayName || aName,
          version: (existingApp && existingApp.attrs && existingApp.attrs.version) || appEntry.version || null,
          fleetVersion: appEntry.version || null,
          deployedVersions,
          sharedLibs: fallbackLibs,
          port: appEntry.port || null,
          routePrefix: appEntry.routePrefix || `/${aName}`,
          url: appEntry.url || (primaryInst && primaryInst.directUrl) || null,
          directUrl: (primaryInst && primaryInst.directUrl) || appEntry.url || null,
          primaryHost: primaryInst ? primaryInst.nodeId : null,
          runningInstances: runningInsts.map((i) => i.nodeId),
          deployed,
        },
      });
      for (const libName of fallbackLibs) {
        if (store.getNode(`shared_lib:${libName}`)) {
          store.upsertEdge({ from: `app:${aName}`, to: `shared_lib:${libName}`, type: "USES_LIB" });
        }
      }
      for (const inst of runningInsts) {
        if (store.getNode(`host:${inst.nodeId}`)) {
          store.upsertEdge({ from: `host:${inst.nodeId}`, to: `app:${aName}`, type: "HOSTS", attrs: { port: appEntry.port || null } });
        }
      }
      if (aName === "disc-caster" && primaryInst && primaryInst.lanIp) {
        activeAppUrls.set("disc-caster", {
          url: `http://${primaryInst.lanIp}:${appEntry.port || 8095}/disc-caster`,
          host: primaryInst.nodeId,
          lanIp: primaryInst.lanIp,
        });
      } else if (aName === "sound-caster") {
        store.upsertNode({
          id: "media_provider:sound-caster",
          type: "media_provider",
          label: "sound-caster",
          attrs: {
            deployed,
            hostId: primaryInst ? primaryInst.nodeId : serverHostId,
            url: (primaryInst && primaryInst.directUrl) || appEntry.url || null,
          },
        });
        store.upsertEdge({ from: "media_provider:sound-caster", to: "app:sound-caster", type: "DEPENDS_ON" });
      }
    }

    for (const [appName, info] of activeAppUrls.entries()) {
      const appNode = store.getNode(`app:${appName}`);
      if (appNode) {
        store.upsertNode({
          id: `app:${appName}`,
          type: "app",
          label: appName,
          attrs: { url: info.url, directUrl: info.directUrl || info.url, primaryHost: info.host },
        });
      }
      if (appName === "disc-caster") {
        store.upsertNode({
          id: "media_provider:disc-caster",
          type: "media_provider",
          label: "disc-caster",
          attrs: { url: info.url, hostId: info.host },
        });
      } else if (appName === "sound-caster") {
        store.upsertNode({
          id: "media_provider:sound-caster",
          type: "media_provider",
          label: "sound-caster",
          attrs: { url: info.directUrl || info.url, hostId: info.host },
        });
      }
    }

    // Ensure seeded media_targets link to their host nodes even when inventory.json is absent
    for (const mt of seededMediaTargets) {
      if (mt.hostId && store.getNode(`host:${mt.hostId}`)) {
        store.upsertEdge({ from: `host:${mt.hostId}`, to: `media_target:${mt.id}`, type: "HOSTS" });
      }
    }
  }

  // --- Live Home Hub overview ---
  let liveHome = homeOverview;
  if (live && !liveHome) {
    const urls = [
      homeHubUrl ? `${homeHubUrl.replace(/\/+$/, "")}/api/overview` : null,
      "http://pocket-cloud.local:8080/home-hub/api/overview",
      ...webCandidateHosts.slice(0, 3).map((ip) => `http://${ip}:3100/home-hub/api/overview`),
    ];
    const res = await firstSuccessfulJson(urls, fetchJson, 4000);
    if (res) liveHome = res.data;
  }
  if (liveHome && liveHome.house && Array.isArray(liveHome.house.floors)) {
    sources.homeHubLive = true;
    for (const fl of liveHome.house.floors) {
      store.upsertNode({
        id: `floor:${fl.id}`,
        type: "floor",
        label: fl.name,
        attrs: { floorId: fl.id, level: fl.level },
      });
      for (const r of fl.rooms || []) {
        store.upsertNode({
          id: `room:${r.id}`,
          type: "room",
          label: r.name,
          aliases: [r.id],
          attrs: { roomId: r.id, floorId: fl.id, deviceCount: (r.devices || []).length },
        });
        store.upsertEdge({ from: `room:${r.id}`, to: `floor:${fl.id}`, type: "LOCATED_IN" });
        for (const d of r.devices || []) {
          const isHa = d.source === "ha";
          const isStarProj = d.source === "tuya-bridge" && (d.target === "star-projector" || slugify(d.name || "") === "the_universe_star_projector");
          const devSlug = isHa
            ? `ha_${slugify(d.entityId || d.id || d.name)}`
            : isStarProj
              ? "star_projector"
              : slugify(d.name || d.id);
          if (!devSlug) continue;
          const crit = isCriticalDeviceTarget(d.entityId || d.name);
          const devId = `device:${devSlug}`;
          const st = d.state || {};
          store.upsertNode({
            id: devId,
            type: "device",
            label: (isHa ? d.displayName || d.name : d.name) || devSlug,
            aliases: [
              d.entityId,
              d.id,
              d.ieee,
              d.name,
              d.displayName,
              d.deviceName,
              d.manufacturer && d.name ? `${d.manufacturer} ${d.name}` : null,
              isStarProj ? "the universe" : null,
              isStarProj ? "SK20" : null,
              isStarProj ? "star projector" : null,
              isStarProj ? "tuya-bridge:star-projector" : null,
              devSlug,
            ].filter(Boolean),
            tags: [
              d.source || "z2m",
              isHa ? "home_assistant" : null,
              d.category || "device",
              d.integration || null,
              d.manufacturer ? slugify(d.manufacturer) : null,
              crit.critical ? "critical_plug" : null,
            ].filter(Boolean),
            attrs: {
              deviceId: d.deviceId || d.id,
              entityId: d.entityId || null,
              entityIds: Array.isArray(d.entityIds) ? d.entityIds : null,
              ieee: d.ieee || null,
              deviceType: d.type || null,
              deviceName: d.deviceName || null,
              manufacturer: d.manufacturer || null,
              modelId: d.modelId || null,
              integration: d.integration || null,
              source: d.source || "z2m",
              category: d.category || null,
              domain: d.category || null,
              roomId: r.id,
              roomName: r.name,
              capabilities: d.capabilities || null,
              controllable: isHa ? !["sensor", "binary_sensor"].includes(d.category) : true,
              state: st,
              power: typeof st.power === "number" ? st.power : null,
              battery: typeof st.battery === "number" ? st.battery : null,
              linkquality: typeof st.linkquality === "number" ? st.linkquality : null,
              availability: d.availability || null,
              criticalWarning: d.criticalWarning || crit.reason || null,
            },
          });
          store.upsertEdge({ from: devId, to: `room:${r.id}`, type: "LOCATED_IN" });
          if (d.source === "ble-bridge") {
            if (d.host && store.getNode(`host:${d.host}`)) {
              store.upsertEdge({
                from: devId,
                to: `host:${d.host}`,
                type: "CONTROLLED_BY",
                detail: `BLE GATT bridge on ${d.host}`,
              });
            }
            if (devSlug === "christmas_star") {
              const nrAuto =
                store.getNode("automation:nodered_christmas_tree_button") ||
                store.getNode("automation:christmas_tree_button");
              if (nrAuto) {
                store.upsertEdge({
                  from: devId,
                  to: nrAuto.id,
                  type: "CONTROLLED_BY",
                  detail: "Synced with Twinkly tree via Node-RED Christmas Tree Button flow",
                });
              }
            }
          }
          if (d.source === "tuya-bridge") {
            if (d.host && store.getNode(`host:${d.host}`)) {
              store.upsertEdge({
                from: devId,
                to: `host:${d.host}`,
                type: "CONTROLLED_BY",
                detail: `Tuya Local v3.3 bridge on ${d.host}`,
              });
            }
            if (devSlug === "star_projector" || d.target === "star-projector") {
              const nrAuto =
                store.getNode("automation:nodered_christmas_tree_button") ||
                store.getNode("automation:christmas_tree_button");
              if (nrAuto) {
                store.upsertEdge({
                  from: devId,
                  to: nrAuto.id,
                  type: "CONTROLLED_BY",
                  detail: "Synced with Twinkly tree via Node-RED Christmas Tree Button flow",
                });
              }
            }
          }
        }
      }
    }

    // Z2M Groups
    if (liveHome.zigbee && Array.isArray(liveHome.zigbee.groups)) {
      for (const g of liveHome.zigbee.groups) {
        if (!g || !g.friendlyName) continue;
        const gName = String(g.friendlyName).trim();
        const members = Array.isArray(g.members) ? g.members : [];
        if (gName === "default_bind_group" && members.length === 0) continue;
        const gSlug = slugify(gName);
        if (!gSlug) continue;
        const gId = `device_group:${gSlug}`;
        store.upsertNode({
          id: gId,
          type: "device_group",
          label: gName,
          aliases: [gSlug, g.friendlyName],
          tags: ["z2m_group"],
          attrs: {
            source: "z2m",
            roomId: g.roomId || "utility",
            memberCount: members.length,
            members,
          },
        });
        if (g.roomId && store.getNode(`room:${g.roomId}`)) {
          store.upsertEdge({ from: gId, to: `room:${g.roomId}`, type: "LOCATED_IN" });
        }
        for (const mName of members) {
          const mId = `device:${slugify(mName)}`;
          if (store.getNode(mId)) {
            store.upsertEdge({ from: mId, to: gId, type: "MEMBER_OF" });
          }
        }
      }
    }

    // Frigate Cameras
    if (liveHome.frigate && Array.isArray(liveHome.frigate.cameras)) {
      for (const cam of liveHome.frigate.cameras) {
        if (!cam || !cam.name) continue;
        const camId = `device:${slugify(cam.name)}`;
        const rtspUrl =
          Array.isArray(cam.producers) && cam.producers[0] && cam.producers[0].url
            ? cam.producers[0].url
            : null;
        store.upsertNode({
          id: camId,
          type: "device",
          label: cam.name,
          aliases: [cam.name, slugify(cam.name)],
          tags: ["frigate", "camera"],
          attrs: {
            source: "frigate",
            category: "camera",
            fps: cam.cameraFps ?? null,
            detectEnabled: Boolean(cam.detectEnabled),
            faceRecognition: Boolean(cam.faceRecognition),
            rtspUrl,
          },
        });
        const frigateContainerNode = Object.values(store.state.nodes).find(
          (n) => n && n.type === "docker_container" && n.attrs && n.attrs.name === "frigate"
        );
        const frigateRef = frigateContainerNode ? frigateContainerNode.id : "integration:frigate_nvr";
        if (store.getNode(frigateRef)) {
          store.upsertEdge({ from: camId, to: frigateRef, type: "DEPENDS_ON" });
        }
        store.upsertEdge({ from: camId, to: "mqtt_topic:frigate/#", type: "PUBLISHES_TO" });
      }
    }

    // Gamepad hosts & paired Stadia controllers
    const gpHosts = Array.isArray(liveHome.gamepad)
      ? liveHome.gamepad
      : liveHome.gamepad && Array.isArray(liveHome.gamepad.nodes)
        ? liveHome.gamepad.nodes
        : [];
    for (const gp of gpHosts) {
      if (!gp || !gp.nodeId) continue;
      const hNode = store.getNode(`host:${gp.nodeId}`);
      if (hNode) {
        hNode.attrs = {
          ...(hNode.attrs || {}),
          gamepadRoomId: gp.roomId || null,
          sunshineHost: Boolean(gp.sunshineHost),
          activeTargetId: gp.activeTargetId || null,
          routingMode: gp.routingMode || null,
        };
        if (gp.sunshineHost) {
          hNode.tags = Array.from(new Set([...(hNode.tags || []), "sunshine"]));
        }
      }
      const paired = gp.receiver && Array.isArray(gp.receiver.btPairedStadia) ? gp.receiver.btPairedStadia : [];
      for (const pad of paired) {
        if (!pad || (!pad.mac && !pad.name)) continue;
        const padId = `device:stadia_${slugify(pad.mac || pad.name)}`;
        store.upsertNode({
          id: padId,
          type: "device",
          label: pad.name || pad.mac,
          aliases: [pad.mac, pad.name].filter(Boolean),
          tags: ["gamepad", "bluetooth", "stadia"],
          attrs: {
            source: "gamepad",
            category: "gamepad",
            mac: pad.mac || null,
            pairedHost: gp.nodeId,
            activeTargetId: gp.activeTargetId || null,
            roomId: gp.roomId || null,
          },
        });
        if (store.getNode(`host:${gp.nodeId}`)) {
          store.upsertEdge({ from: padId, to: `host:${gp.nodeId}`, type: "DEPENDS_ON" });
        }
        if (gp.activeTargetId && store.getNode(`host:${gp.activeTargetId}`)) {
          store.upsertEdge({ from: `host:${gp.activeTargetId}`, to: padId, type: "CONTROLLED_BY" });
        }
        if (gp.roomId && store.getNode(`room:${gp.roomId}`)) {
          store.upsertEdge({ from: padId, to: `room:${gp.roomId}`, type: "LOCATED_IN" });
        }
      }
    }

    // Google Mesh WiFi integration & pucks
    if (liveHome.wifi && Array.isArray(liveHome.wifi.pucks) && liveHome.wifi.pucks.length > 0) {
      const wf = liveHome.wifi;
      const opt = wf.optimization || {};
      const m = opt.metrics || {};
      const wfMeshId = "integration:google_wifi_mesh";
      store.upsertNode({
        id: wfMeshId,
        type: "integration",
        label: "Google Mesh WiFi",
        aliases: ["google_wifi", "google mesh wifi", wf.rootIp].filter(Boolean),
        tags: ["wifi", "mesh", "network"],
        attrs: {
          rootIp: wf.rootIp || "",
          pucksOnline: m.pucksOnline ?? wf.pucks.filter((x) => x && x.online).length,
          pucksTotal: m.pucksTotal ?? wf.pucks.length,
          healthScore: opt.healthScore ?? null,
          doubleNat: Boolean(m.doubleNat),
          wiredLeafCount: m.wiredLeafCount ?? 0,
          upstreamGateway: m.upstreamGateway || null,
          zigbeeChannel: m.zigbeeChannel || null,
          wifiZigbeeCollision: Boolean(m.wifiZigbeeCollision),
        },
      });
      for (const puck of wf.pucks) {
        if (!puck || !puck.ip) continue;
        const pId = `device:wifi_puck_${slugify(puck.ip)}`;
        store.upsertNode({
          id: pId,
          type: "device",
          label: puck.name || `Google WiFi (${puck.ip})`,
          aliases: [puck.ip, puck.bssidPrefix, puck.name].filter(Boolean),
          tags: ["wifi", "wifi_puck", puck.groupRole || "leaf"],
          attrs: {
            source: "google_wifi",
            category: "wifi_puck",
            ip: puck.ip,
            groupRole: puck.groupRole || "leaf",
            modelId: puck.modelId || null,
            softwareVersion: puck.softwareVersion || null,
            lan0Link: Boolean(puck.lan0Link),
            ethernetLink: Boolean(puck.ethernetLink),
            ledIntensity: puck.ledIntensity ?? null,
            online: Boolean(puck.online),
            roomId: puck.roomId || null,
          },
        });
        store.upsertEdge({ from: pId, to: wfMeshId, type: "DEPENDS_ON" });
        if (puck.roomId && store.getNode(`room:${puck.roomId}`)) {
          store.upsertEdge({ from: pId, to: `room:${puck.roomId}`, type: "LOCATED_IN" });
        }
      }
    }

    if (liveHome.ecosystem && Array.isArray(liveHome.ecosystem.integrations)) {
      for (const integ of liveHome.ecosystem.integrations) {
        if (!integ || !integ.name) continue;
        store.upsertNode({
          id: `integration:${slugify(integ.name)}`,
          type: "integration",
          label: integ.name,
          attrs: { domain: integ.domain, host: integ.host, summary: integ.summary },
        });
      }
    }
    if (liveHome.ecosystem && Array.isArray(liveHome.ecosystem.automations)) {
      for (const auto of liveHome.ecosystem.automations) {
        if (!auto || !auto.name) continue;
        store.upsertNode({
          id: `automation:${slugify(auto.name)}`,
          type: "automation",
          label: auto.name,
          attrs: { source: auto.source, trigger: auto.trigger, detail: auto.detail },
        });
      }
    }
  }

  // --- Live Home Assistant Integrations, Devices, Automations & Scenes ---
  if (liveHome && liveHome.homeAssistant && liveHome.homeAssistant.authenticated) {
    sources.homeAssistantLive = true;
    const haData = liveHome.homeAssistant;
    const haContainerNode = Object.values(store.state.nodes).find(
      (n) => n && n.type === "docker_container" && n.attrs && n.attrs.name === "homeassistant"
    );
    const haRef = haContainerNode ? haContainerNode.id : store.getNode("app:home-hub") ? "app:home-hub" : null;

    const integByDomain = new Map();
    for (const n of Object.values(store.state.nodes)) {
      if (n && n.type === "integration" && n.attrs && n.attrs.domain) {
        integByDomain.set(String(n.attrs.domain).toLowerCase(), n);
      }
    }
    const HA_SYSTEM_DOMAINS = new Set([
      "sun",
      "met",
      "backup",
      "cloud",
      "homeassistant",
      "shopping_list",
      "local_todo",
      "radio_browser",
      "google_translate",
      "mobile_app",
      "hacs",
      "group",
      "mqtt",
    ]);

    for (const integ of Array.isArray(haData.integrations) ? haData.integrations : []) {
      if (!integ || !integ.domain) continue;
      const dom = String(integ.domain).trim().toLowerCase();
      if (HA_SYSTEM_DOMAINS.has(dom)) continue;
      const existing = integByDomain.get(dom);
      if (existing) {
        existing.attrs = {
          ...(existing.attrs || {}),
          liveEntityCount: integ.entityCount || 0,
          liveDeviceCount: integ.deviceCount || 0,
          haConnected: true,
        };
      } else {
        const nid = `integration:ha_${slugify(dom)}`;
        const node = store.upsertNode({
          id: nid,
          type: "integration",
          label: `HA ${dom}`,
          aliases: [dom],
          tags: ["ha", "home_assistant", "integration"],
          attrs: {
            domain: dom,
            host: haContainerNode && haContainerNode.attrs ? haContainerNode.attrs.hostId : "homeassistant",
            source: "ha",
            liveEntityCount: integ.entityCount || 0,
            liveDeviceCount: integ.deviceCount || 0,
            haConnected: true,
          },
        });
        integByDomain.set(dom, node);
        if (haRef) {
          store.upsertEdge({ from: nid, to: haRef, type: "DEPENDS_ON" });
        }
      }
    }

    // Link HA room devices to their integration / Home Assistant container
    const existingEntityIds = new Set();
    const existingHaDeviceIds = new Set();
    for (const n of Object.values(store.state.nodes)) {
      if (!n || n.type !== "device" || !n.attrs || n.attrs.source !== "ha") continue;
      if (n.attrs.entityId) existingEntityIds.add(n.attrs.entityId);
      if (Array.isArray(n.attrs.entityIds)) {
        for (const eid of n.attrs.entityIds) existingEntityIds.add(eid);
      }
      if (n.attrs.deviceId) existingHaDeviceIds.add(n.attrs.deviceId);
      const dom = n.attrs.integration ? String(n.attrs.integration).toLowerCase() : "";
      const integNode = dom ? integByDomain.get(dom) : null;
      if (integNode) {
        store.upsertEdge({ from: n.id, to: integNode.id, type: "DEPENDS_ON" });
      } else if (haRef) {
        store.upsertEdge({ from: n.id, to: haRef, type: "DEPENDS_ON" });
      }
    }

    // Sync any remaining physical HA devices not yet represented in room.devices
    for (const dev of Array.isArray(haData.devices) ? haData.devices : []) {
      if (!dev || !dev.id) continue;
      if (existingHaDeviceIds.has(dev.id)) continue;
      if (dev.primaryEntityId && existingEntityIds.has(dev.primaryEntityId)) continue;
      const slug = dev.primaryEntityId
        ? `ha_${slugify(dev.primaryEntityId)}`
        : `ha_dev_${slugify(dev.name || dev.id)}_${slugify(dev.id).slice(0, 8)}`;
      const devId = `device:${slug}`;
      const roomId = dev.roomId && store.getNode(`room:${dev.roomId}`) ? dev.roomId : store.getNode("room:utility") ? "utility" : null;
      const dom = dev.integration ? String(dev.integration).toLowerCase() : "";
      const integNode = dom ? integByDomain.get(dom) : null;

      store.upsertNode({
        id: devId,
        type: "device",
        label: dev.displayName || dev.name || slug,
        aliases: [dev.id, dev.primaryEntityId, dev.name, dev.displayName, ...(dev.entityIds || [])].filter(Boolean),
        tags: ["ha", "home_assistant", dom || null, dev.manufacturer ? slugify(dev.manufacturer) : null].filter(Boolean),
        attrs: {
          source: "ha",
          deviceId: dev.id,
          entityId: dev.primaryEntityId || null,
          entityIds: dev.entityIds || [],
          domains: dev.domains || [],
          manufacturer: dev.manufacturer || null,
          modelId: dev.model || null,
          integration: dev.integration || null,
          roomId: roomId,
          areaName: dev.areaName || null,
          availability: dev.online ? "online" : "offline",
          state: dev.state || {},
        },
      });
      if (roomId) {
        store.upsertEdge({ from: devId, to: `room:${roomId}`, type: "LOCATED_IN" });
      }
      if (integNode) {
        store.upsertEdge({ from: devId, to: integNode.id, type: "DEPENDS_ON" });
      } else if (haRef) {
        store.upsertEdge({ from: devId, to: haRef, type: "DEPENDS_ON" });
      }
    }

    // Sync HA cameras, automations, scenes & scripts
    const haSec = haData.sections || {};
    for (const cam of Array.isArray(haSec.cameras) ? haSec.cameras : []) {
      if (!cam || !cam.entityId) continue;
      const camId = `device:ha_${slugify(cam.entityId)}`;
      if (!store.getNode(camId)) {
        const roomKey = slugify(cam.areaName || "");
        const targetRoom =
          roomKey && store.getNode(`room:${roomKey}`)
            ? `room:${roomKey}`
            : store.getNode("room:utility")
              ? "room:utility"
              : null;
        store.upsertNode({
          id: camId,
          type: "device",
          label: cam.friendlyName || cam.entityId,
          aliases: [cam.entityId, cam.friendlyName].filter(Boolean),
          tags: ["ha", "camera", cam.integration || null].filter(Boolean),
          attrs: {
            source: "ha",
            category: "camera",
            entityId: cam.entityId,
            manufacturer: cam.manufacturer || null,
            modelId: cam.model || null,
            integration: cam.integration || null,
            state: cam.state || null,
          },
        });
        if (targetRoom) store.upsertEdge({ from: camId, to: targetRoom, type: "LOCATED_IN" });
        const integNode = cam.integration ? integByDomain.get(String(cam.integration).toLowerCase()) : null;
        if (integNode) store.upsertEdge({ from: camId, to: integNode.id, type: "DEPENDS_ON" });
        else if (haRef) store.upsertEdge({ from: camId, to: haRef, type: "DEPENDS_ON" });
      }
    }

    const haAutomations = [
      ...(Array.isArray(haSec.automations) ? haSec.automations : []),
      ...(Array.isArray(haSec.scenes) ? haSec.scenes : []),
      ...(Array.isArray(haSec.scripts) ? haSec.scripts : []),
    ];
    for (const auto of haAutomations) {
      if (!auto || !auto.entityId) continue;
      const aid = `automation:ha_${slugify(auto.entityId)}`;
      store.upsertNode({
        id: aid,
        type: "automation",
        label: auto.friendlyName || auto.entityId,
        aliases: [auto.entityId, auto.friendlyName].filter(Boolean),
        tags: ["ha", "home_assistant", auto.domain],
        attrs: {
          source: "ha",
          entityId: auto.entityId,
          domain: auto.domain,
          state: auto.state,
          areaName: auto.areaName || null,
        },
      });
      if (haRef) {
        store.upsertEdge({ from: aid, to: haRef, type: "DEPENDS_ON" });
      }
    }
  }

  // --- Live Disc Caster state ---
  let liveDisc = discState;
  if (live && !liveDisc) {
    const discApp = store.getNode("app:disc-caster");
    const macNode = store.getNode(`host:${macHostId}`) || Object.values(store.state.nodes).find((n) => n.type === "host" && n.attrs && n.attrs.platform === "macos");
    const candidates = [
      discCasterUrl ? `${discCasterUrl.replace(/\/+$/, "")}/api/state` : null,
      discApp && discApp.attrs && discApp.attrs.url ? `${discApp.attrs.url}/api/state` : null,
      macNode && macNode.attrs && macNode.attrs.lanIp ? `http://${macNode.attrs.lanIp}:8095/disc-caster/api/state` : null,
    ];
    const res = await firstSuccessfulJson(candidates, fetchJson, 3500);
    if (res) liveDisc = res.data;
  }
  if (liveDisc && liveDisc.ok) {
    sources.discCasterLive = true;
    store.upsertNode({
      id: "media_provider:disc-caster",
      type: "media_provider",
      label: "disc-caster",
      attrs: {
        discPresent: Boolean(liveDisc.disc && liveDisc.disc.present),
        discLabel: (liveDisc.disc && liveDisc.disc.label) || null,
        discKind: (liveDisc.disc && liveDisc.disc.kind) || null,
        activeSessions: Array.isArray(liveDisc.sessions) ? liveDisc.sessions.length : 0,
      },
    });
    for (const t of liveDisc.targets || []) {
      if (!t || !t.id) continue;
      const canonId = resolveCanonicalTargetId(t, store, hostsById);
      if (!canonId) continue;
      const hostId = t.nodeId || (hostsById.has(t.id) || store.getNode(`host:${t.id}`) ? t.id : null);
      const mtNodeId = `media_target:${canonId}`;
      const existingMt = store.getNode(mtNodeId);
      store.upsertNode({
        id: mtNodeId,
        type: "media_target",
        label: (existingMt && existingMt.label) || t.name || canonId,
        aliases: [t.id, canonId, t.nodeId].filter(Boolean),
        tags: ["media_target", t.kind || t.driver || "media"].filter(Boolean),
        attrs: {
          targetId: canonId,
          driver: t.kind || t.driver || (existingMt && existingMt.attrs && existingMt.attrs.driver) || null,
          hostId: hostId || (existingMt && existingMt.attrs && existingMt.attrs.hostId) || null,
          roomId: t.room || (existingMt && existingMt.attrs && existingMt.attrs.roomId) || null,
          reachable: t.reachable !== false,
        },
      });
      store.upsertEdge({ from: "media_provider:disc-caster", to: mtNodeId, type: "CASTS_TO" });
      if (hostId && store.getNode(`host:${hostId}`)) {
        store.upsertEdge({ from: `host:${hostId}`, to: mtNodeId, type: "HOSTS" });
      }
      if (t.room && store.getNode(`room:${t.room}`)) {
        store.upsertEdge({ from: mtNodeId, to: `room:${t.room}`, type: "LOCATED_IN" });
      }
    }
  }

  // --- Live Sound Caster state (Google Cast speakers & groups) ---
  let liveSound = soundOverview;
  if (live && !liveSound) {
    const soundApp = store.getNode("app:sound-caster");
    const serverNode = store.getNode(`host:${serverHostId}`) || Object.values(store.state.nodes).find((n) => n.type === "host" && n.attrs && ((n.attrs.roles || []).includes("docker") || n.attrs.agentPort === 8088));
    const soundCandidates = [
      soundCasterUrl ? `${soundCasterUrl.replace(/\/+$/, "")}/api/overview` : null,
      soundApp && soundApp.attrs && soundApp.attrs.directUrl ? `${soundApp.attrs.directUrl.replace(/\/+$/, "")}/api/overview` : null,
      soundApp && soundApp.attrs && soundApp.attrs.url ? `${soundApp.attrs.url.replace(/\/+$/, "")}/api/overview` : null,
      serverNode && serverNode.attrs && serverNode.attrs.lanIp
        ? `http://${serverNode.attrs.lanIp}:3600/sound-caster/api/overview`
        : null,
      "http://pocket-cloud.local:8080/sound-caster/api/overview",
    ];
    const soundRes = await firstSuccessfulJson(soundCandidates, fetchJson, 3000);
    if (soundRes) liveSound = soundRes.data;
  }
  if (liveSound && liveSound.ok) {
    sources.soundCasterLive = true;
    store.upsertNode({
      id: "media_provider:sound-caster",
      type: "media_provider",
      label: "sound-caster",
      attrs: {
        deployed: true,
        streamOrigin: liveSound.streamOrigin || null,
        speakersCount: Array.isArray(liveSound.speakers) ? liveSound.speakers.length : 0,
        groupsCount: Array.isArray(liveSound.groups) ? liveSound.groups.length : 0,
        activeSession: Boolean(liveSound.activeSession),
      },
    });
    for (const t of liveSound.targets || []) {
      if (!t || !t.id) continue;
      const nid = `media_target:${t.id}`;
      store.upsertNode({
        id: nid,
        type: "media_target",
        label: t.label || t.id,
        aliases: [t.id, t.name, t.model, t.host].filter(Boolean),
        tags: ["media_target", "cast", t.isGroup ? "cast_group" : "speaker"],
        attrs: {
          targetId: t.id,
          driver: "cast",
          isGroup: Boolean(t.isGroup),
          model: t.model || null,
          host: t.host || null,
          port: t.port || 8009,
          roomId: t.roomId || null,
          volume: t.volume,
          online: t.online !== false,
        },
      });
      store.upsertEdge({ from: "media_provider:sound-caster", to: nid, type: "CASTS_TO" });
      store.upsertEdge({ from: "media_provider:disc-caster", to: nid, type: "CASTS_TO" });
      if (t.roomId && store.getNode(`room:${t.roomId}`)) {
        store.upsertEdge({ from: nid, to: `room:${t.roomId}`, type: "LOCATED_IN" });
      }
    }
  }

  // --- Live Home Hub Floorplan & BIM Engine ---
  let liveFloorplan = floorplan;
  if (live && !liveFloorplan) {
    const fpUrls = [
      homeHubUrl ? `${homeHubUrl.replace(/\/+$/, "")}/api/floorplan` : null,
      "http://pocket-cloud.local:8080/home-hub/api/floorplan",
      ...webCandidateHosts.slice(0, 2).map((ip) => `http://${ip}:3100/home-hub/api/floorplan`),
    ];
    const fpRes = await firstSuccessfulJson(fpUrls, fetchJson, 3000);
    if (fpRes) liveFloorplan = fpRes.data;
  }
  let liveBim = bim;
  if (live && !liveBim) {
    const bimUrls = [
      homeHubUrl ? `${homeHubUrl.replace(/\/+$/, "")}/api/bim` : null,
      "http://pocket-cloud.local:8080/home-hub/api/bim",
      ...webCandidateHosts.slice(0, 2).map((ip) => `http://${ip}:3100/home-hub/api/bim`),
    ];
    const bimRes = await firstSuccessfulJson(bimUrls, fetchJson, 3000);
    if (bimRes) liveBim = bimRes.data;
  }

  const fpObj = liveFloorplan && (liveFloorplan.floorplan || (Array.isArray(liveFloorplan.items) ? liveFloorplan : null));
  const bimObj = liveBim && (liveBim.bim || (Array.isArray(liveBim.spaces) || Array.isArray(liveBim.devices) ? liveBim : null));

  if (fpObj) {
    sources.floorplanLive = true;
    const sheetId = fpObj.spreadsheetId || null;
    if (store.getNode("app:home-hub") && store.getNode("app:waymark")) {
      store.upsertEdge({
        from: "app:home-hub",
        to: "app:waymark",
        type: "DEPENDS_ON",
        attrs: { spreadsheetId: sheetId, sheetTitle: fpObj.sheetTitle || null },
      });
    }
  }
  if (bimObj) {
    sources.bimLive = true;
  }

  if (fpObj || bimObj) {
    const northAngle = Number.isFinite(Number(bimObj && bimObj.northAngle))
      ? Number(bimObj.northAngle)
      : Number((fpObj && fpObj.northAngle) || 0);
    const defaultWallHeightFt = Number((bimObj && bimObj.defaultWallHeightFt) || (fpObj && fpObj.defaultWallHeight) || 9);
    const upf = Number((bimObj && bimObj.unitsPerFoot) || 10) || 10;
    const groundTruthSheetId = (bimObj && Array.isArray(bimObj.sheets) && bimObj.sheets[0] && bimObj.sheets[0].sheetId)
      || (fpObj && fpObj.spreadsheetId)
      || null;
    const groundTruthSheetTitle = (bimObj && Array.isArray(bimObj.sheets) && bimObj.sheets[0] && bimObj.sheets[0].sheetTitle)
      || (fpObj && fpObj.sheetTitle)
      || null;
    const homeHubNode = store.getNode("app:home-hub");
    if (homeHubNode) {
      const al = (bimObj && bimObj.alignment) || null;
      homeHubNode.attrs = {
        ...(homeHubNode.attrs || {}),
        bimGroundTruthSheetId: groundTruthSheetId,
        bimGroundTruthTitle: groundTruthSheetTitle,
        bimSpaceCount: Array.isArray(bimObj && bimObj.spaces) ? bimObj.spaces.length : 0,
        bimWallCount: Array.isArray(bimObj && bimObj.walls) ? bimObj.walls.length : 0,
        bimOpeningCount: Array.isArray(bimObj && bimObj.openings) ? bimObj.openings.length : 0,
        bimNorthAngle: northAngle,
        bimAlignmentStatus: al ? al.status : null,
        bimAlignmentScore: al && Number.isFinite(Number(al.score)) ? Number(al.score) : null,
        bimAlignmentIssues: al && Array.isArray(al.issues) ? al.issues.map((i) => i.detail || i.label).slice(0, 6) : [],
        bimRejectedCount: al && Array.isArray(al.rejectedPlacements) ? al.rejectedPlacements.length : 0,
      };
    }

    const ensureFloorNode = (lvlNum) => {
      const lvl = Math.max(1, parseInt(lvlNum || "1", 10) || 1);
      if (lvl === 1 && store.getNode("floor:downstairs")) return "floor:downstairs";
      if (lvl === 2 && store.getNode("floor:upstairs")) return "floor:upstairs";
      const fid = `floor:level_${lvl}`;
      if (!store.getNode(fid)) {
        store.upsertNode({
          id: fid,
          type: "floor",
          label: `Floor ${lvl}`,
          tags: ["floor", "bim"],
          attrs: { level: lvl, northAngle, defaultCeilingHeightFt: defaultWallHeightFt },
        });
        if (store.getNode("app:home-hub")) {
          store.upsertEdge({ from: fid, to: "app:home-hub", type: "DEPENDS_ON" });
        }
      }
      return fid;
    };

    for (const flNode of Object.values(store.state.nodes).filter((n) => n.type === "floor")) {
      flNode.attrs = { ...(flNode.attrs || {}), northAngle, defaultCeilingHeightFt: defaultWallHeightFt };
    }

    const resolveExistingRoomNode = (candidates = []) => {
      const allRooms = Object.values(store.state.nodes).filter((n) => n.type === "room");
      for (const raw of candidates) {
        if (!raw) continue;
        const stripped = String(raw).replace(/^room:/, "").trim();
        const direct = store.getNode(`room:${stripped}`);
        if (direct) return direct;
        const sl = slugify(stripped);
        const bySlug = store.getNode(`room:${sl}`);
        if (bySlug) return bySlug;
        const aliasHit = allRooms.find(
          (r) => slugify(r.label) === sl || (r.aliases || []).some((a) => slugify(a) === sl)
        );
        if (aliasHit) return aliasHit;
      }
      return null;
    };

    const bimSpaces = [];
    if (bimObj && Array.isArray(bimObj.spaces) && bimObj.spaces.length) {
      for (const sp of bimObj.spaces) bimSpaces.push(sp);
    } else if (fpObj && Array.isArray(fpObj.items)) {
      for (const it of fpObj.items) {
        if (!it || (String(it.kind || "").toLowerCase() !== "room" && String(it.type || "").toLowerCase() !== "room")) continue;
        const wFt = Number((Math.max(60, Number(it.width) || 120) / upf).toFixed(2));
        const hFt = Number((Math.max(40, Number(it.height) || 80) / upf).toFixed(2));
        bimSpaces.push({
          id: it.id,
          waymarkItemId: it.id,
          level: Math.max(1, Number(it.floor) || 1),
          label: it.label || "Room",
          roomId: it.roomId || (it.roomTelemetry && it.roomTelemetry.primaryRoomId) || slugify(it.label),
          kgNodeId: it.kgNodeId || null,
          xFt: Number(((Number(it.x) || 0) / upf).toFixed(2)),
          yFt: Number(((Number(it.y) || 0) / upf).toFixed(2)),
          widthFt: wFt,
          heightFt: hFt,
          areaSqFt: Number((wFt * hFt).toFixed(1)),
          ceilingHeightFt: Number.isFinite(Number(it.ceilingHeight)) ? Number(it.ceilingHeight) : defaultWallHeightFt,
          ceilingStyle: it.ceilingStyle || "flat",
          ceilingMaterial: it.ceilingMaterial || "drywall",
          facings: [],
        });
      }
    }

    const enrichedRoomBoxes = [];
    for (const sp of bimSpaces) {
      const floorNodeId = ensureFloorNode(sp.level || 1);
      const roomNode = resolveExistingRoomNode([
        sp.kgNodeId,
        sp.roomId,
        sp.label,
      ]);
      const rawLabel = String(sp.label || "").trim();
      const needsLabel = Boolean(sp.needsLabel) || sp.labeled === false || !rawLabel || /^room$/i.test(rawLabel);
      const fallbackSlug = sp.waymarkItemId ? `bim_room_${slugify(String(sp.waymarkItemId).slice(-8))}` : slugify(sp.id || "");
      const finalSlug = roomNode
        ? roomNode.id.replace(/^room:/, "")
        : (slugify(sp.roomId || (sp.kgNodeId && String(sp.kgNodeId).replace(/^room:/, "")) || (!needsLabel ? rawLabel : "") || fallbackSlug));
      if (!finalSlug || finalSlug === "room" || finalSlug === "space") continue;
      const roomId = `room:${finalSlug}`;
      const existing = store.getNode(roomId);
      const displayLabel = rawLabel || `Room (${Math.round(sp.widthFt || 0)}×${Math.round(sp.heightFt || 0)} ft)`;
      const targetNode = existing || store.upsertNode({
        id: roomId,
        type: "room",
        label: displayLabel,
        aliases: [rawLabel, sp.roomId, sp.waymarkItemId].filter(Boolean),
        tags: ["room", "bim_room", "ground_truth", ...(needsLabel ? ["needs_label"] : [])],
        attrs: { roomId: finalSlug, floorId: floorNodeId.replace(/^floor:/, "") },
      });
      if (!existing) {
        store.upsertEdge({ from: roomId, to: floorNodeId, type: "LOCATED_IN" });
      }
      const nextTags = new Set([...(targetNode.tags || []), "bim_room", "ground_truth"]);
      if (needsLabel) nextTags.add("needs_label");
      else nextTags.delete("needs_label");
      targetNode.tags = Array.from(nextTags);
      targetNode.attrs = {
        ...(targetNode.attrs || {}),
        roomId: finalSlug,
        bimSpaceId: sp.id || null,
        waymarkItemId: sp.waymarkItemId || null,
        groundTruthSheetId,
        labeled: !needsLabel,
        needsLabel,
        areaSqFt: sp.areaSqFt ?? null,
        xFt: sp.xFt ?? null,
        yFt: sp.yFt ?? null,
        widthFt: sp.widthFt ?? null,
        heightFt: sp.heightFt ?? null,
        ceilingHeightFt: sp.ceilingHeightFt ?? defaultWallHeightFt,
        ceilingStyle: sp.ceilingStyle || "flat",
        ceilingMaterial: sp.ceilingMaterial || "drywall",
        northAngle,
        exteriorFacings: Array.isArray(sp.facings) ? sp.facings : [],
        bimVerified: true,
      };
      enrichedRoomBoxes.push({
        roomId: finalSlug,
        nodeId: roomId,
        level: Math.max(1, Number(sp.level) || 1),
        xFt: Number(sp.xFt) || 0,
        yFt: Number(sp.yFt) || 0,
        widthFt: Number(sp.widthFt) || 12,
        heightFt: Number(sp.heightFt) || 8,
        ceilingHeightFt: Number(sp.ceilingHeightFt) || defaultWallHeightFt,
      });
    }

    // Collect openings + devices/assets from BIM + floorplan items (deduplicated)
    const fpItems = (fpObj && Array.isArray(fpObj.items)) ? fpObj.items : [];
    const bimDevices = (bimObj && Array.isArray(bimObj.devices)) ? bimObj.devices : [];
    const assetRecords = [];
    const seenAssetKeys = new Set();

    const roomAtCoords = (level, xFt, yFt, explicitRoom = null) => {
      if (explicitRoom) {
        const hit = resolveExistingRoomNode([explicitRoom]);
        if (hit) return hit.id.replace(/^room:/, "");
      }
      const contained = enrichedRoomBoxes.find(
        (rb) => rb.level === level && xFt >= rb.xFt - 1.2 && xFt <= rb.xFt + rb.widthFt + 1.2 && yFt >= rb.yFt - 1.2 && yFt <= rb.yFt + rb.heightFt + 1.2
      );
      return contained ? contained.roomId : null;
    };

    for (const d of bimDevices) {
      if (!d || d.alignmentStatus === "rejected") continue;
      const key = String(d.waymarkItemId || d.id || slugify(d.name));
      seenAssetKeys.add(key);
      assetRecords.push({
        key,
        waymarkItemId: d.waymarkItemId || d.id || null,
        label: d.waymarkLabel || d.name || d.category || "Asset",
        category: d.category || "device",
        symbolKey: d.symbolKey || null,
        bimCategory: d.bimCategory || "IfcDistributionElement",
        mountSurface: d.mountSurface || "floor",
        level: Math.max(1, Number(d.level) || 1),
        xFt: Number(d.xFt) || 0,
        yFt: Number(d.yFt) || 0,
        zFt: Number.isFinite(Number(d.zFt)) ? Number(d.zFt) : 0,
        roomId: d.roomId || null,
        kgNodeId: d.kgNodeId || null,
        deviceRef: d.deviceRef || (d.source && d.source !== "fixture" ? { source: d.source, id: d.name } : null),
      });
    }

    for (const it of fpItems) {
      if (!it) continue;
      const k = String(it.kind || "").toLowerCase();
      const t = `${it.type || ""} ${it.label || ""}`.toLowerCase();
      if (k === "room" || k === "wall" || k === "line" || k === "measure") continue;
      if (t.includes("door") || t.includes("window")) continue;
      const key = String(it.id || slugify(it.label || it.type));
      if (seenAssetKeys.has(key)) continue;
      seenAssetKeys.add(key);
      const lvl = Math.max(1, Number(it.floor) || 1);
      const xFt = Number(((Number(it.x) || 0) / upf).toFixed(2));
      const yFt = Number(((Number(it.y) || 0) / upf).toFixed(2));
      const mountSurface = ["floor", "wall", "ceiling"].includes(String(it.mountSurface || "").toLowerCase())
        ? String(it.mountSurface).toLowerCase()
        : (/ceiling|recessed|chandelier|pendant|fan/.test(`${it.symbolKey || ""} ${t}`) ? "ceiling" : (k === "electrical" ? "wall" : "floor"));
      assetRecords.push({
        key,
        waymarkItemId: it.id || null,
        label: it.label || it.type || it.symbolKey || "Asset",
        category: it.symbolKey || it.type || k || "fixture",
        symbolKey: it.symbolKey || null,
        bimCategory: it.bimCategory || "IfcFurnishingElement",
        mountSurface,
        level: lvl,
        xFt,
        yFt,
        zFt: Number.isFinite(Number(it.elevationFt)) ? Number(it.elevationFt) : (mountSurface === "ceiling" ? 8.5 : 0),
        roomId: it.roomId || null,
        kgNodeId: it.kgNodeId || null,
        deviceRef: it.deviceRef || null,
      });
    }

    // Count openings & fixtures per enriched room
    const roomCounts = new Map();
    const bumpCount = (rSlug, field) => {
      if (!rSlug) return;
      if (!roomCounts.has(rSlug)) roomCounts.set(rSlug, { windowCount: 0, doorCount: 0, ceilingFixtureCount: 0, outletCount: 0 });
      roomCounts.get(rSlug)[field] += 1;
    };
    const allOpenings = (bimObj && Array.isArray(bimObj.openings) && bimObj.openings.length)
      ? bimObj.openings
      : fpItems
          .filter((it) => it && /door|window/i.test(`${it.type || ""} ${it.label || ""}`))
          .map((it) => ({
            level: Math.max(1, Number(it.floor) || 1),
            kind: /window/i.test(`${it.type || ""} ${it.label || ""}`) ? "window" : "door",
            xFt: (Number(it.x) || 0) / upf,
            yFt: (Number(it.y) || 0) / upf,
          }));
    for (const op of allOpenings) {
      const rSlug = roomAtCoords(Math.max(1, Number(op.level) || 1), Number(op.xFt) || 0, Number(op.yFt) || 0);
      if (rSlug) bumpCount(rSlug, op.kind === "window" ? "windowCount" : "doorCount");
    }

    // Match each BIM asset against existing KG nodes or emit connected bim_asset:* node
    const candidateNodes = Object.values(store.state.nodes).filter((n) =>
      n && ["device", "host", "media_target", "device_group"].includes(n.type)
    );
    const matchExistingKgEntity = (rec) => {
      if (rec.kgNodeId && store.getNode(rec.kgNodeId)) return store.getNode(rec.kgNodeId);
      if (rec.deviceRef && rec.deviceRef.id) {
        const rs = slugify(rec.deviceRef.id);
        const byRef = candidateNodes.find(
          (n) => slugify(n.label) === rs || slugify(n.id.split(":").slice(1).join(":")) === rs
        );
        if (byRef) return byRef;
      }
      const ls = slugify(rec.label);
      if (!ls || /^(room|wall|door|window|outlet|switch|lamp|light|fixture|device|stairs)$/i.test(ls)) return null;
      return candidateNodes.find(
        (n) =>
          slugify(n.id.split(":").slice(1).join(":")) === ls ||
          slugify(n.label) === ls ||
          (n.aliases || []).some((a) => slugify(a) === ls)
      ) || null;
    };

    for (const rec of assetRecords) {
      const resolvedRoomSlug = roomAtCoords(rec.level, rec.xFt, rec.yFt, rec.roomId || rec.kgNodeId);
      if (resolvedRoomSlug) {
        if (rec.mountSurface === "ceiling") bumpCount(resolvedRoomSlug, "ceilingFixtureCount");
        if (/outlet|plug|gfci/i.test(`${rec.symbolKey || ""} ${rec.category}`)) bumpCount(resolvedRoomSlug, "outletCount");
      }

      const matched = matchExistingKgEntity(rec);
      const roomNodeId = resolvedRoomSlug && store.getNode(`room:${resolvedRoomSlug}`) ? `room:${resolvedRoomSlug}` : null;
      if (matched) {
        // Cross-functional floor guard: ignore BIM device coordinates that contradict KG's canonical floor
        const matchedRoomNode = matched.attrs && matched.attrs.roomId ? store.getNode(`room:${matched.attrs.roomId}`) : null;
        const matchedFloorNode = matchedRoomNode && matchedRoomNode.attrs && matchedRoomNode.attrs.floorId
          ? store.getNode(`floor:${matchedRoomNode.attrs.floorId}`)
          : null;
        const kgExpectedLevel = matchedFloorNode && matchedFloorNode.attrs && Number.isFinite(Number(matchedFloorNode.attrs.level))
          ? Number(matchedFloorNode.attrs.level)
          : null;
        if (kgExpectedLevel !== null && Number(rec.level) !== kgExpectedLevel) {
          continue;
        }
        matched.attrs = {
          ...(matched.attrs || {}),
          bimCoords: { level: rec.level, xFt: rec.xFt, yFt: rec.yFt, zFt: rec.zFt },
          mountSurface: rec.mountSurface,
          bimCategory: rec.bimCategory,
          waymarkItemId: rec.waymarkItemId,
          bimRoomId: resolvedRoomSlug || matched.attrs?.bimRoomId || null,
          bimLinked: true,
        };
        matched.tags = Array.from(new Set([...(matched.tags || []), "bim_linked", `${rec.mountSurface}_mounted`]));
        if (roomNodeId && (rec.mountSurface === "ceiling" || rec.mountSurface === "wall")) {
          store.upsertEdge({
            from: matched.id,
            to: roomNodeId,
            type: "MOUNTED_ON",
            attrs: { mountSurface: rec.mountSurface, elevationFt: rec.zFt },
          });
        }
      } else {
        const assetSlug = slugify(rec.waymarkItemId || rec.key || rec.label);
        if (!assetSlug) continue;
        const assetId = `bim_asset:${assetSlug}`;
        const floorId = ensureFloorNode(rec.level);
        store.upsertNode({
          id: assetId,
          type: "bim_asset",
          label: rec.label,
          aliases: [rec.waymarkItemId, rec.symbolKey].filter(Boolean),
          tags: ["bim_asset", `${rec.mountSurface}_mounted`, slugify(rec.category)].filter(Boolean),
          attrs: {
            source: "bim",
            waymarkItemId: rec.waymarkItemId,
            category: rec.category,
            symbolKey: rec.symbolKey,
            bimCategory: rec.bimCategory,
            mountSurface: rec.mountSurface,
            level: rec.level,
            xFt: rec.xFt,
            yFt: rec.yFt,
            zFt: rec.zFt,
            bimCoords: { level: rec.level, xFt: rec.xFt, yFt: rec.yFt, zFt: rec.zFt },
            roomId: resolvedRoomSlug || null,
            northAngle,
          },
        });
        if (roomNodeId) {
          store.upsertEdge({ from: assetId, to: roomNodeId, type: "LOCATED_IN", attrs: { level: rec.level } });
          if (rec.mountSurface === "ceiling" || rec.mountSurface === "wall") {
            store.upsertEdge({
              from: assetId,
              to: roomNodeId,
              type: "MOUNTED_ON",
              attrs: { mountSurface: rec.mountSurface, elevationFt: rec.zFt },
            });
          }
        } else {
          store.upsertEdge({ from: assetId, to: floorId, type: "LOCATED_IN", attrs: { level: rec.level } });
          if (store.getNode("app:home-hub")) {
            store.upsertEdge({ from: assetId, to: "app:home-hub", type: "DEPENDS_ON" });
          }
        }
      }
    }

    for (const [rSlug, counts] of roomCounts.entries()) {
      const rNode = store.getNode(`room:${rSlug}`);
      if (rNode) {
        rNode.attrs = { ...(rNode.attrs || {}), ...counts };
      }
    }
  }

  // --- Live Node-RED Flows ---
  let liveNodeRed = nodeRedFlows;
  if (live && !liveNodeRed) {
    const nrSingleton = store.getNode("singleton:node-red");
    const nrIp = nrSingleton && nrSingleton.attrs && nrSingleton.attrs.lanIp;
    const nrUrls = [
      nodeRedUrl ? `${nodeRedUrl.replace(/\/+$/, "")}/flows` : null,
      nrIp ? `http://${nrIp}:1880/flows` : null,
    ];
    const nrRes = await firstSuccessfulJson(nrUrls, fetchJson, 3000);
    if (nrRes && Array.isArray(nrRes.data)) liveNodeRed = nrRes.data;
  }
  if (Array.isArray(liveNodeRed) && liveNodeRed.length > 0) {
    sources.nodeRedLive = ingestNodeRedFlows(store, liveNodeRed);
  }

  // --- Live Game Caster ---
  let liveGameCaster = gameCasterOverview;
  if (live && !liveGameCaster) {
    const gcApp = store.getNode("app:game-caster");
    const gcUrls = [
      gameCasterUrl ? `${gameCasterUrl.replace(/\/+$/, "")}/api/overview` : null,
      gcApp && gcApp.attrs && gcApp.attrs.directUrl ? `${gcApp.attrs.directUrl.replace(/\/+$/, "")}/api/overview` : null,
      "http://pocket-cloud.local:8080/game-caster/api/overview",
      ...webCandidateHosts.slice(0, 2).map((ip) => `http://${ip}:3400/game-caster/api/overview`),
    ];
    const gcRes = await firstSuccessfulJson(gcUrls, fetchJson, 3000);
    if (gcRes) liveGameCaster = gcRes.data;
  }
  if (liveGameCaster && liveGameCaster.ok && liveGameCaster.discovery) {
    sources.gameCasterLive = true;
    store.upsertNode({
      id: "media_provider:game-caster",
      type: "media_provider",
      label: "game-caster",
      aliases: ["Game Caster", "Sunshine", "RetroPie"],
      tags: ["media", "gaming", "sunshine", "moonlight", "retropie"],
      attrs: {
        appId: "game-caster",
        version: liveGameCaster.version || null,
        activeSession: Boolean(liveGameCaster.activeSession),
      },
    });
    if (store.getNode("app:game-caster")) {
      store.upsertEdge({ from: "media_provider:game-caster", to: "app:game-caster", type: "DEPENDS_ON" });
    }
    store.upsertEdge({ from: "media_provider:game-caster", to: "mqtt_topic:pocketcloud/v1/events/#", type: "PUBLISHES_TO" });

    for (const gh of liveGameCaster.discovery.gameHosts || []) {
      if (!gh || !gh.nodeId) continue;
      const hNode = store.getNode(`host:${gh.nodeId}`);
      if (hNode) {
        hNode.attrs = {
          ...(hNode.attrs || {}),
          gameTier: gh.tier || null,
          sunshineRunning: Boolean(gh.sunshine && gh.sunshine.running),
          retropieGames: (gh.retropie && gh.retropie.totalGames) || 0,
        };
        if (gh.sunshine && gh.sunshine.running) {
          hNode.tags = Array.from(new Set([...(hNode.tags || []), "sunshine"]));
        }
        if (gh.retropie && gh.retropie.totalGames > 0) {
          hNode.tags = Array.from(new Set([...(hNode.tags || []), "retropie"]));
        }
      }
    }
    for (const disp of liveGameCaster.discovery.displays || []) {
      if (!disp || !disp.id) continue;
      const candTargets = [`media_target:kodi:${disp.id}`, `media_target:${disp.id}`];
      const matchTarget = candTargets.find((id) => store.getNode(id));
      if (matchTarget) {
        store.upsertEdge({ from: "media_provider:game-caster", to: matchTarget, type: "CASTS_TO" });
      }
    }
  }

  // --- Live CAD Studio Printer ---
  let liveCadPrinter = cadPrinterStatus;
  if (live && !liveCadPrinter) {
    const cadApp = store.getNode("app:cad-studio");
    const wsNode = store.getNode(`host:${workstationHostId}`) || Object.values(store.state.nodes).find((n) => n.type === "host" && n.attrs && (n.attrs.capabilities || []).includes("agy"));
    const cadUrls = [
      cadStudioUrl ? `${cadStudioUrl.replace(/\/+$/, "")}/api/printer/status` : null,
      cadApp && cadApp.attrs && cadApp.attrs.directUrl ? `${cadApp.attrs.directUrl.replace(/\/+$/, "")}/api/printer/status` : null,
      wsNode && wsNode.attrs && wsNode.attrs.lanIp
        ? `http://${wsNode.attrs.lanIp}:3500/cad-studio/api/printer/status`
        : null,
      "http://pocket-cloud.local:8080/cad-studio/api/printer/status",
    ];
    const cadRes = await firstSuccessfulJson(cadUrls, fetchJson, 3000);
    if (cadRes) liveCadPrinter = cadRes.data;
  }
  if (liveCadPrinter && liveCadPrinter.ok) {
    sources.cadStudioLive = true;
    const pId = `device:${slugify(liveCadPrinter.id || "3d_printer")}`;
    store.upsertNode({
      id: pId,
      type: "device",
      label: liveCadPrinter.name || "3D Printer",
      aliases: [liveCadPrinter.id, liveCadPrinter.model, liveCadPrinter.serial, liveCadPrinter.ip].filter(Boolean),
      tags: ["3d_printer", liveCadPrinter.isPrinting ? "printing" : "idle"],
      attrs: {
        source: "cad-studio",
        category: "3d_printer",
        model: liveCadPrinter.model || "Printer",
        lanIp: liveCadPrinter.ip || null,
        serial: liveCadPrinter.serial || null,
        gcodeState: liveCadPrinter.gcode_state || null,
        isPrinting: Boolean(liveCadPrinter.isPrinting),
        progressPct: liveCadPrinter.mc_percent ?? null,
        subtaskName: liveCadPrinter.subtask_name || null,
      },
    });
    if (store.getNode("app:cad-studio")) {
      store.upsertEdge({ from: pId, to: "app:cad-studio", type: "CONTROLLED_BY" });
    }
    if (store.getNode("integration:3d_printer")) {
      store.upsertEdge({ from: pId, to: "integration:3d_printer", type: "DEPENDS_ON" });
    }
  }

  // --- Live MQTT Profiler compact behavioral context ---
  let liveProf = profilerContext;
  if (live && !liveProf) {
    const urls = [
      mqttProfilerUrl ? `${mqttProfilerUrl.replace(/\/+$/, "")}/api/profile/ai-context?budget=compact&format=json` : null,
      "http://pocket-cloud.local:8080/mqtt-profiler/api/profile/ai-context?budget=compact&format=json",
      ...webCandidateHosts.slice(0, 3).map((ip) => `http://${ip}:3200/mqtt-profiler/api/profile/ai-context?budget=compact&format=json`),
    ];
    const res = await firstSuccessfulJson(urls, fetchJson, 3500);
    if (res) liveProf = res.data;
  }
  if (liveProf && typeof liveProf === "object") {
    sources.mqttProfilerLive = true;
    const profileObj = liveProf.profile && typeof liveProf.profile === "object" ? liveProf.profile : liveProf;
    const transitions = Array.isArray(liveProf.roomTransitions)
      ? liveProf.roomTransitions
      : profileObj.routines && Array.isArray(profileObj.routines.roomTransitions)
        ? profileObj.routines.roomTransitions
        : [];
    for (const tr of transitions.slice(0, 30)) {
      const fromR = tr && (tr.from || tr.fromRoom);
      const toR = tr && (tr.to || tr.toRoom);
      if (!fromR || !toR || fromR === "utility" || toR === "utility" || fromR === toR) continue;
      if (store.getNode(`room:${fromR}`) && store.getNode(`room:${toR}`)) {
        store.upsertEdge({
          from: `room:${fromR}`,
          to: `room:${toR}`,
          type: "TRANSITIONS_TO",
          attrs: {
            count: tr.count || 1,
            avgGapSec: tr.avgGapSec || null,
            dominantTimeBucket: tr.dominantTimeBucket || null,
            prob: tr.prob || null,
          },
        });
      }
    }

    // Enrich room nodes with profiler activity stats
    for (const rm of profileObj.rooms || []) {
      if (!rm || !rm.roomId) continue;
      const roomNode = store.getNode(`room:${rm.roomId}`);
      if (roomNode) {
        roomNode.attrs = {
          ...(roomNode.attrs || {}),
          humanEvents: rm.humanEvents ?? null,
          activityScore: rm.activityScore ?? null,
          peakHours: rm.peakHours || [],
        };
      }
    }

    // Parse manual co-toggle sequences into CO_OCCURS_WITH edges
    for (const opp of profileObj.automationOpportunities || []) {
      if (!opp || opp.kind !== "manual_co_toggle" || !opp.title) continue;
      const m = String(opp.title).match(/Frequent sequence:\s*(.+?)\s*->\s*(.+)$/i);
      if (!m) continue;
      const srcSlug = slugify(m[1]);
      const dstSlug = slugify(m[2]);
      const srcId =
        (store.getNode(`device:${srcSlug}`) && `device:${srcSlug}`) ||
        (store.getNode(`device_group:${srcSlug}`) && `device_group:${srcSlug}`);
      const dstId =
        (store.getNode(`device:${dstSlug}`) && `device:${dstSlug}`) ||
        (store.getNode(`device_group:${dstSlug}`) && `device_group:${dstSlug}`);
      if (srcId && dstId && srcId !== dstId) {
        store.upsertEdge({
          from: srcId,
          to: dstId,
          type: "CO_OCCURS_WITH",
          attrs: { source: "mqtt-profiler", detail: opp.detail || opp.title },
        });
      }
    }
  }

  // --- Layer 2.9: Waymark Mental Palace & User Sheets Ingestion ---
  let livePalace = palaceData;
  if (live && !livePalace) {
    const wsHost = hostsById.get(workstationHostId);
    const urls = [
      evenCasterUrl ? `${evenCasterUrl.replace(/\/+$/, "")}/api/palace/graph` : null,
      "http://127.0.0.1:4100/even-caster/api/palace/graph",
      "http://pocket-cloud.local:8080/even-caster/api/palace/graph",
      wsHost && wsHost.lanIp ? `http://${wsHost.lanIp}:4100/even-caster/api/palace/graph` : null,
    ];
    const res = await firstSuccessfulJson(urls, fetchJson, 2500);
    if (res && res.data && res.data.ok) livePalace = res.data;
  }
  if (livePalace && typeof livePalace === "object") {
    sources.waymarkPalaceLive = true;
    const waymarkAppExists = Boolean(store.getNode("app:waymark"));
    const evenAppExists = Boolean(store.getNode("app:even-caster"));
    const sheetIdToNodeId = new Map();
    const sheetNameToNodeId = new Map();

    for (const sh of Array.isArray(livePalace.sheets) ? livePalace.sheets : []) {
      if (!sh || !sh.name) continue;
      const shSlug = slugify(sh.slug || sh.name);
      if (!shSlug) continue;
      const nodeId = `waymark_sheet:${shSlug}`;
      sheetIdToNodeId.set(sh.id, nodeId);
      sheetNameToNodeId.set(sh.name.toLowerCase(), nodeId);
      store.upsertNode({
        id: nodeId,
        type: "waymark_sheet",
        label: sh.name,
        aliases: [shSlug, sh.id].filter(Boolean),
        tags: sh.isMentalPalace ? ["waymark", "mental-palace"] : ["waymark"],
        attrs: {
          sheetId: sh.id || null,
          modifiedTime: sh.modifiedTime || null,
          isMentalPalace: Boolean(sh.isMentalPalace),
        },
      });
      if (waymarkAppExists) {
        store.upsertEdge({
          from: nodeId,
          to: "app:waymark",
          type: "STORED_IN",
          attrs: { source: "waymark-palace" },
        });
      }
    }

    const palaceNodeId =
      sheetNameToNodeId.get("pocket cloud mental palace") ||
      (livePalace.palaceSheetId && sheetIdToNodeId.get(livePalace.palaceSheetId)) ||
      null;

    for (const dayStr of Array.isArray(livePalace.days) ? livePalace.days : []) {
      if (!dayStr) continue;
      const dayNodeId = `day:${dayStr}`;
      store.upsertNode({
        id: dayNodeId,
        type: "day",
        label: dayStr,
        tags: ["mental-palace", "day"],
        attrs: { date: dayStr },
      });
      if (evenAppExists) {
        store.upsertEdge({
          from: dayNodeId,
          to: "app:even-caster",
          type: "DEPENDS_ON",
          attrs: { source: "waymark-palace" },
        });
      } else if (waymarkAppExists) {
        store.upsertEdge({
          from: dayNodeId,
          to: "app:waymark",
          type: "STORED_IN",
          attrs: { source: "waymark-palace" },
        });
      }
    }

    for (const mem of Array.isArray(livePalace.memories) ? livePalace.memories.slice(0, 60) : []) {
      if (!mem || (!mem.title && !mem.content)) continue;
      const memId = `memory:${slugify(mem.id || `${mem.title}-${mem.updated}`)}`;
      store.upsertNode({
        id: memId,
        type: "memory",
        label: mem.title || mem.category || "Memory",
        tags: [mem.category || "Memory", ...(Array.isArray(mem.tags) ? mem.tags : [])],
        attrs: {
          category: mem.category || "Memory",
          content: mem.content || "",
          updated: mem.updated || null,
          status: mem.status || "Active",
          source: mem.source || "even-caster",
        },
      });
      if (palaceNodeId) {
        store.upsertEdge({ from: memId, to: palaceNodeId, type: "STORED_IN", attrs: { source: "waymark-palace" } });
      } else if (waymarkAppExists) {
        store.upsertEdge({ from: memId, to: "app:waymark", type: "STORED_IN", attrs: { source: "waymark-palace" } });
      } else if (evenAppExists) {
        store.upsertEdge({ from: memId, to: "app:even-caster", type: "CAPTURED_ON", attrs: { source: "waymark-palace" } });
      }

      const dayStr = String(mem.updated || "").slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(dayStr) && store.getNode(`day:${dayStr}`)) {
        store.upsertEdge({ from: memId, to: `day:${dayStr}`, type: "CAPTURED_ON", attrs: { source: "waymark-palace" } });
      }

      for (const rawTag of Array.isArray(mem.tags) ? mem.tags : []) {
        const cleanTag = String(rawTag || "").trim();
        if (!cleanTag) continue;
        if (cleanTag.toLowerCase().startsWith("waymark:")) {
          const shName = cleanTag.slice("waymark:".length).trim().toLowerCase();
          const targetSheetNode = sheetNameToNodeId.get(shName);
          if (targetSheetNode) {
            store.upsertEdge({ from: memId, to: targetSheetNode, type: "RELATES_TO", attrs: { source: "waymark-palace" } });
          }
          continue;
        }
        const tagSlug = slugify(cleanTag);
        if (!tagSlug) continue;
        const roomCandidate = store.getNode(`room:${tagSlug}`) || store.getNode(`room:${tagSlug.replace(/-/g, "_")}`);
        if (roomCandidate) {
          store.upsertEdge({ from: memId, to: roomCandidate.id, type: "HAPPENED_IN", attrs: { source: "waymark-palace" } });
        }
        const appCandidate = store.getNode(`app:${tagSlug}`) || store.getNode(`app:${tagSlug.replace(/_/g, "-")}`);
        if (appCandidate) {
          store.upsertEdge({ from: memId, to: appCandidate.id, type: "RELATES_TO", attrs: { source: "waymark-palace" } });
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanTag)) {
          const topicId = `topic:${tagSlug}`;
          if (!store.getNode(topicId)) {
            store.upsertNode({
              id: topicId,
              type: "topic",
              label: cleanTag,
              tags: ["topic"],
              attrs: { slug: tagSlug },
            });
          }
          store.upsertEdge({ from: memId, to: topicId, type: "RELATES_TO", attrs: { source: "waymark-palace" } });
        }
      }
    }
  }

  // --- Layer 2.10: Direct Waymark Drive, Linker & Sheet Metadata Ingestion ---
  let liveWaymarkDrive = waymarkDriveData;
  if (live && !liveWaymarkDrive) {
    try {
      const siteCfg = getKgSyncSiteConfig();
      const collected = await collectWaymarkDriveData({ siteConfig: siteCfg });
      if (collected && collected.ok) liveWaymarkDrive = collected;
    } catch {}
  }
  if (liveWaymarkDrive && Array.isArray(liveWaymarkDrive.sheets) && liveWaymarkDrive.sheets.length > 0) {
    sources.waymarkDriveLive = true;
    const fallbackWaymarkBase = resolveWaymarkBaseUrl(getKgSyncSiteConfig());
    const waymarkAppExists = Boolean(store.getNode("app:waymark"));
    const nodeBySheetId = new Map();
    for (const existing of Object.values(store.state.nodes)) {
      if (existing && existing.type === "waymark_sheet" && existing.attrs && existing.attrs.sheetId) {
        nodeBySheetId.set(existing.attrs.sheetId, existing.id);
      }
    }

    const ensureWaymarkSheetNode = (sh) => {
      if (!sh || !sh.id) return null;
      const existingId = nodeBySheetId.get(sh.id);
      const slug = slugify(sh.slug || sh.name || sh.id);
      const nodeId = existingId || `waymark_sheet:${slug}`;
      const existingNode = store.getNode(nodeId);
      const templateHint = sh.templateHint || (existingNode && existingNode.attrs && existingNode.attrs.templateHint) || "sheet";
      const isRoadmap = templateHint === "kanban" || /(work board|roadmap|upgrades|execution plan)/i.test(String(sh.name || ""));
      const tags = new Set([...(existingNode ? existingNode.tags || [] : []), "waymark", templateHint]);
      if (sh.isPrimaryLinker) tags.add("primary-linker");
      if (sh.isPrimaryBlog) tags.add("primary-blog");
      if (sh.linkedFromPrimaryLinker) tags.add("community-linked");
      if (isRoadmap) tags.add("roadmap");

      const aliases = new Set([...(existingNode ? existingNode.aliases || [] : []), sh.id, slug]);
      if (sh.isPrimaryLinker) {
        aliases.add("primary-linker");
        aliases.add("waymark-primary-linker");
      }
      if (sh.isPrimaryBlog) {
        aliases.add("waymark-blog");
        aliases.add("primary-blog");
      }

      store.upsertNode({
        id: nodeId,
        type: "waymark_sheet",
        label: sh.name || (existingNode && existingNode.label) || sh.id,
        aliases: [...aliases].filter(Boolean),
        tags: [...tags].filter(Boolean),
        attrs: {
          ...(existingNode ? existingNode.attrs : {}),
          sheetId: sh.id,
          account: sh.account || (existingNode && existingNode.attrs && existingNode.attrs.account) || null,
          waymarkUrl: sh.waymarkUrl || `${fallbackWaymarkBase}/#/sheet/${sh.id}`,
          sheetsUrl: sh.sheetsUrl || `https://docs.google.com/spreadsheets/d/${sh.id}/edit`,
          modifiedTime: sh.modifiedTime || (existingNode && existingNode.attrs && existingNode.attrs.modifiedTime) || null,
          description: sh.description || (existingNode && existingNode.attrs && existingNode.attrs.description) || null,
          templateHint,
          headers: Array.isArray(sh.headers) && sh.headers.length ? sh.headers : (existingNode && existingNode.attrs && existingNode.attrs.headers) || [],
          rowCount: typeof sh.rowCount === "number" ? sh.rowCount : (existingNode && existingNode.attrs && existingNode.attrs.rowCount) ?? null,
          summary: sh.summary || (existingNode && existingNode.attrs && existingNode.attrs.summary) || null,
          isPrimaryLinker: Boolean(sh.isPrimaryLinker || (existingNode && existingNode.attrs && existingNode.attrs.isPrimaryLinker)),
          isPrimaryBlog: Boolean(sh.isPrimaryBlog || (existingNode && existingNode.attrs && existingNode.attrs.isPrimaryBlog)),
          linkedFromPrimaryLinker: Boolean(sh.linkedFromPrimaryLinker || (existingNode && existingNode.attrs && existingNode.attrs.linkedFromPrimaryLinker)),
        },
      });
      nodeBySheetId.set(sh.id, nodeId);
      if (waymarkAppExists) {
        store.upsertEdge({
          from: nodeId,
          to: "app:waymark",
          type: "STORED_IN",
          attrs: { source: "waymark-drive" },
        });
      }
      return nodeId;
    };

    for (const sh of liveWaymarkDrive.sheets) {
      ensureWaymarkSheetNode(sh);
    }

    const linkerNodeId = liveWaymarkDrive.primaryLinkerSheetId
      ? nodeBySheetId.get(liveWaymarkDrive.primaryLinkerSheetId)
      : null;
    if (linkerNodeId) {
      for (const link of Array.isArray(liveWaymarkDrive.linkerLinks) ? liveWaymarkDrive.linkerLinks : []) {
        if (!link || !link.sheetId) continue;
        const targetNodeId =
          nodeBySheetId.get(link.sheetId) ||
          ensureWaymarkSheetNode({
            id: link.sheetId,
            name: link.name || link.sheetId,
            description: link.description || null,
            linkedFromPrimaryLinker: true,
            templateHint: inferWaymarkTemplateHint(link.name, []),
          });
        if (targetNodeId && targetNodeId !== linkerNodeId) {
          store.upsertEdge({
            from: linkerNodeId,
            to: targetNodeId,
            type: "RELATES_TO",
            attrs: {
              source: "waymark-linker",
              relation: "links_to",
              description: link.description || null,
              linkType: link.linkType || null,
              tags: link.tags || [],
            },
          });
        }
      }
    }
  }

  // --- Command Bus live capability manifests ---
  let liveCmdCatalog = commandCatalog;
  if (live && !liveCmdCatalog) {
    const cmdUrls = [
      clusterAgentUrl ? `${clusterAgentUrl.replace(/\/+$/, "")}/api/cmd/catalog` : null,
      "http://127.0.0.1:8080/api/cmd/catalog",
      "http://pocket-cloud.local:8080/api/cmd/catalog",
    ].filter(Boolean);
    const cmdRes = await firstSuccessfulJson(cmdUrls, fetchJson, 1500);
    if (cmdRes && cmdRes.data && cmdRes.data.ok) liveCmdCatalog = cmdRes.data;
  }
  if (liveCmdCatalog && Array.isArray(liveCmdCatalog.actions)) {
    sources.commandBusLive = true;
    const actionsByApp = new Map();
    for (const act of liveCmdCatalog.actions) {
      if (!act || !act.id) continue;
      const appName = act.provider && act.provider.app ? act.provider.app : null;
      if (appName) {
        if (!actionsByApp.has(appName)) actionsByApp.set(appName, []);
        actionsByApp.get(appName).push(act.id);
      }
      const existingAct = store.state.actions && store.state.actions[act.id];
      if (!existingAct || existingAct.source !== "builtin") {
        store.recordAction({
          id: act.id,
          title: act.title || act.id,
          description: act.description || "",
          category: act.domain || "command-bus",
          aliases: Array.isArray(act.aliases) ? act.aliases : [],
          safetyLevel: act.safetyLevel === "safe" ? "read" : "mutate",
          paramsSchema: act.paramsSchema || {},
          steps: [{ kind: "bus_cmd", actionId: act.id, params: {} }],
        });
      }
    }
    for (const [appName, actIds] of actionsByApp.entries()) {
      const appNode = store.getNode(`app:${appName}`);
      if (appNode) {
        appNode.attrs = { ...(appNode.attrs || {}), commandBusActions: actIds };
      }
    }
  }

  // --- Agent Studio Chronological AI Knowledge Graph federation ---
  let liveChrono = agentStudioChrono;
  if (live && !liveChrono) {
    const asApp = store.getNode("app:agent-studio");
    const wsNode = store.getNode(`host:${workstationHostId}`) || Object.values(store.state.nodes).find((n) => n.type === "host" && n.attrs && (n.attrs.capabilities || []).includes("agy"));
    const chronoUrls = [
      asApp && asApp.attrs && asApp.attrs.directUrl ? `${asApp.attrs.directUrl.replace(/\/+$/, "")}/api/chrono/export?limit=100` : null,
      wsNode && wsNode.attrs && wsNode.attrs.lanIp
        ? `http://${wsNode.attrs.lanIp}:5100/agent-studio/api/chrono/export?limit=100`
        : null,
      "http://127.0.0.1:5100/agent-studio/api/chrono/export?limit=100",
      "http://pocket-cloud.local:8080/agent-studio/api/chrono/export?limit=100",
    ].filter(Boolean);
    const chronoRes = await firstSuccessfulJson(chronoUrls, fetchJson, 3500);
    if (chronoRes && chronoRes.data && chronoRes.data.ok) liveChrono = chronoRes.data;
  }
  if (liveChrono && Array.isArray(liveChrono.runs)) {
    sources.agentStudioChrono = true;
    const chronoDays = Array.isArray(liveChrono.days) ? liveChrono.days : [];
    const sortedChronoDays = [...chronoDays].sort((a, b) => String(a.dayKey || "").localeCompare(String(b.dayKey || "")));
    for (let i = 0; i < sortedChronoDays.length; i++) {
      const d = sortedChronoDays[i];
      if (!d || !d.dayKey) continue;
      const dayId = `day:${d.dayKey}`;
      if (!store.getNode(dayId)) {
        store.upsertNode({
          id: dayId,
          type: "day",
          label: d.dayKey,
          namespace: "memory",
          privacyScope: "private",
          source: "agent-studio-chrono",
          attrs: { dayKey: d.dayKey, weekKey: d.weekKey || null, runCount: d.runCount || 0 },
        });
      }
      if (i + 1 < sortedChronoDays.length && sortedChronoDays[i + 1].dayKey) {
        store.upsertEdge({
          from: dayId,
          to: `day:${sortedChronoDays[i + 1].dayKey}`,
          type: "NEXT_DAY",
          namespace: "memory",
          privacyScope: "private",
          source: "agent-studio-chrono",
        });
      }
    }

    for (const s of Array.isArray(liveChrono.series) ? liveChrono.series : []) {
      if (!s || !s.id) continue;
      const agentNodeId = `ai_agent:${s.id}`;
      store.upsertNode({
        id: agentNodeId,
        type: "ai_agent",
        label: s.name || s.id,
        tags: ["ai-agent", s.category || "autonomous-agent"],
        namespace: "memory",
        privacyScope: "private",
        source: "agent-studio-chrono",
        attrs: {
          seriesId: s.id,
          category: s.category || "autonomous-agent",
          autonomous: Boolean(s.autonomous),
          color: s.color || "#a855f7",
          runCount: s.runCount || 0,
        },
      });
      const anchorId = store.getNode("app:agent-studio")
        ? "app:agent-studio"
        : store.getNode("cluster:pocket-cloud")
          ? "cluster:pocket-cloud"
          : null;
      if (anchorId) {
        store.upsertEdge({
          from: agentNodeId,
          to: anchorId,
          type: "STORED_IN",
          namespace: "memory",
          privacyScope: "private",
          source: "agent-studio-chrono",
        });
      }
    }

    const importedRunIds = new Set();
    for (const r of liveChrono.runs) {
      if (!r || !r.id) continue;
      const runNodeId = `ai_run:${r.id}`;
      importedRunIds.add(r.id);
      store.upsertNode({
        id: runNodeId,
        type: "ai_run",
        label: String(r.title || r.id).slice(0, 80),
        tags: ["ai-run", r.seriesId || "", r.status || ""].filter(Boolean),
        namespace: "memory",
        privacyScope: "private",
        source: "agent-studio-chrono",
        observedAt: r.startedAt || null,
        attrs: {
          chronoRunId: r.id,
          seriesId: r.seriesId || null,
          dayKey: r.dayKey || null,
          status: r.status || "done",
          model: r.model || null,
          summary: String(r.summary || "").slice(0, 240),
          metrics: r.metrics || null,
        },
      });
      if (r.seriesId && store.getNode(`ai_agent:${r.seriesId}`)) {
        store.upsertEdge({
          from: runNodeId,
          to: `ai_agent:${r.seriesId}`,
          type: "PRODUCED_BY",
          namespace: "memory",
          privacyScope: "private",
          source: "agent-studio-chrono",
        });
      }
      if (r.dayKey && store.getNode(`day:${r.dayKey}`)) {
        store.upsertEdge({
          from: runNodeId,
          to: `day:${r.dayKey}`,
          type: "CAPTURED_ON",
          namespace: "memory",
          privacyScope: "private",
          source: "agent-studio-chrono",
        });
      }
      for (const ent of Array.isArray(r.entities) ? r.entities : []) {
        if (!ent || !ent.id) continue;
        if (store.getNode(ent.id)) {
          const edgeType = ent.kind === "host" || ent.kind === "app" ? "OPERATES_ON" : "ABOUT";
          store.upsertEdge({
            from: runNodeId,
            to: ent.id,
            type: edgeType,
            namespace: "memory",
            privacyScope: "private",
            source: "agent-studio-chrono",
          });
        }
      }
    }

    const ALLOWED_CHRONO_EDGES = new Set(["FOLLOWS_SELF", "MEMORY_CARRIES", "CHAINED_FROM", "REPEATS_PATTERN", "CROSS_TIME_ECHO"]);
    for (const e of Array.isArray(liveChrono.edges) ? liveChrono.edges : []) {
      if (!e || !ALLOWED_CHRONO_EDGES.has(e.edgeType)) continue;
      if (importedRunIds.has(e.fromId) && importedRunIds.has(e.toId)) {
        store.upsertEdge({
          from: `ai_run:${e.fromId}`,
          to: `ai_run:${e.toId}`,
          type: e.edgeType,
          namespace: "memory",
          privacyScope: "private",
          source: "agent-studio-chrono",
          attrs: { spanSec: e.spanSec || null, reason: e.reason || "" },
        });
      }
    }

    for (const ml of Array.isArray(liveChrono.manualLinks) ? liveChrono.manualLinks : []) {
      if (!ml || !ml.fromId || !ml.toId) continue;
      if (importedRunIds.has(ml.fromId) && importedRunIds.has(ml.toId)) {
        store.upsertEdge({
          from: `ai_run:${ml.fromId}`,
          to: `ai_run:${ml.toId}`,
          type: "MANUAL_LINK",
          namespace: "memory",
          privacyScope: "private",
          source: "agent-studio-chrono",
          attrs: { linkType: ml.linkType || "RELATES_TO", note: ml.note || "" },
        });
      }
    }
  }

  // --- Layer 2b: Pluggable Domain Collectors (Riddle's Diary, Even Caster Palace, custom plugins) ---
  const shouldRunCollectors =
    runCollectors === true ||
    (live !== false && !disableLocalCollectors && process.env.POCKET_CLOUD_SITE_CONFIG !== "none");
  if (shouldRunCollectors) {
    const collectorResults = await collectorRegistry.runCollectors(store, {
      repoRoot,
      live,
      riddlesDiaryDbPath,
      evenCasterPalacePath,
      driveIndexDbPath,
      householdContactsRows,
      householdContactsCachePath,
    });
    sources.collectors = Object.fromEntries(
      Object.entries(collectorResults).map(([k, v]) => [k, Boolean(v && v.ok)])
    );
  }

  // --- Layer 3: Inference & Gap-Verification Engine ---
  store.state.inferences = runInferenceEngine(store, {
    liveFleet,
    liveHome,
    liveDisc,
    liveSound,
    liveProf,
    liveNodeRed,
    liveFloorplan,
    liveBim,
    liveGameCaster,
    liveCadPrinter,
    gitState,
    versionHistory,
    catalog,
  });
  if (store.state.inferences && store.state.inferences.versionControl) {
    store.state.versionControl = store.state.inferences.versionControl;
  }

  // Always re-apply persisted human curations/overrides after every live sync & inference pass
  store.applyOverrides();

  // Compute temporal class, relevanceScore, and lifecycle for every node
  applyTemporalScoring(store);

  store.state.syncedAt = new Date().toISOString();
  store.state.sources = sources;
  store.state.fingerprint = store.computeFingerprint();
  store.recordHistorySnapshot();
  store.save();

  return {
    ok: true,
    sources,
    summary: store.summary(),
    inferences: {
      inferredEdgeCount: store.state.inferences.inferredEdgeCount,
      appliedCount: (store.state.inferences.appliedInferences || []).length,
      contradictionCount: (store.state.inferences.contradictions || []).length,
      proposalCount: (store.state.inferences.proposals || []).length,
    },
    versionControl: store.state.versionControl,
  };
}

module.exports = {
  syncKnowledgeGraph,
  defaultFetchJson,
};
