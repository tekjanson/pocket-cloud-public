"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_BLOG_CONFIG_PATH = path.join(os.homedir(), ".cluster", "blog-config.json");
const DEFAULT_SITE_ORIGIN = process.env.SITE_ORIGIN || "https://example.com";
const DEFAULT_BLOG_SHEET_ID = "10E2JZM0eBqKatngdUz8bPd0Tq586752ekesMk4bU0mg";
const DEFAULT_SETUP_CHECKLIST_TITLE = "SwiftIrons Blog Syndication Setup";
const DEFAULT_WORKBENCH_TITLE = "SwiftIrons Blog Content Workbench";

const CHECKLIST_HEADERS = ["Item", "Status", "Category", "Due", "Notes"];
const WORKBENCH_HEADERS = [
  "Post",
  "Platform",
  "Status",
  "Topic",
  "Posted Date",
  "Likes",
  "Shares",
  "Comments",
  "Views",
  "Link",
  "Takeaway",
];

const SETUP_CHECKLIST_STEPS = [
  {
    key: "bluesky",
    item: "Connect Bluesky account & App Password",
    category: "Tier 1 API Setup (~10 min)",
    due: "Day 1",
    notes: "Signup https://bsky.app with your blog email -> App Password https://bsky.app/settings/app-passwords -> run: clusterctl blog connect bluesky",
  },
  {
    key: "devto",
    item: "Connect Dev.to account & Forem API Key",
    category: "Tier 1 API Setup (~10 min)",
    due: "Day 1",
    notes: "Signup https://dev.to/enter?state=new-user with your blog email -> API key https://dev.to/settings/extensions -> run: clusterctl blog connect devto",
  },
  {
    key: "hashnode",
    item: "Connect Hashnode account, Publication & PAT",
    category: "Tier 1 API Setup (~10 min)",
    due: "Day 1",
    notes: "Signup https://hashnode.com/onboard with your blog email -> create blog -> PAT https://hashnode.com/settings/developer -> run: clusterctl blog connect hashnode",
  },
  {
    key: "indexnow",
    item: "Verify IndexNow key file on example.com",
    category: "Search & Feed Discovery (~5 min)",
    due: "Day 1",
    notes: "Set INDEXNOW_KEY and verify https://example.com/<key>.txt returns HTTP 200",
  },
  {
    key: "gsc",
    item: "Submit sitemap.xml & news-sitemap.xml to Google Search Console",
    category: "Search & Feed Discovery (~5 min)",
    due: "Day 1",
    notes: `https://search.google.com/search-console -> submit /waymark/public/${DEFAULT_BLOG_SHEET_ID}/sitemap.xml and news-sitemap.xml`,
  },
  {
    key: "bing",
    item: "Verify site in Bing Webmaster Tools",
    category: "Search & Feed Discovery (~5 min)",
    due: "Day 1",
    notes: "https://www.bing.com/webmasters -> import from GSC or submit sitemap.xml",
  },
  {
    key: "rss_dirs",
    item: "Submit RSS feed to daily.dev & Flipboard",
    category: "Search & Feed Discovery (~5 min)",
    due: "Day 1",
    notes: `https://app.daily.dev (Suggest Source) & https://publishers.flipboard.com -> RSS https://example.com/waymark/public/${DEFAULT_BLOG_SHEET_ID}/rss.xml`,
  },
  {
    key: "comments",
    item: "Link shared Blog Comments Waymark sheet",
    category: "Engagement & Launch (~5 min)",
    due: "Day 1",
    notes: "Add Comments Sheet column to Waymark blog sheet pointing to public-read comments sheet (DocId, Author, Comment, Date, Status)",
  },
  {
    key: "first_promote",
    item: "Run first cross-post with clusterctl blog promote --latest 2",
    category: "Engagement & Launch (~5 min)",
    due: "Day 1",
    notes: "Run: ./scripts/clusterctl blog promote --latest 2 and verify live cross-posts",
  },
  {
    key: "backfill",
    item: "Review staggered backfill queue in Content Workbench",
    category: "Engagement & Launch (~5 min)",
    due: "Day 1",
    notes: "Run: ./scripts/clusterctl blog backfill --limit 2 to gradually syndicate the catalog",
  },
];

function waymarkSheetUrl(sheetId, siteOrigin = DEFAULT_SITE_ORIGIN) {
  if (!sheetId) return "";
  const cleanOrigin = String(siteOrigin || DEFAULT_SITE_ORIGIN).replace(/\/+$/, "");
  return `${cleanOrigin}/waymark/#/sheet/${encodeURIComponent(sheetId)}`;
}

function loadBlogConfig(configPath = DEFAULT_BLOG_CONFIG_PATH) {
  try {
    if (!fs.existsSync(configPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveBlogConfig(patch = {}, configPath = DEFAULT_BLOG_CONFIG_PATH) {
  const current = loadBlogConfig(configPath);
  const next = { ...current };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined || v === null || v === "") delete next[k];
    else next[k] = v;
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  try { fs.chmodSync(configPath, 0o600); } catch { /* ignore */ }
  return next;
}

async function sheetsApiJson(url, token, { method = "GET", body, fetchFn = globalThis.fetch } = {}) {
  const res = await fetchFn(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (!res.ok) {
    throw new Error(`Sheets/Drive API ${res.status} ${url}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  }
  return data;
}

async function findExistingSheetByTitle(title, token, fetchFn = globalThis.fetch) {
  const q = `name='${String(title).replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`;
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`;
  const data = await sheetsApiJson(url, token, { fetchFn });
  const files = Array.isArray(data?.files) ? data.files : [];
  return files[0]?.id || "";
}

async function verifySheetExists(sheetId, token, fetchFn = globalThis.fetch) {
  if (!sheetId) return false;
  try {
    await sheetsApiJson(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=spreadsheetId,properties.title`,
      token,
      { fetchFn }
    );
    return true;
  } catch {
    return false;
  }
}

async function createSpreadsheetWithRows(title, rows, token, fetchFn = globalThis.fetch) {
  const created = await sheetsApiJson("https://sheets.googleapis.com/v4/spreadsheets", token, {
    method: "POST",
    body: {
      properties: { title },
      sheets: [{ properties: { title: "Sheet1" } }],
    },
    fetchFn,
  });
  const sheetId = created.spreadsheetId;
  if (sheetId && Array.isArray(rows) && rows.length > 0) {
    await sheetsApiJson(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/Sheet1!A1:append?valueInputOption=RAW`,
      token,
      {
        method: "POST",
        body: { values: rows },
        fetchFn,
      }
    );
  }
  return sheetId;
}

/**
 * Idempotently resolve or create the private Waymark Setup Checklist sheet
 * using the native `checklist` template headers.
 * @param {Object} [opts]
 * @returns {Promise<{ sheetId: string, url: string, created: boolean, title: string }>}
 */
async function ensureBlogSetupChecklist({
  token,
  fetchFn = globalThis.fetch,
  configPath = DEFAULT_BLOG_CONFIG_PATH,
  siteOrigin = DEFAULT_SITE_ORIGIN,
  title = DEFAULT_SETUP_CHECKLIST_TITLE,
} = {}) {
  if (!token) throw new Error("Google OAuth token required for ensureBlogSetupChecklist");
  const cfg = loadBlogConfig(configPath);
  if (cfg.checklistSheetId && (await verifySheetExists(cfg.checklistSheetId, token, fetchFn))) {
    return {
      sheetId: cfg.checklistSheetId,
      url: waymarkSheetUrl(cfg.checklistSheetId, siteOrigin),
      created: false,
      title,
    };
  }

  let sheetId = await findExistingSheetByTitle(title, token, fetchFn);
  let created = false;
  if (!sheetId) {
    const seedRows = [
      CHECKLIST_HEADERS,
      ...SETUP_CHECKLIST_STEPS.map((s) => [s.item, "todo", s.category, s.due, s.notes]),
    ];
    sheetId = await createSpreadsheetWithRows(title, seedRows, token, fetchFn);
    created = true;
  }

  saveBlogConfig({ checklistSheetId: sheetId, siteOrigin }, configPath);
  return {
    sheetId,
    url: waymarkSheetUrl(sheetId, siteOrigin),
    created,
    title,
  };
}

function isDoneStatus(val) {
  return /^(done|complete|completed|yes|true|x)$/i.test(String(val || "").trim());
}

/**
 * Reconcile verified blog syndication setup milestones into the Waymark checklist sheet
 * without unchecking manually completed rows.
 * @param {Object} [opts]
 */
async function syncSetupChecklistStatus({
  token,
  checklistSheetId,
  tier1Status = null,
  indexNowOk = false,
  commentsSheetId = "",
  fetchFn = globalThis.fetch,
  configPath = DEFAULT_BLOG_CONFIG_PATH,
} = {}) {
  const cfg = loadBlogConfig(configPath);
  const sheetId = checklistSheetId || cfg.checklistSheetId;
  if (!token || !sheetId) {
    return { ok: false, skipped: true, reason: "missing token or checklistSheetId", doneCount: 0, totalCount: SETUP_CHECKLIST_STEPS.length, updatedRows: [] };
  }

  const data = await sheetsApiJson(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/Sheet1!A1:J50`,
    token,
    { fetchFn }
  );
  const rows = Array.isArray(data?.values) ? data.values : [];
  if (rows.length < 2) {
    return { ok: true, sheetId, doneCount: 0, totalCount: 0, updatedRows: [] };
  }

  const headers = rows[0].map((h) => String(h || "").trim().toLowerCase());
  const isGuideSheet = headers.includes("guide") && headers.includes("slide");
  const itemCol = isGuideSheet
    ? Math.max(0, headers.indexOf("slide"))
    : Math.max(0, headers.indexOf("item"));
  const statusIdx = headers.indexOf("status");
  const statusCol = statusIdx >= 0 ? statusIdx : 1;
  const statusColLetter = String.fromCharCode(65 + statusCol);
  const doneValue = isGuideSheet ? "Done" : "done";

  const ledgerCount = Array.isArray(tier1Status?.ledgerEntries) ? tier1Status.ledgerEntries.length : 0;
  const conditionByKey = {
    bluesky: Boolean(tier1Status?.platforms?.bluesky?.connected),
    devto: Boolean(tier1Status?.platforms?.devto?.connected),
    hashnode: Boolean(tier1Status?.platforms?.hashnode?.connected),
    indexnow: Boolean(indexNowOk),
    comments: Boolean(commentsSheetId || cfg.commentsSheetId),
    first_promote: ledgerCount > 0,
    backfill: ledgerCount >= 4,
  };

  const batchData = [];
  const updatedRows = [];
  let doneCount = 0;
  const totalCount = rows.length - 1;

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i] || [];
    const itemText = String(row[itemCol] || "").trim();
    const curStatus = String(row[statusCol] || "").trim();
    const alreadyDone = isDoneStatus(curStatus);
    const itemLower = itemText.toLowerCase();
    const itemNorm = itemLower.replace(/[^a-z0-9]/g, "");
    const matchedStep = SETUP_CHECKLIST_STEPS.find((s) => {
      if (s.item.toLowerCase() === itemLower || itemLower.includes(s.key) || itemNorm.includes(s.key.replace(/[^a-z0-9]/g, ""))) {
        return true;
      }
      if (s.key === "first_promote" && (itemLower.includes("promote") || itemLower.includes("cross-post"))) {
        return true;
      }
      return false;
    });
    const shouldBeDone = matchedStep ? Boolean(conditionByKey[matchedStep.key]) : false;

    if (alreadyDone) {
      doneCount += 1;
    } else if (shouldBeDone) {
      const sheetRow = i + 1;
      batchData.push({ range: `Sheet1!${statusColLetter}${sheetRow}`, values: [[doneValue]] });
      updatedRows.push({ sheetRow, item: itemText, key: matchedStep.key });
      doneCount += 1;
    }
  }

  if (batchData.length > 0) {
    await sheetsApiJson(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values:batchUpdate`,
      token,
      {
        method: "POST",
        body: { valueInputOption: "RAW", data: batchData },
        fetchFn,
      }
    );
  }

  return { ok: true, sheetId, doneCount, totalCount, updatedRows };
}

/**
 * Idempotently resolve or create the private Waymark `marketing` Content Workbench sheet.
 * @param {Object} [opts]
 * @returns {Promise<{ sheetId: string, url: string, created: boolean, title: string }>}
 */
async function ensureDistributionWorkbench({
  token,
  fetchFn = globalThis.fetch,
  configPath = DEFAULT_BLOG_CONFIG_PATH,
  siteOrigin = DEFAULT_SITE_ORIGIN,
  title = DEFAULT_WORKBENCH_TITLE,
} = {}) {
  if (!token) throw new Error("Google OAuth token required for ensureDistributionWorkbench");
  const cfg = loadBlogConfig(configPath);
  if (cfg.workbenchSheetId && (await verifySheetExists(cfg.workbenchSheetId, token, fetchFn))) {
    return {
      sheetId: cfg.workbenchSheetId,
      url: waymarkSheetUrl(cfg.workbenchSheetId, siteOrigin),
      created: false,
      title,
    };
  }

  let sheetId = await findExistingSheetByTitle(title, token, fetchFn);
  let created = false;
  if (!sheetId) {
    sheetId = await createSpreadsheetWithRows(title, [WORKBENCH_HEADERS], token, fetchFn);
    created = true;
  }

  saveBlogConfig({ workbenchSheetId: sheetId, siteOrigin }, configPath);
  return {
    sheetId,
    url: waymarkSheetUrl(sheetId, siteOrigin),
    created,
    title,
  };
}

function platformDisplayName(id) {
  if (id === "bluesky") return "Bluesky";
  if (id === "devto") return "Dev.to";
  if (id === "hashnode") return "Hashnode";
  if (id === "hn") return "Hacker News";
  return id;
}

function makeWorkbenchRowKey(postTitle, platform) {
  return `${String(postTitle || "").trim().toLowerCase()}::${String(platform || "").trim().toLowerCase()}`;
}

/**
 * Sync live Tier 1 cross-posts (`Posted`) and curated Reddit/HN queue rows (`Ready`)
 * into the Waymark Content Workbench sheet, deduping by Post + Platform.
 * @param {Object} [opts]
 */
async function syncDistributionWorkbench({
  token,
  workbenchSheetId,
  posts = [],
  ledgerEntries = [],
  launchKits = [],
  fetchFn = globalThis.fetch,
  configPath = DEFAULT_BLOG_CONFIG_PATH,
} = {}) {
  const cfg = loadBlogConfig(configPath);
  const sheetId = workbenchSheetId || cfg.workbenchSheetId;
  if (!token || !sheetId) {
    return { ok: false, skipped: true, reason: "missing token or workbenchSheetId", addedCount: 0, updatedCount: 0, skippedCount: 0 };
  }

  const existingData = await sheetsApiJson(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/Sheet1!A1:K500`,
    token,
    { fetchFn }
  );
  const rows = Array.isArray(existingData?.values) ? existingData.values : [WORKBENCH_HEADERS];
  const existingByKey = new Map();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const key = makeWorkbenchRowKey(r[0], r[1]);
    if (key !== "::") {
      existingByKey.set(key, { sheetRow: i + 1, row: r });
    }
  }

  const postByDocId = new Map();
  for (const p of posts || []) {
    if (p?.docId) postByDocId.set(p.docId, p);
  }

  const rowsToAppend = [];
  const batchUpdates = [];
  let skippedCount = 0;

  for (const entry of ledgerEntries || []) {
    const post = postByDocId.get(entry.docId);
    const postTitle = entry.title || post?.title || "";
    const platform = platformDisplayName(entry.platform);
    if (!postTitle || !platform) continue;
    const key = makeWorkbenchRowKey(postTitle, platform);
    const postedDate = String(entry.postedAt || post?.date || new Date().toISOString()).slice(0, 10);
    const topic = post?.category || "";
    const link = entry.remoteUrl || entry.canonicalUrl || "";

    const existing = existingByKey.get(key);
    if (existing) {
      const curStatus = String(existing.row[2] || "").trim().toLowerCase();
      if (curStatus !== "posted") {
        batchUpdates.push({
          range: `Sheet1!C${existing.sheetRow}:E${existing.sheetRow}`,
          values: [["Posted", topic || existing.row[3] || "", postedDate]],
        });
        if (link) {
          batchUpdates.push({
            range: `Sheet1!J${existing.sheetRow}`,
            values: [[link]],
          });
        }
      } else {
        skippedCount += 1;
      }
      continue;
    }

    const row = [
      postTitle,
      platform,
      "Posted",
      topic,
      postedDate,
      "0",
      "0",
      "0",
      "0",
      link,
      "Automated canonical cross-post",
    ];
    rowsToAppend.push(row);
    existingByKey.set(key, { sheetRow: rows.length + rowsToAppend.length, row });
  }

  for (const kit of launchKits || []) {
    const postTitle = kit?.title || "";
    if (!postTitle) continue;
    const topic = kit.category || "";
    const excerptHint = kit.excerpt ? kit.excerpt.slice(0, 140) : postTitle;
    const communityLinks = (kit.shareLinks || []).filter(
      (l) => l && (l.id === "hn" || String(l.id).startsWith("r-"))
    );

    for (const share of communityLinks) {
      const platform = share.id === "hn" ? "Hacker News" : share.name.replace(/^Reddit\s+/i, "");
      const key = makeWorkbenchRowKey(postTitle, platform);
      if (existingByKey.has(key)) {
        skippedCount += 1;
        continue;
      }
      const takeaway = `Ready first-comment hook: ${excerptHint} (${kit.canonicalUrl})`;
      const row = [
        postTitle,
        platform,
        "Ready",
        topic,
        "",
        "",
        "",
        "",
        "",
        share.url || kit.canonicalUrl || "",
        takeaway,
      ];
      rowsToAppend.push(row);
      existingByKey.set(key, { sheetRow: rows.length + rowsToAppend.length, row });
    }
  }

  if (batchUpdates.length > 0) {
    await sheetsApiJson(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values:batchUpdate`,
      token,
      {
        method: "POST",
        body: { valueInputOption: "USER_ENTERED", data: batchUpdates },
        fetchFn,
      }
    );
  }

  if (rowsToAppend.length > 0) {
    await sheetsApiJson(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/Sheet1!A:K:append?valueInputOption=USER_ENTERED`,
      token,
      {
        method: "POST",
        body: { values: rowsToAppend },
        fetchFn,
      }
    );
  }

  return {
    ok: true,
    sheetId,
    addedCount: rowsToAppend.length,
    updatedCount: batchUpdates.length > 0 ? Math.ceil(batchUpdates.length / 2) : 0,
    skippedCount,
  };
}

function generateIndexNowKey() {
  return crypto.randomBytes(16).toString("hex");
}

async function verifyIndexNowKey({ key, siteOrigin = DEFAULT_SITE_ORIGIN, fetchFn = globalThis.fetch } = {}) {
  const cleanKey = String(key || "").trim();
  if (!/^[a-zA-Z0-9-]{8,128}$/.test(cleanKey)) {
    return { ok: false, status: 0, error: "Invalid IndexNow key format" };
  }
  const cleanOrigin = String(siteOrigin || DEFAULT_SITE_ORIGIN).replace(/\/+$/, "");
  const keyUrl = `${cleanOrigin}/${cleanKey}.txt`;
  try {
    const res = await fetchFn(keyUrl, {
      signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    });
    const text = res.text ? (await res.text()).trim() : "";
    const verified = Boolean(res.ok && text === cleanKey);
    return {
      ok: verified,
      status: res.status || 0,
      keyUrl,
      error: verified ? "" : `Expected HTTP 200 matching key at ${keyUrl} (got HTTP ${res.status || 0})`,
    };
  } catch (err) {
    return { ok: false, status: 0, keyUrl, error: err.message };
  }
}

module.exports = {
  DEFAULT_BLOG_CONFIG_PATH,
  DEFAULT_SITE_ORIGIN,
  DEFAULT_SETUP_CHECKLIST_TITLE,
  DEFAULT_WORKBENCH_TITLE,
  CHECKLIST_HEADERS,
  WORKBENCH_HEADERS,
  SETUP_CHECKLIST_STEPS,
  waymarkSheetUrl,
  loadBlogConfig,
  saveBlogConfig,
  ensureBlogSetupChecklist,
  syncSetupChecklistStatus,
  ensureDistributionWorkbench,
  syncDistributionWorkbench,
  generateIndexNowKey,
  verifyIndexNowKey,
};
