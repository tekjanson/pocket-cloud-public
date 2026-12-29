"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");

const DEFAULT_GCLOUD_DIR = path.join(os.homedir(), ".config", "gcloud");
const TOKEN_PREFIX = "pocket-cloud-drive-indexer-";
let getEndpoint = () => "";
try {
  ({ getEndpoint } = require("../app-kit/site-config"));
} catch {
  // Clean-room fallback
}
const DEFAULT_REDIRECT_URI =
  process.env.WAYMARK_REDIRECT_URI ||
  getEndpoint("waymarkRedirectUri") ||
  "http://127.0.0.1:3000/waymark/auth/callback";

const BASE_READONLY_SCOPES = Object.freeze([
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "openid",
]);

/**
 * Perform an HTTPS JSON request with bounded timeout.
 * @param {string} urlStr
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
function httpsJson(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return reject(err);
    }
    const req = https.request(
      parsed,
      { method, timeout: timeoutMs, headers: { Accept: "application/json", ...headers } },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          let parsedBody = {};
          try {
            parsedBody = raw ? JSON.parse(raw) : {};
          } catch {
            parsedBody = { raw };
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const detail =
              parsedBody.error_description ||
              (parsedBody.error && parsedBody.error.message) ||
              parsedBody.error ||
              `HTTP ${res.statusCode}`;
            return reject(new Error(`HTTP ${res.statusCode} for ${urlStr}: ${detail}`));
          }
          resolve(parsedBody);
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Timeout after ${timeoutMs}ms: ${urlStr}`)));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Return true only when scope string includes full Drive read access (not just drive.file).
 * @param {string} scopeStr
 * @returns {boolean}
 */
function hasFullDriveScope(scopeStr) {
  const tokens = String(scopeStr || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return (
    tokens.includes("https://www.googleapis.com/auth/drive.readonly") ||
    tokens.includes("https://www.googleapis.com/auth/drive")
  );
}

/**
 * Build requested OAuth scope list.
 * @param {object} [opts]
 * @returns {string[]}
 */
function buildScopes({ withContacts = false, withGmail = false } = {}) {
  const scopes = [...BASE_READONLY_SCOPES];
  if (withContacts) scopes.push("https://www.googleapis.com/auth/contacts.readonly");
  if (withGmail) scopes.push("https://www.googleapis.com/auth/gmail.readonly");
  return scopes;
}

/**
 * Load OAuth client_id, client_secret, and default redirect_uri from credentials or gcloud config.
 * @param {object} [opts]
 */
function loadOAuthClientConfig({
  credentialsPath = null,
  gcloudDir = DEFAULT_GCLOUD_DIR,
  siteConfigPath = path.join(os.homedir(), ".cluster", "site-config.json"),
  redirectUri = null,
} = {}) {
  const credData = credentialsPath ? readJsonSafe(credentialsPath) : null;
  const credClient = (credData && (credData.installed || credData.web || credData)) || {};
  const hostToken = readJsonSafe(path.join(gcloudDir, "waymark-oauth-token.json")) || {};
  const siteCfg = readJsonSafe(siteConfigPath) || {};

  const clientId = credClient.client_id || hostToken.client_id || process.env.GOOGLE_CLIENT_ID || "";
  const clientSecret =
    credClient.client_secret || hostToken.client_secret || process.env.GOOGLE_CLIENT_SECRET || "";
  const cfgRedirect =
    (siteCfg.endpoints && siteCfg.endpoints.waymarkRedirectUri) ||
    (Array.isArray(credClient.redirect_uris) && credClient.redirect_uris[0]) ||
    DEFAULT_REDIRECT_URI;

  return {
    clientId,
    clientSecret,
    redirectUri: redirectUri || cfgRedirect,
    hostToken,
  };
}

/**
 * Build Google OAuth 2.0 authorization URL.
 * @param {object} opts
 * @returns {string}
 */
function buildAuthUrl({ clientId, redirectUri, scopes = BASE_READONLY_SCOPES, loginHint = null }) {
  if (!clientId) throw new Error("Missing OAuth client_id");
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri || DEFAULT_REDIRECT_URI,
    response_type: "code",
    scope: scopes.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
  });
  if (loginHint) params.set("login_hint", String(loginHint).trim());
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

/**
 * Extract an authorization code from either a raw code or a full callback URL.
 * @param {string} raw
 * @returns {string}
 */
function extractCodeFromInput(raw) {
  const input = String(raw || "").trim();
  if (!input) throw new Error("Empty authorization code or URL");
  if (/^https?:\/\//i.test(input) || input.includes("code=")) {
    try {
      const normalized = /^https?:\/\//i.test(input)
        ? input
        : `https://localhost/?${input.replace(/^\?/, "")}`;
      const url = new URL(normalized);
      const err = url.searchParams.get("error");
      if (err) throw new Error(`OAuth returned error: ${err}`);
      const code = url.searchParams.get("code");
      if (!code) throw new Error("No 'code' query parameter found in URL");
      return code.trim();
    } catch (e) {
      if (e.message.includes("OAuth returned") || e.message.includes("No 'code'")) throw e;
    }
  }
  return input;
}

/**
 * Exchange an OAuth authorization code for tokens and save per-account token JSON (0600).
 * @param {object} opts
 */
async function exchangeCodeForToken({
  code,
  clientId,
  clientSecret,
  redirectUri,
  gcloudDir = DEFAULT_GCLOUD_DIR,
  requestJson = httpsJson,
} = {}) {
  const cleanCode = extractCodeFromInput(code);
  if (!clientId || !clientSecret) {
    throw new Error("Missing OAuth client_id or client_secret");
  }
  const body = new URLSearchParams({
    code: cleanCode,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri || DEFAULT_REDIRECT_URI,
    grant_type: "authorization_code",
  }).toString();

  const tokenRes = await requestJson("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    timeoutMs: 12000,
  });

  if (!tokenRes || !tokenRes.access_token) {
    throw new Error("Token exchange did not return access_token");
  }

  const about = await requestJson(
    "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)",
    { headers: { Authorization: `Bearer ${tokenRes.access_token}` }, timeoutMs: 8000 }
  );
  const email = String(
    (about && about.user && about.user.emailAddress) || ""
  )
    .trim()
    .toLowerCase();
  if (!email) {
    throw new Error("Could not resolve Google account email from Drive about endpoint");
  }

  let scope = tokenRes.scope || "";
  if (!scope) {
    try {
      const info = await requestJson(
        `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(tokenRes.access_token)}`,
        { timeoutMs: 6000 }
      );
      if (info && info.scope) scope = info.scope;
    } catch {}
  }

  const tokenPath = path.join(gcloudDir, `${TOKEN_PREFIX}${email}.json`);
  const existing = readJsonSafe(tokenPath) || {};
  const payload = {
    access_token: tokenRes.access_token,
    refresh_token: tokenRes.refresh_token || existing.refresh_token || null,
    token_type: tokenRes.token_type || "Bearer",
    expiry_date: Date.now() + Number(tokenRes.expires_in || 3500) * 1000,
    scope,
    client_id: clientId,
    client_secret: clientSecret,
    account_email: email,
    updated_via: "pocket-cloud-drive-indexer",
    updated_at: new Date().toISOString(),
  };

  fs.mkdirSync(gcloudDir, { recursive: true });
  fs.writeFileSync(tokenPath, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(tokenPath, 0o600);
  } catch {}

  return {
    ok: true,
    email,
    displayName: (about && about.user && about.user.displayName) || email,
    scope,
    fullDriveScope: hasFullDriveScope(scope),
    tokenPath,
  };
}

/**
 * Refresh an existing OAuth token file and verify user + effective scope.
 * @param {string} tokenPath
 * @param {object} [fallbackClient]
 * @param {Function} [requestJson]
 */
async function refreshTokenFile(tokenPath, fallbackClient = {}, requestJson = httpsJson) {
  const data = readJsonSafe(tokenPath);
  if (!data) return null;

  let accessToken = data.access_token || null;
  const expiryMs = Number(data.expiry_date || 0);
  const clientId = data.client_id || fallbackClient.client_id || "";
  const clientSecret = data.client_secret || fallbackClient.client_secret || "";

  if (!accessToken || !Number.isFinite(expiryMs) || Date.now() >= expiryMs - 60000) {
    if (!data.refresh_token || !clientId || !clientSecret) {
      if (!accessToken) return null;
    } else {
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: data.refresh_token,
        client_id: clientId,
        client_secret: clientSecret,
      }).toString();
      const refreshed = await requestJson("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        timeoutMs: 10000,
      });
      if (refreshed && refreshed.access_token) {
        accessToken = refreshed.access_token;
      }
    }
  }
  if (!accessToken) return null;

  const about = await requestJson(
    "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)",
    { headers: { Authorization: `Bearer ${accessToken}` }, timeoutMs: 8000 }
  );
  const email = String(
    (about && about.user && about.user.emailAddress) || data.account_email || ""
  )
    .trim()
    .toLowerCase();
  if (!email) return null;

  let scope = data.scope || "";
  try {
    const info = await requestJson(
      `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`,
      { timeoutMs: 6000 }
    );
    if (info && info.scope) scope = info.scope;
  } catch {}

  return {
    email,
    displayName: (about && about.user && about.user.displayName) || email,
    accessToken,
    scope,
    fullDriveScope: hasFullDriveScope(scope),
    tokenPath,
  };
}

/**
 * Discover active Google Drive tokens from gcloudDir.
 * Dedicated pocket-cloud-drive-indexer tokens take precedence over Waymark fallback tokens.
 * @param {object} [opts]
 */
async function discoverAccounts({
  gcloudDir = DEFAULT_GCLOUD_DIR,
  includeWaymarkFallback = false,
  targetAccount = null,
  requestJson = httpsJson,
} = {}) {
  if (!fs.existsSync(gcloudDir)) return [];
  const hostToken = readJsonSafe(path.join(gcloudDir, "waymark-oauth-token.json")) || {};
  const allJson = fs.readdirSync(gcloudDir).filter((f) => f.endsWith(".json")).sort();
  const indexerFiles = allJson.filter((f) => f.startsWith(TOKEN_PREFIX));
  const fallbackFiles = includeWaymarkFallback
    ? allJson.filter((f) => f.startsWith("waymark-oauth-token") && f.endsWith(".json"))
    : [];

  const accounts = [];
  const seenEmails = new Set();
  const want = targetAccount ? String(targetAccount).trim().toLowerCase() : null;

  for (const fileList of [indexerFiles, fallbackFiles]) {
    for (const file of fileList) {
      const fullPath = path.join(gcloudDir, file);
      try {
        const acc = await refreshTokenFile(fullPath, hostToken, requestJson);
        if (!acc || seenEmails.has(acc.email)) continue;
        if (want && acc.email !== want) continue;
        seenEmails.add(acc.email);
        accounts.push(acc);
      } catch {}
    }
  }

  return accounts;
}

/**
 * Run a temporary localhost HTTP callback server to capture an OAuth code automatically.
 * @param {object} opts
 */
function runLocalCallbackAuth({
  port = 8485,
  clientId,
  clientSecret,
  scopes = BASE_READONLY_SCOPES,
  loginHint = null,
  gcloudDir = DEFAULT_GCLOUD_DIR,
  timeoutMs = 180000,
  onAuthUrl = null,
} = {}) {
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const authUrl = buildAuthUrl({ clientId, redirectUri, scopes, loginHint });

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        server.close();
      } catch {}
      if (err) reject(err);
      else resolve(val);
    };

    const server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      if (reqUrl.pathname !== "/callback" && reqUrl.pathname !== "/auth/callback") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }
      const err = reqUrl.searchParams.get("error");
      const code = reqUrl.searchParams.get("code");
      if (err || !code) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end(`OAuth error: ${err || "missing code"}`);
        finish(new Error(`OAuth callback failed: ${err || "missing code"}`));
        return;
      }
      try {
        const result = await exchangeCodeForToken({
          code,
          clientId,
          clientSecret,
          redirectUri,
          gcloudDir,
        });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          "<html><body><h1>Pocket Cloud Drive Indexer Authorized</h1>" +
            "<p>You can close this tab and return to the terminal.</p></body></html>"
        );
        finish(null, result);
      } catch (ex) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(`Token exchange failed: ${ex.message}`);
        finish(ex);
      }
    });

    const timer = setTimeout(() => {
      finish(new Error("Timed out waiting for OAuth callback"));
    }, timeoutMs);

    server.on("error", (err) => finish(err));
    server.listen(port, "127.0.0.1", () => {
      if (typeof onAuthUrl === "function") onAuthUrl(authUrl, redirectUri);
    });
  });
}

module.exports = {
  DEFAULT_GCLOUD_DIR,
  TOKEN_PREFIX,
  DEFAULT_REDIRECT_URI,
  BASE_READONLY_SCOPES,
  httpsJson,
  hasFullDriveScope,
  buildScopes,
  loadOAuthClientConfig,
  buildAuthUrl,
  extractCodeFromInput,
  exchangeCodeForToken,
  refreshTokenFile,
  discoverAccounts,
  runLocalCallbackAuth,
};
