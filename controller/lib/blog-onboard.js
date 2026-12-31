"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const { createVaultClient } = require("../../shared/vault");
const {
  TIER1_PLATFORMS,
  VAULT_SERVICE_IDS,
  verifyBlueskyCredentials,
  verifyDevtoCredentials,
  verifyHashnodeCredentials,
  getTier1Status,
} = require("./blog-publishers");
const {
  DEFAULT_BLOG_CONFIG_PATH,
  DEFAULT_SITE_ORIGIN,
  SETUP_CHECKLIST_STEPS,
  waymarkSheetUrl,
  loadBlogConfig,
  saveBlogConfig,
  ensureBlogSetupChecklist,
  syncSetupChecklistStatus,
  ensureDistributionWorkbench,
  generateIndexNowKey,
  verifyIndexNowKey,
} = require("./blog-waymark-sheets");

const UI_DIR = path.join(__dirname, "blog-onboard-ui");
const SHARED_UI_DIR = path.resolve(__dirname, "..", "..", "shared", "ui-kit");
const DEFAULT_PROFILE_DIR = path.join(os.homedir(), ".cluster", "browser-profiles", "blog-onboard");
const DEFAULT_VAULT_SHEET_ID = "1vUXHzUf7w-PX1xEG0nESyLVZNpbk-gqgeB7a5fDr9Gg";
const DEFAULT_SITE_PULSE_CONFIG_PATH = path.join(os.homedir(), ".cluster", "site-pulse-config.json");

const PLATFORM_SIGNUP_URLS = {
  bluesky: "https://bsky.app",
  devto: "https://dev.to/enter?state=new-user",
  hashnode: "https://hashnode.com/onboard",
};

function timingSafeMatch(expected, actual) {
  if (!expected || !actual) return false;
  const a = crypto.createHash("sha256").update(String(expected)).digest();
  const b = crypto.createHash("sha256").update(String(actual)).digest();
  return crypto.timingSafeEqual(a, b);
}

function generateStrongPassword() {
  return crypto.randomBytes(18).toString("base64url") + "!9Aa";
}

function sendSecurityJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  res.end(body);
}

function sendAsset(res, filePath, contentType) {
  if (!fs.existsSync(filePath)) {
    return sendSecurityJson(res, 404, { ok: false, error: "Not found" });
  }
  const buf = fs.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(buf.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
  res.end(buf);
}

function readJson(req, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Ensure generated account passwords exist in Waymark Vault for each Tier 1 platform
 * without overwriting already-stored passwords.
 */
async function ensureAccountPasswords({ email, platforms, vaultClient }) {
  const results = {};
  for (const platform of platforms) {
    const svc = VAULT_SERVICE_IDS[platform];
    if (!svc) continue;
    let exists = false;
    try {
      const resolved = await vaultClient.resolveSecret(svc.account, { source: "waymark" });
      if (resolved && resolved.password) exists = true;
    } catch {
      exists = false;
    }
    if (!exists) {
      await vaultClient.setSecretEntry({
        site: `Blog ${platform} Account`,
        serviceId: svc.account,
        username: email,
        password: generateStrongPassword(),
        url: PLATFORM_SIGNUP_URLS[platform] || "",
        category: "Blog",
        notes: `service=${svc.account}; tier1-account`,
        mirrorLastPass: true,
        lpFolder: "Social",
      });
    }
    results[platform] = true;
  }
  return results;
}

/**
 * Verify and persist API credentials for a Tier 1 platform into Waymark Vault.
 */
async function connectTier1Platform({
  platform,
  handle = "",
  token = "",
  publicationId = "",
  vaultClient,
  fetchFn = globalThis.fetch,
}) {
  const cleanPlatform = String(platform || "").trim().toLowerCase();
  const svc = VAULT_SERVICE_IDS[cleanPlatform];
  if (!svc) {
    throw Object.assign(new Error(`Unsupported platform '${platform}' (expected bluesky|devto|hashnode)`), { statusCode: 400 });
  }
  const client = vaultClient || createVaultClient();

  if (cleanPlatform === "bluesky") {
    const verified = await verifyBlueskyCredentials({ handle, appPassword: token, fetchFn });
    await client.setSecretEntry({
      site: "Bluesky Blog API",
      serviceId: svc.api,
      username: verified.handle,
      password: token.trim(),
      url: "https://bsky.app/settings/app-passwords",
      category: "Blog",
      notes: `service=${svc.api}; did=${verified.did}`,
      mirrorLastPass: true,
      lpFolder: "Social",
    });
    return { platform: "bluesky", verified: { handle: verified.handle, did: verified.did } };
  }

  if (cleanPlatform === "devto") {
    const verified = await verifyDevtoCredentials({ apiKey: token, fetchFn });
    await client.setSecretEntry({
      site: "Dev.to Blog API",
      serviceId: svc.api,
      username: verified.username || "devto",
      password: token.trim(),
      url: "https://dev.to/settings/extensions",
      category: "Blog",
      notes: `service=${svc.api}`,
      mirrorLastPass: true,
      lpFolder: "Social",
    });
    return { platform: "devto", verified: { username: verified.username, name: verified.name } };
  }

  const verified = await verifyHashnodeCredentials({ token, publicationId, fetchFn });
  await client.setSecretEntry({
    site: "Hashnode Blog API",
    serviceId: svc.api,
    username: verified.username || verified.publicationId,
    password: token.trim(),
    url: "https://hashnode.com/settings/developer",
    category: "Blog",
    notes: `service=${svc.api}; pubId=${verified.publicationId}`,
    mirrorLastPass: true,
    lpFolder: "Social",
  });
  return {
    platform: "hashnode",
    verified: {
      username: verified.username,
      publicationId: verified.publicationId,
      publicationTitle: verified.publicationTitle,
    },
  };
}

function maskIndexNowKey(key) {
  const s = String(key || "").trim();
  if (!s) return "";
  return s.length <= 6 ? "••••" : `••••${s.slice(-4)}`;
}

function mirrorIndexNowToSitePulseConfig(key, sitePulseConfigPath = DEFAULT_SITE_PULSE_CONFIG_PATH) {
  try {
    let existing = {};
    if (fs.existsSync(sitePulseConfigPath)) {
      existing = JSON.parse(fs.readFileSync(sitePulseConfigPath, "utf8")) || {};
    }
    existing.indexNowKey = key;
    fs.mkdirSync(path.dirname(sitePulseConfigPath), { recursive: true });
    fs.writeFileSync(sitePulseConfigPath, JSON.stringify(existing, null, 2) + "\n", { mode: 0o600 });
  } catch { /* best-effort mirror */ }
}

/**
 * Create the local loopback Onboarding Handoff HTTP server.
 * @param {Object} [opts]
 */
function createBlogOnboardServer(opts = {}) {
  const email = opts.email || process.env.BLOG_EMAIL || "blog@example.com";
  const platforms = Array.isArray(opts.platforms) && opts.platforms.length > 0 ? opts.platforms : TIER1_PLATFORMS;
  const vaultClient = opts.vaultClient || createVaultClient();
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const sessionToken = opts.sessionToken || crypto.randomBytes(24).toString("hex");
  const ledgerPath = opts.ledgerPath;
  const configPath = opts.configPath || DEFAULT_BLOG_CONFIG_PATH;
  const siteOrigin = String(opts.siteOrigin || DEFAULT_SITE_ORIGIN).replace(/\/+$/, "");
  const sitePulseConfigPath = opts.sitePulseConfigPath || DEFAULT_SITE_PULSE_CONFIG_PATH;
  const getTokenFn = opts.getTokenFn || null;
  let cachedToken = opts.token || "";
  let lastChecklistProgress = null;
  let lastIndexNowVerified = null;

  const resolveGoogleToken = async () => {
    if (cachedToken) return cachedToken;
    if (typeof getTokenFn === "function") {
      try {
        cachedToken = await getTokenFn(fetchFn);
      } catch {
        cachedToken = "";
      }
    }
    return cachedToken;
  };

  const syncChecklistIfPossible = async (statusObj, indexNowOk) => {
    const token = await resolveGoogleToken();
    const cfg = loadBlogConfig(configPath);
    if (!token || !cfg.checklistSheetId) return null;
    try {
      const syncRes = await syncSetupChecklistStatus({
        token,
        checklistSheetId: cfg.checklistSheetId,
        tier1Status: statusObj,
        indexNowOk: Boolean(indexNowOk),
        commentsSheetId: cfg.commentsSheetId || "",
        fetchFn,
        configPath,
      });
      if (syncRes && syncRes.ok) {
        lastChecklistProgress = { done: syncRes.doneCount, total: syncRes.totalCount };
      }
      return syncRes;
    } catch {
      return null;
    }
  };

  const getState = async () => {
    const status = await getTier1Status({ vaultClient, ledgerPath });
    const cfg = loadBlogConfig(configPath);
    const key = String(cfg.indexNowKey || process.env.INDEXNOW_KEY || "").trim();
    const fallbackDone =
      TIER1_PLATFORMS.filter((p) => status.platforms?.[p]?.connected).length +
      (lastIndexNowVerified ? 1 : 0) +
      (cfg.commentsSheetId ? 1 : 0) +
      (status.ledgerEntries?.length > 0 ? 1 : 0) +
      (status.ledgerEntries?.length >= 4 ? 1 : 0);
    return {
      ok: true,
      email,
      platforms: status.platforms,
      unconfigured: status.unconfigured,
      ledgerEntries: status.ledgerEntries,
      checklistUrl: cfg.checklistSheetId ? waymarkSheetUrl(cfg.checklistSheetId, siteOrigin) : "",
      workbenchUrl: cfg.workbenchSheetId ? waymarkSheetUrl(cfg.workbenchSheetId, siteOrigin) : "",
      vaultUrl: waymarkSheetUrl((vaultClient.getConfig && vaultClient.getConfig()?.sheetId) || DEFAULT_VAULT_SHEET_ID, siteOrigin),
      checklistProgress: lastChecklistProgress || { done: fallbackDone, total: SETUP_CHECKLIST_STEPS.length },
      indexNow: {
        configured: Boolean(key),
        keyMasked: maskIndexNowKey(key),
        verified: Boolean(lastIndexNowVerified),
        keyUrl: key ? `${siteOrigin}/${key}.txt` : "",
      },
    };
  };

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const p = urlObj.pathname;

      if (p.startsWith("/api/")) {
        const hdr = req.headers["x-onboard-token"] || "";
        if (!timingSafeMatch(sessionToken, hdr)) {
          return sendSecurityJson(res, 401, { ok: false, error: "Unauthorized" });
        }
      }

      if (p === "/" || p === "/index.html") {
        return sendAsset(res, path.join(UI_DIR, "index.html"), "text/html; charset=utf-8");
      }
      if (p === "/styles.css") {
        return sendAsset(res, path.join(UI_DIR, "styles.css"), "text/css; charset=utf-8");
      }
      if (p === "/app.js") {
        return sendAsset(res, path.join(UI_DIR, "app.js"), "application/javascript; charset=utf-8");
      }
      if (p === "/shared-ui/tokens.css") {
        return sendAsset(res, path.join(SHARED_UI_DIR, "tokens.css"), "text/css; charset=utf-8");
      }
      if (p === "/shared-ui/dom.js") {
        return sendAsset(res, path.join(SHARED_UI_DIR, "dom.js"), "application/javascript; charset=utf-8");
      }

      if (p === "/api/state" && req.method === "GET") {
        return sendSecurityJson(res, 200, await getState());
      }

      if (p === "/api/account-password" && req.method === "POST") {
        const body = await readJson(req);
        const platform = String(body.platform || "").trim().toLowerCase();
        const svc = VAULT_SERVICE_IDS[platform];
        if (!svc) return sendSecurityJson(res, 400, { ok: false, error: "Unknown platform" });
        await ensureAccountPasswords({ email, platforms: [platform], vaultClient });
        const resolved = await vaultClient.resolveSecret(svc.account, { source: "waymark" });
        return sendSecurityJson(res, 200, { ok: true, platform, password: resolved.password });
      }

      if (p === "/api/connect" && req.method === "POST") {
        const body = await readJson(req);
        const out = await connectTier1Platform({
          platform: body.platform,
          handle: body.handle,
          token: body.token,
          publicationId: body.publicationId,
          vaultClient,
          fetchFn,
        });
        const tier1 = await getTier1Status({ vaultClient, ledgerPath });
        await syncChecklistIfPossible(tier1, lastIndexNowVerified);
        const state = await getState();
        return sendSecurityJson(res, 200, { ok: true, ...out, state });
      }

      if (p === "/api/indexnow/setup" && req.method === "POST") {
        const body = await readJson(req);
        const cfg = loadBlogConfig(configPath);
        const key = String(body.key || cfg.indexNowKey || process.env.INDEXNOW_KEY || generateIndexNowKey()).trim();
        saveBlogConfig({ indexNowKey: key, siteOrigin }, configPath);
        mirrorIndexNowToSitePulseConfig(key, sitePulseConfigPath);
        const check = await verifyIndexNowKey({ key, siteOrigin, fetchFn });
        lastIndexNowVerified = Boolean(check.ok);
        const tier1 = await getTier1Status({ vaultClient, ledgerPath });
        await syncChecklistIfPossible(tier1, lastIndexNowVerified);
        const state = await getState();
        return sendSecurityJson(res, 200, {
          ok: true,
          key,
          keyUrl: check.keyUrl || `${siteOrigin}/${key}.txt`,
          verified: Boolean(check.ok),
          status: check.status || 0,
          verifyError: check.error || "",
          state,
        });
      }

      if (p === "/api/crosspost-latest" && req.method === "POST") {
        const body = await readJson(req);
        const latest = parseInt(body.latest || "2", 10) || 2;
        if (typeof opts.promoteFn !== "function") {
          return sendSecurityJson(res, 500, { ok: false, error: "promoteFn not configured on onboard server" });
        }
        const result = await opts.promoteFn({ latest, vaultClient, fetchFn, ledgerPath });
        return sendSecurityJson(res, 200, { ok: true, result });
      }

      return sendSecurityJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      return sendSecurityJson(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  });

  async function start(port = opts.port || 0) {
    await ensureAccountPasswords({ email, platforms, vaultClient });
    const token = await resolveGoogleToken();
    if (token) {
      try {
        const checklist = await ensureBlogSetupChecklist({ token, fetchFn, configPath, siteOrigin });
        await ensureDistributionWorkbench({ token, fetchFn, configPath, siteOrigin });
        const status = await getTier1Status({ vaultClient, ledgerPath });
        const cfg = loadBlogConfig(configPath);
        const key = String(cfg.indexNowKey || process.env.INDEXNOW_KEY || "").trim();
        if (key && lastIndexNowVerified === null) {
          const check = await verifyIndexNowKey({ key, siteOrigin, fetchFn }).catch(() => ({ ok: false }));
          lastIndexNowVerified = Boolean(check.ok);
        }
        await syncSetupChecklistStatus({
          token,
          checklistSheetId: checklist.sheetId,
          tier1Status: status,
          indexNowOk: Boolean(lastIndexNowVerified),
          commentsSheetId: cfg.commentsSheetId || "",
          fetchFn,
          configPath,
        }).then((syncRes) => {
          if (syncRes?.ok) {
            lastChecklistProgress = { done: syncRes.doneCount, total: syncRes.totalCount };
          }
        }).catch(() => {});
      } catch { /* continue smoothly if Waymark sheet sync is offline */ }
    }
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    return {
      port: addr.port,
      url: `http://127.0.0.1:${addr.port}/?token=${sessionToken}`,
      sessionToken,
    };
  }

  async function stop() {
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, start, stop, sessionToken };
}

function loadPlaywrightOptional() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    "@playwright/test",
    path.resolve(__dirname, "..", "..", "..", "Waymark", "node_modules", "playwright"),
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch { /* try next */ }
  }
  return null;
}

function resolveBrowserExecutable() {
  const candidates = [
    process.env.CLUSTER_BROWSER_BIN,
    "/usr/bin/brave-browser",
    "/opt/brave.com/brave/brave",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return undefined;
}

/**
 * Start the Onboarding Handoff server and open a headed browser window with the handoff tab
 * and selected Tier 1 signup tabs so the user can complete CAPTCHAs and email verification.
 */
async function startBlogOnboarding({
  email = process.env.BLOG_EMAIL || "blog@example.com",
  platforms = TIER1_PLATFORMS,
  port = 4388,
  openBrowser = true,
  profileDir = DEFAULT_PROFILE_DIR,
  promoteFn,
  getTokenFn,
  configPath = DEFAULT_BLOG_CONFIG_PATH,
  siteOrigin = DEFAULT_SITE_ORIGIN,
} = {}) {
  const srv = createBlogOnboardServer({
    email,
    platforms,
    port,
    promoteFn,
    getTokenFn,
    configPath,
    siteOrigin,
  });
  const info = await srv.start(port);
  const cfg = loadBlogConfig(configPath);
  const checklistUrl = cfg.checklistSheetId ? waymarkSheetUrl(cfg.checklistSheetId, siteOrigin) : "";
  const workbenchUrl = cfg.workbenchSheetId ? waymarkSheetUrl(cfg.workbenchSheetId, siteOrigin) : "";
  console.log(`Blog Tier 1 Onboarding UI listening on http://127.0.0.1:${info.port}/`);
  console.log(`Open Handoff URL: ${info.url}`);
  if (checklistUrl) console.log(`Waymark Setup Checklist: ${checklistUrl}`);
  if (workbenchUrl) console.log(`Waymark Content Workbench: ${workbenchUrl}`);
  console.log(`Signup email ready in Vault: ${email}`);

  if (!openBrowser) {
    return { ...info, server: srv, checklistUrl, workbenchUrl };
  }

  const targetTabs = [
    ...(checklistUrl ? [{ platform: "waymark-checklist", url: checklistUrl }] : []),
    ...platforms
      .filter((p) => PLATFORM_SIGNUP_URLS[p])
      .map((p) => ({ platform: p, url: PLATFORM_SIGNUP_URLS[p] })),
  ];

  const pw = loadPlaywrightOptional();
  const browserBin = resolveBrowserExecutable();
  if (pw && pw.chromium) {
    try {
      fs.mkdirSync(profileDir, { recursive: true });
      const context = await pw.chromium.launchPersistentContext(profileDir, {
        headless: false,
        executablePath: browserBin,
        viewport: { width: 1360, height: 880 },
        env: { ...process.env, DISPLAY: process.env.DISPLAY || ":0" },
      });
      const pages = context.pages();
      const handoffPage = pages[0] || (await context.newPage());
      await handoffPage.goto(info.url, { waitUntil: "domcontentloaded" });

      for (const tab of targetTabs) {
        const page = await context.newPage();
        await page.goto(tab.url, { waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
        // Best-effort prefill of visible email field only; never touch CAPTCHAs/anti-bot gates
        await page
          .evaluate((mail) => {
            const input = document.querySelector('input[type="email"], input[name*="email" i]');
            if (input && !input.value) {
              input.value = mail;
              input.dispatchEvent(new Event("input", { bubbles: true }));
            }
          }, email)
          .catch(() => {});
      }

      await handoffPage.bringToFront();
      console.log(`Headed browser launched (${browserBin || "playwright-chromium"}) with Onboarding Handoff UI + Tier 1 signup tabs.`);
      return { ...info, server: srv, context };
    } catch (err) {
      console.warn(`Playwright headed launch fell back to direct browser spawn: ${err.message}`);
    }
  }

  if (browserBin) {
    const child = spawn(
      browserBin,
      [`--user-data-dir=${profileDir}`, info.url, ...targetTabs.map((t) => t.url)],
      {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, DISPLAY: process.env.DISPLAY || ":0" },
      }
    );
    child.unref();
    console.log(`Spawned ${browserBin} with Onboarding Handoff UI + Tier 1 signup tabs.`);
  }

  return { ...info, server: srv };
}

module.exports = {
  PLATFORM_SIGNUP_URLS,
  DEFAULT_VAULT_SHEET_ID,
  resolveBrowserExecutable,
  createBlogOnboardServer,
  connectTier1Platform,
  ensureAccountPasswords,
  startBlogOnboarding,
};
