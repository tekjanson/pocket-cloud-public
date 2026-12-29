"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const DEFAULT_VAPID_SUBJECT = "mailto:push@pocket-cloud.local";
const MAX_SUBSCRIPTIONS = 32;
const RECORD_SIZE = 4096;

function b64urlEncode(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function b64urlDecode(str) {
  const clean = String(str || "")
    .trim()
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  if (!clean) return Buffer.alloc(0);
  const pad = (4 - (clean.length % 4)) % 4;
  return Buffer.from(clean + "=".repeat(pad), "base64");
}

function generateVapidKeys() {
  const { publicKey: pubKeyObj, privateKey: privKeyObj } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const privateKeyPem = privKeyObj.export({ type: "pkcs8", format: "pem" });
  const jwk = pubKeyObj.export({ format: "jwk" });
  const x = b64urlDecode(jwk.x);
  const y = b64urlDecode(jwk.y);
  if (x.length !== 32 || y.length !== 32) {
    throw new Error("Generated P-256 public key has unexpected coordinate length");
  }
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
  return {
    publicKey: b64urlEncode(uncompressed),
    privateKeyPem,
  };
}

function buildVapidAuthHeader({
  endpoint,
  subject = DEFAULT_VAPID_SUBJECT,
  publicKey,
  privateKeyPem,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const aud = new URL(String(endpoint || "")).origin;
  const header = b64urlEncode(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8"));
  const payload = b64urlEncode(
    Buffer.from(
      JSON.stringify({
        aud,
        exp: Number(nowSec) + 12 * 3600,
        sub: String(subject || DEFAULT_VAPID_SUBJECT),
      }),
      "utf8"
    )
  );
  const signingInput = `${header}.${payload}`;
  const sig = crypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${signingInput}.${b64urlEncode(sig)}, k=${String(publicKey || "").trim()}`;
}

function encryptWebPushPayload({ payload, p256dh, auth } = {}) {
  const uaPublic = b64urlDecode(p256dh);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("Invalid Web Push p256dh key");
  }
  const authSecret = b64urlDecode(auth);
  if (authSecret.length !== 16) {
    throw new Error("Invalid Web Push auth secret");
  }

  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  const salt = crypto.randomBytes(16);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));

  const rawText = typeof payload === "string" ? payload : JSON.stringify(payload || {});
  const plaintext = Buffer.concat([Buffer.from(rawText, "utf8"), Buffer.from([0x02])]);

  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, ciphertext, authTag]);
}

function isValidSubscription(sub) {
  if (!sub || typeof sub !== "object") return false;
  const endpoint = String(sub.endpoint || "").trim();
  if (!/^https:\/\//i.test(endpoint)) return false;
  try {
    new URL(endpoint);
  } catch {
    return false;
  }
  const keys = sub.keys && typeof sub.keys === "object" ? sub.keys : null;
  if (!keys) return false;
  const uaPub = b64urlDecode(keys.p256dh);
  const authSec = b64urlDecode(keys.auth);
  return uaPub.length === 65 && uaPub[0] === 0x04 && authSec.length === 16;
}

function inferLabelFromUserAgent(ua) {
  const s = String(ua || "");
  if (/iPhone|iPad|iPod/i.test(s)) return "iPhone / iPad";
  if (/Android/i.test(s)) return "Android";
  if (/CrOS/i.test(s)) return "Chromebook";
  if (/Macintosh|Mac OS X/i.test(s)) return "macOS";
  if (/Windows/i.test(s)) return "Windows";
  if (/Linux/i.test(s)) return "Linux Chrome";
  return "Browser";
}

function createWebPushManager({ clusterDir, fetchImpl = global.fetch, log = () => {} } = {}) {
  const resolvedClusterDir = clusterDir || path.join(require("os").homedir(), ".cluster");
  const storePath = path.join(resolvedClusterDir, "web-push.json");

  let state = {
    vapid: null,
    subscriptions: [],
  };

  function saveState() {
    try {
      fs.mkdirSync(resolvedClusterDir, { recursive: true });
      const tmp = `${storePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, storePath);
    } catch (err) {
      log(`[web-push] saveState error: ${err && err.message ? err.message : String(err)}`);
    }
  }

  function hasValidVapid(v) {
    if (!v || typeof v !== "object") return false;
    if (typeof v.publicKey !== "string" || typeof v.privateKeyPem !== "string") return false;
    const pubBuf = b64urlDecode(v.publicKey);
    return pubBuf.length === 65 && pubBuf[0] === 0x04 && v.privateKeyPem.includes("PRIVATE KEY");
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
    const validVapid = loaded && hasValidVapid(loaded.vapid) ? loaded.vapid : null;
    const rawSubs = loaded && Array.isArray(loaded.subscriptions) ? loaded.subscriptions : [];
    const cleanSubs = rawSubs
      .filter((item) => item && isValidSubscription(item))
      .slice(0, MAX_SUBSCRIPTIONS);

    state = {
      vapid: validVapid || generateVapidKeys(),
      subscriptions: cleanSubs,
    };
    if (!validVapid) {
      saveState();
    }
  }

  loadState();

  function getPublicKey() {
    return state.vapid ? state.vapid.publicKey : "";
  }

  function getStatus() {
    return {
      ok: true,
      publicKey: getPublicKey(),
      subscriptionCount: state.subscriptions.length,
      subscriptions: state.subscriptions.map((s) => {
        let endpointOrigin = "";
        try {
          endpointOrigin = new URL(s.endpoint).origin;
        } catch {}
        return {
          endpointOrigin,
          label: s.label || "Browser",
          updatedAt: s.updatedAt || "",
        };
      }),
    };
  }

  function subscribe({ subscription, label = "", userAgent = "" } = {}) {
    if (!isValidSubscription(subscription)) {
      return { ok: false, error: "Invalid Web Push subscription (https endpoint, P-256 p256dh & 16-byte auth required)" };
    }
    const endpoint = String(subscription.endpoint).trim();
    const nowIso = new Date().toISOString();
    const cleanLabel = String(label || inferLabelFromUserAgent(userAgent)).trim().slice(0, 64) || "Browser";
    const entry = {
      endpoint,
      keys: {
        p256dh: String(subscription.keys.p256dh).trim(),
        auth: String(subscription.keys.auth).trim(),
      },
      label: cleanLabel,
      updatedAt: nowIso,
    };
    const filtered = state.subscriptions.filter((s) => s.endpoint !== endpoint);
    filtered.unshift(entry);
    state.subscriptions = filtered.slice(0, MAX_SUBSCRIPTIONS);
    saveState();
    return { ok: true, subscriptionCount: state.subscriptions.length, label: cleanLabel };
  }

  function unsubscribe(endpoint) {
    const target = String(endpoint || "").trim();
    if (!target) {
      return { ok: false, error: "Endpoint required", removed: false, subscriptionCount: state.subscriptions.length };
    }
    const before = state.subscriptions.length;
    state.subscriptions = state.subscriptions.filter((s) => s.endpoint !== target);
    const removed = state.subscriptions.length !== before;
    if (removed) saveState();
    return { ok: true, removed, subscriptionCount: state.subscriptions.length };
  }

  async function sendToAll({
    title = "Pocket Cloud",
    body = "",
    url = "/#agy",
    tag = "pocket-cloud",
    app = "agy",
    data = {},
    urgency = "normal",
    timeoutMs = 6000,
  } = {}) {
    const subs = state.subscriptions.slice();
    const total = subs.length;
    if (!total) {
      return { ok: true, sent: 0, failed: 0, pruned: 0, total: 0 };
    }
    const doFetch = fetchImpl || global.fetch;
    if (typeof doFetch !== "function") {
      return { ok: false, sent: 0, failed: total, pruned: 0, total, error: "Fetch API unavailable" };
    }

    const payloadJson = JSON.stringify({
      title: String(title || "Pocket Cloud").slice(0, 120),
      body: String(body || "").slice(0, 500),
      url: String(url || "/#agy"),
      tag: String(tag || "pocket-cloud").slice(0, 64),
      app: String(app || "agy"),
      data: data && typeof data === "object" ? data : {},
    });

    const staleEndpoints = new Set();
    let sent = 0;
    let failed = 0;

    await Promise.all(
      subs.map(async (sub) => {
        try {
          const encryptedBody = encryptWebPushPayload({
            payload: payloadJson,
            p256dh: sub.keys.p256dh,
            auth: sub.keys.auth,
          });
          const authHeader = buildVapidAuthHeader({
            endpoint: sub.endpoint,
            publicKey: state.vapid.publicKey,
            privateKeyPem: state.vapid.privateKeyPem,
          });
          const opts = {
            method: "POST",
            headers: {
              Authorization: authHeader,
              "Content-Encoding": "aes128gcm",
              "Content-Type": "application/octet-stream",
              TTL: "3600",
              Urgency: String(urgency || "normal"),
            },
            body: encryptedBody,
          };
          if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" && timeoutMs > 0) {
            opts.signal = AbortSignal.timeout(timeoutMs);
          }
          const res = await doFetch(sub.endpoint, opts);
          const status = res ? Number(res.status || 0) : 0;
          if (res && res.ok) {
            sent += 1;
          } else if (status === 404 || status === 410) {
            staleEndpoints.add(sub.endpoint);
            failed += 1;
          } else {
            failed += 1;
          }
        } catch (err) {
          failed += 1;
          log(`[web-push] delivery error: ${err && err.message ? err.message : String(err)}`);
        }
      })
    );

    const pruned = staleEndpoints.size;
    if (pruned > 0) {
      state.subscriptions = state.subscriptions.filter((s) => !staleEndpoints.has(s.endpoint));
      saveState();
    }

    return {
      ok: sent > 0 || total === 0,
      sent,
      failed,
      pruned,
      total,
    };
  }

  return {
    getPublicKey,
    getStatus,
    subscribe,
    unsubscribe,
    sendToAll,
  };
}

module.exports = {
  generateVapidKeys,
  buildVapidAuthHeader,
  encryptWebPushPayload,
  createWebPushManager,
};
