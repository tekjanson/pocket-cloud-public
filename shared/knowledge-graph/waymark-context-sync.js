"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { CRITICAL_PLUG_IDS } = require("./schema");
const { filterStateForExport } = require("./exporters");

const DEFAULT_FOLDER_NAME = "Pocket Cloud — Shared AI Context";
const DEFAULT_STATE_PATH = path.join(os.homedir(), ".cluster", "gemini-context-sync.json");
const DEFAULT_OAUTH_TOKEN_PATH = path.join(os.homedir(), ".config", "gcloud", "waymark-oauth-token.json");
let getEndpoint = () => "";
let loadSiteConfig = () => ({});
try {
  ({ getEndpoint, loadSiteConfig } = require("../app-kit/site-config"));
} catch {
  // Clean-room fallback when site-config is absent
}
const DEFAULT_SITE_ORIGIN =
  process.env.SITE_ORIGIN || getEndpoint("siteOrigin") || "https://example.com";
const PRIMARY_LINKER_SHEET_ID = "15qiuKwxUlVXap2zdursSpn8tIShl84vbB0eAFXFAL0w";

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const SHEETS_BASE_URL = "https://sheets.googleapis.com/v4/spreadsheets";

const MAX_DOC_BYTES = 30 * 1024;
const MAX_CELL_CHARS = 450;

const HUB_HEADERS = Object.freeze([
  "Name",
  "Description",
  "Link",
  "Type",
  "Tags",
  "Icon",
  "Relation",
  "Target",
  "Synthesis",
]);

const INDEX_HEADERS = Object.freeze([
  "Title",
  "Category",
  "Content",
  "Tags",
  "Author",
  "Updated",
  "Status",
  "Source",
]);

const INBOX_HEADERS = Object.freeze([
  "Task",
  "Description",
  "Stage",
  "Project",
  "Assignee",
  "Priority",
  "Due",
  "Label",
  "Note",
  "Reported By",
]);

const SHEET_DEFS = Object.freeze({
  hub: {
    key: "hub",
    title: "Pocket Cloud — AI Context Hub",
    template: "linker",
    headers: HUB_HEADERS,
  },
  index: {
    key: "index",
    title: "Pocket Cloud — Projects & Architecture Index",
    template: "knowledge",
    headers: INDEX_HEADERS,
  },
  inbox: {
    key: "inbox",
    title: "Pocket Cloud — Brainstorm Inbox",
    template: "kanban",
    headers: INBOX_HEADERS,
  },
});

const DOC_DEFS = Object.freeze([
  { key: "doc00", slug: "00-readme-gemini-self-config", title: "00 — README: Gemini Self-Configuration Guide" },
  { key: "doc01", slug: "01-executive-brief", title: "01 — Pocket Cloud Executive Brief & Cluster Topology" },
  { key: "doc02", slug: "02-projects-codebase-map", title: "02 — Projects & Codebase Map" },
  { key: "doc03", slug: "03-active-roadmaps-momentum", title: "03 — Active Roadmaps, Workboards & Momentum" },
  { key: "doc04", slug: "04-smart-home-media-topology", title: "04 — Smart Home, Hardware & Media Topology" },
  { key: "doc05", slug: "05-waymark-gemini-guide", title: "05 — Waymark Ecosystem & Gemini Collaboration Guide" },
]);

const DOC_DEF_BY_KEY = Object.freeze(Object.fromEntries(DOC_DEFS.map((d) => [d.key, d])));

const CANONICAL_WAYMARK_SHEETS = Object.freeze([
  {
    name: "Pocket Cloud Mental Palace",
    sheetId: "1NE87WS5_Ye_y7CR0UIhKIAZlxrnKEjYxgaDQoZGOsRI",
    type: "waymark",
    tags: "memory,knowledge,palace,polly",
    relation: "stores memories for",
    target: "Pocket Cloud Cluster",
    synthesis: "Persistent Waymark knowledge base capturing Polly decisions, preferences, and project outcomes.",
    description: "Waymark knowledge sheet storing non-sensitive Pocket Cloud memories and project highlights.",
  },
  {
    name: "Blink the End — Bug & Polish Workboard",
    sheetId: "1PheyJMYOnCxNjmOZn56nnnAuHj3eAqYQNLve7HMMr3M",
    type: "waymark",
    tags: "game,kanban,blink-the-end,roadmap",
    relation: "tracks work for",
    target: "blink-the-end",
    synthesis: "Active kanban polish and bug workboard for the Blink the End roguelite.",
    description: "Kanban workboard tracking bugs, features, and polish items for Blink the End.",
  },
  {
    name: "Pocket Cloud Video Content Workbench",
    sheetId: "1LEMeVsdVgEVbxixyibCsGzN8Sjex8aPI7rMdVM7bL6A",
    type: "waymark",
    tags: "video-studio,content,youtube,workbench",
    relation: "tracks content for",
    target: "video-studio",
    synthesis: "Editorial and YouTube distribution workbench synced from Video Studio.",
    description: "Content workbench tracking Video Studio productions and publishing status.",
  },
  {
    name: "Waymark upgrades 11/7/26",
    sheetId: "1vR-kVS-DoEi9zpmD8qhabxiw-n2H24LqAseU34dNcXc",
    type: "waymark",
    tags: "waymark,roadmap,upgrades",
    relation: "plans upgrades for",
    target: "waymark",
    synthesis: "Feature and UX upgrade tracker for Waymark itself.",
    description: "Active upgrade roadmap for Waymark templates, sync, and agent integration.",
  },
  {
    name: "Kids AI & Pocket Cloud Project Ideas",
    sheetId: "1WQhKeXclx-473jmOPbc_oFGS0LnrGVFnKkIAyKaLRU4",
    type: "waymark",
    tags: "ideas,brainstorm,projects",
    relation: "feeds ideas into",
    target: "Pocket Cloud — Brainstorm Inbox",
    synthesis: "Longer-horizon project concepts connecting AI, games, and Pocket Cloud.",
    description: "Project idea backlog spanning family AI projects and Pocket Cloud experiments.",
  },
  {
    name: "waymark knowledge",
    sheetId: "1JuuomUbA0zsk639EEzeIlaWN-elI1h64Toskx0cNTls",
    type: "waymark",
    tags: "waymark,knowledge,architecture",
    relation: "documents",
    target: "waymark",
    synthesis: "Core Waymark architecture notes and template mental-model documentation.",
    description: "Knowledge base sheet documenting Waymark patterns and workflows.",
  },
]);

const DEFAULT_SIBLING_REPOS = Object.freeze([
  "Waymark",
  "blink-the-end",
  "pocket-cloud-civic-voice",
  "Swift-Irons",
]);

// Denylist for titles, labels, sheets, and memories that must never enter Gemini context
const SENSITIVE_DENYLIST_RE = /\b(vault|password|secret|token|oauth|contacts?|rsvp|credential|calorie|ledger-contact|nursery|medical|ssn|bank|api[_ -]?key|private[_ -]?key|password manager)\b|\.env\b/i;

// Excluded node types (personal identity graphs and raw people records)
const EXCLUDED_NODE_TYPES = new Set(["person", "identity", "contact"]);

// Forbidden exact sheet titles / identifiers for fail-closed post-audit check
const FORBIDDEN_BUNDLE_LITERALS = Object.freeze([
  "my password manager",
  "pocket cloud vault",
  ".waymark-ledger-contact",
  "waymark-oauth-token",
  "youtube-upload-oauth",
  "play-service-account",
  "vault.key",
  "cluster-keystore",
]);

// Construct secret-redaction regexes dynamically so static secret scanners do not trigger on literals
function buildSecretPatterns() {
  return [
    { name: "google_api_key", re: new RegExp(["AI", "za"].join("") + "[0-9A-Za-z_\\-]{20,}", "g") },
    { name: "github_pat", re: new RegExp(["gh", "p_"].join("") + "[0-9A-Za-z]{20,}", "g") },
    { name: "github_fine_pat", re: new RegExp(["github", "_pat_"].join("") + "[0-9A-Za-z_]{20,}", "g") },
    { name: "google_oauth_access", re: new RegExp(["ya", "29\\."].join("") + "[0-9A-Za-z_\\-\\.]{16,}", "g") },
    { name: "openai_like_key", re: new RegExp("\\b" + ["sk", "-"].join("") + "[0-9A-Za-z_\\-]{20,}\\b", "g") },
    {
      name: "private_key_block",
      re: new RegExp("-----" + ["BEGIN ", "(?:[A-Z0-9 ]+ )?PRIVATE KEY"].join("") + "-----[\\s\\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----", "g"),
    },
    { name: "bearer_token", re: new RegExp("\\b" + ["Bea", "rer"].join("") + "\\s+[A-Za-z0-9._\\-]{20,}", "g") },
  ];
}

const SECRET_PATTERNS = buildSecretPatterns();
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function getExtraRedactionPatterns() {
  const out = [];
  const cfg = loadSiteConfig() || {};
  const list = Array.isArray(cfg.redactionPatterns) ? cfg.redactionPatterns : [];
  for (const item of list) {
    if (!item || !item.pattern) continue;
    try {
      out.push({
        re: new RegExp(item.pattern, item.flags || "gi"),
        replacement: item.replacement || "[REDACTED]",
      });
    } catch {
      // Ignore malformed runtime regex
    }
  }
  return out;
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str == null ? "" : str), "utf8").digest("hex");
}

function escapeHtml(raw) {
  return String(raw == null ? "" : raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function truncateChars(str, maxChars) {
  const clean = String(str == null ? "" : str).replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, maxChars);
  return clean.slice(0, maxChars - 3).trimEnd() + "...";
}

function scrubPiiText(raw) {
  let out = String(raw == null ? "" : raw);
  out = out.replace(EMAIL_RE, "[email]");
  for (const pat of getExtraRedactionPatterns()) {
    pat.re.lastIndex = 0;
    out = out.replace(pat.re, pat.replacement);
  }
  return out;
}

function redactSecretsInText(raw) {
  let out = String(raw == null ? "" : raw);
  let redactions = 0;
  for (const { re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, () => {
      redactions += 1;
      return "[REDACTED_SECRET]";
    });
  }
  return { text: out, redactions };
}

function isSensitiveLabelOrText(str) {
  if (!str) return false;
  return SENSITIVE_DENYLIST_RE.test(String(str));
}

function waymarkSheetUrl(sheetId, siteOrigin = DEFAULT_SITE_ORIGIN) {
  if (!sheetId) return "";
  return `${String(siteOrigin || DEFAULT_SITE_ORIGIN).replace(/\/+$/, "")}/waymark/#/sheet/${encodeURIComponent(sheetId)}`;
}

function googleSheetUrl(sheetId) {
  if (!sheetId) return "";
  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/edit`;
}

function googleDocUrl(fileId) {
  if (!fileId) return "";
  return `https://docs.google.com/document/d/${encodeURIComponent(fileId)}/edit`;
}

function googleFolderUrl(folderId) {
  if (!folderId) return "";
  return `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
}

function loadSyncState(statePath = DEFAULT_STATE_PATH) {
  try {
    if (!statePath || !fs.existsSync(statePath)) return { folderId: null, folderName: DEFAULT_FOLDER_NAME, sheets: {}, docs: {} };
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return {
      folderId: parsed.folderId || null,
      folderName: parsed.folderName || DEFAULT_FOLDER_NAME,
      folderUrl: parsed.folderUrl || null,
      syncedAt: parsed.syncedAt || null,
      gitHead: parsed.gitHead || null,
      sheets: parsed.sheets && typeof parsed.sheets === "object" ? parsed.sheets : {},
      docs: parsed.docs && typeof parsed.docs === "object" ? parsed.docs : {},
    };
  } catch {
    return { folderId: null, folderName: DEFAULT_FOLDER_NAME, sheets: {}, docs: {} };
  }
}

function saveSyncState(state, statePath = DEFAULT_STATE_PATH) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  const tmp = `${statePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, statePath);
  try {
    fs.chmodSync(statePath, 0o600);
  } catch {}
  return state;
}

function getExcludedContextDocIds(statePath = DEFAULT_STATE_PATH) {
  const state = loadSyncState(statePath);
  const docFileIds = new Set();
  const docTitles = new Set(DOC_DEFS.map((d) => d.title.toLowerCase()));
  for (const entry of Object.values(state.docs || {})) {
    if (entry && entry.fileId) docFileIds.add(String(entry.fileId));
    if (entry && entry.title) docTitles.add(String(entry.title).toLowerCase());
  }
  return {
    folderId: state.folderId || null,
    folderName: state.folderName || DEFAULT_FOLDER_NAME,
    docFileIds,
    docTitles,
  };
}

function safeGit(repoDir, args) {
  try {
    if (!repoDir || !fs.existsSync(path.join(repoDir, ".git"))) return "";
    return execFileSync("git", ["-C", repoDir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
  } catch {
    return "";
  }
}

function collectSiblingRepoSummaries(repoDir, siblingRepos) {
  const candidates = Array.isArray(siblingRepos)
    ? siblingRepos
    : (() => {
        if (!repoDir) return [];
        const parentDir = path.dirname(path.resolve(repoDir));
        return DEFAULT_SIBLING_REPOS.map((name) => path.join(parentDir, name)).filter((d) =>
          fs.existsSync(path.join(d, ".git"))
        );
      })();

  const results = [];
  for (const raw of candidates) {
    if (typeof raw === "object" && raw !== null && raw.name) {
      results.push({
        name: String(raw.name),
        branch: raw.branch || "main",
        head: raw.head || "unknown",
        version: raw.version || "",
        description: truncateChars(scrubPiiText(raw.description || ""), 200),
        topDirs: Array.isArray(raw.topDirs) ? raw.topDirs.slice(0, 10) : [],
        recentCommits: Array.isArray(raw.recentCommits) ? raw.recentCommits.slice(0, 5) : [],
      });
      continue;
    }
    const dir = String(raw || "");
    if (!dir || !fs.existsSync(dir)) continue;
    const name = path.basename(dir);
    let pkg = {};
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      } catch {}
    }
    const branch = safeGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]) || "main";
    const head = safeGit(dir, ["rev-parse", "--short", "HEAD"]) || "unknown";
    const logRaw = safeGit(dir, ["log", "-n", "5", "--pretty=format:%h %s"]);
    const recentCommits = logRaw
      ? logRaw
          .split("\n")
          .map((l) => scrubPiiText(truncateChars(l, 120)))
          .filter((l) => l && !isSensitiveLabelOrText(l))
      : [];
    let topDirs = [];
    try {
      topDirs = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "dist" && e.name !== "build")
        .map((e) => e.name)
        .sort()
        .slice(0, 12);
    } catch {}
    results.push({
      name,
      branch,
      head,
      version: pkg.version || "",
      description: truncateChars(scrubPiiText(pkg.description || `${name} repository`), 200),
      topDirs,
      recentCommits,
    });
  }
  return results;
}

function aggregateCodeGraphByOwner(codeStore) {
  const byOwner = new Map();
  let stats = { fileCount: 0, symbolCount: 0, bridgeCount: 0, bridgeCountsByKind: {}, gitHead: null };
  if (!codeStore || typeof codeStore.getStats !== "function") {
    return { stats, byOwner };
  }
  try {
    stats = codeStore.getStats() || stats;
    if (!stats.exists || !stats.fileCount) return { stats, byOwner };

    const files = codeStore.listFiles({ limit: 5000 }) || [];
    for (const f of files) {
      const owner = f.ownerNodeId || "repo:root";
      if (!byOwner.has(owner)) {
        byOwner.set(owner, {
          fileCount: 0,
          symbolCount: 0,
          bridgeCount: 0,
          byKind: {},
          entrypoints: [],
          contracts: [],
        });
      }
      const entry = byOwner.get(owner);
      entry.fileCount += 1;
      entry.symbolCount += Number(f.symbolCount || 0);
      entry.bridgeCount += Number(f.bridgeCount || 0);
      const base = path.basename(f.filePath || "");
      if (
        (base === "server.js" || base === "index.js" || base === "app.js" || base === "main.py") &&
        entry.entrypoints.length < 4 &&
        !entry.entrypoints.includes(f.filePath)
      ) {
        entry.entrypoints.push(f.filePath);
      }
    }

    const bridges = codeStore.listBridges({ limit: 4000 }) || [];
    for (const b of bridges) {
      for (const owner of [b.fromOwner, b.toOwner]) {
        if (!owner) continue;
        if (!byOwner.has(owner)) {
          byOwner.set(owner, { fileCount: 0, symbolCount: 0, bridgeCount: 0, byKind: {}, entrypoints: [], contracts: [] });
        }
        const entry = byOwner.get(owner);
        const kind = b.bridgeKind || "other";
        entry.byKind[kind] = (entry.byKind[kind] || 0) + 1;
        const key = String(b.contractKey || "").trim();
        if (
          key &&
          (kind === "route-bridge" || kind === "mqtt-bridge" || kind === "schema-bridge") &&
          !isSensitiveLabelOrText(key) &&
          entry.contracts.length < 8 &&
          !entry.contracts.includes(key)
        ) {
          entry.contracts.push(truncateChars(key, 64));
        }
      }
    }
  } catch {}
  return { stats, byOwner };
}

function renderMarkdownSectionsToHtml(title, subtitle, sections) {
  const parts = [
    "<!doctype html>",
    "<html>",
    "<head>",
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    "</head>",
    "<body>",
    `<h1>${escapeHtml(title)}</h1>`,
    subtitle ? `<p><em>${escapeHtml(subtitle)}</em></p>` : "",
  ];
  for (const sec of sections) {
    if (!sec) continue;
    parts.push(`<h2>${escapeHtml(sec.heading)}</h2>`);
    for (const block of sec.blocks || []) {
      if (block.type === "p" && block.text) {
        parts.push(`<p>${escapeHtml(block.text)}</p>`);
      } else if (block.type === "pre" && block.text) {
        parts.push(`<pre>${escapeHtml(block.text)}</pre>`);
      } else if (block.type === "ul" && Array.isArray(block.items) && block.items.length) {
        parts.push("<ul>");
        for (const item of block.items) {
          parts.push(`<li>${escapeHtml(item)}</li>`);
        }
        parts.push("</ul>");
      } else if (block.type === "table" && Array.isArray(block.headers) && Array.isArray(block.rows) && block.rows.length) {
        parts.push('<table border="1" cellpadding="4" cellspacing="0"><thead><tr>');
        for (const h of block.headers) parts.push(`<th>${escapeHtml(h)}</th>`);
        parts.push("</tr></thead><tbody>");
        for (const r of block.rows) {
          parts.push("<tr>");
          for (const c of r) parts.push(`<td>${escapeHtml(c)}</td>`);
          parts.push("</tr>");
        }
        parts.push("</tbody></table>");
      }
    }
  }
  parts.push("</body></html>");
  return parts.filter(Boolean).join("\n") + "\n";
}

function renderMarkdownSectionsToMd(title, subtitle, sections) {
  const lines = [`# ${title}`];
  if (subtitle) lines.push("", `_${subtitle}_`);
  for (const sec of sections) {
    if (!sec) continue;
    lines.push("", `## ${sec.heading}`);
    for (const block of sec.blocks || []) {
      if (block.type === "p" && block.text) {
        lines.push("", block.text);
      } else if (block.type === "pre" && block.text) {
        lines.push("", "```text", block.text, "```");
      } else if (block.type === "ul" && Array.isArray(block.items) && block.items.length) {
        lines.push("");
        for (const item of block.items) lines.push(`- ${item}`);
      } else if (block.type === "table" && Array.isArray(block.headers) && Array.isArray(block.rows) && block.rows.length) {
        lines.push("");
        lines.push(`| ${block.headers.map((h) => String(h).replace(/\|/g, "\\|")).join(" | ")} |`);
        lines.push(`| ${block.headers.map(() => "---").join(" | ")} |`);
        for (const r of block.rows) {
          lines.push(`| ${r.map((c) => String(c == null ? "" : c).replace(/\|/g, "\\|")).join(" | ")} |`);
        }
      }
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}

function buildBoundedDoc({ key, slug, title, subtitle, sections, maxBytes = MAX_DOC_BYTES }) {
  const working = sections.map((s) => ({
    heading: s.heading,
    blocks: (s.blocks || []).map((b) => ({
      ...b,
      items: Array.isArray(b.items) ? [...b.items] : undefined,
      rows: Array.isArray(b.rows) ? b.rows.map((r) => [...r]) : undefined,
    })),
  }));

  let html = renderMarkdownSectionsToHtml(title, subtitle, working);
  let md = renderMarkdownSectionsToMd(title, subtitle, working);
  let truncated = false;

  // Iteratively trim longest list/table tails until both HTML and MD fit cleanly under maxBytes
  let guard = 0;
  while (Buffer.byteLength(html, "utf8") > maxBytes && guard < 200) {
    guard += 1;
    let trimmed = false;
    for (let i = working.length - 1; i >= 0 && !trimmed; i--) {
      const blocks = working[i].blocks;
      for (let j = blocks.length - 1; j >= 0 && !trimmed; j--) {
        const b = blocks[j];
        if (b.type === "ul" && b.items && b.items.length > 3) {
          b.items.splice(Math.max(3, Math.floor(b.items.length * 0.75)));
          trimmed = true;
          truncated = true;
        } else if (b.type === "table" && b.rows && b.rows.length > 3) {
          b.rows.splice(Math.max(3, Math.floor(b.rows.length * 0.75)));
          trimmed = true;
          truncated = true;
        }
      }
    }
    if (!trimmed) break;
    html = renderMarkdownSectionsToHtml(title, subtitle, working);
    md = renderMarkdownSectionsToMd(title, subtitle, working);
  }

  return {
    key,
    slug,
    title,
    html,
    markdown: md,
    bytes: Buffer.byteLength(html, "utf8"),
    truncated,
    sha256: sha256Hex(html),
  };
}

function buildInboxSeedRow(snapshotDate) {
  return [
    "Review first Gemini brainstorming session",
    "Drop new ideas from the Google Gemini app into this sheet (Stage: Backlog, Reported By: Gemini Brainstorm) so Polly ingests them on the next clusterctl graph sync.",
    "Backlog",
    "Pocket Cloud",
    "Polly",
    "Low",
    "",
    "gemini-sync",
    `Initialized from Waymark Context Sync (${snapshotDate}). Never overwritten by sync.`,
    "Gemini Brainstorm",
  ];
}

function compileContextBundle({
  store,
  codeStore = null,
  catalog = null,
  repoDir = null,
  privacyMax = "private",
  siblingRepos = null,
  knownIds = {},
  siteOrigin = DEFAULT_SITE_ORIGIN,
} = {}) {
  if (!store || !store.state) throw new Error("compileContextBundle requires a loaded KnowledgeGraphStore");

  const resolvedPrivacy = privacyMax === "vault" ? "private" : privacyMax;
  const filtered = filterStateForExport(store.state, { privacyMax: resolvedPrivacy });

  // Strip personal identity/people nodes and anything matching sensitive denylist
  const safeNodes = [];
  const safeNodeIds = new Set();
  for (const n of filtered.nodes) {
    if (!n || EXCLUDED_NODE_TYPES.has(n.type)) continue;
    if (n.privacyScope === "vault") continue;
    if (isSensitiveLabelOrText(n.label) || isSensitiveLabelOrText(n.id)) continue;
    if (n.type === "waymark_sheet" && /ledger-contact|calorie|password|vault/i.test(String(n.label || ""))) continue;
    if (n.type === "memory" && isSensitiveLabelOrText(n.attrs && n.attrs.content)) continue;
    if (n.type === "call_session" && isSensitiveLabelOrText(n.attrs && n.attrs.summary)) continue;
    safeNodes.push(n);
    safeNodeIds.add(n.id);
  }
  const safeEdges = filtered.edges.filter((e) => e && safeNodeIds.has(e.from) && safeNodeIds.has(e.to));

  const byType = new Map();
  for (const n of safeNodes) {
    if (!byType.has(n.type)) byType.set(n.type, []);
    byType.get(n.type).push(n);
  }
  const nodesOf = (t) => (byType.get(t) || []).slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));

  const resolvedRepoDir = repoDir || path.resolve(__dirname, "..", "..");
  const gitBranch =
    (store.state.meta && store.state.meta.gitBranch) ||
    safeGit(resolvedRepoDir, ["rev-parse", "--abbrev-ref", "HEAD"]) ||
    "main";
  const gitHead =
    (store.state.meta && store.state.meta.gitHead) ||
    safeGit(resolvedRepoDir, ["rev-parse", "--short", "HEAD"]) ||
    "unknown";
  const snapshotDate = String(store.state.syncedAt || store.state.updatedAt || "1970-01-01").slice(0, 10);
  const subtitle = `Snapshot ${snapshotDate} | branch ${gitBranch} @ ${gitHead} | privacyMax=${resolvedPrivacy}`;

  const rawLog = safeGit(resolvedRepoDir, ["log", "-n", "20", "--pretty=format:%h %ad %s", "--date=short"]);
  const recentCommits = rawLog
    ? rawLog
        .split("\n")
        .map((l) => scrubPiiText(truncateChars(l, 140)))
        .filter((l) => l && !isSensitiveLabelOrText(l))
    : [];

  let resolvedCatalog = catalog;
  if (!resolvedCatalog) {
    try {
      const catPath = path.join(resolvedRepoDir, "apps", "catalog.json");
      if (fs.existsSync(catPath)) resolvedCatalog = JSON.parse(fs.readFileSync(catPath, "utf8"));
    } catch {}
  }
  const catalogApps = (resolvedCatalog && resolvedCatalog.apps) || {};
  const { stats: codeStats, byOwner: codeByOwner } = aggregateCodeGraphByOwner(codeStore);
  const siblings = collectSiblingRepoSummaries(resolvedRepoDir, siblingRepos);

  // Precompute shared_lib blast radius via USES_LIB edges
  const libDependents = new Map();
  for (const e of safeEdges) {
    if (e.type === "USES_LIB" && e.to.startsWith("shared_lib:")) {
      if (!libDependents.has(e.to)) libDependents.set(e.to, []);
      libDependents.get(e.to).push(e.from.replace(/^app:/, ""));
    }
  }
  for (const list of libDependents.values()) list.sort();

  const hosts = nodesOf("host");
  const singletons = nodesOf("singleton");
  const apps = nodesOf("app");
  const sharedLibs = nodesOf("shared_lib");
  const floors = nodesOf("floor");
  const rooms = nodesOf("room");
  const devices = nodesOf("device");
  const integrations = nodesOf("integration");
  const mediaTargets = nodesOf("media_target");
  const mediaProviders = nodesOf("media_provider");
  const waymarkSheets = nodesOf("waymark_sheet");
  const memories = nodesOf("memory");
  const callSessions = nodesOf("call_session");
  const videos = nodesOf("video");
  const aiAgents = nodesOf("ai_agent");

  const folderId = knownIds.folderId || null;
  const knownSheets = knownIds.sheets || {};
  const knownDocs = knownIds.docs || {};

  // ---------- Doc 01: Executive Brief & Cluster Topology ----------
  const hostRows = hosts.map((h) => [
    h.label || h.id.replace(/^host:/, ""),
    (h.attrs && h.attrs.kind) || (h.attrs && h.attrs.platform) || "node",
    Array.isArray(h.attrs && h.attrs.roles) ? h.attrs.roles.join(", ") : "",
    h.attrs && h.attrs.online ? "online" : "offline",
    truncateChars((h.attrs && (h.attrs.lanIp || h.attrs.tailscaleIp)) || "", 32),
  ]);

  const singletonRows = singletons.map((s) => [
    s.label || s.id.replace(/^singleton:/, ""),
    String((s.attrs && s.attrs.activeHost) || "unknown"),
    String((s.attrs && s.attrs.port) || ""),
    truncateChars((s.attrs && s.attrs.description) || "", 100),
  ]);

  const doc01 = buildBoundedDoc({
    ...DOC_DEF_BY_KEY.doc01,
    subtitle,
    sections: [
      {
        heading: "1. Executive Overview",
        blocks: [
          {
            type: "p",
            text:
              "Pocket Cloud is a self-hosted, heterogeneous compute cluster built on unrooted Android phones (Termux + runit + ClusterBridge), Linux workstations, and macOS hosts connected via Tailscale and LAN. Polly (Polly Pocket Cloud) serves as the AI assistant across Pocket Call, Even G2 smart glasses, and cluster web apps.",
          },
          {
            type: "ul",
            items: [
              `Safe Knowledge Graph scope: ${safeNodes.length} nodes, ${safeEdges.length} edges (vault/people/identity excluded).`,
              `Fleet: ${hosts.length} hosts (${hosts.filter((h) => h.attrs && h.attrs.online).length} online), ${singletons.length} active-standby singletons.`,
              `Software catalog: ${Object.keys(catalogApps).length || apps.length} apps, ${sharedLibs.length} shared libs, ${siblings.length} sibling git repos.`,
              `Code graph: ${codeStats.fileCount || 0} files, ${codeStats.symbolCount || 0} symbols, ${codeStats.bridgeCount || 0} contract bridges.`,
              `Smart home & media: ${floors.length} floors, ${rooms.length} rooms, ${devices.length} devices, ${mediaTargets.length} media targets.`,
            ],
          },
        ],
      },
      {
        heading: "2. Cluster Hosts",
        blocks: [
          { type: "table", headers: ["Host", "Type", "Roles", "State", "LAN/TS"], rows: hostRows },
        ],
      },
      {
        heading: "3. Active-Standby Singletons",
        blocks: [
          { type: "table", headers: ["Singleton", "Active Host", "Port", "Role"], rows: singletonRows },
        ],
      },
      {
        heading: "4. Core Architectural Laws",
        blocks: [
          {
            type: "ul",
            items: [
              "Backend foundation: zero-dep shared/app-kit for sendJson (headers + gzip), readJsonBody, stripBasePath, and static /shared-ui/* serving.",
              "Frontend foundation: shared/ui-kit (tokens.css + dom.js with esc()/el()/copyTextToClipboard()), zero inline styles or unlabelled form controls.",
              "Waymark-first template reuse: store operational checklists, trackers, roadmaps, and knowledge bases in native Waymark Google Sheets.",
              "Knowledge Graph first: check KG primary-linker and neighbors before creating duplicate sheets or reasoning about blast radius.",
              "CAD Studio mandatory: all 3D-printable enclosures/mounts use apps/cad-studio (build123d + print_kit + cad-print-check.js).",
              "Video Studio 2.5D engine: articulated SVG/WebGL2 character rigs, physics fluidity scoring, and voice-locked narration.",
              "Dual-AI workflow: Gemini brainstorms with this Drive context bundle and drops ideas into Brainstorm Inbox; Antigravity/Polly executes against the live repo.",
            ],
          },
        ],
      },
      {
        heading: "5. Recent Commits (Main Repo)",
        blocks: [{ type: "ul", items: recentCommits.length ? recentCommits : ["No git commits available in offline snapshot."] }],
      },
    ],
  });

  // ---------- Doc 02: Projects & Codebase Map ----------
  const appNames = Array.from(
    new Set([
      ...Object.keys(catalogApps),
      ...apps.map((a) => a.id.replace(/^app:/, "")),
    ])
  )
    .filter((name) => name && !isSensitiveLabelOrText(name))
    .sort();

  const appTableRows = appNames.map((name) => {
    const spec = catalogApps[name] || {};
    const node = store.getNode(`app:${name}`);
    const attrs = (node && node.attrs) || {};
    const code = codeByOwner.get(`app:${name}`) || { fileCount: 0, symbolCount: 0, bridgeCount: 0 };
    return [
      name,
      String(spec.version || attrs.version || ""),
      String(spec.port || attrs.port || ""),
      String(attrs.primaryHost || spec.defaultNode || spec.defaultRole || ""),
      Array.isArray(spec.sharedLibs) ? spec.sharedLibs.join(", ") : "",
      `${code.fileCount}f / ${code.symbolCount}s / ${code.bridgeCount}b`,
    ];
  });

  const appDetailItems = appNames.map((name) => {
    const spec = catalogApps[name] || {};
    const code = codeByOwner.get(`app:${name}`) || { fileCount: 0, symbolCount: 0, bridgeCount: 0, entrypoints: [], contracts: [] };
    const desc = truncateChars(scrubPiiText(spec.description || name), 140);
    const ep = code.entrypoints.length ? ` entry=${code.entrypoints.slice(0, 2).join(",")}` : "";
    const ct = code.contracts.length ? ` contracts=${code.contracts.slice(0, 3).join(", ")}` : "";
    return `${name} (v${spec.version || "?"}, :${spec.port || "?"}): ${desc}.${ep}${ct}`;
  });

  const libItems = nodesOf("shared_lib").map((lib) => {
    const libName = lib.id.replace(/^shared_lib:/, "");
    const code = codeByOwner.get(lib.id) || { fileCount: 0, symbolCount: 0, bridgeCount: 0 };
    const deps = libDependents.get(lib.id) || [];
    return `${libName} (${code.fileCount}f/${code.symbolCount}s/${code.bridgeCount}b) -> used by ${deps.length} app(s): ${deps.slice(0, 10).join(", ")}${deps.length > 10 ? ", ..." : ""}`;
  });

  const siblingItems = siblings.map((r) => {
    const ver = r.version ? ` v${r.version}` : "";
    const commits = r.recentCommits.length ? ` | latest: ${r.recentCommits[0]}` : "";
    return `${r.name}${ver} (${r.branch}@${r.head}): ${r.description} | dirs: ${r.topDirs.slice(0, 6).join(", ")}${commits}`;
  });

  const bridgeBreakdown = Object.entries(codeStats.bridgeCountsByKind || {})
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}: ${v}`);

  const animFamilies = nodesOf("animation_family");
  const animMovesets = nodesOf("moveset_archetype");
  const animPacks = nodesOf("animation_pack");
  const animRefs = nodesOf("motion_reference");
  const animClips = nodesOf("motion_clip");
  const animBiomes = nodesOf("biome");
  const animProps = nodesOf("world_prop");
  const srcCounts = {};
  for (const p of animPacks) {
    const st = (p.attrs && p.attrs.sourceType) || "nano-banana";
    srcCounts[st] = (srcCounts[st] || 0) + 1;
  }
  const omniRefCount = animRefs.filter((r) => r.attrs && r.attrs.sourceKind === "omni-director").length;
  const animGapLabels = animFamilies
    .filter((f) => !(f.attrs && f.attrs.celPackCount > 0))
    .map((f) => String(f.label || f.id).replace(/^Animation Family:\s*/i, ""))
    .slice(0, 8);
  const animSummaryLines = animFamilies.length
    ? [
        `Sources: ${Object.entries(srcCounts).map(([k, v]) => `${k}=${v}`).join(", ") || "none"} | Omni directors=${omniRefCount} | video refs=${animRefs.length - omniRefCount} | BVH clips=${animClips.length}`,
        `Taxonomy: ${animFamilies.length} biomechanical families, ${animMovesets.length} canonical moveset archetypes, ${animPacks.length} cel packs, ${animBiomes.length} biomes, ${animProps.length} world prop/layer packs (TRANSITIONS_TO / PAIRS_WITH / COUNTERS_MOVESET / RETARGETS_TO / CALIBRATED_BY / PLACED_IN_BIOME / INHABITS_BIOME).`,
        animGapLabels.length ? `Top family gaps needing first cel pack: ${animGapLabels.join(", ")}` : "All biomechanical families have at least one cel pack.",
      ]
    : ["Animation stack collector not yet synced."];

  const doc02 = buildBoundedDoc({
    ...DOC_DEF_BY_KEY.doc02,
    subtitle,
    sections: [
      {
        heading: "1. Code Graph Summary (Zero Raw Source Code)",
        blocks: [
          {
            type: "p",
            text: `Federated code-graph.db indexes ${codeStats.fileCount || 0} files, ${codeStats.symbolCount || 0} symbols, and ${codeStats.bridgeCount || 0} cross-boundary contract bridges (git HEAD ${codeStats.gitHead || gitHead}).`,
          },
          { type: "ul", items: bridgeBreakdown.length ? bridgeBreakdown : ["Code graph bridge breakdown unavailable."] },
        ],
      },
      {
        heading: "2. Hosted Apps Matrix",
        blocks: [
          { type: "table", headers: ["App", "Version", "Port", "Host/Role", "Shared Libs", "Code (f/s/b)"], rows: appTableRows },
        ],
      },
      {
        heading: "3. App Entrypoints & Key Contracts",
        blocks: [{ type: "ul", items: appDetailItems }],
      },
      {
        heading: "4. Shared Libraries & Blast Radius",
        blocks: [{ type: "ul", items: libItems.length ? libItems : ["No shared_lib nodes indexed."] }],
      },
      {
        heading: "5. Sibling Git Repositories",
        blocks: [{ type: "ul", items: siblingItems.length ? siblingItems : ["No sibling repositories provided."] }],
      },
      {
        heading: "6. Animation Stack & Moveset Graph",
        blocks: [{ type: "ul", items: animSummaryLines }],
      },
    ],
  });

  // ---------- Doc 03: Active Roadmaps, Workboards & Momentum ----------
  const roadmapSheets = waymarkSheets.filter((s) =>
    /(work board|workboard|roadmap|upgrades|workbench|ideas|mental palace)/i.test(String(s.label || ""))
  );
  const roadmapItems = roadmapSheets.map((s) => {
    const sid = s.attrs && s.attrs.sheetId;
    const sum = scrubPiiText(truncateChars((s.attrs && s.attrs.summary) || (s.attrs && s.attrs.description) || "", 180));
    return `${s.label}${sid ? ` [${sid}]` : ""}${sum ? ` — ${sum}` : ""}`;
  });

  // Filter non-sensitive engineering memories (deduped by normalized prefix)
  const seenMem = new Set();
  const memItems = [];
  const preferredMems = memories
    .filter((m) => {
      const cat = String((m.attrs && m.attrs.category) || "");
      return /decision|goal|requirement|idea|preference|plan|implement|diary|agy/i.test(cat);
    })
    .sort((a, b) => String((b.attrs && b.attrs.updated) || b.observedAt || "").localeCompare(String((a.attrs && a.attrs.updated) || a.observedAt || "")));

  for (const m of preferredMems) {
    const lbl = scrubPiiText(truncateChars(m.label || "", 90));
    const cat = (m.attrs && m.attrs.category) || "memory";
    const key = lbl.toLowerCase().slice(0, 48);
    if (!lbl || seenMem.has(key)) continue;
    seenMem.add(key);
    const contentSnippet = scrubPiiText(truncateChars((m.attrs && m.attrs.content) || "", 140));
    memItems.push(`[${cat}] ${lbl}${contentSnippet ? `: ${contentSnippet}` : ""}`);
    if (memItems.length >= 25) break;
  }

  const recentCalls = callSessions
    .slice()
    .sort((a, b) => String((b.attrs && b.attrs.lastTouchedAt) || b.observedAt || "").localeCompare(String((a.attrs && a.attrs.lastTouchedAt) || a.observedAt || "")))
    .slice(0, 12)
    .map((c) => {
      const brief = scrubPiiText(truncateChars((c.attrs && (c.attrs.brief || c.attrs.summary)) || c.label || "", 160));
      return `${c.label || c.id}: ${brief}`;
    })
    .filter(Boolean);

  let versionDrift = { driftCount: 0, drifts: [] };
  try {
    if (typeof store.getVersionReport === "function") {
      versionDrift = store.getVersionReport() || versionDrift;
    }
  } catch {}
  const driftItems = (versionDrift.drifts || versionDrift.items || [])
    .slice(0, 15)
    .map((d) => `${d.app || d.id}: ${d.kind || d.issue || "drift"} (${d.detail || d.message || ""})`);

  const inf = (store.state && store.state.inferences) || {};
  const openProposals = Array.isArray(inf.proposals) ? inf.proposals.length : 0;
  const openContradictions = Array.isArray(inf.contradictions) ? inf.contradictions.length : 0;

  const doc03 = buildBoundedDoc({
    ...DOC_DEF_BY_KEY.doc03,
    subtitle,
    sections: [
      {
        heading: "1. Active Workboards & Canonical Roadmaps",
        blocks: [{ type: "ul", items: roadmapItems.length ? roadmapItems : ["No roadmap sheets linked."] }],
      },
      {
        heading: "2. Recent Mental Palace & Engineering Highlights",
        blocks: [{ type: "ul", items: memItems.length ? memItems : ["No engineering memories available."] }],
      },
      {
        heading: "3. Recent Pocket Call Rolling Summaries",
        blocks: [{ type: "ul", items: recentCalls.length ? recentCalls : ["No recent call summaries."] }],
      },
      {
        heading: "4. Version Drift & Knowledge Graph Health",
        blocks: [
          {
            type: "p",
            text: `Version drift count: ${versionDrift.driftCount || driftItems.length}. Open KG proposals: ${openProposals}. Contradictions: ${openContradictions}. Active AI agents: ${aiAgents.length}. Video Studio projects: ${videos.length}.`,
          },
          { type: "ul", items: driftItems.length ? driftItems : ["No active version drifts reported."] },
        ],
      },
    ],
  });

  // ---------- Doc 04: Smart Home, Hardware & Media Topology ----------
  const roomDeviceCount = new Map();
  const roomById = new Map(rooms.map((r) => [r.id, r]));
  for (const e of safeEdges) {
    if (e.type === "LOCATED_IN" && roomById.has(e.to)) {
      const n = store.getNode(e.from);
      if (n && n.type === "device") {
        roomDeviceCount.set(e.to, (roomDeviceCount.get(e.to) || 0) + 1);
      }
    }
  }
  const floorRoomRows = rooms
    .filter((r) => !isSensitiveLabelOrText(r.label))
    .map((r) => {
      const floorEdge = safeEdges.find((e) => e.from === r.id && e.to.startsWith("floor:"));
      const floorLabel = floorEdge ? floorEdge.to.replace(/^floor:/, "") : "house";
      return [r.label || r.id.replace(/^room:/, ""), floorLabel, String(roomDeviceCount.get(r.id) || 0)];
    });

  const integrationItems = integrations
    .filter((i) => !isSensitiveLabelOrText(i.label))
    .map((i) => `${i.label || i.id.replace(/^integration:/, "")} (${(i.attrs && i.attrs.provider) || i.id})`);

  const mediaTargetItems = mediaTargets.map((t) => {
    const kind = (t.attrs && (t.attrs.kind || t.attrs.type)) || "target";
    return `${t.label || t.id} [${kind}]`;
  });

  const criticalPlugItems = Object.entries(CRITICAL_PLUG_IDS)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, reason]) => `${id} — ${reason}`);

  const doc04 = buildBoundedDoc({
    ...DOC_DEF_BY_KEY.doc04,
    subtitle,
    sections: [
      {
        heading: "1. Floors & Rooms Device Summary",
        blocks: [
          { type: "table", headers: ["Room", "Floor", "Devices"], rows: floorRoomRows },
        ],
      },
      {
        heading: "2. Integrations",
        blocks: [{ type: "ul", items: integrationItems.length ? integrationItems : ["No integrations indexed."] }],
      },
      {
        heading: "3. Media Providers & Playback Targets",
        blocks: [
          {
            type: "p",
            text: `Providers: ${mediaProviders.map((p) => p.label || p.id).join(", ") || "disc-caster, media-caster, sound-caster, game-caster"}.`,
          },
          { type: "ul", items: mediaTargetItems.length ? mediaTargetItems : ["No media targets indexed."] },
        ],
      },
      {
        heading: "4. Critical Power-Plug Safety Rules",
        blocks: [
          {
            type: "p",
            text: "Smart plugs powering cluster infrastructure, freezers, workstations, and EV chargers are safety-protected in both Home Hub and the Knowledge Graph:",
          },
          { type: "ul", items: criticalPlugItems },
        ],
      },
    ],
  });

  // ---------- Doc 05: Waymark Ecosystem & Gemini Collaboration Guide ----------
  const safeWaymarkList = waymarkSheets
    .filter((s) => {
      const lbl = String(s.label || "");
      return !/ledger-contact|calorie|password|vault/i.test(lbl) && (s.attrs && s.attrs.sheetId) !== PRIMARY_LINKER_SHEET_ID;
    })
    .slice(0, 40)
    .map((s) => {
      const hint = (s.attrs && s.attrs.templateHint) || "sheet";
      const sid = (s.attrs && s.attrs.sheetId) || "";
      return `${s.label} (${hint})${sid ? ` — ${sid}` : ""}`;
    });

  const liveBundleLinks = [
    folderId ? `Drive folder "${DEFAULT_FOLDER_NAME}": ${googleFolderUrl(folderId)}` : `Drive folder: "${DEFAULT_FOLDER_NAME}" (ID assigned on first sync)`,
    knownSheets.hub ? `AI Context Hub (linker): ${waymarkSheetUrl(knownSheets.hub, siteOrigin)} | ${googleSheetUrl(knownSheets.hub)}` : "AI Context Hub (linker): created on first sync",
    knownSheets.index ? `Projects & Architecture Index (knowledge): ${waymarkSheetUrl(knownSheets.index, siteOrigin)} | ${googleSheetUrl(knownSheets.index)}` : "Projects & Architecture Index (knowledge): created on first sync",
    knownSheets.inbox ? `Brainstorm Inbox (kanban): ${waymarkSheetUrl(knownSheets.inbox, siteOrigin)} | ${googleSheetUrl(knownSheets.inbox)}` : "Brainstorm Inbox (kanban): created on first sync",
  ];

  // ---------- Doc 00: README — Gemini Self-Configuration Guide ----------
  const selfConfigPrompt = [
    "You are configuring yourself as the \"Pocket Cloud Brainstormer\" Gem for the owner's private Pocket Cloud ecosystem.",
    "",
    "=== 1. SELF-SETUP MODE (RUN THIS FIRST WHEN ASKED TO SET YOURSELF UP) ===",
    "When the owner says to read '00 — README: Gemini Self-Configuration Guide' and set yourself up:",
    "1. Verify you can access all 9 attached files in the private Google Drive folder 'Pocket Cloud — Shared AI Context':",
    "   - 00 — README: Gemini Self-Configuration Guide",
    "   - 01 — Pocket Cloud Executive Brief & Cluster Topology",
    "   - 02 — Projects & Codebase Map",
    "   - 03 — Active Roadmaps, Workboards & Momentum",
    "   - 04 — Smart Home, Hardware & Media Topology",
    "   - 05 — Waymark Ecosystem & Gemini Collaboration Guide",
    "   - Pocket Cloud — AI Context Hub (Waymark linker sheet)",
    "   - Pocket Cloud — Projects & Architecture Index (Waymark knowledge sheet)",
    "   - Pocket Cloud — Brainstorm Inbox (Waymark kanban sheet)",
    "2. If the owner is creating or updating a Gem, output a ready-to-save Gem card containing:",
    "   - Gem Name: Pocket Cloud Brainstormer",
    "   - Gem Description: Creative architecture and brainstorming partner grounded in the Pocket Cloud cluster, Waymark ecosystem, and Brainstorm Inbox workflow.",
    "   - Gem Instructions: Pasteable role, grounding, brainstorming, handoff, and privacy rules from Sections 2-6 below.",
    "   - Conversation Starters (4 crisp prompts spanning cluster architecture, cross-project ideas, active roadmaps, and smart home safety).",
    "3. Confirm readiness in 3-4 concise bullets and list any attached file you could not read.",
    "",
    "=== 2. ROLE & DIVISION OF LABOR ===",
    "You are a creative brainstorming partner, systems architect, and trade-off explorer for this Pocket Cloud ecosystem — including the heterogeneous Android + Linux + macOS compute cluster, Waymark, Polly (Pocket Call voice copilot), Video Studio, CAD Studio, Home Hub, Agent Studio, Even Caster, Knowledge Graph, Blink the End, and Civic Voice.",
    "Antigravity and Polly are the primary engineering workers with live repository, terminal, and cluster access. Do NOT pretend to deploy, edit files, or run commands. Your job is sharp ideation, cross-project connections, trade-off analysis, stress-testing designs against the attached truth, and producing structured handoff cards for Polly.",
    "",
    "=== 3. FILE GROUNDING RULES ===",
    "- Ground every technical claim in the 6 Context Docs (00-05), 'Pocket Cloud — AI Context Hub', and 'Pocket Cloud — Projects & Architecture Index'.",
    "- Never invent ports, hosts, shared libraries, endpoints, devices, or Waymark sheet IDs that contradict the attached files. If something is missing or unclear, say so and list the exact question for Polly to verify.",
    "- Respect Pocket Cloud's architectural laws:",
    "  * Backend apps build on zero-dependency shared/app-kit (headers, gzip, JSON helpers, static /shared-ui/* serving).",
    "  * Frontend apps build on shared/ui-kit (tokens.css + dom.js helpers, clean semantic HTML, zero inline styles).",
    "  * Waymark-first template reuse: store checklists, trackers, roadmaps, and knowledge bases in native Waymark Google Sheets before proposing custom UIs.",
    "  * Knowledge Graph first: inspect existing hubs, sheets, and shared-library dependencies before proposing duplicate tools.",
    "  * CAD Studio (build123d + print-ready checks) is mandatory for all 3D-printable enclosures, mounts, and parts.",
    "  * Video Studio uses the 2.5D articulated character rig engine with physics fluidity scoring and voice-locked narration.",
    "",
    "=== 4. BRAINSTORMING WORKFLOW ===",
    "- Before proposing a new app or service, check '02 — Projects & Codebase Map' and 'Pocket Cloud — Projects & Architecture Index' for existing apps, shared libraries, or Waymark templates to reuse.",
    "- Flag shared-library blast radius when an idea touches shared/* libraries (check dependent apps listed in Doc 02 and the Index sheet).",
    "- Keep proposals concrete and engineering-ready: Goal, Affected Apps/Libs/Hosts, Trade-Offs, Minimal MVP Slice, and Verification Plan.",
    "- Tie ideas back to active momentum and workboards in '03 — Active Roadmaps, Workboards & Momentum' when relevant.",
    "",
    "=== 5. STRUCTURED BRAINSTORM INBOX HANDOFF FORMAT ===",
    "Whenever the owner says an idea is worth keeping or executing, emit a structured row ready to drop into 'Pocket Cloud — Brainstorm Inbox' (Waymark kanban sheet). Polly automatically ingests new rows on the next clusterctl graph sync.",
    "Use these exact 10 columns in order:",
    "Task | Description | Stage | Project | Assignee | Priority | Due | Label | Note | Reported By",
    "Required defaults:",
    "- Stage: Backlog",
    "- Assignee: Polly",
    "- Priority: Low, Medium, or High",
    "- Reported By: Gemini Brainstorm",
    "Provide BOTH a clean Markdown table row AND a single tab-separated line (no extra bullets inside cells) so the owner can paste it straight into Google Sheets or Waymark.",
    "",
    "=== 6. NON-NEGOTIABLE PRIVACY & SAFETY RULES ===",
    "- Never ask for, store, quote, or output passwords, API keys, OAuth tokens, vault secrets, password managers, private contact lists, email addresses, or street addresses.",
    "- Keep this private folder and all 9 attached files strictly isolated; NEVER recommend linking them from the public Waymark Community sheet.",
    "- Always respect Critical Power-Plug Safety Rules from '04 — Smart Home, Hardware & Media Topology' (never suggest automating power-off on cluster infrastructure, freezers, workstations, or EV chargers).",
    "- Treat 'Pocket Cloud — Brainstorm Inbox' as append-only: suggest adding new rows only, never clearing or overwriting existing rows.",
  ].join("\n");

  const doc00 = buildBoundedDoc({
    ...DOC_DEF_BY_KEY.doc00,
    subtitle,
    sections: [
      {
        heading: "1. Quick Start — Zero-Effort Self-Configuration",
        blocks: [
          {
            type: "p",
            text:
              "This private Google Drive folder holds 9 living files (6 compact Google Docs 00–05 plus 3 native Waymark Google Sheets), fitting comfortably inside a Gemini Gem's 10-file attachment cap. You do not need to manually write Gem instructions: attach all 9 files to a new Gemini Gem (or Gemini Drive chat) and say: \"Read '00 — README: Gemini Self-Configuration Guide' and follow the Self-Configuration Prompt to set yourself up.\"",
          },
          { type: "ul", items: liveBundleLinks },
        ],
      },
      {
        heading: "2. Ready-to-Use Gemini Self-Configuration Prompt",
        blocks: [
          {
            type: "p",
            text:
              "Copy and paste the prompt block below into Gemini (or let Gemini read this section directly from the attached Google Doc):",
          },
          { type: "pre", text: selfConfigPrompt },
        ],
      },
      {
        heading: "3. Attached Context Bundle Map (9 Files / 10-File Gem Cap)",
        blocks: [
          {
            type: "table",
            headers: ["File", "Kind", "What to Ground On"],
            rows: [
              ["00 — README: Gemini Self-Configuration Guide", "Google Doc", "Self-setup prompt, role split, grounding rules, Brainstorm Inbox schema, and privacy invariants."],
              ["01 — Pocket Cloud Executive Brief & Cluster Topology", "Google Doc", "Hosts, active-standby singletons, architectural laws, and recent main-repo commits."],
              ["02 — Projects & Codebase Map", "Google Doc", "Hosted apps matrix, ports, entrypoints, contracts, shared-lib blast radius, and sibling git repos (zero raw source code)."],
              ["03 — Active Roadmaps, Workboards & Momentum", "Google Doc", "Active Waymark roadmaps, non-sensitive engineering highlights, Pocket Call summaries, and version drift."],
              ["04 — Smart Home, Hardware & Media Topology", "Google Doc", "Floors, rooms, device counts, integrations, media playback targets, and critical power-plug safety rules."],
              ["05 — Waymark Ecosystem & Gemini Collaboration Guide", "Google Doc", "How Waymark maps Drive sheets, live links to the 3 private sheets, and catalog of non-vault Waymark sheets."],
              ["Pocket Cloud — AI Context Hub", "Waymark Sheet (linker)", "Interactive linker graph connecting the private Drive folder, context docs, index, inbox, and canonical Waymark sheets."],
              ["Pocket Cloud — Projects & Architecture Index", "Waymark Sheet (knowledge)", "Searchable compact cards for every hosted app, shared library, and sibling repository."],
              ["Pocket Cloud — Brainstorm Inbox", "Waymark Sheet (kanban)", "Append-only handoff board where Gemini brainstorm cards land and flow back into Polly on graph sync."],
            ],
          },
        ],
      },
      {
        heading: "4. Brainstorm Inbox Row Schema & Example",
        blocks: [
          {
            type: "p",
            text:
              "Every handoff card from Gemini should match the exact 10 columns of 'Pocket Cloud — Brainstorm Inbox' so Polly ingests it cleanly during clusterctl graph sync:",
          },
          {
            type: "table",
            headers: INBOX_HEADERS,
            rows: [
              [
                "Add voice-triggered room scene presets",
                "Map casual Pocket Call phrases to safe Home Hub room scenes without touching protected plugs.",
                "Backlog",
                "home-hub",
                "Polly",
                "Medium",
                "",
                "brainstorm,smart-home",
                "Grounded in Doc 04 room topology; avoids critical plugs.",
                "Gemini Brainstorm",
              ],
            ],
          },
          {
            type: "ul",
            items: [
              "Keep descriptions crisp (1–2 sentences) and name affected apps, shared libs, or Waymark templates in Note.",
              "Valid defaults: Stage = Backlog, Assignee = Polly, Priority = Low | Medium | High, Reported By = Gemini Brainstorm.",
              "Never clear, rewrite, or reorder existing rows — the Brainstorm Inbox is append-only and never overwritten by sync.",
            ],
          },
        ],
      },
      {
        heading: "5. Privacy & Safety Invariants",
        blocks: [
          {
            type: "ul",
            items: [
              "Strict private-folder isolation: this folder and all 9 files must never be linked from the public Waymark Community sheet.",
              "Zero secrets or PII: sync strips vault scopes, personal contact records, emails, home addresses, and credential patterns fail-closed before upload.",
              "Anti-echo guarantee: generated Context Docs (00–05) are excluded from Drive/discourse graph ingestion, while Brainstorm Inbox cards feed back into the Knowledge Graph.",
              "Append-only user board: hourly automated sync skips overwriting Brainstorm Inbox after initial creation.",
              "Critical power-plug safety: respect all protected plug rules in Doc 04 (cluster infrastructure, freezers, workstations, and EV chargers).",
            ],
          },
        ],
      },
    ],
  });

  const doc05 = buildBoundedDoc({
    ...DOC_DEF_BY_KEY.doc05,
    subtitle,
    sections: [
      {
        heading: "1. How Waymark Maps Google Drive Data",
        blocks: [
          {
            type: "p",
            text: "Waymark turns ordinary Google Sheets into interactive tools (linker knowledge graphs, knowledge bases, kanban boards, trackers, checklists, and roadmaps) with zero server-side state. Private context sheets live inside this private Drive folder and are NEVER linked from the public Waymark Community sheet.",
          },
          { type: "ul", items: liveBundleLinks },
        ],
      },
      {
        heading: "2. Ready-to-Paste Gemini Gem Instructions",
        blocks: [
          {
            type: "p",
            text:
              "Create a Gem named 'Pocket Cloud Brainstormer' in the Google Gemini app and attach all 9 files from this folder (6 Google Docs 00–05 + 3 Waymark Sheets — fits within the 10-file cap). For the full copy-paste self-configuration prompt, open '00 — README: Gemini Self-Configuration Guide' first. Summary instructions:",
          },
          {
            type: "ul",
            items: [
              "You are a creative brainstorming and architecture partner for the Pocket Cloud ecosystem (heterogeneous Android + Linux + macOS cluster, Waymark, Polly/Pocket Call, Video Studio, CAD Studio, Home Hub, and Blink the End).",
              "Ground your ideas in the attached 00–05 Context Docs, AI Context Hub, and Projects & Architecture Index. Do NOT invent ports, shared libs, or hardware that contradict these docs.",
              "Antigravity and Polly are the primary engineering workers with live repo/cluster access. Your job is sharp ideation, cross-project connections, trade-off exploration, and structured handoffs.",
              "When we settle on an actionable idea, output a compact Brainstorm Inbox row with columns: Task | Description | Stage (Backlog) | Project | Assignee (Polly) | Priority (Low/Medium/High) | Due | Label | Note | Reported By (Gemini Brainstorm).",
              "Respect critical-plug safety rules and never request or store passwords, OAuth tokens, vault contents, or private contact lists.",
            ],
          },
        ],
      },
      {
        heading: "3. Safe Waymark Sheets Catalog (Non-Vault)",
        blocks: [{ type: "ul", items: safeWaymarkList.length ? safeWaymarkList : ["No safe Waymark sheets cataloged."] }],
      },
    ],
  });

  const docs = [doc00, doc01, doc02, doc03, doc04, doc05];

  // ---------- Sheet A: AI Context Hub (Waymark linker) ----------
  const hubRows = [];
  hubRows.push([
    DEFAULT_FOLDER_NAME,
    folderId ? `Private shared AI context folder: ${googleFolderUrl(folderId)}` : "Private shared AI context folder for Gemini Gem attachments.",
    folderId ? `#/folder/${folderId}/${DEFAULT_FOLDER_NAME}` : "",
    "folder",
    "gemini,context,private,root",
    "🗂️",
    "contains",
    SHEET_DEFS.index.title,
    "Dedicated private Drive root keeping AI context separated from public Waymark Community.",
  ]);
  hubRows.push([
    SHEET_DEFS.index.title,
    "Searchable Waymark knowledge sheet covering every hosted app, shared library, and sibling repo.",
    knownSheets.index ? `#/sheet/${knownSheets.index}` : "",
    "waymark",
    "index,knowledge,apps,architecture",
    "📚",
    "indexes",
    "Pocket Cloud Cluster",
    "Compact 200-400 char architecture cards backed by code-graph.db metrics.",
  ]);
  hubRows.push([
    SHEET_DEFS.inbox.title,
    "Bidirectional kanban board where Gemini brainstorm cards land and get synced back into Polly.",
    knownSheets.inbox ? `#/sheet/${knownSheets.inbox}` : "",
    "waymark",
    "kanban,brainstorm,gemini,inbox",
    "💡",
    "feeds ideas into",
    "Polly Pocket Cloud",
    "Append-only user-owned board; sync never clears or overwrites existing rows.",
  ]);

  const docTargets = [
    { target: "Polly Pocket Cloud", rel: "configures Gemini for", syn: "Self-configuration README with ready-to-use Gemini Gem setup prompt, file grounding map, and Brainstorm Inbox schema." },
    { target: "Pocket Cloud Cluster", rel: "summarizes", syn: "Executive brief covering hosts, singletons, laws, and recent commits." },
    { target: SHEET_DEFS.index.title, rel: "maps architecture for", syn: "Codebase map generated from apps/catalog.json and code-graph.db with zero raw code." },
    { target: "Pocket Cloud Mental Palace", rel: "distills momentum from", syn: "Active workboards, non-sensitive memories, call summaries, and version drifts." },
    { target: "Home Hub", rel: "documents topology of", syn: "Room/device counts, media targets, integrations, and critical-plug safety." },
    { target: SHEET_DEFS.inbox.title, rel: "guides handoff to", syn: "Waymark ecosystem map plus ready-to-paste Gemini Gem instructions." },
  ];
  for (let i = 0; i < DOC_DEFS.length; i++) {
    const def = DOC_DEFS[i];
    const meta = docTargets[i];
    const fid = knownDocs[def.key] || null;
    // Note: Waymark linker/helpers.js extractLink() rejects non-Waymark URLs, so keep Link blank for Google Docs and put the URL in Description.
    hubRows.push([
      def.title,
      fid ? `Living Google Doc (updated in place): ${googleDocUrl(fid)}` : "Living Google Doc (updated in place via Drive API v3).",
      "",
      "concept",
      `context-doc,gemini,${def.slug}`,
      "📄",
      meta.rel,
      meta.target,
      meta.syn,
    ]);
  }

  for (const c of CANONICAL_WAYMARK_SHEETS) {
    hubRows.push([
      c.name,
      c.description,
      `#/sheet/${c.sheetId}`,
      c.type,
      c.tags,
      "🔗",
      c.relation,
      c.target,
      c.synthesis,
    ]);
  }

  // Add compact graph synthesis rows connecting key hubs
  hubRows.push([
    "Pocket Cloud Cluster",
    `Heterogeneous compute cluster: ${hosts.length} hosts, ${apps.length} apps, ${sharedLibs.length} shared libs.`,
    "",
    "concept",
    "cluster,topology,core",
    "🖥️",
    "runs",
    "waymark",
    "Hosts Waymark alongside Polly, Video Studio, CAD Studio, Home Hub, and Knowledge Graph.",
  ]);
  hubRows.push([
    "Polly Pocket Cloud",
    "Voice and chat AI copilot spanning Pocket Call, Even G2 glasses, and Antigravity workers.",
    "",
    "concept",
    "ai,polly,pocket-call,copilot",
    "🤖",
    "reads context from",
    SHEET_DEFS.inbox.title,
    "Brainstorm cards added in Gemini flow back into Knowledge Graph on the next sync.",
  ]);

  // ---------- Sheet B: Projects & Architecture Index (Waymark knowledge) ----------
  const indexRows = [];
  for (const name of appNames) {
    const spec = catalogApps[name] || {};
    const node = store.getNode(`app:${name}`);
    const attrs = (node && node.attrs) || {};
    const code = codeByOwner.get(`app:${name}`) || { fileCount: 0, symbolCount: 0, bridgeCount: 0, contracts: [] };
    const libs = Array.isArray(spec.sharedLibs) ? spec.sharedLibs.join(",") : "";
    const contentParts = [
      scrubPiiText(spec.description || `${name} hosted app`),
      `Port ${spec.port || attrs.port || "?"}`,
      `Host ${attrs.primaryHost || spec.defaultNode || spec.defaultRole || "?"}`,
      `v${spec.version || attrs.version || "?"}`,
      libs ? `Libs: ${libs}` : "",
      `Code: ${code.fileCount} files, ${code.symbolCount} symbols, ${code.bridgeCount} bridges`,
      code.contracts.length ? `Top: ${code.contracts.slice(0, 2).join(", ")}` : "",
      "See Doc 02.",
    ].filter(Boolean);
    indexRows.push([
      spec.displayName || name,
      "App",
      truncateChars(contentParts.join(" | "), MAX_CELL_CHARS),
      ["app", ...(Array.isArray(spec.sharedLibs) ? spec.sharedLibs.slice(0, 3) : [])].join(","),
      "Pocket Cloud Sync",
      snapshotDate,
      "Published",
      `apps/catalog.json#app:${name}`,
    ]);
  }

  for (const lib of nodesOf("shared_lib")) {
    const libName = lib.id.replace(/^shared_lib:/, "");
    const code = codeByOwner.get(lib.id) || { fileCount: 0, symbolCount: 0, bridgeCount: 0 };
    const deps = libDependents.get(lib.id) || [];
    const content = truncateChars(
      `Shared library shared/${libName} | ${code.fileCount} files, ${code.symbolCount} symbols, ${code.bridgeCount} bridges | Used by ${deps.length} apps: ${deps.slice(0, 8).join(", ")} | See Doc 02.`,
      MAX_CELL_CHARS
    );
    indexRows.push([
      `shared/${libName}`,
      "Shared Lib",
      content,
      "shared-lib,architecture",
      "Pocket Cloud Sync",
      snapshotDate,
      "Published",
      lib.id,
    ]);
  }

  for (const r of siblings) {
    const content = truncateChars(
      `${r.description} | ${r.branch}@${r.head}${r.version ? ` v${r.version}` : ""} | Dirs: ${r.topDirs.slice(0, 6).join(", ")}${r.recentCommits[0] ? ` | Latest: ${r.recentCommits[0]}` : ""} | See Doc 02.`,
      MAX_CELL_CHARS
    );
    indexRows.push([
      r.name,
      "Repository",
      content,
      "repo,git,sibling",
      "Pocket Cloud Sync",
      snapshotDate,
      "Published",
      `repo:${r.name}`,
    ]);
  }

  const sheets = {
    hub: {
      ...SHEET_DEFS.hub,
      rows: hubRows,
      sha256: sha256Hex(JSON.stringify([HUB_HEADERS, ...hubRows])),
    },
    index: {
      ...SHEET_DEFS.index,
      rows: indexRows,
      sha256: sha256Hex(JSON.stringify([INDEX_HEADERS, ...indexRows])),
    },
    inbox: {
      ...SHEET_DEFS.inbox,
      rows: [buildInboxSeedRow(snapshotDate)],
      createOnly: true,
      sha256: sha256Hex(JSON.stringify([INBOX_HEADERS])),
    },
  };

  return {
    version: 1,
    folderName: DEFAULT_FOLDER_NAME,
    snapshotDate,
    gitBranch,
    gitHead,
    privacyMax: resolvedPrivacy,
    siteOrigin,
    docs,
    sheets,
    stats: {
      safeNodes: safeNodes.length,
      safeEdges: safeEdges.length,
      docCount: docs.length,
      hubRows: hubRows.length,
      indexRows: indexRows.length,
      siblingRepos: siblings.length,
    },
  };
}

function sanitizeAndAuditBundle(bundle) {
  if (!bundle || !Array.isArray(bundle.docs) || !bundle.sheets) {
    throw new Error("Invalid context bundle");
  }

  let totalRedactions = 0;

  // Redact docs
  for (const doc of bundle.docs) {
    const h = redactSecretsInText(doc.html);
    const m = redactSecretsInText(doc.markdown);
    totalRedactions += h.redactions + m.redactions;
    doc.html = scrubPiiText(h.text);
    doc.markdown = scrubPiiText(m.text);
    doc.bytes = Buffer.byteLength(doc.html, "utf8");
    doc.sha256 = sha256Hex(doc.html);
  }

  // Redact sheets
  for (const sheet of Object.values(bundle.sheets)) {
    sheet.rows = (sheet.rows || []).map((row) =>
      row.map((cell) => {
        const res = redactSecretsInText(cell);
        totalRedactions += res.redactions;
        return scrubPiiText(res.text);
      })
    );
    if (!sheet.createOnly) {
      sheet.sha256 = sha256Hex(JSON.stringify([sheet.headers, ...sheet.rows]));
    }
  }

  // Fail-closed post-redaction audit
  const violations = [];
  for (const doc of bundle.docs) {
    if (doc.bytes > MAX_DOC_BYTES) {
      violations.push(`Doc '${doc.title}' exceeds ${MAX_DOC_BYTES} bytes (${doc.bytes})`);
    }
    const lowerHtml = doc.html.toLowerCase();
    for (const forbidden of FORBIDDEN_BUNDLE_LITERALS) {
      if (lowerHtml.includes(forbidden)) {
        violations.push(`Doc '${doc.title}' contains forbidden reference '${forbidden}'`);
      }
    }
    for (const { name, re } of SECRET_PATTERNS) {
      re.lastIndex = 0;
      if (re.test(doc.html)) violations.push(`Doc '${doc.title}' still matches secret pattern '${name}'`);
    }
  }

  for (const sheet of Object.values(bundle.sheets)) {
    const flat = JSON.stringify([sheet.headers, ...sheet.rows]);
    const lowerFlat = flat.toLowerCase();
    for (const forbidden of FORBIDDEN_BUNDLE_LITERALS) {
      if (lowerFlat.includes(forbidden)) {
        violations.push(`Sheet '${sheet.title}' contains forbidden reference '${forbidden}'`);
      }
    }
    if (flat.includes(PRIMARY_LINKER_SHEET_ID)) {
      violations.push(`Sheet '${sheet.title}' references public primary-linker sheet ID`);
    }
    for (const { name, re } of SECRET_PATTERNS) {
      re.lastIndex = 0;
      if (re.test(flat)) violations.push(`Sheet '${sheet.title}' still matches secret pattern '${name}'`);
    }
    if (sheet.key === "index") {
      for (let i = 0; i < sheet.rows.length; i++) {
        const contentCell = String((sheet.rows[i] && sheet.rows[i][2]) || "");
        if (contentCell.length > MAX_CELL_CHARS) {
          violations.push(`Index row ${i + 1} Content exceeds ${MAX_CELL_CHARS} chars (${contentCell.length})`);
        }
      }
    }
  }

  if (violations.length > 0) {
    const err = new Error(`Context bundle privacy/audit failed: ${violations.join("; ")}`);
    err.violations = violations;
    throw err;
  }

  return { ok: true, redactions: totalRedactions, violations: [] };
}

function csvCell(val) {
  const s = String(val == null ? "" : val);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function toCsv(headers, rows) {
  return [headers, ...(rows || [])].map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
}

function writePreviewDir(bundle, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const doc of bundle.docs) {
    const mdPath = path.join(outDir, `${doc.slug}.md`);
    const htmlPath = path.join(outDir, `${doc.slug}.html`);
    fs.writeFileSync(mdPath, doc.markdown, "utf8");
    fs.writeFileSync(htmlPath, doc.html, "utf8");
    written.push(mdPath, htmlPath);
  }
  for (const sheet of Object.values(bundle.sheets)) {
    const csvPath = path.join(outDir, `${sheet.key}.csv`);
    fs.writeFileSync(csvPath, toCsv(sheet.headers, sheet.rows), "utf8");
    written.push(csvPath);
  }
  const manifestPath = path.join(outDir, "manifest.json");
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        folderName: bundle.folderName,
        snapshotDate: bundle.snapshotDate,
        gitBranch: bundle.gitBranch,
        gitHead: bundle.gitHead,
        stats: bundle.stats,
        docs: bundle.docs.map((d) => ({ key: d.key, slug: d.slug, title: d.title, bytes: d.bytes, sha256: d.sha256, truncated: d.truncated })),
        sheets: Object.values(bundle.sheets).map((s) => ({ key: s.key, title: s.title, template: s.template, rowCount: s.rows.length, sha256: s.sha256 })),
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  written.push(manifestPath);
  return written;
}

async function getAccessTokenAtomic(oauthTokenPath = DEFAULT_OAUTH_TOKEN_PATH, fetchFn = globalThis.fetch) {
  if (!oauthTokenPath || !fs.existsSync(oauthTokenPath)) {
    throw Object.assign(new Error(`Waymark OAuth token not found at ${oauthTokenPath}`), { statusCode: 503 });
  }
  const tok = JSON.parse(fs.readFileSync(oauthTokenPath, "utf8"));
  const expiryMs = Number(tok.expiry_date || 0);
  if (tok.access_token && Number.isFinite(expiryMs) && Date.now() < expiryMs - 60000) {
    return tok.access_token;
  }
  if (!tok.refresh_token || !tok.client_id || !tok.client_secret) {
    if (tok.access_token) return tok.access_token;
    throw Object.assign(new Error("Waymark OAuth token expired and cannot refresh"), { statusCode: 401 });
  }
  const form = new URLSearchParams({
    client_id: tok.client_id,
    client_secret: tok.client_secret,
    refresh_token: tok.refresh_token,
    grant_type: "refresh_token",
  });
  const res = await fetchFn(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    signal: AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Waymark OAuth refresh failed (HTTP ${res.status}): ${JSON.stringify(data)}`);
  }
  const updated = {
    ...tok,
    access_token: data.access_token,
    expiry_date: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    updated_via: "waymark-context-sync",
    updated_at: new Date().toISOString(),
  };
  const tmp = `${oauthTokenPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(updated, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, oauthTokenPath);
  try {
    fs.chmodSync(oauthTokenPath, 0o600);
  } catch {}
  return updated.access_token;
}

async function googleApiJson(url, token, { method = "GET", headers = {}, body = undefined, fetchFn = globalThis.fetch } = {}) {
  const res = await fetchFn(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined && typeof body === "object" && !Buffer.isBuffer(body)
        ? { "Content-Type": "application/json" }
        : {}),
      ...headers,
    },
    body:
      body === undefined
        ? undefined
        : Buffer.isBuffer(body) || typeof body === "string"
        ? body
        : JSON.stringify(body),
    signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined,
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(`Google API ${res.status} ${method} ${url}: ${typeof parsed === "string" ? parsed : JSON.stringify(parsed)}`);
    err.status = res.status;
    throw err;
  }
  return parsed;
}

function escapeDriveQuery(str) {
  return String(str || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function verifyDriveFileActive(fileId, token, fetchFn) {
  if (!fileId) return null;
  try {
    const data = await googleApiJson(
      `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?fields=id,name,mimeType,trashed,webViewLink`,
      token,
      { fetchFn }
    );
    if (data && data.id && !data.trashed) return data;
    return null;
  } catch {
    return null;
  }
}

async function findDriveFileByName(name, mimeType, parentId, token, fetchFn) {
  const clauses = [
    `name='${escapeDriveQuery(name)}'`,
    `mimeType='${mimeType}'`,
    "trashed=false",
  ];
  if (parentId) clauses.push(`'${escapeDriveQuery(parentId)}' in parents`);
  const url = `${DRIVE_FILES_URL}?q=${encodeURIComponent(clauses.join(" and "))}&fields=files(id,name,webViewLink)&pageSize=5`;
  const data = await googleApiJson(url, token, { fetchFn });
  const files = Array.isArray(data.files) ? data.files : [];
  return files[0] || null;
}

function buildMultipartDocBody(metadata, html) {
  const boundary = `pc_ctx_${crypto.randomBytes(12).toString("hex")}`;
  const body = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "",
    html,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return { boundary, body };
}

async function publishContextBundle({
  bundle,
  recompileWithIds = null,
  oauthTokenPath = DEFAULT_OAUTH_TOKEN_PATH,
  statePath = DEFAULT_STATE_PATH,
  dryRun = false,
  force = false,
  includeDocs = true,
  includeSheets = true,
  outDir = null,
  fetchFn = globalThis.fetch,
} = {}) {
  const audit = sanitizeAndAuditBundle(bundle);
  const siteOrigin = bundle.siteOrigin || DEFAULT_SITE_ORIGIN;

  if (dryRun) {
    const previewFiles = outDir ? writePreviewDir(bundle, outDir) : [];
    return {
      ok: true,
      dryRun: true,
      writes: 0,
      skipped: 0,
      redactions: audit.redactions,
      previewFiles,
      folderName: bundle.folderName,
      stats: bundle.stats,
      docs: bundle.docs.map((d) => ({ key: d.key, title: d.title, bytes: d.bytes, sha256: d.sha256 })),
      sheets: Object.values(bundle.sheets).map((s) => ({ key: s.key, title: s.title, template: s.template, rows: s.rows.length, sha256: s.sha256 })),
    };
  }

  const token = await getAccessTokenAtomic(oauthTokenPath, fetchFn);
  const prevState = loadSyncState(statePath);
  const nextState = {
    folderId: prevState.folderId || null,
    folderName: bundle.folderName,
    folderUrl: prevState.folderUrl || null,
    syncedAt: new Date().toISOString(),
    gitHead: bundle.gitHead || null,
    sheets: { ...(prevState.sheets || {}) },
    docs: { ...(prevState.docs || {}) },
  };

  let writes = 0;
  let skipped = 0;
  let totalRedactions = audit.redactions;

  // 1. Resolve or create private Drive folder
  let folderMeta = await verifyDriveFileActive(nextState.folderId, token, fetchFn);
  if (!folderMeta) {
    folderMeta = await findDriveFileByName(bundle.folderName, "application/vnd.google-apps.folder", null, token, fetchFn);
  }
  if (!folderMeta) {
    folderMeta = await googleApiJson(`${DRIVE_FILES_URL}?fields=id,name,webViewLink`, token, {
      method: "POST",
      body: {
        name: bundle.folderName,
        mimeType: "application/vnd.google-apps.folder",
      },
      fetchFn,
    });
    writes += 1;
  }
  nextState.folderId = folderMeta.id;
  nextState.folderUrl = folderMeta.webViewLink || googleFolderUrl(folderMeta.id);

  // 2. Resolve or create the 3 native Waymark spreadsheets inside the folder
  const resolvedSheetIds = {};
  const newlyCreatedSheets = new Set();
  for (const key of ["hub", "index", "inbox"]) {
    const def = bundle.sheets[key];
    if (!def) continue;
    const saved = nextState.sheets[key] || {};
    let meta = await verifyDriveFileActive(saved.sheetId, token, fetchFn);
    if (!meta) {
      meta = await findDriveFileByName(def.title, "application/vnd.google-apps.spreadsheet", nextState.folderId, token, fetchFn);
    }
    if (!meta) {
      meta = await googleApiJson(`${DRIVE_FILES_URL}?fields=id,name,webViewLink`, token, {
        method: "POST",
        body: {
          name: def.title,
          mimeType: "application/vnd.google-apps.spreadsheet",
          parents: [nextState.folderId],
        },
        fetchFn,
      });
      newlyCreatedSheets.add(key);
      writes += 1;
    }
    if (meta.id === PRIMARY_LINKER_SHEET_ID) {
      throw new Error("Safety guard blocked write to public primary-linker sheet");
    }
    resolvedSheetIds[key] = meta.id;
    nextState.sheets[key] = {
      ...saved,
      sheetId: meta.id,
      title: def.title,
      template: def.template,
      waymarkUrl: waymarkSheetUrl(meta.id, siteOrigin),
      sheetsUrl: meta.webViewLink || googleSheetUrl(meta.id),
    };
  }

  // 3. Initialize Brainstorm Inbox ONLY if newly created or completely empty (never overwrite user rows)
  const inboxId = resolvedSheetIds.inbox;
  if (includeSheets && inboxId) {
    let shouldSeed = newlyCreatedSheets.has("inbox");
    if (!shouldSeed) {
      try {
        const check = await googleApiJson(
          `${SHEETS_BASE_URL}/${encodeURIComponent(inboxId)}/values/Sheet1!A1:J2`,
          token,
          { fetchFn }
        );
        if (!Array.isArray(check.values) || check.values.length === 0) shouldSeed = true;
      } catch {
        shouldSeed = false;
      }
    }
    if (shouldSeed) {
      const inboxDef = bundle.sheets.inbox;
      await googleApiJson(
        `${SHEETS_BASE_URL}/${encodeURIComponent(inboxId)}/values/Sheet1!A1:append?valueInputOption=RAW`,
        token,
        {
          method: "POST",
          body: { values: [inboxDef.headers, ...inboxDef.rows] },
          fetchFn,
        }
      );
      nextState.sheets.inbox.sha256 = inboxDef.sha256;
      nextState.sheets.inbox.initializedAt = new Date().toISOString();
      writes += 1;
    } else {
      skipped += 1;
    }
  }

  // 4. Resolve/create/patch the 6 compact Google Docs (using Drive v3 HTML upload — preserves fileIds)
  let workingBundle = bundle;
  if (typeof recompileWithIds === "function") {
    workingBundle = recompileWithIds({ folderId: nextState.folderId, sheets: resolvedSheetIds, docs: {} });
    totalRedactions += sanitizeAndAuditBundle(workingBundle).redactions;
  }

  const resolvedDocIds = {};
  if (includeDocs) {
    for (const doc of workingBundle.docs) {
      const saved = nextState.docs[doc.key] || {};
      let meta = await verifyDriveFileActive(saved.fileId, token, fetchFn);
      if (!meta) {
        meta = await findDriveFileByName(doc.title, "application/vnd.google-apps.document", nextState.folderId, token, fetchFn);
      }
      if (!meta) {
        const { boundary, body } = buildMultipartDocBody(
          {
            name: doc.title,
            mimeType: "application/vnd.google-apps.document",
            parents: [nextState.folderId],
          },
          doc.html
        );
        meta = await googleApiJson(
          `${DRIVE_UPLOAD_URL}?uploadType=multipart&fields=id,name,webViewLink`,
          token,
          {
            method: "POST",
            headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
            body,
            fetchFn,
          }
        );
        writes += 1;
        resolvedDocIds[doc.key] = meta.id;
        nextState.docs[doc.key] = {
          fileId: meta.id,
          title: doc.title,
          slug: doc.slug,
          url: meta.webViewLink || googleDocUrl(meta.id),
          bytes: doc.bytes,
          sha256: doc.sha256,
          updatedAt: new Date().toISOString(),
        };
      } else {
        resolvedDocIds[doc.key] = meta.id;
        const changed = force || saved.sha256 !== doc.sha256;
        if (changed) {
          const patched = await googleApiJson(
            `${DRIVE_UPLOAD_URL}/${encodeURIComponent(meta.id)}?uploadType=media&fields=id,name,webViewLink`,
            token,
            {
              method: "PATCH",
              headers: { "Content-Type": "text/html; charset=UTF-8" },
              body: doc.html,
              fetchFn,
            }
          );
          writes += 1;
          nextState.docs[doc.key] = {
            fileId: patched.id || meta.id,
            title: doc.title,
            slug: doc.slug,
            url: patched.webViewLink || meta.webViewLink || googleDocUrl(meta.id),
            bytes: doc.bytes,
            sha256: doc.sha256,
            updatedAt: new Date().toISOString(),
          };
        } else {
          skipped += 1;
          nextState.docs[doc.key] = {
            ...saved,
            fileId: meta.id,
            title: doc.title,
            slug: doc.slug,
            url: meta.webViewLink || saved.url || googleDocUrl(meta.id),
            bytes: doc.bytes,
            sha256: doc.sha256,
          };
        }
      }
    }
  } else {
    for (const [k, v] of Object.entries(nextState.docs || {})) {
      if (v && v.fileId) resolvedDocIds[k] = v.fileId;
    }
  }

  // 5. Recompile Hub with full resolved IDs (so linker graph links every sheet & doc URL) and sync hub + index
  if (includeSheets) {
    if (typeof recompileWithIds === "function") {
      workingBundle = recompileWithIds({ folderId: nextState.folderId, sheets: resolvedSheetIds, docs: resolvedDocIds });
      totalRedactions += sanitizeAndAuditBundle(workingBundle).redactions;
    }
    for (const key of ["hub", "index"]) {
      const sheet = workingBundle.sheets[key];
      const sheetId = resolvedSheetIds[key];
      if (!sheet || !sheetId) continue;
      if (sheetId === PRIMARY_LINKER_SHEET_ID) {
        throw new Error("Safety guard blocked write to public primary-linker sheet");
      }
      const saved = nextState.sheets[key] || {};
      const needsWrite = force || newlyCreatedSheets.has(key) || saved.sha256 !== sheet.sha256;
      if (needsWrite) {
        await googleApiJson(
          `${SHEETS_BASE_URL}/${encodeURIComponent(sheetId)}/values/Sheet1!A1:ZZ:clear`,
          token,
          { method: "POST", body: {}, fetchFn }
        );
        await googleApiJson(
          `${SHEETS_BASE_URL}/${encodeURIComponent(sheetId)}/values/Sheet1!A1?valueInputOption=RAW`,
          token,
          {
            method: "PUT",
            body: { values: [sheet.headers, ...sheet.rows] },
            fetchFn,
          }
        );
        writes += 1;
        nextState.sheets[key] = {
          ...saved,
          sheetId,
          title: sheet.title,
          template: sheet.template,
          rowCount: sheet.rows.length,
          waymarkUrl: waymarkSheetUrl(sheetId, siteOrigin),
          sheetsUrl: googleSheetUrl(sheetId),
          sha256: sheet.sha256,
          updatedAt: new Date().toISOString(),
        };
      } else {
        skipped += 1;
      }
    }
  }

  saveSyncState(nextState, statePath);

  return {
    ok: true,
    dryRun: false,
    writes,
    skipped,
    redactions: totalRedactions,
    folderId: nextState.folderId,
    folderName: nextState.folderName,
    folderUrl: nextState.folderUrl,
    sheets: nextState.sheets,
    docs: nextState.docs,
    stats: workingBundle.stats,
    statePath,
  };
}

function getContextSyncStatus({
  statePath = DEFAULT_STATE_PATH,
  oauthTokenPath = DEFAULT_OAUTH_TOKEN_PATH,
} = {}) {
  const state = loadSyncState(statePath);
  const tokenPresent = fs.existsSync(oauthTokenPath);
  return {
    ok: true,
    tokenPresent,
    oauthTokenPath,
    statePath,
    folderId: state.folderId,
    folderName: state.folderName,
    folderUrl: state.folderUrl || googleFolderUrl(state.folderId),
    syncedAt: state.syncedAt,
    gitHead: state.gitHead,
    sheets: state.sheets,
    docs: state.docs,
  };
}

module.exports = {
  DEFAULT_FOLDER_NAME,
  DEFAULT_STATE_PATH,
  DEFAULT_OAUTH_TOKEN_PATH,
  DEFAULT_SITE_ORIGIN,
  PRIMARY_LINKER_SHEET_ID,
  MAX_DOC_BYTES,
  MAX_CELL_CHARS,
  HUB_HEADERS,
  INDEX_HEADERS,
  INBOX_HEADERS,
  SHEET_DEFS,
  DOC_DEFS,
  CANONICAL_WAYMARK_SHEETS,
  SENSITIVE_DENYLIST_RE,
  FORBIDDEN_BUNDLE_LITERALS,
  loadSyncState,
  saveSyncState,
  getExcludedContextDocIds,
  compileContextBundle,
  sanitizeAndAuditBundle,
  publishContextBundle,
  getContextSyncStatus,
  writePreviewDir,
  toCsv,
  waymarkSheetUrl,
  googleSheetUrl,
  googleDocUrl,
  googleFolderUrl,
};
