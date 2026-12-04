"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const AUTH_CONFIG_FILENAME = "auth-config.json";
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function deriveScryptHex(pin, salt, clusterToken) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(pin), `${salt}:${clusterToken}`, 32, SCRYPT_PARAMS, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(derivedKey.toString("hex"));
    });
  });
}

function normalizePin(raw) {
  const pin = String(raw ?? "").replace(/[\s-]+/g, "");
  if (!/^\d{4,12}$/.test(pin)) {
    return { ok: false, error: "PIN must be 4 to 12 digits (numbers only)" };
  }
  return { ok: true, pin };
}

function isValidMasterPinRecord(rec) {
  if (rec === null) return true;
  if (!rec || typeof rec !== "object") return false;
  if (rec.algo !== "scrypt-v1") return false;
  if (typeof rec.salt !== "string" || !/^[a-f0-9]{32}$/i.test(rec.salt)) return false;
  if (typeof rec.hash !== "string" || !/^[a-f0-9]{64}$/i.test(rec.hash)) return false;
  return true;
}

function createAuthStore({ clusterDir, nodeId, clusterToken }) {
  const filePath = path.join(clusterDir, AUTH_CONFIG_FILENAME);
  let state = {
    version: 1,
    masterPin: null,
    updatedAt: null,
    updatedBy: null,
  };

  function load() {
    try {
      if (!fs.existsSync(filePath)) return;
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      if (!isValidMasterPinRecord(parsed.masterPin ?? null)) return;
      const updatedAt =
        typeof parsed.updatedAt === "string" && Number.isFinite(Date.parse(parsed.updatedAt))
          ? parsed.updatedAt
          : null;
      state = {
        version: 1,
        masterPin: parsed.masterPin
          ? {
              algo: "scrypt-v1",
              salt: String(parsed.masterPin.salt).toLowerCase(),
              hash: String(parsed.masterPin.hash).toLowerCase(),
              updatedAt:
                typeof parsed.masterPin.updatedAt === "string" &&
                Number.isFinite(Date.parse(parsed.masterPin.updatedAt))
                  ? parsed.masterPin.updatedAt
                  : updatedAt,
              updatedBy: parsed.masterPin.updatedBy ? String(parsed.masterPin.updatedBy) : null,
            }
          : null,
        updatedAt,
        updatedBy: parsed.updatedBy ? String(parsed.updatedBy) : null,
      };
    } catch {
      // Ignore corrupt or unreadable auth-config.json on startup
    }
  }

  function saveAtomic() {
    fs.mkdirSync(clusterDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(clusterDir, 0o700);
    } catch {}
    const tmpPath = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {}
    fs.renameSync(tmpPath, filePath);
  }

  function getPublicStatus() {
    return {
      masterPinConfigured: Boolean(state.masterPin && state.masterPin.hash),
      masterPinUpdatedAt: state.masterPin ? state.masterPin.updatedAt || state.updatedAt : null,
    };
  }

  function getSyncPayload() {
    return {
      version: 1,
      masterPin: state.masterPin ? { ...state.masterPin } : null,
      updatedAt: state.updatedAt,
      updatedBy: state.updatedBy,
    };
  }

  async function setMasterPin(rawPin) {
    if (!clusterToken) {
      throw new Error("CLUSTER_TOKEN is required to store a Personal Unlock PIN");
    }
    const norm = normalizePin(rawPin);
    if (!norm.ok) {
      throw Object.assign(new Error(norm.error), { statusCode: 400 });
    }
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = await deriveScryptHex(norm.pin, salt, clusterToken);
    const now = new Date().toISOString();
    state = {
      version: 1,
      masterPin: {
        algo: "scrypt-v1",
        salt,
        hash,
        updatedAt: now,
        updatedBy: nodeId,
      },
      updatedAt: now,
      updatedBy: nodeId,
    };
    saveAtomic();
    return {
      publicStatus: getPublicStatus(),
      syncPayload: getSyncPayload(),
    };
  }

  function clearMasterPin() {
    const now = new Date().toISOString();
    state = {
      version: 1,
      masterPin: null,
      updatedAt: now,
      updatedBy: nodeId,
    };
    saveAtomic();
    return {
      publicStatus: getPublicStatus(),
      syncPayload: getSyncPayload(),
    };
  }

  async function verifyMasterPin(rawPin) {
    if (
      !clusterToken ||
      !state.masterPin ||
      state.masterPin.algo !== "scrypt-v1" ||
      !state.masterPin.salt ||
      !state.masterPin.hash
    ) {
      return false;
    }
    const digits = String(rawPin ?? "").replace(/[^0-9]/g, "");
    if (digits.length < 4 || digits.length > 12) {
      return false;
    }
    const candidateHex = await deriveScryptHex(digits, state.masterPin.salt, clusterToken);
    const a = Buffer.from(candidateHex, "hex");
    const b = Buffer.from(state.masterPin.hash, "hex");
    if (a.length !== b.length || a.length === 0) {
      return false;
    }
    return crypto.timingSafeEqual(a, b);
  }

  function mergeFromPeer(incoming) {
    if (!incoming || typeof incoming !== "object") {
      return { updated: false, invalid: true, publicStatus: getPublicStatus() };
    }
    if (typeof incoming.updatedAt !== "string" || !Number.isFinite(Date.parse(incoming.updatedAt))) {
      return { updated: false, invalid: true, publicStatus: getPublicStatus() };
    }
    if (!isValidMasterPinRecord(incoming.masterPin)) {
      return { updated: false, invalid: true, publicStatus: getPublicStatus() };
    }
    const inTs = Date.parse(incoming.updatedAt);
    const curTs = state.updatedAt ? Date.parse(state.updatedAt) : 0;
    if (inTs > curTs) {
      const normalizedPin = incoming.masterPin
        ? {
            algo: "scrypt-v1",
            salt: String(incoming.masterPin.salt).toLowerCase(),
            hash: String(incoming.masterPin.hash).toLowerCase(),
            updatedAt:
              typeof incoming.masterPin.updatedAt === "string" &&
              Number.isFinite(Date.parse(incoming.masterPin.updatedAt))
                ? incoming.masterPin.updatedAt
                : incoming.updatedAt,
            updatedBy: incoming.masterPin.updatedBy
              ? String(incoming.masterPin.updatedBy)
              : incoming.updatedBy
                ? String(incoming.updatedBy)
                : null,
          }
        : null;
      state = {
        version: 1,
        masterPin: normalizedPin,
        updatedAt: incoming.updatedAt,
        updatedBy: incoming.updatedBy ? String(incoming.updatedBy) : null,
      };
      saveAtomic();
      return { updated: true, localNewer: false, publicStatus: getPublicStatus() };
    }
    return { updated: false, localNewer: curTs > inTs, publicStatus: getPublicStatus() };
  }

  load();

  return {
    normalizePin,
    setMasterPin,
    clearMasterPin,
    verifyMasterPin,
    getPublicStatus,
    getSyncPayload,
    mergeFromPeer,
  };
}

module.exports = {
  createAuthStore,
  normalizePin,
};
