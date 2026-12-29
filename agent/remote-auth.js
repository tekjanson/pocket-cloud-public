"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const REMOTE_AUTH_FILENAME = "remote-auth.json";
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const DEFAULT_SESSION_TTL_SEC = 14 * 86400; // 14 days
const MIN_PASSPHRASE_LEN = 16;
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function deriveScryptHex(passphrase, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(passphrase), `pc-remote-scrypt-v1:${salt}`, 32, SCRYPT_PARAMS, (err, key) => {
      if (err) return reject(err);
      resolve(key.toString("hex"));
    });
  });
}

function encodeBase32(buf) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function decodeBase32(str) {
  const clean = String(str || "")
    .toUpperCase()
    .replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function computeTotpAtStep(secretBase32, counter) {
  const key = decodeBase32(secretBase32);
  if (!key || key.length < 10) return null;
  const msg = Buffer.alloc(8);
  let c = BigInt(counter);
  for (let i = 7; i >= 0; i -= 1) {
    msg[i] = Number(c & 0xffn);
    c >>= 8n;
  }
  const hmac = crypto.createHmac("sha1", key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(bin % 1000000).padStart(6, "0");
}

function timingSafeTextEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a || "")).digest();
  const hb = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseCookies(req) {
  const out = {};
  const raw = req && req.headers ? req.headers.cookie : "";
  if (!raw || typeof raw !== "string") return out;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function isHttpsRequest(req) {
  if (!req) return false;
  if (req.socket && req.socket.encrypted) return true;
  const xfProto = String((req.headers && req.headers["x-forwarded-proto"]) || "").toLowerCase();
  if (xfProto.split(",")[0].trim() === "https") return true;
  const cfVisitor = String((req.headers && req.headers["cf-visitor"]) || "").toLowerCase();
  if (cfVisitor.includes('"scheme":"https"')) return true;
  const host = String((req.headers && req.headers.host) || "").toLowerCase().split(":")[0];
  if (host === "pocket-cloud.dev" || host.endsWith(".pocket-cloud.dev")) return true;
  return false;
}

function createRemoteAuth({ clusterDir = path.join(os.homedir(), ".cluster"), filePath: explicitPath = null } = {}) {
  const filePath = explicitPath || path.join(clusterDir, REMOTE_AUTH_FILENAME);
  let lastMtimeMs = -1;
  let lastUsedTotpStep = -1;

  function makeEmptyState() {
    return {
      version: 1,
      passphrase: null,
      totp: null,
      sessionEpoch: crypto.randomBytes(16).toString("hex"),
      cookieSecret: crypto.randomBytes(32).toString("hex"),
      sessionTtlSec: DEFAULT_SESSION_TTL_SEC,
      handle: null,
      updatedAt: null,
    };
  }

  let state = makeEmptyState();

  function loadIfChanged(force = false) {
    try {
      if (!fs.existsSync(filePath)) {
        if (lastMtimeMs !== 0) {
          state = makeEmptyState();
          lastMtimeMs = 0;
        }
        return;
      }
      const st = fs.statSync(filePath);
      if (!force && st.mtimeMs === lastMtimeMs) return;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object") return;
      state = {
        version: 1,
        passphrase:
          parsed.passphrase &&
          parsed.passphrase.algo === "scrypt-v1" &&
          typeof parsed.passphrase.salt === "string" &&
          typeof parsed.passphrase.hash === "string"
            ? parsed.passphrase
            : null,
        totp:
          parsed.totp && parsed.totp.enabled && typeof parsed.totp.secretBase32 === "string"
            ? parsed.totp
            : null,
        sessionEpoch:
          typeof parsed.sessionEpoch === "string" && /^[a-f0-9]{16,64}$/i.test(parsed.sessionEpoch)
            ? parsed.sessionEpoch
            : state.sessionEpoch,
        cookieSecret:
          typeof parsed.cookieSecret === "string" && /^[a-f0-9]{32,128}$/i.test(parsed.cookieSecret)
            ? parsed.cookieSecret
            : state.cookieSecret,
        sessionTtlSec:
          Number.isFinite(Number(parsed.sessionTtlSec)) && Number(parsed.sessionTtlSec) >= 300
            ? Math.min(30 * 86400, Math.round(Number(parsed.sessionTtlSec)))
            : DEFAULT_SESSION_TTL_SEC,
        handle: typeof parsed.handle === "string" ? parsed.handle : null,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      };
      lastMtimeMs = st.mtimeMs;
    } catch {
      // Keep previous valid in-memory state if transient read error occurs
    }
  }

  function saveAtomic() {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {}
    const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {}
    fs.renameSync(tmpPath, filePath);
    try {
      lastMtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {}
  }

  function isConfigured() {
    loadIfChanged();
    return Boolean(state.passphrase && state.passphrase.hash && state.passphrase.salt);
  }

  function getStatus() {
    loadIfChanged();
    return {
      configured: isConfigured(),
      totpEnabled: Boolean(state.totp && state.totp.enabled),
      handle: state.handle || null,
      sessionTtlSec: state.sessionTtlSec,
      passphraseUpdatedAt: state.passphrase ? state.passphrase.updatedAt || null : null,
      updatedAt: state.updatedAt || null,
    };
  }

  async function setPassphrase(raw) {
    loadIfChanged();
    const clean = String(raw || "");
    if (clean.length < MIN_PASSPHRASE_LEN) {
      throw Object.assign(new Error(`Remote passphrase must be at least ${MIN_PASSPHRASE_LEN} characters`), {
        statusCode: 400,
      });
    }
    if (clean.length > 256) {
      throw Object.assign(new Error("Remote passphrase exceeds maximum length (256)"), { statusCode: 400 });
    }
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = await deriveScryptHex(clean, salt);
    const now = new Date().toISOString();
    state = {
      ...state,
      version: 1,
      cookieSecret: state.cookieSecret || crypto.randomBytes(32).toString("hex"),
      sessionEpoch: crypto.randomBytes(16).toString("hex"),
      passphrase: { algo: "scrypt-v1", salt, hash, updatedAt: now },
      updatedAt: now,
    };
    saveAtomic();
    return getStatus();
  }

  async function verifyPassphrase(raw) {
    loadIfChanged();
    if (!state.passphrase || state.passphrase.algo !== "scrypt-v1") return false;
    const candidate = String(raw || "");
    if (candidate.length < MIN_PASSPHRASE_LEN || candidate.length > 256) return false;
    const derived = await deriveScryptHex(candidate, state.passphrase.salt);
    const a = Buffer.from(derived, "hex");
    const b = Buffer.from(state.passphrase.hash, "hex");
    if (!a.length || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  function generateTotpSecret() {
    return encodeBase32(crypto.randomBytes(20));
  }

  function buildOtpAuthUri({ secretBase32, accountLabel = "owner", issuer = "Pocket Cloud" }) {
    const label = encodeURIComponent(`${issuer}:${accountLabel}`);
    const q = new URLSearchParams({
      secret: String(secretBase32 || "").toUpperCase(),
      issuer,
      algorithm: "SHA1",
      digits: "6",
      period: "30",
    });
    return `otpauth://totp/${label}?${q.toString()}`;
  }

  function verifyTotpCode(secretBase32, code, nowMs = Date.now(), { trackReplay = false } = {}) {
    const clean = String(code || "").replace(/\s+/g, "");
    if (!/^\d{6}$/.test(clean)) return false;
    const baseStep = Math.floor(nowMs / 1000 / 30);
    for (const drift of [-1, 0, 1]) {
      const step = baseStep + drift;
      const expected = computeTotpAtStep(secretBase32, step);
      if (expected && timingSafeTextEqual(clean, expected)) {
        if (trackReplay) {
          if (step <= lastUsedTotpStep) return false;
          lastUsedTotpStep = step;
        }
        return true;
      }
    }
    return false;
  }

  function verifyTotp(code, nowMs = Date.now()) {
    loadIfChanged();
    if (!state.totp || !state.totp.enabled || !state.totp.secretBase32) return false;
    return verifyTotpCode(state.totp.secretBase32, code, nowMs, { trackReplay: true });
  }

  function enableTotp(secretBase32) {
    loadIfChanged();
    const clean = String(secretBase32 || "").toUpperCase().replace(/[\s=-]/g, "");
    const decoded = decodeBase32(clean);
    if (!decoded || decoded.length < 16) {
      throw Object.assign(new Error("Invalid Base32 TOTP secret"), { statusCode: 400 });
    }
    const now = new Date().toISOString();
    state = {
      ...state,
      totp: { enabled: true, secretBase32: clean, updatedAt: now },
      updatedAt: now,
    };
    saveAtomic();
    return getStatus();
  }

  function disableTotp() {
    loadIfChanged();
    const now = new Date().toISOString();
    state = {
      ...state,
      totp: null,
      updatedAt: now,
    };
    saveAtomic();
    return getStatus();
  }

  function setHandle(handle) {
    loadIfChanged();
    state = {
      ...state,
      handle: handle ? String(handle).trim().toLowerCase() : null,
      updatedAt: new Date().toISOString(),
    };
    saveAtomic();
    return getStatus();
  }

  function signSessionValue(expUnix, nonce) {
    return crypto
      .createHmac("sha256", state.cookieSecret)
      .update(`pc-remote-v1:${state.sessionEpoch}:${expUnix}:${nonce}`)
      .digest("hex");
  }

  function issueSessionCookie({ isHttps = true, nowMs = Date.now() } = {}) {
    loadIfChanged();
    const ttlSec = state.sessionTtlSec || DEFAULT_SESSION_TTL_SEC;
    const expUnix = Math.floor(nowMs / 1000) + ttlSec;
    const nonce = crypto.randomBytes(12).toString("hex");
    const sig = signSessionValue(expUnix, nonce);
    const token = `${expUnix}.${nonce}.${sig}`;
    const name = isHttps ? "__Host-pc_remote" : "pc_remote";
    const expires = new Date(expUnix * 1000).toUTCString();
    const securePart = isHttps ? " Secure;" : "";
    return {
      name,
      token,
      header: `${name}=${token}; HttpOnly;${securePart} SameSite=Lax; Path=/; Max-Age=${ttlSec}; Expires=${expires}`,
    };
  }

  function buildClearCookieHeader({ isHttps = true } = {}) {
    const name = isHttps ? "__Host-pc_remote" : "pc_remote";
    const securePart = isHttps ? " Secure;" : "";
    return `${name}=; HttpOnly;${securePart} SameSite=Lax; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
  }

  function verifySessionCookie(req, { isHttps = isHttpsRequest(req), nowMs = Date.now() } = {}) {
    loadIfChanged();
    if (!isConfigured() || !state.cookieSecret || !state.sessionEpoch) return false;
    const cookies = parseCookies(req);
    const token = isHttps ? cookies["__Host-pc_remote"] || "" : cookies.pc_remote || cookies["__Host-pc_remote"] || "";
    if (!token || typeof token !== "string") return false;
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const expUnix = Number(parts[0]);
    const nonce = parts[1];
    const sig = parts[2];
    if (!Number.isInteger(expUnix) || !/^[a-f0-9]{24}$/i.test(nonce) || !/^[a-f0-9]{64}$/i.test(sig)) {
      return false;
    }
    if (expUnix <= Math.floor(nowMs / 1000)) return false;
    const expected = signSessionValue(expUnix, nonce);
    const a = Buffer.from(sig, "hex");
    const b = Buffer.from(expected, "hex");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  function signDeviceTokenValue(scope, expUnix, nonce) {
    return crypto
      .createHmac("sha256", state.cookieSecret)
      .update(`pc-device-v1:${state.sessionEpoch}:${scope}:${expUnix}:${nonce}`)
      .digest("hex");
  }

  function issueDeviceToken({ scope = "even-caster", ttlSec = 90 * 86400, nowMs = Date.now() } = {}) {
    loadIfChanged();
    const cleanScope = String(scope || "").trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(cleanScope)) {
      throw Object.assign(new Error("Invalid device token scope"), { statusCode: 400 });
    }
    const maxTtl = cleanScope === "google-smarthome-refresh" ? 10 * 365 * 86400 : 365 * 86400;
    const safeTtl = Math.max(300, Math.min(maxTtl, Math.round(Number(ttlSec) || 90 * 86400)));
    const expUnix = Math.floor(nowMs / 1000) + safeTtl;
    const nonce = crypto.randomBytes(12).toString("hex");
    const sig = signDeviceTokenValue(cleanScope, expUnix, nonce);
    return {
      token: `pcg2.${cleanScope}.${expUnix}.${nonce}.${sig}`,
      scope: cleanScope,
      expiresAt: new Date(expUnix * 1000).toISOString(),
    };
  }

  function inspectRawDeviceToken(rawToken, { requiredScope = "even-caster", nowMs = Date.now() } = {}) {
    loadIfChanged();
    if (!isConfigured() || !state.cookieSecret || !state.sessionEpoch) {
      return { ok: false, reason: "not_configured" };
    }
    const cleanToken = String(rawToken || "").trim();
    if (!cleanToken) {
      return { ok: false, reason: "missing" };
    }
    const parts = cleanToken.split(".");
    if (parts.length !== 5 || parts[0] !== "pcg2") {
      return { ok: false, reason: "malformed" };
    }
    const [, scope, expStr, nonce, sig] = parts;
    if (scope !== requiredScope) {
      return { ok: false, reason: "wrong_scope" };
    }
    const expUnix = Number(expStr);
    if (!Number.isInteger(expUnix) || !/^[a-f0-9]{24}$/i.test(nonce) || !/^[a-f0-9]{64}$/i.test(sig)) {
      return { ok: false, reason: "malformed" };
    }
    if (expUnix <= Math.floor(nowMs / 1000)) {
      return { ok: false, reason: "expired" };
    }
    const expected = signDeviceTokenValue(scope, expUnix, nonce);
    const a = Buffer.from(sig, "hex");
    const b = Buffer.from(expected, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, reason: "invalid_signature" };
    }
    return { ok: true, scope, expUnix };
  }

  function verifyRawDeviceToken(rawToken, opts) {
    return inspectRawDeviceToken(rawToken, opts).ok;
  }

  function inspectDeviceToken(req, opts) {
    const authHeader = String((req && req.headers && req.headers.authorization) || "").trim();
    if (!authHeader.toLowerCase().startsWith("bearer ")) {
      return { ok: false, reason: "missing" };
    }
    const rawToken = authHeader.slice(7).trim();
    return inspectRawDeviceToken(rawToken, opts);
  }

  function verifyDeviceToken(req, opts) {
    return inspectDeviceToken(req, opts).ok;
  }

  function revokeAllSessions() {
    loadIfChanged();
    const now = new Date().toISOString();
    state = {
      ...state,
      sessionEpoch: crypto.randomBytes(16).toString("hex"),
      updatedAt: now,
    };
    saveAtomic();
    return getStatus();
  }

  loadIfChanged(true);

  return {
    filePath,
    MIN_PASSPHRASE_LEN,
    isConfigured,
    getStatus,
    setPassphrase,
    verifyPassphrase,
    generateTotpSecret,
    buildOtpAuthUri,
    computeTotpAtStep,
    verifyTotpCode,
    verifyTotp,
    enableTotp,
    disableTotp,
    setHandle,
    issueSessionCookie,
    buildClearCookieHeader,
    verifySessionCookie,
    issueDeviceToken,
    inspectRawDeviceToken,
    verifyRawDeviceToken,
    inspectDeviceToken,
    verifyDeviceToken,
    revokeAllSessions,
  };
}

const GOOGLE_OAUTH_FILENAME = "google-smarthome.json";
const GOOGLE_REDIRECT_RE = /^https:\/\/oauth-redirect(?:-sandbox)?\.googleusercontent\.com\/r\/([a-z0-9][a-z0-9-]{2,63})$/;

/**
 * Manage Google Smart Home OAuth 2.0 client credentials and redirect validation.
 * @param {object} [opts]
 * @returns {object}
 */
function createGoogleOAuthStore({ clusterDir = path.join(os.homedir(), ".cluster"), filePath: explicitPath = null } = {}) {
  const filePath = explicitPath || path.join(clusterDir, GOOGLE_OAUTH_FILENAME);
  let lastMtimeMs = -1;

  function normalizeAutoSyncIntervalHours(raw, fallback = 12) {
    if (raw === undefined || raw === null || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    const rounded = Math.round(n);
    if (rounded === 0) return 0;
    return Math.max(1, Math.min(168, rounded));
  }

  function makeEmptyState() {
    return {
      version: 1,
      enabled: false,
      clientId: "",
      clientSecret: "",
      projectId: "",
      agentUserId: "",
      homeGraphServiceAccountPath: "",
      autoSyncIntervalHours: 12,
      reportStateEnabled: true,
      linked: true,
      updatedAt: null,
    };
  }

  let state = makeEmptyState();

  function load(force = false) {
    try {
      if (!fs.existsSync(filePath)) {
        if (lastMtimeMs !== 0) {
          state = makeEmptyState();
          lastMtimeMs = 0;
        }
        return state;
      }
      const st = fs.statSync(filePath);
      if (!force && st.mtimeMs === lastMtimeMs) return state;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object") return state;
      state = {
        version: 1,
        enabled: parsed.enabled !== false && Boolean(parsed.clientId && parsed.clientSecret),
        clientId: typeof parsed.clientId === "string" ? parsed.clientId.trim() : "",
        clientSecret: typeof parsed.clientSecret === "string" ? parsed.clientSecret.trim() : "",
        projectId: typeof parsed.projectId === "string" ? parsed.projectId.trim() : "",
        agentUserId: typeof parsed.agentUserId === "string" ? parsed.agentUserId.trim() : "",
        homeGraphServiceAccountPath:
          typeof parsed.homeGraphServiceAccountPath === "string" ? parsed.homeGraphServiceAccountPath.trim() : "",
        autoSyncIntervalHours: normalizeAutoSyncIntervalHours(parsed.autoSyncIntervalHours, 12),
        reportStateEnabled: parsed.reportStateEnabled !== false,
        linked: parsed.linked !== false,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      };
      lastMtimeMs = st.mtimeMs;
    } catch {
      // Keep last valid in-memory state if transient read error occurs
    }
    return state;
  }

  function saveAtomic() {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {}
    const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {}
    fs.renameSync(tmpPath, filePath);
    try {
      lastMtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {}
  }

  function isConfigured() {
    load();
    return Boolean(state.clientId && state.clientSecret);
  }

  function getStatus() {
    load();
    return {
      configured: Boolean(state.clientId && state.clientSecret),
      enabled: Boolean(state.enabled && state.clientId && state.clientSecret),
      clientId: state.clientId || null,
      hasClientSecret: Boolean(state.clientSecret),
      projectId: state.projectId || "",
      agentUserId: state.agentUserId || "",
      homeGraphServiceAccountPath: state.homeGraphServiceAccountPath || "",
      autoSyncIntervalHours: state.autoSyncIntervalHours,
      reportStateEnabled: state.reportStateEnabled !== false,
      linked: state.linked !== false,
      updatedAt: state.updatedAt || null,
    };
  }

  function getCredentials() {
    load();
    return {
      configured: Boolean(state.clientId && state.clientSecret),
      enabled: Boolean(state.enabled && state.clientId && state.clientSecret),
      clientId: state.clientId || "",
      clientSecret: state.clientSecret || "",
      projectId: state.projectId || "",
      agentUserId: state.agentUserId || "",
      homeGraphServiceAccountPath: state.homeGraphServiceAccountPath || "",
      autoSyncIntervalHours: state.autoSyncIntervalHours,
      reportStateEnabled: state.reportStateEnabled !== false,
      linked: state.linked !== false,
      updatedAt: state.updatedAt || null,
    };
  }

  function normalizeProjectId(raw) {
    const clean = String(raw || "").trim();
    if (!clean) return "";
    if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(clean)) {
      throw Object.assign(new Error("Invalid Google Home projectId (expected 3-64 lowercase alphanumeric/hyphen chars)"), {
        statusCode: 400,
      });
    }
    return clean;
  }

  function ensureConfigured({ projectId } = {}) {
    load();
    const now = new Date().toISOString();
    let changed = false;
    const next = { ...state, version: 1 };
    if (!next.clientId) {
      next.clientId = `pc-gh-${crypto.randomBytes(8).toString("hex")}`;
      changed = true;
    }
    if (!next.clientSecret) {
      next.clientSecret = crypto.randomBytes(32).toString("hex");
      changed = true;
    }
    if (!next.agentUserId) {
      next.agentUserId = `pocket-cloud-home-${crypto.randomBytes(6).toString("hex")}`;
      changed = true;
    }
    if (!next.enabled) {
      next.enabled = true;
      changed = true;
    }
    if (projectId !== undefined) {
      const cleanProjectId = normalizeProjectId(projectId);
      if (cleanProjectId !== next.projectId) {
        next.projectId = cleanProjectId;
        changed = true;
      }
    }
    if (changed || !fs.existsSync(filePath)) {
      next.updatedAt = now;
      state = next;
      saveAtomic();
    }
    return getCredentials();
  }

  function rotateSecret() {
    load();
    const now = new Date().toISOString();
    const base = isConfigured() ? state : ensureConfigured();
    state = {
      ...base,
      version: 1,
      enabled: true,
      clientSecret: crypto.randomBytes(32).toString("hex"),
      updatedAt: now,
    };
    saveAtomic();
    return getCredentials();
  }

  function setProjectId(projectId) {
    load();
    const clean = normalizeProjectId(projectId);
    const base = isConfigured() ? state : ensureConfigured();
    state = {
      ...base,
      version: 1,
      projectId: clean,
      updatedAt: new Date().toISOString(),
    };
    saveAtomic();
    return getStatus();
  }

  function setEnabled(enabled) {
    load();
    state = {
      ...state,
      version: 1,
      enabled: Boolean(enabled),
      updatedAt: new Date().toISOString(),
    };
    saveAtomic();
    return getStatus();
  }

  function configureHomeGraph({ serviceAccountPath, projectId, autoSyncIntervalHours, reportStateEnabled } = {}) {
    load();
    const base = isConfigured() ? state : ensureConfigured();
    const next = { ...base, version: 1 };
    if (serviceAccountPath !== undefined) {
      next.homeGraphServiceAccountPath = String(serviceAccountPath || "").trim();
    }
    if (projectId !== undefined) {
      next.projectId = normalizeProjectId(projectId);
    }
    if (autoSyncIntervalHours !== undefined) {
      next.autoSyncIntervalHours = normalizeAutoSyncIntervalHours(autoSyncIntervalHours, next.autoSyncIntervalHours);
    }
    if (reportStateEnabled !== undefined) {
      next.reportStateEnabled = Boolean(reportStateEnabled);
    }
    next.updatedAt = new Date().toISOString();
    state = next;
    saveAtomic();
    return getStatus();
  }

  function setLinked(linked) {
    load();
    state = {
      ...state,
      version: 1,
      linked: Boolean(linked),
      updatedAt: new Date().toISOString(),
    };
    saveAtomic();
    return getStatus();
  }

  function verifyClient(clientId, clientSecret) {
    load();
    if (!state.enabled || !state.clientId || !state.clientSecret) return false;
    return (
      timingSafeTextEqual(clientId, state.clientId) &&
      timingSafeTextEqual(clientSecret, state.clientSecret)
    );
  }

  function isValidRedirectUri(rawUri) {
    load();
    const clean = String(rawUri || "").trim();
    const m = clean.match(GOOGLE_REDIRECT_RE);
    if (!m) return false;
    if (state.projectId && m[1] !== state.projectId) return false;
    return true;
  }

  load(true);

  return {
    filePath,
    load,
    isConfigured,
    getStatus,
    getCredentials,
    ensureConfigured,
    rotateSecret,
    setProjectId,
    setEnabled,
    configureHomeGraph,
    setLinked,
    verifyClient,
    isValidRedirectUri,
  };
}

module.exports = {
  MIN_PASSPHRASE_LEN,
  createRemoteAuth,
  createGoogleOAuthStore,
  isHttpsRequest,
  parseCookies,
};
