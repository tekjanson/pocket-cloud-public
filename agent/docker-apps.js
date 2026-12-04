"use strict";

const { execFile } = require("child_process");

const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

const NON_HTTP_PORTS = new Set([22, 53, 1883, 3306, 5432, 6379, 6638, 8554, 8555, 8883, 27017]);
const PREFERRED_WEB_PORTS = [
  80, 443, 8123, 5000, 8971, 8080, 3000, 1880, 8000, 8081, 8096, 8443, 9000, 9443, 32400, 11434,
];
const HTTPS_PORTS = new Set([443, 8443, 8971, 9443]);

const WELL_KNOWN_PORTS = [
  { re: /home-?assistant/i, port: 8123, web: true },
  { re: /frigate/i, port: 5000, web: true },
  { re: /node-?red/i, port: 1880, web: true },
  { re: /zigbee2mqtt(?!-ser2net)/i, port: 8080, web: true },
  { re: /mosquitto|\bmqtt\b/i, port: 1883, web: false },
  { re: /jellyfin/i, port: 8096, web: true },
  { re: /plex/i, port: 32400, web: true },
  { re: /portainer/i, port: 9000, web: true },
  { re: /grafana/i, port: 3000, web: true },
  { re: /open-?webui/i, port: 8080, web: true },
  { re: /ollama/i, port: 11434, web: true },
  { re: /pihole/i, port: 80, web: true },
];

const DOCKER_PALETTE = [
  "#0ea5e9",
  "#14b8a6",
  "#8b5cf6",
  "#f59e0b",
  "#ec4899",
  "#10b981",
  "#3b82f6",
  "#6366f1",
];

function isValidContainerName(name) {
  return typeof name === "string" && CONTAINER_NAME_RE.test(name);
}

function parseDockerLabels(raw) {
  const out = {};
  const s = String(raw || "");
  if (!s) return out;
  const re = /(?:^|,)([a-zA-Z0-9._-]+)=/g;
  const matches = [];
  let m;
  while ((m = re.exec(s)) !== null) {
    matches.push({
      key: m[1],
      matchStart: m.index,
      valStart: m.index + m[0].length,
    });
  }
  for (let i = 0; i < matches.length; i += 1) {
    const valEnd = i + 1 < matches.length ? matches[i + 1].matchStart : s.length;
    out[matches[i].key] = s.slice(matches[i].valStart, valEnd).trim();
  }
  return out;
}

function parseDockerPsPorts(raw) {
  const s = String(raw || "").trim();
  if (!s) return [];
  const seen = new Set();
  const list = [];
  for (const token of s.split(",")) {
    const t = token.trim();
    const arrow = t.indexOf("->");
    if (arrow < 0) continue;
    const hostPart = t.slice(0, arrow).trim();
    const contPart = t.slice(arrow + 2).trim();
    const lastColon = hostPart.lastIndexOf(":");
    const rawHostPort = lastColon >= 0 ? hostPart.slice(lastColon + 1) : hostPart;
    const hostPort = parseInt(rawHostPort.split("-")[0], 10);
    const [rawContPort, rawProto] = contPart.split("/");
    const containerPort = parseInt(String(rawContPort || "").split("-")[0], 10);
    const proto = String(rawProto || "tcp").toLowerCase();
    if (!Number.isFinite(hostPort) || hostPort < 1 || hostPort > 65535) continue;
    const key = `${hostPort}/${proto}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({
      hostPort,
      containerPort: Number.isFinite(containerPort) ? containerPort : hostPort,
      proto,
    });
  }
  return list;
}

function parseInspectPorts(portBindings, exposedPorts, networkMode) {
  const seen = new Set();
  const list = [];
  const pushPort = (hostPort, containerPort, proto) => {
    if (!Number.isFinite(hostPort) || hostPort < 1 || hostPort > 65535) return;
    const normProto = String(proto || "tcp").toLowerCase();
    const key = `${hostPort}/${normProto}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({
      hostPort,
      containerPort: Number.isFinite(containerPort) ? containerPort : hostPort,
      proto: normProto,
    });
  };

  if (portBindings && typeof portBindings === "object") {
    for (const [cSpec, bindings] of Object.entries(portBindings)) {
      if (!Array.isArray(bindings)) continue;
      const [rawCont, rawProto] = String(cSpec).split("/");
      const contPort = parseInt(rawCont, 10);
      for (const b of bindings) {
        if (!b || !b.HostPort) continue;
        const hp = parseInt(String(b.HostPort).split("-")[0], 10);
        pushPort(hp, contPort, rawProto || "tcp");
      }
    }
  }

  if (String(networkMode || "").toLowerCase() === "host" && exposedPorts && typeof exposedPorts === "object") {
    for (const cSpec of Object.keys(exposedPorts)) {
      const [rawCont, rawProto] = String(cSpec).split("/");
      const proto = String(rawProto || "tcp").toLowerCase();
      if (proto !== "tcp") continue;
      const port = parseInt(rawCont, 10);
      pushPort(port, port, "tcp");
    }
  }

  return list;
}

function tagFromImage(image) {
  const noDigest = String(image || "").split("@")[0];
  const lastSlash = noDigest.lastIndexOf("/");
  const tail = lastSlash >= 0 ? noDigest.slice(lastSlash + 1) : noDigest;
  const colon = tail.lastIndexOf(":");
  if (colon > 0) return tail.slice(colon + 1).trim();
  return "";
}

function pickDockerIcon(name) {
  const clean = String(name || "DK").replace(/[^a-zA-Z0-9_-]/g, "");
  const parts = clean.split(/[_-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return (clean.slice(0, 2) || "DK").toUpperCase();
}

function pickDockerColor(name) {
  let hash = 0;
  const s = String(name || "");
  for (let i = 0; i < s.length; i += 1) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  return DOCKER_PALETTE[hash % DOCKER_PALETTE.length];
}

function inferDockerPortAndWeb({ containerName, image, networkMode, psPorts, inspectPorts, labels }) {
  const portSet = new Set();
  const tcpPorts = [];
  const addTcpPort = (p) => {
    if (!Number.isFinite(p) || p < 1 || p > 65535 || portSet.has(p)) return;
    portSet.add(p);
    tcpPorts.push(p);
  };

  const labelPort = labels && labels["pocket-cloud.port"] ? parseInt(labels["pocket-cloud.port"], 10) : null;
  if (labelPort && labelPort >= 1 && labelPort <= 65535) {
    addTcpPort(labelPort);
  }

  for (const item of [...(psPorts || []), ...(inspectPorts || [])]) {
    if (item && String(item.proto || "tcp").toLowerCase() === "tcp") {
      addTcpPort(item.hostPort);
    }
  }

  const hay = `${containerName || ""} ${image || ""}`;
  const knownMatch = WELL_KNOWN_PORTS.find((entry) => entry.re.test(hay)) || null;
  if (tcpPorts.length === 0 && knownMatch) {
    addTcpPort(knownMatch.port);
  }

  let port = null;
  if (labelPort && portSet.has(labelPort)) {
    port = labelPort;
  } else {
    for (const pref of PREFERRED_WEB_PORTS) {
      if (portSet.has(pref)) {
        port = pref;
        break;
      }
    }
    if (port === null && knownMatch && portSet.has(knownMatch.port)) {
      port = knownMatch.port;
    }
    if (port === null) {
      const candidate = tcpPorts.find((p) => !NON_HTTP_PORTS.has(p));
      port = candidate !== undefined ? candidate : (tcpPorts[0] !== undefined ? tcpPorts[0] : null);
    }
  }

  let isWebUi = Boolean(port && !NON_HTTP_PORTS.has(port));
  if (knownMatch && knownMatch.web === false && port === knownMatch.port) {
    isWebUi = false;
  }
  if (labels && labels["pocket-cloud.web"] !== undefined) {
    const rawWeb = String(labels["pocket-cloud.web"]).trim().toLowerCase();
    if (rawWeb === "false" || rawWeb === "0" || rawWeb === "no") isWebUi = false;
    else if (rawWeb === "true" || rawWeb === "1" || rawWeb === "yes") isWebUi = Boolean(port);
  }

  const webPort = isWebUi ? port : null;
  const webScheme = webPort && HTTPS_PORTS.has(webPort) ? "https" : "http";

  return {
    port,
    ports: tcpPorts,
    isWebUi,
    webPort,
    webScheme,
  };
}

function normalizeDockerContainerToApp(psRow, inspectInfo = null) {
  const row = psRow || {};
  const containerName = String(row.Names || row.Name || row.ID || "")
    .split(",")[0]
    .replace(/^\/+/, "")
    .trim();
  const labels = parseDockerLabels(row.Labels);
  const psPorts = parseDockerPsPorts(row.Ports);
  const inspectPorts = inspectInfo
    ? parseInspectPorts(inspectInfo.portBindings, inspectInfo.exposedPorts, inspectInfo.networkMode)
    : [];
  const networkMode = (inspectInfo && inspectInfo.networkMode) || String(row.Networks || "").split(",")[0].trim() || "";

  const portInfo = inferDockerPortAndWeb({
    containerName,
    image: row.Image,
    networkMode,
    psPorts,
    inspectPorts,
    labels,
  });

  const dockerState = String(row.State || "unknown").trim().toLowerCase();
  const state = dockerState === "running" ? "run" : dockerState;
  const dockerStatus = String(row.Status || "").trim();
  const healthMatch = dockerStatus.match(/\((healthy|unhealthy|starting)\)/i);
  const dockerHealth = healthMatch ? healthMatch[1].toLowerCase() : null;

  const displayName =
    labels["pocket-cloud.name"] ||
    labels["org.opencontainers.image.title"] ||
    labels["org.label-schema.name"] ||
    containerName;

  const version =
    labels["org.opencontainers.image.version"] ||
    labels["io.hass.version"] ||
    labels["org.label-schema.version"] ||
    tagFromImage(row.Image) ||
    "latest";

  const description =
    labels["pocket-cloud.description"] ||
    labels["org.opencontainers.image.description"] ||
    labels["org.label-schema.description"] ||
    String(row.Image || "").trim();

  return {
    name: containerName,
    containerName,
    displayName: String(displayName || containerName).trim(),
    description: String(description || "").trim(),
    runtime: "docker",
    port: portInfo.port,
    ports: portInfo.ports,
    webPort: portInfo.webPort,
    webScheme: portInfo.webScheme,
    hostname: "",
    routePrefix: "",
    basePath: "",
    stripPrefix: false,
    healthPath: "/",
    icon: pickDockerIcon(displayName || containerName),
    color: pickDockerColor(containerName),
    version: String(version || "latest").trim(),
    state,
    dockerState,
    dockerStatus,
    dockerHealth,
    dockerImage: String(row.Image || "").trim(),
    dockerId: String(row.ID || "").trim(),
    dockerNetworks: String(row.Networks || networkMode || "").trim(),
    composeProject: labels["com.docker.compose.project"] || null,
    composeService: labels["com.docker.compose.service"] || null,
    pid: inspectInfo && Number.isFinite(inspectInfo.pid) && inspectInfo.pid > 0 ? inspectInfo.pid : null,
    enabled: Boolean(inspectInfo && inspectInfo.restartPolicy && inspectInfo.restartPolicy !== "no"),
    detail: dockerStatus,
    hasPrev: false,
    envKeys: [],
    deployedAt: row.CreatedAt || null,
  };
}

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        encoding: "utf8",
        timeout: opts.timeout || 5000,
        maxBuffer: opts.maxBuffer || 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          exitCode: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
          stdout: String(stdout || ""),
          stderr: String(stderr || (err && !stderr ? err.message : "")),
        });
      }
    );
  });
}

function safeJsonParse(raw, fallback) {
  try {
    if (!raw || raw === "null") return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function createDockerDiscovery({ findBinInPath, isTermux }) {
  let cachedContainers = [];
  let inspectCache = new Map();
  let lastInspectKey = "";
  let lastInspectAt = 0;
  let pollInFlight = null;
  let cachedDockerBin = undefined;
  let lastDockerBinCheckMs = 0;
  let lastPollAtMs = 0;

  function resolveDockerBin() {
    const now = Date.now();
    if (cachedDockerBin !== undefined && now - lastDockerBinCheckMs < 300000) {
      return cachedDockerBin;
    }
    cachedDockerBin = !isTermux && typeof findBinInPath === "function" ? findBinInPath("docker") : null;
    lastDockerBinCheckMs = now;
    return cachedDockerBin;
  }

  async function pollDockerContainers(forceInspect = false) {
    if (isTermux || typeof findBinInPath !== "function") {
      cachedContainers = [];
      return [];
    }
    const dockerBin = resolveDockerBin();
    if (!dockerBin) {
      cachedContainers = [];
      return [];
    }
    const nowPre = Date.now();
    const minIntervalMs = cachedContainers.length === 0 ? 60000 : 30000;
    if (!forceInspect && lastPollAtMs > 0 && nowPre - lastPollAtMs < minIntervalMs) {
      return cachedContainers;
    }
    if (pollInFlight) {
      return await pollInFlight;
    }

    pollInFlight = (async () => {
      try {
        lastPollAtMs = Date.now();
        const psRes = await execFileAsync(dockerBin, ["ps", "-a", "--format", "{{json .}}"], { timeout: 3500 });
        if (!psRes.ok) {
          cachedContainers = [];
          return [];
        }
        const rows = [];
        for (const line of psRes.stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const obj = safeJsonParse(trimmed, null);
          if (obj && (obj.ID || obj.Names)) rows.push(obj);
        }

        const ids = rows.map((r) => String(r.ID || "").trim()).filter(Boolean);
        const inspectKey = ids.slice().sort().join(",");
        const now = Date.now();
        if (ids.length > 0 && (forceInspect || inspectKey !== lastInspectKey || now - lastInspectAt >= 60000)) {
          const inspRes = await execFileAsync(
            dockerBin,
            [
              "inspect",
              "--format",
              "{{.Id}}\t{{.HostConfig.NetworkMode}}\t{{json .HostConfig.PortBindings}}\t{{json .Config.ExposedPorts}}\t{{.State.Pid}}\t{{.HostConfig.RestartPolicy.Name}}",
              ...ids,
            ],
            { timeout: 3500 }
          );
          if (inspRes.ok) {
            const nextCache = new Map();
            for (const line of inspRes.stdout.split(/\r?\n/)) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              const parts = trimmed.split("\t");
              if (parts.length < 6) continue;
              const fullId = parts[0].trim();
              const info = {
                networkMode: parts[1].trim(),
                portBindings: safeJsonParse(parts[2], {}),
                exposedPorts: safeJsonParse(parts[3], {}),
                pid: parseInt(parts[4], 10) || 0,
                restartPolicy: parts[5].trim(),
              };
              nextCache.set(fullId, info);
              if (fullId.length >= 12) nextCache.set(fullId.slice(0, 12), info);
            }
            inspectCache = nextCache;
            lastInspectKey = inspectKey;
            lastInspectAt = now;
          }
        }

        cachedContainers = rows
          .map((row) => {
            const rid = String(row.ID || "").trim();
            const insp = inspectCache.get(rid) || inspectCache.get(rid.slice(0, 12)) || null;
            return normalizeDockerContainerToApp(row, insp);
          })
          .filter((a) => Boolean(a.containerName));
        return cachedContainers;
      } catch {
        cachedContainers = [];
        return [];
      } finally {
        pollInFlight = null;
      }
    })();

    return await pollInFlight;
  }

  function getCachedContainers() {
    return cachedContainers;
  }

  async function ensureContainerExists(containerName) {
    let found = cachedContainers.find((c) => c.containerName === containerName);
    if (!found) {
      await pollDockerContainers(true);
      found = cachedContainers.find((c) => c.containerName === containerName);
    }
    return found || null;
  }

  async function runContainerAction(containerName, action) {
    if (!isValidContainerName(containerName)) {
      return { ok: false, statusCode: 400, error: "Invalid Docker container name" };
    }
    if (!["start", "stop", "restart"].includes(action)) {
      return { ok: false, statusCode: 400, error: `Unsupported Docker action '${action}'` };
    }
    const dockerBin = !isTermux && typeof findBinInPath === "function" ? findBinInPath("docker") : null;
    if (!dockerBin) {
      return { ok: false, statusCode: 503, error: "Docker CLI not available on this node" };
    }
    const existing = await ensureContainerExists(containerName);
    if (!existing) {
      return { ok: false, statusCode: 404, error: `Docker container '${containerName}' not found` };
    }
    const res = await execFileAsync(dockerBin, [action, containerName], { timeout: 30000 });
    await pollDockerContainers(true);
    const updated = cachedContainers.find((c) => c.containerName === containerName) || null;
    return {
      ok: res.ok,
      statusCode: res.ok ? 200 : 500,
      containerName,
      action,
      container: updated,
      stdout: res.stdout.trim(),
      stderr: res.stderr.trim(),
      error: res.ok ? undefined : res.stderr.trim() || `docker ${action} exited ${res.exitCode}`,
    };
  }

  async function getContainerLogs(containerName, lines = 100) {
    if (!isValidContainerName(containerName)) {
      return { ok: false, statusCode: 400, error: "Invalid Docker container name" };
    }
    const dockerBin = !isTermux && typeof findBinInPath === "function" ? findBinInPath("docker") : null;
    if (!dockerBin) {
      return { ok: false, statusCode: 503, error: "Docker CLI not available on this node" };
    }
    const existing = await ensureContainerExists(containerName);
    if (!existing) {
      return { ok: false, statusCode: 404, error: `Docker container '${containerName}' not found` };
    }
    const clampedLines = Math.min(Math.max(parseInt(lines, 10) || 100, 1), 1000);
    const res = await execFileAsync(
      dockerBin,
      ["logs", "--tail", String(clampedLines), containerName],
      { timeout: 8000, maxBuffer: 2 * 1024 * 1024 }
    );
    const combined = [res.stdout, res.stderr].filter((s) => s && s.trim()).join("\n").trim();
    return {
      ok: res.ok,
      statusCode: res.ok ? 200 : 500,
      name: containerName,
      runtime: "docker",
      lines: combined,
      error: res.ok ? undefined : res.stderr.trim() || `docker logs exited ${res.exitCode}`,
    };
  }

  return {
    pollDockerContainers,
    getCachedContainers,
    runContainerAction,
    getContainerLogs,
  };
}

module.exports = {
  isValidContainerName,
  parseDockerLabels,
  parseDockerPsPorts,
  parseInspectPorts,
  inferDockerPortAndWeb,
  normalizeDockerContainerToApp,
  createDockerDiscovery,
};
