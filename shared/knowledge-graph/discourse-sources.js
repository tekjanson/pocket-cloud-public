"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { slugify } = require("./schema");
const {
  getExcludedContextDocIds,
  SENSITIVE_DENYLIST_RE,
  FORBIDDEN_BUNDLE_LITERALS,
  SHEET_DEFS,
} = require("./waymark-context-sync");

let sqliteMod = null;
try {
  // Concatenate prefix so Node v16 static checks do not fail on node:sqlite
  sqliteMod = require("node:" + "sqlite");
} catch {
  sqliteMod = null;
}

const HIGH_SIGNAL_SHEET_RE = /roadmap|kanban|workboard|mental palace|brainstorm|blog|guide|workbench|knowledge|changelog|upgrade|idea|tracker/i;
const ENGINEERING_SHEET_RE = /roadmap|kanban|workboard|mental palace|brainstorm|blog|guide|workbench|knowledge|changelog|upgrade|waymark|blink|video|cluster|pocket cloud|ai/i;
const GENERATED_SHEET_TITLES = new Set(
  Object.values(SHEET_DEFS || {})
    .filter((d) => d && d.key !== "inbox" && d.title)
    .map((d) => String(d.title).trim().toLowerCase())
);

function sha16(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 16);
}

function isSensitiveOrExcluded({
  title = "",
  fileId = "",
  sheetId = "",
  privacyScope = "",
  templateHint = "",
  excludedCtx = null,
} = {}) {
  if (String(privacyScope || "").toLowerCase() === "vault") return true;
  const tpl = String(templateHint || "").toLowerCase();
  if (tpl === "vault" || tpl === "passwords" || tpl === "password") return true;

  const tLow = String(title || "").trim().toLowerCase();
  if (tLow && SENSITIVE_DENYLIST_RE.test(tLow)) return true;
  for (const lit of FORBIDDEN_BUNDLE_LITERALS || []) {
    if (lit && tLow.includes(String(lit).toLowerCase())) return true;
  }
  if (GENERATED_SHEET_TITLES.has(tLow)) return true;

  const ctx = excludedCtx || getExcludedContextDocIds();
  if (tLow && ctx.docTitles && ctx.docTitles.has(tLow)) return true;
  if (fileId && ctx.docFileIds && ctx.docFileIds.has(String(fileId))) return true;
  if (sheetId && ctx.docFileIds && ctx.docFileIds.has(String(sheetId))) return true;
  return false;
}

function collectPocketCallDocs({ callsDbPath = null, limit = 35 } = {}) {
  const dbPath = callsDbPath || path.join(os.homedir(), ".cluster", "data", "pocket-call", "calls.db");
  if (!sqliteMod || !fs.existsSync(dbPath)) return [];
  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
  try {
    const sessions = db
      .prepare(
        `SELECT s.id, s.title, s.summary, s.started_at, s.updated_at, COUNT(t.id) AS turns_n
         FROM call_sessions s
         JOIN turns t ON t.call_id = s.id
         GROUP BY s.id
         HAVING turns_n >= 4
         ORDER BY turns_n DESC, s.updated_at DESC
         LIMIT ?`
      )
      .all(Math.max(1, Number(limit) || 35));

    const docs = [];
    const turnStmt = db.prepare(
      "SELECT role, speaker_name, text, raw_transcript, created_at FROM turns WHERE call_id = ? ORDER BY created_at ASC LIMIT 40"
    );
    for (const s of sessions) {
      const turns = turnStmt.all(s.id);
      const lines = [];
      for (const t of turns) {
        const txt = String(t.text || t.raw_transcript || "").trim();
        if (!txt) continue;
        const who = t.speaker_name || (t.role === "user" ? "User" : "Polly");
        lines.push(`${who}: ${txt}`);
      }
      const joined = lines.join("\n").trim();
      if (joined.length < 120) continue;
      docs.push({
        docId: `call_${s.id}`,
        parentNodeId: `call_session:${slugify(s.id) || s.id}`,
        title: s.title || `Pocket Call ${s.id}`,
        genre: "conversation",
        sourceKind: "pocket-call",
        domain: "engineering",
        privacyScope: "private",
        anchorDate: (s.started_at || s.updated_at || "").slice(0, 10) || null,
        text: joined.slice(0, 4800),
      });
    }
    return docs;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function collectDiaryDocs({ diaryDbPath = null, limit = 20 } = {}) {
  const dbPath = diaryDbPath || path.join(os.homedir(), ".cluster", "data", "riddles-diary", "diary.db");
  if (!sqliteMod || !fs.existsSync(dbPath)) return [];
  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
  try {
    const notebooks = db
      .prepare("SELECT id, title, kind, updated_at, created_at FROM notebooks ORDER BY updated_at DESC LIMIT ?")
      .all(Math.max(1, Number(limit) || 20));
    const turnStmt = db.prepare(
      "SELECT role, transcription, voice_transcript, reply_text, created_at FROM turns WHERE notebook_id = ? ORDER BY created_at ASC LIMIT 30"
    );
    const docs = [];
    for (const nb of notebooks) {
      const turns = turnStmt.all(nb.id);
      const lines = [];
      for (const t of turns) {
        const userTxt = String(t.transcription || t.voice_transcript || "").trim();
        const replyTxt = String(t.reply_text || "").trim();
        if (userTxt) lines.push(`User: ${userTxt}`);
        if (replyTxt) lines.push(`Diary: ${replyTxt}`);
      }
      const joined = lines.join("\n").trim();
      if (joined.length < 80) continue;
      docs.push({
        docId: `notebook_${nb.id}`,
        parentNodeId: `notebook:${slugify(nb.id) || nb.id}`,
        title: nb.title || nb.id,
        genre: "diary",
        sourceKind: "riddles-diary",
        domain: "personal",
        privacyScope: "private",
        anchorDate: (nb.updated_at || nb.created_at || "").slice(0, 10) || null,
        text: joined.slice(0, 4800),
      });
    }
    return docs;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function collectRepoDocs({ repoRoot = process.cwd(), limit = 24 } = {}) {
  const docs = [];
  const seen = new Set();
  const addDoc = (rel, title, genre = "technical", parentNodeId = null) => {
    if (docs.length >= limit || seen.has(rel)) return;
    const p = path.join(repoRoot, rel);
    if (!fs.existsSync(p)) return;
    try {
      const stat = fs.statSync(p);
      if (!stat.isFile()) return;
      const raw = fs.readFileSync(p, "utf8").trim();
      if (raw.length < 120) return;
      seen.add(rel);
      const heading = raw.match(/^#\s+(.+)$/m);
      const inferredParent =
        parentNodeId ||
        (rel.includes("knowledge-graph")
          ? "app:knowledge-graph"
          : rel.includes("video")
          ? "app:video-studio"
          : rel.includes("cad")
          ? "app:cad-studio"
          : rel.includes("media")
          ? "app:media-caster"
          : rel.includes("home")
          ? "app:home-hub"
          : "app:knowledge-graph");
      docs.push({
        docId: `repo_${slugify(rel)}`,
        parentNodeId: inferredParent,
        title: title || (heading && heading[1].trim()) || rel,
        genre,
        sourceKind: "repo-doc",
        domain: "engineering",
        privacyScope: "public",
        anchorDate: stat.mtime.toISOString().slice(0, 10),
        text: raw.slice(0, 4500),
      });
    } catch {}
  };

  addDoc("AGENTS.md", "Pocket Cloud Operations & Runbook (AGENTS.md)", "technical", "app:knowledge-graph");
  addDoc("docs/11-media-bus-and-knowledge-graph.md", "Media Bus & Knowledge Graph Architecture", "technical", "app:knowledge-graph");
  addDoc("docs/13-knowledge-graph-storage-audit.md", "Knowledge Graph Storage Audit & SQLite Architecture", "technical", "app:knowledge-graph");

  const docsDir = path.join(repoRoot, "docs");
  if (fs.existsSync(docsDir)) {
    try {
      const entries = fs
        .readdirSync(docsDir)
        .filter((f) => f.endsWith(".md"))
        .sort()
        .reverse();
      for (const name of entries) {
        if (docs.length >= limit) break;
        addDoc(`docs/${name}`, null, "technical");
      }
    } catch {}
  }

  const skillsDir = path.join(repoRoot, ".agents", "skills");
  if (fs.existsSync(skillsDir)) {
    try {
      const skillDirs = fs.readdirSync(skillsDir).sort();
      for (const sd of skillDirs) {
        if (docs.length >= limit) break;
        addDoc(`.agents/skills/${sd}/SKILL.md`, `Skill: ${sd}`, "technical");
      }
    } catch {}
  }
  return docs;
}

async function refreshGoogleOAuthToken(oauthTokenPath) {
  if (!oauthTokenPath || !fs.existsSync(oauthTokenPath)) return null;
  let tok;
  try {
    tok = JSON.parse(fs.readFileSync(oauthTokenPath, "utf8"));
  } catch {
    return null;
  }
  if (!tok || !tok.refresh_token || !tok.client_id || !tok.client_secret) {
    return tok && tok.access_token ? tok.access_token : null;
  }
  if (tok.access_token && tok.expiry_date && Number(tok.expiry_date) > Date.now() + 60000) {
    return tok.access_token;
  }
  try {
    const body = new URLSearchParams({
      client_id: tok.client_id,
      client_secret: tok.client_secret,
      refresh_token: tok.refresh_token,
      grant_type: "refresh_token",
    });
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return tok.access_token || null;
    const refreshed = await res.json();
    return refreshed.access_token || tok.access_token || null;
  } catch {
    return tok.access_token || null;
  }
}

async function fetchWaymarkSheetProse(sheetId, accessToken, maxRows = 40) {
  if (!sheetId || !accessToken) return "";
  try {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/A1:L${maxRows + 1}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return "";
    const data = await res.json();
    const values = Array.isArray(data.values) ? data.values : [];
    if (values.length === 0) return "";
    const headers = values[0].map((h) => String(h || "").trim());
    const lines = [];
    for (let i = 1; i < values.length; i++) {
      const row = values[i] || [];
      const pairs = [];
      for (let c = 0; c < Math.min(headers.length, row.length); c++) {
        const val = String(row[c] || "").trim();
        if (!val) continue;
        pairs.push(`${headers[c] || `Col${c + 1}`}: ${val.slice(0, 180)}`);
      }
      if (pairs.length) lines.push(pairs.join(" | "));
      if (lines.join("\n").length >= 4400) break;
    }
    return lines.join("\n").slice(0, 4500);
  } catch {
    return "";
  }
}

async function collectWaymarkSheetDocs({
  store = null,
  contextSyncStatePath = null,
  liveSheets = false,
  oauthTokenPath = null,
  limit = 35,
} = {}) {
  if (!store || !store.state || !store.state.nodes) return [];
  const excludedCtx = getExcludedContextDocIds(contextSyncStatePath || undefined);
  const resolvedOauthPath = oauthTokenPath || path.join(os.homedir(), ".config", "gcloud", "waymark-oauth-token.json");

  const candidates = Object.values(store.state.nodes || {})
    .filter((n) => n && n.type === "waymark_sheet")
    .filter((n) => {
      const attrs = n.attrs || {};
      return !isSensitiveOrExcluded({
        title: n.label || "",
        sheetId: attrs.sheetId || attrs.fileId || "",
        privacyScope: n.privacyScope || "",
        templateHint: attrs.templateHint || attrs.template || "",
        excludedCtx,
      });
    });

  // Prioritize high-signal sheets (roadmaps, workboards, knowledge, blog, brainstorm)
  candidates.sort((a, b) => {
    const aSig = HIGH_SIGNAL_SHEET_RE.test(String(a.label || "")) ? 1 : 0;
    const bSig = HIGH_SIGNAL_SHEET_RE.test(String(b.label || "")) ? 1 : 0;
    if (aSig !== bSig) return bSig - aSig;
    const aLen = String((a.attrs && (a.attrs.summary || a.attrs.description || "")) || "").length;
    const bLen = String((b.attrs && (b.attrs.summary || b.attrs.description || "")) || "").length;
    return bLen - aLen;
  });

  const accessToken = liveSheets ? await refreshGoogleOAuthToken(resolvedOauthPath) : null;
  const docs = [];
  for (const n of candidates) {
    if (docs.length >= limit) break;
    const attrs = n.attrs || {};
    const sheetId = String(attrs.sheetId || attrs.fileId || "").trim();
    const idKey = sheetId || slugify(n.label || n.id);
    const title = String(n.label || idKey).trim();
    const parts = [`Sheet: ${title}`];
    if (attrs.templateHint || attrs.template) parts.push(`Template: ${attrs.templateHint || attrs.template}`);
    if (attrs.description) parts.push(`Description: ${String(attrs.description).trim()}`);
    if (attrs.summary) parts.push(`Summary: ${String(attrs.summary).trim()}`);
    if (Array.isArray(attrs.headers) && attrs.headers.length) {
      parts.push(`Columns: ${attrs.headers.join(", ")}`);
    }
    if (Array.isArray(n.tags) && n.tags.length) parts.push(`Tags: ${n.tags.join(", ")}`);
    if (n.notes) parts.push(`Notes: ${String(n.notes).trim()}`);

    if (accessToken && sheetId) {
      const liveProse = await fetchWaymarkSheetProse(sheetId, accessToken, 40);
      if (liveProse) parts.push(`Rows:\n${liveProse}`);
    }

    const text = parts.join("\n").trim().slice(0, 4600);
    if (text.length < 40) continue;

    const isEng = ENGINEERING_SHEET_RE.test(title) || ENGINEERING_SHEET_RE.test((n.tags || []).join(" "));
    docs.push({
      docId: `waymark_${slugify(idKey) || idKey}`,
      parentNodeId: n.id,
      subgraphId: isEng ? "subgraph:waymark-workboards" : "",
      title,
      genre: "sheet",
      sourceKind: "waymark-sheet",
      domain: isEng ? "engineering" : "personal",
      privacyScope: n.privacyScope === "public" ? "public" : "private",
      anchorDate: String(n.observedAt || n.updatedAt || "").slice(0, 10) || null,
      text,
    });
  }
  return docs;
}

async function hydrateDriveTexts({ db, oauthTokenPath, hydrateLimit = 20, excludedCtx }) {
  if (!db || hydrateLimit <= 0) return 0;
  const accessToken = await refreshGoogleOAuthToken(oauthTokenPath);
  if (!accessToken) return 0;
  let candidates = [];
  try {
    candidates = db
      .prepare(
        `SELECT f.account, f.file_id, f.name, f.modified_time, f.mime_type
         FROM files f
         LEFT JOIN file_text t ON t.account = f.account AND t.file_id = f.file_id
         WHERE f.trashed = 0
           AND f.mime_type = 'application/vnd.google-apps.document'
           AND (t.extracted_text IS NULL OR length(t.extracted_text) < 120)
         ORDER BY f.modified_time DESC
         LIMIT ?`
      )
      .all(Math.max(1, hydrateLimit * 2));
  } catch {
    return 0;
  }

  let hydrated = 0;
  const upsertText = db.prepare(
    `INSERT INTO file_text (account, file_id, content_hash, extracted_text, page_count, headers_json)
     VALUES (?, ?, ?, ?, 1, '[]')
     ON CONFLICT(account, file_id) DO UPDATE SET
       content_hash = excluded.content_hash,
       extracted_text = excluded.extracted_text`
  );
  for (const row of candidates) {
    if (hydrated >= hydrateLimit) break;
    if (isSensitiveOrExcluded({ title: row.name, fileId: row.file_id, excludedCtx })) continue;
    try {
      const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(row.file_id)}/export?mimeType=text%2Fplain`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) continue;
      const raw = String(await res.text() || "").trim().slice(0, 5000);
      if (raw.length < 120) continue;
      upsertText.run(row.account, row.file_id, sha16(raw), raw);
      hydrated += 1;
    } catch {}
  }
  return hydrated;
}

async function collectDriveTextDocs({
  driveIndexDbPath = null,
  contextSyncStatePath = null,
  oauthTokenPath = null,
  hydrateDrive = false,
  hydrateLimit = 20,
  limit = 30,
} = {}) {
  const dbPath = driveIndexDbPath || path.join(os.homedir(), ".cluster", "data", "drive-indexer", "drive-index.db");
  if (!sqliteMod || !fs.existsSync(dbPath)) return [];
  const excludedCtx = getExcludedContextDocIds(contextSyncStatePath || undefined);
  const resolvedOauthPath = oauthTokenPath || path.join(os.homedir(), ".config", "gcloud", "waymark-oauth-token.json");

  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: !hydrateDrive });
  try {
    if (hydrateDrive) {
      await hydrateDriveTexts({ db, oauthTokenPath: resolvedOauthPath, hydrateLimit, excludedCtx });
    }
    const rows = db
      .prepare(
        `SELECT f.file_id, f.name, f.modified_time, f.folder_path, t.extracted_text
         FROM files f
         JOIN file_text t ON t.account = f.account AND t.file_id = f.file_id
         WHERE f.trashed = 0 AND length(t.extracted_text) >= 120
         ORDER BY f.modified_time DESC
         LIMIT ?`
      )
      .all(Math.max(limit * 2, 40));

    const docs = [];
    for (const r of rows) {
      if (docs.length >= limit) break;
      if (isSensitiveOrExcluded({ title: r.name, fileId: r.file_id, excludedCtx })) continue;
      docs.push({
        docId: `drive_${r.file_id}`,
        parentNodeId: `drive_document:${slugify(`${r.name}_${String(r.file_id).slice(-8)}`)}`,
        title: r.name,
        genre: "document",
        sourceKind: "google-drive",
        domain: ENGINEERING_SHEET_RE.test(`${r.name} ${r.folder_path || ""}`) ? "engineering" : "personal",
        privacyScope: "private",
        anchorDate: (r.modified_time || "").slice(0, 10) || null,
        text: String(r.extracted_text).slice(0, 5000),
      });
    }
    return docs;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function collectVideoStudioDocs({ videoProjectsDir = null, limit = 30 } = {}) {
  const dir = videoProjectsDir || path.join(os.homedir(), ".cluster", "data", "video-studio", "projects");
  if (!fs.existsSync(dir)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return [];
  }

  // Sort most-recently modified first
  entries = entries
    .map((e) => {
      const full = path.join(dir, e.name);
      let mtime = 0;
      try {
        mtime = fs.statSync(full).mtimeMs;
      } catch {}
      return { name: e.name, full, mtime };
    })
    .sort((a, b) => b.mtime - a.mtime);

  const docs = [];
  for (const ent of entries) {
    if (docs.length >= limit) break;
    const metaPath = path.join(ent.full, "meta.json");
    const sbPath = path.join(ent.full, "storyboard.json");
    if (!fs.existsSync(metaPath) && !fs.existsSync(sbPath)) continue;
    let meta = {};
    let sb = {};
    try {
      if (fs.existsSync(metaPath)) meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) || {};
    } catch {}
    try {
      if (fs.existsSync(sbPath)) sb = JSON.parse(fs.readFileSync(sbPath, "utf8")) || {};
    } catch {}

    const title = String(meta.title || sb.title || meta.topic || ent.name).trim();
    const parts = [`Video Project: ${title}`];
    if (meta.topic && meta.topic !== title) parts.push(`Topic: ${String(meta.topic).trim()}`);
    if (meta.description || meta.ramble) parts.push(`Premise: ${String(meta.description || meta.ramble).trim().slice(0, 800)}`);
    const scenes = Array.isArray(sb.scenes) ? sb.scenes : [];
    for (let i = 0; i < scenes.length; i++) {
      const s = scenes[i] || {};
      const seg = [
        s.chapter ? `Scene ${i + 1} (${s.chapter}):` : `Scene ${i + 1}:`,
        s.storyBeat || "",
        s.narration || s.voiceover || s.text || "",
      ]
        .filter(Boolean)
        .join(" ")
        .trim();
      if (seg) parts.push(seg);
      if (parts.join("\n").length >= 4200) break;
    }

    const text = parts.join("\n").trim().slice(0, 4200);
    if (text.length < 100) continue;
    docs.push({
      docId: `video_${slugify(ent.name) || ent.name}`,
      parentNodeId: `video:${ent.name}`,
      subgraphId: "subgraph:video-studio-scripts",
      title,
      genre: "script",
      sourceKind: "video-studio",
      domain: "creative",
      privacyScope: "private",
      anchorDate: String(meta.updatedAt || meta.createdAt || "").slice(0, 10) || (ent.mtime ? new Date(ent.mtime).toISOString().slice(0, 10) : null),
      text,
    });
  }
  return docs;
}

function collectAgentOutputDocs({ callsDbPath = null, chronoDbPath = null, threadsPath = null, limit = 30 } = {}) {
  const docs = [];
  const perBucket = Math.max(4, Math.ceil((Number(limit) || 30) / 3));

  // 1. Completed Pocket Call workloads
  const cDbPath = callsDbPath || path.join(os.homedir(), ".cluster", "data", "pocket-call", "calls.db");
  if (sqliteMod && fs.existsSync(cDbPath)) {
    const db = new sqliteMod.DatabaseSync(cDbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT id, title, kind, result_summary, full_output, updated_at, created_at
           FROM workloads
           WHERE status IN ('done', 'completed')
             AND length(COALESCE(full_output, result_summary, '')) >= 120
           ORDER BY updated_at DESC
           LIMIT ?`
        )
        .all(perBucket);
      for (const r of rows) {
        if (docs.length >= limit) break;
        const body = String(r.full_output || r.result_summary || "").trim();
        if (body.length < 120) continue;
        docs.push({
          docId: `workload_${r.id}`,
          parentNodeId: "app:pocket-call",
          subgraphId: "subgraph:agent-outputs",
          title: r.title || `Workload ${r.id}`,
          genre: "agent_report",
          sourceKind: "agent-output",
          domain: "engineering",
          privacyScope: "private",
          anchorDate: String(r.updated_at || r.created_at || "").slice(0, 10) || null,
          text: `${r.title || r.id} (${r.kind || "task"})\n\n${body}`.slice(0, 4800),
        });
      }
    } catch {} finally {
      db.close();
    }
  }

  // 2. Agent Studio chrono-graph runs
  const chDbPath = chronoDbPath || path.join(os.homedir(), ".cluster", "data", "agent-studio", "chrono-graph.db");
  if (sqliteMod && fs.existsSync(chDbPath) && docs.length < limit) {
    const db = new sqliteMod.DatabaseSync(chDbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT id, title, summary, output_preview, updated_at, created_at
           FROM runs
           WHERE status IN ('done', 'completed')
             AND length(COALESCE(output_preview, summary, '')) >= 120
           ORDER BY COALESCE(updated_at, created_at) DESC
           LIMIT ?`
        )
        .all(perBucket);
      for (const r of rows) {
        if (docs.length >= limit) break;
        const body = String(r.output_preview || r.summary || "").trim();
        if (body.length < 120) continue;
        docs.push({
          docId: `chrono_${r.id}`,
          parentNodeId: `ai_run:${r.id}`,
          subgraphId: "subgraph:agent-outputs",
          title: r.title || `Agent Run ${r.id}`,
          genre: "agent_run",
          sourceKind: "agent-output",
          domain: "engineering",
          privacyScope: "private",
          anchorDate: String(r.updated_at || r.created_at || "").slice(0, 10) || null,
          text: body.slice(0, 4500),
        });
      }
    } catch {} finally {
      db.close();
    }
  }

  // 3. Cross-surface AI threads (stripping <<<META>>> blocks)
  const thPath = threadsPath || path.join(os.homedir(), ".cluster", "ai-threads.json");
  if (fs.existsSync(thPath) && docs.length < limit) {
    try {
      const parsed = JSON.parse(fs.readFileSync(thPath, "utf8"));
      const threads = Array.isArray(parsed) ? parsed : Object.values(parsed.threads || parsed || {});
      threads.sort((a, b) => String((b && b.updatedAt) || "").localeCompare(String((a && a.updatedAt) || "")));
      for (const th of threads) {
        if (docs.length >= limit) break;
        if (!th || typeof th !== "object") continue;
        const id = th.id || th.threadId;
        const summary = String(th.rollingSummary || "")
          .replace(/<<<META>>>[\s\S]*?<<<END_META>>>/g, "")
          .trim();
        if (!id || summary.length < 160) continue;
        docs.push({
          docId: `thread_${slugify(id) || id}`,
          parentNodeId: `ai_thread:${id}`,
          subgraphId: "subgraph:agent-outputs",
          title: th.title || `AI Thread ${id}`,
          genre: "conversation",
          sourceKind: "agent-output",
          domain: "engineering",
          privacyScope: "private",
          anchorDate: String(th.updatedAt || th.createdAt || "").slice(0, 10) || null,
          text: summary.slice(0, 4500),
        });
      }
    } catch {}
  }

  return docs;
}

/**
 * Locate and split the Blink the End companion novel (THE-END-OF-US.md)
 * into a dedicated federated discourse sub-graph (`subgraph:blink-the-end-book`)
 * that feathers cleanly into `app:blink-breaker` and matching KG ontology nodes.
 */
function resolveBlinkBookPath({ repoRoot = process.cwd(), blinkBookPath = null } = {}) {
  const candidates = [
    blinkBookPath,
    path.join(repoRoot, "apps", "blink-breaker", "THE-END-OF-US.md"),
    path.resolve(repoRoot, "..", "blink-the-end", "THE-END-OF-US.md"),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function parseBlinkBookChapters(markdownText) {
  const lines = String(markdownText || "").replace(/\r\n/g, "\n").split("\n");
  const chapters = [];
  let currentPart = "";
  let inToc = false;
  let current = null;

  const flush = () => {
    if (!current) return;
    const body = current.lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (body.length >= 120) {
      chapters.push({
        part: current.part,
        heading: current.heading,
        body,
      });
    }
    current = null;
  };

  for (const line of lines) {
    if (/^##\s+Table of Contents\b/i.test(line)) {
      flush();
      inToc = true;
      continue;
    }
    if (/^#\s+Part\s+/i.test(line)) {
      flush();
      inToc = false;
      currentPart = line.replace(/^#\s+/, "").trim();
      continue;
    }
    if (/^##\s+(?:Prologue|Chapter\s+\d+|Epilogue)\b/i.test(line)) {
      flush();
      inToc = false;
      current = {
        part: currentPart,
        heading: line.replace(/^##\s+/, "").trim(),
        lines: [],
      };
      continue;
    }
    if (inToc) continue;
    if (current) current.lines.push(line);
  }
  flush();
  return chapters;
}

function collectBlinkBookDocs({ repoRoot = process.cwd(), blinkBookPath = null, limit = 40 } = {}) {
  const resolved = resolveBlinkBookPath({ repoRoot, blinkBookPath });
  if (!resolved) return [];
  let raw = "";
  let mtime = null;
  try {
    raw = fs.readFileSync(resolved, "utf8");
    mtime = fs.statSync(resolved).mtime.toISOString().slice(0, 10);
  } catch {
    return [];
  }

  const chapters = parseBlinkBookChapters(raw);
  const docs = [];
  for (const ch of chapters) {
    if (docs.length >= limit) break;
    const chSlug = slugify(ch.heading) || `section_${docs.length + 1}`;
    const header = ch.part ? `Book: The End of Us | ${ch.part} | ${ch.heading}` : `Book: The End of Us | ${ch.heading}`;
    // Keep opening, middle, and closing narrative text within 6,000 chars so cross-chapter entities & bridges surface
    let excerpt = ch.body;
    if (excerpt.length > 5900) {
      excerpt = `${excerpt.slice(0, 2600)}\n...\n${excerpt.slice(Math.floor(excerpt.length / 2) - 800, Math.floor(excerpt.length / 2) + 800)}\n...\n${excerpt.slice(-1600)}`;
    }
    docs.push({
      docId: `blink_book_${chSlug}`,
      parentNodeId: "app:blink-breaker",
      subgraphId: "subgraph:blink-the-end-book",
      title: `The End of Us — ${ch.heading}`,
      genre: "fiction",
      sourceKind: "blink-book",
      domain: "creative",
      privacyScope: "public",
      anchorDate: mtime,
      text: `${header}\n\n${excerpt}`,
    });
  }
  return docs;
}

async function collectAllDiscourseSources({
  sources = "all",
  repoRoot = process.cwd(),
  store = null,
  callsDbPath = null,
  diaryDbPath = null,
  driveIndexDbPath = null,
  videoProjectsDir = null,
  chronoDbPath = null,
  threadsPath = null,
  contextSyncStatePath = null,
  oauthTokenPath = null,
  blinkBookPath = null,
  hydrateDrive = false,
  liveSheets = false,
  limits = {},
} = {}) {
  const requested =
    sources === "all" || !sources
      ? new Set(["pocket-call", "diary", "repo", "waymark", "drive", "video", "agent", "blink-book"])
      : new Set(
          String(sources)
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        );

  const docs = [];
  const counts = {};
  const push = (name, arr) => {
    counts[name] = arr.length;
    docs.push(...arr);
  };

  if (requested.has("pocket-call") || requested.has("calls")) {
    push("pocket-call", collectPocketCallDocs({ callsDbPath, limit: limits.calls ?? 35 }));
  }
  if (requested.has("diary") || requested.has("riddles-diary")) {
    push("riddles-diary", collectDiaryDocs({ diaryDbPath, limit: limits.diary ?? 20 }));
  }
  if (requested.has("repo") || requested.has("docs")) {
    push("repo-doc", collectRepoDocs({ repoRoot, limit: limits.docs ?? 24 }));
  }
  if (requested.has("waymark") || requested.has("sheets")) {
    push(
      "waymark-sheet",
      await collectWaymarkSheetDocs({
        store,
        contextSyncStatePath,
        liveSheets,
        oauthTokenPath,
        limit: limits.waymark ?? 35,
      })
    );
  }
  if (requested.has("drive") || requested.has("google-drive")) {
    push(
      "google-drive",
      await collectDriveTextDocs({
        driveIndexDbPath,
        contextSyncStatePath,
        oauthTokenPath,
        hydrateDrive,
        hydrateLimit: limits.hydrateDrive ?? 20,
        limit: limits.drive ?? 30,
      })
    );
  }
  if (requested.has("video") || requested.has("video-studio")) {
    push("video-studio", collectVideoStudioDocs({ videoProjectsDir, limit: limits.video ?? 30 }));
  }
  if (requested.has("agent") || requested.has("agent-output")) {
    push(
      "agent-output",
      collectAgentOutputDocs({ callsDbPath, chronoDbPath, threadsPath, limit: limits.agent ?? 30 })
    );
  }
  if (requested.has("blink-book") || requested.has("book") || requested.has("blink")) {
    push("blink-book", collectBlinkBookDocs({ repoRoot, blinkBookPath, limit: limits.blinkBook ?? 40 }));
  }

  return { docs, counts };
}

module.exports = {
  isSensitiveOrExcluded,
  collectPocketCallDocs,
  collectDiaryDocs,
  collectRepoDocs,
  collectWaymarkSheetDocs,
  collectDriveTextDocs,
  collectVideoStudioDocs,
  collectAgentOutputDocs,
  collectBlinkBookDocs,
  parseBlinkBookChapters,
  resolveBlinkBookPath,
  collectAllDiscourseSources,
  sha16,
};
