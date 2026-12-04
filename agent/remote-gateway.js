"use strict";

const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { createRemoteAuth, isHttpsRequest } = require("./remote-auth");
const { renderQrSvg } = require("./qr-encode");
const { renderSecurityPage } = require("./remote-security-ui");

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const GLOBAL_BURST_CAP = 30;
const MAX_BODY_BYTES = 32 * 1024;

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

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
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
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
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
          errBox.textContent = data.error || ("Sign-in failed (" + res.status + ")");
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
  const resolveClusterToken =
    typeof opts.getClusterToken === "function"
      ? opts.getClusterToken
      : () => (opts.clusterToken !== undefined ? opts.clusterToken : readClusterTokenFromEnvFiles(clusterDir));

  const remoteDomain = String(opts.remoteDomain || process.env.REMOTE_DOMAIN || "pocket-cloud.dev")
    .trim()
    .toLowerCase();
  const failByIp = new Map();
  const globalFailTimes = [];
  let pendingTotp = null;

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

  function isCrossSiteMutation(req) {
    const method = String(req.method || "GET").toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
    const sfs = String((req.headers && req.headers["sec-fetch-site"]) || "").trim().toLowerCase();
    return sfs === "cross-site";
  }

  function buildForwardHeaders(req, { forUpgrade = false } = {}) {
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
        low === "authorization"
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

  function proxyHttpRequest(req, res) {
    const headers = buildForwardHeaders(req);
    const upReq = http.request(
      {
        hostname: upstreamHost,
        port: upstreamPort,
        method: req.method,
        path: req.url || "/",
        headers,
      },
      (upRes) => {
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
        resHeaders["cache-control"] = "private, no-store";
        resHeaders["pragma"] = "no-cache";
        resHeaders["vary"] = "Cookie";
        resHeaders["x-content-type-options"] = "nosniff";
        resHeaders["referrer-policy"] = "same-origin";
        if (isHttpsRequest(req)) {
          resHeaders["strict-transport-security"] = "max-age=31536000; includeSubDomains";
        }
        if (typeof resHeaders.location === "string") {
          const prefix = `http://${upstreamHost}:${upstreamPort}`;
          if (resHeaders.location.startsWith(prefix)) {
            resHeaders.location = resHeaders.location.slice(prefix.length) || "/";
          }
        }
        res.writeHead(upRes.statusCode || 502, resHeaders);
        upRes.pipe(res);
      }
    );
    upReq.on("error", () => {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: "Local Pocket Cloud upstream unavailable" });
      } else {
        try { res.end(); } catch {}
      }
    });
    req.on("aborted", () => {
      try { upReq.destroy(); } catch {}
    });
    req.pipe(upReq);
  }

  async function handleRequest(req, res) {
    try {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const p = urlObj.pathname;
      const method = String(req.method || "GET").toUpperCase();
      const httpsReq = isHttpsRequest(req);

      if (!isAllowedHost(req)) {
        return sendJson(res, 421, { ok: false, error: "Misdirected host" });
      }

      if (isCrossSiteMutation(req)) {
        return sendJson(res, 403, { ok: false, error: "Cross-site request blocked" });
      }

      // Unauthenticated allowlist (strictly limited to health & sign-in shell)
      if (p === "/_remote/health" && (method === "GET" || method === "HEAD")) {
        if (method === "HEAD") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          return res.end();
        }
        return sendJson(res, 200, { ok: true });
      }

      if (p === "/_remote/login" && (method === "GET" || method === "HEAD")) {
        const st = auth.getStatus();
        const safeNext = sanitizeNextPath(urlObj.searchParams.get("next"));
        const html = renderLoginPage({ configured: st.configured, totpEnabled: st.totpEnabled, safeNext });
        if (method === "HEAD") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          return res.end();
        }
        return sendHtml(res, 200, html);
      }

      if (p === "/_remote/api/login" && method === "POST") {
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
        const body = await readJsonBody(req);
        const passOk = await auth.verifyPassphrase(body.passphrase || "");
        const st = auth.getStatus();
        const totpOk = !st.totpEnabled || auth.verifyTotp(body.totp || "");
        if (!passOk || !totpOk) {
          recordFailure(ip);
          await new Promise((r) => setTimeout(r, 250));
          return sendJson(res, 401, { ok: false, error: "Invalid passphrase or authenticator code" });
        }
        clearFailures(ip);
        const cookie = auth.issueSessionCookie({ isHttps: httpsReq });
        const redirect = sanitizeNextPath(body.next);
        return sendJson(
          res,
          200,
          { ok: true, authenticated: true, redirect },
          { "Set-Cookie": cookie.header }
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

      // Everything below REQUIRES a valid host-only remote session cookie
      const authed = auth.verifySessionCookie(req, { isHttps: httpsReq });
      if (!authed) {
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
        return sendJson(res, 401, { ok: false, error: "Remote authentication required" });
      }

      if (p === "/_remote/security" && (method === "GET" || method === "HEAD")) {
        const st = auth.getStatus();
        if (method === "HEAD") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          return res.end();
        }
        return sendHtml(res, 200, renderSecurityPage({ handle: st.handle, totpEnabled: st.totpEnabled }));
      }

      if (p === "/_remote/api/session" && method === "GET") {
        const st = auth.getStatus();
        return sendJson(res, 200, {
          ok: true,
          authenticated: true,
          totpEnabled: st.totpEnabled,
          handle: st.handle,
        });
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

      return proxyHttpRequest(req, res);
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

  return { server, auth, start, stop, handleRequest, handleUpgrade };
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
