#!/usr/bin/env node
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createLocalAiClient } = require("../shared/app-kit/local-ai");
const kg = require("../shared/knowledge-graph");

let sqliteMod = null;
try {
  sqliteMod = require("node:" + "sqlite");
} catch {
  sqliteMod = null;
}

function sha16(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 16);
}

function collectPocketCallDocs(limit = 10) {
  const dbPath = path.join(os.homedir(), ".cluster", "data", "pocket-call", "calls.db");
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
      .all(limit);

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
        parentNodeId: `call_session:${kg.slugify(s.id) || s.id}`,
        title: s.title || `Pocket Call ${s.id}`,
        genre: "conversation",
        sourceKind: "pocket-call",
        anchorDate: (s.started_at || s.updated_at || "").slice(0, 10) || null,
        text: joined.slice(0, 4800),
      });
    }
    return docs;
  } finally {
    db.close();
  }
}

function collectDiaryDocs() {
  const dbPath = path.join(os.homedir(), ".cluster", "data", "riddles-diary", "diary.db");
  if (!sqliteMod || !fs.existsSync(dbPath)) return [];
  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
  try {
    const notebooks = db.prepare("SELECT id, title, kind, updated_at, created_at FROM notebooks ORDER BY updated_at DESC").all();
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
        parentNodeId: `notebook:${kg.slugify(nb.id) || nb.id}`,
        title: nb.title || nb.id,
        genre: "diary",
        sourceKind: "riddles-diary",
        anchorDate: (nb.updated_at || nb.created_at || "").slice(0, 10) || null,
        text: joined.slice(0, 4800),
      });
    }
    return docs;
  } finally {
    db.close();
  }
}

function collectDriveTextDocs(limit = 10) {
  const dbPath = path.join(os.homedir(), ".cluster", "data", "drive-indexer", "drive-index.db");
  if (!sqliteMod || !fs.existsSync(dbPath)) return [];
  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT f.file_id, f.name, f.modified_time, t.extracted_text
         FROM files f
         JOIN file_text t ON t.account = f.account AND t.file_id = f.file_id
         WHERE f.trashed = 0 AND length(t.extracted_text) > 120
         ORDER BY f.modified_time DESC
         LIMIT ?`
      )
      .all(limit);
    return rows.map((r) => ({
      docId: `drive_${r.file_id}`,
      parentNodeId: `drive_document:${kg.slugify(`${r.name}_${String(r.file_id).slice(-8)}`)}`,
      title: r.name,
      genre: "document",
      sourceKind: "google-drive",
      anchorDate: (r.modified_time || "").slice(0, 10) || null,
      text: String(r.extracted_text).slice(0, 5000),
    }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function collectRepoDocs(repoRoot, limit = 12) {
  const docs = [];
  const seen = new Set();
  const addDoc = (rel, title, genre = "technical") => {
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
      docs.push({
        docId: `repo_${kg.slugify(rel)}`,
        parentNodeId: rel.includes("knowledge-graph") ? "app:knowledge-graph" : "repo:docs",
        title: title || (heading && heading[1].trim()) || rel,
        genre,
        sourceKind: "repo-doc",
        anchorDate: stat.mtime.toISOString().slice(0, 10),
        text: raw.slice(0, 4200),
      });
    } catch {}
  };

  addDoc("AGENTS.md", "Pocket Cloud Operations & Runbook (AGENTS.md)", "technical");
  addDoc("docs/11-media-bus-and-knowledge-graph.md", "Media Bus & Knowledge Graph Architecture", "technical");
  addDoc("docs/13-knowledge-graph-storage-audit.md", "Knowledge Graph Storage Audit & SQLite Architecture", "technical");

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
  return docs;
}

function getArgValue(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1] !== undefined) return process.argv[idx + 1];
  return fallback;
}

async function main() {
  const repoRoot = path.resolve(__dirname, "..");
  const model = getArgValue("--model", "qwen2.5:3b");
  const mode = getArgValue("--mode", "auto");
  const callsLimit = Math.max(0, parseInt(getArgValue("--calls", "30"), 10) || 30);
  const driveLimit = Math.max(0, parseInt(getArgValue("--drive", "12"), 10) || 12);
  const docsLimit = Math.max(0, parseInt(getArgValue("--docs", "12"), 10) || 12);
  const force = process.argv.includes("--force");
  const dStore = kg.standards.createDiscourseStore();
  const localAi = createLocalAiClient();
  const { extractDocumentDiscourse } = kg.standards.gumbridge;

  const candidates = [
    ...collectPocketCallDocs(callsLimit),
    ...collectDiaryDocs(),
    ...collectDriveTextDocs(driveLimit),
    ...collectRepoDocs(repoRoot, docsLimit),
  ];

  console.log(
    `[extract-discourse] Discovered ${candidates.length} candidate docs (calls=${callsLimit}, drive=${driveLimit}, docs=${docsLimit}, mode=${mode}) -> ${dStore.dbPath}`
  );
  let extracted = 0;
  let skipped = 0;
  let totalBridges = 0;
  let totalEntities = 0;

  for (const doc of candidates) {
    const contentHash = sha16(doc.text);
    const existing = dStore.getDoc(doc.docId);
    if (!force && existing && existing.contentHash === contentHash) {
      skipped += 1;
      totalBridges += existing.bridgeCount || 0;
      totalEntities += existing.entityCount || 0;
      continue;
    }
    const res = await extractDocumentDiscourse(doc, {
      localAi,
      model,
      mode,
      maxChunks: mode === "heuristic" ? 4 : 2,
      windowChars: 1350,
      timeoutMs: 35000,
    });
    res.contentHash = contentHash;
    dStore.upsertDocumentDiscourse(res);
    extracted += 1;
    totalBridges += res.bridges.length;
    totalEntities += res.entities.length;
    console.log(
      `  + ${res.docId} [${res.genre}] entities=${res.entities.length} bridges=${res.bridges.length} (${res.extractor})`
    );
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        extracted,
        skipped,
        totalDocs: dStore.listDocs({ limit: 500 }).length,
        totalEntities,
        totalBridges,
        stats: dStore.getStats(),
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("[extract-discourse] fatal:", err);
  process.exit(1);
});
