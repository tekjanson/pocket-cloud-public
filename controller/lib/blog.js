"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const { syncGraph } = require("./graph");
const {
  TIER1_PLATFORMS,
  getTier1Status,
  crossPostArticles,
  loadPromotionLedger,
  resolveTier1Credentials,
} = require("./blog-publishers");
const {
  connectTier1Platform,
  startBlogOnboarding,
} = require("./blog-onboard");
const {
  loadBlogConfig,
  ensureBlogSetupChecklist,
  syncSetupChecklistStatus,
  ensureDistributionWorkbench,
  syncDistributionWorkbench,
  verifyIndexNowKey,
  waymarkSheetUrl,
} = require("./blog-waymark-sheets");
let buildLaunchShareLinks = () => ({});
let buildLaunchKitMarkdown = () => "";
let broadcastSyndication = async () => ({ ok: false, error: "site-pulse app not installed" });
let hasSitePulseSyndication = false;
try {
  ({
    buildLaunchShareLinks,
    buildLaunchKitMarkdown,
    broadcastSyndication,
  } = require("../../apps/site-pulse/lib/syndication"));
  hasSitePulseSyndication = true;
} catch {
  // Optional standalone app absent in platform-only clean-room checkouts
}

const DEFAULT_BLOG_SHEET_ID = "10E2JZM0eBqKatngdUz8bPd0Tq586752ekesMk4bU0mg";
const DEFAULT_SOCIAL_SHEET_ID = "15ETvvXtYwe1ESwOLJQHt34nh4BHLL2JZvfBjImu8Boo";
const DEFAULT_SITE_ORIGIN = process.env.SITE_ORIGIN || "https://example.com";
const DEFAULT_SITE_PULSE_URL = "http://pocket-cloud.local:8080/site-pulse";
const DEFAULT_KIT_DIR = path.join(os.homedir(), ".cluster", "blog-launch-kits");

function resolveDriveTokenPath() {
  if (process.env.DRIVE_TOKEN_PATH) return process.env.DRIVE_TOKEN_PATH;
  const gcloudDir = path.join(os.homedir(), ".config", "gcloud");
  try {
    const files = fs.readdirSync(gcloudDir).filter((f) => f.startsWith("pocket-cloud-drive-indexer-") && f.endsWith(".json"));
    if (files.length) return path.join(gcloudDir, files[0]);
  } catch {}
  return path.join(gcloudDir, "pocket-cloud-drive-indexer-default.json");
}
const DRIVE_TOKEN_PATH = resolveDriveTokenPath();
const HOST_TOKEN_PATH = path.join(os.homedir(), ".config", "gcloud", "waymark-oauth-token.json");

function extractDocId(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const slashD = s.match(/\/d\/([a-zA-Z0-9_-]{20,64})/);
  if (slashD) return slashD[1];
  if (/^[a-zA-Z0-9_-]{20,64}$/.test(s)) return s;
  return null;
}

function isPublishedStatus(val) {
  return /^(published|public|live|yes|true|done)$/i.test(String(val || "").trim());
}

function slugify(str) {
  return String(str || "post")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "post";
}

function canonicalPostUrl(sheetId, docId, origin = DEFAULT_SITE_ORIGIN) {
  const cleanOrigin = String(origin || DEFAULT_SITE_ORIGIN).replace(/\/+$/, "");
  return `${cleanOrigin}/waymark/public/${encodeURIComponent(sheetId)}/post/${encodeURIComponent(docId)}`;
}

/**
 * Parse 2D Google Sheets rows into normalized blog post descriptors.
 * Row 1 is treated as header row.
 * @param {string[][]} values
 * @param {{ sheetId?: string, siteOrigin?: string }} [opts]
 * @returns {Array<Object>}
 */
function parseBlogSheetRows(values = [], { sheetId = DEFAULT_BLOG_SHEET_ID, siteOrigin = DEFAULT_SITE_ORIGIN } = {}) {
  if (!Array.isArray(values) || values.length < 2) return [];
  const headers = values[0].map((h) => String(h || "").trim().toLowerCase());
  const idx = {
    title: headers.findIndex((h) => /^(title|headline|post|article)$/.test(h)),
    doc: headers.findIndex((h) => /^(doc|document|google.?doc|article.?url|post.?url|doc.?link)$/.test(h)),
    date: headers.findIndex((h) => /^(date|published.?on|posted|when|timestamp)$/.test(h)),
    author: headers.findIndex((h) => /^(author|writer|by|from|creator|name)$/.test(h)),
    category: headers.findIndex((h) => /^(category|tag|topic|section|type)$/.test(h)),
    status: headers.findIndex((h) => /^(status|state|visibility|published)$/.test(h)),
    photo: headers.findIndex((h) => /^(photo|image|cover|hero|thumbnail|img|picture)$/.test(h)),
  };

  const posts = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i] || [];
    const cell = (col) => (col >= 0 && row[col] !== undefined ? String(row[col]).trim() : "");
    const title = cell(idx.title);
    const docUrl = cell(idx.doc);
    if (!title && !docUrl) continue;
    const docId = extractDocId(docUrl);
    const status = cell(idx.status) || "Draft";
    posts.push({
      sheetRow: i + 1,
      rowIndex: i,
      title,
      docUrl,
      docId,
      date: cell(idx.date),
      author: cell(idx.author),
      category: cell(idx.category),
      status,
      published: isPublishedStatus(status),
      photo: cell(idx.photo),
      canonicalUrl: docId ? canonicalPostUrl(sheetId, docId, siteOrigin) : "",
    });
  }
  return posts;
}

/**
 * Resolve target posts by --all-drafts, --latest N, row number, docId, or title substring.
 * @param {Array<Object>} posts
 * @param {string[]} [selectors]
 * @param {{ allDrafts?: boolean, latest?: number }} [opts]
 * @returns {Array<Object>}
 */
function resolvePostSelection(posts, selectors = [], { allDrafts = false, latest = 0 } = {}) {
  const chosen = [];
  const seen = new Set();
  const pushUnique = (post) => {
    const key = `${post.sheetRow}:${post.docId || post.title}`;
    if (!seen.has(key)) {
      seen.add(key);
      chosen.push(post);
    }
  };

  if (allDrafts) {
    for (const p of posts) {
      if (!p.published) pushUnique(p);
    }
  }

  if (latest > 0) {
    const published = posts
      .filter((p) => p.published && p.docId)
      .slice()
      .sort((a, b) => {
        const cmp = String(b.date || "").localeCompare(String(a.date || ""));
        return cmp !== 0 ? cmp : b.sheetRow - a.sheetRow;
      });
    for (const p of published.slice(0, latest)) pushUnique(p);
  }

  for (const rawSel of selectors || []) {
    const sel = String(rawSel || "").trim();
    if (!sel) continue;
    const lower = sel.toLowerCase();
    for (const p of posts) {
      if (
        String(p.sheetRow) === sel ||
        (p.docId && p.docId === sel) ||
        (p.title && p.title.toLowerCase().includes(lower))
      ) {
        pushUnique(p);
      }
    }
  }

  return chosen;
}

/**
 * Build a concise, non-sensitive launch post for the Waymark Public Social sheet.
 * @param {Object} post
 * @param {string} [excerpt]
 * @returns {{ postText: string, author: string, date: string, category: string, mood: string, link: string }}
 */
function buildPostSocialAnnouncement(post, excerpt = "") {
  const cleanExcerpt = String(excerpt || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180)
    .replace(/\s+\S*$/, "");
  const postText = cleanExcerpt
    ? `New blog post: ${post.title} — ${cleanExcerpt}… Read the full write-up:`
    : `New blog post: ${post.title} — Read the full write-up:`;
  return {
    postText,
    author: post.author || process.env.BLOG_AUTHOR || "Pocket Cloud",
    date: post.date || new Date().toISOString().slice(0, 10),
    category: "launch",
    mood: "excited",
    link: post.canonicalUrl,
  };
}

/**
 * Build a structured Launch Kit and copy-ready Markdown for external promotion.
 * @param {Object} post
 * @param {{ excerpt?: string, siteOrigin?: string, sheetId?: string }} [opts]
 * @returns {Object}
 */
function buildLaunchKit(post, { excerpt = "", siteOrigin = DEFAULT_SITE_ORIGIN, sheetId = DEFAULT_BLOG_SHEET_ID } = {}) {
  const url = post.canonicalUrl || (post.docId ? canonicalPostUrl(sheetId, post.docId, siteOrigin) : "");
  const rssUrl = `${String(siteOrigin).replace(/\/+$/, "")}/waymark/public/${encodeURIComponent(sheetId)}/rss.xml`;
  const enriched = { ...post, url };
  let siteDomain = "example.com";
  try { siteDomain = new URL(url || siteOrigin).hostname; } catch { /* ignore */ }
  const shareLinks = buildLaunchShareLinks(enriched, siteDomain);
  const markdown = buildLaunchKitMarkdown(enriched, { excerpt, blogRssUrl: rssUrl });
  return {
    title: post.title,
    docId: post.docId,
    date: post.date,
    author: post.author || process.env.BLOG_AUTHOR || "Pocket Cloud",
    category: post.category || "",
    photo: post.photo || "",
    canonicalUrl: url,
    rssUrl,
    excerpt,
    shareLinks,
    markdown,
  };
}

function formatLaunchKitMarkdown(kit) {
  return kit && kit.markdown ? kit.markdown : buildLaunchKitMarkdown(kit, { excerpt: kit?.excerpt, blogRssUrl: kit?.rssUrl });
}

async function getBlogOAuthToken(fetchFn = globalThis.fetch) {
  if (!fs.existsSync(DRIVE_TOKEN_PATH)) {
    throw new Error(`Missing OAuth token at ${DRIVE_TOKEN_PATH}. Run './scripts/clusterctl drive auth' first.`);
  }
  const tokenData = JSON.parse(fs.readFileSync(DRIVE_TOKEN_PATH, "utf8"));
  const expiryMs = Number(tokenData.expiry_date);
  if (tokenData.access_token && Number.isFinite(expiryMs) && Date.now() < expiryMs - 60_000) {
    return tokenData.access_token;
  }

  let hostData = {};
  if (fs.existsSync(HOST_TOKEN_PATH)) {
    hostData = JSON.parse(fs.readFileSync(HOST_TOKEN_PATH, "utf8"));
  }
  const client_id = tokenData.client_id || hostData.client_id;
  const client_secret = tokenData.client_secret || hostData.client_secret;
  if (!tokenData.refresh_token || !client_id || !client_secret) {
    throw new Error("OAuth token cannot refresh (missing refresh_token or client credentials).");
  }

  const res = await fetchFn("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokenData.refresh_token,
      client_id,
      client_secret,
    }).toString(),
  });
  const refreshed = await res.json();
  if (!res.ok || !refreshed.access_token) {
    throw new Error(`OAuth refresh failed: ${JSON.stringify(refreshed)}`);
  }
  tokenData.access_token = refreshed.access_token;
  if (refreshed.refresh_token) tokenData.refresh_token = refreshed.refresh_token;
  tokenData.expiry_date = Date.now() + (Number(refreshed.expires_in) || 3600) * 1000;
  fs.writeFileSync(DRIVE_TOKEN_PATH, JSON.stringify(tokenData, null, 2) + "\n", { mode: 0o600 });
  return tokenData.access_token;
}

async function googleApiJson(url, token, { method = "GET", body, fetchFn = globalThis.fetch } = {}) {
  const res = await fetchFn(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (!res.ok) {
    throw new Error(`Google API ${res.status} ${url}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  }
  return data;
}

/**
 * Fetch the opening substantive paragraph of a Google Doc as a clean plain-text excerpt.
 * @param {string} docId
 * @param {string} token
 * @param {Function} [fetchFn]
 * @returns {Promise<string>}
 */
async function fetchDocExcerpt(docId, token, fetchFn = globalThis.fetch) {
  if (!docId || !token) return "";
  try {
    const doc = await googleApiJson(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(docId)}`, token, {
      fetchFn,
    });
    const docTitle = String(doc.title || "").trim();
    for (const block of doc.body?.content || []) {
      const p = block.paragraph;
      if (!p) continue;
      const namedStyle = p.paragraphStyle?.namedStyleType || "";
      if (namedStyle === "HEADING_1" || namedStyle === "HEADING_2") continue;
      const text = (p.elements || [])
        .map((el) => el.textRun?.content || "")
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      if (!text || text === docTitle || text.length < 40) continue;
      if (text.length <= 260) return text;
      const clipped = text.slice(0, 259);
      const lastSpace = clipped.lastIndexOf(" ");
      return (lastSpace > 120 ? clipped.slice(0, lastSpace) : clipped).trimEnd() + "…";
    }
    return "";
  } catch {
    return "";
  }
}

/**
 * Verify a post has a valid Doc, public cover photo (HTTP 200), and anyone:reader Doc permissions.
 * Grants anyone:reader automatically if missing.
 * @param {Object} post
 * @param {{ token: string, fetchFn?: Function, allowNoPhoto?: boolean }} opts
 */
async function preflightPostForPublish(post, { token, fetchFn = globalThis.fetch, allowNoPhoto = false } = {}) {
  const issues = [];
  if (!post.docId) {
    issues.push("missing valid Google Doc ID/URL");
  }
  if (!allowNoPhoto) {
    if (!post.photo) {
      issues.push("missing Photo cover URL");
    } else {
      try {
        const res = await fetchFn(post.photo, {
          method: "GET",
          redirect: "follow",
          signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
        });
        if (!res.ok) {
          issues.push(`cover Photo URL returned HTTP ${res.status}`);
        }
      } catch (err) {
        issues.push(`cover Photo check failed: ${err.message}`);
      }
    }
  }

  let grantedPublicReader = false;
  if (post.docId && token) {
    try {
      const meta = await googleApiJson(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(post.docId)}?fields=permissions(type,role)`,
        token,
        { fetchFn }
      );
      const hasAnyone = (meta.permissions || []).some((p) => p.type === "anyone");
      if (!hasAnyone) {
        await googleApiJson(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(post.docId)}/permissions`,
          token,
          { method: "POST", body: { type: "anyone", role: "reader" }, fetchFn }
        );
        grantedPublicReader = true;
      }
    } catch (err) {
      issues.push(`Google Doc permission check failed: ${err.message}`);
    }
  }

  return { ok: issues.length === 0, issues, grantedPublicReader };
}

function normalizeUrlKey(raw) {
  return String(raw || "").trim().replace(/\/+$/, "");
}

/**
 * Promote published blog posts via Waymark notify, Site Pulse multi-engine syndication,
 * idempotent Public Social announcement, live SSR/feed checks, and Launch Kit output.
 * @param {Object} [opts]
 * @returns {Promise<Object>}
 */
async function promotePosts(opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const sheetId = opts.sheetId || DEFAULT_BLOG_SHEET_ID;
  const socialSheetId = opts.socialSheetId || DEFAULT_SOCIAL_SHEET_ID;
  const siteOrigin = String(opts.siteOrigin || DEFAULT_SITE_ORIGIN).replace(/\/+$/, "");
  const sitePulseUrl = String(opts.sitePulseUrl || DEFAULT_SITE_PULSE_URL).replace(/\/+$/, "");
  const kitOut = opts.kitOut || DEFAULT_KIT_DIR;
  const token = opts.token || (await getBlogOAuthToken(fetchFn));

  let selected = Array.isArray(opts.posts) ? opts.posts : null;
  if (!selected) {
    const sheetData = await googleApiJson(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/Sheet1!A1:G200`,
      token,
      { fetchFn }
    );
    const allPosts = parseBlogSheetRows(sheetData.values || [], { sheetId, siteOrigin });
    const latest = opts.latest !== undefined ? opts.latest : (opts.selectors && opts.selectors.length ? 0 : 1);
    selected = resolvePostSelection(allPosts, opts.selectors || [], { latest });
  }
  if (!selected.length) {
    throw new Error("No matching blog posts found to promote.");
  }

  const blogIndexUrl = `${siteOrigin}/waymark/public/${encodeURIComponent(sheetId)}`;
  const blogRssUrl = `${blogIndexUrl}/rss.xml`;
  const blogFeedUrl = `${blogIndexUrl}/feed.json`;
  const blogSitemapUrl = `${blogIndexUrl}/sitemap.xml`;
  const postUrls = selected.map((p) => p.canonicalUrl).filter(Boolean);

  // 1. Waymark Public Blog Notify (busts SSR/feed/sitemap cache once for the whole batch)
  let waymarkNotify = { skipped: true };
  if (!opts.noWaymarkNotify) {
    try {
      const nRes = await fetchFn(`${siteOrigin}/waymark/api/public-blog/notify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sheetId }),
        signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      });
      const nBody = await nRes.json().catch(() => ({}));
      waymarkNotify = {
        ok: nRes.ok || nRes.status === 429,
        status: nRes.status,
        rateLimited: nRes.status === 429,
        body: nBody,
      };
    } catch (err) {
      waymarkNotify = { ok: false, status: 0, error: err.message };
    }
  }

  // 2. Multi-Engine Syndication Ping (Site Pulse API with direct broadcastSyndication fallback)
  let syndication = { skipped: true };
  if (!opts.noPing) {
    let usedSitePulse = false;
    try {
      const pRes = await fetchFn(`${sitePulseUrl}/api/syndication/ping`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ postUrls }),
        signal: AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined,
      });
      if (pRes.ok) {
        const pData = await pRes.json();
        if (pData && pData.ok) {
          syndication = { via: "site-pulse", ...pData.report };
          usedSitePulse = true;
        }
      }
    } catch { /* fall back to direct syndication */ }

    if (!usedSitePulse) {
      const blogCfgForKey = loadBlogConfig(opts.configPath);
      const effectiveIndexNowKey = opts.indexNowKey || blogCfgForKey.indexNowKey || process.env.INDEXNOW_KEY || "";
      const direct = await broadcastSyndication({
        siteDomain: new URL(siteOrigin).hostname,
        blogIndexUrl,
        blogRssUrl,
        blogFeedUrl,
        indexNowKey: effectiveIndexNowKey,
        postUrls,
        fetchFn,
      });
      syndication = { via: "direct", ...direct };
    }
  }

  // 3. Fetch excerpts for all selected posts
  const excerpts = new Map();
  for (const p of selected) {
    excerpts.set(p.docId, await fetchDocExcerpt(p.docId, token, fetchFn));
  }

  // 4. Waymark Public Social Announcement (Idempotent by column F Link)
  const socialResult = { skipped: Boolean(opts.noSocial), added: [], alreadyPresent: [] };
  if (!opts.noSocial) {
    const existingSocial = await googleApiJson(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(socialSheetId)}/values/Sheet1!A1:H200`,
      token,
      { fetchFn }
    );
    const existingRows = existingSocial.values || [];
    const headerRow = (existingRows[0] || []).map((h) => String(h || "").trim().toLowerCase());
    const linkCol = Math.max(0, headerRow.indexOf("link") >= 0 ? headerRow.indexOf("link") : 5);
    const existingLinks = new Set(
      existingRows.slice(1).map((r) => normalizeUrlKey(r[linkCol])).filter(Boolean)
    );

    const rowsToAppend = [];
    for (const p of selected) {
      const normUrl = normalizeUrlKey(p.canonicalUrl);
      if (!normUrl || existingLinks.has(normUrl)) {
        socialResult.alreadyPresent.push(p.docId || p.title);
        continue;
      }
      const ann = buildPostSocialAnnouncement(p, excerpts.get(p.docId) || "");
      rowsToAppend.push([ann.postText, ann.author, ann.date, ann.category, ann.mood, ann.link]);
      existingLinks.add(normUrl);
      socialResult.added.push({ docId: p.docId, title: p.title, link: ann.link });
    }

    if (rowsToAppend.length > 0) {
      await googleApiJson(
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(socialSheetId)}/values/Sheet1!A:F:append?valueInputOption=USER_ENTERED`,
        token,
        {
          method: "POST",
          body: { values: rowsToAppend },
          fetchFn,
        }
      );
    }
  }

  // 5. Verify live SSR pages + feed.json + sitemap.xml
  let feedItems = [];
  let sitemapText = "";
  try {
    const fRes = await fetchFn(blogFeedUrl, { signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
    if (fRes.ok) {
      const fJson = await fRes.json();
      feedItems = Array.isArray(fJson.items) ? fJson.items : [];
    }
  } catch { /* ignore */ }
  try {
    const sRes = await fetchFn(blogSitemapUrl, { signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
    if (sRes.ok) sitemapText = await sRes.text();
  } catch { /* ignore */ }

  const verification = [];
  for (const p of selected) {
    let httpStatus = 0;
    let hasOgTitle = false;
    let hasOgImage = false;
    try {
      const res = await fetchFn(p.canonicalUrl, { signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
      httpStatus = res.status;
      const html = await res.text();
      hasOgTitle = /property="og:title"/i.test(html);
      hasOgImage = /property="og:image"/i.test(html);
    } catch { /* leave false */ }
    const inFeed = feedItems.some((item) => String(item.url || "").includes(p.docId));
    const inSitemap = Boolean(p.docId && sitemapText.includes(p.docId));
    verification.push({ docId: p.docId, title: p.title, httpStatus, hasOgTitle, hasOgImage, inFeed, inSitemap });
  }

  // 6. Tier 1 API Cross-Posting (Bluesky, Dev.to, Hashnode) via Vault + idempotent ledger
  let crossPost = { skipped: true };
  if (!opts.noCrosspost) {
    crossPost = await crossPostArticles(selected, {
      token,
      fetchFn,
      vaultClient: opts.vaultClient,
      platforms: opts.platforms,
      force: Boolean(opts.forceCrosspost),
      ledgerPath: opts.ledgerPath,
      excerpts,
      siteOrigin,
      sheetId,
    });
  }

  // 7. Write Launch Kits to disk
  fs.mkdirSync(kitOut, { recursive: true });
  const launchKits = [];
  for (const p of selected) {
    const kit = buildLaunchKit(p, {
      excerpt: excerpts.get(p.docId) || "",
      siteOrigin,
      sheetId,
    });
    const prefix = `${p.date || new Date().toISOString().slice(0, 10)}-${slugify(p.title)}`;
    const mdPath = path.join(kitOut, `${prefix}.md`);
    const jsonPath = path.join(kitOut, `${prefix}.json`);
    fs.writeFileSync(mdPath, formatLaunchKitMarkdown(kit), "utf8");
    fs.writeFileSync(jsonPath, JSON.stringify(kit, null, 2) + "\n", "utf8");
    launchKits.push({ ...kit, mdPath, jsonPath });
  }

  // 8. Sync live cross-posts + community Launch Kit queue into Waymark Content Workbench (best-effort)
  let workbench = { skipped: true };
  const blogCfg = loadBlogConfig(opts.configPath);
  const targetWorkbenchId = opts.workbenchSheetId || blogCfg.workbenchSheetId || "";
  if (!opts.noWorkbench && (targetWorkbenchId || opts.syncWaymarkSheets)) {
    try {
      let wbId = targetWorkbenchId;
      if (!wbId && opts.syncWaymarkSheets) {
        const ensuredWb = await ensureDistributionWorkbench({
          token,
          fetchFn,
          configPath: opts.configPath,
          siteOrigin,
        });
        wbId = ensuredWb.sheetId;
      }
      if (wbId) {
        const ledger = loadPromotionLedger(opts.ledgerPath);
        workbench = await syncDistributionWorkbench({
          token,
          workbenchSheetId: wbId,
          posts: selected,
          ledgerEntries: Object.values(ledger.entries || {}),
          launchKits,
          fetchFn,
          configPath: opts.configPath,
        });
      }
    } catch (err) {
      workbench = { ok: false, error: err.message };
    }
  }

  return {
    ok: true,
    sheetId,
    promotedCount: selected.length,
    waymarkNotify,
    syndication,
    social: socialResult,
    crossPost,
    verification,
    launchKits,
    workbench,
  };
}

/**
 * Staggered backfill of previously published posts missing from Tier 1 promotion ledger.
 * @param {Object} [opts]
 * @returns {Promise<Object>}
 */
async function backfillPosts(opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const sheetId = opts.sheetId || DEFAULT_BLOG_SHEET_ID;
  const siteOrigin = String(opts.siteOrigin || DEFAULT_SITE_ORIGIN).replace(/\/+$/, "");
  const limit = Math.max(1, parseInt(opts.limit || "2", 10) || 2);
  const targetPlatforms = Array.isArray(opts.platforms) && opts.platforms.length > 0 ? opts.platforms : TIER1_PLATFORMS;
  const token = opts.token || (await getBlogOAuthToken(fetchFn));

  const sheetData = await googleApiJson(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/Sheet1!A1:G200`,
    token,
    { fetchFn }
  );
  const allPosts = parseBlogSheetRows(sheetData.values || [], { sheetId, siteOrigin });
  const published = allPosts
    .filter((p) => p.published && p.docId)
    .slice()
    .sort((a, b) => {
      const cmp = String(b.date || "").localeCompare(String(a.date || ""));
      return cmp !== 0 ? cmp : b.sheetRow - a.sheetRow;
    });

  const { configured, unconfigured } = await resolveTier1Credentials({
    vaultClient: opts.vaultClient,
    env: opts.env,
    platforms: targetPlatforms,
  });
  const activePlatforms = targetPlatforms.filter((p) => Boolean(configured[p]));
  const ledger = loadPromotionLedger(opts.ledgerPath);

  const candidates = [];
  for (const p of published) {
    const missingPlatforms = activePlatforms.filter((plat) => !ledger.entries[`${p.docId}:${plat}`]);
    if (missingPlatforms.length > 0) {
      candidates.push({ ...p, missingPlatforms });
    }
    if (candidates.length >= limit) break;
  }

  if (opts.dryRun || candidates.length === 0) {
    return {
      ok: true,
      dryRun: Boolean(opts.dryRun),
      limit,
      activePlatforms,
      unconfigured,
      candidates,
      selectedCount: candidates.length,
      promotion: null,
    };
  }

  const promotion = await promotePosts({
    ...opts,
    posts: candidates,
    platforms: activePlatforms,
    token,
    fetchFn,
    sheetId,
    siteOrigin,
    noSocial: opts.noSocial !== undefined ? opts.noSocial : true,
  });

  return {
    ok: true,
    dryRun: false,
    limit,
    activePlatforms,
    unconfigured,
    candidates,
    selectedCount: candidates.length,
    promotion,
  };
}

/**
 * Preflight and publish draft blog posts, optionally promoting and syncing Knowledge Graph.
 * @param {Object} [opts]
 * @returns {Promise<Object>}
 */
async function publishPosts(opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const sheetId = opts.sheetId || DEFAULT_BLOG_SHEET_ID;
  const siteOrigin = String(opts.siteOrigin || DEFAULT_SITE_ORIGIN).replace(/\/+$/, "");
  const token = opts.token || (await getBlogOAuthToken(fetchFn));

  const sheetData = await googleApiJson(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/Sheet1!A1:G200`,
    token,
    { fetchFn }
  );
  const allPosts = parseBlogSheetRows(sheetData.values || [], { sheetId, siteOrigin });
  const selected = resolvePostSelection(allPosts, opts.selectors || [], {
    allDrafts: Boolean(opts.allDrafts),
  });
  if (!selected.length) {
    throw new Error("No matching draft/target blog posts found to publish.");
  }

  const preflightFailures = [];
  for (const p of selected) {
    const pf = await preflightPostForPublish(p, {
      token,
      fetchFn,
      allowNoPhoto: Boolean(opts.allowNoPhoto),
    });
    if (!pf.ok) {
      preflightFailures.push(`Row ${p.sheetRow} (${p.title || p.docId}): ${pf.issues.join(", ")}`);
    }
  }
  if (preflightFailures.length > 0) {
    throw new Error(`Publish preflight failed:\n  - ${preflightFailures.join("\n  - ")}`);
  }

  const batchData = [];
  for (const p of selected) {
    batchData.push({ range: `Sheet1!F${p.sheetRow}`, values: [["Published"]] });
    p.status = "Published";
    p.published = true;
    if (opts.date) {
      batchData.push({ range: `Sheet1!C${p.sheetRow}`, values: [[opts.date]] });
      p.date = opts.date;
    }
  }

  await googleApiJson(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values:batchUpdate`,
    token,
    {
      method: "POST",
      body: { valueInputOption: "RAW", data: batchData },
      fetchFn,
    }
  );

  let promotion = null;
  if (opts.promote) {
    promotion = await promotePosts({ ...opts, posts: selected, token, fetchFn, sheetId, siteOrigin });
  }

  let graphSynced = false;
  if (!opts.noGraph) {
    const doSync = opts.syncGraphFn || syncGraph;
    await doSync();
    graphSynced = true;
  }

  return {
    ok: true,
    sheetId,
    publishedCount: selected.length,
    posts: selected,
    promotion,
    graphSynced,
  };
}

function readTokenHidden(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      const chunks = [];
      process.stdin.on("data", (c) => chunks.push(c));
      process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8").trim()));
      process.stdin.on("error", reject);
      return;
    }
    process.stdout.write(promptText);
    const stdin = process.stdin;
    const prevRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const onData = (ch) => {
      if (ch === "\r" || ch === "\n" || ch === "\u0004") {
        stdin.setRawMode(Boolean(prevRaw));
        stdin.pause();
        stdin.removeListener("data", onData);
        process.stdout.write("\n");
        resolve(value.trim());
      } else if (ch === "\u0003") {
        stdin.setRawMode(Boolean(prevRaw));
        stdin.pause();
        stdin.removeListener("data", onData);
        process.stdout.write("\n");
        reject(new Error("Cancelled"));
      } else if (ch === "\u007f" || ch === "\b") {
        if (value.length > 0) value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

function parseBlogCliFlags(args) {
  const valueFlags = new Set([
    "--status",
    "--date",
    "--latest",
    "--limit",
    "--kit-out",
    "--sheet-id",
    "--social-sheet-id",
    "--site-origin",
    "--site-pulse-url",
    "--email",
    "--port",
    "--handle",
    "--pub-id",
    "--token",
    "--platform",
  ]);
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const cur = args[i];
    if (valueFlags.has(cur)) {
      flags[cur] = args[i + 1] || "";
      i += 1;
      continue;
    }
    if (cur.startsWith("--")) {
      flags[cur] = true;
      continue;
    }
    positional.push(cur);
  }
  return { positional, flags };
}

function resolveCliSiteOrigin(flags = {}, env = process.env, configPath = undefined) {
  if (flags["--site-origin"]) return String(flags["--site-origin"]).trim().replace(/\/+$/, "");
  if (env && env.SITE_ORIGIN) return String(env.SITE_ORIGIN).trim().replace(/\/+$/, "");
  const cfgOrigin = loadBlogConfig(configPath).siteOrigin;
  if (cfgOrigin) return String(cfgOrigin).trim().replace(/\/+$/, "");
  return DEFAULT_SITE_ORIGIN;
}

/**
 * CLI handler for `clusterctl blog [list|publish|promote]`.
 * @param {string[]} rest
 */
async function handleBlogCommand(rest = []) {
  const sub = rest[0] || "list";
  const { positional, flags } = parseBlogCliFlags(rest.slice(1));
  const asJson = Boolean(flags["--json"]);
  const sheetId = flags["--sheet-id"] || DEFAULT_BLOG_SHEET_ID;
  const socialSheetId = flags["--social-sheet-id"] || DEFAULT_SOCIAL_SHEET_ID;
  const siteOrigin = resolveCliSiteOrigin(flags, process.env);
  const sitePulseUrl = flags["--site-pulse-url"] || DEFAULT_SITE_PULSE_URL;

  if (sub === "list") {
    const token = await getBlogOAuthToken();
    const sheetData = await googleApiJson(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/Sheet1!A1:G200`,
      token
    );
    const filter = String(flags["--status"] || "all").toLowerCase();
    const allPosts = parseBlogSheetRows(sheetData.values || [], { sheetId, siteOrigin });
    const filtered = allPosts.filter((p) => {
      if (filter === "draft") return !p.published;
      if (filter === "published") return p.published;
      return true;
    });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, sheetId, total: filtered.length, posts: filtered }, null, 2));
      return;
    }
    console.log(`Waymark Blog (${sheetId}) — ${filtered.length} post(s) [filter=${filter}]`);
    for (const p of filtered) {
      console.log(
        `  Row ${String(p.sheetRow).padStart(2)} [${p.published ? "Published" : "Draft    "}] ${p.date || "no-date   "} | ${p.title}` +
          (p.photo ? "" : " [NO PHOTO]")
      );
    }
    return;
  }

  if (sub === "publish") {
    const result = await publishPosts({
      selectors: positional,
      allDrafts: Boolean(flags["--all-drafts"]),
      date: flags["--date"] || "",
      promote: Boolean(flags["--promote"]),
      noSocial: Boolean(flags["--no-social"]),
      noPing: Boolean(flags["--no-ping"]),
      noWaymarkNotify: Boolean(flags["--no-waymark-notify"]),
      noGraph: Boolean(flags["--no-graph"]),
      allowNoPhoto: Boolean(flags["--allow-no-photo"]),
      kitOut: flags["--kit-out"] || DEFAULT_KIT_DIR,
      sheetId,
      socialSheetId,
      siteOrigin,
      sitePulseUrl,
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Published ${result.publishedCount} post(s) on sheet ${result.sheetId}:`);
    for (const p of result.posts) {
      console.log(`  - Row ${p.sheetRow}: ${p.title} -> ${p.canonicalUrl}`);
    }
    if (result.promotion) {
      const cp = result.promotion.crossPost || {};
      console.log(
        `Promotion: social added=${result.promotion.social.added.length}, skipped=${result.promotion.social.alreadyPresent.length}` +
          (cp.skipped ? "" : `, crossPost posted=${(cp.posted || []).length}, skipped=${(cp.skipped || []).length}`)
      );
      for (const k of result.promotion.launchKits) {
        console.log(`  Launch kit: ${k.mdPath}`);
      }
    }
    return;
  }

  if (sub === "promote") {
    const latest = flags["--latest"] ? parseInt(flags["--latest"], 10) || 1 : undefined;
    const platforms = flags["--platform"] ? String(flags["--platform"]).split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    const result = await promotePosts({
      selectors: positional,
      latest,
      platforms,
      forceCrosspost: Boolean(flags["--force"]),
      noCrosspost: Boolean(flags["--no-crosspost"]),
      noSocial: Boolean(flags["--no-social"]),
      noPing: Boolean(flags["--no-ping"]),
      noWaymarkNotify: Boolean(flags["--no-waymark-notify"]),
      noWorkbench: Boolean(flags["--no-workbench"]),
      syncWaymarkSheets: true,
      kitOut: flags["--kit-out"] || DEFAULT_KIT_DIR,
      sheetId,
      socialSheetId,
      siteOrigin,
      sitePulseUrl,
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Promoted ${result.promotedCount} post(s):`);
    console.log(`  Waymark notify: ${result.waymarkNotify.skipped ? "skipped" : `HTTP ${result.waymarkNotify.status}`}`);
    console.log(`  Public social:  added=${result.social.added.length}, alreadyPresent=${result.social.alreadyPresent.length}`);
    if (result.crossPost && !result.crossPost.skipped) {
      console.log(
        `  Tier 1 API:     posted=${result.crossPost.posted.length}, skipped=${result.crossPost.skipped.length}, unconfigured=[${result.crossPost.unconfigured.join(", ")}]`
      );
      for (const p of result.crossPost.posted) {
        console.log(`    [${p.platform}] ${p.remoteUrl}`);
      }
      for (const e of result.crossPost.errors) {
        console.log(`    [${e.platform} ERROR] ${e.error}`);
      }
    }
    if (result.workbench && !result.workbench.skipped) {
      console.log(
        `  Content Workbench: ${result.workbench.ok ? `added=${result.workbench.addedCount}, updated=${result.workbench.updatedCount}, skipped=${result.workbench.skippedCount}` : `error=${result.workbench.error}`}`
      );
    }
    for (const v of result.verification) {
      console.log(`  Verified ${v.docId}: HTTP=${v.httpStatus} og:title=${v.hasOgTitle} og:image=${v.hasOgImage} feed=${v.inFeed} sitemap=${v.inSitemap}`);
    }
    for (const k of result.launchKits) {
      console.log(`  Launch kit: ${k.mdPath}`);
    }
    return;
  }

  if (sub === "backfill") {
    const limit = flags["--limit"] ? parseInt(flags["--limit"], 10) || 2 : 2;
    const platforms = flags["--platform"] ? String(flags["--platform"]).split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    const res = await backfillPosts({
      limit,
      platforms,
      dryRun: Boolean(flags["--dry-run"]),
      noSocial: Boolean(flags["--no-social"]) || true,
      noPing: Boolean(flags["--no-ping"]),
      noWaymarkNotify: Boolean(flags["--no-waymark-notify"]),
      noWorkbench: Boolean(flags["--no-workbench"]),
      syncWaymarkSheets: true,
      kitOut: flags["--kit-out"] || DEFAULT_KIT_DIR,
      sheetId,
      socialSheetId,
      siteOrigin,
      sitePulseUrl,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Backfill (${res.dryRun ? "dry-run" : "live"}, limit=${res.limit}): ${res.selectedCount} candidate(s)`);
    for (const c of res.candidates) {
      console.log(`  - Row ${c.sheetRow}: ${c.title} [missing: ${c.missingPlatforms.join(", ")}]`);
    }
    if (res.promotion?.crossPost) {
      console.log(`  Cross-posted=${(res.promotion.crossPost.posted || []).length}, errors=${(res.promotion.crossPost.errors || []).length}`);
    }
    return;
  }

  if (sub === "status") {
    const status = await getTier1Status();
    const cfg = loadBlogConfig();
    let checklistSync = null;
    let indexNowCheck = null;
    if (flags["--sync"]) {
      const token = await getBlogOAuthToken();
      const ensuredCl = await ensureBlogSetupChecklist({ token, siteOrigin });
      await ensureDistributionWorkbench({ token, siteOrigin });
      const key = String(cfg.indexNowKey || process.env.INDEXNOW_KEY || "").trim();
      indexNowCheck = key ? await verifyIndexNowKey({ key, siteOrigin }) : { ok: false };
      checklistSync = await syncSetupChecklistStatus({
        token,
        checklistSheetId: ensuredCl.sheetId,
        tier1Status: status,
        indexNowOk: Boolean(indexNowCheck.ok),
        commentsSheetId: cfg.commentsSheetId || "",
      });
      await syncGraph();
    }
    const updatedCfg = loadBlogConfig();
    const checklistUrl = updatedCfg.checklistSheetId ? waymarkSheetUrl(updatedCfg.checklistSheetId, siteOrigin) : "";
    const workbenchUrl = updatedCfg.workbenchSheetId ? waymarkSheetUrl(updatedCfg.workbenchSheetId, siteOrigin) : "";
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...status, checklistUrl, workbenchUrl, checklistSync, indexNowCheck }, null, 2));
      return;
    }
    console.log("Tier 1 Blog Syndication Status (Waymark Vault / Env):");
    for (const p of TIER1_PLATFORMS) {
      const info = status.platforms[p] || {};
      const stateStr = info.connected ? `connected (${info.source}${info.identity ? `, ${info.identity}` : ""})` : "not configured";
      console.log(`  - ${p.padEnd(9)}: ${stateStr} | posted=${info.postedCount || 0}`);
    }
    if (checklistUrl) console.log(`  Setup Checklist:   ${checklistUrl}`);
    if (workbenchUrl) console.log(`  Content Workbench: ${workbenchUrl}`);
    if (checklistSync) console.log(`  Checklist Synced:  ${checklistSync.doneCount}/${checklistSync.totalCount} done`);
    return;
  }

  if (sub === "connect") {
    const platform = String(positional[0] || flags["--platform"] || "").trim().toLowerCase();
    if (!TIER1_PLATFORMS.includes(platform)) {
      throw new Error("Usage: clusterctl blog connect <bluesky|devto|hashnode> [--handle <h>] [--pub-id <id>] [--token <t>]");
    }
    let handle = flags["--handle"] || "";
    if (platform === "bluesky" && !handle) {
      handle = await readTokenHidden("Enter Bluesky handle (e.g. swiftirons.bsky.social): ");
    }
    let tokenVal = flags["--token"] || "";
    if (!tokenVal) {
      tokenVal = await readTokenHidden(`Enter ${platform} API key / App Password (hidden): `);
    }
    const out = await connectTier1Platform({
      platform,
      handle,
      token: tokenVal,
      publicationId: flags["--pub-id"] || "",
    });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...out }, null, 2));
      return;
    }
    console.log(`Connected ${out.platform} and encrypted in Waymark Vault:`, JSON.stringify(out.verified));
    return;
  }

  if (sub === "onboard") {
    const argTarget = String(positional[0] || "all").trim().toLowerCase();
    const platforms =
      argTarget === "all"
        ? TIER1_PLATFORMS
        : argTarget
            .split(",")
            .map((s) => s.trim())
            .filter((s) => TIER1_PLATFORMS.includes(s));
    if (!platforms.length) {
      throw new Error("Usage: clusterctl blog onboard [bluesky|devto|hashnode|all] [--email blog@example.com] [--port N] [--no-browser]");
    }
    const email = flags["--email"] || process.env.BLOG_EMAIL || "blog@example.com";
    const port = flags["--port"] ? parseInt(flags["--port"], 10) : 4388;
    const openBrowser = !flags["--no-browser"];
    await startBlogOnboarding({
      email,
      platforms,
      port,
      openBrowser,
      promoteFn: promotePosts,
      getTokenFn: getBlogOAuthToken,
      siteOrigin,
    });
    if (flags["--no-browser"]) return;
    // Keep server alive until SIGINT/SIGTERM while user completes onboarding in Chrome
    await new Promise(() => {});
    return;
  }

  throw new Error(`Unknown blog subcommand '${sub}' (expected list|publish|promote|backfill|status|connect|onboard)`);
}

module.exports = {
  DEFAULT_BLOG_SHEET_ID,
  DEFAULT_SOCIAL_SHEET_ID,
  DEFAULT_SITE_ORIGIN,
  DEFAULT_SITE_PULSE_URL,
  DEFAULT_KIT_DIR,
  resolveCliSiteOrigin,
  extractDocId,
  isPublishedStatus,
  slugify,
  canonicalPostUrl,
  parseBlogSheetRows,
  resolvePostSelection,
  buildPostSocialAnnouncement,
  buildLaunchKit,
  formatLaunchKitMarkdown,
  hasSitePulseSyndication,
  getBlogOAuthToken,
  fetchDocExcerpt,
  preflightPostForPublish,
  promotePosts,
  backfillPosts,
  publishPosts,
  handleBlogCommand,
};
