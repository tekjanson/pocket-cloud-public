"use strict";

const http = require("http");
const net = require("net");
const fs = require("fs");
const path = require("path");

const proxyHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 16,
  keepAliveMsecs: 15000,
});

const localAppsCache = new Map();
const envKeysCache = new Map();
const clusterAppsWriteCache = new Map();

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function normalizePrefix(val, fallback = "") {
  const s = String(val || "").trim();
  if (!s) return fallback;
  if (s === "/") return "/";
  return "/" + s.replace(/^\/+|\/+$/g, "");
}

function normalizeHostname(val, name) {
  const raw = String(val || `${name}.local`).trim().toLowerCase();
  if (!raw) return "";
  return raw.includes(".") ? raw : `${raw}.local`;
}

function escapeHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeLocalUpstreamHost(val) {
  const raw = String(val || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw === "localhost") return "localhost";
  if (net.isIPv4(raw) === false) return "";
  const parts = raw.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return "";
  const [a, b] = parts;
  if (a === 127) return raw; // loopback
  if (a === 10) return raw; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return raw; // RFC1918
  if (a === 192 && b === 168) return raw; // RFC1918
  if (a === 169 && b === 254) return raw; // link-local
  if (a === 100 && b >= 64 && b <= 127) return raw; // CGNAT / Tailscale
  return "";
}

function normalizeAppMeta(meta) {
  const name = String(meta.name || "").trim();
  const routePrefix = normalizePrefix(meta.routePrefix, `/apps/${name}`);
  const basePath = meta.basePath ? normalizePrefix(meta.basePath, "") : "";
  const stripPrefix =
    typeof meta.stripPrefix === "boolean"
      ? meta.stripPrefix
      : !(basePath && basePath === routePrefix);
  const portNum = meta.port !== undefined && meta.port !== null && meta.port !== "" ? parseInt(meta.port, 10) : null;
  const port = portNum && portNum > 0 && portNum < 65536 ? portNum : null;
  const isPrivate = Boolean(meta.private || meta.authRequired);

  return {
    name,
    displayName: String(meta.displayName || name).trim(),
    description: String(meta.description || "").trim(),
    port,
    upstreamHost: normalizeLocalUpstreamHost(meta.upstreamHost),
    proxyViaAgent: Boolean(meta.proxyViaAgent),
    authRequired: isPrivate,
    private: isPrivate,
    group: String(meta.group || "").trim(),
    iconKind: String(meta.iconKind || "").trim(),
    hostname: normalizeHostname(meta.hostname, name),
    routePrefix,
    basePath,
    stripPrefix,
    healthPath: String(meta.healthPath || (basePath ? `${basePath}/` : "/")).trim() || "/",
    command: String(meta.command || "").trim(),
    workdir: String(meta.workdir || "").trim(),
    gitUrl: String(meta.gitUrl || "").trim(),
    gitRef: String(meta.gitRef || "").trim(),
    icon: String(meta.icon || name.slice(0, 2).toUpperCase()).trim().slice(0, 4),
    color: String(meta.color || "#3b82f6").trim(),
    version: String(meta.version || "1.0.0").trim(),
    deployedAt: meta.deployedAt || new Date().toISOString(),
  };
}

function loadLocalApps(clusterDir) {
  const filePath = path.join(clusterDir, "apps.json");
  const now = Date.now();
  const cached = localAppsCache.get(filePath);
  if (cached && now - cached.checkedAtMs < 1500) {
    return cached.apps;
  }
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(filePath).mtimeMs || 0;
  } catch {
    mtimeMs = 0;
  }
  if (cached && cached.mtimeMs === mtimeMs) {
    cached.checkedAtMs = now;
    return cached.apps;
  }
  const raw = readJsonSafe(filePath, { apps: {} });
  const out = {};
  if (raw && raw.apps && typeof raw.apps === "object" && !Array.isArray(raw.apps)) {
    for (const [k, v] of Object.entries(raw.apps)) {
      if (v && (v.name || k)) out[v.name || k] = normalizeAppMeta({ name: k, ...v });
    }
  } else if (Array.isArray(raw && raw.apps ? raw.apps : raw)) {
    const arr = Array.isArray(raw) ? raw : raw.apps;
    for (const v of arr) {
      if (v && v.name) out[v.name] = normalizeAppMeta(v);
    }
  }
  localAppsCache.set(filePath, { mtimeMs, checkedAtMs: now, apps: out });
  return out;
}

function saveLocalApps(clusterDir, appsMap) {
  const filePath = path.join(clusterDir, "apps.json");
  writeJsonAtomic(filePath, {
    updatedAt: new Date().toISOString(),
    apps: appsMap,
  });
  localAppsCache.delete(filePath);
}

function upsertLocalApp(clusterDir, meta) {
  const map = loadLocalApps(clusterDir);
  const existing = map[meta.name] || {};
  const merged = normalizeAppMeta({
    ...existing,
    ...meta,
    deployedAt: new Date().toISOString(),
  });
  map[merged.name] = merged;
  saveLocalApps(clusterDir, map);
  return merged;
}

function removeLocalApp(clusterDir, name) {
  const map = loadLocalApps(clusterDir);
  const existed = Boolean(map[name]);
  delete map[name];
  saveLocalApps(clusterDir, map);
  return existed;
}

function readEnvKeys(envPath) {
  const now = Date.now();
  const cached = envKeysCache.get(envPath);
  if (cached && now - cached.checkedAtMs < 2000) {
    return cached.value;
  }
  try {
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(envPath).mtimeMs || 0;
    } catch {
      envKeysCache.set(envPath, { mtimeMs: -1, checkedAtMs: now, value: [] });
      return [];
    }
    if (cached && cached.mtimeMs === mtimeMs) {
      cached.checkedAtMs = now;
      return cached.value;
    }
    const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    const keys = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq > 0) keys.push(trimmed.slice(0, eq).trim());
    }
    envKeysCache.set(envPath, { mtimeMs, checkedAtMs: now, value: keys });
    return keys;
  } catch {
    return [];
  }
}

function buildLocalAppsStatus(clusterDir, servicesList = [], homeDir = "", dockerApps = []) {
  const map = loadLocalApps(clusterDir);
  const svcByName = new Map();
  for (const s of servicesList || []) {
    if (s && s.name) svcByName.set(s.name, s);
  }
  const hosted = Object.values(map).map((app) => {
    const svc = svcByName.get(app.name);
    const appDir = app.workdir || (homeDir ? path.join(homeDir, "apps", app.name) : "");
    const hasPrev = Boolean(homeDir && fs.existsSync(path.join(homeDir, "apps", `${app.name}.prev`)));
    const envKeys = appDir ? readEnvKeys(path.join(appDir, ".env")) : [];
    return {
      ...app,
      runtime: app.runtime || "hosted",
      state: svc ? svc.state : "missing",
      pid: svc ? svc.pid : null,
      enabled: svc ? Boolean(svc.enabled) : false,
      detail: svc ? svc.detail : "",
      hasPrev,
      envKeys,
    };
  });

  const hostedNames = new Set(hosted.map((a) => a.name));
  for (const d of dockerApps || []) {
    if (!d) continue;
    const baseName = String(d.containerName || d.name || "").trim();
    if (!baseName) continue;
    const collides = hostedNames.has(baseName);
    const resolvedName = collides ? `docker-${baseName}` : baseName;
    const rawDisplay = String(d.displayName || baseName).trim();
    hosted.push({
      ...d,
      name: resolvedName,
      containerName: baseName,
      displayName: collides && !rawDisplay.includes("(Docker)") ? `${rawDisplay} (Docker)` : rawDisplay,
      runtime: "docker",
    });
  }
  return hosted;
}

function formatDirectHttpUrl(host, port, scheme = "http", basePath = "") {
  if (!host || !port) return null;
  const s = scheme === "https" ? "https" : "http";
  const omitPort = (s === "http" && port === 80) || (s === "https" && port === 443);
  return `${s}://${host}${omitPort ? "" : `:${port}`}${basePath || ""}/`;
}

function aggregateClusterApps({ nodeEntries = [], haHostname = "pocket-cloud.local", agentPort = 8080, clusterDir }) {
  const agg = new Map();
  const dockerAgg = new Map();
  const hostedNames = new Set();

  // Pass 1: Aggregate all cluster-hosted (runit/systemd) apps
  for (const node of nodeEntries) {
    const apps = Array.isArray(node.apps) ? node.apps : [];
    for (const app of apps) {
      if (!app || !app.name || app.name === "pocket-cloud" || app.runtime === "docker") continue;
      hostedNames.add(app.name);
      let entry = agg.get(app.name);
      if (!entry) {
        const isPrivate = Boolean(app.private || app.authRequired);
        entry = {
          name: app.name,
          displayName: app.displayName || app.name,
          description: app.description || "",
          runtime: app.runtime || "hosted",
          port: app.port || null,
          upstreamHost: normalizeLocalUpstreamHost(app.upstreamHost),
          proxyViaAgent: Boolean(app.proxyViaAgent),
          authRequired: isPrivate,
          private: isPrivate,
          group: String(app.group || "").trim(),
          iconKind: String(app.iconKind || "").trim(),
          hostname: app.hostname || `${app.name}.local`,
          routePrefix: app.routePrefix || `/apps/${app.name}`,
          basePath: app.basePath || "",
          stripPrefix: typeof app.stripPrefix === "boolean" ? app.stripPrefix : true,
          healthPath: app.healthPath || "/",
          icon: app.icon || app.name.slice(0, 2).toUpperCase(),
          color: app.color || "#3b82f6",
          version: app.version || "1.0.0",
          system: false,
          url: app.port ? `http://${haHostname}:${agentPort}${app.routePrefix || `/apps/${app.name}`}/` : null,
          vhostUrl:
            app.port && app.hostname ? `http://${app.hostname}:${agentPort}/` : null,
          instances: [],
          healthyInstances: 0,
          totalInstances: 0,
          hasPrev: false,
        };
        agg.set(app.name, entry);
      }

      const host = node.lanIp && node.lanIp !== "unknown" ? node.lanIp : node.tailscaleIp || node.hostname;
      const directUrl =
        !entry.proxyViaAgent && entry.port && host
          ? `http://${host}:${entry.port}${entry.basePath || ""}/`
          : null;
      const tailscaleDirectUrl =
        !entry.proxyViaAgent && entry.port && node.tailscaleIp
          ? `http://${node.tailscaleIp}:${entry.port}${entry.basePath || ""}/`
          : null;

      const isHealthy = Boolean(node.online && app.state === "run");
      if (isHealthy) entry.healthyInstances += 1;
      entry.totalInstances += 1;
      if (app.hasPrev) entry.hasPrev = true;

      const battPct = node.battery && typeof node.battery.percentage === "number" ? node.battery.percentage : null;
      const battTempC = node.battery && typeof node.battery.temperature === "number" ? node.battery.temperature : null;
      const loadPct =
        node.cpu && typeof node.cpu.workloadPct === "number"
          ? node.cpu.workloadPct
          : node.cpu && typeof node.cpu.loadPct === "number"
            ? node.cpu.loadPct
            : null;

      entry.instances.push({
        nodeId: node.nodeId,
        online: Boolean(node.online),
        via: node.via || null,
        lanIp: node.lanIp && node.lanIp !== "unknown" ? node.lanIp : null,
        tailscaleIp: node.tailscaleIp || null,
        agentPort: node.port || agentPort,
        state: node.online ? app.state || "unknown" : "offline",
        pid: app.pid || null,
        enabled: Boolean(app.enabled),
        hasPrev: Boolean(app.hasPrev),
        envKeys: Array.isArray(app.envKeys) ? app.envKeys : [],
        version: app.version || entry.version,
        deployedAt: app.deployedAt || null,
        batteryPct: battPct,
        batteryTempC: battTempC,
        loadPct,
        directUrl,
        tailscaleDirectUrl,
      });
    }
  }

  // Pass 2: Aggregate auto-discovered Docker containers without colliding with hosted apps
  for (const node of nodeEntries) {
    const apps = Array.isArray(node.apps) ? node.apps : [];
    for (const app of apps) {
      if (!app || app.runtime !== "docker") continue;
      const containerName = String(app.containerName || app.name || "").trim();
      if (!containerName || containerName === "pocket-cloud") continue;
      const collides = hostedNames.has(containerName);
      const aggName = collides ? `docker-${containerName}` : containerName;
      const rawDisplay = String(app.displayName || containerName).trim();
      const displayName = collides && !rawDisplay.includes("(Docker)") ? `${rawDisplay} (Docker)` : rawDisplay;

      let entry = dockerAgg.get(aggName);
      if (!entry) {
        entry = {
          name: aggName,
          containerName,
          displayName,
          description: app.description || app.dockerImage || containerName,
          runtime: "docker",
          port: app.port || null,
          ports: Array.isArray(app.ports) ? app.ports.slice() : (app.port ? [app.port] : []),
          webPort: app.webPort || null,
          webScheme: app.webScheme || "http",
          hostname: "",
          routePrefix: "",
          basePath: "",
          stripPrefix: false,
          healthPath: "/",
          icon: app.icon || containerName.slice(0, 2).toUpperCase(),
          color: app.color || "#0ea5e9",
          version: app.version || "latest",
          system: false,
          dockerImage: app.dockerImage || "",
          composeProject: app.composeProject || null,
          url: null,
          tailscaleUrl: null,
          vhostUrl: null,
          instances: [],
          healthyInstances: 0,
          totalInstances: 0,
          hasPrev: false,
        };
        dockerAgg.set(aggName, entry);
      } else {
        if (!entry.port && app.port) entry.port = app.port;
        if (!entry.webPort && app.webPort) entry.webPort = app.webPort;
        if (Array.isArray(app.ports)) {
          const pSet = new Set(entry.ports);
          for (const p of app.ports) if (!pSet.has(p)) entry.ports.push(p);
        }
      }

      const host = node.lanIp && node.lanIp !== "unknown" ? node.lanIp : node.tailscaleIp || node.hostname;
      const instWebPort = app.webPort || entry.webPort || null;
      const instWebScheme = app.webScheme || entry.webScheme || "http";
      const directUrl = instWebPort && host ? formatDirectHttpUrl(host, instWebPort, instWebScheme) : null;
      const tailscaleDirectUrl =
        instWebPort && node.tailscaleIp
          ? formatDirectHttpUrl(node.tailscaleIp, instWebPort, instWebScheme)
          : null;

      const isHealthy = Boolean(node.online && app.state === "run");
      if (isHealthy) entry.healthyInstances += 1;
      entry.totalInstances += 1;

      entry.instances.push({
        nodeId: node.nodeId,
        online: Boolean(node.online),
        via: node.via || null,
        lanIp: node.lanIp && node.lanIp !== "unknown" ? node.lanIp : null,
        tailscaleIp: node.tailscaleIp || null,
        state: node.online ? app.state || "unknown" : "offline",
        pid: app.pid || null,
        enabled: Boolean(app.enabled),
        hasPrev: false,
        envKeys: [],
        version: app.version || entry.version,
        deployedAt: app.deployedAt || null,
        directUrl,
        tailscaleDirectUrl,
        runtime: "docker",
        containerName,
        dockerImage: app.dockerImage || "",
        dockerState: app.dockerState || app.state || "unknown",
        dockerStatus: app.dockerStatus || app.detail || "",
        dockerHealth: app.dockerHealth || null,
        dockerId: app.dockerId || "",
        dockerNetworks: app.dockerNetworks || "",
        composeProject: app.composeProject || null,
        ports: Array.isArray(app.ports) ? app.ports : [],
        webPort: app.webPort || null,
        webScheme: instWebScheme,
      });
    }
  }

  for (const entry of dockerAgg.values()) {
    const runWithUrl = entry.instances.find((i) => i.online && i.state === "run" && i.directUrl);
    const anyWithUrl = entry.instances.find((i) => i.directUrl);
    entry.url = (runWithUrl || anyWithUrl || {}).directUrl || null;
    const runWithTs = entry.instances.find((i) => i.online && i.state === "run" && i.tailscaleDirectUrl);
    const anyWithTs = entry.instances.find((i) => i.tailscaleDirectUrl);
    entry.tailscaleUrl = (runWithTs || anyWithTs || {}).tailscaleDirectUrl || null;
  }

  const onlineNodes = nodeEntries.filter((n) => n.online);
  const systemApp = {
    name: "pocket-cloud",
    displayName: "Pocket Cloud",
    description: "HA Federated Android Cluster, Control Plane & Cluster Power Telemetry",
    runtime: "core",
    port: agentPort,
    hostname: haHostname,
    routePrefix: "/",
    basePath: "",
    stripPrefix: false,
    healthPath: "/health",
    icon: "PC",
    color: "#6366f1",
    version: (onlineNodes[0] && onlineNodes[0].version) || "1.2.0",
    system: true,
    url: `http://${haHostname}:${agentPort}/`,
    vhostUrl: `http://${haHostname}:${agentPort}/`,
    healthyInstances: onlineNodes.length,
    totalInstances: nodeEntries.length,
    hasPrev: false,
    instances: nodeEntries.map((n) => {
      const nPort = n.port || agentPort;
      return {
        nodeId: n.nodeId,
        online: Boolean(n.online),
        via: n.via || null,
        lanIp: n.lanIp && n.lanIp !== "unknown" ? n.lanIp : null,
        tailscaleIp: n.tailscaleIp || null,
        port: nPort,
        state: n.online ? "run" : "offline",
        pid: null,
        enabled: true,
        hasPrev: false,
        envKeys: [],
        version: n.version || null,
        directUrl:
          n.lanIp && n.lanIp !== "unknown"
            ? `http://${n.lanIp}:${nPort}/`
            : n.tailscaleIp
              ? `http://${n.tailscaleIp}:${nPort}/`
              : null,
        tailscaleDirectUrl: n.tailscaleIp ? `http://${n.tailscaleIp}:${nPort}/` : null,
      };
    }),
  };

  const hostedList = Array.from(agg.values()).sort((a, b) => a.name.localeCompare(b.name));
  const dockerList = Array.from(dockerAgg.values()).sort((a, b) => {
    const aRun = a.healthyInstances > 0 ? 1 : 0;
    const bRun = b.healthyInstances > 0 ? 1 : 0;
    if (aRun !== bRun) return bRun - aRun;
    return a.name.localeCompare(b.name);
  });

  const appsList = [systemApp, ...hostedList, ...dockerList];

  if (clusterDir) {
    try {
      const clusterAppsPath = path.join(clusterDir, "cluster-apps.json");
      const persistedApps = appsList.filter((a) => !a.system && a.runtime !== "docker").map((a) => ({
        name: a.name,
        hostname: a.hostname,
        routePrefix: a.routePrefix,
        basePath: a.basePath,
        stripPrefix: a.stripPrefix,
        port: a.port,
        upstreamHost: a.upstreamHost || "",
        proxyViaAgent: Boolean(a.proxyViaAgent),
        authRequired: Boolean(a.authRequired || a.private),
        private: Boolean(a.private || a.authRequired),
        group: a.group || "",
        iconKind: a.iconKind || "",
      }));
      const sig = JSON.stringify({ haHostname, agentPort, apps: persistedApps });
      if (clusterAppsWriteCache.get(clusterAppsPath) !== sig || !fs.existsSync(clusterAppsPath)) {
        writeJsonAtomic(clusterAppsPath, {
          haHostname,
          agentPort,
          updatedAt: new Date().toISOString(),
          apps: persistedApps,
        });
        clusterAppsWriteCache.set(clusterAppsPath, sig);
      }
    } catch {
      // ignore write error
    }
  }

  return appsList;
}

function extractRequestHostname(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end > 0 ? raw.slice(0, end + 1) : raw;
  }
  const colon = raw.indexOf(":");
  return colon > 0 ? raw.slice(0, colon) : raw;
}

function isIpOrNodeHost(hostname, ownHosts = new Set()) {
  if (!hostname) return true;
  if (ownHosts.has(hostname)) return true;
  if (net.isIP(hostname.replace(/^\[|\]$/g, "")) !== 0) return true;
  return false;
}

function matchAppRequest(req, pathname, search, clusterApps = [], ownHosts = new Set()) {
  const host = extractRequestHostname(req.headers && req.headers.host);
  const nonSystem = (clusterApps || []).filter((a) => a && !a.system && a.runtime !== "docker");

  if (host && !isIpOrNodeHost(host, ownHosts)) {
    const vhostMatch = nonSystem.find((a) => a.hostname && a.hostname.toLowerCase() === host);
    if (vhostMatch) {
      if (vhostMatch.basePath && !pathname.startsWith(vhostMatch.basePath)) {
        const suffix = pathname === "/" ? "/" : pathname;
        return {
          app: vhostMatch,
          redirectTo: `${vhostMatch.basePath}${suffix}${search || ""}`,
        };
      }
      return { app: vhostMatch, targetPath: `${pathname}${search || ""}` };
    }
  }

  const customMatch = nonSystem.find((a) => {
    const rp = a.routePrefix;
    if (!rp || rp === "/" || rp.startsWith("/apps/")) return false;
    return pathname === rp || pathname.startsWith(`${rp}/`);
  });
  if (customMatch) {
    const rp = customMatch.routePrefix;
    if (pathname === rp) {
      return { app: customMatch, redirectTo: `${rp}/${search || ""}` };
    }
    const rest = pathname.slice(rp.length) || "/";
    if (customMatch.stripPrefix === false) {
      return { app: customMatch, targetPath: `${pathname}${search || ""}` };
    }
    return { app: customMatch, targetPath: `${rest}${search || ""}` };
  }

  const m = pathname.match(/^\/apps\/([a-zA-Z0-9._-]+)(\/.*)?$/);
  if (m) {
    const reqName = m[1].toLowerCase();
    const app = nonSystem.find((a) => a.name.toLowerCase() === reqName);
    if (app) {
      const rest = m[2];
      if (!rest) {
        return { app, redirectTo: `/apps/${app.name}/${search || ""}` };
      }
      if (app.routePrefix && app.routePrefix !== `/apps/${app.name}` && app.stripPrefix === false) {
        return { app, redirectTo: `${app.routePrefix}${rest || "/"}${search || ""}` };
      }
      if (app.stripPrefix === false) {
        return { app, targetPath: `${pathname}${search || ""}` };
      }
      return { app, targetPath: `${rest || "/"}${search || ""}` };
    }
  }

  return null;
}

function subnet24(ip) {
  const m = String(ip || "").trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  for (let i = 1; i <= 4; i += 1) {
    if (Number(m[i]) > 255) return null;
  }
  return `${m[1]}.${m[2]}.${m[3]}`;
}

function sameIpv4Subnet(ipA, ipB) {
  const sA = subnet24(ipA);
  const sB = subnet24(ipB);
  return Boolean(sA && sB && sA === sB);
}

function scoreUpstreamCandidate(inst, selfNodeId) {
  const batt = typeof inst.batteryPct === "number" ? inst.batteryPct : null;
  const temp = typeof inst.batteryTempC === "number" ? inst.batteryTempC : null;
  const load = typeof inst.loadPct === "number" ? inst.loadPct : 0;

  let score = 100;
  if (batt !== null) {
    if (batt <= 35) score -= 60;
    else if (batt < 60) score -= 20;
    else score += (batt - 60) * 0.25;
  }
  if (temp !== null && temp >= 42) score -= 50;
  score -= load * 0.2;
  if (inst.nodeId === selfNodeId && (batt === null || batt > 35) && (temp === null || temp < 42)) {
    score += 5;
  }
  return score;
}

function selectUpstream(app, selfNodeId, selfServices = [], selfLanIp = null, selfHasTailscale = true) {
  if (!app || !app.port) return null;
  const insts = Array.isArray(app.instances) ? app.instances : [];
  const selfSvc = (selfServices || []).find((s) => s && s.name === app.name);
  const candidates = insts.filter(
    (i) => i && i.online && i.state === "run" && (i.nodeId === selfNodeId || i.lanIp || i.tailscaleIp || i.via)
  );

  if (candidates.length > 0) {
    const ranked = candidates
      .map((inst) => ({ inst, score: scoreUpstreamCandidate(inst, selfNodeId) }))
      .sort((a, b) => b.score - a.score);

    for (const { inst } of ranked) {
      if (inst.nodeId === selfNodeId) {
        return {
          nodeId: selfNodeId,
          host: normalizeLocalUpstreamHost(app.upstreamHost) || "127.0.0.1",
          port: app.port,
          viaAgent: false,
        };
      }
      const sameNet = Boolean(selfLanIp && inst.lanIp && sameIpv4Subnet(selfLanIp, inst.lanIp));
      const nonTsVia =
        inst.via &&
        inst.via !== "local" &&
        inst.via !== "bluetooth" &&
        !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(inst.via)
          ? inst.via
          : null;
      if (app.proxyViaAgent) {
        const host =
          selfHasTailscale && inst.tailscaleIp
            ? inst.tailscaleIp
            : inst.lanIp || nonTsVia || inst.tailscaleIp;
        if (host) {
          return { nodeId: inst.nodeId, host, port: inst.agentPort || 8080, viaAgent: true };
        }
        continue;
      }
      const host =
        sameNet || !selfHasTailscale
          ? inst.lanIp || nonTsVia || inst.tailscaleIp
          : inst.tailscaleIp || (inst.via && inst.via !== "local" && inst.via !== "bluetooth" ? inst.via : null) || inst.lanIp;
      if (host) {
        return { nodeId: inst.nodeId, host, port: app.port, viaAgent: false };
      }
    }
  }

  if (selfSvc && selfSvc.state === "run") {
    return {
      nodeId: selfNodeId,
      host: normalizeLocalUpstreamHost(app.upstreamHost) || "127.0.0.1",
      port: app.port,
      viaAgent: false,
    };
  }
  return null;
}

function sendAppAuthRequired(res, req, app, nextPath = "/") {
  const safeNext =
    typeof nextPath === "string" && nextPath.startsWith("/") && !nextPath.startsWith("//")
      ? nextPath
      : "/";
  const accept = String((req && req.headers && req.headers.accept) || "").toLowerCase();
  const wantsHtml = accept.includes("text/html") && !accept.includes("application/json");
  if (!wantsHtml) {
    const body = JSON.stringify({ ok: false, error: "Authentication required for private app" });
    res.writeHead(401, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": String(Buffer.byteLength(body)),
    });
    return res.end(req && req.method === "HEAD" ? undefined : body);
  }
  const title = escapeHtml(app ? app.displayName || app.name : "Private App");
  const unlockHref = `/#unlock-next=${encodeURIComponent(safeNext)}`;
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>Unlock Required · ${title}</title>` +
    `<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#050811;color:#eef3ff;font-family:Inter,system-ui,-apple-system,sans-serif;padding:24px}` +
    `.card{max-width:420px;width:100%;background:rgba(14,21,38,.94);border:1px solid rgba(148,163,184,.22);border-radius:18px;padding:26px;box-shadow:0 24px 60px rgba(0,0,0,.45)}` +
    `h1{margin:0 0 8px;font-size:1.25rem}p{margin:0 0 18px;color:#93a7cb;font-size:.94rem;line-height:1.5}` +
    `.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:11px 16px;border-radius:10px;background:#38bdf8;color:#04131d;font-weight:700;text-decoration:none;font-size:.92rem}` +
    `.btn-sec{margin-left:8px;background:rgba(148,163,184,.14);color:#e2e8f0}</style></head>` +
    `<body><main class="card"><h1>Private App &mdash; Unlock Required</h1>` +
    `<p><strong>${title}</strong> is private and auth-gated. Unlock Pocket Cloud to continue.</p>` +
    `<div><a class="btn" href="${escapeHtml(unlockHref)}">Unlock Pocket Cloud</a>` +
    `<a class="btn btn-sec" href="/#apps">Back to Apps</a></div></main></body></html>`;
  res.writeHead(401, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(Buffer.byteLength(body)),
  });
  return res.end(req && req.method === "HEAD" ? undefined : body);
}

function sendAppUnavailable(res, app, haHostname, agentPort, detail) {
  const body = `<!doctype html><html><body style="background:#070b14;color:#e8eeff;font-family:sans-serif;padding:28px">` +
    `<h2>App '${app ? app.displayName || app.name : "unknown"}' Unavailable</h2>` +
    `<p>${detail || "No healthy running instance found in the cluster."}</p>` +
    `<p><a href="/#apps" style="color:#60a5fa">Open Pocket Cloud App Control</a></p>` +
    `</body></html>`;
  res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

function buildForwardHeaders(req, app, upstream, opts = {}) {
  const hopByHop = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
  ]);
  const isPrivateApp = Boolean(app && (app.authRequired || app.private));
  const headers = {};
  for (const [k, v] of Object.entries(req.headers || {})) {
    const lk = k.toLowerCase();
    if (hopByHop.has(lk)) continue;
    if (upstream.viaAgent && lk === "cookie") continue;
    if (!upstream.viaAgent && isPrivateApp && (lk === "x-cluster-token" || lk === "authorization" || lk === "cookie" || lk === "x-pocket-cloud-relay-hop")) {
      continue;
    }
    headers[k] = v;
  }
  if (req.headers && req.headers.host) headers["x-forwarded-host"] = req.headers.host;
  headers["x-forwarded-proto"] = req.socket && req.socket.encrypted ? "https" : "http";
  headers["x-pocket-cloud-app"] = app.name;
  if (upstream.viaAgent) {
    if (opts.clusterToken) headers["x-cluster-token"] = opts.clusterToken;
    headers["x-pocket-cloud-relay-hop"] = "1";
  } else if (app && app.stripPrefix && app.routePrefix) {
    headers["x-forwarded-prefix"] = app.routePrefix;
  }
  headers.host = `${upstream.host}:${upstream.port}`;
  return headers;
}

function proxyHttpRequest(req, res, upstream, targetPath, app, haHostname, agentPort, opts = {}) {
  const headers = buildForwardHeaders(req, app, upstream, opts);
  delete headers.upgrade;
  const forwardPath = upstream.viaAgent ? (opts.originalPath || targetPath) : targetPath;
  const isSseRequest = String((req.headers && req.headers.accept) || "").toLowerCase().includes("text/event-stream");
  let upstreamRes = null;
  let cleanedUp = false;
  let proxyReq = null;

  const cleanupUpstream = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (upstreamRes && !upstreamRes.destroyed) {
      try {
        upstreamRes.destroy();
      } catch {}
    }
    if (proxyReq && !proxyReq.destroyed) {
      try {
        proxyReq.destroy();
      } catch {}
    }
  };

  proxyReq = http.request(
    {
      hostname: upstream.host,
      port: upstream.port,
      path: forwardPath,
      method: req.method,
      headers,
      agent: isSseRequest ? false : proxyHttpAgent,
      timeout: /\/api\/(?:voice|scribe|v1(?:\/|$)|chat\/completions|colab\/|veo\/|projects\/[^/]+\/(?:build|colab|veo|assets))/.test(forwardPath) ? 180000 : 30000,
    },
    (proxyRes) => {
      upstreamRes = proxyRes;
      if (cleanedUp) {
        try {
          proxyRes.destroy();
        } catch {}
        return;
      }
      const isSse = String(proxyRes.headers["content-type"] || "").toLowerCase().includes("text/event-stream");
      if (isSse) {
        proxyReq.setTimeout(0);
        if (res.socket && typeof res.socket.setTimeout === "function") {
          res.socket.setTimeout(0);
        }
        if (proxyRes.socket && typeof proxyRes.socket.setTimeout === "function") {
          proxyRes.socket.setTimeout(0);
        }
      }
      proxyRes.on("error", () => {
        try {
          if (!res.writableEnded) res.destroy();
        } catch {}
        cleanupUpstream();
      });
      const outHeaders = {};
      const hopByHopRes = new Set([
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailers",
        "transfer-encoding",
        "upgrade",
      ]);
      for (const [k, v] of Object.entries(proxyRes.headers || {})) {
        if (!hopByHopRes.has(k.toLowerCase())) outHeaders[k] = v;
      }
      outHeaders["x-pocket-cloud-upstream"] = upstream.nodeId;
      if (isSse) {
        outHeaders["x-accel-buffering"] = "no";
      }
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      if (isSse && typeof res.flushHeaders === "function") {
        res.flushHeaders();
      }
      proxyRes.pipe(res);
    }
  );
  const onClientClose = () => {
    if (!res.writableEnded) {
      cleanupUpstream();
    }
  };
  res.once("close", onClientClose);
  res.once("error", cleanupUpstream);
  req.once("aborted", cleanupUpstream);
  res.once("finish", () => {
    res.removeListener("close", onClientClose);
    res.removeListener("error", cleanupUpstream);
    req.removeListener("aborted", cleanupUpstream);
  });
  proxyReq.on("timeout", () => {
    proxyReq.destroy(new Error("Upstream timed out"));
  });
  proxyReq.on("error", (err) => {
    if (cleanedUp) return;
    if (!res.headersSent) {
      sendAppUnavailable(res, app, haHostname, agentPort, `Upstream ${upstream.nodeId} (${upstream.host}:${upstream.port}) error: ${err.message}`);
    } else {
      try {
        res.destroy();
      } catch {}
    }
  });
  req.pipe(proxyReq);
}

function proxyUpgradeRequest(req, socket, head, upstream, targetPath, opts = {}) {
  const forwardPath = upstream.viaAgent ? (opts.originalPath || targetPath) : targetPath;
  const sock = net.connect(upstream.port, upstream.host, () => {
    const headerLines = [`${req.method} ${forwardPath} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      const v = req.rawHeaders[i + 1];
      const lk = k.toLowerCase();
      if (lk === "host") {
        headerLines.push(`Host: ${upstream.host}:${upstream.port}`);
      } else if (upstream.viaAgent && (lk === "cookie" || lk === "x-cluster-token" || lk === "x-pocket-cloud-relay-hop")) {
        continue;
      } else if (!upstream.viaAgent && opts.stripAuth && (lk === "x-cluster-token" || lk === "authorization" || lk === "cookie" || lk === "x-pocket-cloud-relay-hop")) {
        continue;
      } else {
        headerLines.push(`${k}: ${v}`);
      }
    }
    if (upstream.viaAgent) {
      if (opts.clusterToken) headerLines.push(`X-Cluster-Token: ${opts.clusterToken}`);
      headerLines.push("X-Pocket-Cloud-Relay-Hop: 1");
    }
    sock.write(headerLines.join("\r\n") + "\r\n\r\n");
    if (head && head.length) sock.write(head);
    socket.pipe(sock);
    sock.pipe(socket);
  });
  sock.on("error", () => {
    try {
      socket.destroy();
    } catch {}
  });
  socket.on("error", () => {
    try {
      sock.destroy();
    } catch {}
  });
}

module.exports = {
  subnet24,
  sameIpv4Subnet,
  normalizeLocalUpstreamHost,
  loadLocalApps,
  saveLocalApps,
  upsertLocalApp,
  removeLocalApp,
  buildLocalAppsStatus,
  aggregateClusterApps,
  matchAppRequest,
  selectUpstream,
  sendAppAuthRequired,
  sendAppUnavailable,
  proxyHttpRequest,
  proxyUpgradeRequest,
};
