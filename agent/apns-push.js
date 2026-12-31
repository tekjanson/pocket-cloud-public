"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http2 = require("http2");
const os = require("os");
const path = require("path");

const DEFAULT_TEAM_ID = "U899J24PB5";
const DEFAULT_BUNDLE_ID = "com.swiftirons.pocketcloud";
const DEFAULT_APNS_KEY_FILENAME = "apns-auth-key.p8";
const DEFAULT_ENVIRONMENT = "production";
const MAX_DEVICES = 32;
const MAX_APNS_PAYLOAD_BYTES = 3900; // APNs hard limit is 4096 bytes
const JWT_CACHE_TTL_SEC = 45 * 60; // Apple rejects overly frequent updates & expires at 60m
const HTTP2_IDLE_TIMEOUT_MS = 60 * 1000;

const APNS_HOSTS = Object.freeze({
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
});

function b64urlEncode(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function normalizeApnsDeviceToken(raw) {
  const clean = String(raw || "").trim().replace(/[^0-9a-fA-F]/g, "").toLowerCase();
  const original = String(raw || "").trim();
  if (!original || !/^[0-9a-fA-F]{64,256}$/.test(original)) {
    return "";
  }
  return clean;
}

function normalizeEnvironment(raw, fallback = DEFAULT_ENVIRONMENT) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "sandbox" || s === "development" || s === "dev") return "sandbox";
  if (s === "production" || s === "prod" || s === "release") return "production";
  return fallback === "sandbox" ? "sandbox" : "production";
}

function buildApnsJwt({
  keyId,
  teamId = DEFAULT_TEAM_ID,
  privateKeyPem,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const cleanKeyId = String(keyId || "").trim();
  const cleanTeamId = String(teamId || "").trim();
  if (!cleanKeyId || !cleanTeamId) {
    throw new Error("APNs keyId and teamId are required");
  }
  if (!privateKeyPem || !String(privateKeyPem).includes("PRIVATE KEY")) {
    throw new Error("APNs private key PEM is required");
  }
  const header = b64urlEncode(Buffer.from(JSON.stringify({ alg: "ES256", kid: cleanKeyId }), "utf8"));
  const payload = b64urlEncode(Buffer.from(JSON.stringify({ iss: cleanTeamId, iat: Number(nowSec) }), "utf8"));
  const signingInput = `${header}.${payload}`;
  const sig = crypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${b64urlEncode(sig)}`;
}

function truncateUtf8Safe(str, maxBytes) {
  const clean = String(str || "");
  if (Buffer.byteLength(clean, "utf8") <= maxBytes) return clean;
  if (maxBytes <= 3) return "";
  let out = clean;
  while (out.length > 0 && Buffer.byteLength(`${out}…`, "utf8") > maxBytes) {
    out = out.slice(0, Math.max(0, out.length - Math.max(1, Math.floor(out.length / 8))));
  }
  return out ? `${out.trimEnd()}…` : "";
}

function buildApnsPayload({
  title = "Pocket Cloud",
  subtitle = "",
  body = "",
  priority = 3,
  category = "",
  threadId = "",
  sound = "default",
  badge = undefined,
  pc = null,
} = {}) {
  const alert = {
    title: truncateUtf8Safe(String(title || "Pocket Cloud"), 160),
    body: truncateUtf8Safe(String(body || "Notification received."), 1000),
  };
  const cleanSubtitle = String(subtitle || "").trim();
  if (cleanSubtitle) {
    alert.subtitle = truncateUtf8Safe(cleanSubtitle, 100);
  }
  const aps = {
    alert,
    sound: sound || "default",
    "interruption-level": Number(priority) >= 4 ? "time-sensitive" : "active",
  };
  const cleanThread = String(threadId || "").trim().slice(0, 64);
  if (cleanThread) aps["thread-id"] = cleanThread;
  const cleanCategory = String(category || "").trim().slice(0, 64);
  if (cleanCategory) aps.category = cleanCategory;
  if (typeof badge === "number" && Number.isFinite(badge) && badge >= 0) {
    aps.badge = Math.round(badge);
  }

  const pcObj = { v: 1 };
  if (pc && typeof pc === "object") {
    for (const [k, v] of Object.entries(pc)) {
      if (v === undefined || v === null || v === "") continue;
      // Never embed auth/callback secrets inside push payloads
      if (/token|secret|cookie|authorization|password/i.test(k)) continue;
      pcObj[k] = typeof v === "string" ? truncateUtf8Safe(v, 512) : v;
    }
  }

  const payload = { aps, pc: pcObj };
  let serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") > MAX_APNS_PAYLOAD_BYTES) {
    // First clamp pc verbose strings
    for (const k of Object.keys(payload.pc)) {
      if (typeof payload.pc[k] === "string" && payload.pc[k].length > 180 && !/url$/i.test(k)) {
        payload.pc[k] = truncateUtf8Safe(payload.pc[k], 160);
      }
    }
    serialized = JSON.stringify(payload);
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_APNS_PAYLOAD_BYTES) {
    const excess = Buffer.byteLength(serialized, "utf8") - MAX_APNS_PAYLOAD_BYTES;
    const currentBodyBytes = Buffer.byteLength(payload.aps.alert.body, "utf8");
    const targetBodyBytes = Math.max(24, currentBodyBytes - excess - 32);
    payload.aps.alert.body = truncateUtf8Safe(payload.aps.alert.body, targetBodyBytes);
    serialized = JSON.stringify(payload);
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_APNS_PAYLOAD_BYTES) {
    // Final safety: drop optional duplicate URLs if still oversized
    delete payload.pc.summaryUrl;
    delete payload.pc.callbackUrl;
    serialized = JSON.stringify(payload);
  }
  return { payload, json: serialized, byteLength: Buffer.byteLength(serialized, "utf8") };
}

function defaultHttp2Pool(log = () => {}) {
  const clients = new Map(); // host -> { session, timer }

  function closeHost(host) {
    const entry = clients.get(host);
    if (!entry) return;
    clients.delete(host);
    if (entry.timer) clearTimeout(entry.timer);
    try {
      entry.session.close();
    } catch {}
  }

  function getSession(host) {
    const existing = clients.get(host);
    if (existing && existing.session && !existing.session.destroyed && !existing.session.closed) {
      if (existing.timer) clearTimeout(existing.timer);
      existing.timer = setTimeout(() => closeHost(host), HTTP2_IDLE_TIMEOUT_MS);
      if (typeof existing.timer.unref === "function") existing.timer.unref();
      return existing.session;
    }
    if (existing) closeHost(host);
    const session = http2.connect(host);
    const cleanup = () => closeHost(host);
    session.on("goaway", cleanup);
    session.on("close", cleanup);
    session.on("error", (err) => {
      log(`[apns] http2 session error (${host}): ${err && err.message ? err.message : String(err)}`);
      cleanup();
    });
    const timer = setTimeout(cleanup, HTTP2_IDLE_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();
    clients.set(host, { session, timer });
    return session;
  }

  function request({ host, headers, body, timeoutMs = 8000 }) {
    return new Promise((resolve, reject) => {
      let session;
      try {
        session = getSession(host);
      } catch (err) {
        return reject(err);
      }
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        fn(val);
      };
      let req;
      try {
        req = session.request(headers);
      } catch (err) {
        closeHost(host);
        return reject(err);
      }
      let status = 0;
      const respHeaders = {};
      const chunks = [];

      req.setTimeout(timeoutMs, () => {
        try { req.close(http2.constants.NGHTTP2_CANCEL); } catch {}
        done(reject, new Error(`APNs request timed out after ${timeoutMs}ms`));
      });
      req.on("response", (h) => {
        status = Number(h[":status"] || 0);
        for (const [k, v] of Object.entries(h)) {
          if (!k.startsWith(":")) respHeaders[k.toLowerCase()] = v;
        }
      });
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        done(resolve, {
          status,
          headers: respHeaders,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
      req.on("error", (err) => {
        done(reject, err);
      });
      req.end(body);
    });
  }

  function closeAll() {
    for (const host of Array.from(clients.keys())) {
      closeHost(host);
    }
  }

  return { request, closeAll };
}

function createApnsPushManager({
  clusterDir,
  requestImpl = null,
  nowFn = () => Date.now(),
  log = () => {},
} = {}) {
  const resolvedClusterDir = clusterDir || path.join(os.homedir(), ".cluster");
  const storePath = path.join(resolvedClusterDir, "apns-push.json");
  const defaultKeyPath = path.join(resolvedClusterDir, DEFAULT_APNS_KEY_FILENAME);

  const pool = requestImpl ? null : defaultHttp2Pool(log);
  const doRequest = requestImpl || ((opts) => pool.request(opts));

  let state = {
    config: {
      enabled: true,
      keyId: "",
      teamId: DEFAULT_TEAM_ID,
      bundleId: DEFAULT_BUNDLE_ID,
      keyPath: defaultKeyPath,
      defaultEnvironment: DEFAULT_ENVIRONMENT,
    },
    devices: [],
  };

  let cachedJwt = null; // { token, issuedAtSec, keyId, teamId, keyPath, keyMtimeMs }

  function invalidateJwtCache() {
    cachedJwt = null;
  }

  function saveState() {
    try {
      fs.mkdirSync(resolvedClusterDir, { recursive: true });
      const tmp = `${storePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, storePath);
    } catch (err) {
      log(`[apns] saveState error: ${err && err.message ? err.message : String(err)}`);
    }
  }

  function normalizeConfig(raw = {}) {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
      enabled: src.enabled !== false,
      keyId: String(src.keyId || "").trim().slice(0, 32),
      teamId: String(src.teamId || DEFAULT_TEAM_ID).trim().slice(0, 32) || DEFAULT_TEAM_ID,
      bundleId: String(src.bundleId || DEFAULT_BUNDLE_ID).trim().slice(0, 128) || DEFAULT_BUNDLE_ID,
      keyPath: String(src.keyPath || defaultKeyPath).trim() || defaultKeyPath,
      defaultEnvironment: normalizeEnvironment(src.defaultEnvironment, DEFAULT_ENVIRONMENT),
    };
  }

  function loadState() {
    let loaded = null;
    try {
      if (fs.existsSync(storePath)) {
        loaded = JSON.parse(fs.readFileSync(storePath, "utf8"));
      }
    } catch {
      loaded = null;
    }
    const config = normalizeConfig(loaded && loaded.config);
    const rawDevices = loaded && Array.isArray(loaded.devices) ? loaded.devices : [];
    const devices = [];
    const seenTokens = new Set();
    for (const d of rawDevices) {
      if (!d || typeof d !== "object") continue;
      const token = normalizeApnsDeviceToken(d.token);
      if (!token || seenTokens.has(token)) continue;
      seenTokens.add(token);
      devices.push({
        deviceId: String(d.deviceId || "").trim().slice(0, 128),
        token,
        environment: normalizeEnvironment(d.environment, config.defaultEnvironment),
        bundleId: String(d.bundleId || config.bundleId).trim().slice(0, 128) || config.bundleId,
        label: String(d.label || "iPhone").trim().slice(0, 64) || "iPhone",
        appVersion: String(d.appVersion || "").trim().slice(0, 32),
        osVersion: String(d.osVersion || "").trim().slice(0, 32),
        profileId: String(d.profileId || "").trim().slice(0, 64),
        registeredAt: d.registeredAt || new Date(nowFn()).toISOString(),
        updatedAt: d.updatedAt || new Date(nowFn()).toISOString(),
        lastDeliveredAt: d.lastDeliveredAt || null,
        lastError: d.lastError || null,
      });
      if (devices.length >= MAX_DEVICES) break;
    }
    state = { config, devices };
  }

  loadState();

  function readKeyInfo() {
    const keyPath = state.config.keyPath || defaultKeyPath;
    try {
      if (!keyPath || !fs.existsSync(keyPath)) return { exists: false, path: keyPath, mtimeMs: 0, pem: "" };
      const st = fs.statSync(keyPath);
      const pem = fs.readFileSync(keyPath, "utf8");
      if (!pem.includes("PRIVATE KEY")) return { exists: false, path: keyPath, mtimeMs: 0, pem: "" };
      return { exists: true, path: keyPath, mtimeMs: st.mtimeMs || 0, pem };
    } catch {
      return { exists: false, path: keyPath, mtimeMs: 0, pem: "" };
    }
  }

  function hasKey() {
    return readKeyInfo().exists;
  }

  function isConfigured() {
    return Boolean(state.config.keyId && state.config.teamId && hasKey());
  }

  function isReady() {
    return Boolean(state.config.enabled && isConfigured() && state.devices.length > 0);
  }

  function getJwt() {
    const info = readKeyInfo();
    if (!info.exists) {
      throw new Error(`APNs auth key missing at ${info.path}`);
    }
    const nowSec = Math.floor(nowFn() / 1000);
    if (
      cachedJwt &&
      cachedJwt.keyId === state.config.keyId &&
      cachedJwt.teamId === state.config.teamId &&
      cachedJwt.keyPath === info.path &&
      cachedJwt.keyMtimeMs === info.mtimeMs &&
      nowSec - cachedJwt.issuedAtSec < JWT_CACHE_TTL_SEC
    ) {
      return cachedJwt.token;
    }
    const token = buildApnsJwt({
      keyId: state.config.keyId,
      teamId: state.config.teamId,
      privateKeyPem: info.pem,
      nowSec,
    });
    cachedJwt = {
      token,
      issuedAtSec: nowSec,
      keyId: state.config.keyId,
      teamId: state.config.teamId,
      keyPath: info.path,
      keyMtimeMs: info.mtimeMs,
    };
    return token;
  }

  function sanitizeDevice(d) {
    return {
      deviceId: d.deviceId || "",
      tokenSuffix: d.token ? d.token.slice(-8) : "",
      environment: d.environment,
      bundleId: d.bundleId,
      label: d.label,
      appVersion: d.appVersion || "",
      osVersion: d.osVersion || "",
      profileId: d.profileId || "",
      registeredAt: d.registeredAt || "",
      updatedAt: d.updatedAt || "",
      lastDeliveredAt: d.lastDeliveredAt || null,
      lastError: d.lastError || null,
    };
  }

  function getStatus() {
    const keyPresent = hasKey();
    const configured = Boolean(state.config.keyId && state.config.teamId && keyPresent);
    return {
      ok: true,
      enabled: Boolean(state.config.enabled),
      configured,
      ready: Boolean(state.config.enabled && configured && state.devices.length > 0),
      hasKey: keyPresent,
      keyId: state.config.keyId,
      teamId: state.config.teamId,
      bundleId: state.config.bundleId,
      keyPath: state.config.keyPath,
      defaultEnvironment: state.config.defaultEnvironment,
      deviceCount: state.devices.length,
      devices: state.devices.map(sanitizeDevice),
    };
  }

  function configure(patch = {}) {
    const input = patch && typeof patch === "object" ? patch : {};
    const nextCfg = normalizeConfig({
      ...state.config,
      ...(input.enabled !== undefined ? { enabled: Boolean(input.enabled) } : {}),
      ...(input.keyId !== undefined ? { keyId: input.keyId } : {}),
      ...(input.teamId !== undefined ? { teamId: input.teamId } : {}),
      ...(input.bundleId !== undefined ? { bundleId: input.bundleId } : {}),
      ...(input.keyPath !== undefined && String(input.keyPath).trim() ? { keyPath: input.keyPath } : {}),
      ...(input.defaultEnvironment !== undefined ? { defaultEnvironment: input.defaultEnvironment } : {}),
    });

    if (typeof input.keyPem === "string" && input.keyPem.trim()) {
      const pem = input.keyPem.trim();
      if (!pem.includes("PRIVATE KEY")) {
        return { ok: false, error: "Invalid APNs .p8 PEM content (missing PRIVATE KEY header)" };
      }
      const targetKeyPath = nextCfg.keyPath || defaultKeyPath;
      try {
        fs.mkdirSync(path.dirname(targetKeyPath), { recursive: true, mode: 0o700 });
        const tmp = `${targetKeyPath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, pem.endsWith("\n") ? pem : `${pem}\n`, { mode: 0o600 });
        fs.renameSync(tmp, targetKeyPath);
        fs.chmodSync(targetKeyPath, 0o600);
      } catch (err) {
        return { ok: false, error: `Failed writing APNs key: ${err && err.message ? err.message : String(err)}` };
      }
    }

    state.config = nextCfg;
    invalidateJwtCache();
    saveState();
    return { ok: true, apns: getStatus() };
  }

  function registerDevice(input = {}) {
    const src = input && typeof input === "object" ? input : {};
    const token = normalizeApnsDeviceToken(src.token);
    if (!token) {
      return { ok: false, error: "Invalid APNs device token (expected 64-256 hex chars)" };
    }
    const nowIso = new Date(nowFn()).toISOString();
    const deviceId = String(src.deviceId || "").trim().slice(0, 128);
    const environment = normalizeEnvironment(src.environment, state.config.defaultEnvironment);
    const bundleId = String(src.bundleId || state.config.bundleId).trim().slice(0, 128) || state.config.bundleId;
    const label = String(src.label || "iPhone").trim().slice(0, 64) || "iPhone";
    const appVersion = String(src.appVersion || "").trim().slice(0, 32);
    const osVersion = String(src.osVersion || "").trim().slice(0, 32);
    const profileId = String(src.profileId || "").trim().slice(0, 64);

    const existing = state.devices.find(
      (d) => d.token === token || (deviceId && d.deviceId && d.deviceId === deviceId)
    );
    const entry = {
      deviceId: deviceId || (existing ? existing.deviceId : ""),
      token,
      environment,
      bundleId,
      label,
      appVersion,
      osVersion,
      profileId,
      registeredAt: existing ? existing.registeredAt : nowIso,
      updatedAt: nowIso,
      lastDeliveredAt: existing ? existing.lastDeliveredAt : null,
      lastError: null,
    };

    const filtered = state.devices.filter(
      (d) => d.token !== token && !(deviceId && d.deviceId && d.deviceId === deviceId)
    );
    filtered.unshift(entry);
    state.devices = filtered.slice(0, MAX_DEVICES);
    saveState();
    return {
      ok: true,
      deviceCount: state.devices.length,
      device: sanitizeDevice(entry),
      configured: isConfigured(),
    };
  }

  function unregisterDevice({ deviceId = "", token = "" } = {}) {
    const cleanDeviceId = String(deviceId || "").trim();
    const cleanToken = normalizeApnsDeviceToken(token);
    if (!cleanDeviceId && !cleanToken) {
      return { ok: false, error: "deviceId or token required", removed: false, deviceCount: state.devices.length };
    }
    const before = state.devices.length;
    state.devices = state.devices.filter((d) => {
      if (cleanToken && d.token === cleanToken) return false;
      if (cleanDeviceId && d.deviceId === cleanDeviceId) return false;
      return true;
    });
    const removed = state.devices.length !== before;
    if (removed) saveState();
    return { ok: true, removed, deviceCount: state.devices.length };
  }

  async function sendToDevices(targetDevices, {
    title = "Pocket Cloud",
    subtitle = "",
    body = "",
    priority = 3,
    category = "",
    threadId = "",
    collapseId = "",
    sound = "default",
    badge = undefined,
    pc = null,
    expirationSec = 3600,
    timeoutMs = 8000,
  } = {}) {
    if (!state.config.enabled) {
      return { ok: false, skipped: true, reason: "APNs disabled", sent: 0, failed: 0, pruned: 0, total: 0, results: [] };
    }
    if (!isConfigured()) {
      return {
        ok: false,
        skipped: true,
        reason: "APNs not configured (missing keyId, teamId, or .p8 key file)",
        sent: 0,
        failed: 0,
        pruned: 0,
        total: 0,
        results: [],
      };
    }
    const list = Array.isArray(targetDevices) ? targetDevices.slice() : [];
    const total = list.length;
    if (!total) {
      return { ok: false, skipped: true, reason: "No registered iOS devices", sent: 0, failed: 0, pruned: 0, total: 0, results: [] };
    }

    let jwt;
    try {
      jwt = getJwt();
    } catch (err) {
      return {
        ok: false,
        error: err && err.message ? err.message : String(err),
        sent: 0,
        failed: total,
        pruned: 0,
        total,
        results: [],
      };
    }

    const { json: payloadJson } = buildApnsPayload({
      title,
      subtitle,
      body,
      priority,
      category,
      threadId,
      sound,
      badge,
      pc,
    });
    const bodyBuf = Buffer.from(payloadJson, "utf8");
    const nowSec = Math.floor(nowFn() / 1000);
    const apnsPriority = Number(priority) >= 3 ? "10" : "5";
    const cleanCollapseId = String(collapseId || "").trim().slice(0, 64);

    const staleTokens = new Set();
    let sent = 0;
    let failed = 0;
    let mutated = false;

    const results = await Promise.all(
      list.map(async (device) => {
        const host = APNS_HOSTS[device.environment] || APNS_HOSTS.production;
        const headers = {
          ":method": "POST",
          ":path": `/3/device/${device.token}`,
          authorization: `bearer ${jwt}`,
          "apns-topic": device.bundleId || state.config.bundleId,
          "apns-push-type": "alert",
          "apns-priority": apnsPriority,
          "apns-expiration": String(nowSec + Math.max(0, Number(expirationSec) || 3600)),
          "content-type": "application/json",
          "content-length": String(bodyBuf.length),
        };
        if (cleanCollapseId) headers["apns-collapse-id"] = cleanCollapseId;

        try {
          const res = await doRequest({ host, headers, body: bodyBuf, timeoutMs });
          const status = Number((res && res.status) || 0);
          const apnsId = (res && res.headers && (res.headers["apns-id"] || res.headers["APNS-ID"])) || "";
          if (status >= 200 && status < 300) {
            sent += 1;
            const live = state.devices.find((d) => d.token === device.token);
            if (live) {
              live.lastDeliveredAt = new Date(nowFn()).toISOString();
              live.lastError = null;
              mutated = true;
            }
            return {
              ok: true,
              deviceId: device.deviceId || "",
              tokenSuffix: device.token.slice(-8),
              environment: device.environment,
              status,
              apnsId,
            };
          }

          let reason = "";
          try {
            const parsed = res && res.body ? JSON.parse(res.body) : {};
            reason = String(parsed.reason || "");
          } catch {
            reason = String((res && res.body) || "").slice(0, 120);
          }

          const shouldPrune =
            status === 410 ||
            (status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"));
          if (shouldPrune) {
            staleTokens.add(device.token);
          } else {
            const live = state.devices.find((d) => d.token === device.token);
            if (live) {
              live.lastError = `${status} ${reason || "APNs error"}`.trim();
              mutated = true;
            }
          }
          failed += 1;
          const out = {
            ok: false,
            deviceId: device.deviceId || "",
            tokenSuffix: device.token.slice(-8),
            environment: device.environment,
            status,
            reason: reason || `HTTP ${status}`,
            pruned: shouldPrune,
          };
          if (reason === "BadDeviceToken") {
            out.environmentMismatchHint =
              device.environment === "production"
                ? "Token rejected by production APNs — Xcode debug builds require environment=sandbox."
                : "Token rejected by sandbox APNs — TestFlight/App Store builds require environment=production.";
          }
          return out;
        } catch (err) {
          failed += 1;
          const msg = err && err.message ? err.message : String(err);
          const live = state.devices.find((d) => d.token === device.token);
          if (live) {
            live.lastError = msg.slice(0, 160);
            mutated = true;
          }
          log(`[apns] delivery error (${device.token.slice(-8)}): ${msg}`);
          return {
            ok: false,
            deviceId: device.deviceId || "",
            tokenSuffix: device.token.slice(-8),
            environment: device.environment,
            status: 0,
            reason: msg,
          };
        }
      })
    );

    const pruned = staleTokens.size;
    if (pruned > 0) {
      state.devices = state.devices.filter((d) => !staleTokens.has(d.token));
      mutated = true;
    }
    if (mutated) saveState();

    return {
      ok: sent > 0,
      sent,
      failed,
      pruned,
      total,
      results,
    };
  }

  async function sendToAll(opts = {}) {
    return sendToDevices(state.devices, opts);
  }

  async function sendTest({
    deviceId = "",
    token = "",
    category = "AGY_SESSION",
    title = "Pocket Cloud — APNs Test",
    body = "Direct iOS push notifications are live!",
    base = "",
    tab = "",
  } = {}) {
    const cleanDeviceId = String(deviceId || "").trim();
    const cleanToken = normalizeApnsDeviceToken(token);
    const targets = cleanDeviceId || cleanToken
      ? state.devices.filter((d) => (cleanToken && d.token === cleanToken) || (cleanDeviceId && d.deviceId === cleanDeviceId))
      : state.devices;
    const isCall = category === "POCKET_CALL_CALLBACK";
    const resolvedTab = tab || (isCall ? "call" : "agy");
    return sendToDevices(targets, {
      title,
      subtitle: isCall ? "Pocket Call" : "AGY",
      body,
      priority: 4,
      category: isCall ? "POCKET_CALL_CALLBACK" : "AGY_SESSION",
      threadId: isCall ? "pocket-call" : "agy",
      collapseId: "pc-apns-test",
      pc: {
        app: isCall ? "pocket-call" : "agy",
        tab: resolvedTab,
        base: String(base || "").trim().replace(/\/+$/, ""),
        url: base ? `${String(base).trim().replace(/\/+$/, "")}${isCall ? "/pocket-call/" : "/#agy"}` : "",
        test: true,
      },
    });
  }

  function close() {
    if (pool) pool.closeAll();
  }

  return {
    getStatus,
    isConfigured,
    isReady,
    configure,
    registerDevice,
    unregisterDevice,
    sendToAll,
    sendTest,
    close,
  };
}

module.exports = {
  DEFAULT_TEAM_ID,
  DEFAULT_BUNDLE_ID,
  APNS_HOSTS,
  MAX_APNS_PAYLOAD_BYTES,
  normalizeApnsDeviceToken,
  buildApnsJwt,
  buildApnsPayload,
  createApnsPushManager,
};
