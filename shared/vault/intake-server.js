"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const MAX_BODY_BYTES = 16 * 1024;
const PUBLIC_DIR = path.join(__dirname, "public");
const TOKENS_CSS_PATH = path.resolve(__dirname, "..", "ui-kit", "tokens.css");

function detectRemoteBaseUrl(clusterDir) {
  try {
    const cfgPath = path.join(clusterDir, "remote-config.json");
    if (!fs.existsSync(cfgPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const rawUrl = parsed && typeof parsed.url === "string" ? parsed.url.trim() : "";
    if (/^https:\/\/[a-z0-9.-]+/i.test(rawUrl)) {
      return rawUrl.replace(/\/+$/, "");
    }
  } catch {}
  return null;
}

function detectLanIp() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(ifaces || {})) {
    for (const addr of addrs || []) {
      if (!addr || addr.family !== "IPv4" || addr.internal) continue;
      if (addr.address.startsWith("192.168.") || addr.address.startsWith("10.")) {
        candidates.push({ name, address: addr.address, prio: 1 });
      } else if (!addr.address.startsWith("100.")) {
        candidates.push({ name, address: addr.address, prio: 2 });
      } else {
        candidates.push({ name, address: addr.address, prio: 3 });
      }
    }
  }
  candidates.sort((a, b) => a.prio - b.prio);
  return candidates.length > 0 ? candidates[0].address : null;
}

function timingSafeTokenMatch(expected, actual) {
  if (!expected || !actual) return false;
  const h1 = crypto.createHash("sha256").update(String(expected)).digest();
  const h2 = crypto.createHash("sha256").update(String(actual)).digest();
  return crypto.timingSafeEqual(h1, h2);
}

function applySecurityHeaders(headers = {}) {
  return {
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    ...headers,
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(
    statusCode,
    applySecurityHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(body)),
    })
  );
  res.end(body);
}

function sendFile(res, filePath, contentType) {
  if (!fs.existsSync(filePath)) {
    return sendJson(res, 404, { ok: false, error: "Asset not found" });
  }
  const buf = fs.readFileSync(filePath);
  res.writeHead(
    200,
    applySecurityHeaders({
      "Content-Type": contentType,
      "Content-Length": String(buf.length),
    })
  );
  res.end(buf);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON request body"), { statusCode: 400 }));
      }
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * Start a single-use, air-gapped HTTP secret intake server that encrypts directly to Waymark Vault.
 */
async function startIntakeServer(opts = {}) {
  const vault = opts.vault;
  if (!vault || typeof vault.setSecretEntry !== "function") {
    throw new Error("startIntakeServer requires a vault client with setSecretEntry");
  }
  const site = String(opts.site || opts.serviceId || "").trim();
  if (!site) {
    throw new Error("startIntakeServer requires site or serviceId");
  }

  const serviceId = String(opts.serviceId || "").trim();
  const username = String(opts.username || "").trim();
  const url = String(opts.url || "").trim();
  const category = String(opts.category || "Cluster").trim();
  const notes = String(opts.notes || "").trim();
  const reason = String(opts.reason || "").trim();
  const mirrorLastPass = Boolean(opts.mirrorLastPass);
  const lpFolder = String(opts.lpFolder || "").trim();
  const bindHost = String(opts.host || "0.0.0.0").trim();
  const listenPort = Number.isFinite(Number(opts.port)) ? Number(opts.port) : 0;
  const ttlMs = Math.max(5000, Number(opts.ttlMs) || 600000);
  const clusterDir = opts.clusterDir || (vault.configPath ? path.dirname(vault.configPath) : path.join(os.homedir(), ".cluster"));
  const stateFilePath = opts.stateFilePath === undefined ? path.join(clusterDir, "secret-drop.json") : opts.stateFilePath;

  const token = crypto.randomBytes(24).toString("base64url");
  const expiresAt = Date.now() + ttlMs;
  const state = {
    status: "pending",
    expiresAt,
    result: null,
  };

  let resolveWait;
  let rejectWait;
  let settled = false;
  const completionPromise = new Promise((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  completionPromise.catch(() => {});

  let ttlTimer = null;
  let closed = false;

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;

      if (req.method === "GET" && pathname === "/shared-ui/tokens.css") {
        return sendFile(res, TOKENS_CSS_PATH, "text/css; charset=utf-8");
      }
      if (req.method === "GET" && pathname === "/assets/styles.css") {
        return sendFile(res, path.join(PUBLIC_DIR, "styles.css"), "text/css; charset=utf-8");
      }
      if (req.method === "GET" && pathname === "/assets/app.js") {
        return sendFile(res, path.join(PUBLIC_DIR, "app.js"), "application/javascript; charset=utf-8");
      }

      if (req.method === "GET" && pathname.startsWith("/drop/")) {
        const reqToken = pathname.slice("/drop/".length);
        if (!timingSafeTokenMatch(token, reqToken)) {
          return sendJson(res, 404, { ok: false, error: "Invalid or expired secret drop token" });
        }
        return sendFile(res, path.join(PUBLIC_DIR, "index.html"), "text/html; charset=utf-8");
      }

      if (pathname.startsWith("/api/drop/")) {
        const restPath = pathname.slice("/api/drop/".length);
        if (req.method === "GET" && restPath.endsWith("/meta")) {
          const reqToken = restPath.slice(0, -"/meta".length);
          if (!timingSafeTokenMatch(token, reqToken)) {
            return sendJson(res, 404, { ok: false, error: "Invalid or expired secret drop token" });
          }
          return sendJson(res, 200, {
            ok: true,
            status: state.status,
            site,
            serviceId: serviceId || null,
            username,
            url,
            category,
            reason,
            expiresAt: state.expiresAt,
          });
        }

        if (req.method === "POST" && !restPath.includes("/")) {
          if (!timingSafeTokenMatch(token, restPath)) {
            return sendJson(res, 404, { ok: false, error: "Invalid or expired secret drop token" });
          }
          if (state.status !== "pending") {
            return sendJson(res, 410, {
              ok: false,
              error: "This one-time secret drop link has already been used or expired.",
            });
          }

          const body = await readJsonBody(req);
          const submittedPassword = typeof body.password === "string" ? body.password : "";
          const submittedUsername = typeof body.username === "string" ? body.username.trim() : "";
          if (!submittedPassword.trim()) {
            return sendJson(res, 400, { ok: false, error: "Password or secret must not be empty." });
          }

          state.status = "saving";
          let saved;
          try {
            saved = await vault.setSecretEntry({
              site,
              serviceId,
              username: submittedUsername || username,
              password: submittedPassword,
              url,
              category,
              notes,
              mirrorLastPass,
              lpFolder,
            });
          } catch (err) {
            state.status = "pending";
            const status = err && err.statusCode ? err.statusCode : 500;
            return sendJson(res, status, { ok: false, error: err && err.message ? err.message : "Vault save failed" });
          }

          state.status = "completed";
          state.result = saved;
          res.on("finish", () => {
            close().catch(() => {});
            if (!settled) {
              settled = true;
              resolveWait(saved);
            }
          });
          return sendJson(res, 200, {
            ok: true,
            rowNumber: saved.rowNumber,
            site: saved.site,
            serviceId: saved.serviceId,
            encrypted: true,
            lastpassMirrored: Boolean(saved.lastpass && saved.lastpass.ok),
          });
        }
      }

      return sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 500;
      return sendJson(res, status, { ok: false, error: err && err.message ? err.message : "Server error" });
    }
  });

  let actualPort = listenPort;

  function removeStateFile() {
    if (!stateFilePath) return;
    try {
      if (!fs.existsSync(stateFilePath)) return;
      const cur = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
      if (Number(cur && cur.port) === Number(actualPort)) {
        fs.unlinkSync(stateFilePath);
      }
    } catch {}
  }

  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    if (ttlTimer) {
      clearTimeout(ttlTimer);
      ttlTimer = null;
    }
    removeStateFile();
    return new Promise((resolve) => {
      try {
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
        server.close(() => {
          if (!settled) {
            settled = true;
            rejectWait(new Error("Secret drop server closed before receiving credential"));
          }
          resolve();
        });
      } catch {
        if (!settled) {
          settled = true;
          rejectWait(new Error("Secret drop server closed before receiving credential"));
        }
        resolve();
      }
    });
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, bindHost, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  actualPort = addr && typeof addr === "object" ? addr.port : listenPort;
  if (stateFilePath) {
    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    fs.writeFileSync(stateFilePath, JSON.stringify({ port: actualPort, expiresAt }, null, 2) + "\n", { mode: 0o600 });
    try { fs.chmodSync(stateFilePath, 0o600); } catch {}
  }
  const lanIp = detectLanIp();
  const remoteBaseUrl = detectRemoteBaseUrl(clusterDir);
  const localUrl = `http://127.0.0.1:${actualPort}/drop/${token}`;
  const lanUrl = lanIp ? `http://${lanIp}:${actualPort}/drop/${token}` : null;
  const remoteUrl = remoteBaseUrl ? `${remoteBaseUrl}/_vault-drop/drop/${token}` : null;

  ttlTimer = setTimeout(() => {
    if (state.status === "pending") {
      state.status = "expired";
      if (!settled) {
        settled = true;
        rejectWait(new Error(`Secret drop link expired after ${Math.round(ttlMs / 1000)}s`));
      }
      close().catch(() => {});
    }
  }, ttlMs);
  if (typeof ttlTimer.unref === "function") ttlTimer.unref();

  return {
    token,
    port: actualPort,
    localUrl,
    lanUrl,
    remoteUrl,
    expiresAt,
    waitForCompletion: () => completionPromise,
    close,
  };
}

module.exports = {
  detectLanIp,
  startIntakeServer,
};
