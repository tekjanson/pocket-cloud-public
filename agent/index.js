"use strict";

const http = require("http");
const https = require("https");
const os = require("os");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { spawn, execFileSync } = require("child_process");

const peerHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 16,
  keepAliveMsecs: 15000,
});
const peerHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 32,
  maxFreeSockets: 8,
  keepAliveMsecs: 15000,
});

if (typeof globalThis.AbortSignal !== "undefined" && typeof globalThis.AbortSignal.timeout !== "function") {
  globalThis.AbortSignal.timeout = function abortSignalTimeout(ms) {
    const ac = new AbortController();
    const timer = setTimeout(() => {
      try {
        ac.signal._timeoutReason = new Error(`TimeoutError: The operation was aborted after ${ms}ms`);
      } catch {}
      ac.abort();
    }, ms);
    if (timer.unref) timer.unref();
    return ac.signal;
  };
}

if (typeof globalThis.fetch !== "function") {
  globalThis.fetch = function nodeHttpFetch(urlStr, init = {}) {
    return new Promise((resolve, reject) => {
      const sig = init && init.signal;
      if (sig && sig.aborted) {
        return reject(sig.reason || sig._timeoutReason || new Error("The operation was aborted"));
      }
      let u;
      try {
        u = new URL(String(urlStr));
      } catch (err) {
        return reject(err);
      }
      const mod = u.protocol === "https:" ? https : http;
      const headers = {};
      if (init && init.headers) {
        for (const [k, v] of Object.entries(init.headers)) {
          if (v !== undefined && v !== null) headers[k] = String(v);
        }
      }
      let bodyBuf = null;
      if (init && init.body !== undefined && init.body !== null) {
        bodyBuf = Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body), "utf8");
        const hasLen = Object.keys(headers).some((k) => k.toLowerCase() === "content-length");
        if (!hasLen) headers["Content-Length"] = String(bodyBuf.length);
      }
      let settled = false;
      let req = null;
      const cleanup = () => {
        if (sig && typeof sig.removeEventListener === "function") {
          sig.removeEventListener("abort", onAbort);
        }
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const err = (sig && (sig.reason || sig._timeoutReason)) || new Error("The operation was aborted");
        if (req) {
          try {
            req.destroy(err);
          } catch {}
        }
        cleanup();
        reject(err);
      };
      if (sig && typeof sig.addEventListener === "function") {
        sig.addEventListener("abort", onAbort, { once: true });
      }
      req = mod.request(
        {
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || (u.protocol === "https:" ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          method: (init && init.method ? String(init.method) : "GET").toUpperCase(),
          headers,
          agent: u.protocol === "https:" ? peerHttpsAgent : peerHttpAgent,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            if (settled) return;
            settled = true;
            cleanup();
            const rawBuf = Buffer.concat(chunks);
            const status = res.statusCode || 0;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              statusText: res.statusMessage || "",
              headers: {
                get(name) {
                  const v = res.headers[String(name || "").toLowerCase()];
                  if (Array.isArray(v)) return v.join(", ");
                  return v !== undefined ? v : null;
                },
              },
              text: async () => rawBuf.toString("utf8"),
              json: async () => JSON.parse(rawBuf.toString("utf8")),
            });
          });
          res.on("error", (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          });
        }
      );
      req.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
      if (bodyBuf && bodyBuf.length) req.write(bodyBuf);
      req.end();
    });
  };
}
const { createEnergyMonitor } = require("./mqtt-energy");
const { createSensorPublisher } = require("./mqtt-sensors");
const { createAppDrawerStore } = require("./app-drawer-store");
const { createAuthStore } = require("./auth-store");
const { createAgyCore, pcm16ToWavBuffer, computePcm16Stats, cleanWhisperTranscript } = require("./agy-core");
const { createContextStore } = require("./context-store");
const { createAgyWarmPool } = require("./agy-warm-pool");
const { createContextRouter } = require("./context-router");
const { createCommandRouter } = require("./command-router");
const { loadShared } = require("./shared-loader");
const { AI_MQTT_TOPICS } = loadShared("context-router");
const agentHarness = loadShared("agent-harness");

let eventBusMod = null;
try {
  eventBusMod = loadShared("event-bus");
} catch {}
let createLocalAiClient = null;
let appKitNodeClass = null;
try {
  const appKit = loadShared("app-kit");
  createLocalAiClient = appKit.createLocalAiClient;
  appKitNodeClass = appKit;
} catch {}
const getNodeClass = (node) => (appKitNodeClass && appKitNodeClass.getNodeClass ? appKitNodeClass.getNodeClass(node) : (Array.isArray(node && node.roles) && node.roles.includes("endpoint") ? "endpoint" : "worker"));
const isUserEndpoint = (node) => (appKitNodeClass && appKitNodeClass.isUserEndpoint ? appKitNodeClass.isUserEndpoint(node) : getNodeClass(node) === "endpoint");
const getPowerMode = (node) => (appKitNodeClass && appKitNodeClass.getPowerMode ? appKitNodeClass.getPowerMode(node) : (isUserEndpoint(node) ? "battery-mobile" : "always-on"));
const getNodePresence = (node) => (appKitNodeClass && appKitNodeClass.getNodePresence ? appKitNodeClass.getNodePresence(node) : (isUserEndpoint(node) ? (node && node.online ? { state: "active", label: "Active", isExpectedOffline: false } : { state: "asleep", label: "Asleep", isExpectedOffline: true }) : (node && node.online ? { state: "online", label: "Online", isExpectedOffline: false } : { state: "offline", label: "Offline", isExpectedOffline: false })));

const WHISPER_URL = process.env.WHISPER_URL || "http://127.0.0.1:8787/inference";

async function transcribeWithWhisper(wavBuf, { whisperUrl = WHISPER_URL, rms } = {}) {
  const boundary = `----PocketCloudWhisper${crypto.randomBytes(8).toString("hex")}`;
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="audio.wav"\r\n` +
      `Content-Type: audio/wav\r\n\r\n`,
    "utf8"
  );
  const tail = Buffer.from(
    `\r\n--${boundary}\r\n` +
      `Content-Disposition: form-data; name="response_format"\r\n\r\njson\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="temperature"\r\n\r\n0.0\r\n` +
      `--${boundary}--\r\n`,
    "utf8"
  );
  const body = Buffer.concat([head, wavBuf, tail]);
  const startedAt = Date.now();
  const res = await fetch(whisperUrl, {
    method: "POST",
    headers: {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": String(body.length),
    },
    body,
    signal: AbortSignal.timeout(45000),
  });
  const textRaw = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`Whisper server HTTP ${res.status}: ${textRaw.slice(0, 200)}`);
  }
  let parsed = {};
  try {
    parsed = JSON.parse(textRaw);
  } catch {
    parsed = { text: textRaw };
  }
  return {
    text: cleanWhisperTranscript(parsed.text || "", { rms }),
    durationMs: Date.now() - startedAt,
  };
}
const {
  createGuardian,
  shouldRunGuardianHost,
  isEligibleGuardianPeer,
  parseProcStatPpid,
  isLeakedTermuxApiProcess,
  isLeakedTermuxDbusProcess,
  parseLinuxBatteryReading,
  computeHealthAlerts,
} = require("./guardian");
const { createDockerDiscovery } = require("./docker-apps");
const appsProxy = require("./apps-proxy");
const voiceLights = require("./voice-lights");
const googleSmartHome = require("./google-smarthome");
const { createGoogleOAuthStore } = require("./remote-auth");
const { createHomeGraphClient, DEFAULT_HOMEGRAPH_SA_FILENAME } = require("./google-homegraph");

const IS_TERMUX =
  process.platform === "android" ||
  Boolean(process.env.TERMUX_VERSION) ||
  String(process.env.PREFIX || "").includes("com.termux") ||
  fs.existsSync("/data/data/com.termux/files/usr");
const PLATFORM = (
  process.env.NODE_PLATFORM ||
  (IS_TERMUX ? "android" : process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux")
).trim();
const PREFIX = process.env.PREFIX || (IS_TERMUX ? "/data/data/com.termux/files/usr" : "/usr");
const HOME = process.env.HOME || process.env.USERPROFILE || os.homedir() || "/tmp";
const SVDIR = process.env.SVDIR || (IS_TERMUX ? path.join(PREFIX, "var", "service") : "");
const TMPDIR = process.env.TMPDIR || os.tmpdir() || "/tmp";
const LOG_ROOT = IS_TERMUX ? path.join(PREFIX, "var", "log", "sv") : path.join(HOME, ".cluster", "logs");
const SERVICE_MANAGER = (
  process.env.SERVICE_MANAGER ||
  (IS_TERMUX ? "runit" : PLATFORM === "linux" ? "systemd-user" : PLATFORM === "macos" ? "launchd-user" : "none")
).trim();
const BRIDGE_ENABLED =
  process.env.BRIDGE_ENABLED === "1" || (IS_TERMUX && process.env.BRIDGE_ENABLED !== "0");
const CLUSTER_DIR = process.env.CLUSTER_DIR
  ? path.resolve(process.env.CLUSTER_DIR)
  : path.join(HOME, ".cluster");
const googleOAuth = createGoogleOAuthStore({ clusterDir: CLUSTER_DIR });
const googleHomeGraph = createHomeGraphClient({
  clusterDir: CLUSTER_DIR,
  resolveServiceAccountPath: () =>
    googleOAuth.getStatus().homeGraphServiceAccountPath ||
    path.join(CLUSTER_DIR, DEFAULT_HOMEGRAPH_SA_FILENAME),
});

const GOOGLE_KEEPALIVE_INITIAL_DELAY_MS = 60 * 1000;
const GOOGLE_KEEPALIVE_TICK_MS = 15 * 60 * 1000;
const GOOGLE_REQUEST_SYNC_COOLDOWN_MS = 5 * 60 * 1000;
const GOOGLE_POST_EXEC_REPORT_DEBOUNCE_MS = 600;
const googleHomeKeepalive = {
  lastSyncAt: null,
  lastExecuteAt: null,
  lastSyncedFingerprint: null,
  lastRequestSyncAt: null,
  lastRequestSyncOk: null,
  lastRequestSyncError: null,
  lastReportStateAt: null,
  lastReportStateOk: null,
  lastReportStateError: null,
  consecutiveHomeGraph404s: 0,
};
let googleKeepaliveInitialTimer = null;
let googleKeepaliveIntervalTimer = null;
let googlePostExecReportTimer = null;

function isGoogleReportStateActive() {
  const st = googleOAuth.getStatus();
  const hg = googleHomeGraph.getConfigStatus();
  return Boolean(st.enabled && st.linked !== false && st.reportStateEnabled !== false && hg.configured);
}

async function triggerGoogleRequestSync({ reason = "manual", async = true } = {}) {
  const st = googleOAuth.getStatus();
  const hg = googleHomeGraph.getConfigStatus();
  if (!st.configured || !st.enabled) {
    return { ok: false, status: 400, error: "Google Smart Home OAuth bridge is not configured or disabled" };
  }
  if (!hg.configured) {
    return {
      ok: false,
      status: 400,
      error: hg.error || `HomeGraph service account key not configured at ${hg.serviceAccountPath}`,
    };
  }
  const agentUserId = st.agentUserId || "pocket-cloud-home";
  const res = await googleHomeGraph.requestSync({ agentUserId, async });
  const ts = new Date().toISOString();
  googleHomeKeepalive.lastRequestSyncAt = ts;
  googleHomeKeepalive.lastRequestSyncOk = Boolean(res.ok);
  googleHomeKeepalive.lastRequestSyncError = res.ok ? null : res.error || `HTTP ${res.status}`;
  if (res.ok) {
    googleHomeKeepalive.consecutiveHomeGraph404s = 0;
    googleHomeKeepalive.lastSyncedFingerprint = googleSmartHome.computeTargetsFingerprint();
  } else if (res.status === 404) {
    googleHomeKeepalive.consecutiveHomeGraph404s += 1;
  }
  console.log(
    `[google-smarthome] ${ts} homegraph requestSync reason=${reason} ok=${res.ok} status=${res.status}${res.error ? ` err=${res.error}` : ""}`
  );
  return res;
}

async function triggerGoogleReportState({ reason = "manual" } = {}) {
  const st = googleOAuth.getStatus();
  const hg = googleHomeGraph.getConfigStatus();
  if (!st.configured || !st.enabled) {
    return { ok: false, status: 400, error: "Google Smart Home OAuth bridge is not configured or disabled" };
  }
  if (!hg.configured) {
    return {
      ok: false,
      status: 400,
      error: hg.error || `HomeGraph service account key not configured at ${hg.serviceAccountPath}`,
    };
  }
  let overview = null;
  try {
    const headers = { "Accept-Encoding": "gzip" };
    if (CLUSTER_TOKEN) headers["X-Cluster-Token"] = CLUSTER_TOKEN;
    const ovRes = await fetch(`http://127.0.0.1:${PORT}/home-hub/api/overview`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (ovRes.ok) {
      overview = await ovRes.json().catch(() => null);
    }
  } catch {}
  const built = googleSmartHome.buildReportStatePayload({ overview });
  if (!built.hasOverview || built.deviceCount === 0) {
    return { ok: true, skipped: true, reason: "overview_unavailable", deviceCount: 0 };
  }
  const agentUserId = st.agentUserId || "pocket-cloud-home";
  const res = await googleHomeGraph.reportState({ agentUserId, states: built.states });
  const ts = new Date().toISOString();
  googleHomeKeepalive.lastReportStateAt = ts;
  googleHomeKeepalive.lastReportStateOk = Boolean(res.ok);
  googleHomeKeepalive.lastReportStateError = res.ok ? null : res.error || `HTTP ${res.status}`;
  if (res.ok) {
    googleHomeKeepalive.consecutiveHomeGraph404s = 0;
  } else if (res.status === 404) {
    googleHomeKeepalive.consecutiveHomeGraph404s += 1;
  }
  console.log(
    `[google-smarthome] ${ts} homegraph reportState reason=${reason} devices=${built.deviceCount} ok=${res.ok} status=${res.status}${res.error ? ` err=${res.error}` : ""}`
  );
  return { ...res, deviceCount: built.deviceCount };
}

function schedulePostExecuteReportState() {
  if (!isGoogleReportStateActive()) return;
  if (googlePostExecReportTimer) {
    clearTimeout(googlePostExecReportTimer);
  }
  googlePostExecReportTimer = setTimeout(() => {
    googlePostExecReportTimer = null;
    triggerGoogleReportState({ reason: "post_execute" }).catch(() => {});
  }, GOOGLE_POST_EXEC_REPORT_DEBOUNCE_MS);
  if (googlePostExecReportTimer.unref) googlePostExecReportTimer.unref();
}

async function runGoogleKeepaliveTick() {
  try {
    const st = googleOAuth.getStatus();
    const hg = googleHomeGraph.getConfigStatus();
    if (!st.enabled || st.linked === false || !hg.configured) return;
    if (googleHomeKeepalive.consecutiveHomeGraph404s >= 3) return;

    const now = Date.now();
    const lastReqMs = googleHomeKeepalive.lastRequestSyncAt ? Date.parse(googleHomeKeepalive.lastRequestSyncAt) : 0;
    const lastSyncMs = googleHomeKeepalive.lastSyncAt ? Date.parse(googleHomeKeepalive.lastSyncAt) : 0;
    const lastSyncOrReqMs = Math.max(lastReqMs || 0, lastSyncMs || 0);
    const intervalHours = Number(st.autoSyncIntervalHours);
    const currentFingerprint = googleSmartHome.computeTargetsFingerprint();
    const fingerprintChanged =
      googleHomeKeepalive.lastSyncedFingerprint !== null &&
      currentFingerprint !== googleHomeKeepalive.lastSyncedFingerprint;
    const cooldownOk = !lastReqMs || now - lastReqMs >= GOOGLE_REQUEST_SYNC_COOLDOWN_MS;

    if (fingerprintChanged && cooldownOk) {
      await triggerGoogleRequestSync({ reason: "targets_changed" });
    } else if (Number.isFinite(intervalHours) && intervalHours > 0 && now - lastSyncOrReqMs >= intervalHours * 3600 * 1000) {
      await triggerGoogleRequestSync({ reason: "scheduled" });
    }

    if (st.reportStateEnabled !== false) {
      await triggerGoogleReportState({ reason: "heartbeat" });
    }
  } catch (err) {
    console.log(
      `[google-smarthome] ${new Date().toISOString()} homegraph keepalive error=${String((err && err.message) || err)}`
    );
  }
}

function startGoogleHomeKeepalive() {
  stopGoogleHomeKeepalive();
  googleKeepaliveInitialTimer = setTimeout(() => {
    googleKeepaliveInitialTimer = null;
    runGoogleKeepaliveTick().catch(() => {});
  }, GOOGLE_KEEPALIVE_INITIAL_DELAY_MS);
  if (googleKeepaliveInitialTimer.unref) googleKeepaliveInitialTimer.unref();

  googleKeepaliveIntervalTimer = setInterval(() => {
    runGoogleKeepaliveTick().catch(() => {});
  }, GOOGLE_KEEPALIVE_TICK_MS);
  if (googleKeepaliveIntervalTimer.unref) googleKeepaliveIntervalTimer.unref();
}

function stopGoogleHomeKeepalive() {
  if (googleKeepaliveInitialTimer) {
    clearTimeout(googleKeepaliveInitialTimer);
    googleKeepaliveInitialTimer = null;
  }
  if (googleKeepaliveIntervalTimer) {
    clearInterval(googleKeepaliveIntervalTimer);
    googleKeepaliveIntervalTimer = null;
  }
  if (googlePostExecReportTimer) {
    clearTimeout(googlePostExecReportTimer);
    googlePostExecReportTimer = null;
  }
}
const PEERS_FILE = path.join(CLUSTER_DIR, "peers.json");
const HA_STATE_FILE = path.join(CLUSTER_DIR, "ha-state.json");

const PORT = parseInt(process.env.PORT || process.env.AGENT_PORT || "8080", 10) || 8080;
const BIND_HOST = (process.env.BIND_HOST || "0.0.0.0").trim() || "0.0.0.0";
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT || (PORT === 8080 ? "8443" : String(PORT + 363)), 10) || 8443;
const TLS_DIR = path.join(CLUSTER_DIR, "tls");
const TLS_CA_FILE = path.join(TLS_DIR, "root-ca.crt");
const TLS_CERT_FILE = path.join(TLS_DIR, "server.crt");
const TLS_KEY_FILE = path.join(TLS_DIR, "server.key");
const RAW_HOST = (process.env.MDNS_HOSTNAME || `${process.env.NODE_ID || "android-node"}.local`).trim();
const HOSTNAME = RAW_HOST.endsWith(".local") ? RAW_HOST : `${RAW_HOST}.local`;
const NODE_ID = (process.env.NODE_ID || HOSTNAME.replace(/\.local$/i, "")).trim();
const CLUSTER_NAME = (process.env.CLUSTER_NAME || "android-cluster").trim();

const RAW_HA_HOST = (process.env.HA_HOSTNAME || "pocket-cloud.local").trim();
const HA_HOSTNAME = RAW_HA_HOST.endsWith(".local") ? RAW_HA_HOST : `${RAW_HA_HOST}.local`;
const HA_PRIORITY = parseInt(process.env.HA_PRIORITY || "100", 10) || 100;
const LAN_IP_OVERRIDE = (process.env.LAN_IP_OVERRIDE || "").trim();
const TAILSCALE_IP_OVERRIDE = (process.env.TAILSCALE_IP_OVERRIDE || "").trim();
const HA_ELIGIBLE_ENV = (process.env.HA_ELIGIBLE || "").trim();

const CLUSTER_TOKEN = (process.env.CLUSTER_TOKEN || "").trim();
const BRIDGE_PORT = parseInt(process.env.BRIDGE_PORT || "8765", 10) || 8765;
const BRIDGE_URL = (process.env.BRIDGE_URL || `http://127.0.0.1:${BRIDGE_PORT}`).replace(/\/+$/, "");
const ROLES = (process.env.ROLES || "worker")
  .split(",")
  .map((r) => r.trim())
  .filter(Boolean);
const NODE_CLASS = (process.env.NODE_CLASS || "").trim() || getNodeClass({ roles: ROLES });
const POWER_MODE = (process.env.POWER_MODE || "").trim() || getPowerMode({ nodeClass: NODE_CLASS, roles: ROLES });

const VERSION = (() => {
  try {
    return fs.readFileSync(path.join(__dirname, "VERSION"), "utf8").trim() || "1.1.0";
  } catch {
    return "1.1.0";
  }
})();

const STARTED_AT = new Date().toISOString();
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_DEPLOY_BODY_BYTES = 64 * 1024 * 1024;
const watchTelemetryPath = path.join(CLUSTER_DIR, "watch-telemetry.json");
let watchTelemetryState = {
  watchName: null,
  battery: null,
  charging: false,
  battMv: null,
  steps: 0,
  wifi: false,
  firmware: null,
  bridgeReady: false,
  zigbeeEventsRelayed: 0,
  lastZigbeeEvent: null,
  via: null,
  updatedAt: null,
};
try {
  if (fs.existsSync(watchTelemetryPath)) {
    const savedWatch = JSON.parse(fs.readFileSync(watchTelemetryPath, "utf8"));
    if (savedWatch && typeof savedWatch === "object") {
      watchTelemetryState = { ...watchTelemetryState, ...savedWatch };
    }
  }
} catch {}

function persistWatchTelemetry() {
  try {
    fs.mkdirSync(CLUSTER_DIR, { recursive: true });
    fs.writeFileSync(watchTelemetryPath, JSON.stringify(watchTelemetryState, null, 2) + "\n", "utf8");
  } catch {}
}
const MAX_JOBS = 100;
const NAME_RE = /^[a-zA-Z0-9._-]+$/;
const PROTECTED_SERVICES = new Set([
  "sshd",
  "cluster-agent",
  "mdns-responder",
  "cluster-watchdog",
  "watchdog",
  "pocket-cloud-watchdog",
]);

const jobs = new Map();
let cachedClusterApps = [];
let cachedTelemetry = {
  battery: null,
  wifi: null,
  disk: null,
  services: [],
  topProcesses: [],
  workloadPct: null,
  termuxRssMB: 0,
  procCount: 0,
  orphanTermuxApiCount: 0,
  reclaimable: null,
  bridge: { available: false },
  sensors: null,
  btPeers: [],
  watchdog: null,
};
let prevProcTicks = new Map();
let prevProcSampleMs = 0;
let lastReclaimableScanMs = 0;
let lastBatteryFallbackMs = 0;
let batteryFallbackInFlight = false;
let lastWifiPollMs = 0;
let wifiPollInFlight = false;

const energyMonitor = createEnergyMonitor({
  clusterDir: CLUSTER_DIR,
  nodeId: NODE_ID,
  log: (msg) => console.log(msg),
});
if (IS_TERMUX || process.env.ENABLE_ENERGY_MONITOR === "1") {
  energyMonitor.start();
}

const MQTT_SENSORS_ENABLED = IS_TERMUX
  ? process.env.MQTT_SENSORS_ENABLED !== "false"
  : process.env.ENABLE_MQTT_SENSORS === "1";

const sensorPublisher = createSensorPublisher({
  nodeId: NODE_ID,
  fetchBridgeSensors: BRIDGE_ENABLED ? () => fetchBridgeJson("/sensors", 1500) : null,
  collectState: () => ({
    port: PORT,
    cachedTelemetry,
    mem: parseMemInfo(),
    cpu: getCpuSummary(),
    netSummary: getNetworkSummary(),
    uptimeSec: os.uptime(),
    osModel: typeof OS_MODEL !== "undefined" ? OS_MODEL : null,
    swVersion: VERSION,
  }),
  log: (msg) => console.log(msg),
});

const appDrawerStore = createAppDrawerStore({
  clusterDir: CLUSTER_DIR,
  log: (msg) => console.log(msg),
});

const authStore = createAuthStore({
  clusterDir: CLUSTER_DIR,
  nodeId: NODE_ID,
  clusterToken: CLUSTER_TOKEN,
});

const CLUSTER_REPO_ROOT =
  [
    process.env.CLUSTER_REPO_ROOT,
    path.resolve(__dirname, ".."),
    path.join(HOME, "Documents", "Code", "pocket-cloud"),
    path.join(HOME, "Documents", "Code", "pocket-cloud-public"),
  ].find((p) => p && fs.existsSync(path.join(p, "scripts", "clusterctl"))) || null;
const README_CACHE_FILE = path.join(CLUSTER_DIR, "README.cached.md");
const README_META_FILE = path.join(CLUSTER_DIR, "readme-meta.json");
const BUNDLED_README_FILE = path.join(__dirname, "README.md");
const MAX_README_BYTES = 512 * 1024;

function buildAgyClusterContextSummary() {
  const peers = buildMergedPeerList();
  const gs = typeof guardian !== "undefined" && guardian ? guardian.getStatus() : null;
  const snap = gs && gs.latestSnapshot ? gs.latestSnapshot : null;
  const gSt = (gs && gs.state) || {};
  const gCfg = (gs && gs.config) || {};
  const snapNodes = new Map(((snap && snap.nodes) || []).map((n) => [n.nodeId, n]));
  const cogs = gSt.cogs || {};
  const onlineCount = snap && snap.summary ? snap.summary.onlineNodes : peers.length;
  const totalCount = snap && snap.summary ? snap.summary.totalNodes : peers.length;
  const powerPart = snap && snap.summary && typeof snap.summary.powerWatts === "number" ? ` | Power=${snap.summary.powerWatts}W` : "";
  const onlineNames = [];
  const offlineNames = [];
  const asleepEndpointNames = [];
  for (const p of peers) {
    const sn = snapNodes.get(p.nodeId);
    const cog = cogs[p.nodeId];
    const isEp = isUserEndpoint(p) || Boolean(sn && sn.isEndpoint) || Boolean(cog && cog.isEndpoint);
    const isOnline = sn ? Boolean(sn.online) : !(cog && (cog.state === "absent_accepted" || cog.state === "missing_transient" || cog.state === "endpoint_asleep"));
    const portPart = p.port && Number(p.port) !== 8080 ? `:${p.port}` : "";
    const sgs = sn && Array.isArray(sn.singletonServices) && sn.singletonServices.length ? `[${sn.singletonServices.join(",")}]` : "";
    const tag = `${p.nodeId}${portPart}${sgs}`;
    if (isOnline) onlineNames.push(tag);
    else if (isEp) asleepEndpointNames.push(p.nodeId);
    else offlineNames.push(p.nodeId);
  }
  const lines = [
    `Repo: ${CLUSTER_REPO_ROOT || "~/pocket-cloud"} | CLI: ./scripts/clusterctl`,
    `HA VIP: http://${HA_HOSTNAME}:8080 (leader=${(snap && snap.haLeader) || "?"}) | Fleet: ${onlineCount}/${totalCount} online${powerPart} | Guardian: mode=${gCfg.mode || "auto"}, mood=${gSt.lastMood || "?"}`,
    `Online(${onlineNames.length}): ${onlineNames.join(", ")}`,
    ...(asleepEndpointNames.length ? [`Asleep endpoints(${asleepEndpointNames.length}): ${asleepEndpointNames.join(", ")}`] : []),
    ...(offlineNames.length ? [`Offline(${offlineNames.length}): ${offlineNames.join(", ")}`] : []),
    "Invariants: Never kill cluster-agent via its own HTTP API; never uninstall Tailscale; Waymark has NO AI core & E2E defaults to distributed runner (npm test); query Knowledge Graph (cluster_graph / clusterctl graph) first for Waymark sheets/apps/devices and run clusterctl graph sync after changes. Use clusterctl status for full IPs.",
  ];
  return lines.join("\n");
}

const agyCore = createAgyCore({
  clusterDir: CLUSTER_DIR,
  homeDir: HOME,
  nodeId: NODE_ID,
  getClusterContext: () => buildAgyClusterContextSummary(),
  log: (msg) => console.log(msg),
});

const contextStore = createContextStore({
  clusterDir: CLUSTER_DIR,
  agyCore,
  log: (msg) => console.log(msg),
});

const warmPool = createAgyWarmPool({
  cwd: CLUSTER_REPO_ROOT,
  resolveWorkspace: (ws) => agyCore.resolveWorkspace(ws),
  getDriver: () => agyCore.getActiveDriver(),
  enabled: (agyCore.isAvailable() || agentHarness.detectHarnesses().some((h) => h.installed)) && process.env.DISABLE_WARM_POOL !== "1",
});

agyCore.onHarnessChange((nextId) => {
  warmPool.setHarness(nextId);
  cachedCapabilities = null;
});

let aiBus = null;
if (eventBusMod && process.env.DISABLE_MQTT !== "1") {
  try {
    aiBus = eventBusMod.createBusClient({
      app: agyCore.isAvailable() ? "cluster-agent-ai" : "cluster-agent-cmd",
      instanceId: NODE_ID,
      nodeId: NODE_ID,
      version: VERSION,
      capabilities: agyCore.isAvailable() ? ["context-router", "agy", "command-bus", "guardian"] : ["command-bus"],
      clusterAgentUrl: `http://127.0.0.1:${PORT}`,
      clusterToken: CLUSTER_TOKEN,
      autoDiscover: agyCore.isAvailable(),
      publishPresence: false,
    });
  } catch {}
}

const commandRouter = createCommandRouter({
  bus: aiBus,
  voiceLights,
  contextStore,
  clusterToken: CLUSTER_TOKEN,
  port: PORT,
  nodeId: NODE_ID,
  getOverview: () => getClusterOverview({ force: false }),
  log: (msg) => console.log(msg),
});

const contextRouter = createContextRouter({
  nodeId: NODE_ID,
  port: PORT,
  clusterToken: CLUSTER_TOKEN,
  agyCore,
  contextStore,
  warmPool,
  voiceLights,
  commandRouter,
  transcribeWithWhisper,
  pcm16ToWavBuffer,
  computePcm16Stats,
  bus: aiBus,
  getClusterContext: () => buildAgyClusterContextSummary(),
  log: (msg) => console.log(msg),
});

if (aiBus && agyCore.isAvailable()) {
  aiBus.subscribe(AI_MQTT_TOPICS.ingressFilter, (msg) => {
    contextRouter.handleMqttIngress(msg.topic, msg.json || {});
  });
}

const guardian = createGuardian({
  clusterDir: CLUSTER_DIR,
  nodeId: NODE_ID,
  agyCore,
  localAi: typeof createLocalAiClient === "function" ? createLocalAiClient() : null,
  bus: aiBus,
  getOverview: () => getClusterOverview({ force: false }),
  getPeers: () => buildMergedPeerList(),
  fetchPeer: (...args) => fetchPeer(...args),
  runLocalCleanup: (opts) => runLocalCleanup(opts),
  repoRoot: CLUSTER_REPO_ROOT,
  log: (msg) => console.log(msg),
});

const dockerApps = createDockerDiscovery({
  findBinInPath,
  isTermux: IS_TERMUX,
});
function isLocalNodeEndpoint() {
  if (isUserEndpoint({ nodeClass: NODE_CLASS, roles: ROLES })) return true;
  try {
    const selfPeer = buildMergedPeerList().find((p) => p && p.nodeId === NODE_ID);
    if (selfPeer && isUserEndpoint(selfPeer)) return true;
  } catch {}
  return false;
}

function isLocalGuardianHost() {
  return shouldRunGuardianHost({
    agyAvailable: agyCore.isAvailable(),
    isTermux: IS_TERMUX,
    isEndpoint: isLocalNodeEndpoint(),
    allowAndroid: process.env.GUARDIAN_ALLOW_ANDROID === "1",
    allowEndpoint: process.env.GUARDIAN_ALLOW_ENDPOINT === "1",
  });
}

if (isLocalGuardianHost()) {
  guardian.start();
}

function listAgyHosts() {
  const peers = buildMergedPeerList();
  const hosts = [];
  for (const p of peers) {
    const isSelf = p.nodeId === NODE_ID;
    const caps = isSelf ? detectCapabilities(false).capabilities : Array.isArray(p.capabilities) ? p.capabilities : [];
    const roles = Array.isArray(p.roles) ? p.roles : [];
    const hasAgy = isSelf ? agyCore.isAvailable() : caps.includes("agy") || roles.includes("agy");
    if (!hasAgy) continue;
    hosts.push({
      nodeId: p.nodeId,
      platform: p.platform || (isSelf ? PLATFORM : "linux"),
      osName: p.osName || (isSelf ? OS_MODEL : null) || p.model || null,
      agyVersion: isSelf ? agyCore.getInfo().agyVersion : p.agyVersion || null,
      lanIp: p.lanIp || null,
      tailscaleIp: p.tailscaleIp || null,
      hostname: p.hostname || `${p.nodeId}.local`,
      port: p.port || PORT,
      roles,
      nodeClass: p.nodeClass || getNodeClass(p),
      isEndpoint: isUserEndpoint(p),
    });
  }
  return hosts;
}

function findAgyPeers(preferredNodeId = null, opts = {}) {
  let hosts = listAgyHosts();
  if (opts && opts.guardianOnly) {
    hosts = hosts.filter((h) => isEligibleGuardianPeer(h) || (preferredNodeId && h.nodeId === preferredNodeId));
  }
  if (!hosts.length) return [];
  if (preferredNodeId) {
    const exact = hosts.find((h) => h.nodeId === preferredNodeId);
    if (exact) return [exact, ...hosts.filter((h) => h.nodeId !== preferredNodeId)];
  }
  return hosts;
}

async function resolveAgyTargetPeer(preferredNodeId = null, allowRelay = true, opts = {}) {
  const selfLanIp = getNetworkSummary().lanIp;
  const guardianOnly = Boolean(opts && opts.guardianOnly);
  const candidates = findAgyPeers(preferredNodeId, opts);
  for (const h of candidates) {
    if (h.nodeId === NODE_ID) {
      const localOk = guardianOnly ? isLocalGuardianHost() : agyCore.isAvailable();
      if (localOk) return { isLocal: true, peer: h, remoteInfo: null };
      continue;
    }
    const r = await fetchPeer(h, "GET", "/api/agy/info?localOnly=1", null, { timeoutMs: 2500 }).catch(() => null);
    if (r && r.ok && r.data && r.data.available) {
      return { isLocal: false, peer: h, remoteInfo: r.data };
    }
  }
  if (allowRelay) {
    const relayPeers = buildMergedPeerList().filter(
      (p) => p.nodeId && p.nodeId !== NODE_ID && p.tailscaleIp && !sameIpv4Subnet(selfLanIp, p.lanIp)
    );
    for (const rp of relayPeers) {
      const r = await fetchPeer(rp, "GET", "/api/agy/info", null, {
        timeoutMs: 2500,
        headers: { "X-Agy-Hop": "1" },
      }).catch(() => null);
      if (r && r.ok && r.data && r.data.available) {
        return { isLocal: false, peer: rp, remoteInfo: r.data, relayedVia: rp.nodeId };
      }
    }
  }
  return null;
}

function proxyAgyHttp(req, res, peer, reqPathWithQuery, rawBodyBuf = null, extraHeaders = {}, opts = {}) {
  const net = getNetworkSummary();
  const candidates = orderPeerHosts(peer, net.lanIp, { selfHasTailscale: Boolean(net.tailscaleIp) });
  if (!candidates.length) {
    return sendJson(res, 502, { error: `AGY host '${peer.nodeId}' has no reachable address` });
  }
  const responseTimeoutMs = opts.timeoutMs || 35000;

  return new Promise((resolve) => {
    let idx = 0;
    const tryNext = (lastErr) => {
      if (idx >= candidates.length) {
        if (!res.headersSent) {
          sendJson(res, 502, { error: `AGY host '${peer.nodeId}' unreachable: ${lastErr || "failed"}` });
        }
        return resolve();
      }
      const host = candidates[idx++];
      const port = peer.port || PORT;
      const headers = {
        Accept: req.headers.accept || "*/*",
        ...extraHeaders,
      };
      if (req.headers.range) headers.Range = req.headers.range;
      if (req.headers["if-none-match"]) headers["If-None-Match"] = req.headers["if-none-match"];
      if (CLUSTER_TOKEN) headers["X-Cluster-Token"] = CLUSTER_TOKEN;
      if (rawBodyBuf && rawBodyBuf.length) {
        headers["Content-Type"] = req.headers["content-type"] || "application/json";
        headers["Content-Length"] = String(rawBodyBuf.length);
      }

      let gotResponse = false;
      let tcpConnected = false;
      const upReq = http.request(
        { host, port, path: reqPathWithQuery, method: req.method, headers, agent: peerHttpAgent },
        (upRes) => {
          gotResponse = true;
          clearTimeout(connectTimer);
          clearTimeout(responseTimer);
          const ct = String(upRes.headers["content-type"] || "");
          if (ct.includes("text/event-stream")) {
            if (res.socket && typeof res.socket.setTimeout === "function") res.socket.setTimeout(0);
            if (req.socket && typeof req.socket.setTimeout === "function") req.socket.setTimeout(0);
            if (upRes.socket && typeof upRes.socket.setTimeout === "function") upRes.socket.setTimeout(0);
            if (typeof upReq.setTimeout === "function") upReq.setTimeout(0);
          }
          const outHeaders = {
            "Content-Type": ct || "application/json; charset=utf-8",
            "Cache-Control": upRes.headers["cache-control"] || "no-cache",
          };
          for (const hName of [
            "content-length",
            "content-range",
            "accept-ranges",
            "etag",
            "content-security-policy",
            "x-content-type-options",
          ]) {
            if (upRes.headers[hName]) {
              const canon = hName.replace(/(^|-)\w/g, (c) => c.toUpperCase());
              outHeaders[canon] = upRes.headers[hName];
            }
          }
          if (ct.includes("text/event-stream")) {
            outHeaders.Connection = "keep-alive";
            outHeaders["X-Accel-Buffering"] = "no";
          }
          res.writeHead(upRes.statusCode || 200, outHeaders);
          upRes.pipe(res);
          const onClientClose = () => {
            if (!res.writableEnded) {
              try {
                upReq.destroy();
              } catch {}
            }
          };
          res.once("close", onClientClose);
          upRes.on("end", () => {
            res.removeListener("close", onClientClose);
            resolve();
          });
          upRes.on("error", () => {
            res.removeListener("close", onClientClose);
            resolve();
          });
        }
      );

      upReq.on("socket", (sock) => {
        if (sock.connecting) {
          sock.once("connect", () => {
            tcpConnected = true;
            clearTimeout(connectTimer);
          });
        } else {
          tcpConnected = true;
          clearTimeout(connectTimer);
        }
      });

      const connectTimer = setTimeout(() => {
        if (!tcpConnected && !gotResponse) {
          upReq.destroy(new Error("connect timeout"));
        }
      }, 3500);
      if (connectTimer.unref) connectTimer.unref();

      const responseTimer = setTimeout(() => {
        if (!gotResponse) {
          upReq.destroy(new Error("response timeout"));
        }
      }, responseTimeoutMs);
      if (responseTimer.unref) responseTimer.unref();

      upReq.on("error", (err) => {
        clearTimeout(connectTimer);
        clearTimeout(responseTimer);
        if (!gotResponse && !res.headersSent) {
          return tryNext(err && err.message ? err.message : "connection error");
        }
        if (!res.writableEnded) res.end();
        resolve();
      });

      if (rawBodyBuf && rawBodyBuf.length) upReq.write(rawBodyBuf);
      upReq.end();
    };
    tryNext();
  });
}

// ---------------- Helpers ----------------

function buildTermuxEnv(extraEnv) {
  const defaultPath = IS_TERMUX
    ? `${PREFIX}/bin:${HOME}/bin:${process.env.PATH || "/usr/bin:/bin"}`
    : `${path.join(HOME, ".local", "bin")}:/opt/local/bin:/usr/local/bin:${process.env.PATH || "/usr/bin:/bin"}`;
  const env = {
    ...process.env,
    PREFIX,
    HOME,
    TMPDIR,
    LANG: process.env.LANG || "en_US.UTF-8",
    TERM: process.env.TERM || "xterm-256color",
    PATH: defaultPath,
  };
  if (IS_TERMUX) {
    if (SVDIR) env.SVDIR = SVDIR;
    const ldPreload = path.join(PREFIX, "lib", "libtermux-exec-ld-preload.so");
    const ldLegacy = path.join(PREFIX, "lib", "libtermux-exec.so");
    if (!env.LD_PRELOAD) {
      if (fs.existsSync(ldPreload)) env.LD_PRELOAD = ldPreload;
      else if (fs.existsSync(ldLegacy)) env.LD_PRELOAD = ldLegacy;
    }
  } else if (PLATFORM === "linux" && !env.XDG_RUNTIME_DIR && typeof process.getuid === "function") {
    env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
  }
  if (extraEnv && typeof extraEnv === "object") {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined && v !== null) env[k] = String(v);
    }
  }
  return env;
}

function getShellBin() {
  if (IS_TERMUX) {
    const termuxBash = path.join(PREFIX, "bin", "bash");
    if (fs.existsSync(termuxBash)) return termuxBash;
  }
  if (fs.existsSync("/bin/bash")) return "/bin/bash";
  if (fs.existsSync("/usr/bin/bash")) return "/usr/bin/bash";
  return "/bin/sh";
}

function isTailscaleIpv4(ip) {
  const parts = String(ip).split(".").map((n) => parseInt(n, 10));
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isChromeOsArcIpv4(ip) {
  return /^100\.115\.92\./.test(String(ip || ""));
}

const VIRTUAL_IFACE_RE =
  /^(?:lo\d*|tun\d*|utun\d*|tap\d*|docker\d*|br-|bridge\d*|veth|virbr|cni|flannel|kube|podman|lxdbr|incusbr|tailscale|awdl\d*|llw\d*|gif\d*|stf\d*|rmnet|ccmni|dummy|clat)/i;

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

let cachedLocalSubnets = null;
let cachedLocalSubnetsAt = 0;

function getConfiguredLocalSubnets() {
  const now = Date.now();
  if (cachedLocalSubnets && now - cachedLocalSubnetsAt < 60000) {
    return cachedLocalSubnets;
  }
  const set = new Set();
  try {
    const cfgPath = path.join(CLUSTER_DIR, "site-config.json");
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const eps = cfg && cfg.endpoints ? cfg.endpoints : {};
      for (const ip of [eps.upstreamIp, eps.upstreamGateway]) {
        const sub = subnet24(ip);
        if (sub) set.add(sub);
      }
      if (Array.isArray(eps.localSubnets)) {
        for (const s of eps.localSubnets) {
          const clean = String(s || "").trim();
          if (clean) set.add(clean);
        }
      }
    }
  } catch {}
  cachedLocalSubnets = set;
  cachedLocalSubnetsAt = now;
  return set;
}

function orderPeerHosts(peer, selfLanIp = null, opts = {}) {
  const sameNet = Boolean(selfLanIp && selfLanIp !== "unknown" && peer && peer.lanIp && sameIpv4Subnet(selfLanIp, peer.lanIp));
  const selfHasTailscale = opts.selfHasTailscale !== false;
  let rawOrder;
  if (sameNet) {
    rawOrder = opts.skipMdnsWhenSameNet
      ? [peer.lanIp, peer.tailscaleIp]
      : [peer.lanIp, peer.tailscaleIp, peer.hostname];
  } else if (!selfHasTailscale) {
    // Hosts without Tailscale must try routed LAN/mDNS before an unreachable 100.64/10 address.
    rawOrder = opts.skipMdnsWhenSameNet
      ? [peer.lanIp, peer.tailscaleIp]
      : [peer.lanIp, peer.hostname, peer.tailscaleIp];
  } else {
    rawOrder = [peer && peer.tailscaleIp, peer && peer.lanIp, peer && peer.hostname];
  }
  const out = [];
  const seen = new Set();
  for (const h of rawOrder) {
    if (!h || h === "unknown" || seen.has(h)) continue;
    seen.add(h);
    out.push(h);
  }
  return out;
}

let cachedNetSummary = null;
let lastNetSummaryMs = 0;

function getNetworkSummary() {
  const now = Date.now();
  if (cachedNetSummary && now - lastNetSummaryMs < 3000) {
    return cachedNetSummary;
  }
  const ifaces = os.networkInterfaces();
  let lanIp = null;
  let lanPriority = -1;
  let tailscaleIp = null;
  let tailscaleFromTun = false;
  let tailscaleIpv6 = null;
  const tetherInterfaces = [];

  const ifacePriority = (name) => {
    if (/^(?:wlan0|wlp)/i.test(name)) return 4;
    if (/^(?:rndis|usb|ncm)/i.test(name)) return 3;
    if (/^(?:ap|swlan)/i.test(name)) return 3;
    if (/^(?:bt-pan|bnep)/i.test(name)) return 3;
    if (/^(?:en|eth)/i.test(name)) return 2;
    return 1;
  };

  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.internal) continue;
      if (addr.family === "IPv4") {
        if ((name.startsWith("tun") || name.startsWith("utun") || name.startsWith("tailscale")) && isTailscaleIpv4(addr.address)) {
          tailscaleIp = addr.address;
          tailscaleFromTun = true;
        } else if (isTailscaleIpv4(addr.address) && !isChromeOsArcIpv4(addr.address)) {
          if (!tailscaleIp && !tailscaleFromTun) {
            tailscaleIp = addr.address;
          }
        } else if (!VIRTUAL_IFACE_RE.test(name) && !isTailscaleIpv4(addr.address) && !isChromeOsArcIpv4(addr.address)) {
          if (/^(?:rndis|usb|ncm)/i.test(name)) {
            tetherInterfaces.push({ name, ip: addr.address, kind: "usb", subnet: subnet24(addr.address) });
          } else if (/^(?:ap|swlan)/i.test(name)) {
            tetherInterfaces.push({ name, ip: addr.address, kind: "hotspot", subnet: subnet24(addr.address) });
          } else if (/^(?:bt-pan|bnep)/i.test(name)) {
            tetherInterfaces.push({ name, ip: addr.address, kind: "bluetooth", subnet: subnet24(addr.address) });
          }
          const prio = ifacePriority(name);
          if (prio > lanPriority) {
            lanPriority = prio;
            lanIp = addr.address;
          }
        }
      } else if (addr.family === "IPv6") {
        if ((name.startsWith("tun") || name.startsWith("utun") || name.startsWith("tailscale")) && addr.address.startsWith("fd7a:") && !tailscaleIpv6) {
          tailscaleIpv6 = addr.address;
        }
      }
    }
  }

  const effectiveLanIp = LAN_IP_OVERRIDE || lanIp || "unknown";
  const effectiveTailscaleIp = tailscaleIp || TAILSCALE_IP_OVERRIDE || null;

  cachedNetSummary = {
    lanIp: effectiveLanIp,
    subnet: subnet24(effectiveLanIp),
    tailscaleIp: effectiveTailscaleIp,
    tailscaleIpv6,
    tetherInterfaces,
  };
  lastNetSummaryMs = now;
  return cachedNetSummary;
}

function parseMemInfo() {
  let totalMB = 0;
  let availableMB = 0;
  let freeMB = 0;
  let swapTotalMB = 0;
  let swapFreeMB = 0;

  try {
    const raw = fs.readFileSync("/proc/meminfo", "utf8");
    const map = {};
    for (const line of raw.split("\n")) {
      const m = line.match(/^(\w+):\s+(\d+)\s+kB/);
      if (m) map[m[1]] = Math.round(parseInt(m[2], 10) / 1024);
    }
    if (map.MemTotal) {
      totalMB = map.MemTotal;
      availableMB = map.MemAvailable ?? map.MemFree ?? Math.round(os.freemem() / (1024 * 1024));
      freeMB = map.MemFree ?? availableMB;
      swapTotalMB = map.SwapTotal || 0;
      swapFreeMB = map.SwapFree || 0;
    }
  } catch {
    // fallback below
  }

  if (!totalMB && process.platform === "darwin") {
    totalMB = Math.round(os.totalmem() / (1024 * 1024));
    try {
      const raw = execFileSync("vm_stat", [], { timeout: 1500, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const psMatch = raw.match(/page size of (\d+) bytes/i);
      const pageSize = psMatch ? parseInt(psMatch[1], 10) || 4096 : 4096;
      const getPages = (label) => {
        const m = raw.match(new RegExp(`^Pages\\s+${label}:\\s+(\\d+)`, "mi"));
        return m ? parseInt(m[1], 10) || 0 : 0;
      };
      const freePages = getPages("free");
      const inactivePages = getPages("inactive");
      const speculativePages = getPages("speculative");
      const purgeablePages = getPages("purgeable");
      freeMB = Math.round((freePages * pageSize) / 1048576);
      availableMB = Math.min(
        totalMB,
        Math.round(((freePages + inactivePages + speculativePages + purgeablePages) * pageSize) / 1048576)
      );
    } catch {
      availableMB = Math.round(os.freemem() / (1024 * 1024));
      freeMB = availableMB;
    }
  }

  if (!totalMB) {
    totalMB = Math.round(os.totalmem() / (1024 * 1024));
    availableMB = Math.round(os.freemem() / (1024 * 1024));
    freeMB = availableMB;
  }

  const usedMB = Math.max(0, totalMB - availableMB);
  const swapUsedMB = Math.max(0, swapTotalMB - swapFreeMB);
  const swapUsedPct = swapTotalMB > 0 ? Math.round((swapUsedMB / swapTotalMB) * 100) : 0;

  return {
    totalMB,
    availableMB,
    freeMB,
    usedMB,
    swapTotalMB,
    swapFreeMB,
    swapUsedMB,
    swapUsedPct,
  };
}

function execAsync(cmd, opts = {}) {
  return new Promise((resolve) => {
    const timeout = opts.timeout || 5000;
    const maxBuffer = opts.maxBuffer || 2 * 1024 * 1024;
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timer = null;
    let killTimer = null;

    const finish = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        ok: !timedOut && exitCode === 0,
        exitCode: timedOut ? 124 : typeof exitCode === "number" ? exitCode : 1,
        signal: signal || null,
        stdout,
        stderr,
      });
    };

    let child;
    try {
      child = spawn(getShellBin(), ["-c", cmd], {
        detached: true,
        cwd: opts.cwd || HOME,
        env: buildTermuxEnv(opts.env),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      stderr = err && err.message ? err.message : String(err);
      return finish(1, null);
    }

    child.stdout.on("data", (d) => {
      if (stdout.length < maxBuffer) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < maxBuffer) stderr += d.toString("utf8");
    });

    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      killTimer = setTimeout(() => finish(124, "SIGKILL"), 250);
      if (killTimer.unref) killTimer.unref();
    }, timeout);
    if (timer.unref) timer.unref();

    child.on("close", (code, signal) => finish(code, signal));
    child.on("error", (err) => {
      if (err && err.message && !stderr) stderr = err.message;
      finish(1, null);
    });
  });
}

function parseSvLine(line) {
  const idx = line.indexOf(":");
  const state = idx > -1 ? line.slice(0, idx).trim() : "unknown";
  const rest = idx > -1 ? line.slice(idx + 1).trim() : line;
  const m = rest.match(/^([^:]+):\s*(.*)$/);
  const fullPath = m ? m[1].trim() : rest;
  const name = path.basename(fullPath) || fullPath;
  const detail = m ? m[2].trim() : "";
  const pidMatch = detail.match(/\(pid\s+(\d+)\)/);
  const pid = pidMatch ? parseInt(pidMatch[1], 10) : null;
  let enabled = true;
  try {
    enabled = !fs.existsSync(path.join(SVDIR, name, "down"));
  } catch {
    // ignore
  }
  return { name, state, pid, enabled, detail };
}

async function fetchBridgeJson(endpoint, timeoutMs = 2000) {
  try {
    const headers = {};
    if (CLUSTER_TOKEN) headers["X-Cluster-Token"] = CLUSTER_TOKEN;
    const res = await fetch(`${BRIDGE_URL}${endpoint}`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function readJsonFileSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

const jsonFileMtimeCache = new Map();

function readJsonFileCached(filePath, fallback = null, statThrottleMs = 1500) {
  const now = Date.now();
  const cached = jsonFileMtimeCache.get(filePath);
  if (cached && now - cached.checkedAtMs < statThrottleMs) {
    return cached.value;
  }
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(filePath).mtimeMs || 0;
  } catch {
    jsonFileMtimeCache.set(filePath, { mtimeMs: -1, checkedAtMs: now, value: fallback });
    return fallback;
  }
  if (cached && cached.mtimeMs === mtimeMs) {
    cached.checkedAtMs = now;
    return cached.value;
  }
  const value = readJsonFileSafe(filePath, fallback);
  jsonFileMtimeCache.set(filePath, { mtimeMs, checkedAtMs: now, value });
  return value;
}

function readHaState() {
  return readJsonFileCached(HA_STATE_FILE, null, 1500);
}

function readSeedPeers() {
  const raw = readJsonFileCached(PEERS_FILE, [], 2500);
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.nodes)) return raw.nodes;
  return [];
}

let prevProcStat = null;
let cachedCapabilities = null;
let lastCapabilitiesScanMs = 0;
let cachedPeerEnergy = { data: null, fetchedAtMs: 0 };

const OS_MODEL = (() => {
  if (IS_TERMUX) return null;
  if (process.platform === "darwin") {
    try {
      const ver = execFileSync("/usr/bin/sw_vers", ["-productVersion"], { timeout: 1500, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      const hw = execFileSync("/usr/sbin/sysctl", ["-n", "hw.model"], { timeout: 1500, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (ver || hw) return `macOS ${ver || os.release()} (${hw || os.hostname()})`;
    } catch {}
  }
  try {
    if (fs.existsSync("/etc/os-release")) {
      const txt = fs.readFileSync("/etc/os-release", "utf8");
      const m = txt.match(/^PRETTY_NAME=(?:"([^"]+)"|'([^']+)'|([^\r\n]+))/m);
      const pretty = m ? (m[1] || m[2] || m[3] || "").trim() : "";
      if (pretty) return `${pretty} (${os.hostname()})`;
    }
  } catch {}
  return `${os.type()} ${os.release()} (${os.hostname()})`;
})();

function findBinInPath(binName) {
  const dirs = String(process.env.PATH || "/opt/local/bin:/usr/local/bin:/usr/bin:/bin")
    .split(path.delimiter)
    .filter(Boolean);
  for (const extraDir of ["/opt/local/bin", "/usr/local/bin", path.join(HOME, ".local", "bin")]) {
    if (!dirs.includes(extraDir)) dirs.unshift(extraDir);
  }
  for (const d of dirs) {
    const full = path.join(d, binName);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {}
  }
  return null;
}

function isRemoteAgyShim(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(256);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.slice(0, n).toString("utf8").includes("POCKET_CLOUD_AGY_REMOTE_SHIM");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function detectCapabilities(force = false) {
  const now = Date.now();
  if (!force && cachedCapabilities && now - lastCapabilitiesScanMs < 300000) {
    return cachedCapabilities;
  }
  lastCapabilitiesScanMs = now;
  const caps = new Set();

  if (IS_TERMUX) {
    caps.add("termux");
    caps.add("runit");
    if (cachedTelemetry.bridge && cachedTelemetry.bridge.available) {
      caps.add("bridge");
      if (cachedTelemetry.bridge.bluetooth && cachedTelemetry.bridge.bluetooth.running) {
        caps.add("ble-mesh");
      }
    }
  } else if (SERVICE_MANAGER === "systemd-user") {
    caps.add("systemd");
  } else if (SERVICE_MANAGER === "launchd-user") {
    caps.add("launchd");
  }
  if (PLATFORM === "macos") caps.add("macos");

  let agyVersion = null;
  const detectedHarnesses = agentHarness.detectHarnesses();
  const activeHarnessId = agyCore.getActiveHarnessId();
  const installedHarnesses = detectedHarnesses.filter((h) => h.installed);
  if (installedHarnesses.length > 0) {
    caps.add("agy");
    for (const h of installedHarnesses) {
      caps.add(`harness:${h.id}`);
    }
    const activeMatch = installedHarnesses.find((h) => h.id === activeHarnessId) || installedHarnesses[0];
    agyVersion = activeMatch ? activeMatch.version : null;
  } else {
    const agyBin = findBinInPath("agy");
    if (agyBin && !isRemoteAgyShim(agyBin)) {
      caps.add("agy");
      agyVersion = agentHarness.probeBinaryVersion({ bin: agyBin });
    }
  }

  if (findBinInPath("docker")) caps.add("docker");
  if (findBinInPath("nvidia-smi") || findBinInPath("rocm-smi")) caps.add("gpu");
  if (findBinInPath("git")) caps.add("git");
  if (findBinInPath("node")) caps.add("node");
  if (findBinInPath("python3")) caps.add("python3");

  for (const extra of String(process.env.NODE_CAPABILITIES || "").split(",")) {
    const clean = extra.trim().toLowerCase();
    if (clean) caps.add(clean);
  }

  cachedCapabilities = {
    capabilities: Array.from(caps),
    agyVersion,
  };
  return cachedCapabilities;
}

function readProcStatPct() {
  if (IS_TERMUX) return null;
  try {
    const first = fs.readFileSync("/proc/stat", "utf8").split(/\r?\n/)[0] || "";
    const parts = first.trim().split(/\s+/);
    if (parts[0] !== "cpu" || parts.length < 5) return null;
    const nums = parts.slice(1).map((v) => parseInt(v, 10) || 0);
    const total = nums.reduce((a, b) => a + b, 0);
    const idle = (nums[3] || 0) + (nums[4] || 0);
    let pct = null;
    if (prevProcStat && total > prevProcStat.total) {
      const dTotal = total - prevProcStat.total;
      const dIdle = Math.max(0, idle - prevProcStat.idle);
      pct = Math.min(100, Math.max(0, Math.round(((dTotal - dIdle) / dTotal) * 100)));
    }
    prevProcStat = { total, idle };
    return pct;
  } catch {
    return null;
  }
}

function readLinuxBattery() {
  if (IS_TERMUX) return null;
  const psDir = "/sys/class/power_supply";
  try {
    const entries = fs.readdirSync(psDir, { withFileTypes: true });
    let acOnline = false;
    let batName = null;
    for (const d of entries) {
      const name = d.name;
      if (/^BAT/i.test(name) && !batName) batName = name;
      if (/^(?:AC|ADP|Mains)/i.test(name)) {
        try {
          if (fs.readFileSync(path.join(psDir, name, "online"), "utf8").trim() === "1") acOnline = true;
        } catch {}
      }
    }
    if (!batName) {
      return acOnline ? { percentage: null, level: null, temperature: null, plugged: "PLUGGED", status: "AC_POWER", source: "sysfs-ac" } : null;
    }
    const base = path.join(psDir, batName);
    const capRaw = fs.readFileSync(path.join(base, "capacity"), "utf8").trim();
    let statusRaw = "UNKNOWN";
    try {
      statusRaw = fs.readFileSync(path.join(base, "status"), "utf8").trim();
    } catch {}
    let tempRaw = null;
    try {
      tempRaw = fs.readFileSync(path.join(base, "temp"), "utf8").trim();
    } catch {}
    return parseLinuxBatteryReading({ acOnline, capacityRaw: capRaw, statusRaw, tempRaw });
  } catch {
    return null;
  }
}

function getCpuSummary() {
  const cpus = os.cpus() || [];
  let cores = cpus.length;
  let model = cpus[0] ? cpus[0].model : "";

  if (!cores || !model || model === "unknown") {
    try {
      const raw = fs.readFileSync("/proc/cpuinfo", "utf8");
      if (!cores) {
        const matches = raw.match(/^processor\s*:/gm);
        if (matches) cores = matches.length;
      }
      if (!model || model === "unknown") {
        const hw = raw.match(/^(?:Hardware|model name|Processor)\s*:\s*(.+)$/m);
        if (hw) model = hw[1].trim();
      }
    } catch {
      // ignore
    }
  }

  const resolvedCores = cores || 1;
  const loadAvg = os.loadavg();
  const loadPct = Math.min(100, Math.round(((loadAvg[0] || 0) / resolvedCores) * 100));

  return {
    cores: cores || 0,
    model: model || os.arch(),
    loadAvg,
    loadPct,
    workloadPct: cachedTelemetry.workloadPct,
  };
}

async function readDiskStats() {
  try {
    if (typeof fs.statfsSync === "function") {
      const st = fs.statfsSync(HOME);
      const bsize = Number(st.bsize || 4096);
      const totalMB = Math.round((Number(st.blocks) * bsize) / 1048576);
      const availMB = Math.round((Number(st.bavail) * bsize) / 1048576);
      const freeMB = Math.round((Number(st.bfree) * bsize) / 1048576);
      const usedMB = Math.max(0, totalMB - freeMB);
      const usePct = totalMB > 0 ? Math.round((usedMB / totalMB) * 100) : 0;
      return { totalMB, usedMB, availMB, usePct, mount: HOME };
    }
  } catch {
    // fallback below
  }
  const r = await execAsync(`df -k "${HOME}" | tail -n 1`, { timeout: 3000 });
  if (r.ok && r.stdout.trim()) {
    const parts = r.stdout.trim().split(/\s+/);
    if (parts.length >= 5) {
      const totalKB = parseInt(parts[1], 10);
      const usedKB = parseInt(parts[2], 10);
      const availKB = parseInt(parts[3], 10);
      const usePct = parseInt(String(parts[4]).replace("%", ""), 10);
      if (!Number.isNaN(totalKB)) {
        const mountIdx = process.platform === "darwin" && parts.length >= 9 ? 8 : 5;
        return {
          totalMB: Math.round(totalKB / 1024),
          usedMB: Math.round(usedKB / 1024),
          availMB: Math.round(availKB / 1024),
          usePct: Number.isNaN(usePct) ? null : usePct,
          mount: parts.slice(mountIdx).join(" ") || HOME,
        };
      }
    }
  }
  return cachedTelemetry.disk;
}

function scanProcMetrics(cores, totalRamMB) {
  const nowMs = Date.now();
  const resolvedCores = Math.max(1, cores || 1);
  const dtSec = prevProcSampleMs > 0 ? Math.max(0.2, (nowMs - prevProcSampleMs) / 1000) : 0;
  const myUid = typeof process.getuid === "function" ? process.getuid() : null;
  const nextTicks = new Map();
  const pidMetrics = new Map();
  const procs = [];
  let procCount = 0;
  let orphanTermuxApiCount = 0;
  let totalRssKB = 0;
  let totalProcCpuPct = 0;

  let entries = [];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return null;
  }

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = parseInt(name, 10);
    try {
      if (!IS_TERMUX && myUid !== null) {
        const procStat = fs.statSync(`/proc/${pid}`);
        if (procStat.uid !== myUid) continue;
      }
      const stStr = fs.readFileSync(`/proc/${pid}/status`, "utf8");

      const statStr = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rp = statStr.lastIndexOf(")");
      if (rp === -1) continue;
      const lp = statStr.indexOf("(");
      const comm = lp !== -1 ? statStr.slice(lp + 1, rp) : "";
      const fields = statStr.slice(rp + 2).trim().split(/\s+/);
      const ppid = parseInt(fields[1], 10) || 0;
      const ticks = (parseInt(fields[11], 10) || 0) + (parseInt(fields[12], 10) || 0);

      let cmd = "";
      try {
        cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+/g, " ").trim();
      } catch {}
      if (!cmd) cmd = comm ? `[${comm}]` : `pid:${pid}`;

      let rssKB = 0;
      const rssM = stStr.match(/VmRSS:\s+(\d+)\s+kB/);
      if (rssM) rssKB = parseInt(rssM[1], 10) || 0;

      procCount += 1;
      totalRssKB += rssKB;
      if (IS_TERMUX && (isLeakedTermuxApiProcess(cmd, ppid) || isLeakedTermuxDbusProcess(cmd, ppid))) {
        orphanTermuxApiCount += 1;
      }

      nextTicks.set(pid, ticks);
      let cpuPct = 0;
      if (dtSec > 0 && prevProcTicks.has(pid)) {
        const deltaTicks = Math.max(0, ticks - prevProcTicks.get(pid));
        cpuPct = Math.min(resolvedCores * 100, Number((((deltaTicks / 100) / dtSec) * 100).toFixed(1)));
      }
      const rssMB = Math.round(rssKB / 1024);
      pidMetrics.set(pid, { rssMB, cpu: cpuPct });
      totalProcCpuPct += cpuPct;

      const isTransient =
        /^(?:ps\s+-eo|head\s+-n|sleep\s+\d|svlogd\b|runsv\b|sv\s+status\b|systemctl\s+--user\s+show)/.test(cmd) ||
        /\/(?:sh|bash)\s+-[lc]+\s+(?:ps|sv status|df)/.test(cmd) ||
        isLeakedTermuxApiProcess(cmd, ppid) ||
        isLeakedTermuxDbusProcess(cmd, ppid);

      if (!isTransient && (rssMB > 0 || cpuPct > 0)) {
        const memPct = totalRamMB > 0 ? Number(((rssMB / totalRamMB) * 100).toFixed(1)) : 0;
        procs.push({
          pid,
          cpu: cpuPct,
          mem: memPct,
          rssMB,
          cmd: cmd.length > 90 ? cmd.slice(0, 87) + "..." : cmd,
        });
      }
    } catch {
      // process exited or EACCES on non-owned PID
    }
  }

  prevProcTicks = nextTicks;
  prevProcSampleMs = nowMs;

  procs.sort((a, b) => b.cpu - a.cpu || b.rssMB - a.rssMB);

  return {
    topProcesses: procs.slice(0, 10),
    pidMetrics,
    procCount,
    orphanTermuxApiCount,
    termuxRssMB: Math.round(totalRssKB / 1024),
    workloadPct: dtSec > 0 ? Math.min(100, Math.round(totalProcCpuPct / resolvedCores)) : cachedTelemetry.workloadPct,
  };
}

function dirSizeBytesSync(dirPath, budget = { files: 0 }) {
  let total = 0;
  if (!dirPath || budget.files > 5000) return 0;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const d of entries) {
    if (++budget.files > 5000) break;
    const full = path.join(dirPath, d.name);
    try {
      if (d.isDirectory()) {
        total += dirSizeBytesSync(full, budget);
      } else if (d.isFile()) {
        total += fs.lstatSync(full).size || 0;
      }
    } catch {}
  }
  return total;
}

function scanReclaimable(force = false) {
  const now = Date.now();
  if (!force && cachedTelemetry.reclaimable && now - lastReclaimableScanMs < 60000) {
    return cachedTelemetry.reclaimable;
  }
  lastReclaimableScanMs = now;

  // Never scan/wipe user desktop caches (~/.npm, ~/.cache, /tmp) on non-Termux hosts
  const npmBytes = IS_TERMUX ? dirSizeBytesSync(path.join(HOME, ".npm")) : 0;
  const cacheBytes = IS_TERMUX ? dirSizeBytesSync(path.join(HOME, ".cache")) : 0;

  let tmpBytes = 0;
  const staleCutoffMs = now - 3600 * 1000;
  const tmpScanDir = IS_TERMUX ? TMPDIR : path.join(CLUSTER_DIR, "tmp");
  try {
    for (const d of fs.readdirSync(tmpScanDir, { withFileTypes: true })) {
      if (!d.isFile() || /^(?:\.s\.|tmux|ssh-|pulse)/i.test(d.name)) continue;
      try {
        const st = fs.lstatSync(path.join(tmpScanDir, d.name));
        if (st.mtimeMs < staleCutoffMs) tmpBytes += st.size || 0;
      } catch {}
    }
  } catch {}

  let logsTotalBytes = 0;
  let logsArchiveBytes = 0;
  if (IS_TERMUX && SVDIR) {
    try {
      for (const svc of fs.readdirSync(SVDIR, { withFileTypes: true })) {
        if (!svc.isDirectory() && !svc.isSymbolicLink()) continue;
        const logDir = path.join(SVDIR, svc.name, "log");
        try {
          for (const f of fs.readdirSync(logDir, { withFileTypes: true })) {
            if (!f.isFile()) continue;
            const sz = fs.lstatSync(path.join(logDir, f.name)).size || 0;
            logsTotalBytes += sz;
            if (/^@[0-9a-f]+\.[su]$/.test(f.name)) logsArchiveBytes += sz;
          }
        } catch {}
      }
    } catch {}
  }

  let stagedApkBytes = 0;
  if (IS_TERMUX) {
    try {
      const apkPath = path.join(HOME, "apps", "ClusterBridge.apk");
      if (fs.existsSync(apkPath)) stagedApkBytes = fs.lstatSync(apkPath).size || 0;
    } catch {}
  }

  let prevBackupsBytes = 0;
  try {
    const appsRoot = path.join(HOME, "apps");
    for (const d of fs.readdirSync(appsRoot, { withFileTypes: true })) {
      if (d.isDirectory() && d.name.endsWith(".prev")) {
        prevBackupsBytes += dirSizeBytesSync(path.join(appsRoot, d.name));
      }
    }
  } catch {}

  const totalReclaimableBytes = npmBytes + cacheBytes + tmpBytes + logsArchiveBytes + stagedApkBytes;
  const toMB = (b) => Math.round(b / 1048576);
  const info = {
    npmCacheMB: toMB(npmBytes),
    userCacheMB: toMB(cacheBytes),
    tmpMB: toMB(tmpBytes),
    logsMB: toMB(logsTotalBytes),
    logsArchiveMB: toMB(logsArchiveBytes),
    stagedApkMB: toMB(stagedApkBytes),
    prevBackupsMB: toMB(prevBackupsBytes),
    totalReclaimableMB: toMB(totalReclaimableBytes),
    scannedAt: new Date(now).toISOString(),
  };
  cachedTelemetry.reclaimable = info;
  return info;
}


async function readMacosBattery() {
  if (PLATFORM !== "macos") return null;
  try {
    const r = await execAsync("pmset -g batt", { timeout: 2500 });
    if (!r.ok || !r.stdout) return null;
    const txt = r.stdout;
    const isAc = /'AC Power'/i.test(txt);
    const pctMatch = txt.match(/(\d+)%/);
    if (!pctMatch) {
      return isAc ? { percentage: null, level: null, temperature: null, plugged: "PLUGGED", status: "AC_POWER", source: "pmset" } : null;
    }
    const percentage = parseInt(pctMatch[1], 10);
    let status = isAc ? "CHARGING" : "DISCHARGING";
    if (/\bcharged\b/i.test(txt)) status = "FULL";
    else if (/\bdischarging\b/i.test(txt)) status = "DISCHARGING";
    else if (/\bfinishing charge\b/i.test(txt) || /\bcharging\b/i.test(txt)) status = "CHARGING";
    const plugged = isAc || status === "CHARGING" || status === "FULL";
    return {
      percentage,
      level: percentage,
      temperature: null,
      plugged: plugged ? "PLUGGED" : "UNPLUGGED",
      status,
      source: "pmset",
    };
  } catch {
    return null;
  }
}

async function scanMacosProcMetrics(cores, totalRamMB) {
  if (PLATFORM !== "macos") return null;
  const resolvedCores = Math.max(1, cores || 1);
  const r = await execAsync("ps -Ao pid,pcpu,rss,comm", { timeout: 3000 });
  if (!r.ok || !r.stdout) return null;
  const pidMetrics = new Map();
  const procs = [];
  let procCount = 0;
  let totalProcCpuPct = 0;
  for (const line of r.stdout.split(/\r?\n/).slice(1)) {
    const m = line.trim().match(/^(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = parseInt(m[1], 10);
    const cpuPct = Math.min(resolvedCores * 100, Number((parseFloat(m[2]) || 0).toFixed(1)));
    const rssKB = parseInt(m[3], 10) || 0;
    const rssMB = Math.round(rssKB / 1024);
    const cmd = m[4].trim();
    procCount += 1;
    pidMetrics.set(pid, { rssMB, cpu: cpuPct });
    totalProcCpuPct += cpuPct;
    if (!/^(?:ps\s+-Ao|launchctl\s+list|pmset\s+-g)/.test(cmd) && (rssMB > 0 || cpuPct > 0)) {
      const memPct = totalRamMB > 0 ? Number(((rssMB / totalRamMB) * 100).toFixed(1)) : 0;
      procs.push({
        pid,
        cpu: cpuPct,
        mem: memPct,
        rssMB,
        cmd: cmd.length > 90 ? cmd.slice(0, 87) + "..." : cmd,
      });
    }
  }
  procs.sort((a, b) => b.cpu - a.cpu || b.rssMB - a.rssMB);
  return {
    topProcesses: procs.slice(0, 10),
    pidMetrics,
    procCount,
    orphanTermuxApiCount: 0,
    termuxRssMB: 0,
    workloadPct: Math.min(100, Math.round(totalProcCpuPct / resolvedCores)),
  };
}

function serviceNameToSystemdUnit(name) {
  if (name === "pocket-cloud-agent") return "pocket-cloud-agent.service";
  if (name.startsWith("pocket-cloud-")) return `${name}.service`;
  return `pocket-cloud-${name}.service`;
}

function systemdUnitToServiceName(unitFile) {
  const base = unitFile.replace(/\.service$/, "");
  if (base === "pocket-cloud-agent") return "pocket-cloud-agent";
  if (base.startsWith("pocket-cloud-")) return base.slice("pocket-cloud-".length);
  return base;
}

function resolveSystemdUnitFile(name) {
  const unitDir = path.join(HOME, ".config", "systemd", "user");
  const prefixed = serviceNameToSystemdUnit(name);
  if (fs.existsSync(path.join(unitDir, prefixed))) return prefixed;
  const direct = `${name}.service`;
  if (fs.existsSync(path.join(unitDir, direct))) return direct;
  return prefixed;
}

function launchdLabelToServiceName(label) {
  if (label === "com.pocketcloud.agent") return "pocket-cloud-agent";
  if (label.startsWith("com.pocketcloud.")) return label.slice("com.pocketcloud.".length);
  return label;
}

function serviceNameToLaunchdLabel(name) {
  if (name === "pocket-cloud-agent") return "com.pocketcloud.agent";
  if (name.startsWith("pocket-cloud-")) return `com.pocketcloud.${name.slice("pocket-cloud-".length)}`;
  if (name.startsWith("com.pocketcloud.")) return name;
  return `com.pocketcloud.${name}`;
}

async function listLaunchdUserServices(procSnap) {
  const agentDir = path.join(HOME, "Library", "LaunchAgents");
  let files = [];
  try {
    files = fs.readdirSync(agentDir).filter((f) => /^com\.pocketcloud\..*\.plist$/.test(f));
  } catch {
    return [];
  }
  if (!files.length) return [];

  const listRes = await execAsync("launchctl list", { timeout: 3000 });
  const labelState = new Map();
  if (listRes.ok && listRes.stdout) {
    for (const line of listRes.stdout.split(/\r?\n/).slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const pidVal = /^\d+$/.test(parts[0]) ? parseInt(parts[0], 10) : null;
      const statusStr = parts[1];
      const label = parts.slice(2).join(" ");
      labelState.set(label, { pid: pidVal, status: statusStr });
    }
  }

  const services = [];
  for (const plistFile of files) {
    const label = plistFile.replace(/\.plist$/, "");
    const name = launchdLabelToServiceName(label);
    const info = labelState.get(label);
    const pid = info && info.pid ? info.pid : null;
    const active = Boolean(pid);
    const svc = {
      name,
      state: active ? "run" : "down",
      pid,
      enabled: Boolean(info),
      detail: active ? `running (pid ${pid})` : info ? `loaded/status=${info.status}` : "unloaded",
    };
    if (pid && procSnap && procSnap.pidMetrics && procSnap.pidMetrics.has(pid)) {
      const pm = procSnap.pidMetrics.get(pid);
      svc.rssMB = pm.rssMB;
      svc.cpu = pm.cpu;
    }
    services.push(svc);
  }
  return services;
}

async function listSystemdUserServices(procSnap) {
  const unitDir = path.join(HOME, ".config", "systemd", "user");
  const fileSet = new Set();
  try {
    for (const f of fs.readdirSync(unitDir)) {
      if (/^pocket-cloud-.*\.service$/.test(f)) fileSet.add(f);
    }
  } catch {
    return [];
  }
  try {
    const localApps = appsProxy.loadLocalApps(CLUSTER_DIR);
    for (const appName of Object.keys(localApps || {})) {
      const unitFile = resolveSystemdUnitFile(appName);
      if (unitFile && NAME_RE.test(unitFile) && fs.existsSync(path.join(unitDir, unitFile))) {
        fileSet.add(unitFile);
      }
    }
  } catch {}
  const files = Array.from(fileSet);
  if (!files.length) return [];

  const unitArgs = files
    .filter((f) => NAME_RE.test(f))
    .map((f) => `"${f}"`)
    .join(" ");
  if (!unitArgs) return [];

  const r = await execAsync(
    `systemctl --user show ${unitArgs} --property=Id,ActiveState,SubState,MainPID,UnitFileState --no-pager`,
    { timeout: 4000 }
  );
  const propsById = new Map();
  if (r.ok && r.stdout) {
    for (const block of r.stdout.split(/\r?\n\r?\n+/)) {
      const props = {};
      for (const line of block.split(/\r?\n/)) {
        const eq = line.indexOf("=");
        if (eq > 0) props[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
      }
      if (props.Id) propsById.set(props.Id, props);
    }
  }

  const services = [];
  for (const unitFile of files) {
    const name = systemdUnitToServiceName(unitFile);
    const props = propsById.get(unitFile) || {};
    const active = props.ActiveState === "active";
    const pidVal = parseInt(props.MainPID || "0", 10);
    const pid = active && pidVal > 0 ? pidVal : null;
    const enabled = props.UnitFileState === "enabled" || props.UnitFileState === "static";
    const svc = {
      name,
      state: active ? "run" : "down",
      pid,
      enabled,
      detail: `${props.ActiveState || "unknown"}/${props.SubState || "dead"}${pid ? ` (pid ${pid})` : ""}`,
    };
    if (pid && procSnap && procSnap.pidMetrics && procSnap.pidMetrics.has(pid)) {
      const pm = procSnap.pidMetrics.get(pid);
      svc.rssMB = pm.rssMB;
      svc.cpu = pm.cpu;
    }
    services.push(svc);
  }
  return services;
}

let cachedIsContainer = null;

function detectLinuxContainer() {
  if (cachedIsContainer !== null) return cachedIsContainer;
  try {
    execFileSync("systemd-detect-virt", ["--container"], { stdio: "pipe", timeout: 1500 });
    cachedIsContainer = true;
  } catch {
    cachedIsContainer = false;
  }
  return cachedIsContainer;
}

function readJsonOptional(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readLinuxWatchdogTelemetry() {
  if (IS_TERMUX || PLATFORM !== "linux") return null;
  const tier1 = readJsonOptional(path.join(CLUSTER_DIR, "watchdog-state.json"));
  const tier2 = readJsonOptional("/run/pocket-cloud-watchdog/status.json");
  const tier2Installed =
    fs.existsSync("/etc/systemd/system/pocket-cloud-net-watchdog.timer") || Boolean(tier2 && tier2.installed);
  return {
    tier1,
    tier2,
    tier2Installed,
    isContainer: detectLinuxContainer(),
  };
}

async function pollTelemetry() {
  const now = Date.now();
  const net = getNetworkSummary();
  const mem = parseMemInfo();
  const cpuCores = Math.max(1, getCpuSummary().cores || 1);
  const procStatPct = !IS_TERMUX ? readProcStatPct() : null;

  const [bridgeRes, btRes, diskRes, svRes] = await Promise.allSettled([
    BRIDGE_ENABLED ? fetchBridgeJson("/info", 2000) : Promise.resolve(null),
    BRIDGE_ENABLED ? fetchBridgeJson("/bt/peers", 2000) : Promise.resolve(null),
    readDiskStats(),
    IS_TERMUX && SVDIR ? execAsync(`sv status "${SVDIR}"/*`, { timeout: 3000 }) : Promise.resolve(null),
    !IS_TERMUX ? dockerApps.pollDockerContainers(false) : Promise.resolve([]),
  ]);

  if (BRIDGE_ENABLED && bridgeRes.status === "fulfilled" && bridgeRes.value && bridgeRes.value.ok && bridgeRes.value.data) {
    const b = bridgeRes.value.data;
    cachedTelemetry.bridge = { available: true, ...b };
    if (b.sensors && typeof b.sensors === "object") {
      cachedTelemetry.sensors = b.sensors;
    }
    if (b.battery && typeof b.battery.level === "number") {
      const pluggedBool = Boolean(b.battery.plugged);
      cachedTelemetry.battery = {
        percentage: b.battery.level,
        level: b.battery.level,
        temperature: b.battery.temperatureC,
        plugged: pluggedBool ? "PLUGGED" : "UNPLUGGED",
        status: b.battery.level >= 100 ? "FULL" : pluggedBool ? "CHARGING" : "DISCHARGING",
        source: "bridge",
      };
    }
  } else {
    cachedTelemetry.bridge = BRIDGE_ENABLED ? { available: false } : { available: false, reason: "not-android" };
    if (IS_TERMUX) {
      if (!batteryFallbackInFlight && now - lastBatteryFallbackMs >= 60000) {
        batteryFallbackInFlight = true;
        lastBatteryFallbackMs = now;
        execAsync("termux-battery-status", { timeout: 4000 })
          .then((r) => {
            if (r.ok && r.stdout.trim()) {
              try {
                cachedTelemetry.battery = { ...JSON.parse(r.stdout), source: "termux-api" };
              } catch {}
            }
          })
          .finally(() => {
            batteryFallbackInFlight = false;
          });
      }
    } else if (PLATFORM === "macos") {
      const macBat = await readMacosBattery();
      if (macBat) cachedTelemetry.battery = macBat;
    } else {
      const linuxBat = readLinuxBattery();
      if (linuxBat) cachedTelemetry.battery = linuxBat;
    }
  }

  if (BRIDGE_ENABLED && btRes.status === "fulfilled" && btRes.value && btRes.value.ok && btRes.value.data && Array.isArray(btRes.value.data.peers)) {
    cachedTelemetry.btPeers = btRes.value.data.peers;
  } else if (!cachedTelemetry.bridge.available) {
    cachedTelemetry.btPeers = [];
  }

  if (diskRes.status === "fulfilled" && diskRes.value) {
    cachedTelemetry.disk = diskRes.value;
  }

  // Zero-fork Wi-Fi IP keepalive; refresh SSID/RSSI via termux-wifi-connectioninfo at most every 10 minutes on Termux
  if (net.lanIp && net.lanIp !== "unknown") {
    cachedTelemetry.wifi = { ...(cachedTelemetry.wifi || {}), ip: net.lanIp };
  }
  if (IS_TERMUX && !wifiPollInFlight && now - lastWifiPollMs >= 600000) {
    wifiPollInFlight = true;
    lastWifiPollMs = now;
    execAsync("termux-wifi-connectioninfo", { timeout: 4000 })
      .then((r) => {
        if (r.ok && r.stdout.trim()) {
          try {
            cachedTelemetry.wifi = JSON.parse(r.stdout);
          } catch {}
        }
      })
      .finally(() => {
        wifiPollInFlight = false;
      });
  }

  let procSnap = scanProcMetrics(cpuCores, mem.totalMB);
  if (!procSnap && PLATFORM === "macos") {
    procSnap = await scanMacosProcMetrics(cpuCores, mem.totalMB);
  }
  if (procSnap) {
    cachedTelemetry.topProcesses = procSnap.topProcesses;
    cachedTelemetry.procCount = procSnap.procCount;
    cachedTelemetry.orphanTermuxApiCount = procSnap.orphanTermuxApiCount;
    cachedTelemetry.termuxRssMB = procSnap.termuxRssMB;
    cachedTelemetry.workloadPct = typeof procStatPct === "number" ? procStatPct : procSnap.workloadPct;
  } else if (typeof procStatPct === "number") {
    cachedTelemetry.workloadPct = procStatPct;
  }

  if (IS_TERMUX && svRes.status === "fulfilled" && svRes.value && svRes.value.stdout && svRes.value.stdout.trim()) {
    cachedTelemetry.services = svRes.value.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const svc = parseSvLine(line);
        if (svc.state === "run" && svc.pid && procSnap && procSnap.pidMetrics.has(svc.pid)) {
          const pm = procSnap.pidMetrics.get(svc.pid);
          svc.rssMB = pm.rssMB;
          svc.cpu = pm.cpu;
        }
        return svc;
      });
  } else if (!IS_TERMUX && SERVICE_MANAGER === "systemd-user") {
    cachedTelemetry.services = await listSystemdUserServices(procSnap);
  } else if (!IS_TERMUX && SERVICE_MANAGER === "launchd-user") {
    cachedTelemetry.services = await listLaunchdUserServices(procSnap);
  }

  if (!IS_TERMUX && PLATFORM === "linux") {
    cachedTelemetry.watchdog = readLinuxWatchdogTelemetry();
  }

  detectCapabilities(false);
  scanReclaimable(false);
}

pollTelemetry();
setTimeout(() => {
  pollTelemetry().catch(() => {});
}, 2000);
setInterval(pollTelemetry, 10000);

async function resolveEnergySnapshot(hints = {}) {
  const localSnap = energyMonitor.getSnapshot(hints);
  if (localSnap && localSnap.current) return localSnap;

  const nowMs = Date.now();
  if (cachedPeerEnergy.data && nowMs - cachedPeerEnergy.fetchedAtMs < 15000) {
    return {
      ...cachedPeerEnergy.data,
      ...hints,
    };
  }

  const haState = readHaState();
  const peersList = buildMergedPeerList().filter((p) => p.nodeId && p.nodeId !== NODE_ID);
  const leaderId = haState && haState.leaderNodeId ? haState.leaderNodeId : null;
  const ordered = leaderId
    ? [...peersList.filter((p) => p.nodeId === leaderId), ...peersList.filter((p) => p.nodeId !== leaderId)]
    : peersList;

  for (const peer of ordered) {
    if (peer.platform && peer.platform !== "android") continue;
    const r = await fetchPeer(peer, "GET", "/api/energy", null, { timeoutMs: 2500 }).catch(() => null);
    if (r && r.ok && r.data && r.data.current) {
      cachedPeerEnergy = { data: r.data, fetchedAtMs: nowMs };
      return {
        ...r.data,
        ...hints,
      };
    }
  }
  return localSnap;
}

function buildStatus() {
  const osUptimeSec = Math.floor(os.uptime());
  const bootTimeApprox = new Date(Date.now() - osUptimeSec * 1000).toISOString();
  const net = getNetworkSummary();
  const haState = readHaState();
  const activeList = [];
  for (const j of jobs.values()) {
    if (j.status === "running") {
      activeList.push({ jobId: j.jobId, command: j.command, startedAt: j.startedAt });
    }
  }

  const rawMem = parseMemInfo();
  const termuxRssMB = cachedTelemetry.termuxRssMB || 0;
  const mem = {
    ...rawMem,
    termuxRssMB,
    androidOtherMB: Math.max(0, rawMem.usedMB - termuxRssMB),
  };
  const disk = cachedTelemetry.disk;
  const battery = cachedTelemetry.battery;
  const reclaimable = cachedTelemetry.reclaimable;
  const orphanTermuxApiCount = cachedTelemetry.orphanTermuxApiCount || 0;
  const healthAlerts = computeHealthAlerts({
    mem,
    disk,
    battery,
    orphanTermuxApiCount,
    reclaimable,
    platform: PLATFORM,
  });

  const capInfo = detectCapabilities(false);

  return {
    status: "online",
    clusterName: CLUSTER_NAME,
    nodeId: NODE_ID,
    version: VERSION,
    platform: PLATFORM,
    osModel: OS_MODEL,
    serviceManager: SERVICE_MANAGER,
    capabilities: capInfo.capabilities,
    agyVersion: capInfo.agyVersion,
    hostname: HOSTNAME,
    haHostname: HA_HOSTNAME,
    ha: haState
      ? {
          isLeader: Boolean(haState.isLeader),
          leaderNodeId: haState.leaderNodeId || null,
          leaderIp: haState.leaderIp || null,
          updatedAt: haState.updatedAt || null,
        }
      : { isLeader: false, leaderNodeId: null, leaderIp: null, updatedAt: null },
    ip: net.lanIp,
    lanIp: net.lanIp,
    tailscaleIp: net.tailscaleIp,
    tailscaleIpv6: net.tailscaleIpv6,
    network: {
      lanIp: net.lanIp,
      subnet: net.subnet,
      tailscaleIp: net.tailscaleIp,
      tetherInterfaces: net.tetherInterfaces || [],
    },
    port: PORT,
    httpsPort: httpsActive ? HTTPS_PORT : null,
    httpsUrl: httpsActive ? `https://${HA_HOSTNAME}:${HTTPS_PORT}` : null,
    bridgePort: BRIDGE_PORT,
    nodeClass: NODE_CLASS,
    powerMode: POWER_MODE,
    isEndpoint: NODE_CLASS === "endpoint",
    roles: ROLES,
    startedAt: STARTED_AT,
    bootTimeApprox,
    osUptimeSec,
    nodeVersion: process.version,
    arch: process.arch,
    cpu: getCpuSummary(),
    mem,
    disk,
    wifi: cachedTelemetry.wifi,
    battery,
    services: cachedTelemetry.services,
    topProcesses: cachedTelemetry.topProcesses,
    procCount: cachedTelemetry.procCount,
    orphanTermuxApiCount,
    reclaimable,
    healthAlerts,
    activeJobs: { count: activeList.length, jobs: activeList },
    recentJobsCount: jobs.size,
    apps: appsProxy.buildLocalAppsStatus(CLUSTER_DIR, cachedTelemetry.services, HOME, dockerApps.getCachedContainers()),
    bridge: cachedTelemetry.bridge,
    sensors: cachedTelemetry.sensors,
    mqttSensors: sensorPublisher.getSummary(),
    btPeerCount: cachedTelemetry.btPeers.length,
    watchdog: cachedTelemetry.watchdog,
    now: new Date().toISOString(),
  };
}

// ---------------- Auth & HTTP Utils ----------------

const SESSION_COOKIE_NAME = "pc_session";
const SESSION_MAX_AGE_SEC = 31536000;
const PAIR_PIN_TTL_MS = 300000;
const PIN_WINDOW_MS = 900000;
const pairingCodes = new Map();
const pairFailByIp = new Map();
const globalPinFailTimes = [];

function timingSafeMatch(a, b) {
  const ha = crypto.createHash("sha256").update(String(a || "")).digest();
  const hb = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function getSessionCookieValue() {
  if (!CLUSTER_TOKEN) return "";
  return crypto.createHmac("sha256", CLUSTER_TOKEN).update("pocket-cloud-session-v1").digest("hex");
}

function buildSessionCookieHeader(val, maxAgeSec) {
  const expires =
    maxAgeSec > 0
      ? new Date(Date.now() + maxAgeSec * 1000).toUTCString()
      : "Thu, 01 Jan 1970 00:00:00 GMT";
  return `${SESSION_COOKIE_NAME}=${val}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}; Expires=${expires}`;
}

function parseCookies(req) {
  const out = {};
  const raw = req && req.headers ? req.headers.cookie : "";
  if (!raw || typeof raw !== "string") return out;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function hashPairCode(code) {
  if (!CLUSTER_TOKEN) return "";
  return crypto.createHmac("sha256", CLUSTER_TOKEN).update(`pair:${String(code)}`).digest("hex");
}

function prunePairingState() {
  const now = Date.now();
  for (const [k, rec] of pairingCodes.entries()) {
    if (!rec || rec.expiresAt <= now) pairingCodes.delete(k);
  }
  for (const [ip, rec] of pairFailByIp.entries()) {
    if (!rec || (rec.resetAt <= now && (rec.lockedUntil || 0) <= now)) pairFailByIp.delete(ip);
  }
  while (globalPinFailTimes.length && globalPinFailTimes[0] + PIN_WINDOW_MS <= now) {
    globalPinFailTimes.shift();
  }
}

function checkPinRateLimit(ip) {
  const now = Date.now();
  const rec = pairFailByIp.get(ip);
  let waitMs = 0;
  if (rec && rec.lockedUntil && rec.lockedUntil > now) {
    waitMs = Math.max(waitMs, rec.lockedUntil - now);
  }
  if (globalPinFailTimes.length >= 25 && globalPinFailTimes[0] + PIN_WINDOW_MS > now) {
    waitMs = Math.max(waitMs, globalPinFailTimes[0] + PIN_WINDOW_MS - now);
  }
  if (waitMs > 0) {
    return { limited: true, waitSec: Math.max(1, Math.ceil(waitMs / 1000)) };
  }
  return { limited: false, waitSec: 0 };
}

function recordPinFailure(ip) {
  const now = Date.now();
  const prev = pairFailByIp.get(ip);
  const count = prev && prev.resetAt > now ? (prev.count || 0) + 1 : 1;
  let lockMs = 0;
  if (count >= 11) lockMs = 900000;
  else if (count >= 8) lockMs = 300000;
  else if (count >= 5) lockMs = 60000;
  const lockedUntil = Math.max((prev && prev.lockedUntil) || 0, lockMs ? now + lockMs : 0);
  pairFailByIp.set(ip, {
    count,
    resetAt: now + PIN_WINDOW_MS,
    lockedUntil,
  });
  globalPinFailTimes.push(now);
}

function clearPinFailures(ip) {
  pairFailByIp.delete(ip);
}

function getClientIp(req) {
  return String((req && req.socket && req.socket.remoteAddress) || "unknown").replace(/^::ffff:/, "");
}

function replicatePairCodeToPeers(codeHash, expiresAt) {
  const peers = buildMergedPeerList().filter((p) => p.nodeId && p.nodeId !== NODE_ID);
  if (!peers.length) return Promise.resolve([]);
  return Promise.allSettled(
    peers.map((peer) => fetchPeer(peer, "POST", "/api/auth/pair/sync", { codeHash, expiresAt }, { auth: true, timeoutMs: 2500 }))
  ).catch(() => []);
}

async function replicateAuthConfigToPeers(payload) {
  const peers = buildMergedPeerList().filter((p) => p.nodeId && p.nodeId !== NODE_ID);
  if (!peers.length) return { ok: 0, total: 0 };
  const results = await Promise.allSettled(
    peers.map((peer) => fetchPeer(peer, "POST", "/api/auth/config/sync", payload, { auth: true, timeoutMs: 2500 }))
  );
  const okCount = results.filter((r) => r.status === "fulfilled" && r.value && r.value.ok).length;
  return { ok: okCount, total: peers.length };
}

async function syncAuthConfigFromPeers() {
  const peers = buildMergedPeerList().filter((p) => p.nodeId && p.nodeId !== NODE_ID);
  if (!peers.length) return;
  const results = await Promise.allSettled(
    peers.map((peer) => fetchPeer(peer, "GET", "/api/auth/config", null, { auth: true, timeoutMs: 2500 }))
  );
  const responding = [];
  for (let i = 0; i < peers.length; i += 1) {
    const r = results[i];
    if (r.status === "fulfilled" && r.value && r.value.ok && r.value.data) {
      responding.push({ peer: peers[i], data: r.value.data });
      if (r.value.data.updatedAt) {
        authStore.mergeFromPeer(r.value.data);
      }
    }
  }
  const localPayload = authStore.getSyncPayload();
  const localTs = localPayload.updatedAt ? Date.parse(localPayload.updatedAt) : 0;
  if (!localTs) return;
  const stalePeers = responding.filter(({ data }) => {
    const peerTs = data.updatedAt ? Date.parse(data.updatedAt) : 0;
    return !Number.isFinite(peerTs) || localTs > peerTs;
  });
  if (stalePeers.length) {
    await Promise.allSettled(
      stalePeers.map(({ peer }) =>
        fetchPeer(peer, "POST", "/api/auth/config/sync", localPayload, { auth: true, timeoutMs: 2500 })
      )
    );
  }
}

function replicateAppDrawerToPeers(snapshot) {
  const peers = buildMergedPeerList().filter((p) => p.nodeId && p.nodeId !== NODE_ID);
  if (!peers.length) return Promise.resolve([]);
  return Promise.allSettled(
    peers.map((peer) => fetchPeer(peer, "POST", "/api/apps/drawer/sync", snapshot, { auth: true, timeoutMs: 4000 }))
  ).catch(() => []);
}

async function syncAppDrawerFromPeers() {
  const peers = buildMergedPeerList().filter((p) => p.nodeId && p.nodeId !== NODE_ID);
  if (!peers.length) return;
  const results = await Promise.allSettled(
    peers.map((peer) => fetchPeer(peer, "GET", "/api/apps/drawer", null, { timeoutMs: 2500 }))
  );
  const responding = [];
  for (let i = 0; i < peers.length; i += 1) {
    const r = results[i];
    if (r.status === "fulfilled" && r.value && r.value.ok && r.value.data && r.value.data.layout) {
      responding.push({ peer: peers[i], data: r.value.data });
      appDrawerStore.mergeFromPeer(r.value.data);
    }
  }
  const localSnap = appDrawerStore.getSnapshot();
  const localTs = Date.parse(localSnap.updatedAt || "") || 0;
  const stalePeers = responding.filter(({ data }) => {
    const peerTs = Date.parse(data.updatedAt || "") || 0;
    return !Number.isFinite(peerTs) || localTs > peerTs;
  });
  if (stalePeers.length) {
    await Promise.allSettled(
      stalePeers.map(({ peer }) =>
        fetchPeer(peer, "POST", "/api/apps/drawer/sync", localSnap, { auth: true, timeoutMs: 2500 })
      )
    );
  }
}

function hasValidSessionCookie(req) {
  if (!CLUSTER_TOKEN) return false;
  const cookies = parseCookies(req);
  const sessCookie = cookies[SESSION_COOKIE_NAME] || "";
  const expectedCookie = getSessionCookieValue();
  return Boolean(sessCookie && expectedCookie && timingSafeMatch(sessCookie, expectedCookie));
}

function getAuthMethod(req, urlObj) {
  if (!CLUSTER_TOKEN) return null;
  let token = req.headers["x-cluster-token"] || "";
  if (!token && typeof req.headers.authorization === "string") {
    const m = req.headers.authorization.match(/^Bearer\s+(.+)$/i);
    if (m) token = m[1].trim();
  }
  if (token && timingSafeMatch(token, CLUSTER_TOKEN)) return "header";
  if (urlObj) {
    const qTok = urlObj.searchParams.get("token") || "";
    if (qTok && timingSafeMatch(qTok, CLUSTER_TOKEN)) return "query";
  }
  if (hasValidSessionCookie(req)) {
    return "cookie";
  }
  return null;
}

function isAuthorized(req, urlObj) {
  return Boolean(getAuthMethod(req, urlObj));
}

function acceptsGzip(req) {
  const ae = req && req.headers ? String(req.headers["accept-encoding"] || "") : "";
  return /\bgzip\b/i.test(ae);
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const pretty = Boolean(res && res._pcUrl && res._pcUrl.searchParams && res._pcUrl.searchParams.get("pretty") === "1");
  const body = pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
  let outBuf = Buffer.from(body, "utf8");
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  };
  const hasEncoding = Object.keys(headers).some((k) => k.toLowerCase() === "content-encoding");
  if (!hasEncoding && outBuf.length >= 1024 && acceptsGzip(res._pcReq)) {
    outBuf = zlib.gzipSync(outBuf, { level: 3 });
    headers["Content-Encoding"] = "gzip";
    headers.Vary = "Accept-Encoding";
  }
  headers["Content-Length"] = String(outBuf.length);
  res.writeHead(statusCode, headers);
  res.end(res._pcReq && res._pcReq.method === "HEAD" ? undefined : outBuf);
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

function resolveHomePath(relPath) {
  const cleanRel = String(relPath || "").replace(/^\/+/, "");
  const resolved = path.resolve(HOME, cleanRel);
  if (resolved !== HOME && !resolved.startsWith(HOME + path.sep)) {
    throw Object.assign(new Error("Path escapes HOME directory"), { statusCode: 403 });
  }
  return resolved;
}

function assertValidServiceName(name) {
  if (!name || !NAME_RE.test(name)) {
    throw Object.assign(new Error("Invalid service name"), { statusCode: 400 });
  }
}

function sanitizeJob(j) {
  return {
    jobId: j.jobId,
    command: j.command,
    cwd: j.cwd,
    pid: j.pid,
    status: j.status,
    exitCode: j.exitCode,
    signal: j.signal,
    stdout: j.stdout,
    stderr: j.stderr,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
  };
}

function recordJob(job) {
  if (jobs.size >= MAX_JOBS) {
    const oldestKey = jobs.keys().next().value;
    if (oldestKey) jobs.delete(oldestKey);
  }
  jobs.set(job.jobId, job);
}

// ---------------- Federated HA Cluster Helpers ----------------

function buildMergedPeerList() {
  const net = getNetworkSummary();
  const haState = readHaState();
  const map = new Map();

  const upsert = (entry) => {
    const id = String(entry.nodeId || entry.id || "").trim();
    if (!id) return;
    const prev = map.get(id) || {
      nodeId: id,
      hostname: `${id}.local`,
      lanIp: null,
      tailscaleIp: null,
      port: PORT,
      roles: [],
      nodeClass: null,
      powerMode: null,
      haEligible: undefined,
      platform: null,
      osName: null,
      capabilities: [],
      agyVersion: null,
      model: null,
      androidVersion: null,
      prio: 100,
    };
    if (entry.mdnsHost === null || entry.hostname === null) prev.hostname = null;
    else if (entry.hostname || entry.mdnsHost) prev.hostname = entry.hostname || entry.mdnsHost;
    if (entry.lanIp && entry.lanIp !== "unknown") prev.lanIp = entry.lanIp;
    if (entry.tailscaleIp) prev.tailscaleIp = entry.tailscaleIp;
    if (entry.agentPort || entry.port) prev.port = parseInt(entry.agentPort || entry.port, 10) || PORT;
    if (Array.isArray(entry.roles) && entry.roles.length) prev.roles = entry.roles;
    if (entry.nodeClass) prev.nodeClass = entry.nodeClass;
    if (entry.powerMode) prev.powerMode = entry.powerMode;
    if (entry.haEligible !== undefined) prev.haEligible = Boolean(entry.haEligible);
    if (entry.platform) prev.platform = entry.platform;
    if (entry.osName || entry.osModel) prev.osName = entry.osName || entry.osModel;
    if (Array.isArray(entry.capabilities)) prev.capabilities = entry.capabilities;
    if (entry.agyVersion) prev.agyVersion = entry.agyVersion;
    if (entry.model) prev.model = entry.model;
    if (entry.androidVersion) prev.androidVersion = entry.androidVersion;
    if (entry.prio !== undefined) prev.prio = entry.prio;
    map.set(id, prev);
  };

  const selfCap = detectCapabilities(false);
  upsert({
    nodeId: NODE_ID,
    hostname: HOSTNAME,
    lanIp: net.lanIp,
    tailscaleIp: net.tailscaleIp,
    port: PORT,
    roles: ROLES,
    nodeClass: NODE_CLASS,
    powerMode: POWER_MODE,
    platform: PLATFORM,
    osName: OS_MODEL,
    capabilities: selfCap.capabilities,
    agyVersion: selfCap.agyVersion,
    model: (cachedTelemetry.bridge && cachedTelemetry.bridge.model) || OS_MODEL,
    androidVersion: cachedTelemetry.bridge && cachedTelemetry.bridge.androidRelease,
    prio: HA_PRIORITY,
  });

  for (const p of readSeedPeers()) upsert(p);
  if (haState && Array.isArray(haState.peers)) {
    for (const p of haState.peers) {
      const pid = String(p.nodeId || p.id || "").trim();
      if (!pid) continue;
      if (!p.alive && !map.has(pid)) {
        const dupIp = Array.from(map.values()).some(
          (ex) => (p.lanIp && ex.lanIp === p.lanIp) || (p.tailscaleIp && ex.tailscaleIp === p.tailscaleIp)
        );
        if (dupIp) continue;
      }
      upsert(p);
    }
  }

  // Merge BT-discovered peers only when not already represented by IP or prefix
  for (const bt of cachedTelemetry.btPeers || []) {
    const btId = String(bt.nodeId || "").trim();
    let matched = null;
    for (const existing of map.values()) {
      if (
        (btId && (existing.nodeId.toLowerCase() === btId.toLowerCase() || (btId.length >= 14 && existing.nodeId.toLowerCase().startsWith(btId.toLowerCase())))) ||
        (bt.lanIp && existing.lanIp === bt.lanIp) ||
        (bt.tailscaleIp && existing.tailscaleIp === bt.tailscaleIp)
      ) {
        matched = existing;
        break;
      }
    }
    if (matched) {
      if (!matched.lanIp && bt.lanIp) matched.lanIp = bt.lanIp;
      if (!matched.tailscaleIp && bt.tailscaleIp) matched.tailscaleIp = bt.tailscaleIp;
      matched.btAddress = bt.address;
    } else if (btId) {
      upsert({
        nodeId: btId,
        hostname: `${btId}.local`,
        lanIp: bt.lanIp || null,
        tailscaleIp: bt.tailscaleIp || null,
        port: PORT,
      });
    }
  }

  return Array.from(map.values());
}

const peerProbeState = new Map();

function recordPeerProbeResult(nodeId, ok, errorMsg = null) {
  if (!nodeId) return;
  const now = Date.now();
  if (ok) {
    peerProbeState.set(nodeId, { failCount: 0, nextProbeAtMs: 0, lastError: null, lastOkMs: now });
    return;
  }
  const prev = peerProbeState.get(nodeId) || { failCount: 0, nextProbeAtMs: 0, lastError: null, lastOkMs: 0 };
  const failCount = (prev.failCount || 0) + 1;
  const backoffMs = failCount <= 1 ? 0 : failCount === 2 ? 20000 : failCount === 3 ? 60000 : 120000;
  peerProbeState.set(nodeId, {
    failCount,
    nextProbeAtMs: now + backoffMs,
    lastError: errorMsg || prev.lastError || "Offline",
    lastOkMs: prev.lastOkMs || 0,
  });
}

async function fetchPeer(peer, method, apiPath, body = null, opts = {}) {
  const port = peer.port || PORT;
  const timeoutMs = opts.timeoutMs || 2500;
  const isProbe = Boolean(opts.statusProbe);
  if (isProbe && peer && peer.nodeId) {
    const st = peerProbeState.get(peer.nodeId);
    if (st && st.failCount >= 2 && Date.now() < st.nextProbeAtMs) {
      return {
        ok: false,
        status: 504,
        via: null,
        relayNode: null,
        error: st.lastError || "Offline (backoff)",
        cachedOffline: true,
      };
    }
  }
  const net = getNetworkSummary();
  const candidates = orderPeerHosts(peer, net.lanIp, {
    skipMdnsWhenSameNet: isProbe,
    selfHasTailscale: Boolean(net.tailscaleIp),
  });

  const errors = [];
  for (const host of candidates) {
    try {
      const headers = { ...(opts.headers || {}) };
      if (opts.auth && CLUSTER_TOKEN) headers["X-Cluster-Token"] = CLUSTER_TOKEN;
      let payload;
      if (body !== undefined && body !== null && method !== "GET" && method !== "HEAD") {
        headers["Content-Type"] = "application/json";
        payload = typeof body === "string" ? body : JSON.stringify(body);
      }
      const res = await fetch(`http://${host}:${port}${apiPath}`, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let data = text;
      try {
        data = JSON.parse(text);
      } catch {}
      if (isProbe && peer && peer.nodeId && res.ok) {
        recordPeerProbeResult(peer.nodeId, true);
      }
      return { ok: res.ok, status: res.status, via: host, relayNode: null, data };
    } catch (err) {
      errors.push(`${host}: ${err.message}`);
    }
  }

  if (opts.btFallback !== false && cachedTelemetry.bridge && cachedTelemetry.bridge.available) {
    try {
      const headers = { "Content-Type": "application/json" };
      if (CLUSTER_TOKEN) headers["X-Cluster-Token"] = CLUSTER_TOKEN;
      const relayRes = await fetch(`${BRIDGE_URL}/bt/relay`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          target: peer.btAddress || peer.nodeId || peer.lanIp,
          method,
          path: apiPath,
          body,
        }),
        signal: AbortSignal.timeout(Math.max(timeoutMs, 12000)),
      });
      const relayJson = await relayRes.json().catch(() => null);
      if (relayRes.ok && relayJson && typeof relayJson.statusCode === "number") {
        let inner = relayJson.body;
        try {
          inner = JSON.parse(relayJson.body);
        } catch {}
        if (isProbe && peer && peer.nodeId && relayJson.statusCode >= 200 && relayJson.statusCode < 400) {
          recordPeerProbeResult(peer.nodeId, true);
        }
        return {
          ok: relayJson.statusCode >= 200 && relayJson.statusCode < 400,
          status: relayJson.statusCode,
          via: "bluetooth",
          relayNode: NODE_ID,
          data: inner,
        };
      }
    } catch (err) {
      errors.push(`bt: ${err.message}`);
    }
  }

  const errJoined = errors.join("; ");
  if (isProbe && peer && peer.nodeId) {
    recordPeerProbeResult(peer.nodeId, false, errJoined);
  }
  return { ok: false, status: 504, via: null, relayNode: null, error: errJoined };
}

async function handleHaBeacon(res) {
  const net = getNetworkSummary();
  const haState = readHaState();
  const seedIdSet = new Set(
    readSeedPeers().map((p) => String(p.id || p.nodeId || "").trim()).filter(Boolean)
  );
  const aliveHaIds = new Set(
    ((haState && Array.isArray(haState.peers) && haState.peers) || [])
      .filter((p) => p && p.alive === true)
      .map((p) => String(p.nodeId || p.id || "").trim())
      .filter(Boolean)
  );
  const peers = buildMergedPeerList()
    .filter((p) => p.nodeId !== NODE_ID && (seedIdSet.has(p.nodeId) || aliveHaIds.has(p.nodeId)))
    .map((p) => ({
      nodeId: p.nodeId,
      hostname: p.hostname,
      lanIp: p.lanIp,
      tailscaleIp: p.tailscaleIp,
      port: p.port,
      prio: p.prio,
    }));

  const haUpdatedMs = haState && haState.updatedAt ? Date.parse(haState.updatedAt) : NaN;
  const mdnsFresh = Number.isFinite(haUpdatedMs) && Date.now() - haUpdatedMs < 20000;
  const configuredEligible =
    HA_ELIGIBLE_ENV === "1"
      ? PORT === 8080
      : HA_ELIGIBLE_ENV === "0"
        ? false
        : Boolean(IS_TERMUX && PORT === 8080);

  return sendJson(res, 200, {
    ok: true,
    nodeId: NODE_ID,
    hostname: HOSTNAME,
    platform: PLATFORM,
    haEligible: configuredEligible && mdnsFresh,
    mdnsFresh,
    lanIp: net.lanIp,
    tailscaleIp: net.tailscaleIp,
    port: PORT,
    prio: HA_PRIORITY,
    version: VERSION,
    haHostname: HA_HOSTNAME,
    isLeader: haState ? Boolean(haState.isLeader) : false,
    leaderNodeId: haState ? haState.leaderNodeId : null,
    knownPeers: peers,
  });
}

let cachedOwnHosts = null;
let lastOwnHostsMs = 0;

function getOwnHosts() {
  const now = Date.now();
  if (cachedOwnHosts && now - lastOwnHostsMs < 5000) {
    return cachedOwnHosts;
  }
  const net = getNetworkSummary();
  const hosts = new Set([
    "localhost",
    "127.0.0.1",
    "[::1]",
    HOSTNAME.toLowerCase(),
    HA_HOSTNAME.toLowerCase(),
  ]);
  if (net.lanIp && net.lanIp !== "unknown") hosts.add(net.lanIp.toLowerCase());
  if (net.tailscaleIp) hosts.add(net.tailscaleIp.toLowerCase());
  for (const p of buildMergedPeerList()) {
    if (p.hostname) hosts.add(String(p.hostname).toLowerCase());
    if (p.nodeId) hosts.add(`${String(p.nodeId).toLowerCase()}.local`);
    if (p.lanIp && p.lanIp !== "unknown") hosts.add(String(p.lanIp).toLowerCase());
    if (p.tailscaleIp) hosts.add(String(p.tailscaleIp).toLowerCase());
  }
  cachedOwnHosts = hosts;
  lastOwnHostsMs = now;
  return hosts;
}

function getCurrentClusterApps() {
  if (Array.isArray(cachedClusterApps) && cachedClusterApps.length) {
    return cachedClusterApps;
  }
  const diskCluster = readJsonFileSafe(path.join(CLUSTER_DIR, "cluster-apps.json"), null);
  const localApps = appsProxy.buildLocalAppsStatus(CLUSTER_DIR, cachedTelemetry.services, HOME, dockerApps.getCachedContainers());
  if (diskCluster && Array.isArray(diskCluster.apps) && diskCluster.apps.length) {
    const byName = new Map();
    for (const a of diskCluster.apps) {
      if (a && a.name) byName.set(a.name, a);
    }
    for (const la of localApps) {
      byName.set(la.name, { ...byName.get(la.name), ...la, instances: [{ nodeId: NODE_ID, online: true, state: la.state }] });
    }
    return Array.from(byName.values());
  }
  return localApps.map((la) => ({ ...la, instances: [{ nodeId: NODE_ID, online: true, state: la.state }] }));
}

async function computeClusterOverviewData() {
  const haState = readHaState();
  const peers = buildMergedPeerList();
  const selfStatus = buildStatus();

  const rawNodeEntries = await Promise.all(
    peers.map(async (peer) => {
      if (peer.nodeId === NODE_ID) {
        const selfNodeClass = peer.nodeClass || NODE_CLASS;
        const selfPowerMode = peer.powerMode || POWER_MODE;
        const selfIsEndpoint = isUserEndpoint({ nodeClass: selfNodeClass, roles: ROLES });
        return {
          nodeId: NODE_ID,
          online: true,
          via: "local",
          relayNode: null,
          isLeader: Boolean(haState && haState.leaderNodeId === NODE_ID),
          ...selfStatus,
          nodeClass: selfNodeClass,
          powerMode: selfPowerMode,
          isEndpoint: selfIsEndpoint,
          presence: getNodePresence({ online: true, nodeClass: selfNodeClass, roles: ROLES }).state,
        };
      }

      const r = await fetchPeer(peer, "GET", "/api/status", null, {
        timeoutMs: 1200,
        statusProbe: true,
        btFallback: false,
      });
      if (r.ok && r.data && typeof r.data === "object") {
        const d = r.data;
        const resolvedRoles =
          peer.nodeClass === "endpoint"
            ? peer.roles || d.roles || []
            : Array.isArray(d.roles) && d.roles.length
              ? d.roles
              : peer.roles || [];
        // Preserve authoritative endpoint classification from peers.json when an online peer runs an older agent
        const resolvedNodeClass =
          peer.nodeClass === "endpoint"
            ? "endpoint"
            : d.nodeClass || peer.nodeClass || getNodeClass({ roles: resolvedRoles });
        const resolvedPowerMode =
          peer.nodeClass === "endpoint"
            ? peer.powerMode || d.powerMode || "battery-mobile"
            : d.powerMode || peer.powerMode || getPowerMode({ nodeClass: resolvedNodeClass, roles: resolvedRoles });
        const resolvedIsEndpoint = isUserEndpoint({ nodeClass: resolvedNodeClass, roles: resolvedRoles });
        return {
          nodeId: d.nodeId || peer.nodeId,
          online: true,
          via: r.via,
          relayNode: r.relayNode,
          isLeader: Boolean(haState && haState.leaderNodeId === (d.nodeId || peer.nodeId)),
          ...d,
          roles: resolvedRoles,
          nodeClass: resolvedNodeClass,
          powerMode: resolvedPowerMode,
          isEndpoint: resolvedIsEndpoint,
          presence: getNodePresence({ online: true, nodeClass: resolvedNodeClass, roles: resolvedRoles }).state,
        };
      }

      const offlineNodeClass = peer.nodeClass || getNodeClass({ roles: peer.roles || [] });
      const offlinePowerMode = peer.powerMode || getPowerMode({ nodeClass: offlineNodeClass, roles: peer.roles || [] });
      const offlineIsEndpoint = isUserEndpoint({ nodeClass: offlineNodeClass, roles: peer.roles || [] });
      return {
        nodeId: peer.nodeId,
        online: false,
        via: null,
        relayNode: null,
        isLeader: false,
        hostname: peer.hostname,
        lanIp: peer.lanIp,
        tailscaleIp: peer.tailscaleIp,
        port: peer.port,
        roles: peer.roles || [],
        nodeClass: offlineNodeClass,
        powerMode: offlinePowerMode,
        isEndpoint: offlineIsEndpoint,
        presence: getNodePresence({ online: false, nodeClass: offlineNodeClass, roles: peer.roles || [] }).state,
        platform: peer.platform || "android",
        osModel: peer.osName || peer.model || null,
        capabilities: Array.isArray(peer.capabilities) ? peer.capabilities : [],
        agyVersion: peer.agyVersion || null,
        bridge: { model: peer.model, androidRelease: peer.androidVersion, available: false },
        apps: [],
        services: [],
        topProcesses: [],
        activeJobs: { count: 0, jobs: [] },
        error: offlineIsEndpoint ? "Asleep (battery-saving user endpoint)" : r.error || `HTTP ${r.status}`,
      };
    })
  );

  const deduped = new Map();
  for (const entry of rawNodeEntries) {
    const key = String(entry.nodeId || "").trim();
    if (!key) continue;
    const prev = deduped.get(key);
    if (
      !prev ||
      (entry.online && !prev.online) ||
      (entry.online === prev.online && entry.via === "local" && prev.via !== "local")
    ) {
      deduped.set(key, entry);
    }
  }
  const nodeEntries = Array.from(deduped.values());

  nodeEntries.sort((a, b) => {
    const aEp = Boolean(a.isEndpoint);
    const bEp = Boolean(b.isEndpoint);
    if (aEp !== bEp) return aEp ? 1 : -1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    return String(a.nodeId).localeCompare(String(b.nodeId));
  });

  const summary = {
    totalNodes: nodeEntries.length,
    onlineNodes: 0,
    offlineNodes: 0,
    workerNodes: 0,
    onlineWorkerNodes: 0,
    endpointNodes: 0,
    activeEndpoints: 0,
    asleepNodes: 0,
    totalCores: 0,
    totalRamMB: 0,
    availRamMB: 0,
    totalDiskMB: 0,
    availDiskMB: 0,
    lowestBatteryPct: null,
    maxTempC: null,
    totalRunningServices: 0,
    totalActiveJobs: 0,
    btMeshPeers: 0,
    totalOrphans: 0,
    totalReclaimableMB: 0,
    alertCount: 0,
    totalApps: 0,
    runningApps: 0,
    dockerContainers: 0,
    runningDockerContainers: 0,
    powerWatts: null,
    voltageV: null,
    energyKwh: null,
  };

  for (const n of nodeEntries) {
    if (n.isEndpoint) {
      summary.endpointNodes += 1;
      if (n.online) summary.activeEndpoints += 1;
      else summary.asleepNodes += 1;
    } else {
      summary.workerNodes += 1;
      if (n.online) summary.onlineWorkerNodes += 1;
      else summary.offlineNodes += 1;
    }
    if (!n.online) {
      continue;
    }
    summary.onlineNodes += 1;
    summary.totalCores += (n.cpu && n.cpu.cores) || 0;
    summary.totalRamMB += (n.mem && n.mem.totalMB) || 0;
    summary.availRamMB += (n.mem && (n.mem.availableMB ?? n.mem.freeMB)) || 0;
    summary.totalDiskMB += (n.disk && n.disk.totalMB) || 0;
    summary.availDiskMB += (n.disk && n.disk.availMB) || 0;
    if (n.battery && typeof n.battery.percentage === "number") {
      summary.lowestBatteryPct =
        summary.lowestBatteryPct === null ? n.battery.percentage : Math.min(summary.lowestBatteryPct, n.battery.percentage);
    }
    if (n.battery && typeof n.battery.temperature === "number") {
      summary.maxTempC =
        summary.maxTempC === null ? n.battery.temperature : Math.max(summary.maxTempC, n.battery.temperature);
    }
    summary.totalRunningServices += Array.isArray(n.services)
      ? n.services.filter((s) => s.state === "run").length
      : 0;
    summary.totalActiveJobs += (n.activeJobs && n.activeJobs.count) || 0;
    summary.btMeshPeers += n.btPeerCount || 0;
    summary.totalOrphans += n.orphanTermuxApiCount || 0;
    summary.totalReclaimableMB += (n.reclaimable && n.reclaimable.totalReclaimableMB) || 0;
    summary.alertCount += Array.isArray(n.healthAlerts) ? n.healthAlerts.length : 0;
  }

  const apps = appsProxy.aggregateClusterApps({
    nodeEntries,
    haHostname: HA_HOSTNAME,
    agentPort: PORT,
    clusterDir: CLUSTER_DIR,
  });
  cachedClusterApps = apps;

  const nonSystemApps = apps.filter((a) => !a.system);
  const dockerOnlyApps = nonSystemApps.filter((a) => a.runtime === "docker");
  summary.totalApps = nonSystemApps.length;
  summary.runningApps = nonSystemApps.filter((a) => a.healthyInstances > 0).length;
  summary.dockerContainers = dockerOnlyApps.length;
  summary.runningDockerContainers = dockerOnlyApps.filter((a) => a.healthyInstances > 0).length;

  const energy = await resolveEnergySnapshot({
    totalCores: summary.totalCores,
    onlineNodes: summary.onlineNodes,
  });
  if (energy && energy.current) {
    summary.powerWatts = energy.current.power;
    summary.voltageV = energy.current.voltage;
    summary.energyKwh = energy.current.energy;
  }

  const subnetCounts = new Map();
  const subnetNodes = new Map();
  for (const n of nodeEntries) {
    const netObj = n.network || {};
    const sub = netObj.subnet || subnet24(n.lanIp);
    const tethers = Array.isArray(netObj.tetherInterfaces) ? netObj.tetherInterfaces : [];
    n.subnet = sub || null;
    n.tetherInterfaces = tethers;
    n.usbTetherActive = tethers.some((t) => t.kind === "usb");
    n.btTetherActive = tethers.some((t) => t.kind === "bluetooth");
    if (n.online && sub) {
      subnetCounts.set(sub, (subnetCounts.get(sub) || 0) + 1);
      if (!subnetNodes.has(sub)) subnetNodes.set(sub, []);
      subnetNodes.get(sub).push(n.nodeId);
    }
  }
  let homeSubnet = null;
  let bestCount = 0;
  for (const [sub, cnt] of subnetCounts.entries()) {
    if (cnt > bestCount || (cnt === bestCount && sub.startsWith("192.168."))) {
      bestCount = cnt;
      homeSubnet = sub;
    }
  }
  summary.homeSubnet = homeSubnet;
  const configuredLocalSubnets = getConfiguredLocalSubnets();
  summary.roamingNodes = 0;
  summary.tetheredNodes = 0;
  for (const n of nodeEntries) {
    n.isRoaming = Boolean(n.online && homeSubnet && n.subnet && n.subnet !== homeSubnet && !configuredLocalSubnets.has(n.subnet));
    if (n.isRoaming) summary.roamingNodes += 1;
    if (n.online && (n.usbTetherActive || n.btTetherActive)) summary.tetheredNodes += 1;
  }
  const subnets = Array.from(subnetNodes.entries()).map(([subnet, ids]) => ({
    subnet,
    count: ids.length,
    isHome: subnet === homeSubnet,
    nodes: ids,
  }));

  return {
    clusterName: CLUSTER_NAME,
    haHostname: HA_HOSTNAME,
    servedBy: NODE_ID,
    ha: haState
      ? {
          isLeader: Boolean(haState.isLeader),
          leaderNodeId: haState.leaderNodeId,
          leaderIp: haState.leaderIp,
          subnet: haState.subnet || subnet24(haState.selfLanIp),
          updatedAt: haState.updatedAt,
        }
      : { isLeader: false, leaderNodeId: null, leaderIp: null, subnet: null, updatedAt: null },
    summary,
    subnets,
    nodes: nodeEntries,
    apps,
    energy,
    now: new Date().toISOString(),
  };
}

const OVERVIEW_FRESH_MS = 6000;
const OVERVIEW_STALE_MS = 180000;
let cachedOverview = null;
let cachedOverviewAtMs = 0;
let overviewInFlight = null;
let lastOverviewServedMs = 0;

function getClusterOverview({ force = false, markServed = false } = {}) {
  const now = Date.now();
  if (markServed) lastOverviewServedMs = now;
  const age = now - cachedOverviewAtMs;
  if (!force && cachedOverview && age < OVERVIEW_FRESH_MS) {
    return Promise.resolve(cachedOverview);
  }
  const triggerRefresh = () => {
    if (!overviewInFlight) {
      overviewInFlight = computeClusterOverviewData()
        .then((data) => {
          cachedOverview = data;
          cachedOverviewAtMs = Date.now();
          return data;
        })
        .finally(() => {
          overviewInFlight = null;
        });
    }
    return overviewInFlight;
  };
  if (!force && cachedOverview && age < OVERVIEW_STALE_MS) {
    triggerRefresh().catch(() => {});
    return Promise.resolve(cachedOverview);
  }
  return triggerRefresh();
}

async function computeTravelSnapshot() {
  const ov = await getClusterOverview({ force: false, markServed: true });
  const singletonNames = new Set(["node-red", "zigbee2mqtt", "mosquitto"]);
  const travelNodes = [];
  let recommendedGrabNode = null;
  let bestGrabScore = -Infinity;

  for (const n of ov.nodes || []) {
    const isAndroid = (n.platform || ((n.nodeId || "").startsWith("android-") ? "android" : "linux")) === "android";
    const isEndpoint = Boolean(n.isEndpoint || isUserEndpoint(n));
    const activeSingletons = (n.services || [])
      .filter((s) => s && s.state === "run" && singletonNames.has(s.name))
      .map((s) => s.name);
    const hasTailscale = Boolean(n.tailscaleIp);
    const travelReady = Boolean(isAndroid && !isEndpoint && n.online && hasTailscale && activeSingletons.length === 0);
    if (travelReady) {
      const batt = n.battery && typeof n.battery.percentage === "number" ? n.battery.percentage : 80;
      const ram = (n.mem && (n.mem.availableMB ?? n.mem.freeMB)) || 0;
      const disk = (n.disk && n.disk.availMB) || 0;
      const score = batt + ram / 100 + disk / 1000;
      if (score > bestGrabScore) {
        bestGrabScore = score;
        recommendedGrabNode = n.nodeId;
      }
    }
    travelNodes.push({
      nodeId: n.nodeId,
      platform: n.platform || (isAndroid ? "android" : "linux"),
      online: Boolean(n.online),
      isRoaming: Boolean(n.isRoaming),
      usbTetherActive: Boolean(n.usbTetherActive),
      btTetherActive: Boolean(n.btTetherActive),
      subnet: n.subnet || null,
      lanIp: n.lanIp || null,
      tailscaleIp: n.tailscaleIp || null,
      tetherInterfaces: n.tetherInterfaces || [],
      battery: n.battery || null,
      activeSingletons,
      travelReady,
      accessUrls: {
        haUrl: `http://${HA_HOSTNAME}:${PORT}/`,
        tailscaleUrl: n.tailscaleIp ? `http://${n.tailscaleIp}:${PORT}/` : null,
        lanUrl: n.lanIp && n.lanIp !== "unknown" ? `http://${n.lanIp}:${PORT}/` : null,
      },
    });
  }

  return {
    ok: true,
    clusterName: ov.clusterName,
    haHostname: ov.haHostname,
    servedBy: ov.servedBy,
    homeSubnet: (ov.summary && ov.summary.homeSubnet) || null,
    roamingNodes: (ov.summary && ov.summary.roamingNodes) || 0,
    tetheredNodes: (ov.summary && ov.summary.tetheredNodes) || 0,
    recommendedGrabNode,
    subnets: ov.subnets || [],
    nodes: travelNodes,
    now: ov.now,
  };
}

async function handleClusterOverview(res, force = false) {
  const data = await getClusterOverview({ force, markServed: true });
  return sendJson(res, 200, data);
}

setTimeout(() => {
  getClusterOverview({ force: true }).catch(() => {});
}, 2500);
setInterval(() => {
  if (overviewInFlight) return;
  const now = Date.now();
  const ha = readHaState();
  const isHaLeader = Boolean(ha && ha.isLeader);
  const isControlHost = agyCore.isAvailable() || ROLES.includes("web") || ROLES.includes("controller");
  const activelyServed = now - lastOverviewServedMs < 120000;
  const age = now - cachedOverviewAtMs;
  if (isHaLeader || activelyServed || !cachedOverview || (isControlHost && age >= 30000) || age >= 90000) {
    getClusterOverview({ force: true }).catch(() => {});
  }
}, 15000);
setTimeout(() => {
  syncAuthConfigFromPeers().catch(() => {});
  syncAppDrawerFromPeers().catch(() => {});
}, 4000);
setInterval(() => {
  syncAuthConfigFromPeers().catch(() => {});
  syncAppDrawerFromPeers().catch(() => {});
}, 300000);

async function handleClusterNodeDetails(res, targetId, urlObj) {
  const localOnly = urlObj.searchParams.get("localOnly") === "1";
  if (targetId === NODE_ID || localOnly) {
    let bootLog = "";
    try {
      const bootFile = path.join(HOME, "logs", "boot.log");
      if (fs.existsSync(bootFile)) {
        bootLog = fs.readFileSync(bootFile, "utf8").trim().split(/\r?\n/).slice(-10).join("\n");
      }
    } catch {}
    const recentJobs = Array.from(jobs.values()).slice(-10).reverse().map(sanitizeJob);
    return sendJson(res, 200, {
      ok: true,
      nodeId: NODE_ID,
      online: true,
      via: "local",
      status: buildStatus(),
      topProcesses: cachedTelemetry.topProcesses,
      recentJobs,
      btPeers: cachedTelemetry.btPeers,
      bootLog,
    });
  }

  const peers = buildMergedPeerList();
  const peer = peers.find((p) => p.nodeId === targetId);
  if (!peer) {
    return sendJson(res, 404, { ok: false, error: `Node '${targetId}' not found` });
  }

  const r = await fetchPeer(
    peer,
    "GET",
    `/api/cluster/nodes/${encodeURIComponent(targetId)}/details?localOnly=1`,
    null,
    { timeoutMs: 4500 }
  );
  if (r.ok && r.data && typeof r.data === "object") {
    return sendJson(res, 200, { ...r.data, via: r.via, relayNode: r.relayNode });
  }
  const offNodeClass = peer.nodeClass || getNodeClass({ roles: peer.roles || [] });
  const offPowerMode = peer.powerMode || getPowerMode({ nodeClass: offNodeClass, roles: peer.roles || [] });
  const offIsEndpoint = isUserEndpoint({ nodeClass: offNodeClass, roles: peer.roles || [] });
  return sendJson(res, 200, {
    ok: false,
    nodeId: targetId,
    online: false,
    nodeClass: offNodeClass,
    powerMode: offPowerMode,
    isEndpoint: offIsEndpoint,
    presence: getNodePresence({ online: false, nodeClass: offNodeClass, roles: peer.roles || [] }).state,
    peer,
    error: offIsEndpoint ? "Asleep (battery-saving user endpoint)" : r.error || `HTTP ${r.status}`,
  });
}

async function handleClusterNodeProxy(req, res, targetId) {
  const body = await readJsonBody(req);
  const method = String(body.method || "GET").toUpperCase();
  const targetPath = String(body.path || "");
  if (!targetPath.startsWith("/api/") || /^\/api\/cluster\/nodes\/[^/]+\/proxy/.test(targetPath)) {
    return sendJson(res, 400, { error: "Proxy path must start with /api/ and not recurse" });
  }

  if (targetId === NODE_ID) {
    const up = await fetch(`http://127.0.0.1:${PORT}${targetPath}`, {
      method,
      headers: {
        "X-Cluster-Token": CLUSTER_TOKEN,
        "Content-Type": "application/json",
      },
      body: method !== "GET" && method !== "HEAD" && body.body !== undefined ? JSON.stringify(body.body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    const text = await up.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {}
    return sendJson(res, up.status, { ok: up.ok, status: up.status, via: "local", data });
  }

  const peer = buildMergedPeerList().find((p) => p.nodeId === targetId);
  if (!peer) return sendJson(res, 404, { error: `Node '${targetId}' not found` });

  const r = await fetchPeer(peer, method, targetPath, body.body ?? null, { auth: true, timeoutMs: 30000 });
  return sendJson(res, r.status || (r.ok ? 200 : 502), r);
}

async function handleClusterBroadcast(req, res) {
  const body = await readJsonBody(req);
  if (!body.command || typeof body.command !== "string") {
    return sendJson(res, 400, { error: "Missing command string" });
  }
  const timeoutMs = Math.min(Math.max(parseInt(body.timeoutMs || "30000", 10) || 30000, 1000), 120000);
  const peers = buildMergedPeerList();

  const results = await Promise.all(
    peers.map(async (peer) => {
      if (peer.nodeId === NODE_ID) {
        const up = await fetch(`http://127.0.0.1:${PORT}/api/exec`, {
          method: "POST",
          headers: {
            "X-Cluster-Token": CLUSTER_TOKEN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ command: body.command, timeoutMs }),
          signal: AbortSignal.timeout(timeoutMs + 4000),
        });
        const data = await up.json().catch(() => ({}));
        return { nodeId: NODE_ID, ok: up.ok && data.exitCode === 0, via: "local", ...data };
      }
      const r = await fetchPeer(
        peer,
        "POST",
        "/api/exec",
        { command: body.command, timeoutMs },
        { auth: true, timeoutMs: timeoutMs + 4000 }
      );
      if (r.ok && r.data && typeof r.data === "object") {
        return { nodeId: peer.nodeId, ok: r.data.exitCode === 0, via: r.via, ...r.data };
      }
      return { nodeId: peer.nodeId, ok: false, error: r.error || `HTTP ${r.status}` };
    })
  );

  return sendJson(res, 200, { total: results.length, results });
}

// ---------------- Standard Node Route Handlers ----------------

async function handleExec(req, res) {
  const body = await readJsonBody(req);
  const command = body.command;
  if (!command || typeof command !== "string") {
    return sendJson(res, 400, { error: "Missing command string" });
  }

  const cwd = body.cwd ? resolveHomePath(body.cwd) : HOME;
  const timeoutMs = Math.min(Math.max(parseInt(body.timeoutMs || "60000", 10) || 60000, 500), 600000);
  const env = buildTermuxEnv(body.env);
  const jobId = crypto.randomBytes(8).toString("hex");
  const startedAt = new Date().toISOString();

  const child = spawn(getShellBin(), ["-lc", command], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const job = {
    jobId,
    command,
    cwd,
    pid: child.pid || null,
    status: "running",
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    startedAt,
    finishedAt: null,
    _proc: child,
  };
  recordJob(job);

  const MAX_OUT = 1024 * 1024;
  child.stdout.on("data", (d) => {
    if (job.stdout.length < MAX_OUT) job.stdout += d.toString("utf8");
  });
  child.stderr.on("data", (d) => {
    if (job.stderr.length < MAX_OUT) job.stderr += d.toString("utf8");
  });

  const timer = setTimeout(() => {
    job.status = "timeout";
    try {
      child.kill("SIGTERM");
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 2000);
    } catch {}
  }, timeoutMs);

  const donePromise = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      job.exitCode = code;
      job.signal = signal;
      if (job.status !== "timeout" && job.status !== "killed") {
        job.status = code === 0 ? "completed" : "failed";
      }
      job.finishedAt = new Date().toISOString();
      job._proc = null;
      resolve();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      job.status = "failed";
      job.stderr += `\n${err.message}`;
      job.exitCode = 1;
      job.finishedAt = new Date().toISOString();
      job._proc = null;
      resolve();
    });
  });

  if (body.async) {
    return sendJson(res, 202, sanitizeJob(job));
  }

  await donePromise;
  return sendJson(res, 200, sanitizeJob(job));
}

async function handleServicesList(res) {
  await pollTelemetry();
  return sendJson(res, 200, { svdir: SVDIR, services: cachedTelemetry.services });
}

async function handleServiceAction(req, res, name, action) {
  assertValidServiceName(name);
  const body = await readJsonBody(req).catch(() => ({}));
  if (
    (name === "sshd" || name === "pocket-cloud-agent" || name === "watchdog" || name === "pocket-cloud-watchdog") &&
    (action === "stop" || action === "disable") &&
    body.force !== true
  ) {
    return sendJson(res, 400, { error: `Refusing to stop/disable ${name} without { force: true }` });
  }

  if (!IS_TERMUX && SERVICE_MANAGER === "systemd-user") {
    const unitFile = resolveSystemdUnitFile(name);
    const unitPath = path.join(HOME, ".config", "systemd", "user", unitFile);
    if (!fs.existsSync(unitPath)) {
      return sendJson(res, 404, { error: `Service '${name}' not found` });
    }
    const mapAction = {
      start: `systemctl --user start "${unitFile}"`,
      stop: `systemctl --user stop "${unitFile}"`,
      restart: `systemctl --user restart "${unitFile}"`,
      enable: `systemctl --user enable --now "${unitFile}"`,
      disable: `systemctl --user disable --now "${unitFile}"`,
      status: `systemctl --user status "${unitFile}" --no-pager`,
    };
    const cmd = mapAction[action];
    if (!cmd) return sendJson(res, 400, { error: `Unsupported action '${action}'` });
    const result = await execAsync(cmd, { timeout: 10000 });
    await new Promise((r) => setTimeout(r, 300));
    await pollTelemetry();
    const svc = cachedTelemetry.services.find((s) => s.name === name) || null;
    return sendJson(res, result.ok ? 200 : 500, {
      ok: result.ok,
      action,
      service: svc,
      stdout: result.stdout.trim(),
      stderr: result.stderr.trim(),
    });
  }

  if (!IS_TERMUX && SERVICE_MANAGER === "launchd-user") {
    const label = serviceNameToLaunchdLabel(name);
    const plistPath = path.join(HOME, "Library", "LaunchAgents", `${label}.plist`);
    if (!fs.existsSync(plistPath)) {
      return sendJson(res, 404, { error: `Service '${name}' not found` });
    }
    const mapAction = {
      start: `launchctl load -w "${plistPath}" >/dev/null 2>&1 || true; launchctl start "${label}"`,
      stop: `launchctl stop "${label}" >/dev/null 2>&1 || true; launchctl unload "${plistPath}"`,
      restart: `launchctl unload "${plistPath}" >/dev/null 2>&1 || true; launchctl load -w "${plistPath}"`,
      enable: `launchctl load -w "${plistPath}"`,
      disable: `launchctl unload -w "${plistPath}"`,
      status: `launchctl list "${label}"`,
    };
    const cmd = mapAction[action];
    if (!cmd) return sendJson(res, 400, { error: `Unsupported action '${action}'` });
    const result = await execAsync(cmd, { timeout: 10000 });
    await new Promise((r) => setTimeout(r, 400));
    await pollTelemetry();
    const svc = cachedTelemetry.services.find((s) => s.name === name) || null;
    return sendJson(res, result.ok ? 200 : 500, {
      ok: result.ok,
      action,
      service: svc,
      stdout: result.stdout.trim(),
      stderr: result.stderr.trim(),
    });
  }

  const svcDir = path.join(SVDIR, name);
  if (!fs.existsSync(svcDir)) {
    return sendJson(res, 404, { error: `Service '${name}' not found` });
  }

  let result;
  const downFile = path.join(svcDir, "down");
  if (action === "start") {
    result = await execAsync(`sv up "${svcDir}"`);
  } else if (action === "stop") {
    result = await execAsync(`sv down "${svcDir}"`);
  } else if (action === "restart") {
    result = await execAsync(`sv restart "${svcDir}"`);
  } else if (action === "enable") {
    try {
      if (fs.existsSync(downFile)) fs.unlinkSync(downFile);
    } catch {}
    result = await execAsync(`sv up "${svcDir}"`);
  } else if (action === "disable") {
    fs.writeFileSync(downFile, "");
    result = await execAsync(`sv down "${svcDir}"`);
  } else if (action === "status") {
    result = await execAsync(`sv status "${svcDir}"`);
  } else {
    return sendJson(res, 400, { error: `Unsupported action '${action}'` });
  }

  await new Promise((r) => setTimeout(r, 300));
  const statusRes = await execAsync(`sv status "${svcDir}"`);
  const parsed = statusRes.stdout.trim() ? parseSvLine(statusRes.stdout.trim()) : null;
  await pollTelemetry();
  return sendJson(res, result.ok ? 200 : 500, {
    ok: result.ok,
    action,
    service: parsed,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
  });
}

function xmlEscape(val) {
  return String(val || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function createLaunchdService({ name, command, workdir, envFile, enable = true }) {
  assertValidServiceName(name);
  const label = serviceNameToLaunchdLabel(name);
  const agentDir = path.join(HOME, "Library", "LaunchAgents");
  const plistPath = path.join(agentDir, `${label}.plist`);
  const runScriptPath = path.join(CLUSTER_DIR, `run-app-${name}.sh`);
  const resolvedWorkdir = workdir || path.join(HOME, "apps", name);
  const logPath = path.join(LOG_ROOT, `${name}.log`);

  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(CLUSTER_DIR, { recursive: true });
  fs.mkdirSync(LOG_ROOT, { recursive: true });
  fs.mkdirSync(resolvedWorkdir, { recursive: true });

  const nodeBinDir = path.dirname(process.execPath);
  const nodePrefix = path.dirname(nodeBinDir) || "/usr/local";
  const envLoad = envFile
    ? `if [ -f "${envFile}" ]; then\n  set -a\n  . "${envFile}"\n  set +a\nfi\n`
    : "";
  const runScript = `#!/usr/bin/env bash
export HOME="${HOME}" PREFIX="\${PREFIX:-${nodePrefix}}"
if [ -f "$HOME/.cluster/node.env" ]; then
  set -a
  . "$HOME/.cluster/node.env"
  set +a
fi
${envLoad}export PATH="${nodeBinDir}:$HOME/.local/bin:/opt/homebrew/bin:/opt/local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" DYLD_FALLBACK_LIBRARY_PATH="/opt/local/lib\${DYLD_FALLBACK_LIBRARY_PATH:+:\$DYLD_FALLBACK_LIBRARY_PATH}"
cd "${resolvedWorkdir}" || exit 1
exec ${command}
`;
  fs.writeFileSync(runScriptPath, runScript, { mode: 0o700 });
  fs.chmodSync(runScriptPath, 0o700);

  const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${xmlEscape(runScriptPath)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(resolvedWorkdir)}</string>
  <key>RunAtLoad</key>
  <${enable ? "true" : "false"}/>
  <key>KeepAlive</key>
  <${enable ? "true" : "false"}/>
  <key>ThrottleInterval</key>
  <integer>3</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
  fs.writeFileSync(plistPath, plistXml, { mode: 0o644 });
  return { label, plistPath, runScriptPath };
}

async function reloadLaunchdService(name) {
  const label = serviceNameToLaunchdLabel(name);
  const plistPath = path.join(HOME, "Library", "LaunchAgents", `${label}.plist`);
  if (!fs.existsSync(plistPath)) return false;
  await execAsync(`launchctl unload "${plistPath}" >/dev/null 2>&1 || true; launchctl load -w "${plistPath}"`, { timeout: 10000 });
  return true;
}

function createSystemdService({ name, command, workdir, envFile, enable = true }) {
  assertValidServiceName(name);
  const unitFile = serviceNameToSystemdUnit(name);
  const unitDir = path.join(HOME, ".config", "systemd", "user");
  const unitPath = path.join(unitDir, unitFile);
  const runScriptPath = path.join(CLUSTER_DIR, `run-app-${name}.sh`);
  const resolvedWorkdir = workdir || path.join(HOME, "apps", name);
  const logPath = path.join(LOG_ROOT, `${name}.log`);

  fs.mkdirSync(unitDir, { recursive: true });
  fs.mkdirSync(CLUSTER_DIR, { recursive: true });
  fs.mkdirSync(LOG_ROOT, { recursive: true });
  fs.mkdirSync(resolvedWorkdir, { recursive: true });

  const nodeBinDir = path.dirname(process.execPath);
  const nodePrefix = path.dirname(nodeBinDir) || "/usr";
  const envLoad = envFile
    ? `if [ -f "${envFile}" ]; then\n  set -a\n  . "${envFile}"\n  set +a\nfi\n`
    : "";
  const runScript = `#!/usr/bin/env bash
export PREFIX="\${PREFIX:-${nodePrefix}}" HOME="${HOME}" PATH="${nodeBinDir}:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" TMPDIR="${TMPDIR}"
if [ -f "$HOME/.cluster/node.env" ]; then
  set -a
  . "$HOME/.cluster/node.env"
  set +a
fi
${envLoad}cd "${resolvedWorkdir}" || exit 1
exec ${command}
`;
  fs.writeFileSync(runScriptPath, runScript, { mode: 0o700 });
  fs.chmodSync(runScriptPath, 0o700);

  const unitContent = `[Unit]
Description=Pocket Cloud App (${name})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${resolvedWorkdir}
ExecStart=/bin/bash ${runScriptPath}
Restart=always
RestartSec=3
StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;
  fs.writeFileSync(unitPath, unitContent, { mode: 0o644 });
  return { unitFile, unitPath, runScriptPath };
}

async function reloadSystemdService(name, enable = true) {
  const unitFile = resolveSystemdUnitFile(name);
  const unitPath = path.join(HOME, ".config", "systemd", "user", unitFile);
  if (!fs.existsSync(unitPath)) return false;
  await execAsync("systemctl --user daemon-reload", { timeout: 10000 });
  if (enable) {
    await execAsync(`systemctl --user enable --now "${unitFile}" && systemctl --user restart "${unitFile}"`, { timeout: 15000 });
  }
  return true;
}

function createRunitService({ name, command, workdir, envFile, enable = true }) {
  assertValidServiceName(name);
  const svcDir = path.join(SVDIR, name);
  const logDir = path.join(svcDir, "log");
  const svLogTarget = path.join(LOG_ROOT, name);
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(svLogTarget, { recursive: true });

  const downFile = path.join(svcDir, "down");
  if (enable) {
    if (fs.existsSync(downFile)) fs.unlinkSync(downFile);
  } else {
    fs.writeFileSync(downFile, "");
  }

  const resolvedWorkdir = workdir || path.join(HOME, "apps", name);
  const envLoad = envFile
    ? `if [ -f "${envFile}" ]; then\n  set -a\n  . "${envFile}"\n  set +a\nfi\n`
    : "";

  const runScript = `#!/data/data/com.termux/files/usr/bin/sh
export PREFIX="${PREFIX}"
export HOME="${HOME}"
export PATH="$PREFIX/bin:$HOME/bin:$PATH"
export TMPDIR="${TMPDIR}"
export SVDIR="${SVDIR}"
if [ -z "\$NODE_OPTIONS" ]; then
  export NODE_OPTIONS="--max-old-space-size=384"
fi
if [ -f "$HOME/.cluster/node.env" ]; then
  set -a
  . "$HOME/.cluster/node.env"
  set +a
fi
${envLoad}exec 2>&1
mkdir -p "${resolvedWorkdir}"
cd "${resolvedWorkdir}" || exit 1
exec ${command}
`;
  const logRunScript = `#!/data/data/com.termux/files/usr/bin/sh
export PREFIX="${PREFIX}"
mkdir -p "${svLogTarget}"
exec "$PREFIX/bin/svlogd" -tt "${svLogTarget}"
`;

  const runPath = path.join(svcDir, "run");
  const logRunPath = path.join(logDir, "run");
  fs.writeFileSync(runPath, runScript, { mode: 0o755 });
  fs.chmodSync(runPath, 0o755);
  fs.writeFileSync(logRunPath, logRunScript, { mode: 0o755 });
  fs.chmodSync(logRunPath, 0o755);
}

async function handleCreateService(req, res) {
  const body = await readJsonBody(req);
  const { name, command, workdir, env, enable = true } = body;
  assertValidServiceName(name);
  if (!command || typeof command !== "string") {
    return sendJson(res, 400, { error: "Missing command string" });
  }
  const appDir = workdir ? resolveHomePath(workdir) : path.join(HOME, "apps", name);
  fs.mkdirSync(appDir, { recursive: true });

  let envFile = path.join(appDir, ".env");
  if (env && typeof env === "object") {
    const lines = Object.entries(env).map(([k, v]) => `${k}=${String(v)}`);
    fs.writeFileSync(envFile, lines.join("\n") + "\n", { mode: 0o600 });
  } else if (!fs.existsSync(envFile)) {
    envFile = null;
  }

  if (SERVICE_MANAGER === "launchd-user") {
    createLaunchdService({ name, command, workdir: appDir, envFile, enable });
    if (enable) await reloadLaunchdService(name);
    await new Promise((r) => setTimeout(r, 1200));
  } else if (SERVICE_MANAGER === "systemd-user") {
    createSystemdService({ name, command, workdir: appDir, envFile, enable });
    await reloadSystemdService(name, enable);
    await new Promise((r) => setTimeout(r, 1200));
  } else {
    createRunitService({ name, command, workdir: appDir, envFile, enable });
    await new Promise((r) => setTimeout(r, 1500));
    if (enable) await execAsync(`sv up "${path.join(SVDIR, name)}"`);
  }
  await pollTelemetry();
  return sendJson(res, 201, { ok: true, name, svdir: SVDIR ? path.join(SVDIR, name) : null, workdir: appDir });
}

async function handleDeleteService(res, name) {
  assertValidServiceName(name);
  if (PROTECTED_SERVICES.has(name)) {
    return sendJson(res, 400, { error: `Cannot delete protected core service '${name}'` });
  }
  if (!IS_TERMUX && SERVICE_MANAGER === "systemd-user") {
    const unitFile = resolveSystemdUnitFile(name);
    const unitPath = path.join(HOME, ".config", "systemd", "user", unitFile);
    const runScriptPath = path.join(CLUSTER_DIR, `run-app-${name}.sh`);
    if (!fs.existsSync(unitPath)) {
      return sendJson(res, 404, { error: `Service '${name}' not found` });
    }
    await execAsync(`systemctl --user disable --now "${unitFile}" >/dev/null 2>&1 || true`, { timeout: 10000 });
    fs.rmSync(unitPath, { force: true });
    fs.rmSync(runScriptPath, { force: true });
    await execAsync("systemctl --user daemon-reload", { timeout: 10000 });
    await pollTelemetry();
    return sendJson(res, 200, { ok: true, deleted: name });
  }
  const svcDir = path.join(SVDIR, name);
  if (!fs.existsSync(svcDir)) {
    return sendJson(res, 404, { error: `Service '${name}' not found` });
  }
  await execAsync(`sv down "${svcDir}"`);
  await new Promise((r) => setTimeout(r, 500));
  fs.rmSync(svcDir, { recursive: true, force: true });
  await pollTelemetry();
  return sendJson(res, 200, { ok: true, deleted: name });
}

function resolveServiceLogFile(name) {
  if (!IS_TERMUX) {
    if (name === "pocket-cloud-agent" || name === "cluster-agent") {
      return path.join(LOG_ROOT, "agent.log");
    }
    const flatLog = path.join(LOG_ROOT, `${name}.log`);
    if (fs.existsSync(flatLog)) return flatLog;
  }
  return path.join(LOG_ROOT, name, "current");
}

function handleServiceLogs(res, name, urlObj) {
  assertValidServiceName(name);
  const lines = Math.min(Math.max(parseInt(urlObj.searchParams.get("lines") || "100", 10) || 100, 1), 2000);
  const logFile = resolveServiceLogFile(name);
  if (!fs.existsSync(logFile)) {
    return sendJson(res, 404, { error: `No log file for '${name}'`, logFile });
  }
  const content = fs.readFileSync(logFile, "utf8");
  const split = content.split(/\r?\n/);
  const tail = split.slice(-lines).join("\n");
  return sendJson(res, 200, { name, logFile, lines: tail });
}

function handleServiceLogsStream(req, res, name) {
  assertValidServiceName(name);
  const logFile = resolveServiceLogFile(name);
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(`event: open\ndata: ${JSON.stringify({ name, logFile })}\n\n`);

  if (!fs.existsSync(logFile)) {
    res.write(`event: error\ndata: ${JSON.stringify({ error: "Log file not found yet" })}\n\n`);
  }

  const child = spawn("tail", ["-n", "50", "-F", logFile], {
    env: buildTermuxEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });

  const sendChunk = (event, data) => {
    for (const line of data.toString("utf8").split(/\r?\n/)) {
      if (line) res.write(`event: ${event}\ndata: ${JSON.stringify(line)}\n\n`);
    }
  };

  child.stdout.on("data", (d) => sendChunk("log", d));
  child.stderr.on("data", (d) => sendChunk("stderr", d));

  const heartbeat = setInterval(() => {
    res.write(": ping\n\n");
  }, 15000);

  req.on("close", () => {
    clearInterval(heartbeat);
    try {
      child.kill("SIGTERM");
    } catch {}
  });
}

const { execFile } = require("child_process");

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        timeout: opts.timeout || 120000,
        maxBuffer: opts.maxBuffer || 2 * 1024 * 1024,
        env: buildTermuxEnv(opts.env),
        cwd: opts.cwd || HOME,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          exitCode: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
          stdout: stdout || "",
          stderr: stderr || "",
        });
      }
    );
  });
}

function parseEnvMap(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
  }
  return out;
}

function writeEnvMap(filePath, envObj) {
  const lines = Object.entries(envObj)
    .filter(([k, v]) => k && v !== undefined && v !== null)
    .map(([k, v]) => `${String(k).trim()}=${String(v)}`);
  fs.writeFileSync(filePath, lines.join("\n") + (lines.length ? "\n" : ""), { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

async function handleDeploy(req, res) {
  const body = await readJsonBody(req);
  const {
    name,
    archiveBase64,
    command,
    port,
    env,
    mergeEnv = false,
    npmInstall,
    pipInstall,
    registerService = true,
    displayName,
    description,
    hostname,
    routePrefix,
    basePath,
    stripPrefix,
    healthPath,
    icon,
    color,
    version,
  } = body;
  assertValidServiceName(name);
  if (!archiveBase64) {
    return sendJson(res, 400, { error: "Missing archiveBase64" });
  }

  const appsRoot = path.join(HOME, "apps");
  const appDir = path.join(appsRoot, name);
  const stagingDir = path.join(appsRoot, `${name}.staging`);
  const prevDir = path.join(appsRoot, `${name}.prev`);
  const tmpTar = path.join(TMPDIR, `deploy-${name}-${Date.now()}.tar.gz`);

  fs.mkdirSync(appsRoot, { recursive: true });
  fs.mkdirSync(TMPDIR, { recursive: true });
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    fs.writeFileSync(tmpTar, Buffer.from(archiveBase64, "base64"));
    const untar = await execAsync(`tar -xzf "${tmpTar}" -C "${stagingDir}"`, { timeout: 60000 });
    if (!untar.ok) {
      return sendJson(res, 400, { error: "Failed to extract tar.gz", detail: untar.stderr });
    }

    const envFile = path.join(stagingDir, ".env");
    const existingEnv = fs.existsSync(path.join(appDir, ".env")) ? parseEnvMap(path.join(appDir, ".env")) : {};
    if (env && typeof env === "object") {
      const base = mergeEnv ? existingEnv : {};
      const merged = port ? { PORT: port, ...base, ...env } : { ...base, ...env };
      writeEnvMap(envFile, merged);
    } else if (fs.existsSync(path.join(appDir, ".env"))) {
      fs.copyFileSync(path.join(appDir, ".env"), envFile);
      fs.chmodSync(envFile, 0o600);
    } else if (port) {
      writeEnvMap(envFile, { PORT: port });
    }

    const logs = [];
    if (npmInstall && fs.existsSync(path.join(stagingDir, "package.json"))) {
      const hasLock = fs.existsSync(path.join(stagingDir, "package-lock.json"));
      const npmCmd = hasLock ? "npm ci --omit=dev --no-audit --no-fund" : "npm install --omit=dev --no-audit --no-fund";
      const npmRes = await execAsync(npmCmd, { cwd: stagingDir, timeout: 180000 });
      logs.push({ step: npmCmd, ok: npmRes.ok, exitCode: npmRes.exitCode, stdout: npmRes.stdout, stderr: npmRes.stderr });
      if (!npmRes.ok) {
        return sendJson(res, 500, { error: "npm install failed", logs });
      }
    }

    if (pipInstall && fs.existsSync(path.join(stagingDir, "requirements.txt"))) {
      const pipRes = await execAsync("python3 -m pip install -r requirements.txt", {
        cwd: stagingDir,
        timeout: 180000,
      });
      logs.push({ step: "pip install", ok: pipRes.ok, exitCode: pipRes.exitCode, stdout: pipRes.stdout, stderr: pipRes.stderr });
      if (!pipRes.ok) {
        return sendJson(res, 500, { error: "pip install failed", logs });
      }
    }

    fs.rmSync(prevDir, { recursive: true, force: true });
    if (fs.existsSync(appDir)) fs.renameSync(appDir, prevDir);
    fs.renameSync(stagingDir, appDir);

    let serviceRegistered = false;
    if (registerService && command) {
      const finalEnv = fs.existsSync(path.join(appDir, ".env")) ? path.join(appDir, ".env") : null;
      if (SERVICE_MANAGER === "launchd-user") {
        createLaunchdService({ name, command, workdir: appDir, envFile: finalEnv, enable: true });
        serviceRegistered = true;
        await reloadLaunchdService(name);
        await new Promise((r) => setTimeout(r, 1200));
      } else if (SERVICE_MANAGER === "systemd-user") {
        createSystemdService({ name, command, workdir: appDir, envFile: finalEnv, enable: true });
        serviceRegistered = true;
        await reloadSystemdService(name, true);
        await new Promise((r) => setTimeout(r, 1200));
      } else {
        createRunitService({ name, command, workdir: appDir, envFile: finalEnv, enable: true });
        serviceRegistered = true;
        await new Promise((r) => setTimeout(r, 1500));
        await execAsync(`sv restart "${path.join(SVDIR, name)}" || sv up "${path.join(SVDIR, name)}"`);
      }
    }

    const appRecord = appsProxy.upsertLocalApp(CLUSTER_DIR, {
      name,
      displayName,
      description,
      port,
      hostname,
      routePrefix,
      basePath,
      stripPrefix,
      healthPath,
      command,
      workdir: appDir,
      icon,
      color,
      version,
    });

    await pollTelemetry();
    computeClusterOverviewData().catch(() => {});
    return sendJson(res, 200, { ok: true, name, appDir, serviceRegistered, app: appRecord, logs });
  } finally {
    fs.rmSync(tmpTar, { force: true });
  }
}

async function handleCreateApp(req, res) {
  const body = await readJsonBody(req, MAX_DEPLOY_BODY_BYTES);
  const {
    name,
    displayName,
    description,
    command,
    workdir,
    port,
    hostname,
    routePrefix,
    basePath,
    stripPrefix,
    healthPath,
    icon,
    color,
    version,
    gitUrl,
    gitRef,
    npmInstall = false,
    env,
    enable = true,
  } = body;
  assertValidServiceName(name);
  if (PROTECTED_SERVICES.has(name) || name === "pocket-cloud") {
    return sendJson(res, 400, { error: `Reserved service/app name '${name}'` });
  }

  const appDir = workdir ? resolveHomePath(workdir) : path.join(HOME, "apps", name);
  const stagingDir = path.join(HOME, "apps", `${name}.staging`);
  const prevDir = path.join(HOME, "apps", `${name}.prev`);
  const logs = [];

  if (gitUrl && typeof gitUrl === "string" && gitUrl.trim()) {
    const cleanUrl = gitUrl.trim();
    if (!/^(https?:\/\/|git@|ssh:\/\/)/.test(cleanUrl)) {
      return sendJson(res, 400, { error: "gitUrl must start with https://, http://, ssh://, or git@" });
    }
    fs.mkdirSync(path.join(HOME, "apps"), { recursive: true });
    fs.rmSync(stagingDir, { recursive: true, force: true });
    const args = ["clone", "--depth", "1"];
    if (gitRef && typeof gitRef === "string" && /^[a-zA-Z0-9._/-]+$/.test(gitRef.trim())) {
      args.push("--branch", gitRef.trim());
    }
    args.push(cleanUrl, stagingDir);
    const cloneRes = await execFileAsync("git", args, { timeout: 180000 });
    logs.push({ step: "git clone", ok: cloneRes.ok, exitCode: cloneRes.exitCode, stdout: cloneRes.stdout, stderr: cloneRes.stderr });
    if (!cloneRes.ok) {
      return sendJson(res, 500, { error: "git clone failed", logs });
    }
    if (npmInstall && fs.existsSync(path.join(stagingDir, "package.json"))) {
      const hasLock = fs.existsSync(path.join(stagingDir, "package-lock.json"));
      const npmCmd = hasLock ? "npm ci --omit=dev --no-audit --no-fund" : "npm install --omit=dev --no-audit --no-fund";
      const npmRes = await execAsync(npmCmd, { cwd: stagingDir, timeout: 180000 });
      logs.push({ step: npmCmd, ok: npmRes.ok, exitCode: npmRes.exitCode, stdout: npmRes.stdout, stderr: npmRes.stderr });
      if (!npmRes.ok) {
        return sendJson(res, 500, { error: "npm install failed", logs });
      }
    }
    fs.rmSync(prevDir, { recursive: true, force: true });
    if (fs.existsSync(appDir)) fs.renameSync(appDir, prevDir);
    fs.renameSync(stagingDir, appDir);
  } else {
    fs.mkdirSync(appDir, { recursive: true });
  }

  let envFile = path.join(appDir, ".env");
  if ((env && typeof env === "object") || port) {
    const merged = { ...(fs.existsSync(envFile) ? parseEnvMap(envFile) : {}) };
    if (port) merged.PORT = String(port);
    if (env && typeof env === "object") {
      for (const [k, v] of Object.entries(env)) {
        if (v !== undefined && v !== null) merged[k] = String(v);
      }
    }
    writeEnvMap(envFile, merged);
  } else if (!fs.existsSync(envFile)) {
    envFile = null;
  }

  const resolvedCmd = String(command || "").trim() || (fs.existsSync(path.join(appDir, "package.json")) ? "npm start" : "");
  if (!resolvedCmd) {
    return sendJson(res, 400, { error: "Missing command (and no package.json found)" });
  }

  if (SERVICE_MANAGER === "launchd-user") {
    createLaunchdService({ name, command: resolvedCmd, workdir: appDir, envFile, enable });
    if (enable) await reloadLaunchdService(name);
    await new Promise((r) => setTimeout(r, 1200));
  } else if (SERVICE_MANAGER === "systemd-user") {
    createSystemdService({ name, command: resolvedCmd, workdir: appDir, envFile, enable });
    await reloadSystemdService(name, enable);
    await new Promise((r) => setTimeout(r, 1200));
  } else {
    createRunitService({ name, command: resolvedCmd, workdir: appDir, envFile, enable });
    await new Promise((r) => setTimeout(r, 1500));
    if (enable) {
      await execAsync(`sv restart "${path.join(SVDIR, name)}" || sv up "${path.join(SVDIR, name)}"`);
    }
  }
  const appRecord = appsProxy.upsertLocalApp(CLUSTER_DIR, {
    name,
    displayName,
    description,
    port,
    hostname,
    routePrefix,
    basePath,
    stripPrefix,
    healthPath,
    command: resolvedCmd,
    workdir: appDir,
    gitUrl: gitUrl || "",
    gitRef: gitRef || "",
    icon,
    color,
    version,
  });
  await pollTelemetry();
  computeClusterOverviewData().catch(() => {});
  return sendJson(res, 201, { ok: true, name, app: appRecord, logs });
}

async function handleRollbackApp(res, name) {
  assertValidServiceName(name);
  if (PROTECTED_SERVICES.has(name) || name === "pocket-cloud") {
    return sendJson(res, 400, { error: `Cannot rollback protected service '${name}'` });
  }
  const appsRoot = path.join(HOME, "apps");
  const appDir = path.join(appsRoot, name);
  const prevDir = path.join(appsRoot, `${name}.prev`);
  const tmpDir = path.join(appsRoot, `${name}.rollback.tmp`);
  if (!fs.existsSync(prevDir)) {
    return sendJson(res, 404, { error: `No previous version backup found for '${name}' (${prevDir})` });
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (fs.existsSync(appDir)) fs.renameSync(appDir, tmpDir);
  fs.renameSync(prevDir, appDir);
  if (fs.existsSync(tmpDir)) fs.renameSync(tmpDir, prevDir);

  if (SERVICE_MANAGER === "launchd-user") {
    await reloadLaunchdService(name);
  } else if (SERVICE_MANAGER === "systemd-user") {
    await reloadSystemdService(name, true);
  } else {
    const svcDir = path.join(SVDIR, name);
    if (fs.existsSync(svcDir)) {
      await execAsync(`sv restart "${svcDir}" || sv up "${svcDir}"`);
    }
  }
  await new Promise((r) => setTimeout(r, 600));
  await pollTelemetry();
  computeClusterOverviewData().catch(() => {});
  const svc = cachedTelemetry.services.find((s) => s.name === name) || null;
  return sendJson(res, 200, { ok: true, name, rolledBack: true, service: svc });
}

async function handleUpdateAppEnv(req, res, name) {
  assertValidServiceName(name);
  const body = await readJsonBody(req);
  const localApps = appsProxy.loadLocalApps(CLUSTER_DIR);
  const meta = localApps[name];
  const appDir = (meta && meta.workdir) || path.join(HOME, "apps", name);
  if (!fs.existsSync(appDir)) {
    return sendJson(res, 404, { error: `App directory not found for '${name}'` });
  }
  const envFile = path.join(appDir, ".env");
  const current = parseEnvMap(envFile);
  if (body.env && typeof body.env === "object") {
    for (const [k, v] of Object.entries(body.env)) {
      const cleanKey = String(k || "").trim();
      if (!cleanKey) continue;
      if (v === null || v === undefined) delete current[cleanKey];
      else current[cleanKey] = String(v);
    }
  }
  writeEnvMap(envFile, current);
  if (body.restart !== false) {
    if (SERVICE_MANAGER === "launchd-user") {
      await reloadLaunchdService(name);
      await new Promise((r) => setTimeout(r, 500));
    } else if (SERVICE_MANAGER === "systemd-user") {
      await reloadSystemdService(name, true);
      await new Promise((r) => setTimeout(r, 500));
    } else {
      const svcDir = path.join(SVDIR, name);
      if (fs.existsSync(svcDir)) {
        await execAsync(`sv restart "${svcDir}"`);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
  await pollTelemetry();
  return sendJson(res, 200, { ok: true, name, envKeys: Object.keys(current), restarted: body.restart !== false });
}

async function handleDeleteApp(req, res, name, urlObj) {
  assertValidServiceName(name);
  if (PROTECTED_SERVICES.has(name) || name === "pocket-cloud") {
    return sendJson(res, 400, { error: `Cannot delete protected service '${name}'` });
  }
  const body = await readJsonBody(req).catch(() => ({}));
  const purgeFiles = body.purgeFiles === true || urlObj.searchParams.get("purgeFiles") === "1";

  if (SERVICE_MANAGER === "launchd-user") {
    const label = serviceNameToLaunchdLabel(name);
    const plistPath = path.join(HOME, "Library", "LaunchAgents", `${label}.plist`);
    const runScriptPath = path.join(CLUSTER_DIR, `run-app-${name}.sh`);
    if (fs.existsSync(plistPath)) {
      await execAsync(`launchctl unload "${plistPath}" >/dev/null 2>&1 || true`);
      fs.rmSync(plistPath, { force: true });
    }
    fs.rmSync(runScriptPath, { force: true });
  } else if (SERVICE_MANAGER === "systemd-user") {
    const unitFile = resolveSystemdUnitFile(name);
    const unitPath = path.join(HOME, ".config", "systemd", "user", unitFile);
    const runScriptPath = path.join(CLUSTER_DIR, `run-app-${name}.sh`);
    if (fs.existsSync(unitPath)) {
      await execAsync(`systemctl --user disable --now "${unitFile}" >/dev/null 2>&1 || true`, { timeout: 10000 });
      fs.rmSync(unitPath, { force: true });
      await execAsync("systemctl --user daemon-reload", { timeout: 10000 });
    }
    fs.rmSync(runScriptPath, { force: true });
  } else {
    const svcDir = path.join(SVDIR, name);
    if (fs.existsSync(svcDir)) {
      await execAsync(`sv down "${svcDir}"`);
      await new Promise((r) => setTimeout(r, 400));
      fs.rmSync(svcDir, { recursive: true, force: true });
    }
  }
  appsProxy.removeLocalApp(CLUSTER_DIR, name);
  if (purgeFiles) {
    fs.rmSync(path.join(HOME, "apps", name), { recursive: true, force: true });
    fs.rmSync(path.join(HOME, "apps", `${name}.prev`), { recursive: true, force: true });
  }
  await pollTelemetry();
  computeClusterOverviewData().catch(() => {});
  return sendJson(res, 200, { ok: true, deleted: name, purgedFiles: purgeFiles });
}

async function handleClusterAppAction(req, res, name, action) {
  assertValidServiceName(name);
  if (!["start", "stop", "restart", "enable", "disable", "rollback", "remove"].includes(action)) {
    return sendJson(res, 400, { error: `Unsupported app action '${action}'` });
  }
  const body = await readJsonBody(req).catch(() => ({}));
  const ov = await computeClusterOverviewData();
  const appEntry = (ov.apps || []).find(
    (a) => !a.system && (a.name === name || (a.runtime === "docker" && a.containerName === name))
  );
  const peers = buildMergedPeerList();

  let targetIds = Array.isArray(body.nodes) && body.nodes.length ? body.nodes : null;
  if (!targetIds && appEntry && Array.isArray(appEntry.instances)) {
    targetIds = appEntry.instances.filter((i) => i.online).map((i) => i.nodeId);
  }
  if (!targetIds || !targetIds.length) {
    return sendJson(res, 404, { error: `No online instances found for app '${name}'` });
  }

  let method = "POST";
  let targetPath = `/api/services/${encodeURIComponent(name)}/${encodeURIComponent(action)}`;
  let payload = {};
  if (appEntry && appEntry.runtime === "docker") {
    if (!["start", "stop", "restart"].includes(action)) {
      return sendJson(res, 400, {
        error: `Action '${action}' is not supported for Docker containers (use start, stop, or restart)`,
      });
    }
    targetPath = `/api/docker/containers/${encodeURIComponent(appEntry.containerName || name)}/${encodeURIComponent(action)}`;
  } else if (action === "rollback") {
    targetPath = `/api/apps/${encodeURIComponent(name)}/rollback`;
  } else if (action === "remove") {
    method = "DELETE";
    targetPath = `/api/apps/${encodeURIComponent(name)}`;
    payload = { purgeFiles: body.purgeFiles === true };
  }

  const results = await Promise.all(
    targetIds.map(async (tid) => {
      if (tid === NODE_ID) {
        const up = await fetch(`http://127.0.0.1:${PORT}${targetPath}`, {
          method,
          headers: { "X-Cluster-Token": CLUSTER_TOKEN, "Content-Type": "application/json" },
          body: method === "POST" || (method === "DELETE" && Object.keys(payload).length) ? JSON.stringify(payload) : undefined,
          signal: AbortSignal.timeout(15000),
        });
        const data = await up.json().catch(() => ({}));
        return { nodeId: NODE_ID, ok: up.ok, via: "local", data };
      }
      const peer = peers.find((p) => p.nodeId === tid);
      if (!peer) return { nodeId: tid, ok: false, error: "Node not found" };
      const r = await fetchPeer(peer, method, targetPath, payload, { auth: true, timeoutMs: 15000 });
      return { nodeId: tid, ok: r.ok, via: r.via, data: r.data, error: r.error };
    })
  );

  await computeClusterOverviewData().catch(() => {});
  return sendJson(res, 200, { ok: results.every((r) => r.ok), name, action, results });
}

async function runLocalCleanup({ includePrevBackups = false } = {}) {
  const beforeDisk = cachedTelemetry.disk || (await readDiskStats()) || {};
  const beforeMem = parseMemInfo();

  const victimPids = [];
  let reapedDbusCount = 0;
  if (IS_TERMUX) {
    try {
      for (const name of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        const pid = parseInt(name, 10);
        if (pid === process.pid) continue;
        try {
          const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+/g, " ").trim();
          let ppid = 0;
          try {
            ppid = parseProcStatPpid(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
          } catch {}
          if (isLeakedTermuxApiProcess(cmd, ppid)) {
            victimPids.push(pid);
          } else if (isLeakedTermuxDbusProcess(cmd, ppid)) {
            victimPids.push(pid);
            reapedDbusCount += 1;
          }
        } catch {}
      }
    } catch {}
  }

  for (const pid of victimPids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  if (victimPids.length > 0) {
    await new Promise((r) => setTimeout(r, 150));
    for (const pid of victimPids) {
      try {
        process.kill(pid, 0);
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }

  let freedBytes = 0;
  const details = {
    npmCacheBytes: 0,
    userCacheBytes: 0,
    tmpFilesRemoved: 0,
    tmpBytes: 0,
    logArchivesRemoved: 0,
    logArchiveBytes: 0,
    stagedApkBytes: 0,
    prevBackupsRemoved: [],
    prevBackupBytes: 0,
  };

  if (IS_TERMUX) {
    for (const [key, dirPath] of [
      ["npmCacheBytes", path.join(HOME, ".npm")],
      ["userCacheBytes", path.join(HOME, ".cache")],
    ]) {
      try {
        if (fs.existsSync(dirPath)) {
          const b = dirSizeBytesSync(dirPath);
          fs.rmSync(dirPath, { recursive: true, force: true });
          details[key] = b;
          freedBytes += b;
        }
      } catch {}
    }
  }

  const staleCutoffMs = Date.now() - 3600 * 1000;
  const tmpCleanDir = IS_TERMUX ? TMPDIR : path.join(CLUSTER_DIR, "tmp");
  try {
    for (const d of fs.readdirSync(tmpCleanDir, { withFileTypes: true })) {
      const isStaleDbusSocket = IS_TERMUX && d.isSocket() && /^dbus-/i.test(d.name);
      if (!isStaleDbusSocket && (!d.isFile() || /^(?:\.s\.|tmux|ssh-|pulse)/i.test(d.name))) continue;
      const full = path.join(tmpCleanDir, d.name);
      try {
        const st = fs.lstatSync(full);
        if ((isStaleDbusSocket && reapedDbusCount > 0) || st.mtimeMs < staleCutoffMs) {
          fs.rmSync(full, { force: true });
          details.tmpFilesRemoved += 1;
          details.tmpBytes += st.size || 0;
          freedBytes += st.size || 0;
        }
      } catch {}
    }
  } catch {}

  if (IS_TERMUX && SVDIR) {
    try {
      for (const svc of fs.readdirSync(SVDIR, { withFileTypes: true })) {
        if (!svc.isDirectory() && !svc.isSymbolicLink()) continue;
        const logDir = path.join(SVDIR, svc.name, "log");
        try {
          for (const f of fs.readdirSync(logDir, { withFileTypes: true })) {
            if (!f.isFile() || !/^@[0-9a-f]+\.[su]$/.test(f.name)) continue;
            const full = path.join(logDir, f.name);
            try {
              const sz = fs.lstatSync(full).size || 0;
              fs.rmSync(full, { force: true });
              details.logArchivesRemoved += 1;
              details.logArchiveBytes += sz;
              freedBytes += sz;
            } catch {}
          }
        } catch {}
      }
    } catch {}
  }

  if (IS_TERMUX) {
    try {
      const apkPath = path.join(HOME, "apps", "ClusterBridge.apk");
      if (fs.existsSync(apkPath)) {
        const sz = fs.lstatSync(apkPath).size || 0;
        fs.rmSync(apkPath, { force: true });
        details.stagedApkBytes = sz;
        freedBytes += sz;
      }
    } catch {}
  }

  if (includePrevBackups) {
    try {
      const appsRoot = path.join(HOME, "apps");
      for (const d of fs.readdirSync(appsRoot, { withFileTypes: true })) {
        if (d.isDirectory() && d.name.endsWith(".prev")) {
          const full = path.join(appsRoot, d.name);
          const sz = dirSizeBytesSync(full);
          fs.rmSync(full, { recursive: true, force: true });
          details.prevBackupsRemoved.push(d.name);
          details.prevBackupBytes += sz;
          freedBytes += sz;
        }
      }
    } catch {}
  }

  lastReclaimableScanMs = 0;
  await pollTelemetry();
  const afterDisk = cachedTelemetry.disk || {};
  const afterMem = parseMemInfo();
  const freedDiskMB = Math.max(0, (afterDisk.availMB || 0) - (beforeDisk.availMB || 0));

  return {
    ok: true,
    nodeId: NODE_ID,
    killedOrphans: victimPids.length,
    remainingOrphans: cachedTelemetry.orphanTermuxApiCount || 0,
    freedBytesMB: Number((freedBytes / 1048576).toFixed(2)),
    freedDiskMB,
    memBeforeAvailMB: beforeMem.availableMB,
    memAfterAvailMB: afterMem.availableMB,
    swapBeforeMB: beforeMem.swapUsedMB,
    swapAfterMB: afterMem.swapUsedMB,
    details,
  };
}

async function handleClusterCleanup(req, res) {
  const body = await readJsonBody(req).catch(() => ({}));
  const includePrevBackups = body.includePrevBackups === true;
  const reqNodeId = body.nodeId && body.nodeId !== "all" ? String(body.nodeId) : null;
  const peers = buildMergedPeerList();

  const targets = reqNodeId ? peers.filter((p) => p.nodeId === reqNodeId) : peers;
  if (reqNodeId && !targets.length) {
    return sendJson(res, 404, { error: `Node '${reqNodeId}' not found` });
  }

  const results = await Promise.all(
    targets.map(async (peer) => {
      if (peer.nodeId === NODE_ID) {
        try {
          const localRes = await runLocalCleanup({ includePrevBackups });
          return { ...localRes, via: "local" };
        } catch (err) {
          return { ok: false, nodeId: NODE_ID, via: "local", error: err.message };
        }
      }
      const r = await fetchPeer(
        peer,
        "POST",
        "/api/system/cleanup",
        { includePrevBackups },
        { auth: true, timeoutMs: 25000 }
      );
      if (r.ok && r.data && typeof r.data === "object") {
        return { ...r.data, via: r.via };
      }
      return { ok: false, nodeId: peer.nodeId, error: r.error || `HTTP ${r.status}` };
    })
  );

  await computeClusterOverviewData().catch(() => {});
  const totalKilledOrphans = results.reduce((a, r) => a + (r.killedOrphans || 0), 0);
  const totalFreedBytesMB = Number(results.reduce((a, r) => a + (r.freedBytesMB || 0), 0).toFixed(2));
  const totalFreedDiskMB = results.reduce((a, r) => a + (r.freedDiskMB || 0), 0);
  return sendJson(res, 200, {
    ok: results.some((r) => r.ok),
    totalKilledOrphans,
    totalFreedBytesMB,
    totalFreedDiskMB,
    results,
  });
}

async function handleClusterDispatch(req, res) {
  const body = await readJsonBody(req);
  if (!body.command || typeof body.command !== "string") {
    return sendJson(res, 400, { error: "Missing command string" });
  }
  const ov = await computeClusterOverviewData();
  const scored = (ov.nodes || [])
    .filter((n) => n.online)
    .map((n) => {
      const availMB = (n.mem && (n.mem.availableMB ?? n.mem.freeMB)) || 0;
      const load1 = (n.cpu && n.cpu.loadAvg && n.cpu.loadAvg[0]) || 0;
      const cores = (n.cpu && n.cpu.cores) || 1;
      const cpuFrac =
        n.cpu && typeof n.cpu.workloadPct === "number" ? n.cpu.workloadPct / 100 : load1 / cores;
      const swapUsedMB = (n.mem && n.mem.swapUsedMB) || 0;
      const orphans = n.orphanTermuxApiCount || 0;
      const temp = n.battery && typeof n.battery.temperature === "number" ? n.battery.temperature : 30;
      const battPct = n.battery && typeof n.battery.percentage === "number" ? n.battery.percentage : 100;
      const plugged = n.battery && n.battery.plugged && n.battery.plugged !== "UNPLUGGED";
      let score = availMB / 100 - cpuFrac * 20 - swapUsedMB / 256 - Math.min(30, orphans * 0.5);
      score += temp >= 45 ? -100 : temp >= 40 ? -35 : 40 - temp;
      if (battPct <= 25) score -= 80;
      else if (battPct <= 45) score -= 40;
      else if (battPct <= 65) score -= 15;
      if (plugged && battPct >= 75) score += 10;
      else if (!plugged && battPct < 75) score -= 15;
      return { node: n, score };
    })
    .sort((a, b) => b.score - a.score);

  if (!scored.length) {
    return sendJson(res, 503, { error: "No online nodes available for dispatch" });
  }

  const chosen = scored[0].node;
  const timeoutMs = Math.min(Math.max(parseInt(body.timeoutMs || "60000", 10) || 60000, 1000), 120000);
  if (chosen.nodeId === NODE_ID) {
    const up = await fetch(`http://127.0.0.1:${PORT}/api/exec`, {
      method: "POST",
      headers: { "X-Cluster-Token": CLUSTER_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ command: body.command, cwd: body.cwd, timeoutMs }),
      signal: AbortSignal.timeout(timeoutMs + 4000),
    });
    const data = await up.json().catch(() => ({}));
    return sendJson(res, up.status, { selectedNode: NODE_ID, score: Number(scored[0].score.toFixed(2)), via: "local", result: data });
  }
  const r = await fetchPeer(
    chosen,
    "POST",
    "/api/exec",
    { command: body.command, cwd: body.cwd, timeoutMs },
    { auth: true, timeoutMs: timeoutMs + 4000 }
  );
  return sendJson(res, r.status || 200, { selectedNode: chosen.nodeId, score: Number(scored[0].score.toFixed(2)), via: r.via, result: r.data });
}

async function handleHardware(req, res, action) {
  const body = await readJsonBody(req).catch(() => ({}));

  if (action === "locate") {
    await execAsync("termux-vibrate -d 400", { timeout: 4000 });
    await execAsync("termux-torch on", { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 350));
    await execAsync("termux-torch off", { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 200));
    await execAsync("termux-torch on", { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 350));
    await execAsync("termux-torch off", { timeout: 3000 });
    if (body.text) {
      const safe = String(body.text).replace(/"/g, '\\"');
      await execAsync(`termux-tts-speak "${safe}"`, { timeout: 10000 });
    }
    return sendJson(res, 200, { ok: true, action: "locate", nodeId: NODE_ID });
  }
  if (action === "torch") {
    const state = body.enabled ? "on" : "off";
    const r = await execAsync(`termux-torch ${state}`, { timeout: 4000 });
    return sendJson(res, r.ok ? 200 : 500, { ok: r.ok, enabled: !!body.enabled, stderr: r.stderr });
  }
  if (action === "vibrate") {
    const ms = Math.min(Math.max(parseInt(body.durationMs || "300", 10) || 300, 50), 5000);
    const r = await execAsync(`termux-vibrate -d ${ms}`, { timeout: 6000 });
    return sendJson(res, r.ok ? 200 : 500, { ok: r.ok, durationMs: ms, stderr: r.stderr });
  }
  if (action === "tts") {
    if (!body.text) return sendJson(res, 400, { error: "Missing text" });
    const safe = String(body.text).replace(/'/g, "'\\''");
    const r = await execAsync(`termux-tts-speak '${safe}'`, { timeout: 15000 });
    return sendJson(res, r.ok ? 200 : 500, { ok: r.ok, stderr: r.stderr });
  }
  if (action === "notification") {
    const title = String(body.title || NODE_ID).replace(/'/g, "'\\''");
    const content = String(body.content || "").replace(/'/g, "'\\''");
    const id = String(body.id || "cluster-note").replace(/[^a-zA-Z0-9_-]/g, "");
    const r = await execAsync(`termux-notification --id '${id}' --title '${title}' --content '${content}'`, { timeout: 6000 });
    return sendJson(res, r.ok ? 200 : 500, { ok: r.ok, stderr: r.stderr });
  }
  if (action === "wifi-scan") {
    const r = await execAsync("termux-wifi-scaninfo", { timeout: 12000 });
    try {
      return sendJson(res, 200, { ok: r.ok, networks: JSON.parse(r.stdout || "[]") });
    } catch {
      return sendJson(res, r.ok ? 200 : 500, { ok: r.ok, raw: r.stdout, stderr: r.stderr });
    }
  }
  if (action === "sensors") {
    const cmd = body.list || !body.sensor
      ? "termux-sensor -l"
      : `termux-sensor -s '${String(body.sensor).replace(/'/g, "'\\''")}' -n ${Math.min(parseInt(body.limit || "1", 10) || 1, 10)}`;
    const r = await execAsync(cmd, { timeout: 10000 });
    try {
      return sendJson(res, 200, { ok: r.ok, data: JSON.parse(r.stdout || "{}") });
    } catch {
      return sendJson(res, r.ok ? 200 : 500, { ok: r.ok, raw: r.stdout, stderr: r.stderr });
    }
  }
  if (action === "camera") {
    const camId = parseInt(body.cameraId ?? "0", 10) || 0;
    const out = path.join(TMPDIR, `snap-${Date.now()}.jpg`);
    try {
      const r = await execAsync(`termux-camera-photo -c ${camId} "${out}"`, { timeout: 15000 });
      if (!r.ok || !fs.existsSync(out)) {
        return sendJson(res, 500, { ok: false, error: "Camera capture failed", stderr: r.stderr });
      }
      const b64 = fs.readFileSync(out).toString("base64");
      return sendJson(res, 200, { ok: true, cameraId: camId, mimeType: "image/jpeg", imageBase64: b64 });
    } finally {
      fs.rmSync(out, { force: true });
    }
  }
  if (action === "wakelock") {
    const cmd = body.enabled === false ? "termux-wake-unlock" : "termux-wake-lock";
    const r = await execAsync(cmd, { timeout: 4000 });
    return sendJson(res, r.ok ? 200 : 500, { ok: r.ok, enabled: body.enabled !== false, stderr: r.stderr });
  }
  if (action === "tailscale") {
    const act = body.action === "disconnect" ? "com.tailscale.ipn.DISCONNECT_VPN" : "com.tailscale.ipn.CONNECT_VPN";
    const r = await execAsync(`am broadcast -n com.tailscale.ipn/.IPNReceiver -a ${act}`, { timeout: 8000 });
    return sendJson(res, r.ok ? 200 : 500, { ok: r.ok, action: act, stdout: r.stdout.trim(), stderr: r.stderr.trim() });
  }

  return sendJson(res, 404, { error: `Unknown hardware action '${action}'` });
}

async function proxyToBridge(req, res, targetPath) {
  let bodyBuf = null;
  if (req.method !== "GET" && req.method !== "HEAD") {
    bodyBuf = await readRawBody(req);
  }
  try {
    const headers = { "X-Cluster-Token": CLUSTER_TOKEN };
    if (req.headers["content-type"]) headers["Content-Type"] = req.headers["content-type"];
    const upstream = await fetch(`${BRIDGE_URL}${targetPath}`, {
      method: req.method,
      headers,
      body: bodyBuf && bodyBuf.length ? bodyBuf : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, {
      "Content-Type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    return res.end(text);
  } catch (err) {
    return sendJson(res, 503, {
      error: "ClusterBridge unavailable",
      bridgeAvailable: false,
      detail: err.message,
    });
  }
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function writeFileAtomic(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, filePath);
}

async function readRepoReadmeGitMeta(repoRoot) {
  if (!repoRoot) return null;
  try {
    const [brRes, shaRes, stRes] = await Promise.all([
      execFileAsync("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: 2500 }),
      execFileAsync("git", ["-C", repoRoot, "rev-parse", "--short", "HEAD"], { timeout: 2500 }),
      execFileAsync("git", ["-C", repoRoot, "status", "--porcelain", "--", "README.md"], { timeout: 2500 }),
    ]);
    if (!brRes.ok && !shaRes.ok) return null;
    return {
      branch: brRes.ok ? brRes.stdout.trim() : null,
      commit: shaRes.ok ? shaRes.stdout.trim() : null,
      dirty: Boolean(stRes.ok && stRes.stdout.trim()),
    };
  } catch {
    return null;
  }
}

function saveReadmeCache({ content, updatedAt = null, sourceNodeId = NODE_ID, git = null }) {
  const clean = String(content || "");
  const sha256 = sha256Text(clean);
  const ts = updatedAt || new Date().toISOString();
  writeFileAtomic(README_CACHE_FILE, clean, 0o600);
  writeFileAtomic(
    README_META_FILE,
    JSON.stringify({ updatedAt: ts, sha256, sourceNodeId, git: git || null }, null, 2) + "\n",
    0o600
  );
  return { sha256, updatedAt: ts };
}

function getBundledReadmeInfo() {
  try {
    if (!fs.existsSync(BUNDLED_README_FILE)) return null;
    const content = fs.readFileSync(BUNDLED_README_FILE, "utf8");
    const st = fs.statSync(BUNDLED_README_FILE);
    return { content, sha256: sha256Text(content), mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

async function readLocalReadmeSnapshot() {
  const bundled = getBundledReadmeInfo();
  const bundledSha256 = bundled ? bundled.sha256 : null;

  if (CLUSTER_REPO_ROOT) {
    const repoReadme = path.join(CLUSTER_REPO_ROOT, "README.md");
    if (fs.existsSync(repoReadme)) {
      const content = fs.readFileSync(repoReadme, "utf8");
      const st = fs.statSync(repoReadme);
      const sha256 = sha256Text(content);
      const git = await readRepoReadmeGitMeta(CLUSTER_REPO_ROOT);
      return {
        ok: true,
        filename: "README.md",
        content,
        sha256,
        bytes: Buffer.byteLength(content, "utf8"),
        lines: content.split(/\r?\n/).length,
        updatedAt: new Date(st.mtimeMs).toISOString(),
        source: "repo",
        sourceNodeId: NODE_ID,
        servedBy: NODE_ID,
        writable: true,
        git,
        bundledSha256,
        inSyncWithBundled: bundledSha256 ? bundledSha256 === sha256 : null,
      };
    }
  }

  let cacheSnap = null;
  try {
    if (fs.existsSync(README_CACHE_FILE)) {
      const content = fs.readFileSync(README_CACHE_FILE, "utf8");
      const st = fs.statSync(README_CACHE_FILE);
      const meta = readJsonFileSafe(README_META_FILE, {}) || {};
      const sha256 = sha256Text(content);
      cacheSnap = {
        mtimeMs: st.mtimeMs,
        doc: {
          ok: true,
          filename: "README.md",
          content,
          sha256,
          bytes: Buffer.byteLength(content, "utf8"),
          lines: content.split(/\r?\n/).length,
          updatedAt: meta.updatedAt || new Date(st.mtimeMs).toISOString(),
          source: "cache",
          sourceNodeId: meta.sourceNodeId || NODE_ID,
          servedBy: NODE_ID,
          writable: false,
          git: meta.git || null,
          bundledSha256,
          inSyncWithBundled: bundledSha256 ? bundledSha256 === sha256 : null,
        },
      };
    }
  } catch {
    cacheSnap = null;
  }

  let bundledSnap = null;
  if (bundled) {
    bundledSnap = {
      mtimeMs: bundled.mtimeMs,
      doc: {
        ok: true,
        filename: "README.md",
        content: bundled.content,
        sha256: bundled.sha256,
        bytes: Buffer.byteLength(bundled.content, "utf8"),
        lines: bundled.content.split(/\r?\n/).length,
        updatedAt: new Date(bundled.mtimeMs).toISOString(),
        source: "bundled",
        sourceNodeId: NODE_ID,
        servedBy: NODE_ID,
        writable: false,
        git: null,
        bundledSha256,
        inSyncWithBundled: true,
      },
    };
  }

  if (cacheSnap && bundledSnap) {
    return bundledSnap.mtimeMs > cacheSnap.mtimeMs ? bundledSnap.doc : cacheSnap.doc;
  }
  if (cacheSnap) return cacheSnap.doc;
  if (bundledSnap) return bundledSnap.doc;
  return null;
}

function findReadmeRepoPeers() {
  const peers = buildMergedPeerList().filter((p) => p.nodeId && p.nodeId !== NODE_ID);
  const score = (p) => {
    const caps = Array.isArray(p.capabilities) ? p.capabilities : [];
    const roles = Array.isArray(p.roles) ? p.roles : [];
    const isAgy = caps.includes("agy") || roles.includes("agy") || roles.includes("workstation");
    const isLinux = (p.platform && p.platform !== "android") || roles.includes("server");
    return (isAgy ? 10 : 0) + (isLinux ? 5 : 0);
  };
  return peers.sort((a, b) => score(b) - score(a));
}

async function resolveReadmeDocument({ localOnly = false } = {}) {
  const localSnap = await readLocalReadmeSnapshot();
  if (localSnap && localSnap.source === "repo") {
    return localSnap;
  }
  if (!localOnly) {
    const bundled = getBundledReadmeInfo();
    const bundledSha256 = bundled ? bundled.sha256 : null;
    for (const peer of findReadmeRepoPeers()) {
      const r = await fetchPeer(peer, "GET", "/api/docs/readme?localOnly=1", null, { timeoutMs: 2500 }).catch(() => null);
      if (r && r.ok && r.data && r.data.source === "repo" && typeof r.data.content === "string") {
        saveReadmeCache({
          content: r.data.content,
          updatedAt: r.data.updatedAt,
          sourceNodeId: r.data.sourceNodeId || peer.nodeId,
          git: r.data.git || null,
        });
        return {
          ...r.data,
          ok: true,
          source: "peer-repo",
          sourceNodeId: r.data.sourceNodeId || peer.nodeId,
          servedBy: NODE_ID,
          writable: true,
          bundledSha256,
          inSyncWithBundled: bundledSha256 ? bundledSha256 === r.data.sha256 : null,
        };
      }
    }
  }
  return localSnap;
}

async function replicateReadmeToPeers({ content, updatedAt, sha256, sourceNodeId, git }) {
  const peers = buildMergedPeerList().filter((p) => p.nodeId && p.nodeId !== NODE_ID);
  if (!peers.length) return [];
  const settled = await Promise.allSettled(
    peers.map((peer) =>
      fetchPeer(
        peer,
        "POST",
        "/api/docs/readme/sync",
        { content, updatedAt, sha256, sourceNodeId, git: git || null },
        { auth: true, timeoutMs: 4000 }
      )
    )
  );
  return peers.map((peer, idx) => {
    const item = settled[idx];
    if (item.status === "fulfilled" && item.value) {
      return {
        nodeId: peer.nodeId,
        ok: Boolean(item.value.ok),
        via: item.value.via || null,
        error: item.value.ok ? null : item.value.error || `HTTP ${item.value.status}`,
      };
    }
    return {
      nodeId: peer.nodeId,
      ok: false,
      via: null,
      error: item.reason ? item.reason.message : "sync failed",
    };
  });
}

let cachedUiBundle = null;

function getUiHtmlBundle() {
  const pubIndex = path.join(__dirname, "public", "index.html");
  const legacyUi = path.join(__dirname, "ui.html");
  const uiPath = fs.existsSync(pubIndex) ? pubIndex : legacyUi;
  const now = Date.now();
  if (cachedUiBundle && cachedUiBundle.uiPath === uiPath && now - cachedUiBundle.checkedAtMs < 2000) {
    return cachedUiBundle;
  }
  try {
    const st = fs.statSync(uiPath);
    const mtimeMs = st.mtimeMs || 0;
    if (cachedUiBundle && cachedUiBundle.uiPath === uiPath && cachedUiBundle.mtimeMs === mtimeMs) {
      cachedUiBundle.checkedAtMs = now;
      return cachedUiBundle;
    }
    const rawBuf = fs.readFileSync(uiPath);
    const gzBuf = zlib.gzipSync(rawBuf, { level: 6 });
    const etag = `"ui-${crypto.createHash("sha1").update(rawBuf).digest("hex").slice(0, 16)}"`;
    cachedUiBundle = { uiPath, rawBuf, gzBuf, etag, mtimeMs, checkedAtMs: now };
    return cachedUiBundle;
  } catch {
    const fallback = Buffer.from(
      `<!doctype html><html><body style="background:#090e1a;color:#e6ecff;font-family:sans-serif;padding:24px"><h1>Pocket Cloud (${NODE_ID})</h1><p>ui.html missing; API is online at /api/cluster/overview</p></body></html>`,
      "utf8"
    );
    return { uiPath, rawBuf: fallback, gzBuf: null, etag: '"ui-fallback"', mtimeMs: 0, checkedAtMs: now };
  }
}

const agentPublicCache = new Map();
const AGENT_PUBLIC_MIME = {
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

function serveAgentPublicAsset(relPath, req, res, opts = {}) {
  const pubRoot = path.resolve(__dirname, "public");
  const clean = String(relPath || "").replace(/^\/+/, "").split("?")[0];
  const target = path.resolve(pubRoot, clean);
  if (!clean || (target !== pubRoot && !target.startsWith(pubRoot + path.sep))) {
    res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ error: "Forbidden" }));
  }
  let st;
  try {
    st = fs.statSync(target);
  } catch {
    st = null;
  }
  if (!st || !st.isFile()) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ error: "Asset not found" }));
  }
  const mtimeMs = st.mtimeMs || 0;
  let entry = agentPublicCache.get(target);
  if (!entry || entry.mtimeMs !== mtimeMs) {
    const rawBuf = fs.readFileSync(target);
    const gzBuf = rawBuf.length >= 1024 ? zlib.gzipSync(rawBuf, { level: 6 }) : null;
    const etag = `"ag-${crypto.createHash("sha1").update(rawBuf).digest("hex").slice(0, 16)}"`;
    entry = { mtimeMs, rawBuf, gzBuf, etag };
    agentPublicCache.set(target, entry);
  }
  const ext = path.extname(target).toLowerCase();
  const headers = {
    "Content-Type": opts.contentType || AGENT_PUBLIC_MIME[ext] || "application/octet-stream",
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    ETag: entry.etag,
    Vary: "Accept-Encoding",
    ...(opts.extraHeaders || {}),
  };
  const inm = String((req.headers && req.headers["if-none-match"]) || "").trim();
  if (inm && (inm === entry.etag || inm === `W/${entry.etag}`)) {
    res.writeHead(304, headers);
    return res.end();
  }
  const useGzip = Boolean(entry.gzBuf && acceptsGzip(req));
  const outBuf = useGzip ? entry.gzBuf : entry.rawBuf;
  if (useGzip) headers["Content-Encoding"] = "gzip";
  headers["Content-Length"] = String(outBuf.length);
  res.writeHead(200, headers);
  return res.end(req.method === "HEAD" ? undefined : outBuf);
}

function resolveAgentSharedUiRoot() {
  const candidates = [
    path.resolve(__dirname, "_shared", "ui-kit"),
    path.resolve(__dirname, "..", "shared", "ui-kit"),
  ];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
    } catch {}
  }
  return null;
}

function serveAgentSharedUiAsset(relPath, req, res) {
  const uiRoot = resolveAgentSharedUiRoot();
  if (!uiRoot) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ error: "Shared UI kit not found" }));
  }
  const clean = String(relPath || "").replace(/^\/+/, "").split("?")[0];
  const target = path.resolve(uiRoot, clean);
  if (!clean || (target !== uiRoot && !target.startsWith(uiRoot + path.sep))) {
    res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ error: "Forbidden" }));
  }
  let st;
  try {
    st = fs.statSync(target);
  } catch {
    st = null;
  }
  if (!st || !st.isFile()) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ error: "Asset not found" }));
  }
  const mtimeMs = st.mtimeMs || 0;
  let entry = agentPublicCache.get(target);
  if (!entry || entry.mtimeMs !== mtimeMs) {
    const rawBuf = fs.readFileSync(target);
    const gzBuf = rawBuf.length >= 1024 ? zlib.gzipSync(rawBuf, { level: 6 }) : null;
    const etag = `"sui-${crypto.createHash("sha1").update(rawBuf).digest("hex").slice(0, 16)}"`;
    entry = { mtimeMs, rawBuf, gzBuf, etag };
    agentPublicCache.set(target, entry);
  }
  const ext = path.extname(target).toLowerCase();
  const mime = AGENT_PUBLIC_MIME[ext] || (ext === ".mjs" ? "application/javascript; charset=utf-8" : "application/octet-stream");
  const headers = {
    "Content-Type": mime,
    "Cache-Control": "public, max-age=300",
    "X-Content-Type-Options": "nosniff",
    ETag: entry.etag,
    Vary: "Accept-Encoding",
  };
  const inm = String((req.headers && req.headers["if-none-match"]) || "").trim();
  if (inm && (inm === entry.etag || inm === `W/${entry.etag}`)) {
    res.writeHead(304, headers);
    return res.end();
  }
  const useGzip = Boolean(entry.gzBuf && acceptsGzip(req));
  const outBuf = useGzip ? entry.gzBuf : entry.rawBuf;
  if (useGzip) headers["Content-Encoding"] = "gzip";
  headers["Content-Length"] = String(outBuf.length);
  res.writeHead(200, headers);
  return res.end(req.method === "HEAD" ? undefined : outBuf);
}

function buildAppleMobileConfigFromPem(caCertPem) {
  const b64 = String(caCertPem || "")
    .replace(/-----BEGIN CERTIFICATE-----/g, "")
    .replace(/-----END CERTIFICATE-----/g, "")
    .replace(/\s+/g, "");
  if (!b64) return null;
  const sha = crypto.createHash("sha256").update(b64).digest("hex").toUpperCase();
  const uuid1 = `${sha.slice(0, 8)}-${sha.slice(8, 12)}-4${sha.slice(13, 16)}-8${sha.slice(17, 20)}-${sha.slice(20, 32)}`;
  const uuid2 = `${sha.slice(32, 40)}-${sha.slice(40, 44)}-4${sha.slice(45, 48)}-8${sha.slice(49, 52)}-${sha.slice(52, 64)}`;
  const wrapped = b64.match(/.{1,64}/g).join("\n      ");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadCertificateFileName</key>
      <string>pocket-cloud-root-ca.crt</string>
      <key>PayloadContent</key>
      <data>
      ${wrapped}
      </data>
      <key>PayloadDescription</key>
      <string>Installs the Pocket Cloud Local Root CA for offline LAN HTTPS.</string>
      <key>PayloadDisplayName</key>
      <string>Pocket Cloud Local Root CA</string>
      <key>PayloadIdentifier</key>
      <string>com.pocketcloud.ca.root</string>
      <key>PayloadType</key>
      <string>com.apple.security.root</string>
      <key>PayloadUUID</key>
      <string>${uuid1}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>Trusts Pocket Cloud local HTTPS services (pocket-cloud.local, sound-caster, home-hub).</string>
  <key>PayloadDisplayName</key>
  <string>Pocket Cloud Local Root CA</string>
  <key>PayloadIdentifier</key>
  <string>com.pocketcloud.ca.profile</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>${uuid2}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
`;
}

function renderTrustCaHtml() {
  const hasCa = fs.existsSync(TLS_CA_FILE);
  const httpsBase = `https://${HA_HOSTNAME}:${PORT === 8080 ? HTTPS_PORT : 8443}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Trust Pocket Cloud Local Root CA</title>
<style>
  :root{color-scheme:dark}
  body{margin:0;font-family:Inter,system-ui,-apple-system,sans-serif;background:#050811;color:#eef3ff;padding:20px;line-height:1.5}
  .wrap{max-width:680px;margin:16px auto;display:grid;gap:14px}
  .card{background:rgba(14,21,38,.9);border:1px solid rgba(148,163,184,.2);border-radius:16px;padding:18px}
  .btn{display:inline-flex;align-items:center;gap:8px;padding:10px 14px;border-radius:10px;font-weight:700;font-size:14px;text-decoration:none;border:1px solid rgba(45,212,191,.5);background:linear-gradient(135deg,#14b8a6,#0d9488);color:#041b17;margin:4px 6px 4px 0}
  .btn.sky{background:rgba(56,189,248,.16);border-color:rgba(56,189,248,.5);color:#7dd3fc}
  code,pre{background:#090e1a;border:1px solid rgba(148,163,184,.18);border-radius:8px;padding:8px 10px;display:block;overflow-x:auto;font-size:12px;color:#a5f3fc}
  .muted{color:#93a7cb;font-size:13px}
</style></head><body><div class="wrap">
  <div class="card">
    <h2 style="margin:0 0 6px">🛡️ Pocket Cloud Local Root CA (100% Offline HTTPS)</h2>
    <p class="muted" style="margin:0 0 12px">${hasCa ? "Install this Root CA once per device so Safari, Chrome, iOS & Android trust <strong>pocket-cloud.local</strong> and <strong>Sound Caster</strong> with zero warnings." : "Root CA not provisioned on this node yet. Run <code>./scripts/clusterctl tls setup</code>."}</p>
    ${hasCa ? `<div>
      <a class="btn" href="/trust-ca/pocket-cloud-ca.mobileconfig">🍎 iPhone / iPad / Mac (.mobileconfig)</a>
      <a class="btn sky" href="/trust-ca/pocket-cloud-root-ca.crt">🤖 Android / Linux / Windows (.crt)</a>
    </div>` : ""}
  </div>
  <div class="card">
    <h3 style="margin:0 0 8px">Quick Steps by Device</h3>
    <p class="muted"><strong>iPhone / iPad (iOS):</strong> Tap the Apple button above → Allow → Open <em>Settings → General → VPN &amp; Device Management</em> → Install Profile → then enable full trust in <em>Settings → General → About → Certificate Trust Settings</em>.</p>
    <p class="muted"><strong>Android:</strong> Tap the Android button → Open <em>Settings → Security → Encryption &amp; credentials → Install a certificate → CA certificate</em> → Select downloaded file.</p>
    <p class="muted"><strong>Ubuntu / Debian Linux:</strong></p>
    <pre>curl -sf http://${HA_HOSTNAME}:8080/trust-ca/pocket-cloud-root-ca.crt | sudo tee /usr/local/share/ca-certificates/pocket-cloud-root-ca.crt &gt;/dev/null && sudo update-ca-certificates</pre>
    <p class="muted"><strong>macOS Terminal:</strong></p>
    <pre>curl -sf http://${HA_HOSTNAME}:8080/trust-ca/pocket-cloud-root-ca.crt -o /tmp/pc-ca.crt && sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain /tmp/pc-ca.crt</pre>
  </div>
  <div class="card">
    <div class="muted" style="margin-bottom:8px">Once trusted, open Pocket Cloud over encrypted HTTPS:</div>
    <a class="btn" href="${httpsBase}/">🔒 ${httpsBase}/</a>
    <a class="btn sky" href="${httpsBase}/sound-caster/">🎙️ ${httpsBase}/sound-caster/</a>
  </div>
</div></body></html>`;
}

// ---------------- HTTP & HTTPS Server Router ----------------

let httpsServer = null;
let httpsActive = false;

async function handleRequest(req, res) {
  try {
    const urlObj = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
    res._pcReq = req;
    res._pcUrl = urlObj;
    const p = urlObj.pathname;

    const appMatch = appsProxy.matchAppRequest(req, p, urlObj.search, getCurrentClusterApps(), getOwnHosts());
    if (appMatch) {
      if (
        String((req.headers && req.headers["sec-fetch-site"]) || "").trim().toLowerCase() === "cross-site" &&
        !["GET", "HEAD", "OPTIONS"].includes(String(req.method || "").toUpperCase())
      ) {
        return sendJson(res, 403, { error: "Cross-site state-changing request blocked" });
      }
      if (appMatch.app && (appMatch.app.authRequired || appMatch.app.private) && !isAuthorized(req, urlObj)) {
        return appsProxy.sendAppAuthRequired(res, req, appMatch.app, p + (urlObj.search || ""));
      }
      if (appMatch.redirectTo) {
        res.writeHead(302, { Location: appMatch.redirectTo, "Cache-Control": "no-store" });
        return res.end();
      }
      const net = getNetworkSummary();
      const upstream = appsProxy.selectUpstream(
        appMatch.app,
        NODE_ID,
        cachedTelemetry.services,
        net.lanIp,
        Boolean(net.tailscaleIp)
      );
      if (!upstream) {
        return appsProxy.sendAppUnavailable(res, appMatch.app, HA_HOSTNAME, PORT);
      }
      if (upstream.viaAgent && req.headers["x-pocket-cloud-relay-hop"]) {
        return appsProxy.sendAppUnavailable(res, appMatch.app, HA_HOSTNAME, PORT, "Refused multi-hop app proxy loop.");
      }
      if (req.method === "GET" && appMatch.app && appMatch.app.name && !appMatch.app.system) {
        const acceptHdr = String((req.headers && req.headers.accept) || "").toLowerCase();
        const destHdr = String((req.headers && req.headers["sec-fetch-dest"]) || "").toLowerCase();
        const tp = String(appMatch.targetPath || "/").split("?")[0];
        const isAssetPath =
          tp.startsWith("/api/") ||
          /\.(js|mjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|map|json|txt)$/i.test(tp);
        if (acceptHdr.includes("text/html") && (!destHdr || destHdr === "document") && !isAssetPath) {
          const rec = appDrawerStore.recordLaunch(appMatch.app.name, { source: "proxy" });
          if (rec && rec.recorded) {
            replicateAppDrawerToPeers(appDrawerStore.getSnapshot());
          }
        }
      }
      return appsProxy.proxyHttpRequest(req, res, upstream, appMatch.targetPath, appMatch.app, HA_HOSTNAME, PORT, {
        clusterToken: CLUSTER_TOKEN,
        originalPath: p + (urlObj.search || ""),
      });
    }

    if (p === "/health" && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(req.method === "HEAD" ? undefined : "ok\n");
    }

    if (p === "/" && (req.method === "GET" || req.method === "HEAD")) {
      const ui = getUiHtmlBundle();
      const headers = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        ETag: ui.etag,
        Vary: "Accept-Encoding",
      };
      if (hasValidSessionCookie(req)) {
        headers["Set-Cookie"] = buildSessionCookieHeader(getSessionCookieValue(), SESSION_MAX_AGE_SEC);
      }
      const inm = String((req.headers && req.headers["if-none-match"]) || "").trim();
      if (inm && (inm === ui.etag || inm === `W/${ui.etag}`)) {
        res.writeHead(304, headers);
        return res.end();
      }
      const useGzip = Boolean(ui.gzBuf && acceptsGzip(req));
      const outBuf = useGzip ? ui.gzBuf : ui.rawBuf;
      if (useGzip) headers["Content-Encoding"] = "gzip";
      headers["Content-Length"] = String(outBuf.length);
      res.writeHead(200, headers);
      return res.end(req.method === "HEAD" ? undefined : outBuf);
    }

    if (p.startsWith("/agent-ui/") && (req.method === "GET" || req.method === "HEAD")) {
      return serveAgentPublicAsset(p.slice("/agent-ui/".length), req, res);
    }

    if (p === "/manifest.json" && (req.method === "GET" || req.method === "HEAD")) {
      return serveAgentPublicAsset("manifest.json", req, res, {
        contentType: "application/manifest+json; charset=utf-8",
      });
    }

    if (p === "/sw.js" && (req.method === "GET" || req.method === "HEAD")) {
      return serveAgentPublicAsset("sw.js", req, res, {
        contentType: "application/javascript; charset=utf-8",
        extraHeaders: {
          "Service-Worker-Allowed": "/",
          "Cache-Control": "no-cache",
        },
      });
    }

    if (p.startsWith("/shared-ui/") && (req.method === "GET" || req.method === "HEAD")) {
      return serveAgentSharedUiAsset(p.slice("/shared-ui/".length), req, res);
    }

    if (p === "/api/status" && req.method === "GET") {
      if (urlObj.searchParams.get("refresh") === "1") {
        await pollTelemetry();
      }
      return sendJson(res, 200, buildStatus());
    }

    if (p === "/api/ha/beacon" && req.method === "GET") {
      return await handleHaBeacon(res);
    }

    if (p === "/api/cluster/overview" && req.method === "GET") {
      return await handleClusterOverview(res, urlObj.searchParams.get("refresh") === "1");
    }

    if (p === "/api/cluster/travel" && req.method === "GET") {
      return sendJson(res, 200, await computeTravelSnapshot());
    }

    if (p === "/api/energy" && req.method === "GET") {
      return sendJson(res, 200, await resolveEnergySnapshot());
    }

    if (p === "/api/sensors" && req.method === "GET") {
      return sendJson(res, 200, { ok: true, ...sensorPublisher.getStatus() });
    }

    if (p === "/api/watch/status" && req.method === "GET") {
      const updatedMs = watchTelemetryState.updatedAt ? Date.parse(watchTelemetryState.updatedAt) : 0;
      const ageSec = updatedMs ? Math.max(0, Math.round((Date.now() - updatedMs) / 1000)) : null;
      return sendJson(res, 200, {
        ok: true,
        hostNodeId: NODE_ID,
        online: Boolean(watchTelemetryState.bridgeReady && ageSec !== null && ageSec < 180),
        ageSec,
        watch: watchTelemetryState,
      });
    }

    if (p === "/api/apps" && req.method === "GET") {
      return sendJson(res, 200, {
        nodeId: NODE_ID,
        apps: appsProxy.buildLocalAppsStatus(CLUSTER_DIR, cachedTelemetry.services, HOME, dockerApps.getCachedContainers()),
      });
    }

    if (p === "/api/docker/containers" && req.method === "GET") {
      return sendJson(res, 200, {
        ok: true,
        nodeId: NODE_ID,
        containers: dockerApps.getCachedContainers(),
      });
    }

    if (p === "/api/cluster/apps" && req.method === "GET") {
      const ov = await getClusterOverview({ force: urlObj.searchParams.get("refresh") === "1", markServed: true });
      return sendJson(res, 200, {
        haHostname: HA_HOSTNAME,
        servedBy: NODE_ID,
        apps: ov.apps || [],
        now: ov.now,
      });
    }

    const clusterDetailsMatch = p.match(/^\/api\/cluster\/nodes\/([^/]+)\/details$/);
    if (clusterDetailsMatch && req.method === "GET") {
      return await handleClusterNodeDetails(res, decodeURIComponent(clusterDetailsMatch[1]), urlObj);
    }

    if (p === "/api/apps/drawer" && req.method === "GET") {
      return sendJson(res, 200, appDrawerStore.getSnapshot());
    }
    if (p === "/api/apps/drawer/launch" && req.method === "POST") {
      const body = await readJsonBody(req);
      const rec = appDrawerStore.recordLaunch(body.appName || body.name, {
        source: body.source === "proxy" ? "proxy" : "drawer",
      });
      const snap = appDrawerStore.getSnapshot();
      if (rec && rec.recorded) {
        replicateAppDrawerToPeers(snap);
      }
      return sendJson(res, 200, { ok: true, recorded: Boolean(rec && rec.recorded), snapshot: snap });
    }
    if (p === "/api/apps/drawer/layout" && req.method === "PATCH") {
      const body = await readJsonBody(req);
      const snap = appDrawerStore.updateLayout(body);
      replicateAppDrawerToPeers(snap);
      return sendJson(res, 200, { ok: true, snapshot: snap });
    }

    if (p === "/api/agy/info" && req.method === "GET") {
      const localOnly = urlObj.searchParams.get("localOnly") === "1";
      const hosts = listAgyHosts();
      if (localOnly || (agyCore.isAvailable() && !urlObj.searchParams.get("host"))) {
        return sendJson(res, 200, {
          ok: true,
          apiVersion: "1",
          available: agyCore.isAvailable(),
          activeHost: agyCore.isAvailable() ? NODE_ID : null,
          servedVia: NODE_ID,
          hosts,
          ...agyCore.getInfo(),
        });
      }
      const allowRelay = req.headers["x-agy-hop"] !== "1";
      const target = await resolveAgyTargetPeer(urlObj.searchParams.get("host"), allowRelay);
      if (!target) {
        return sendJson(res, 200, {
          ok: true,
          apiVersion: "1",
          available: false,
          activeHost: null,
          servedVia: NODE_ID,
          hosts,
          message: "No online AGY host available",
        });
      }
      if (target.isLocal) {
        return sendJson(res, 200, {
          ok: true,
          apiVersion: "1",
          available: true,
          activeHost: NODE_ID,
          servedVia: NODE_ID,
          hosts,
          ...agyCore.getInfo(),
        });
      }
      return sendJson(res, 200, {
        ...target.remoteInfo,
        ok: true,
        apiVersion: "1",
        available: true,
        activeHost: target.remoteInfo.activeHost || target.peer.nodeId,
        relayedVia: target.relayedVia || null,
        servedVia: NODE_ID,
        hosts,
      });
    }

    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (p === "/api/agy/models" ||
        p === "/api/agy/harnesses" ||
        p === "/api/agy/usage" ||
        p === "/api/agy/usage/breakdown" ||
        p === "/api/agy/economy" ||
        p === "/api/agy/workspaces" ||
        p === "/api/agy/sessions" ||
        p === "/api/agy/default-session" ||
        p === "/api/agy/notify" ||
        p === "/api/agy/push/status" ||
        p === "/api/agy/push/apns/status" ||
        p === "/api/agy/whisper/status" ||
        p === "/api/agy/artifact" ||
        p === "/api/agy/app-outputs" ||
        /^\/api\/agy\/sessions\/[^/]+$/.test(p) ||
        /^\/api\/agy\/uploads\/[^/]+\/[^/]+$/.test(p) ||
        p === "/api/agy/queue")
    ) {
      const sensitiveAgyGet =
        p === "/api/agy/workspaces" ||
        p === "/api/agy/sessions" ||
        p === "/api/agy/default-session" ||
        p === "/api/agy/notify" ||
        p === "/api/agy/push/status" ||
        p === "/api/agy/push/apns/status" ||
        p === "/api/agy/queue" ||
        p === "/api/agy/artifact" ||
        p === "/api/agy/app-outputs" ||
        /^\/api\/agy\/sessions\/[^/]+$/.test(p) ||
        /^\/api\/agy\/uploads\/[^/]+\/[^/]+$/.test(p);
      if (sensitiveAgyGet && !isAuthorized(req, urlObj)) {
        return sendJson(res, 401, { error: "Unauthorized: valid CLUSTER_TOKEN or session required" });
      }
      const prefHost = urlObj.searchParams.get("host");
      const hasAnyLocalHarness = agyCore.isAvailable() || agentHarness.detectHarnesses().some((h) => h.installed);
      if ((agyCore.isAvailable() || (p === "/api/agy/harnesses" && hasAnyLocalHarness)) && (!prefHost || prefHost === NODE_ID)) {
        if (p === "/api/agy/harnesses") {
          return sendJson(res, 200, agyCore.listHarnesses());
        }
        if (p === "/api/agy/models") {
          const force = urlObj.searchParams.get("refresh") === "1";
          const reqHarness = urlObj.searchParams.get("harness") || null;
          return sendJson(res, 200, await agyCore.listModels(force, reqHarness));
        }
        if (p === "/api/agy/usage") {
          const force = urlObj.searchParams.get("refresh") === "1";
          return sendJson(res, 200, await agyCore.getUsage(force));
        }
        if (p === "/api/agy/usage/breakdown") {
          const force = urlObj.searchParams.get("refresh") === "1";
          return sendJson(res, 200, { ok: true, hostNodeId: NODE_ID, breakdown: agyCore.getUsageBreakdown(force) });
        }
        if (p === "/api/agy/economy") {
          return sendJson(res, 200, { ok: true, hostNodeId: NODE_ID, economy: agyCore.getEconomyStatus() });
        }
        if (p === "/api/agy/workspaces") {
          return sendJson(res, 200, { ok: true, hostNodeId: NODE_ID, workspaces: agyCore.listWorkspaces() });
        }
        if (p === "/api/agy/sessions") {
          const q = String(urlObj.searchParams.get("q") || "").trim();
          const incParam = urlObj.searchParams.get("includeHidden");
          const includeHidden =
            incParam === "1" ||
            incParam === "true" ||
            (Boolean(q) && incParam !== "0" && incParam !== "false");
          return sendJson(res, 200, {
            ok: true,
            hostNodeId: NODE_ID,
            defaultSessionId: agyCore.getDefaultSessionId(),
            hiddenCount: agyCore.getHiddenSessionsCount(),
            ...(q ? { query: q } : {}),
            sessions: agyCore.listSessions({ includeHidden, query: q }),
          });
        }
        if (p === "/api/agy/default-session") {
          return sendJson(res, 200, {
            ok: true,
            hostNodeId: NODE_ID,
            defaultSessionId: agyCore.getDefaultSessionId(),
            session: agyCore.getDefaultSession(),
          });
        }
        if (p === "/api/agy/notify") {
          return sendJson(res, 200, {
            ok: true,
            hostNodeId: NODE_ID,
            push: agyCore.getPushConfig(),
          });
        }
        if (p === "/api/agy/push/status") {
          return sendJson(res, 200, {
            hostNodeId: NODE_ID,
            ...agyCore.getWebPushStatus(),
          });
        }
        if (p === "/api/agy/push/apns/status") {
          return sendJson(res, 200, {
            hostNodeId: NODE_ID,
            ...agyCore.getApnsStatus(),
          });
        }
        if (p === "/api/agy/whisper/status") {
          const healthUrl = WHISPER_URL.replace(/\/inference(?:\?.*)?$/, "/health");
          let reachable = false;
          let whisperError = null;
          try {
            const wRes = await fetch(healthUrl, { signal: AbortSignal.timeout(2000) });
            reachable = wRes.ok;
            if (!wRes.ok) whisperError = `HTTP ${wRes.status}`;
          } catch (err) {
            whisperError = err && err.message ? err.message : String(err);
          }
          return sendJson(res, 200, {
            ok: true,
            hostNodeId: NODE_ID,
            whisperUrl: WHISPER_URL,
            reachable,
            whisperError,
            defaultSessionId: agyCore.getDefaultSessionId(),
            defaultSession: agyCore.getDefaultSession(),
          });
        }
        if (p === "/api/agy/queue") {
          return sendJson(res, 200, { ok: true, hostNodeId: NODE_ID, jobs: agyCore.listQueue() });
        }
        if (p === "/api/agy/artifact") {
          const rawArtPath = urlObj.searchParams.get("path") || "";
          const art = agyCore.resolveSafeArtifactPath(rawArtPath);
          if (!art.ok) {
            return sendJson(res, art.status || 403, { ok: false, error: art.error || "Forbidden" });
          }
          const etag = `W/"${art.size}-${art.mtimeMs}"`;
          const baseHeaders = {
            "Content-Type": art.mimeType,
            ETag: etag,
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, max-age=60",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
          };
          const inm = String((req.headers && req.headers["if-none-match"]) || "").trim();
          if (inm && inm === etag) {
            res.writeHead(304, baseHeaders);
            return res.end();
          }
          const rangeHdr = String((req.headers && req.headers.range) || "").trim();
          if (rangeHdr && rangeHdr.startsWith("bytes=")) {
            const m = rangeHdr.match(/^bytes=(\d*)-(\d*)$/);
            if (!m) {
              res.writeHead(416, { ...baseHeaders, "Content-Range": `bytes */${art.size}` });
              return res.end();
            }
            const startRaw = m[1];
            const endRaw = m[2];
            let start = startRaw ? parseInt(startRaw, 10) : 0;
            let end = endRaw ? parseInt(endRaw, 10) : art.size - 1;
            if (!startRaw && endRaw) {
              const suffix = parseInt(endRaw, 10);
              if (!Number.isFinite(suffix) || suffix <= 0) {
                res.writeHead(416, { ...baseHeaders, "Content-Range": `bytes */${art.size}` });
                return res.end();
              }
              start = Math.max(0, art.size - suffix);
              end = art.size - 1;
            }
            if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= art.size || end < start) {
              res.writeHead(416, { ...baseHeaders, "Content-Range": `bytes */${art.size}` });
              return res.end();
            }
            end = Math.min(end, art.size - 1);
            const chunkLen = end - start + 1;
            res.writeHead(206, {
              ...baseHeaders,
              "Content-Range": `bytes ${start}-${end}/${art.size}`,
              "Content-Length": String(chunkLen),
            });
            if (req.method === "HEAD") return res.end();
            return fs.createReadStream(art.filePath, { start, end }).pipe(res);
          }
          res.writeHead(200, { ...baseHeaders, "Content-Length": String(art.size) });
          if (req.method === "HEAD") return res.end();
          return fs.createReadStream(art.filePath).pipe(res);
        }
        if (p === "/api/agy/app-outputs") {
          const fetchLocalJson = (localUrl) =>
            new Promise((resolve) => {
              const r = http.get(localUrl, { timeout: 1800 }, (up) => {
                if (up.statusCode < 200 || up.statusCode >= 300) {
                  up.resume();
                  return resolve(null);
                }
                const chunks = [];
                let total = 0;
                up.on("data", (c) => {
                  total += c.length;
                  if (total <= 2 * 1024 * 1024) chunks.push(c);
                });
                up.on("end", () => {
                  try {
                    resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
                  } catch {
                    resolve(null);
                  }
                });
                up.on("error", () => resolve(null));
              });
              r.on("timeout", () => {
                r.destroy();
                resolve(null);
              });
              r.on("error", () => resolve(null));
            });
          const [cadRaw, videoRaw, visionRaw] = await Promise.all([
            fetchLocalJson("http://127.0.0.1:3500/cad-studio/api/projects"),
            fetchLocalJson("http://127.0.0.1:4700/video-studio/api/projects"),
            fetchLocalJson("http://127.0.0.1:3700/vision-lab/api/gallery"),
          ]);
          const cadList = (cadRaw && (cadRaw.projects || cadRaw.items)) || (Array.isArray(cadRaw) ? cadRaw : []);
          const cadProjects = cadList.slice(0, 40).map((cp) => ({
            id: cp.id,
            title: cp.title || cp.id,
            description: String(cp.description || "").slice(0, 140),
            hasBuild: Boolean(cp.hasBuild),
            bbox: (cp.metrics && cp.metrics.bbox) || null,
            updatedAt: cp.updatedAt || null,
            previewUrl: cp.hasBuild ? `/cad-studio/api/projects/${encodeURIComponent(cp.id)}/files/preview.png` : null,
          }));
          const videoList = (videoRaw && (videoRaw.projects || videoRaw.items)) || (Array.isArray(videoRaw) ? videoRaw : []);
          const videoProjects = videoList.slice(0, 40).map((vp) => ({
            id: vp.id,
            title: vp.title || vp.name || vp.id,
            format: vp.format || (vp.storyboard && vp.storyboard.format) || "16:9",
            status: vp.status || null,
            scenesCount: Array.isArray(vp.scenes) ? vp.scenes.length : Number(vp.scenesCount || 0),
            hasBuild: Boolean(vp.latestBuild || vp.hasBuild),
            updatedAt: vp.updatedAt || null,
          }));
          const visionList = (visionRaw && (visionRaw.items || visionRaw.gallery)) || (Array.isArray(visionRaw) ? visionRaw : []);
          const visionGallery = visionList.slice(0, 40).map((vi) => ({
            id: vi.id || vi.filename || vi.name,
            title: vi.prompt || vi.title || vi.id || vi.filename || "Vision image",
            url: vi.url || (vi.id ? `/vision-lab/api/gallery/${encodeURIComponent(vi.id)}` : null),
            createdAt: vi.createdAt || vi.updatedAt || null,
          })).filter((vi) => vi.id);
          const celSheets = typeof agyCore.listLocalCelSheets === "function" ? agyCore.listLocalCelSheets() : [];
          return sendJson(res, 200, {
            ok: true,
            hostNodeId: NODE_ID,
            cadProjects,
            videoProjects,
            visionGallery,
            celSheets,
          });
        }
        const uploadMatch = p.match(/^\/api\/agy\/uploads\/([^/]+)\/([^/]+)$/);
        if (uploadMatch) {
          const sessId = decodeURIComponent(uploadMatch[1]);
          const fName = decodeURIComponent(uploadMatch[2]);
          const filePath = agyCore.getUploadFilePath(sessId, fName);
          if (filePath && fs.existsSync(filePath)) {
            const ext = path.extname(filePath).toLowerCase();
            const SAFE_IMG_MIME = {
              ".png": "image/png",
              ".jpg": "image/jpeg",
              ".jpeg": "image/jpeg",
              ".webp": "image/webp",
              ".gif": "image/gif",
            };
            const cType = SAFE_IMG_MIME[ext];
            if (!cType) {
              return sendJson(res, 404, { error: "Upload not found" });
            }
            const stat = fs.statSync(filePath);
            res.writeHead(200, {
              "Content-Type": cType,
              "Content-Length": String(stat.size),
              "Cache-Control": "private, max-age=86400",
              "X-Content-Type-Options": "nosniff",
            });
            fs.createReadStream(filePath).pipe(res);
            return;
          }
          return sendJson(res, 404, { error: "Upload not found" });
        }
        const sessMatch = p.match(/^\/api\/agy\/sessions\/([^/]+)$/);
        if (sessMatch) {
          const sess = agyCore.getSession(decodeURIComponent(sessMatch[1]));
          if (!sess) return sendJson(res, 404, { error: "Session not found" });
          return sendJson(res, 200, { ok: true, hostNodeId: NODE_ID, session: sess });
        }
      }
      const allowRelay = req.headers["x-agy-hop"] !== "1";
      const target = await resolveAgyTargetPeer(prefHost, allowRelay);
      if (!target) {
        return sendJson(res, 503, { error: "No online AGY host available in cluster" });
      }
      return await proxyAgyHttp(req, res, target.peer, p + urlObj.search, null, target.relayedVia ? { "X-Agy-Hop": "1" } : {});
    }

    // Public Auth endpoints (check session / unlock via token, Personal PIN, or 6-digit pairing PIN / logout)
    if (p === "/api/auth/status" && req.method === "GET") {
      const authMethod = getAuthMethod(req, urlObj);
      const hasCookie = hasValidSessionCookie(req);
      const authPub = authStore.getPublicStatus();
      const extraHeaders = authMethod
        ? { "Set-Cookie": buildSessionCookieHeader(getSessionCookieValue(), SESSION_MAX_AGE_SEC) }
        : {};
      return sendJson(
        res,
        200,
        {
          ok: true,
          authenticated: Boolean(authMethod),
          via: authMethod || "none",
          hasCookie,
          cookieName: SESSION_COOKIE_NAME,
          pairingSupported: true,
          masterPinConfigured: authPub.masterPinConfigured,
          masterPinUpdatedAt: authPub.masterPinUpdatedAt,
          sessionMaxAgeDays: Math.round(SESSION_MAX_AGE_SEC / 86400),
          nodeId: NODE_ID,
        },
        extraHeaders
      );
    }

    if (p === "/api/auth/session" && req.method === "POST") {
      const body = await readJsonBody(req);
      const tok = String(body.token || "").trim();
      if (!CLUSTER_TOKEN || !tok || !timingSafeMatch(tok, CLUSTER_TOKEN)) {
        return sendJson(res, 401, { ok: false, error: "Invalid CLUSTER_TOKEN" });
      }
      return sendJson(
        res,
        200,
        {
          ok: true,
          authenticated: true,
          token: CLUSTER_TOKEN,
          via: "cookie",
          maxAgeDays: 365,
          nodeId: NODE_ID,
        },
        { "Set-Cookie": buildSessionCookieHeader(getSessionCookieValue(), SESSION_MAX_AGE_SEC) }
      );
    }

    if (p === "/api/auth/logout" && req.method === "POST") {
      return sendJson(
        res,
        200,
        { ok: true, authenticated: false, nodeId: NODE_ID },
        { "Set-Cookie": buildSessionCookieHeader("", 0) }
      );
    }

    if ((p === "/api/auth/pair/redeem" || p === "/api/auth/pin/unlock") && req.method === "POST") {
      prunePairingState();
      const ip = getClientIp(req);
      const rl = checkPinRateLimit(ip);
      if (rl.limited) {
        return sendJson(res, 429, {
          ok: false,
          error: `Too many failed PIN attempts. Try again in ${rl.waitSec}s.`,
          retryAfterSec: rl.waitSec,
        });
      }
      const body = await readJsonBody(req);
      const digits = String(body.code ?? body.pin ?? "").replace(/[^0-9]/g, "");
      const hasMasterPin = authStore.getPublicStatus().masterPinConfigured;
      if (digits.length < 4 || digits.length > 12) {
        recordPinFailure(ip);
        await new Promise((r) => setTimeout(r, 300));
        return sendJson(res, 400, {
          ok: false,
          error: hasMasterPin ? "Enter your 4–12 digit PIN" : "Enter a 6-digit pairing PIN",
        });
      }
      if (digits.length === 6) {
        const hash = hashPairCode(digits);
        const rec = pairingCodes.get(hash);
        if (rec && !rec.used && rec.expiresAt > Date.now()) {
          rec.used = true;
          pairingCodes.delete(hash);
          clearPinFailures(ip);
          return sendJson(
            res,
            200,
            {
              ok: true,
              authenticated: true,
              method: "pair",
              masterPinConfigured: hasMasterPin,
              token: CLUSTER_TOKEN,
              via: "cookie",
              maxAgeDays: 365,
              nodeId: NODE_ID,
            },
            { "Set-Cookie": buildSessionCookieHeader(getSessionCookieValue(), SESSION_MAX_AGE_SEC) }
          );
        }
      }
      if (await authStore.verifyMasterPin(digits)) {
        clearPinFailures(ip);
        return sendJson(
          res,
          200,
          {
            ok: true,
            authenticated: true,
            method: "pin",
            masterPinConfigured: true,
            token: CLUSTER_TOKEN,
            via: "cookie",
            maxAgeDays: 365,
            nodeId: NODE_ID,
          },
          { "Set-Cookie": buildSessionCookieHeader(getSessionCookieValue(), SESSION_MAX_AGE_SEC) }
        );
      }
      recordPinFailure(ip);
      await new Promise((r) => setTimeout(r, 350));
      return sendJson(res, 401, {
        ok: false,
        error: hasMasterPin ? "Invalid PIN" : "Invalid or expired pairing PIN",
      });
    }

    // Public read-only Guardian endpoints (federated to AGY host)
    if (
      req.method === "GET" &&
      (p === "/api/guardian/status" || p === "/api/guardian/history" || p === "/api/guardian/runs")
    ) {
      const prefHost = urlObj.searchParams.get("host");
      if (isLocalGuardianHost() && (!prefHost || prefHost === NODE_ID)) {
        if (p === "/api/guardian/status") return sendJson(res, 200, guardian.getStatus());
        if (p === "/api/guardian/history") return sendJson(res, 200, guardian.getHistory(urlObj.searchParams.get("limit")));
        if (p === "/api/guardian/runs") return sendJson(res, 200, guardian.getRuns(urlObj.searchParams.get("limit")));
      }
      const allowRelay = req.headers["x-agy-hop"] !== "1";
      const target = await resolveAgyTargetPeer(prefHost, allowRelay, { guardianOnly: true });
      if (!target) {
        if (p === "/api/guardian/status") {
          return sendJson(res, 200, { ok: true, available: false, hostNodeId: null, message: "No online AGY host available" });
        }
        return sendJson(res, 503, { error: "No online AGY host available for Guardian" });
      }
      return await proxyAgyHttp(req, res, target.peer, p + urlObj.search, null, target.relayedVia ? { "X-Agy-Hop": "1" } : {});
    }

    // Public read-only README document endpoint (federated to workstation repo or cached/bundled copy)
    if (p === "/api/docs/readme" && req.method === "GET") {
      const localOnly = urlObj.searchParams.get("localOnly") === "1";
      const doc = await resolveReadmeDocument({ localOnly });
      if (!doc) {
        return sendJson(res, 404, { ok: false, error: "README.md not found on this node or peers" });
      }
      return sendJson(res, 200, doc);
    }

    // Public offline Local Root CA trust installer (no auth required so devices can onboard HTTPS)
    if (p === "/trust-ca" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(renderTrustCaHtml());
    }
    if (p === "/trust-ca/pocket-cloud-root-ca.crt" && req.method === "GET") {
      if (!fs.existsSync(TLS_CA_FILE)) return sendJson(res, 404, { error: "Cluster Root CA not provisioned yet" });
      const pem = fs.readFileSync(TLS_CA_FILE);
      res.writeHead(200, {
        "Content-Type": "application/x-x509-ca-cert",
        "Content-Disposition": 'attachment; filename="pocket-cloud-root-ca.crt"',
        "Content-Length": String(pem.length),
        "Cache-Control": "no-store",
      });
      return res.end(pem);
    }
    if (p === "/trust-ca/pocket-cloud-ca.mobileconfig" && req.method === "GET") {
      if (!fs.existsSync(TLS_CA_FILE)) return sendJson(res, 404, { error: "Cluster Root CA not provisioned yet" });
      const cfg = buildAppleMobileConfigFromPem(fs.readFileSync(TLS_CA_FILE, "utf8"));
      if (!cfg) return sendJson(res, 500, { error: "Failed building mobileconfig" });
      const buf = Buffer.from(cfg, "utf8");
      res.writeHead(200, {
        "Content-Type": "application/x-apple-aspen-config",
        "Content-Disposition": 'attachment; filename="pocket-cloud-ca.mobileconfig"',
        "Content-Length": String(buf.length),
        "Cache-Control": "no-store",
      });
      return res.end(buf);
    }

    // All routes below require valid auth (header token, query token, or pc_session cookie)
    if (!isAuthorized(req, urlObj)) {
      return sendJson(res, 401, { error: "Unauthorized: valid CLUSTER_TOKEN or session required" });
    }

    if (p === "/api/google-smarthome/fulfillment" && req.method === "POST") {
      const startedAt = Date.now();
      const body = await readJsonBody(req);
      const st = googleOAuth.getStatus();
      const firstInput = Array.isArray(body && body.inputs) ? body.inputs[0] || {} : {};
      const intent = String(firstInput.intent || "").trim() || "unknown";
      const out = await googleSmartHome.handleFulfillment(body, {
        homeHubBaseUrl: `http://127.0.0.1:${PORT}/home-hub`,
        clusterToken: CLUSTER_TOKEN,
        agentUserId: st.agentUserId || "pocket-cloud-home",
        willReportState: isGoogleReportStateActive(),
      });
      const ts = new Date().toISOString();
      const durationMs = Date.now() - startedAt;
      if (intent === "action.devices.SYNC") {
        googleHomeKeepalive.lastSyncAt = ts;
        googleHomeKeepalive.lastSyncedFingerprint = googleSmartHome.computeTargetsFingerprint();
        googleHomeKeepalive.consecutiveHomeGraph404s = 0;
        if (st.linked === false) {
          googleOAuth.setLinked(true);
        }
        const count = out && out.payload && Array.isArray(out.payload.devices) ? out.payload.devices.length : 0;
        console.log(`[google-smarthome] ${ts} intent=${intent} devices=${count} durationMs=${durationMs}`);
      } else if (intent === "action.devices.QUERY") {
        const count = out && out.payload && out.payload.devices ? Object.keys(out.payload.devices).length : 0;
        console.log(`[google-smarthome] ${ts} intent=${intent} devices=${count} durationMs=${durationMs}`);
      } else if (intent === "action.devices.EXECUTE") {
        googleHomeKeepalive.lastExecuteAt = ts;
        schedulePostExecuteReportState();
        const cmds = (out && out.payload && Array.isArray(out.payload.commands) ? out.payload.commands : [])
          .map((c) => `${(c.ids || []).join(",")}:${c.status}${c.errorCode ? `(${c.errorCode})` : ""}`)
          .join("; ");
        console.log(`[google-smarthome] ${ts} intent=${intent} durationMs=${durationMs} results=[${cmds}]`);
      } else if (intent === "action.devices.DISCONNECT") {
        googleOAuth.setLinked(false);
        console.log(`[google-smarthome] ${ts} intent=${intent} durationMs=${durationMs}`);
      } else {
        console.log(`[google-smarthome] ${ts} intent=${intent} durationMs=${durationMs}`);
      }
      return sendJson(res, 200, out);
    }

    if (p === "/api/google-smarthome/status" && req.method === "GET") {
      const st = googleOAuth.getStatus();
      const hg = googleHomeGraph.getConfigStatus();
      const deviceCount = googleSmartHome.getSafeLightTargets().length;
      return sendJson(res, 200, {
        ok: true,
        ...st,
        deviceCount,
        willReportState: isGoogleReportStateActive(),
        homeGraph: hg,
        keepalive: { ...googleHomeKeepalive },
      });
    }

    if (p === "/api/google-smarthome/request-sync" && req.method === "POST") {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await triggerGoogleRequestSync({
        reason: "api",
        async: body && body.async !== undefined ? Boolean(body.async) : true,
      });
      const code = result.ok ? 200 : result.status === 400 ? 400 : 502;
      return sendJson(res, code, result);
    }

    if (p === "/api/google-smarthome/report-state" && req.method === "POST") {
      const result = await triggerGoogleReportState({ reason: "api" });
      const code = result.ok ? 200 : result.status === 400 ? 400 : 502;
      return sendJson(res, code, result);
    }

    if (p === "/api/tls/status" && req.method === "GET") {
      return sendJson(res, 200, {
        ok: true,
        nodeId: NODE_ID,
        httpsActive,
        httpsPort: httpsActive ? HTTPS_PORT : null,
        hasCa: fs.existsSync(TLS_CA_FILE),
        hasCert: fs.existsSync(TLS_CERT_FILE),
        hasKey: fs.existsSync(TLS_KEY_FILE),
      });
    }

    if (p === "/api/tls/reload" && req.method === "POST") {
      const reloaded = await reloadTlsServer();
      return sendJson(res, reloaded.ok ? 200 : 500, reloaded);
    }

    if (p === "/api/auth/refresh" && req.method === "POST") {
      if (String((req.headers && req.headers["sec-fetch-site"]) || "").trim().toLowerCase() === "cross-site") {
        return sendJson(res, 403, { error: "Cross-site session refresh blocked" });
      }
      return sendJson(
        res,
        200,
        {
          ok: true,
          authenticated: true,
          token: CLUSTER_TOKEN,
          via: "cookie",
          maxAgeDays: 365,
          nodeId: NODE_ID,
        },
        { "Set-Cookie": buildSessionCookieHeader(getSessionCookieValue(), SESSION_MAX_AGE_SEC) }
      );
    }

    if (p === "/api/auth/pair/start" && req.method === "POST") {
      prunePairingState();
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
      const expiresAt = Date.now() + PAIR_PIN_TTL_MS;
      const codeHash = hashPairCode(code);
      pairingCodes.set(codeHash, { expiresAt, used: false });
      await Promise.race([
        replicatePairCodeToPeers(codeHash, expiresAt),
        new Promise((r) => setTimeout(r, 1200)),
      ]);
      const net = getNetworkSummary();
      const directHost = net.lanIp && net.lanIp !== "unknown" ? net.lanIp : HOSTNAME;
      const reqHost = String((req.headers && req.headers.host) || "").trim();
      const originUnlockUrl = reqHost ? `http://${reqHost}/#unlock=${encodeURIComponent(CLUSTER_TOKEN)}` : null;
      return sendJson(res, 200, {
        ok: true,
        code,
        expiresAt,
        ttlSec: Math.round(PAIR_PIN_TTL_MS / 1000),
        nodeId: NODE_ID,
        originUnlockUrl,
        unlockUrl: `http://${HA_HOSTNAME}:8080/#unlock=${encodeURIComponent(CLUSTER_TOKEN)}`,
        directUrl: `http://${directHost}:${PORT}/#unlock=${encodeURIComponent(CLUSTER_TOKEN)}`,
        tailscaleUrl: net.tailscaleIp ? `http://${net.tailscaleIp}:${PORT}/#unlock=${encodeURIComponent(CLUSTER_TOKEN)}` : null,
      });
    }

    if (p === "/api/auth/pair/sync" && req.method === "POST") {
      prunePairingState();
      const body = await readJsonBody(req);
      const codeHash = String(body.codeHash || "").trim();
      const expiresAt = Number(body.expiresAt || 0);
      if (!/^[a-f0-9]{64}$/i.test(codeHash) || expiresAt <= Date.now()) {
        return sendJson(res, 400, { ok: false, error: "Invalid pair sync payload" });
      }
      pairingCodes.set(codeHash, { expiresAt, used: false });
      return sendJson(res, 200, { ok: true, count: pairingCodes.size });
    }

    if (p === "/api/auth/config" && req.method === "GET") {
      return sendJson(res, 200, { ok: true, nodeId: NODE_ID, ...authStore.getSyncPayload() });
    }

    if (p === "/api/auth/config/sync" && req.method === "POST") {
      const body = await readJsonBody(req);
      const merged = authStore.mergeFromPeer(body);
      if (merged.invalid) {
        return sendJson(res, 400, { ok: false, error: "Invalid auth config sync payload" });
      }
      return sendJson(res, 200, {
        ok: true,
        nodeId: NODE_ID,
        updated: merged.updated,
        ...merged.publicStatus,
      });
    }

    if (p === "/api/auth/pin" && req.method === "POST") {
      const body = await readJsonBody(req);
      const p1 = String(body.pin ?? "").replace(/[\s-]+/g, "");
      if (body.confirmPin !== undefined) {
        const p2 = String(body.confirmPin ?? "").replace(/[\s-]+/g, "");
        if (p1 !== p2) {
          return sendJson(res, 400, { ok: false, error: "PINs do not match" });
        }
      }
      let saved;
      try {
        saved = await authStore.setMasterPin(p1);
      } catch (pinErr) {
        return sendJson(res, pinErr.statusCode || 400, { ok: false, error: pinErr.message });
      }
      const replicated = await Promise.race([
        replicateAuthConfigToPeers(saved.syncPayload),
        new Promise((r) => setTimeout(() => r({ ok: null, total: null, timedOut: true }), 3000)),
      ]);
      return sendJson(res, 200, {
        ok: true,
        nodeId: NODE_ID,
        ...saved.publicStatus,
        replicated,
      });
    }

    if (p === "/api/auth/pin" && req.method === "DELETE") {
      const cleared = authStore.clearMasterPin();
      const replicated = await Promise.race([
        replicateAuthConfigToPeers(cleared.syncPayload),
        new Promise((r) => setTimeout(() => r({ ok: null, total: null, timedOut: true }), 3000)),
      ]);
      return sendJson(res, 200, {
        ok: true,
        nodeId: NODE_ID,
        ...cleared.publicStatus,
        replicated,
      });
    }

    if (p === "/api/docs/readme" && req.method === "PUT") {
      const body = await readJsonBody(req);
      const content = body.content;
      if (typeof content !== "string" || !content.trim()) {
        return sendJson(res, 400, { ok: false, error: "README content must be a non-empty string" });
      }
      if (Buffer.byteLength(content, "utf8") > MAX_README_BYTES) {
        return sendJson(res, 413, { ok: false, error: "README exceeds 512 KB limit" });
      }
      if (CLUSTER_REPO_ROOT) {
        const repoReadme = path.join(CLUSTER_REPO_ROOT, "README.md");
        writeFileAtomic(repoReadme, content, 0o644);
        try {
          writeFileAtomic(BUNDLED_README_FILE, content, 0o644);
        } catch {}
        const fresh = await readLocalReadmeSnapshot();
        if (fresh) {
          saveReadmeCache({
            content: fresh.content,
            updatedAt: fresh.updatedAt,
            sourceNodeId: NODE_ID,
            git: fresh.git || null,
          });
          await Promise.race([
            replicateReadmeToPeers(fresh),
            new Promise((r) => setTimeout(r, 1200)),
          ]);
        }
        return sendJson(res, 200, { ...(fresh || {}), ok: true, saved: true });
      }
      for (const peer of findReadmeRepoPeers()) {
        const probe = await fetchPeer(peer, "GET", "/api/docs/readme?localOnly=1", null, { timeoutMs: 2500 }).catch(() => null);
        if (!probe || !probe.ok || !probe.data || probe.data.source !== "repo") continue;
        const putRes = await fetchPeer(peer, "PUT", "/api/docs/readme", { content }, { auth: true, timeoutMs: 8000 });
        if (putRes.ok && putRes.data && putRes.data.ok) {
          saveReadmeCache({
            content: putRes.data.content || content,
            updatedAt: putRes.data.updatedAt,
            sourceNodeId: putRes.data.sourceNodeId || peer.nodeId,
            git: putRes.data.git || null,
          });
          return sendJson(res, 200, {
            ...putRes.data,
            ok: true,
            source: "peer-repo",
            sourceNodeId: putRes.data.sourceNodeId || peer.nodeId,
            servedBy: NODE_ID,
            saved: true,
          });
        }
      }
      return sendJson(res, 503, {
        ok: false,
        error: "No writable workstation repo host is online (ensure an AGY workstation host is running agent v1.10.0+).",
      });
    }

    if (p === "/api/docs/readme/sync" && req.method === "POST") {
      const body = await readJsonBody(req).catch(() => ({}));
      if (typeof body.content === "string" && body.content.trim()) {
        if (Buffer.byteLength(body.content, "utf8") > MAX_README_BYTES) {
          return sendJson(res, 413, { ok: false, error: "README exceeds 512 KB limit" });
        }
        const saved = saveReadmeCache({
          content: body.content,
          updatedAt: body.updatedAt || null,
          sourceNodeId: body.sourceNodeId || NODE_ID,
          git: body.git || null,
        });
        return sendJson(res, 200, { ok: true, nodeId: NODE_ID, cached: true, ...saved });
      }
      const doc = await resolveReadmeDocument({ localOnly: false });
      if (!doc) {
        return sendJson(res, 404, { ok: false, error: "README.md not found on this node or peers" });
      }
      const results = await replicateReadmeToPeers(doc);
      return sendJson(res, 200, {
        ok: true,
        sourceNodeId: doc.sourceNodeId,
        sha256: doc.sha256,
        synced: results.filter((r) => r.ok).length,
        total: results.length,
        results,
      });
    }

    if (p.startsWith("/api/guardian/")) {
      let bodyBuf = null;
      let parsedBody = {};
      if (req.method !== "GET" && req.method !== "HEAD") {
        bodyBuf = await readRawBody(req);
        if (bodyBuf.length) {
          try {
            parsedBody = JSON.parse(bodyBuf.toString("utf8"));
          } catch {
            return sendJson(res, 400, { error: "Invalid JSON body" });
          }
        }
      }
      const prefHost = urlObj.searchParams.get("host") || parsedBody.host || null;
      const acceptMatch = p.match(/^\/api\/guardian\/cogs\/([^/]+)\/accept$/);
      const resetMatch = p.match(/^\/api\/guardian\/cogs\/([^/]+)\/reset$/);

      if (isLocalGuardianHost() && (!prefHost || prefHost === NODE_ID)) {
        if (p === "/api/guardian/run" && req.method === "POST") {
          const out = await guardian.runSweep({
            trigger: parsedBody.trigger || "manual",
            dryRun: Boolean(parsedBody.dryRun),
            model: parsedBody.model || null,
          });
          return sendJson(res, out.busy ? 409 : out.ok ? 200 : 500, out);
        }
        if (p === "/api/guardian/config" && req.method === "POST") {
          return sendJson(res, 200, guardian.updateConfig(parsedBody));
        }
        if (acceptMatch && req.method === "POST") {
          return sendJson(res, 200, guardian.acceptAbsentCog(decodeURIComponent(acceptMatch[1]), parsedBody.reason));
        }
        if (resetMatch && req.method === "POST") {
          return sendJson(res, 200, guardian.resetCog(decodeURIComponent(resetMatch[1])));
        }
      }

      const allowRelay = req.headers["x-agy-hop"] !== "1";
      const target = await resolveAgyTargetPeer(prefHost, allowRelay, { guardianOnly: true });
      if (!target) {
        return sendJson(res, 503, { error: "No online AGY host available for Guardian" });
      }
      if (target.isLocal) {
        return sendJson(res, 404, { error: `Not found: ${req.method} ${p}` });
      }
      return await proxyAgyHttp(
        req,
        res,
        target.peer,
        p + urlObj.search,
        bodyBuf,
        target.relayedVia ? { "X-Agy-Hop": "1" } : {},
        { timeoutMs: p === "/api/guardian/run" ? 135000 : 35000 }
      );
    }

    if (p.startsWith("/api/cmd/")) {
      if (!isAuthorized(req, urlObj)) {
        return sendJson(res, 401, { error: "Unauthorized: valid CLUSTER_TOKEN or session required" });
      }
      if (p === "/api/cmd/catalog" && req.method === "GET") {
        return sendJson(
          res,
          200,
          commandRouter.getCatalog({
            domain: urlObj.searchParams.get("domain") || "",
            surface: urlObj.searchParams.get("surface") || "",
            q: urlObj.searchParams.get("q") || "",
          })
        );
      }
      if (p === "/api/cmd/history" && req.method === "GET") {
        const items = commandRouter.getHistory({
          limit: urlObj.searchParams.get("limit") || 50,
          domain: urlObj.searchParams.get("domain") || "",
          surface: urlObj.searchParams.get("surface") || "",
        });
        return sendJson(res, 200, { ok: true, nodeId: NODE_ID, count: items.length, history: items });
      }
      if (p === "/api/cmd/stream" && req.method === "GET") {
        commandRouter.attachSseStream(req, res);
        return;
      }
      if (req.method === "POST" && (p === "/api/cmd/resolve" || p === "/api/cmd/dispatch")) {
        const bodyBuf = await readRawBody(req);
        let parsedBody = {};
        if (bodyBuf.length) {
          try {
            parsedBody = JSON.parse(bodyBuf.toString("utf8"));
          } catch {
            return sendJson(res, 400, { ok: false, error: "Invalid JSON body" });
          }
        }
        if (p === "/api/cmd/resolve") {
          const out = commandRouter.resolve(parsedBody);
          return sendJson(res, 200, out);
        }
        const out = await commandRouter.dispatch(parsedBody);
        return sendJson(res, out.statusCode || 200, out.reply);
      }
      return sendJson(res, 404, { error: `Not found: ${req.method} ${p}` });
    }

    if (p.startsWith("/api/ai/")) {
      if (!isAuthorized(req, urlObj)) {
        return sendJson(res, 401, { error: "Unauthorized: valid CLUSTER_TOKEN or session required" });
      }
      const contentType = String(req.headers["content-type"] || "").toLowerCase();
      const isBinaryAudio =
        p === "/api/ai/route" &&
        (contentType.includes("audio/") || contentType.includes("application/octet-stream"));
      let bodyBuf = null;
      let parsedBody = {};
      if (req.method !== "GET" && req.method !== "HEAD") {
        bodyBuf = await readRawBody(req);
        if (bodyBuf.length && !isBinaryAudio) {
          try {
            parsedBody = JSON.parse(bodyBuf.toString("utf8"));
          } catch {
            return sendJson(res, 400, { error: "Invalid JSON body" });
          }
        }
      }

      const prefHost = urlObj.searchParams.get("host") || parsedBody.host || null;
      if (agyCore.isAvailable() && (!prefHost || prefHost === NODE_ID)) {
        if (p === "/api/ai/threads" && req.method === "GET") {
          const threads = contextStore.listThreads({
            status: urlObj.searchParams.get("status") || null,
            limit: urlObj.searchParams.get("limit") || 50,
          });
          return sendJson(res, 200, {
            ok: true,
            hostNodeId: NODE_ID,
            activeThreadId: contextStore.getActiveThreadId(),
            threads,
          });
        }
        if (p === "/api/ai/threads" && req.method === "POST") {
          const thread = contextStore.createThread(parsedBody);
          return sendJson(res, 201, { ok: true, hostNodeId: NODE_ID, thread });
        }
        if (p === "/api/ai/active-thread" && req.method === "GET") {
          return sendJson(res, 200, {
            ok: true,
            hostNodeId: NODE_ID,
            activeThreadId: contextStore.getActiveThreadId(),
            thread: contextStore.getActiveThread(),
            defaultSessionId: agyCore.getDefaultSessionId(),
          });
        }
        if (p === "/api/ai/active-thread" && req.method === "POST") {
          const out = contextStore.setActiveThread(parsedBody.threadId || null);
          if (out.notFound) return sendJson(res, 404, { error: "Thread not found" });
          contextRouter.publishActiveThreadState(out.thread || null);
          return sendJson(res, 200, {
            ok: true,
            hostNodeId: NODE_ID,
            activeThreadId: out.activeThreadId,
            thread: out.thread,
            defaultSessionId: agyCore.getDefaultSessionId(),
          });
        }

        const aiHandoffMatch = p.match(/^\/api\/ai\/threads\/([^/]+)\/handoff$/);
        if (aiHandoffMatch && req.method === "POST") {
          const threadId = decodeURIComponent(aiHandoffMatch[1]);
          const out = await contextRouter.handoffThread(threadId, parsedBody);
          return sendJson(res, out.statusCode || (out.ok ? 200 : 404), { hostNodeId: NODE_ID, ...out });
        }

        const aiThreadMatch = p.match(/^\/api\/ai\/threads\/([^/]+)$/);
        if (aiThreadMatch && req.method === "GET") {
          const thread = contextStore.getThread(decodeURIComponent(aiThreadMatch[1]));
          return thread
            ? sendJson(res, 200, { ok: true, hostNodeId: NODE_ID, thread })
            : sendJson(res, 404, { error: "Thread not found" });
        }
        if (aiThreadMatch && req.method === "PATCH") {
          const thread = contextStore.patchThread(decodeURIComponent(aiThreadMatch[1]), parsedBody);
          return thread
            ? sendJson(res, 200, { ok: true, hostNodeId: NODE_ID, thread })
            : sendJson(res, 404, { error: "Thread not found" });
        }
        if (aiThreadMatch && req.method === "DELETE") {
          const deleted = contextStore.deleteThread(decodeURIComponent(aiThreadMatch[1]));
          return deleted
            ? sendJson(res, 200, { ok: true, deleted: true })
            : sendJson(res, 404, { error: "Thread not found" });
        }

        if (p === "/api/ai/route" && req.method === "POST") {
          if (isBinaryAudio) {
            const sampleRate =
              parseInt(urlObj.searchParams.get("rate") || req.headers["x-sample-rate"] || "16000", 10) || 16000;
            const out = await contextRouter.routeAudio(bodyBuf, {
              surface: req.headers["x-ai-surface"] || urlObj.searchParams.get("surface") || "esp-voice",
              deviceId: req.headers["x-device-id"] || urlObj.searchParams.get("device") || "esp-echo-whisper",
              roomId: req.headers["x-room-id"] || urlObj.searchParams.get("room") || null,
              threadId: req.headers["x-thread-id"] || urlObj.searchParams.get("threadId") || null,
              replySink: req.headers["x-reply-sink"] || urlObj.searchParams.get("replySink") || "",
              sessionPolicy: req.headers["x-session-policy"] || urlObj.searchParams.get("sessionPolicy") || "",
              sampleRate,
            });
            return sendJson(res, out.statusCode || 202, out);
          }
          const out = await contextRouter.route(parsedBody);
          return sendJson(res, out.statusCode || 202, out);
        }

        const aiStreamMatch = p.match(/^\/api\/ai\/stream\/([^/]+)$/);
        if (aiStreamMatch && req.method === "GET") {
          const ok = contextRouter.attachSseStream(req, res, decodeURIComponent(aiStreamMatch[1]));
          if (!ok) return sendJson(res, 404, { error: "AI run not found" });
          return;
        }

        const aiCancelMatch = p.match(/^\/api\/ai\/runs\/([^/]+)\/cancel$/);
        if (aiCancelMatch && req.method === "POST") {
          const out = contextRouter.cancelRun(decodeURIComponent(aiCancelMatch[1]));
          return out.notFound ? sendJson(res, 404, { error: "AI run not found" }) : sendJson(res, 200, out);
        }
      }

      const allowRelay = req.headers["x-agy-hop"] !== "1";
      const target = await resolveAgyTargetPeer(prefHost, allowRelay);
      if (!target) {
        return sendJson(res, 503, { error: "No online AGY host available in cluster" });
      }
      if (target.isLocal) {
        return sendJson(res, 404, { error: `Not found: ${req.method} ${p}` });
      }
      return await proxyAgyHttp(
        req,
        res,
        target.peer,
        p + urlObj.search,
        bodyBuf,
        target.relayedVia ? { "X-Agy-Hop": "1" } : {},
        p === "/api/ai/route" ? { timeoutMs: 60000 } : {}
      );
    }

    if (p.startsWith("/api/agy/")) {
      const contentType = String(req.headers["content-type"] || "").toLowerCase();
      const isBinaryAudio =
        (p === "/api/agy/whisper" || p === "/api/agy/transcribe") &&
        (contentType.includes("audio/") || contentType.includes("application/octet-stream"));
      let bodyBuf = null;
      let parsedBody = {};
      if (req.method !== "GET" && req.method !== "HEAD") {
        bodyBuf = await readRawBody(req);
        if (bodyBuf.length && !isBinaryAudio) {
          try {
            parsedBody = JSON.parse(bodyBuf.toString("utf8"));
          } catch {
            return sendJson(res, 400, { error: "Invalid JSON body" });
          }
        }
      }

      const prefHost = urlObj.searchParams.get("host") || parsedBody.host || null;
      const runStreamMatch = p.match(/^\/api\/agy\/stream\/([^/]+)$/);
      const runCancelMatch = p.match(/^\/api\/agy\/runs\/([^/]+)\/cancel$/);
      const sessAckMatch = p.match(/^\/api\/agy\/sessions\/([^/]+)\/ack$/);
      const sessDefaultMatch = p.match(/^\/api\/agy\/sessions\/([^/]+)\/default$/);
      const sessRestoreMatch = p.match(/^\/api\/agy\/sessions\/([^/]+)\/restore$/);
      const sessDelMatch = p.match(/^\/api\/agy\/sessions\/([^/]+)$/);
      const queueDelMatch = p.match(/^\/api\/agy\/queue\/([^/]+)$/);

      const hasAnyLocalHarness = agyCore.isAvailable() || agentHarness.detectHarnesses().some((h) => h.installed);
      if (p === "/api/agy/harness" && req.method === "POST" && hasAnyLocalHarness && (!prefHost || prefHost === NODE_ID)) {
        const out = agyCore.setActiveHarness(parsedBody.harness);
        if (!out.ok) {
          return sendJson(res, 400, { hostNodeId: NODE_ID, ...out });
        }
        const modelsRes = await agyCore.listModels(true);
        return sendJson(res, 200, { hostNodeId: NODE_ID, ...out, models: modelsRes });
      }

      if (agyCore.isAvailable() && (!prefHost || prefHost === NODE_ID)) {
        if (p === "/api/agy/transcribe" && req.method === "POST") {
          const sampleRate = parseInt(
            urlObj.searchParams.get("rate") ||
              req.headers["x-sample-rate"] ||
              parsedBody.sampleRate ||
              "16000",
            10
          ) || 16000;
          let audioBuf = null;
          if (isBinaryAudio) {
            audioBuf = bodyBuf;
          } else if (parsedBody.audioBase64) {
            audioBuf = Buffer.from(String(parsedBody.audioBase64), "base64");
          }
          if (!audioBuf || !audioBuf.length) {
            return sendJson(res, 400, { ok: false, error: "Empty audio payload", hostNodeId: NODE_ID });
          }
          const isWav = audioBuf.length >= 44 && audioBuf.subarray(0, 4).toString("ascii") === "RIFF";
          const pcmBuf = isWav ? audioBuf.subarray(44) : audioBuf;
          const stats = computePcm16Stats(pcmBuf, sampleRate);
          const wavBuf = isWav ? audioBuf : pcm16ToWavBuffer(audioBuf, sampleRate);
          try {
            const tr = await transcribeWithWhisper(wavBuf, { rms: stats.rms });
            return sendJson(res, 200, {
              ok: true,
              transcript: tr.text || "",
              durationMs: tr.durationMs || 0,
              audioDurationSec: stats.durationSec || 0,
              rms: stats.rms || 0,
              hostNodeId: NODE_ID,
            });
          } catch (err) {
            return sendJson(res, 503, {
              ok: false,
              error: err && err.message ? err.message : String(err),
              hostNodeId: NODE_ID,
            });
          }
        }
        if (p === "/api/agy/whisper" && req.method === "POST") {
          const sampleRate = parseInt(
            urlObj.searchParams.get("rate") ||
              req.headers["x-sample-rate"] ||
              parsedBody.sampleRate ||
              "16000",
            10
          ) || 16000;
          const reqSessionId = urlObj.searchParams.get("sessionId") || parsedBody.sessionId || null;
          let audioBuf = null;
          if (isBinaryAudio) {
            audioBuf = bodyBuf;
          } else if (parsedBody.audioBase64) {
            audioBuf = Buffer.from(String(parsedBody.audioBase64), "base64");
          }
          if (!audioBuf || !audioBuf.length) {
            return sendJson(res, 400, { error: "Empty audio payload" });
          }
          const devName =
            req.headers["x-device-id"] || urlObj.searchParams.get("device") || parsedBody.deviceId || "esp-echo-whisper";
          const roomId = req.headers["x-room-id"] || urlObj.searchParams.get("room") || parsedBody.roomId || null;
          const reqThreadId =
            req.headers["x-thread-id"] || urlObj.searchParams.get("threadId") || parsedBody.threadId || null;
          const replySink =
            req.headers["x-reply-sink"] || urlObj.searchParams.get("replySink") || parsedBody.replySink || "";
          const fastPathEnabled = parsedBody.fastPath !== false && urlObj.searchParams.get("fastPath") !== "0";

          const out = await contextRouter.routeAudio(audioBuf, {
            surface: req.headers["x-ai-surface"] || "esp-voice",
            deviceId: devName,
            roomId,
            threadId: reqThreadId,
            replySink,
            sessionId: reqSessionId,
            useDefaultSession: parsedBody.useDefaultSession !== false,
            workspace: parsedBody.workspace || null,
            model: parsedBody.model || null,
            mode: parsedBody.mode || "auto",
            fastPath: fastPathEnabled,
            sampleRate,
            onWavDebug: (wavBuf, audioStats) => {
              console.log(
                `[whisper] device=${devName} samples=${audioStats.samples} dur=${audioStats.durationSec}s rms=${audioStats.rms} peak=${audioStats.peak}`
              );
              try {
                const dbgDir = path.join(CLUSTER_DIR, "whisper");
                fs.mkdirSync(dbgDir, { recursive: true });
                fs.writeFileSync(path.join(dbgDir, "last-whisper.wav"), wavBuf);
              } catch {}
            },
          });
          return sendJson(res, out.statusCode || 202, out);
        }
        if (p === "/api/agy/voice-command" && req.method === "POST") {
          const text = String(parsedBody.text || "");
          const dryRun = Boolean(parsedBody.dryRun);
          const surface = String(parsedBody.surface || req.headers["x-ai-surface"] || "pocket-call").trim();
          const resolved = commandRouter.resolve({
            intent: text,
            source: { surface, actor: "user" },
            options: { dryRun, confirmCritical: Boolean(parsedBody.confirmCritical) },
          });
          if (!resolved || !resolved.matched) {
            return sendJson(res, 200, { ok: true, matched: false, transcript: text });
          }
          if (dryRun) {
            const fastCmd = resolved.voiceFastCmd || (resolved.envelope && resolved.envelope.params && resolved.envelope.params.parsed);
            if (fastCmd) {
              const toDryIntent = (c) => ({
                kind: c.kind || "light",
                targetId: c.targetId,
                label: c.label,
                state: c.state,
                brightness: c.brightness,
                color: c.color || null,
                colorTemp: c.colorTemp ?? null,
                colorTempKelvin: c.colorTempKelvin ?? null,
                colorTempLabel: c.colorTempLabel || null,
                z2mTargets: c.z2mTargets,
                haEntities: c.haEntities,
                ...(Array.isArray(c.actions)
                  ? { sequential: Boolean(c.sequential), actions: c.actions.map(toDryIntent) }
                  : {}),
              });
              return sendJson(res, 200, {
                ok: true,
                matched: true,
                dryRun: true,
                transcript: text,
                intent: toDryIntent(fastCmd),
              });
            }
            return sendJson(res, 200, {
              ok: true,
              matched: true,
              dryRun: true,
              transcript: text,
              intent: { actionId: resolved.actionDef.id, params: resolved.envelope.params },
            });
          }
          const disp = await commandRouter.dispatch({
            actionId: resolved.actionDef.id,
            params: resolved.envelope.params,
            source: resolved.envelope.source,
            options: resolved.envelope.options,
          });
          const reply = disp.reply || {};
          const inner = reply.result && typeof reply.result === "object" ? reply.result : {};
          if (reply.ok) {
            console.log(
              `[voice-fast] action=${resolved.actionDef.id} transcript=${JSON.stringify(text)} -> ${reply.summary} (${reply.latencyMs}ms)`
            );
          } else {
            console.warn(
              `[voice-fast] failed for ${JSON.stringify(text)}: ${reply.error || reply.warning || "unknown error"}`
            );
          }
          return sendJson(res, reply.ok ? 200 : disp.statusCode === 409 || disp.statusCode === 403 ? disp.statusCode : 502, {
            ...inner,
            ok: Boolean(reply.ok),
            matched: true,
            fastPath: true,
            summary: inner.summary || reply.summary,
            spokenSummary: inner.spokenSummary || reply.summary,
            durationMs: inner.durationMs ?? reply.latencyMs ?? 0,
            transcript: text,
            ...(reply.requiresConfirmation ? { requiresConfirmation: true, warning: reply.warning } : {}),
            ...(reply.policyDenied ? { policyDenied: true } : {}),
            ...(reply.error && !reply.ok ? { error: reply.error } : {}),
          });
        }
        if (p === "/api/agy/default-session" && req.method === "POST") {
          const out = agyCore.setDefaultSession(parsedBody.sessionId || null);
          if (!out.notFound) {
            contextStore.syncFromAgyDefaultSession(out.defaultSessionId);
          }
          return out.notFound
            ? sendJson(res, 404, { error: "Session not found" })
            : sendJson(res, 200, { hostNodeId: NODE_ID, ...out });
        }
        if (p === "/api/agy/notify" && req.method === "POST") {
          const out = agyCore.updatePushConfig(parsedBody);
          return sendJson(res, 200, { hostNodeId: NODE_ID, ...out });
        }
        if (p === "/api/agy/economy" && req.method === "POST") {
          const economy = agyCore.updateEconomyConfig(parsedBody);
          return sendJson(res, 200, { ok: true, hostNodeId: NODE_ID, economy });
        }
        if (p === "/api/agy/notify/test" && req.method === "POST") {
          const out = await agyCore.sendTestPush(parsedBody);
          return sendJson(res, out.ok ? 200 : 400, { hostNodeId: NODE_ID, ...out });
        }
        if (p === "/api/agy/notify/send" && req.method === "POST") {
          const out = await agyCore.sendCustomPush(parsedBody);
          return sendJson(res, out.ok ? 200 : 400, { hostNodeId: NODE_ID, ...out });
        }
        if (p === "/api/agy/push/subscribe" && req.method === "POST") {
          const out = agyCore.subscribeWebPush({
            subscription: parsedBody.subscription || parsedBody,
            label: parsedBody.label,
            userAgent: req.headers["user-agent"] || "",
          });
          return sendJson(res, out.ok ? 200 : 400, { hostNodeId: NODE_ID, ...out });
        }
        if (p === "/api/agy/push/unsubscribe" && req.method === "POST") {
          const out = agyCore.unsubscribeWebPush(parsedBody.endpoint);
          return sendJson(res, out.ok ? 200 : 400, { hostNodeId: NODE_ID, ...out });
        }
        if (p === "/api/agy/push/deliver" && req.method === "POST") {
          const out = await agyCore.deliverWebPush(parsedBody);
          return sendJson(res, out.ok ? 200 : 502, { hostNodeId: NODE_ID, ...out });
        }
        if (p === "/api/agy/push/apns/config" && req.method === "POST") {
          const out = agyCore.configureApns(parsedBody);
          return sendJson(res, out.ok ? 200 : 400, { hostNodeId: NODE_ID, ...out });
        }
        if (p === "/api/agy/push/apns/register" && req.method === "POST") {
          const out = agyCore.registerApnsDevice(parsedBody);
          return sendJson(res, out.ok ? 200 : 400, { hostNodeId: NODE_ID, ...out });
        }
        if (p === "/api/agy/push/apns/unregister" && req.method === "POST") {
          const out = agyCore.unregisterApnsDevice(parsedBody);
          return sendJson(res, out.ok ? 200 : 400, { hostNodeId: NODE_ID, ...out });
        }
        if (p === "/api/agy/push/apns/test" && req.method === "POST") {
          const out = await agyCore.sendApnsTestPush(parsedBody);
          return sendJson(res, out.ok ? 200 : out.skipped ? 400 : 502, { hostNodeId: NODE_ID, ...out });
        }
        if (sessDefaultMatch && req.method === "POST") {
          const sid = decodeURIComponent(sessDefaultMatch[1]);
          const enable = parsedBody.enabled !== false;
          const targetId = enable ? sid : agyCore.getDefaultSessionId() === sid ? null : agyCore.getDefaultSessionId();
          const out = agyCore.setDefaultSession(targetId);
          if (!out.notFound) {
            contextStore.syncFromAgyDefaultSession(out.defaultSessionId);
          }
          return out.notFound
            ? sendJson(res, 404, { error: "Session not found" })
            : sendJson(res, 200, { hostNodeId: NODE_ID, ...out });
        }
        if (p === "/api/agy/sessions" && req.method === "POST") {
          const sess = agyCore.createSession(parsedBody);
          return sendJson(res, 201, { ok: true, hostNodeId: NODE_ID, session: sess });
        }
        if (p === "/api/agy/sessions/ack-all" && req.method === "POST") {
          return sendJson(res, 200, { hostNodeId: NODE_ID, ...agyCore.ackAllSessions() });
        }
        if (sessAckMatch && req.method === "POST") {
          const out = agyCore.ackSession(decodeURIComponent(sessAckMatch[1]), parsedBody);
          return out.notFound ? sendJson(res, 404, { error: "Session not found" }) : sendJson(res, 200, { hostNodeId: NODE_ID, ...out });
        }
        if (sessRestoreMatch && req.method === "POST") {
          const out = agyCore.restoreSession(decodeURIComponent(sessRestoreMatch[1]));
          return out.notFound ? sendJson(res, 404, { error: "Session not found" }) : sendJson(res, 200, { hostNodeId: NODE_ID, ...out });
        }
        if (sessDelMatch && req.method === "DELETE") {
          const sid = decodeURIComponent(sessDelMatch[1]);
          const hard =
            urlObj.searchParams.get("hard") === "1" ||
            urlObj.searchParams.get("hard") === "true" ||
            parsedBody.hard === true;
          const existing = agyCore.getSession(sid);
          const deleted = agyCore.deleteSession(sid, { hard });
          if (!deleted) return sendJson(res, 404, { error: "Session not found" });
          const hidden = Boolean(!hard && existing && !existing.ephemeral);
          return sendJson(res, 200, {
            ok: true,
            deleted: true,
            hidden,
            ...(hidden ? { session: agyCore.getSession(sid) } : {}),
          });
        }
        if (p === "/api/agy/chat" && req.method === "POST") {
          const started = agyCore.startChatTurn(parsedBody);
          return sendJson(res, 202, { ok: true, ...started });
        }
        if (runStreamMatch && req.method === "GET") {
          const ok = agyCore.attachSseStream(req, res, decodeURIComponent(runStreamMatch[1]));
          if (!ok) return sendJson(res, 404, { error: "AGY run not found" });
          return;
        }
        if (runCancelMatch && req.method === "POST") {
          const cancelled = agyCore.cancelRun(decodeURIComponent(runCancelMatch[1]));
          return cancelled.notFound ? sendJson(res, 404, { error: "AGY run not found" }) : sendJson(res, 200, cancelled);
        }
        if (p === "/api/agy/queue" && req.method === "POST") {
          const job = agyCore.enqueueJob(parsedBody);
          return sendJson(res, 201, { ok: true, hostNodeId: NODE_ID, job });
        }
        if (queueDelMatch && req.method === "DELETE") {
          const out = agyCore.cancelJob(decodeURIComponent(queueDelMatch[1]));
          return out.notFound ? sendJson(res, 404, { error: "Queue job not found" }) : sendJson(res, 200, out);
        }
      }

      const allowRelay = req.headers["x-agy-hop"] !== "1";
      const target = await resolveAgyTargetPeer(prefHost, allowRelay);
      if (!target) {
        return sendJson(res, 503, { error: "No online AGY host available in cluster" });
      }
      if (target.isLocal) {
        return sendJson(res, 404, { error: `Not found: ${req.method} ${p}` });
      }
      return await proxyAgyHttp(
        req,
        res,
        target.peer,
        p + urlObj.search,
        bodyBuf,
        target.relayedVia ? { "X-Agy-Hop": "1" } : {},
        p === "/api/agy/whisper" || p === "/api/agy/transcribe" ? { timeoutMs: 60000 } : {}
      );
    }

    if (p === "/api/watch/telemetry" && req.method === "POST") {
      const body = await readJsonBody(req);
      watchTelemetryState = {
        ...watchTelemetryState,
        watchName: typeof body.watchName === "string" && body.watchName.trim() ? body.watchName.trim().slice(0, 64) : watchTelemetryState.watchName,
        battery: typeof body.battery === "number" ? body.battery : watchTelemetryState.battery,
        charging: typeof body.charging === "boolean" ? body.charging : watchTelemetryState.charging,
        battMv: typeof body.battMv === "number" ? body.battMv : watchTelemetryState.battMv,
        steps: typeof body.steps === "number" ? body.steps : watchTelemetryState.steps,
        wifi: typeof body.wifi === "boolean" ? body.wifi : watchTelemetryState.wifi,
        firmware: typeof body.firmware === "string" && body.firmware.trim() ? body.firmware.trim().slice(0, 32) : watchTelemetryState.firmware,
        bridgeReady: typeof body.bridgeReady === "boolean" ? body.bridgeReady : true,
        zigbeeEventsRelayed: typeof body.zigbeeEventsRelayed === "number" ? body.zigbeeEventsRelayed : watchTelemetryState.zigbeeEventsRelayed,
        via: typeof body.via === "string" && body.via.trim() ? body.via.trim().slice(0, 32) : "ios-ble",
        updatedAt: new Date().toISOString(),
      };
      persistWatchTelemetry();
      return sendJson(res, 200, { ok: true, watch: watchTelemetryState });
    }

    if (p === "/api/watch/action" && req.method === "POST") {
      const body = await readJsonBody(req);
      const action = String(body.action || "").trim();
      if (!action) {
        return sendJson(res, 400, { ok: false, error: "Missing action" });
      }
      if (action === "ping-polly") {
        const ov = await getClusterOverview({ markServed: false }).catch(() => null);
        const nodes = (ov && Array.isArray(ov.nodes)) ? ov.nodes : [];
        const online = nodes.filter((n) => n && n.online).length;
        return sendJson(res, 200, {
          ok: true,
          action,
          message: nodes.length ? `${online}/${nodes.length} nodes online` : "Polly online",
        });
      }
      try {
        const resolved = commandRouter.resolve({
          intent: action,
          source: { surface: "watch", actor: "user" },
          options: { dryRun: false },
        });
        if (resolved && resolved.matched) {
          return sendJson(res, 200, {
            ok: true,
            action,
            message: resolved.label || "Command dispatched",
          });
        }
      } catch {}
      return sendJson(res, 200, { ok: true, action, message: `Action received: ${action}` });
    }

    if (p === "/api/watch/zigbee/event" && req.method === "POST") {
      const body = await readJsonBody(req);
      const receivedAt = new Date().toISOString();
      const seq = typeof body.seq === "number" ? body.seq : 0;
      watchTelemetryState = {
        ...watchTelemetryState,
        zigbeeEventsRelayed: (Number(watchTelemetryState.zigbeeEventsRelayed) || 0) + 1,
        lastZigbeeEvent: {
          seq,
          ieee: String(body.ieee || "").slice(0, 32),
          cluster: String(body.cluster || "").slice(0, 32),
          receivedAt,
        },
        updatedAt: receivedAt,
      };
      persistWatchTelemetry();
      return sendJson(res, 200, { ok: true, seq, receivedAt });
    }

    if (p === "/api/apps/drawer/sync" && req.method === "POST") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, appDrawerStore.mergeFromPeer(body));
    }

    if (p === "/api/energy/refresh" && req.method === "POST") {
      const refRes = energyMonitor.refreshNow();
      await new Promise((r) => setTimeout(r, 400));
      return sendJson(res, 200, { refresh: refRes, snapshot: energyMonitor.getSnapshot() });
    }

    if (p === "/api/energy/config" && req.method === "POST") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, energyMonitor.updateConfig(body));
    }

    if (p === "/api/cluster/broadcast" && req.method === "POST") {
      return await handleClusterBroadcast(req, res);
    }

    if (p === "/api/cluster/dispatch" && req.method === "POST") {
      return await handleClusterDispatch(req, res);
    }

    if (p === "/api/system/cleanup" && req.method === "POST") {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await runLocalCleanup({ includePrevBackups: body.includePrevBackups === true });
      computeClusterOverviewData().catch(() => {});
      return sendJson(res, 200, result);
    }

    if (p === "/api/cluster/cleanup" && req.method === "POST") {
      return await handleClusterCleanup(req, res);
    }

    const clusterAppActionMatch = p.match(/^\/api\/cluster\/apps\/([^/]+)\/([^/]+)$/);
    if (clusterAppActionMatch && req.method === "POST") {
      return await handleClusterAppAction(
        req,
        res,
        decodeURIComponent(clusterAppActionMatch[1]),
        decodeURIComponent(clusterAppActionMatch[2])
      );
    }

    const clusterProxyMatch = p.match(/^\/api\/cluster\/nodes\/([^/]+)\/proxy$/);
    if (clusterProxyMatch && req.method === "POST") {
      return await handleClusterNodeProxy(req, res, decodeURIComponent(clusterProxyMatch[1]));
    }

    if (p === "/api/apps" && req.method === "POST") {
      return await handleCreateApp(req, res);
    }

    const appRollbackMatch = p.match(/^\/api\/apps\/([^/]+)\/rollback$/);
    if (appRollbackMatch && req.method === "POST") {
      return await handleRollbackApp(res, decodeURIComponent(appRollbackMatch[1]));
    }

    const appEnvMatch = p.match(/^\/api\/apps\/([^/]+)\/env$/);
    if (appEnvMatch && req.method === "POST") {
      return await handleUpdateAppEnv(req, res, decodeURIComponent(appEnvMatch[1]));
    }

    const appDeleteMatch = p.match(/^\/api\/apps\/([^/]+)$/);
    if (appDeleteMatch && req.method === "DELETE") {
      return await handleDeleteApp(req, res, decodeURIComponent(appDeleteMatch[1]), urlObj);
    }

    const dockerLogsMatch = p.match(/^\/api\/docker\/containers\/([^/]+)\/logs$/);
    if (dockerLogsMatch && req.method === "GET") {
      const lines = urlObj.searchParams.get("lines") || "100";
      const out = await dockerApps.getContainerLogs(decodeURIComponent(dockerLogsMatch[1]), lines);
      return sendJson(res, out.statusCode || (out.ok ? 200 : 500), out);
    }

    const dockerActionMatch = p.match(/^\/api\/docker\/containers\/([^/]+)\/([^/]+)$/);
    if (dockerActionMatch && req.method === "POST") {
      const cName = decodeURIComponent(dockerActionMatch[1]);
      const action = decodeURIComponent(dockerActionMatch[2]);
      const out = await dockerApps.runContainerAction(cName, action);
      computeClusterOverviewData().catch(() => {});
      return sendJson(res, out.statusCode || (out.ok ? 200 : 500), out);
    }

    if (p === "/api/exec" && req.method === "POST") {
      return await handleExec(req, res);
    }

    if (p === "/api/jobs" && req.method === "GET") {
      const list = Array.from(jobs.values()).map(sanitizeJob);
      return sendJson(res, 200, { jobs: list });
    }

    const jobMatch = p.match(/^\/api\/jobs\/([a-f0-9]+)$/);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) return sendJson(res, 404, { error: "Job not found" });
      if (req.method === "GET") {
        return sendJson(res, 200, sanitizeJob(job));
      }
      if (req.method === "DELETE") {
        if (job._proc) {
          job.status = "killed";
          try {
            job._proc.kill("SIGTERM");
            setTimeout(() => {
              try {
                if (job._proc) job._proc.kill("SIGKILL");
              } catch {}
            }, 1500);
          } catch {}
        }
        return sendJson(res, 200, { ok: true, jobId: job.jobId, status: job.status });
      }
    }

    if (p === "/api/services" && req.method === "GET") {
      return await handleServicesList(res);
    }
    if (p === "/api/services" && req.method === "POST") {
      return await handleCreateService(req, res);
    }

    const svcLogsStreamMatch = p.match(/^\/api\/services\/([^/]+)\/logs\/stream$/);
    if (svcLogsStreamMatch && req.method === "GET") {
      return handleServiceLogsStream(req, res, decodeURIComponent(svcLogsStreamMatch[1]));
    }

    const svcLogsMatch = p.match(/^\/api\/services\/([^/]+)\/logs$/);
    if (svcLogsMatch && req.method === "GET") {
      return handleServiceLogs(res, decodeURIComponent(svcLogsMatch[1]), urlObj);
    }

    const svcActionMatch = p.match(/^\/api\/services\/([^/]+)\/([^/]+)$/);
    if (svcActionMatch && req.method === "POST") {
      return await handleServiceAction(
        req,
        res,
        decodeURIComponent(svcActionMatch[1]),
        decodeURIComponent(svcActionMatch[2])
      );
    }

    const svcDeleteMatch = p.match(/^\/api\/services\/([^/]+)$/);
    if (svcDeleteMatch && req.method === "DELETE") {
      return await handleDeleteService(res, decodeURIComponent(svcDeleteMatch[1]));
    }

    if (p === "/api/files") {
      const rel = urlObj.searchParams.get("path") || ".";
      const target = resolveHomePath(rel);

      if (req.method === "GET") {
        if (!fs.existsSync(target)) return sendJson(res, 404, { error: "Path not found" });
        const st = fs.statSync(target);
        if (st.isDirectory()) {
          const entries = fs.readdirSync(target, { withFileTypes: true }).map((d) => {
            let size = null;
            try {
              if (d.isFile()) size = fs.statSync(path.join(target, d.name)).size;
            } catch {}
            return {
              name: d.name,
              type: d.isDirectory() ? "dir" : d.isSymbolicLink() ? "symlink" : "file",
              size,
            };
          });
          return sendJson(res, 200, { path: rel, type: "dir", entries });
        }
        if (st.size > 2 * 1024 * 1024) {
          return sendJson(res, 413, { error: "File exceeds 2 MB API read limit", size: st.size });
        }
        const enc = urlObj.searchParams.get("encoding") === "base64" ? "base64" : "utf8";
        const content = fs.readFileSync(target).toString(enc);
        return sendJson(res, 200, { path: rel, type: "file", encoding: enc, size: st.size, content });
      }

      if (req.method === "PUT") {
        const body = await readJsonBody(req);
        if (body.content === undefined || body.content === null) {
          return sendJson(res, 400, { error: "Missing content" });
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const enc = body.encoding === "base64" ? "base64" : "utf8";
        fs.writeFileSync(target, Buffer.from(String(body.content), enc));
        if (body.mode) {
          fs.chmodSync(target, parseInt(String(body.mode), 8));
        }
        return sendJson(res, 200, { ok: true, path: rel, bytes: fs.statSync(target).size });
      }

      if (req.method === "DELETE") {
        const forbidden = new Set([HOME, path.join(HOME, ".ssh"), path.join(HOME, ".cluster")]);
        if (forbidden.has(target)) {
          return sendJson(res, 403, { error: "Refusing to delete protected path" });
        }
        if (!fs.existsSync(target)) return sendJson(res, 404, { error: "Path not found" });
        fs.rmSync(target, { recursive: true, force: true });
        return sendJson(res, 200, { ok: true, deleted: rel });
      }
    }

    if (p === "/api/deploy" && req.method === "POST") {
      return await handleDeploy(req, res);
    }

    const hwMatch = p.match(/^\/api\/hardware\/([^/]+)$/);
    if (hwMatch && req.method === "POST") {
      return await handleHardware(req, res, decodeURIComponent(hwMatch[1]));
    }

    if (p.startsWith("/api/android/")) {
      const sub = p.slice("/api/android".length) + urlObj.search;
      return await proxyToBridge(req, res, sub || "/info");
    }

    if (p.startsWith("/api/bt/")) {
      const sub = p.slice("/api".length) + urlObj.search;
      return await proxyToBridge(req, res, sub);
    }

    return sendJson(res, 404, { error: `Not found: ${req.method} ${p}` });
  } catch (err) {
    const code = err.statusCode || 500;
    return sendJson(res, code, { error: err.message || "Internal error" });
  }
}

function handleUpgrade(req, socket, head) {
  try {
    const urlObj = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
    const appMatch = appsProxy.matchAppRequest(req, urlObj.pathname, urlObj.search, getCurrentClusterApps(), getOwnHosts());
    if (!appMatch || appMatch.redirectTo) {
      socket.destroy();
      return;
    }
    const isPrivateApp = Boolean(appMatch.app && (appMatch.app.authRequired || appMatch.app.private));
    if (isPrivateApp && !isAuthorized(req, urlObj)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const net = getNetworkSummary();
    const upstream = appsProxy.selectUpstream(
      appMatch.app,
      NODE_ID,
      cachedTelemetry.services,
      net.lanIp,
      Boolean(net.tailscaleIp)
    );
    if (!upstream) {
      socket.destroy();
      return;
    }
    if (upstream.viaAgent && req.headers["x-pocket-cloud-relay-hop"]) {
      socket.destroy();
      return;
    }
    appsProxy.proxyUpgradeRequest(req, socket, head, upstream, appMatch.targetPath, {
      clusterToken: CLUSTER_TOKEN,
      originalPath: urlObj.pathname + (urlObj.search || ""),
      stripAuth: isPrivateApp,
    });
  } catch {
    try {
      socket.destroy();
    } catch {}
  }
}

async function reloadTlsServer() {
  if (!fs.existsSync(TLS_CERT_FILE) || !fs.existsSync(TLS_KEY_FILE)) {
    return { ok: false, error: "Missing server.crt or server.key in ~/.cluster/tls", httpsPort: null };
  }
  const key = fs.readFileSync(TLS_KEY_FILE);
  const cert = fs.readFileSync(TLS_CERT_FILE);
  if (httpsServer && httpsActive) {
    httpsServer.setSecureContext({ key, cert });
    return { ok: true, reloaded: true, httpsPort: HTTPS_PORT, httpsUrl: `https://${HA_HOSTNAME}:${HTTPS_PORT}` };
  }
  try {
    httpsServer = https.createServer({ key, cert }, handleRequest);
    httpsServer.keepAliveTimeout = 65000;
    httpsServer.headersTimeout = 66000;
    httpsServer.on("upgrade", handleUpgrade);
    await new Promise((resolve, reject) => {
      httpsServer.once("error", reject);
      httpsServer.listen(HTTPS_PORT, BIND_HOST, () => {
        httpsServer.removeListener("error", reject);
        httpsActive = true;
        resolve();
      });
    });
    console.log(`[cluster-agent] v${VERSION} node=${NODE_ID} HTTPS listening on https://${BIND_HOST}:${HTTPS_PORT}`);
    return { ok: true, started: true, httpsPort: HTTPS_PORT, httpsUrl: `https://${HA_HOSTNAME}:${HTTPS_PORT}` };
  } catch (err) {
    httpsActive = false;
    httpsServer = null;
    return { ok: false, error: err && err.message ? err.message : String(err), httpsPort: null };
  }
}

const server = http.createServer(handleRequest);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.on("upgrade", handleUpgrade);

server.listen(PORT, BIND_HOST, () => {
  console.log(`[cluster-agent] v${VERSION} node=${NODE_ID} listening on http://${BIND_HOST}:${PORT} (ha=${HA_HOSTNAME})`);
  reloadTlsServer().catch(() => {});
  if (MQTT_SENSORS_ENABLED) {
    sensorPublisher.start();
  }
  if (aiBus && typeof aiBus.start === "function") {
    aiBus.start();
  }
  if (agyCore.isAvailable()) {
    agyCore.scheduleAutoResume(2500);
  }
  startGoogleHomeKeepalive();
});

let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[cluster-agent] Received ${signal}, shutting down cleanly...`);
  try {
    stopGoogleHomeKeepalive();
  } catch {}
  try {
    if (agyCore && typeof agyCore.shutdown === "function") {
      agyCore.shutdown();
    }
  } catch {}
  try {
    if (sensorPublisher && typeof sensorPublisher.stop === "function") {
      sensorPublisher.stop();
    }
  } catch {}
  try {
    if (aiBus && typeof aiBus.stop === "function") {
      aiBus.stop();
    }
  } catch {}
  let closedCount = 0;
  const targets = [server, httpsServer].filter(Boolean);
  const finishExit = () => {
    closedCount += 1;
    if (closedCount >= targets.length) {
      process.exit(0);
    }
  };
  if (!targets.length) {
    process.exit(0);
    return;
  }
  for (const s of targets) {
    try {
      s.close(finishExit);
    } catch {
      finishExit();
    }
  }
  const forceTimer = setTimeout(() => process.exit(0), 1500);
  if (forceTimer.unref) forceTimer.unref();
}

process.once("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.once("SIGINT", () => gracefulShutdown("SIGINT"));
