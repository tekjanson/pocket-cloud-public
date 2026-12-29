"use strict";

/**
 * Zero-dependency Google HomeGraph API v1 client authenticated via
 * Service Account RS256 JWT assertion.
 *
 * Supports:
 * - devices:requestSync (server-side equivalent of "Hey Google, sync devices")
 * - devices:reportStateAndNotification (proactive live state updates)
 */

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const HOMEGRAPH_SCOPE = "https://www.googleapis.com/auth/homegraph";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const HOMEGRAPH_BASE = "https://homegraph.googleapis.com/v1";
const DEFAULT_HOMEGRAPH_SA_FILENAME = "google-homegraph-sa.json";

function base64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function validateServiceAccountObject(parsed) {
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "Service account JSON must be an object" };
  }
  const clientEmail = typeof parsed.client_email === "string" ? parsed.client_email.trim() : "";
  const privateKey = typeof parsed.private_key === "string" ? parsed.private_key.trim() : "";
  const projectId = typeof parsed.project_id === "string" ? parsed.project_id.trim() : "";

  if (!clientEmail || !clientEmail.includes("@")) {
    return { ok: false, error: "Service account JSON missing valid client_email" };
  }
  if (!privateKey || !privateKey.includes("BEGIN") || !privateKey.includes("PRIVATE KEY")) {
    return { ok: false, error: "Service account JSON missing valid PEM private_key" };
  }
  if (!projectId) {
    return { ok: false, error: "Service account JSON missing project_id" };
  }
  return { ok: true, clientEmail, projectId };
}

function validateServiceAccountFile(filePath) {
  const cleanPath = String(filePath || "").trim();
  if (!cleanPath) {
    return { ok: false, error: "Service account file path is empty" };
  }
  let raw;
  try {
    raw = fs.readFileSync(cleanPath, "utf8");
  } catch (err) {
    return { ok: false, error: err && err.code === "ENOENT" ? `Service account file not found: ${cleanPath}` : String((err && err.message) || err) };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: `Invalid JSON in service account file: ${cleanPath}` };
  }
  return validateServiceAccountObject(parsed);
}

function formatGoogleError(status, data) {
  if (data && typeof data === "object") {
    if (data.error && typeof data.error === "object" && data.error.message) {
      return `HTTP ${status}: ${data.error.message}`;
    }
    if (typeof data.error_description === "string" && data.error_description) {
      return `HTTP ${status}: ${data.error_description}`;
    }
    if (typeof data.error === "string" && data.error) {
      return `HTTP ${status}: ${data.error}`;
    }
  }
  return `HTTP ${status}`;
}

function createHomeGraphClient({
  clusterDir = path.join(os.homedir(), ".cluster"),
  serviceAccountPath = "",
  resolveServiceAccountPath = null,
  fetchImpl = global.fetch,
  timeoutMs = 10000,
} = {}) {
  let cachedSaPath = "";
  let cachedSaMtimeMs = -1;
  let cachedSa = null;
  let cachedMeta = null;

  let cachedTokenEmail = "";
  let cachedToken = "";
  let tokenExpiresAtMs = 0;

  function currentServiceAccountPath() {
    if (typeof resolveServiceAccountPath === "function") {
      const resolved = String(resolveServiceAccountPath() || "").trim();
      if (resolved) return resolved;
    }
    if (serviceAccountPath && String(serviceAccountPath).trim()) {
      return String(serviceAccountPath).trim();
    }
    return path.join(clusterDir, DEFAULT_HOMEGRAPH_SA_FILENAME);
  }

  function loadServiceAccount() {
    const p = currentServiceAccountPath();
    if (!p || !fs.existsSync(p)) {
      cachedSaPath = p;
      cachedSaMtimeMs = -1;
      cachedSa = null;
      cachedMeta = { configured: false, serviceAccountPath: p, clientEmail: "", projectId: "", error: null };
      return null;
    }
    let st;
    try {
      st = fs.statSync(p);
    } catch (err) {
      cachedSaPath = p;
      cachedSaMtimeMs = -1;
      cachedSa = null;
      cachedMeta = {
        configured: false,
        serviceAccountPath: p,
        clientEmail: "",
        projectId: "",
        error: String((err && err.message) || err),
      };
      return null;
    }
    if (p === cachedSaPath && st.mtimeMs === cachedSaMtimeMs && cachedMeta) {
      return cachedSa;
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      cachedSaPath = p;
      cachedSaMtimeMs = st.mtimeMs;
      cachedSa = null;
      cachedMeta = {
        configured: false,
        serviceAccountPath: p,
        clientEmail: "",
        projectId: "",
        error: "Invalid JSON in HomeGraph service account file",
      };
      return null;
    }
    const validation = validateServiceAccountObject(parsed);
    cachedSaPath = p;
    cachedSaMtimeMs = st.mtimeMs;
    if (!validation.ok) {
      cachedSa = null;
      cachedMeta = {
        configured: false,
        serviceAccountPath: p,
        clientEmail: "",
        projectId: "",
        error: validation.error,
      };
      return null;
    }
    cachedSa = {
      clientEmail: validation.clientEmail,
      projectId: validation.projectId,
      privateKey: parsed.private_key.trim(),
    };
    cachedMeta = {
      configured: true,
      serviceAccountPath: p,
      clientEmail: validation.clientEmail,
      projectId: validation.projectId,
      error: null,
    };
    return cachedSa;
  }

  function getConfigStatus() {
    loadServiceAccount();
    return cachedMeta
      ? { ...cachedMeta }
      : { configured: false, serviceAccountPath: currentServiceAccountPath(), clientEmail: "", projectId: "", error: null };
  }

  async function getAccessToken() {
    const sa = loadServiceAccount();
    if (!sa) {
      const meta = getConfigStatus();
      throw new Error(meta.error || `HomeGraph service account not configured at ${meta.serviceAccountPath}`);
    }
    if (cachedToken && cachedTokenEmail === sa.clientEmail && Date.now() < tokenExpiresAtMs - 60000) {
      return cachedToken;
    }
    if (typeof fetchImpl !== "function") {
      throw new Error("fetch implementation unavailable");
    }

    const now = Math.floor(Date.now() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64url(
      JSON.stringify({
        iss: sa.clientEmail,
        scope: HOMEGRAPH_SCOPE,
        aud: OAUTH_TOKEN_URL,
        iat: now,
        exp: now + 3600,
      })
    );
    const unsigned = `${header}.${claims}`;
    const sig = base64url(crypto.sign("RSA-SHA256", Buffer.from(unsigned, "utf8"), sa.privateKey));
    const assertion = `${unsigned}.${sig}`;

    const formBody = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString();

    const res = await fetchImpl(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.access_token) {
      throw new Error(`HomeGraph OAuth token exchange failed (${formatGoogleError(res.status, data)})`);
    }
    cachedTokenEmail = sa.clientEmail;
    cachedToken = data.access_token;
    tokenExpiresAtMs = Date.now() + (Number(data.expires_in) || 3600) * 1000;
    return cachedToken;
  }

  async function callHomeGraph(endpoint, body) {
    let token;
    try {
      token = await getAccessToken();
    } catch (err) {
      return { ok: false, status: 0, data: null, error: String((err && err.message) || err) };
    }
    try {
      const res = await fetchImpl(`${HOMEGRAPH_BASE}/${endpoint}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          data,
          error: formatGoogleError(res.status, data),
        };
      }
      return { ok: true, status: res.status, data, error: null };
    } catch (err) {
      return { ok: false, status: 0, data: null, error: String((err && err.message) || err) };
    }
  }

  async function requestSync({ agentUserId, async = true } = {}) {
    const cleanAgentUserId = String(agentUserId || "").trim();
    if (!cleanAgentUserId) {
      return { ok: false, status: 0, data: null, error: "agentUserId is required" };
    }
    return callHomeGraph("devices:requestSync", {
      agentUserId: cleanAgentUserId,
      async: Boolean(async),
    });
  }

  async function reportState({ agentUserId, requestId, states } = {}) {
    const cleanAgentUserId = String(agentUserId || "").trim();
    if (!cleanAgentUserId) {
      return { ok: false, status: 0, data: null, error: "agentUserId is required" };
    }
    const cleanStates = states && typeof states === "object" ? states : {};
    return callHomeGraph("devices:reportStateAndNotification", {
      requestId: String(requestId || crypto.randomUUID()),
      agentUserId: cleanAgentUserId,
      payload: {
        devices: {
          states: cleanStates,
        },
      },
    });
  }

  return {
    getConfigStatus,
    getAccessToken,
    requestSync,
    reportState,
  };
}

module.exports = {
  HOMEGRAPH_SCOPE,
  OAUTH_TOKEN_URL,
  HOMEGRAPH_BASE,
  DEFAULT_HOMEGRAPH_SA_FILENAME,
  validateServiceAccountObject,
  validateServiceAccountFile,
  createHomeGraphClient,
};
