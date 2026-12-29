"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { DatabaseSync } = require("node:" + "sqlite");
const { resolveModelTier } = require("../agent-harness");

const DEFAULT_CONFIG = Object.freeze({
  mode: "active",
  minConfidence: 0.78,
  maxAutoRevisionsPerTurn: 1,
  predictorBackend: "agy",
  agyModel: resolveModelTier("json"),
  ollamaModel: "qwen2.5:3b",
  embedModel: "nomic-embed-text",
  preInvocationTopK: 4,
  stopHookTimeoutMs: 18000,
  minDraftCharsForStopReview: 140,
});

function getDefaultDataDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".cluster", "data", "user-twin");
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

function loadConfig(dataDir = getDefaultDataDir()) {
  const cfgPath = path.join(dataDir, "config.json");
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const merged = { ...DEFAULT_CONFIG, ...(parsed && typeof parsed === "object" ? parsed : {}) };
      if (!merged.agyModel || merged.agyModel === "claude-sonnet-5-5-low") {
        merged.agyModel = DEFAULT_CONFIG.agyModel;
      }
      return merged;
    }
  } catch {}
  return { ...DEFAULT_CONFIG };
}

function saveConfig(dataDir = getDefaultDataDir(), patch = {}) {
  ensureDir(dataDir);
  const next = { ...loadConfig(dataDir), ...(patch && typeof patch === "object" ? patch : {}) };
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

function openStore(dataDir = getDefaultDataDir()) {
  ensureDir(dataDir);
  const dbPath = path.join(dataDir, "corpus.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS interactions (
      pair_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      surface TEXT NOT NULL,
      domain TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      turn_index INTEGER NOT NULL DEFAULT 1,
      user_request TEXT NOT NULL,
      assistant_draft TEXT NOT NULL,
      actual_user_reply TEXT NOT NULL,
      reaction_class TEXT NOT NULL,
      is_pushback INTEGER NOT NULL DEFAULT 0,
      pushback_signals_json TEXT NOT NULL DEFAULT '[]',
      embedding_json TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_interactions_ts ON interactions(timestamp);
    CREATE INDEX IF NOT EXISTS idx_interactions_domain ON interactions(domain);
    CREATE INDEX IF NOT EXISTS idx_interactions_pushback ON interactions(is_pushback);

    CREATE TABLE IF NOT EXISTS predictions (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'stop_hook',
      domain TEXT NOT NULL DEFAULT 'general',
      user_request TEXT NOT NULL,
      assistant_draft TEXT NOT NULL,
      predicted_reaction TEXT NOT NULL,
      predicted_pushback INTEGER NOT NULL DEFAULT 0,
      needs_revision INTEGER NOT NULL DEFAULT 0,
      confidence REAL NOT NULL DEFAULT 0,
      predicted_reply TEXT NOT NULL DEFAULT '',
      blind_spots_json TEXT NOT NULL DEFAULT '[]',
      suggested_fixes_json TEXT NOT NULL DEFAULT '[]',
      actual_reply TEXT NOT NULL DEFAULT '',
      actual_reaction TEXT NOT NULL DEFAULT '',
      actual_pushback INTEGER,
      matched_pushback INTEGER,
      resolved_at TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_predictions_conv ON predictions(conversation_id, created_at);

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  return { db, dbPath, dataDir };
}

function upsertInteractions(db, pairs = []) {
  const stmt = db.prepare(`
    INSERT INTO interactions (
      pair_id, session_id, surface, domain, timestamp, turn_index,
      user_request, assistant_draft, actual_user_reply,
      reaction_class, is_pushback, pushback_signals_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pair_id) DO UPDATE SET
      surface = excluded.surface,
      domain = excluded.domain,
      timestamp = excluded.timestamp,
      user_request = excluded.user_request,
      assistant_draft = excluded.assistant_draft,
      actual_user_reply = excluded.actual_user_reply,
      reaction_class = excluded.reaction_class,
      is_pushback = excluded.is_pushback,
      pushback_signals_json = excluded.pushback_signals_json
  `);

  let insertedOrUpdated = 0;
  db.exec("BEGIN");
  try {
    for (const p of pairs) {
      stmt.run(
        p.pairId,
        p.sessionId,
        p.surface,
        p.domain,
        p.timestamp,
        p.turnIndex,
        p.userRequest,
        p.assistantDraft,
        p.actualUserReply,
        p.reactionClass,
        p.isPushback ? 1 : 0,
        JSON.stringify(p.pushbackSignals || [])
      );
      insertedOrUpdated++;
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return { upserted: insertedOrUpdated };
}

function pruneInteractionsExcept(db, keepPairIds = []) {
  const keepSet = new Set(keepPairIds);
  const existing = db.prepare("SELECT pair_id FROM interactions").all();
  const delStmt = db.prepare("DELETE FROM interactions WHERE pair_id = ?");
  let deleted = 0;
  db.exec("BEGIN");
  try {
    for (const r of existing) {
      if (!keepSet.has(r.pair_id)) {
        delStmt.run(r.pair_id);
        deleted++;
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return { deleted };
}

function setMeta(db, key, value) {
  const valStr = typeof value === "string" ? value : JSON.stringify(value);
  db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(String(key), valStr);
}

function getMeta(db, key, fallback = null) {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(String(key));
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}

function getCorpusStats(db) {
  const total = db.prepare("SELECT COUNT(*) as c FROM interactions").get().c;
  const embedded = db.prepare("SELECT COUNT(*) as c FROM interactions WHERE embedding_json != ''").get().c;
  const pushbackCount = db.prepare("SELECT COUNT(*) as c FROM interactions WHERE is_pushback = 1").get().c;
  const bySurface = db
    .prepare("SELECT surface, COUNT(*) as count, SUM(is_pushback) as pushbacks FROM interactions GROUP BY surface ORDER BY count DESC")
    .all();
  const byDomain = db
    .prepare("SELECT domain, COUNT(*) as count, SUM(is_pushback) as pushbacks FROM interactions GROUP BY domain ORDER BY count DESC")
    .all();
  const byReaction = db
    .prepare("SELECT reaction_class as reactionClass, COUNT(*) as count FROM interactions GROUP BY reaction_class ORDER BY count DESC")
    .all();
  const predictionsTotal = db.prepare("SELECT COUNT(*) as c FROM predictions").get().c;
  const predictionsResolved = db.prepare("SELECT COUNT(*) as c FROM predictions WHERE resolved_at != ''").get().c;
  const predictionsMatched = db.prepare("SELECT COUNT(*) as c FROM predictions WHERE matched_pushback = 1").get().c;

  return {
    totalPairs: total,
    embeddedPairs: embedded,
    pushbackCount,
    pushbackRate: total > 0 ? Number((pushbackCount / total).toFixed(3)) : 0,
    bySurface,
    byDomain,
    byReaction,
    predictions: {
      total: predictionsTotal,
      resolved: predictionsResolved,
      matchedPushback: predictionsMatched,
      accuracy: predictionsResolved > 0 ? Number((predictionsMatched / predictionsResolved).toFixed(3)) : null,
    },
  };
}

function hydrateRow(row) {
  if (!row) return null;
  let signals = [];
  try {
    signals = JSON.parse(row.pushback_signals_json || "[]");
  } catch {}
  let embedding = null;
  if (row.embedding_json) {
    try {
      const vec = JSON.parse(row.embedding_json);
      if (Array.isArray(vec) && vec.length > 0) embedding = vec;
    } catch {}
  }
  return {
    pairId: row.pair_id,
    sessionId: row.session_id,
    surface: row.surface,
    domain: row.domain,
    timestamp: row.timestamp,
    turnIndex: row.turn_index,
    userRequest: row.user_request,
    assistantDraft: row.assistant_draft,
    actualUserReply: row.actual_user_reply,
    reactionClass: row.reaction_class,
    isPushback: Boolean(row.is_pushback),
    pushbackSignals: signals,
    embedding,
  };
}

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3);
}

function lexicalSimilarity(queryTokens, candidateText) {
  if (!queryTokens.length) return 0;
  const candSet = new Set(tokenize(candidateText));
  if (!candSet.size) return 0;
  let hits = 0;
  const qSet = new Set(queryTokens);
  for (const tok of qSet) {
    if (candSet.has(tok)) hits++;
  }
  const union = qSet.size + candSet.size - hits;
  const jaccard = union > 0 ? hits / union : 0;
  const coverage = qSet.size > 0 ? hits / qSet.size : 0;
  return 0.45 * jaccard + 0.55 * coverage;
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function buildEmbeddingText(row) {
  const req = String(row.user_request || row.userRequest || "").slice(0, 420);
  const draft = String(row.assistant_draft || row.assistantDraft || "").slice(0, 420);
  const dom = row.domain || "general";
  return `[${dom}] Request: ${req}\nDraft: ${draft}`;
}

async function syncEmbeddings(db, { localAi, model = "nomic-embed-text", limit = 400, concurrency = 4, timeoutMs = 6000 } = {}) {
  if (!localAi || typeof localAi.embed !== "function") {
    return { ok: false, embedded: 0, skipped: 0, error: "localAi.embed unavailable" };
  }

  const rows = db
    .prepare("SELECT pair_id, domain, user_request, assistant_draft FROM interactions WHERE embedding_json = '' ORDER BY timestamp DESC LIMIT ?")
    .all(Math.max(1, Number(limit) || 400));

  if (!rows.length) {
    return { ok: true, embedded: 0, failed: 0, remaining: 0 };
  }

  // Quick probe on first item to fail fast if Ollama is unreachable
  const probe = await localAi.embed(buildEmbeddingText(rows[0]), { model, timeoutMs });
  if (!probe.ok || !Array.isArray(probe.vector)) {
    return { ok: false, embedded: 0, failed: rows.length, error: probe.error || "Embedding endpoint unavailable" };
  }

  const updateStmt = db.prepare("UPDATE interactions SET embedding_json = ? WHERE pair_id = ?");
  updateStmt.run(JSON.stringify(probe.vector), rows[0].pair_id);

  let embedded = 1;
  let failed = 0;
  let cursor = 1;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= rows.length) return;
      const r = rows[idx];
      try {
        const res = await localAi.embed(buildEmbeddingText(r), { model, timeoutMs });
        if (res.ok && Array.isArray(res.vector)) {
          updateStmt.run(JSON.stringify(res.vector), r.pair_id);
          embedded++;
        } else {
          failed++;
        }
      } catch {
        failed++;
      }
    }
  }

  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, rows.length - 1)) }, worker);
  await Promise.all(workers);

  const remaining = db.prepare("SELECT COUNT(*) as c FROM interactions WHERE embedding_json = ''").get().c;
  return { ok: true, embedded, failed, remaining };
}

/**
 * Retrieve top-K similar historical interaction pairs with strict chronological isolation when maxTimestamp is set.
 */
function retrieveSimilar(
  db,
  {
    queryText = "",
    queryVector = null,
    domain = "",
    topK = 5,
    onlyPushback = false,
    maxTimestamp = null,
    excludeSessionId = null,
  } = {}
) {
  const clauses = [];
  const params = [];
  if (onlyPushback) {
    clauses.push("is_pushback = 1");
  }
  if (maxTimestamp) {
    clauses.push("timestamp < ?");
    params.push(String(maxTimestamp));
  }
  if (excludeSessionId) {
    clauses.push("session_id != ?");
    params.push(String(excludeSessionId));
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(
      `SELECT pair_id, session_id, surface, domain, timestamp, turn_index, user_request, assistant_draft, actual_user_reply, reaction_class, is_pushback, pushback_signals_json, embedding_json FROM interactions ${whereSql} ORDER BY timestamp DESC LIMIT 2000`
    )
    .all(...params);

  const queryTokens = tokenize(queryText);
  const scored = [];

  for (const r of rows) {
    const item = hydrateRow(r);
    const lex = lexicalSimilarity(queryTokens, `${item.userRequest} ${item.assistantDraft}`);
    const vecSim = queryVector && item.embedding ? Math.max(0, cosineSimilarity(queryVector, item.embedding)) : null;

    let score = vecSim !== null ? 0.65 * vecSim + 0.35 * lex : lex;
    if (domain && item.domain === domain) score += 0.12;
    if (onlyPushback && item.pushbackSignals.length > 0) score += 0.04;

    scored.push({ ...item, score: Number(score.toFixed(4)), lexicalScore: Number(lex.toFixed(4)), vectorScore: vecSim !== null ? Number(vecSim.toFixed(4)) : null });
  }

  scored.sort((a, b) => b.score - a.score || b.timestamp.localeCompare(a.timestamp));
  return scored.slice(0, Math.max(1, topK));
}

function recordPrediction(db, entry) {
  const id = entry.id || `pred_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  db.prepare(`
    INSERT INTO predictions (
      id, created_at, conversation_id, source, domain,
      user_request, assistant_draft, predicted_reaction,
      predicted_pushback, needs_revision, confidence,
      predicted_reply, blind_spots_json, suggested_fixes_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    entry.createdAt || new Date().toISOString(),
    String(entry.conversationId || "unknown"),
    String(entry.source || "stop_hook"),
    String(entry.domain || "general"),
    String(entry.userRequest || "").slice(0, 2000),
    String(entry.assistantDraft || "").slice(0, 3000),
    String(entry.predictedReaction || "clarify_or_answer"),
    entry.predictedPushback ? 1 : 0,
    entry.needsRevision ? 1 : 0,
    Number(entry.confidence) || 0,
    String(entry.predictedReply || "").slice(0, 1200),
    JSON.stringify(entry.blindSpots || []),
    JSON.stringify(entry.suggestedFixes || [])
  );
  return id;
}

function resolveOpenPrediction(db, { conversationId, actualReply, actualReaction, actualPushback, dataDir = null }) {
  if (!conversationId || !actualReply) return null;
  const row = db
    .prepare(
      "SELECT * FROM predictions WHERE conversation_id = ? AND resolved_at = '' ORDER BY created_at DESC LIMIT 1"
    )
    .get(String(conversationId));
  if (!row) return null;
  if (String(actualReply).trim() === String(row.user_request).trim()) {
    return null;
  }

  const matchedPushback = Number(Boolean(actualPushback)) === Number(row.predicted_pushback) ? 1 : 0;
  const resolvedAt = new Date().toISOString();

  db.prepare(`
    UPDATE predictions SET
      actual_reply = ?,
      actual_reaction = ?,
      actual_pushback = ?,
      matched_pushback = ?,
      resolved_at = ?
    WHERE id = ?
  `).run(
    String(actualReply).slice(0, 2000),
    String(actualReaction || ""),
    actualPushback ? 1 : 0,
    matchedPushback,
    resolvedAt,
    row.id
  );

  const resolvedRecord = {
    id: row.id,
    conversationId: row.conversation_id,
    domain: row.domain,
    predictedReaction: row.predicted_reaction,
    predictedPushback: Boolean(row.predicted_pushback),
    confidence: row.confidence,
    actualReaction,
    actualPushback: Boolean(actualPushback),
    matchedPushback: Boolean(matchedPushback),
    predictedReply: row.predicted_reply,
    actualReply: String(actualReply).slice(0, 500),
    resolvedAt,
  };

  if (dataDir) {
    try {
      ensureDir(dataDir);
      fs.appendFileSync(path.join(dataDir, "calibration.jsonl"), JSON.stringify(resolvedRecord) + "\n", "utf8");
    } catch {}
  }

  return resolvedRecord;
}

module.exports = {
  DEFAULT_CONFIG,
  getDefaultDataDir,
  ensureDir,
  loadConfig,
  saveConfig,
  openStore,
  upsertInteractions,
  pruneInteractionsExcept,
  setMeta,
  getMeta,
  getCorpusStats,
  syncEmbeddings,
  retrieveSimilar,
  recordPrediction,
  resolveOpenPrediction,
  tokenize,
  lexicalSimilarity,
  cosineSimilarity,
  buildEmbeddingText,
};
