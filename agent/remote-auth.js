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
    revokeAllSessions,
  };
}

module.exports = {
  MIN_PASSPHRASE_LEN,
  createRemoteAuth,
  isHttpsRequest,
  parseCookies,
};
