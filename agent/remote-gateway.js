"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { createRemoteAuth, createGoogleOAuthStore, isHttpsRequest } = require("./remote-auth");
const { renderQrSvg } = require("./qr-encode");
const { renderSecurityPage } = require("./remote-security-ui");

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const GLOBAL_BURST_CAP = 30;
const MAX_BODY_BYTES = 32 * 1024;
const OAUTH_CODE_TTL_MS = 5 * 60 * 1000;
const MAX_OAUTH_CODES = 64;
const GOOGLE_OAUTH_ACCESS_TTL_SEC = 30 * 86400;

function readClusterTokenFromEnvFiles(clusterDir) {
  if (process.env.CLUSTER_TOKEN) return process.env.CLUSTER_TOKEN.trim();
  for (const name of ["cluster.env", "node.env"]) {
    const p = path.join(clusterDir, name);
    try {
      const raw = fs.readFileSync(p, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const m = line.match(/^\s*CLUSTER_TOKEN\s*=\s*(.+?)\s*$/);
        if (m) {
          return m[1].replace(/^['"]|['"]$/g, "").trim();
        }
      }
    } catch {}
  }
  return "";
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const raw = (await readRawBody(req, maxBytes)).trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

async function readFormOrJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const raw = (await readRawBody(req, maxBytes)).trim();
  if (!raw) return {};
  const ct = String((req.headers && req.headers["content-type"]) || "").toLowerCase();
  if (ct.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(raw);
    const out = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return out;
  }
  if (ct.includes("application/json") || raw.startsWith("{")) {
    try {
      return JSON.parse(raw);
    } catch {
      throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
    }
  }
  const params = new URLSearchParams(raw);
  const out = {};
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

function parseBasicAuth(req) {
  const raw = String((req && req.headers && req.headers.authorization) || "").trim();
  if (!raw.toLowerCase().startsWith("basic ")) return null;
  try {
    const decoded = Buffer.from(raw.slice(6).trim(), "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon < 0) return null;
    return {
      clientId: decoded.slice(0, colon),
      clientSecret: decoded.slice(colon + 1),
    };
  } catch {
    return null;
  }
}

function timingSafeTextEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a || "")).digest();
  const hb = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function sanitizeNextPath(raw) {
  const s = String(raw || "/").trim();
  if (!s.startsWith("/") || s.startsWith("//") || s.startsWith("/\\") || s.includes("\r") || s.includes("\n")) {
    return "/";
  }
  if (s.startsWith("/_remote/login")) return "/";
  return s;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, statusCode, html, extraHeaders = {}) {
  const body = Buffer.from(html, "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    ...extraHeaders,
  });
  res.end(body);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderLoginPage({ configured, totpEnabled, safeNext }) {
  const nextAttr = escapeHtml(safeNext);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Pocket Cloud — Remote Sign-In</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    background: #0a0f18;
    color: #e6edf7;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .card {
    width: 100%;
    max-width: 420px;
    background: #121a29;
    border: 1px solid #24324a;
    border-radius: 14px;
    padding: 28px;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
  }
  h1 {
    margin: 0 0 8px;
    font-size: 1.35rem;
    font-weight: 650;
    letter-spacing: -0.01em;
  }
  .sub {
    margin: 0 0 22px;
    color: #9cb0cc;
    font-size: 0.92rem;
    line-height: 1.45;
  }
  .field {
    margin-bottom: 16px;
  }
  label {
    display: block;
    margin-bottom: 6px;
    font-size: 0.85rem;
    font-weight: 600;
    color: #c2d1e5;
  }
  input {
    width: 100%;
    padding: 11px 12px;
    border-radius: 9px;
    border: 1px solid #2b3c58;
    background: #0c1320;
    color: #f4f7fc;
    font-size: 0.98rem;
  }
  input:focus {
    outline: 2px solid #4ea1ff;
    outline-offset: 1px;
  }
  button {
    width: 100%;
    padding: 12px 14px;
    border: 0;
    border-radius: 9px;
    background: #2f7df6;
    color: #ffffff;
    font-size: 0.98rem;
    font-weight: 600;
    cursor: pointer;
  }
  button:hover { background: #468dfb; }
  button:disabled { opacity: 0.6; cursor: wait; }
  .msg {
    margin-top: 14px;
    padding: 10px 12px;
    border-radius: 8px;
    font-size: 0.88rem;
    line-height: 1.4;
    display: none;
  }
  .msg.show { display: block; }
  .msg.err {
    background: rgba(239, 68, 68, 0.14);
    border: 1px solid rgba(239, 68, 68, 0.4);
    color: #fca5a5;
  }
  .msg.warn {
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.35);
    color: #fcd34d;
  }
  pre {
    background: #090e17;
    border: 1px solid #233046;
    border-radius: 8px;
    padding: 10px 12px;
    overflow-x: auto;
    font-size: 0.82rem;
    color: #9dd1ff;
  }
</style>
</head>
<body>
  <main class="card">
    <h1>Pocket Cloud Remote</h1>
    ${
      configured
        ? `<p class="sub">Sign in directly to this Pocket Cloud cluster. Credentials stay strictly on this cluster.</p>
    <form id="login-form" data-next="${nextAttr}">
      <div class="field">
        <label for="passphrase">Remote Passphrase</label>
        <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" minlength="16" required autofocus />
      </div>
      ${
        totpEnabled
          ? `<div class="field">
        <label for="totp">Authenticator Code (6 digits)</label>
        <input id="totp" name="totp" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" required />
      </div>`
          : ""
      }
      <button id="submit-btn" type="submit">Unlock Remote Session</button>
      <div id="err-box" class="msg err" role="alert"></div>
    </form>`
        : `<p class="sub">Remote access is locked until the cluster owner sets a remote passphrase locally.</p>
    <div class="msg warn show">On the host terminal, run:</div>
    <pre>./scripts/clusterctl remote set-passphrase --totp</pre>
    <p class="sub">Once configured, reload this page to sign in.</p>`
    }
  </main>
  ${
    configured
      ? `<script>
  (function () {
    const form = document.getElementById("login-form");
    const errBox = document.getElementById("err-box");
    const btn = document.getElementById("submit-btn");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      errBox.classList.remove("show");
      btn.disabled = true;
      try {
        const payload = {
          passphrase: document.getElementById("passphrase").value,
          next: form.getAttribute("data-next") || "/",
        };
        const totpEl = document.getElementById("totp");
        if (totpEl) payload.totp = totpEl.value.trim();
        const res = await fetch("/_remote/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          if (res.status === 403 && !data.error) {
            errBox.textContent = res.headers.get("cf-mitigated")
              ? "Blocked by Cloudflare security challenge (HTTP 403). Reload this page and try again."
              : "Blocked upstream with HTTP 403 before reaching Pocket Cloud (likely a corporate IT web filter or proxy policy).";
          } else {
            errBox.textContent = data.error || ("Sign-in failed (" + res.status + ")");
          }
          errBox.classList.add("show");
          return;
        }
        window.location.assign(data.redirect || "/");
      } catch (err) {
        errBox.textContent = "Network error while signing in.";
        errBox.classList.add("show");
      } finally {
        btn.disabled = false;
      }
    });
  })();
  </script>`
      : ""
  }
</body>
</html>`;
}

function renderGoogleOAuthPage({ handle, configured, alreadySignedIn, totpEnabled, clientId, redirectUri, state }) {
  const safeHandle = escapeHtml(handle || "cluster");
  const safeClientId = escapeHtml(clientId || "");
  const safeRedirectUri = escapeHtml(redirectUri || "");
  const safeState = escapeHtml(state || "");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Pocket Cloud — Link Google Home</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    background: #0a0f18;
    color: #e6edf7;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .card {
    width: 100%;
    max-width: 440px;
    background: #121a29;
    border: 1px solid #24324a;
    border-radius: 14px;
    padding: 28px;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
  }
  h1 {
    margin: 0 0 8px;
    font-size: 1.32rem;
    font-weight: 650;
    letter-spacing: -0.01em;
  }
  .sub {
    margin: 0 0 18px;
    color: #9cb0cc;
    font-size: 0.92rem;
    line-height: 1.45;
  }
  .scope-box {
    margin: 0 0 20px;
    padding: 12px 14px;
    border-radius: 10px;
    background: #0d1626;
    border: 1px solid #22344f;
    font-size: 0.88rem;
    color: #c7d9f0;
    line-height: 1.45;
  }
  .field { margin-bottom: 16px; }
  label {
    display: block;
    margin-bottom: 6px;
    font-size: 0.85rem;
    font-weight: 600;
    color: #c2d1e5;
  }
  input {
    width: 100%;
    padding: 11px 12px;
    border-radius: 9px;
    border: 1px solid #2b3c58;
    background: #0c1320;
    color: #f4f7fc;
    font-size: 0.98rem;
  }
  input:focus {
    outline: 2px solid #4ea1ff;
    outline-offset: 1px;
  }
  button {
    width: 100%;
    padding: 12px 14px;
    border: 0;
    border-radius: 9px;
    background: #2f7df6;
    color: #ffffff;
    font-size: 0.98rem;
    font-weight: 600;
    cursor: pointer;
  }
  button:hover { background: #468dfb; }
  button:disabled { opacity: 0.6; cursor: wait; }
  .msg {
    margin-top: 14px;
    padding: 10px 12px;
    border-radius: 8px;
    font-size: 0.88rem;
    line-height: 1.4;
    display: none;
  }
  .msg.show { display: block; }
  .msg.err {
    background: rgba(239, 68, 68, 0.14);
    border: 1px solid rgba(239, 68, 68, 0.4);
    color: #fca5a5;
  }
  .msg.warn {
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.35);
    color: #fcd34d;
  }
</style>
</head>
<body>
  <main class="card">
    <h1>Link Google Home to Pocket Cloud Lights</h1>
    <p class="sub">Authorize Google Home to control lights on cluster <strong>${safeHandle}</strong>.</p>
    <div class="scope-box">
      <strong>Scope granted:</strong> Lights control only (on/off, brightness, color, color temperature). Door locks, critical plugs, and cluster admin APIs remain strictly blocked.
    </div>
    ${
      configured
        ? `<form id="oauth-form" data-client-id="${safeClientId}" data-redirect-uri="${safeRedirectUri}" data-state="${safeState}" data-signed-in="${alreadySignedIn ? "1" : "0"}">
      ${
        alreadySignedIn
          ? `<p class="sub">Your Pocket Cloud session is already signed in. Click below to finish linking Google Home.</p>`
          : `<div class="field">
        <label for="passphrase">Remote Passphrase</label>
        <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" minlength="16" required autofocus />
      </div>
      ${
        totpEnabled
          ? `<div class="field">
        <label for="totp">Authenticator Code (6 digits)</label>
        <input id="totp" name="totp" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" required />
      </div>`
          : ""
      }`
      }
      <button id="submit-btn" type="submit">${alreadySignedIn ? "Authorize Google Home" : "Sign In &amp; Link Google Home"}</button>
      <div id="err-box" class="msg err" role="alert"></div>
    </form>`
        : `<div class="msg warn show">Remote passphrase is not configured on this cluster yet. Run <code>./scripts/clusterctl remote set-passphrase --totp</code> locally first.</div>`
    }
  </main>
  ${
    configured
      ? `<script>
  (function () {
    const form = document.getElementById("oauth-form");
    const errBox = document.getElementById("err-box");
    const btn = document.getElementById("submit-btn");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      errBox.classList.remove("show");
      btn.disabled = true;
      try {
        const payload = {
          client_id: form.getAttribute("data-client-id") || "",
          redirect_uri: form.getAttribute("data-redirect-uri") || "",
          state: form.getAttribute("data-state") || "",
        };
        const passEl = document.getElementById("passphrase");
        if (passEl) payload.passphrase = passEl.value;
        const totpEl = document.getElementById("totp");
        if (totpEl) payload.totp = totpEl.value.trim();
        const res = await fetch("/_remote/oauth/authorize", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok || !data.redirectUrl) {
          errBox.textContent = data.error || ("Authorization failed (" + res.status + ")");
          errBox.classList.add("show");
          return;
        }
        window.location.assign(data.redirectUrl);
      } catch (err) {
        errBox.textContent = "Network error while authorizing Google Home.";
        errBox.classList.add("show");
      } finally {
        btn.disabled = false;
      }
    });
  })();
  </script>`
      : ""
  }
</body>
</html>`;
}

function createRemoteGateway(opts = {}) {
  const host = String(opts.host || process.env.REMOTE_GATEWAY_HOST || "127.0.0.1").trim();
  if (host !== "127.0.0.1" && host !== "::1" && process.env.ALLOW_NON_LOOPBACK !== "1") {
    throw new Error(`Refusing to bind remote lockdown gateway on non-loopback host '${host}'`);
  }
  const port = opts.port !== undefined ? Number(opts.port) : Number(process.env.REMOTE_GATEWAY_PORT || 8089);
  const upstreamHost = String(opts.upstreamHost || process.env.UPSTREAM_HOST || "127.0.0.1").trim();
  const upstreamPort = Number(opts.upstreamPort || process.env.UPSTREAM_PORT || 8080);
  const clusterDir = opts.clusterDir || path.join(os.homedir(), ".cluster");
  const auth =
    opts.auth ||
    createRemoteAuth({
      clusterDir,
      filePath: opts.authFilePath || null,
    });
  const googleOAuth =
    opts.googleOAuth ||
    createGoogleOAuthStore({
      clusterDir,
      filePath: opts.googleOAuthFilePath || null,
    });
  const resolveClusterToken =
    typeof opts.getClusterToken === "function"
      ? opts.getClusterToken
      : () => (opts.clusterToken !== undefined ? opts.clusterToken : readClusterTokenFromEnvFiles(clusterDir));

  const remoteDomain = String(opts.remoteDomain || process.env.REMOTE_DOMAIN || "pocket-cloud.dev")
    .trim()
    .toLowerCase();
  const failByIp = new Map();
  const globalFailTimes = [];
  const pendingOAuthCodes = new Map();
  let pendingTotp = null;

  function pruneOAuthCodes(nowMs = Date.now()) {
    for (const [k, rec] of pendingOAuthCodes.entries()) {
      if (!rec || rec.expMs <= nowMs) {
        pendingOAuthCodes.delete(k);
      }
    }
    while (pendingOAuthCodes.size > MAX_OAUTH_CODES) {
      const oldestKey = pendingOAuthCodes.keys().next().value;
      if (!oldestKey) break;
      pendingOAuthCodes.delete(oldestKey);
    }
  }

  function hashOAuthCode(code) {
    return crypto.createHash("sha256").update(String(code || "")).digest("hex");
  }

  function isAllowedHost(req) {
    const handle = auth.getStatus().handle;
    if (!handle) return true;
    const rawHost = String((req.headers && req.headers.host) || "").trim().toLowerCase();
    if (!rawHost) return false;
    const hostname = rawHost.startsWith("[")
      ? rawHost.slice(1, rawHost.indexOf("]"))
      : rawHost.replace(/:\d+$/, "");
    if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1") return true;
    return hostname === `${handle}.${remoteDomain}`;
  }

  function getClientIp(req) {
    const ra = (req.socket && req.socket.remoteAddress) || "";
    const isLoopbackPeer = ra === "127.0.0.1" || ra === "::1" || ra === "::ffff:127.0.0.1";
    const cfIp = isLoopbackPeer ? String((req.headers && req.headers["cf-connecting-ip"]) || "").trim() : "";
    return cfIp || ra || "unknown";
  }

  function pruneRateLimits() {
    const now = Date.now();
    for (const [ip, rec] of failByIp.entries()) {
      if (!rec || (rec.resetAt <= now && (rec.lockedUntil || 0) <= now)) {
        failByIp.delete(ip);
      }
    }
    while (globalFailTimes.length && globalFailTimes[0] + LOGIN_WINDOW_MS <= now) {
      globalFailTimes.shift();
    }
  }

  function checkRateLimit(ip) {
    pruneRateLimits();
    const now = Date.now();
    const rec = failByIp.get(ip);
    let waitMs = 0;
    if (rec && rec.lockedUntil && rec.lockedUntil > now) {
      waitMs = Math.max(waitMs, rec.lockedUntil - now);
    }
    if (globalFailTimes.length >= GLOBAL_BURST_CAP && globalFailTimes[0] + LOGIN_WINDOW_MS > now) {
      waitMs = Math.max(waitMs, globalFailTimes[0] + LOGIN_WINDOW_MS - now);
    }
    return {
      limited: waitMs > 0,
      waitSec: Math.max(1, Math.ceil(waitMs / 1000)),
    };
  }

  function recordFailure(ip) {
    const now = Date.now();
    globalFailTimes.push(now);
    const prev = failByIp.get(ip);
    const rec =
      prev && prev.resetAt > now ? prev : { count: 0, resetAt: now + LOGIN_WINDOW_MS, lockedUntil: 0 };
    rec.count += 1;
    rec.resetAt = now + LOGIN_WINDOW_MS;
    if (rec.count >= 5) {
      const steps = Math.min(4, rec.count - 5);
      const lockoutMs = 15000 * Math.pow(3, steps); // 15s, 45s, 135s, 405s, 1215s
      rec.lockedUntil = now + lockoutMs;
    }
    failByIp.set(ip, rec);
  }

  function clearFailures(ip) {
    failByIp.delete(ip);
  }

  function isRootOpenAiCompatPath(p) {
    return p === "/v1/models" || p === "/v1/chat/completions";
  }

  function isScopedEvenCasterApiPath(p) {
    return (typeof p === "string" && p.startsWith("/even-caster/api/") && !p.includes("..")) || isRootOpenAiCompatPath(p);
  }

  function isScopedRiddlesDiaryApiPath(p) {
    return typeof p === "string" && p.startsWith("/riddles-diary/api/") && !p.includes("..");
  }

  function isGoogleSmartHomeFulfillmentPath(p, method) {
    return method === "POST" && p === "/api/google-smarthome/fulfillment";
  }

  function isPocketCallCallbackTriggerPath(p, method) {
    return method === "POST" && /^\/pocket-call\/api\/callbacks\/[A-Za-z0-9_-]+\/trigger$/.test(String(p || ""));
  }

  function isCorsAllowedPath(p) {
    return p === "/_remote/api/device-token" || isScopedEvenCasterApiPath(p) || isScopedRiddlesDiaryApiPath(p);
  }

  function buildCorsHeaders() {
    return {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Sample-Rate",
      "Access-Control-Max-Age": "600",
    };
  }

  function buildHttpsHeaders(httpsReq) {
    return httpsReq ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" } : {};
  }

  function sanitizeLogVal(val, maxLen = 80) {
    return String(val === undefined || val === null ? "" : val)
      .replace(/[\r\n\t]+/g, " ")
      .trim()
      .slice(0, maxLen);
  }

  function logGatewayEvent(kind, fields = {}) {
    const parts = [];
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null || v === "") continue;
      const limit = k === "ua" ? 60 : 80;
      parts.push(`${k}=${JSON.stringify(sanitizeLogVal(v, limit))}`);
    }
    console.log(`[remote-gateway] ${new Date().toISOString()} ${kind}${parts.length ? " " + parts.join(" ") : ""}`);
  }

  function normalizeHostForScheme(rawHost, isHttps) {
    const lower = String(rawHost || "").trim().toLowerCase();
    const defaultPort = isHttps ? ":443" : ":80";
    return lower.endsWith(defaultPort) ? lower.slice(0, -defaultPort.length) : lower;
  }

  function isExactSameOrigin(req) {
    const rawOrigin = String((req.headers && req.headers.origin) || "").trim();
    const rawHost = String((req.headers && req.headers.host) || "").trim();
    if (!rawOrigin || rawOrigin.toLowerCase() === "null" || !rawHost) return false;
    let parsed;
    try {
      parsed = new URL(rawOrigin);
    } catch {
      return false;
    }
    const httpsReq = isHttpsRequest(req);
    const expectedProto = httpsReq ? "https:" : "http:";
    return (
      parsed.protocol === expectedProto &&
      normalizeHostForScheme(parsed.host, httpsReq) === normalizeHostForScheme(rawHost, httpsReq)
    );
  }

  function isCrossSiteMutation(req) {
    const method = String(req.method || "GET").toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
    const sfs = String((req.headers && req.headers["sec-fetch-site"]) || "").trim().toLowerCase();
    if (sfs === "cross-site") {
      return !isExactSameOrigin(req);
    }
    return false;
  }

  function buildForwardHeaders(req, { forUpgrade = false, stripCrossSite = false } = {}) {
    const out = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      const low = k.toLowerCase();
      if (
        (!forUpgrade && (low === "connection" || low === "upgrade")) ||
        low === "keep-alive" ||
        low === "proxy-authenticate" ||
        low === "proxy-authorization" ||
        low === "te" ||
        low === "trailers" ||
        low === "transfer-encoding" ||
        low === "x-cluster-token" ||
        low === "authorization" ||
        (stripCrossSite && (low === "sec-fetch-site" || low === "sec-fetch-mode" || low === "sec-fetch-dest" || low === "origin"))
      ) {
        continue;
      }
      if (low === "cookie" && typeof v === "string") {
        const filtered = v
          .split(";")
          .map((p) => p.trim())
          .filter(
            (p) =>
              p &&
              !p.startsWith("__Host-pc_remote=") &&
              !p.startsWith("pc_remote=") &&
              !p.startsWith("pc_session=")
          )
          .join("; ");
        if (filtered) out[k] = filtered;
        continue;
      }
      out[k] = v;
    }
    const tok = resolveClusterToken();
    if (tok) {
      out["x-cluster-token"] = tok;
    }
    if (req.headers.host) {
      out["x-forwarded-host"] = req.headers.host;
    }
    out["x-forwarded-proto"] = isHttpsRequest(req) ? "https" : "http";
    return out;
  }

  function proxyHttpRequest(req, res, { extraHeaders = null, stripCrossSite = false, targetPath = null, targetPort = null } = {}) {
    const port = targetPort || upstreamPort;
    const headers = buildForwardHeaders(req, { stripCrossSite });
    const isSseReq = String((req.headers && req.headers.accept) || "").toLowerCase().includes("text/event-stream");
    let upResRef = null;
    let cleanedUp = false;
    let upReq = null;

    const cleanupUpstream = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (upResRef && !upResRef.destroyed) {
        try { upResRef.destroy(); } catch {}
      }
      if (upReq && !upReq.destroyed) {
        try { upReq.destroy(); } catch {}
      }
    };

    upReq = http.request(
      {
        hostname: upstreamHost,
        port,
        method: req.method,
        path: targetPath || req.url || "/",
        headers,
        agent: isSseReq ? false : undefined,
      },
      (upRes) => {
        upResRef = upRes;
        if (cleanedUp) {
          try { upRes.destroy(); } catch {}
          return;
        }
        const isSse = String(upRes.headers["content-type"] || "").toLowerCase().includes("text/event-stream");
        if (isSse) {
          if (typeof upReq.setTimeout === "function") upReq.setTimeout(0);
          if (res.socket && typeof res.socket.setTimeout === "function") res.socket.setTimeout(0);
          if (upRes.socket && typeof upRes.socket.setTimeout === "function") upRes.socket.setTimeout(0);
        }
        upRes.on("error", () => {
          try {
            if (!res.writableEnded) res.destroy();
          } catch {}
          cleanupUpstream();
        });
        const resHeaders = { ...upRes.headers };
        delete resHeaders["transfer-encoding"];
        if (resHeaders["set-cookie"]) {
          const list = Array.isArray(resHeaders["set-cookie"])
            ? resHeaders["set-cookie"]
            : [String(resHeaders["set-cookie"])];
          const safeCookies = list.filter((c) => !String(c).trim().toLowerCase().startsWith("pc_session="));
          if (safeCookies.length) resHeaders["set-cookie"] = safeCookies;
          else delete resHeaders["set-cookie"];
        }
        if (isSse) {
          resHeaders["cache-control"] = "no-cache, no-transform";
          resHeaders["x-accel-buffering"] = "no";
          resHeaders["connection"] = "keep-alive";
        } else {
          resHeaders["cache-control"] = "private, no-store";
        }
        resHeaders["pragma"] = "no-cache";
        resHeaders["vary"] = "Cookie";
        resHeaders["x-content-type-options"] = "nosniff";
        resHeaders["referrer-policy"] = "same-origin";
        if (extraHeaders && typeof extraHeaders === "object") {
          Object.assign(resHeaders, extraHeaders);
          resHeaders["vary"] = "Cookie, Origin";
        }
        if (isHttpsRequest(req)) {
          resHeaders["strict-transport-security"] = "max-age=31536000; includeSubDomains";
        }
        if (typeof resHeaders.location === "string") {
          const prefix = `http://${upstreamHost}:${port}`;
          if (resHeaders.location.startsWith(prefix)) {
            resHeaders.location = resHeaders.location.slice(prefix.length) || "/";
          }
        }
        if (upRes.statusCode === 403) {
          const reqPath = String(req.url || "/").split("?")[0];
          logGatewayEvent("upstream-403", {
            method: String(req.method || "GET").toUpperCase(),
            path: reqPath,
            ip: getClientIp(req),
          });
        }
        res.writeHead(upRes.statusCode || 502, resHeaders);
        if (isSse && typeof res.flushHeaders === "function") {
          res.flushHeaders();
        }
        upRes.pipe(res);
      }
    );
    const onClientClose = () => {
      if (!res.writableEnded) cleanupUpstream();
    };
    res.once("close", onClientClose);
    res.once("error", cleanupUpstream);
    req.once("aborted", cleanupUpstream);
    res.once("finish", () => {
      res.removeListener("close", onClientClose);
    });
    upReq.on("error", (err) => {
      if (cleanedUp) return;
      const reqPath = String(req.url || "/").split("?")[0];
      if (isGoogleSmartHomeFulfillmentPath(reqPath, String(req.method || "GET").toUpperCase())) {
        console.log(
          `[remote-gateway] ${new Date().toISOString()} google-smarthome 502 upstream_error=${(err && err.code) || "unknown"}`
        );
      }
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: "Local Pocket Cloud upstream unavailable" });
      } else {
        try { res.end(); } catch {}
      }
    });
    req.pipe(upReq);
  }

  async function handleRequest(req, res) {
    try {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const p = urlObj.pathname;
      const method = String(req.method || "GET").toUpperCase();
      const httpsReq = isHttpsRequest(req);

      const httpsHeaders = buildHttpsHeaders(httpsReq);

      if (!isAllowedHost(req)) {
        logGatewayEvent("421 misdirected-host", {
          host: (req.headers && req.headers.host) || "",
          ip: getClientIp(req),
        });
        return sendJson(res, 421, { ok: false, error: "Misdirected host" }, httpsHeaders);
      }

      const corsHeaders = isCorsAllowedPath(p) ? buildCorsHeaders(req) : {};
      if (method === "OPTIONS" && isCorsAllowedPath(p)) {
        res.writeHead(204, {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          ...httpsHeaders,
          ...corsHeaders,
        });
        return res.end();
      }

      const hasEvenCasterBearer =
        isScopedEvenCasterApiPath(p) && auth.verifyDeviceToken(req, { requiredScope: "even-caster" });
      const hasRiddlesDiaryBearer =
        isScopedRiddlesDiaryApiPath(p) && auth.verifyDeviceToken(req, { requiredScope: "riddles-diary" });
      const hasScopedBearer = hasEvenCasterBearer || hasRiddlesDiaryBearer;
      const isGoogleFulfillment = isGoogleSmartHomeFulfillmentPath(p, method);
      const googleBearerCheck = isGoogleFulfillment
        ? auth.inspectDeviceToken(req, { requiredScope: "google-smarthome" })
        : { ok: false, reason: "not_applicable" };
      const hasGoogleBearer = googleBearerCheck.ok;
      const hasCallbackToken =
        isPocketCallCallbackTriggerPath(p, method) &&
        String((req.headers && req.headers["x-callback-token"]) || "").trim().length >= 24;
      const allowCrossSite =
        p === "/_remote/api/device-token" ||
        p === "/_remote/oauth/token" ||
        hasScopedBearer ||
        hasGoogleBearer ||
        hasCallbackToken;
      const rawSfs = String((req.headers && req.headers["sec-fetch-site"]) || "").trim().toLowerCase();
      if (isCrossSiteMutation(req) && !allowCrossSite) {
        logGatewayEvent("403 csrf-blocked", {
          method,
          path: p,
          sfs: rawSfs,
          origin: (req.headers && req.headers.origin) || "",
          host: (req.headers && req.headers.host) || "",
          ip: getClientIp(req),
          ua: (req.headers && req.headers["user-agent"]) || "",
        });
        return sendJson(res, 403, { ok: false, error: "Cross-site request blocked" }, httpsHeaders);
      }

      // Unauthenticated allowlist (strictly limited to health, static trust metadata, sign-in shell, and Google OAuth endpoints)
      if (p === "/_remote/health" && (method === "GET" || method === "HEAD")) {
        if (method === "HEAD") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...httpsHeaders });
          return res.end();
        }
        return sendJson(res, 200, { ok: true }, httpsHeaders);
      }

      if (p === "/robots.txt" && (method === "GET" || method === "HEAD")) {
        const body = Buffer.from("User-agent: *\nDisallow: /\n", "utf8");
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Length": String(body.length),
          "Cache-Control": "public, max-age=86400",
          "X-Content-Type-Options": "nosniff",
          ...httpsHeaders,
        });
        return res.end(method === "HEAD" ? undefined : body);
      }

      if (p === "/favicon.ico" && (method === "GET" || method === "HEAD")) {
        const svg = Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#080d16"/><rect x="4" y="4" width="24" height="24" rx="5" fill="#101827" stroke="#3b82f6" stroke-width="2"/><path d="M11 22V10h6a4 4 0 0 1 0 8h-3v4h-3zm3-7h3a1.5 1.5 0 0 0 0-3h-3v3z" fill="#60a5fa"/></svg>',
          "utf8"
        );
        res.writeHead(200, {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Content-Length": String(svg.length),
          "Cache-Control": "public, max-age=86400",
          "X-Content-Type-Options": "nosniff",
          ...httpsHeaders,
        });
        return res.end(method === "HEAD" ? undefined : svg);
      }

      if (p === "/.well-known/security.txt" && (method === "GET" || method === "HEAD")) {
        const handle = auth.getStatus().handle;
        const canonicalHost = handle ? `${handle}.${remoteDomain}` : remoteDomain;
        const body = Buffer.from(
          `Contact: https://github.com/tekjanson/pocket-cloud-public/security\n` +
            `Policy: https://github.com/tekjanson/pocket-cloud-public/blob/main/SECURITY.md\n` +
            `Canonical: https://${canonicalHost}/.well-known/security.txt\n` +
            `Expires: 2028-12-31T00:00:00.000Z\n`,
          "utf8"
        );
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Length": String(body.length),
          "Cache-Control": "public, max-age=86400",
          "X-Content-Type-Options": "nosniff",
          ...httpsHeaders,
        });
        return res.end(method === "HEAD" ? undefined : body);
      }

      if (p === "/_remote/oauth/authorize" && (method === "GET" || method === "HEAD")) {
        const creds = googleOAuth.getCredentials();
        if (!creds.configured || !creds.enabled) {
          return sendJson(res, 503, { ok: false, error: "Google Smart Home OAuth is not configured on this cluster" });
        }
        const responseType = String(urlObj.searchParams.get("response_type") || "").trim();
        const clientId = String(urlObj.searchParams.get("client_id") || "").trim();
        const redirectUri = String(urlObj.searchParams.get("redirect_uri") || "").trim();
        const state = String(urlObj.searchParams.get("state") || "");
        if (responseType !== "code") {
          return sendJson(res, 400, { ok: false, error: "Unsupported response_type (expected 'code')" });
        }
        if (!clientId || !timingSafeTextEqual(clientId, creds.clientId)) {
          return sendJson(res, 400, { ok: false, error: "Invalid OAuth client_id" });
        }
        if (!googleOAuth.isValidRedirectUri(redirectUri)) {
          return sendJson(res, 400, { ok: false, error: "Invalid Google OAuth redirect_uri" });
        }
        if (method === "HEAD") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          return res.end();
        }
        const st = auth.getStatus();
        const alreadySignedIn = auth.verifySessionCookie(req, { isHttps: httpsReq });
        const html = renderGoogleOAuthPage({
          handle: st.handle,
          configured: st.configured,
          alreadySignedIn,
          totpEnabled: st.totpEnabled,
          clientId,
          redirectUri,
          state,
        });
        return sendHtml(res, 200, html, httpsHeaders);
      }

      if (p === "/_remote/oauth/authorize" && method === "POST") {
        const creds = googleOAuth.getCredentials();
        if (!creds.configured || !creds.enabled) {
          return sendJson(res, 503, { ok: false, error: "Google Smart Home OAuth is not configured on this cluster" });
        }
        const body = await readJsonBody(req);
        const clientId = String(body.client_id || "").trim();
        const redirectUri = String(body.redirect_uri || "").trim();
        const state = body.state !== undefined && body.state !== null ? String(body.state) : "";
        if (!clientId || !timingSafeTextEqual(clientId, creds.clientId)) {
          return sendJson(res, 400, { ok: false, error: "Invalid OAuth client_id" });
        }
        if (!googleOAuth.isValidRedirectUri(redirectUri)) {
          return sendJson(res, 400, { ok: false, error: "Invalid Google OAuth redirect_uri" });
        }

        const alreadySignedIn = auth.verifySessionCookie(req, { isHttps: httpsReq });
        let sessionCookieHeader = null;
        if (!alreadySignedIn) {
          if (!auth.isConfigured()) {
            return sendJson(res, 503, { ok: false, error: "Remote passphrase is not configured on this cluster yet" });
          }
          const ip = getClientIp(req);
          const rl = checkRateLimit(ip);
          if (rl.limited) {
            return sendJson(
              res,
              429,
              { ok: false, error: `Too many failed sign-in attempts. Try again in ${rl.waitSec}s.` },
              { "Retry-After": String(rl.waitSec) }
            );
          }
          const passOk = await auth.verifyPassphrase(body.passphrase || "");
          const st = auth.getStatus();
          const totpOk = !st.totpEnabled || auth.verifyTotp(body.totp || "");
          if (!passOk || !totpOk) {
            recordFailure(ip);
            await new Promise((r) => setTimeout(r, 250));
            return sendJson(res, 401, { ok: false, error: "Invalid passphrase or authenticator code" });
          }
          clearFailures(ip);
          sessionCookieHeader = auth.issueSessionCookie({ isHttps: httpsReq }).header;
        }

        const code = crypto.randomBytes(32).toString("hex");
        pruneOAuthCodes();
        pendingOAuthCodes.set(hashOAuthCode(code), {
          clientId,
          redirectUri,
          expMs: Date.now() + OAUTH_CODE_TTL_MS,
        });
        pruneOAuthCodes();
        const targetUrl = new URL(redirectUri);
        targetUrl.searchParams.set("code", code);
        if (state !== "") {
          targetUrl.searchParams.set("state", state);
        }
        return sendJson(
          res,
          200,
          { ok: true, redirectUrl: targetUrl.toString() },
          sessionCookieHeader ? { "Set-Cookie": sessionCookieHeader } : {}
        );
      }

      if (p === "/_remote/oauth/token" && method === "POST") {
        const logOAuthToken = (grant, statusCode, errorCode) => {
          const safeGrant = String(grant || "missing").replace(/[^a-z0-9_:-]/gi, "").slice(0, 40) || "missing";
          console.log(
            `[remote-gateway] ${new Date().toISOString()} google-oauth token grant=${safeGrant} status=${statusCode}${errorCode ? ` error=${errorCode}` : ""}`
          );
        };
        const creds = googleOAuth.getCredentials();
        if (!creds.configured || !creds.enabled) {
          logOAuthToken("missing", 503, "temporarily_unavailable");
          return sendJson(res, 503, { error: "temporarily_unavailable", error_description: "Google Smart Home OAuth is not configured" });
        }
        const body = await readFormOrJsonBody(req);
        const basic = parseBasicAuth(req);
        const clientId = String(body.client_id || (basic && basic.clientId) || "").trim();
        const clientSecret = String(body.client_secret || (basic && basic.clientSecret) || "").trim();
        const grantType = String(body.grant_type || "").trim();
        if (!googleOAuth.verifyClient(clientId, clientSecret)) {
          logOAuthToken(grantType, 401, "invalid_client");
          return sendJson(res, 401, { error: "invalid_client" });
        }
        if (grantType === "authorization_code") {
          const code = String(body.code || "").trim();
          if (!code) {
            logOAuthToken(grantType, 400, "invalid_grant");
            return sendJson(res, 400, { error: "invalid_grant" });
          }
          const codeKey = hashOAuthCode(code);
          const rec = pendingOAuthCodes.get(codeKey);
          pendingOAuthCodes.delete(codeKey);
          if (!rec || rec.expMs <= Date.now()) {
            logOAuthToken(grantType, 400, "invalid_grant");
            return sendJson(res, 400, { error: "invalid_grant" });
          }
          if (!timingSafeTextEqual(rec.clientId, clientId)) {
            logOAuthToken(grantType, 400, "invalid_grant");
            return sendJson(res, 400, { error: "invalid_grant" });
          }
          if (body.redirect_uri !== undefined && String(body.redirect_uri).trim() !== rec.redirectUri) {
            logOAuthToken(grantType, 400, "invalid_grant");
            return sendJson(res, 400, { error: "invalid_grant" });
          }
          const access = auth.issueDeviceToken({ scope: "google-smarthome", ttlSec: GOOGLE_OAUTH_ACCESS_TTL_SEC });
          const refresh = auth.issueDeviceToken({ scope: "google-smarthome-refresh", ttlSec: 10 * 365 * 86400 });
          logOAuthToken(grantType, 200);
          return sendJson(res, 200, {
            token_type: "Bearer",
            access_token: access.token,
            refresh_token: refresh.token,
            expires_in: GOOGLE_OAUTH_ACCESS_TTL_SEC,
          });
        }
        if (grantType === "refresh_token") {
          const refreshToken = String(body.refresh_token || "").trim();
          if (!auth.verifyRawDeviceToken(refreshToken, { requiredScope: "google-smarthome-refresh" })) {
            logOAuthToken(grantType, 400, "invalid_grant");
            return sendJson(res, 400, { error: "invalid_grant" });
          }
          const access = auth.issueDeviceToken({ scope: "google-smarthome", ttlSec: GOOGLE_OAUTH_ACCESS_TTL_SEC });
          logOAuthToken(grantType, 200);
          return sendJson(res, 200, {
            token_type: "Bearer",
            access_token: access.token,
            expires_in: GOOGLE_OAUTH_ACCESS_TTL_SEC,
          });
        }
        logOAuthToken(grantType, 400, "unsupported_grant_type");
        return sendJson(res, 400, { error: "unsupported_grant_type" });
      }

      if (p === "/_remote/login" && (method === "GET" || method === "HEAD")) {
        const st = auth.getStatus();
        const safeNext = sanitizeNextPath(urlObj.searchParams.get("next"));
        const html = renderLoginPage({ configured: st.configured, totpEnabled: st.totpEnabled, safeNext });
        if (method === "HEAD") {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "same-origin",
            "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
            ...httpsHeaders,
          });
          return res.end();
        }
        return sendHtml(res, 200, html, httpsHeaders);
      }

      if (p === "/_remote/api/login" && method === "POST") {
        if (!auth.isConfigured()) {
          return sendJson(res, 503, { ok: false, error: "Remote passphrase is not configured on this cluster yet" }, httpsHeaders);
        }
        const ip = getClientIp(req);
        const rl = checkRateLimit(ip);
        if (rl.limited) {
          logGatewayEvent("login-rate-limited", { ip, status: 429, waitSec: rl.waitSec });
          return sendJson(
            res,
            429,
            { ok: false, error: `Too many failed sign-in attempts. Try again in ${rl.waitSec}s.` },
            { "Retry-After": String(rl.waitSec), ...httpsHeaders }
          );
        }
        const body = await readJsonBody(req);
        const passOk = await auth.verifyPassphrase(body.passphrase || "");
        const st = auth.getStatus();
        const totpOk = !st.totpEnabled || auth.verifyTotp(body.totp || "");
        if (!passOk || !totpOk) {
          recordFailure(ip);
          logGatewayEvent("login-failed", { ip, status: 401 });
          await new Promise((r) => setTimeout(r, 250));
          return sendJson(res, 401, { ok: false, error: "Invalid passphrase or authenticator code" }, httpsHeaders);
        }
        clearFailures(ip);
        logGatewayEvent("login-ok", { ip, status: 200 });
        const cookie = auth.issueSessionCookie({ isHttps: httpsReq });
        const redirect = sanitizeNextPath(body.next);
        return sendJson(
          res,
          200,
          { ok: true, authenticated: true, redirect },
          { "Set-Cookie": cookie.header, ...httpsHeaders }
        );
      }

      if (p === "/_remote/api/device-token" && method === "POST") {
        if (!auth.isConfigured()) {
          return sendJson(
            res,
            503,
            { ok: false, error: "Remote passphrase is not configured on this cluster yet" },
            corsHeaders
          );
        }
        const ip = getClientIp(req);
        const rl = checkRateLimit(ip);
        if (rl.limited) {
          return sendJson(
            res,
            429,
            { ok: false, error: `Too many failed sign-in attempts. Try again in ${rl.waitSec}s.` },
            { "Retry-After": String(rl.waitSec), ...corsHeaders }
          );
        }
        const body = await readJsonBody(req);
        const passOk = await auth.verifyPassphrase(body.passphrase || "");
        const st = auth.getStatus();
        const totpOk = !st.totpEnabled || auth.verifyTotp(body.totp || "");
        if (!passOk || !totpOk) {
          recordFailure(ip);
          await new Promise((r) => setTimeout(r, 250));
          return sendJson(res, 401, { ok: false, error: "Invalid passphrase or authenticator code" }, corsHeaders);
        }
        clearFailures(ip);
        const requestedScope = String(body.scope || "even-caster").trim().toLowerCase();
        const allowedScope = requestedScope === "riddles-diary" ? "riddles-diary" : "even-caster";
        const issued = auth.issueDeviceToken({ scope: allowedScope });
        return sendJson(
          res,
          200,
          {
            ok: true,
            token: issued.token,
            scope: issued.scope,
            expiresAt: issued.expiresAt,
            handle: st.handle || null,
          },
          corsHeaders
        );
      }

      if (p === "/_remote/api/logout" && method === "POST") {
        return sendJson(
          res,
          200,
          { ok: true, authenticated: false },
          { "Set-Cookie": auth.buildClearCookieHeader({ isHttps: httpsReq }) }
        );
      }

      // Everything below REQUIRES a valid host-only remote session cookie, a scoped even-caster Bearer token, or a scoped google-smarthome Bearer token
      const authedByCookie = auth.verifySessionCookie(req, { isHttps: httpsReq });
      const authedByDeviceToken = !authedByCookie && hasScopedBearer;
      const authedByGoogleBearer = !authedByCookie && hasGoogleBearer;
      const authedByCallbackToken = !authedByCookie && hasCallbackToken;
      if (!authedByCookie && !authedByDeviceToken && !authedByGoogleBearer && !authedByCallbackToken) {
        const accept = String((req.headers && req.headers.accept) || "").toLowerCase();
        const wantsHtml = (method === "GET" || method === "HEAD") && accept.includes("text/html") && !p.startsWith("/api/");
        if (wantsHtml) {
          const nextParam = encodeURIComponent(sanitizeNextPath((p || "/") + (urlObj.search || "")));
          res.writeHead(302, {
            Location: `/_remote/login?next=${nextParam}`,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          return res.end();
        }
        if (isGoogleFulfillment) {
          console.log(
            `[remote-gateway] ${new Date().toISOString()} google-smarthome 401 ${method} ${p} reason=${googleBearerCheck.reason}`
          );
          return sendJson(
            res,
            401,
            { ok: false, error: "Remote authentication required" },
            {
              "WWW-Authenticate": 'Bearer realm="pocket-cloud", error="invalid_token"',
              ...corsHeaders,
            }
          );
        }
        return sendJson(res, 401, { ok: false, error: "Remote authentication required" }, corsHeaders);
      }

      if (authedByGoogleBearer) {
        console.log(`[remote-gateway] ${new Date().toISOString()} google-smarthome ${method} ${p}`);
        return proxyHttpRequest(req, res, { stripCrossSite: true });
      }

      if (authedByCallbackToken) {
        console.log("[remote-gateway] pocket-call callback trigger", method, p);
        return proxyHttpRequest(req, res, { stripCrossSite: true });
      }

      const rewriteTargetPath = isRootOpenAiCompatPath(p) ? `/even-caster/api${p}${urlObj.search || ""}` : null;

      if (authedByDeviceToken) {
        // Scoped device tokens may ONLY access their scoped app API (/even-caster/api/* or /riddles-diary/api/*)
        const tag = hasRiddlesDiaryBearer ? "riddles-diary" : "even-ai";
        console.log(`[remote-gateway] ${tag}`, method, p, "->", rewriteTargetPath || p);
        return proxyHttpRequest(req, res, {
          extraHeaders: corsHeaders,
          stripCrossSite: true,
          targetPath: rewriteTargetPath,
        });
      }

      if (p === "/_remote/security" && (method === "GET" || method === "HEAD")) {
        const st = auth.getStatus();
        if (method === "HEAD") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...httpsHeaders });
          return res.end();
        }
        return sendHtml(res, 200, renderSecurityPage({ handle: st.handle, totpEnabled: st.totpEnabled }), httpsHeaders);
      }

      if (p === "/_remote/api/session" && method === "GET") {
        const st = auth.getStatus();
        return sendJson(res, 200, {
          ok: true,
          authenticated: true,
          totpEnabled: st.totpEnabled,
          handle: st.handle,
        }, httpsHeaders);
      }

      if (p === "/_remote/api/totp/setup" && method === "POST") {
        const st = auth.getStatus();
        const secretBase32 = auth.generateTotpSecret();
        pendingTotp = { secretBase32, expiresAt: Date.now() + 10 * 60 * 1000 };
        const label = st.handle ? `${st.handle}.pocket-cloud.dev` : "owner";
        const otpauthUri = auth.buildOtpAuthUri({ secretBase32, accountLabel: label });
        const qrSvg = renderQrSvg(otpauthUri, { cellSize: 6, margin: 4 });
        return sendJson(res, 200, { ok: true, secretBase32, otpauthUri, qrSvg });
      }

      if (p === "/_remote/api/totp/verify" && method === "POST") {
        if (!pendingTotp || pendingTotp.expiresAt <= Date.now()) {
          pendingTotp = null;
          return sendJson(res, 400, { ok: false, error: "TOTP setup expired; generate a new QR code" });
        }
        const body = await readJsonBody(req);
        if (!auth.verifyTotpCode(pendingTotp.secretBase32, body.code || "")) {
          return sendJson(res, 400, { ok: false, error: "Invalid 6-digit authenticator code" });
        }
        auth.enableTotp(pendingTotp.secretBase32);
        pendingTotp = null;
        return sendJson(res, 200, { ok: true, totpEnabled: true });
      }

      if (p === "/_remote/api/totp/disable" && method === "POST") {
        const body = await readJsonBody(req);
        const passOk = await auth.verifyPassphrase(body.passphrase || "");
        if (!passOk) {
          return sendJson(res, 401, { ok: false, error: "Current passphrase is incorrect" });
        }
        auth.disableTotp();
        pendingTotp = null;
        return sendJson(res, 200, { ok: true, totpEnabled: false });
      }

      if (p === "/_remote/api/passphrase" && method === "POST") {
        const body = await readJsonBody(req);
        const curOk = await auth.verifyPassphrase(body.currentPassphrase || "");
        if (!curOk) {
          return sendJson(res, 401, { ok: false, error: "Current passphrase is incorrect" });
        }
        await auth.setPassphrase(body.newPassphrase || "");
        pendingTotp = null;
        const cookie = auth.issueSessionCookie({ isHttps: httpsReq });
        return sendJson(res, 200, { ok: true, updated: true }, { "Set-Cookie": cookie.header });
      }

      if (p === "/_remote/api/revoke-all" && method === "POST") {
        pendingTotp = null;
        auth.revokeAllSessions();
        return sendJson(
          res,
          200,
          { ok: true, revoked: true },
          { "Set-Cookie": auth.buildClearCookieHeader({ isHttps: httpsReq }) }
        );
      }

      const stripCrossSite = rawSfs === "cross-site";
      if (p.startsWith("/_vault-drop/")) {
        const dropStatePath = path.join(clusterDir, "secret-drop.json");
        let dropPort = 0;
        let dropExp = 0;
        try {
          const raw = JSON.parse(fs.readFileSync(dropStatePath, "utf8"));
          dropPort = Number(raw && raw.port) || 0;
          dropExp = Number(raw && raw.expiresAt) || 0;
        } catch {}
        if (!dropPort || dropPort < 1024 || dropPort > 65535 || (dropExp && Date.now() > dropExp)) {
          return sendJson(res, 404, { ok: false, error: "No active secret drop session" }, httpsHeaders);
        }
        const subPath = p.slice("/_vault-drop".length) + (urlObj.search || "");
        return proxyHttpRequest(req, res, { targetPort: dropPort, targetPath: subPath, stripCrossSite });
      }

      if (rewriteTargetPath) {
        console.log("[remote-gateway] even-ai", method, p, "->", rewriteTargetPath);
        return proxyHttpRequest(req, res, { targetPath: rewriteTargetPath, stripCrossSite });
      }

      return proxyHttpRequest(req, res, { stripCrossSite });
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 500;
      return sendJson(res, code, { ok: false, error: err && err.message ? err.message : "Internal gateway error" });
    }
  }

  function handleUpgrade(req, socket, head) {
    try {
      if (!isAllowedHost(req)) {
        socket.write("HTTP/1.1 421 Misdirected Request\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nMisdirected host\n");
        socket.destroy();
        return;
      }
      const httpsReq = isHttpsRequest(req);
      if (!auth.verifySessionCookie(req, { isHttps: httpsReq })) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nUnauthorized\n");
        socket.destroy();
        return;
      }
      const headers = buildForwardHeaders(req, { forUpgrade: true });
      const upSocket = net.connect(upstreamPort, upstreamHost, () => {
        const lines = [`${req.method || "GET"} ${req.url || "/"} HTTP/${req.httpVersion || "1.1"}`];
        for (const [k, v] of Object.entries(headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) lines.push(`${k}: ${item}`);
          } else {
            lines.push(`${k}: ${v}`);
          }
        }
        lines.push("", "");
        upSocket.write(lines.join("\r\n"));
        if (head && head.length) upSocket.write(head);
        upSocket.pipe(socket);
        socket.pipe(upSocket);
      });
      upSocket.on("error", () => {
        try {
          socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
          socket.destroy();
        } catch {}
      });
      socket.on("error", () => {
        try { upSocket.destroy(); } catch {}
      });
    } catch {
      try { socket.destroy(); } catch {}
    }
  }

  const server = http.createServer(handleRequest);
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.on("upgrade", handleUpgrade);

  async function start() {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    return { host, port: addr ? addr.port : port };
  }

  async function stop() {
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, auth, googleOAuth, start, stop, handleRequest, handleUpgrade };
}

if (require.main === module) {
  const gw = createRemoteGateway();
  gw.start().then(({ host, port }) => {
    console.log(`[remote-gateway] listening on http://${host}:${port} (fail-closed) -> upstream 127.0.0.1:${process.env.UPSTREAM_PORT || 8080}`);
  });
}

module.exports = {
  createRemoteGateway,
  sanitizeNextPath,
};
