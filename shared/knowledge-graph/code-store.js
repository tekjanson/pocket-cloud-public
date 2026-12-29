"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

let sqliteMod = null;
try {
  // Concatenate prefix so Node v16 static checks do not fail on node:sqlite
  sqliteMod = require("node:" + "sqlite");
} catch {
  sqliteMod = null;
}

const DEFAULT_CODE_DB = path.join(
  os.homedir(),
  ".cluster",
  "data",
  "knowledge-graph",
  "code-graph.db"
);

function ensureCodeSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS code_meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS code_files (
      file_path TEXT PRIMARY KEY,
      owner_node_id TEXT NOT NULL,
      lang TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      line_count INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT,
      summary TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS code_symbols (
      id TEXT PRIMARY KEY,
      file_path TEXT NOT NULL,
      owner_node_id TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      line_start INTEGER NOT NULL DEFAULT 1,
      exported INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS code_refs (
      id TEXT PRIMARY KEY,
      from_file TEXT NOT NULL,
      to_file TEXT NOT NULL,
      ref_kind TEXT NOT NULL,
      spec TEXT NOT NULL DEFAULT '',
      line_start INTEGER NOT NULL DEFAULT 1,
      evidence TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS code_bridges (
      id TEXT PRIMARY KEY,
      bridge_kind TEXT NOT NULL,
      subtype TEXT NOT NULL,
      family TEXT NOT NULL,
      kg_edge_hint TEXT NOT NULL DEFAULT 'BRIDGES_TO',
      contract_key TEXT NOT NULL DEFAULT '',
      from_file TEXT NOT NULL,
      to_file TEXT NOT NULL,
      from_owner TEXT NOT NULL,
      to_owner TEXT NOT NULL,
      from_line INTEGER NOT NULL DEFAULT 1,
      to_line INTEGER NOT NULL DEFAULT 1,
      confidence REAL NOT NULL DEFAULT 0.8,
      rationale TEXT NOT NULL DEFAULT '',
      evidence TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS code_embeddings (
      file_path TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT NOT NULL DEFAULT '',
      vector BLOB NOT NULL,
      updated_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_code_files_owner ON code_files(owner_node_id);
    CREATE INDEX IF NOT EXISTS idx_code_symbols_file ON code_symbols(file_path);
    CREATE INDEX IF NOT EXISTS idx_code_symbols_name ON code_symbols(name);
    CREATE INDEX IF NOT EXISTS idx_code_refs_from ON code_refs(from_file);
    CREATE INDEX IF NOT EXISTS idx_code_refs_to ON code_refs(to_file);
    CREATE INDEX IF NOT EXISTS idx_code_bridges_from ON code_bridges(from_file);
    CREATE INDEX IF NOT EXISTS idx_code_bridges_to ON code_bridges(to_file);
    CREATE INDEX IF NOT EXISTS idx_code_bridges_kind ON code_bridges(bridge_kind);
    CREATE INDEX IF NOT EXISTS idx_code_bridges_contract ON code_bridges(contract_key);

    CREATE VIRTUAL TABLE IF NOT EXISTS code_fts USING fts5(
      file_path,
      owner_node_id,
      symbols_text,
      contracts_text,
      bridges_text
    );
  `);
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function encodeFloat32Vector(vec) {
  const arr = Float32Array.from(Array.isArray(vec) ? vec.map((x) => Number(x) || 0) : []);
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
}

function decodeFloat32Vector(blob) {
  if (!blob) return null;
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  if (buf.byteLength < 4 || buf.byteLength % 4 !== 0) return null;
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

function cosineSimilarityTyped(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

const FTS_STOPWORDS = new Set([
  "how", "does", "what", "where", "when", "why", "who", "which",
  "the", "and", "for", "with", "this", "that", "these", "those",
  "from", "into", "about", "onto", "over", "under", "your", "our",
  "are", "can", "could", "would", "should", "will", "was", "were",
  "been", "have", "has", "had", "not", "but", "work", "works",
  "working", "tell", "show", "find", "give", "use", "using", "used",
  "check", "fix", "make", "get", "run", "running", "like", "just",
]);

function extractSearchTokens(raw) {
  const all = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_./:-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const meaningful = all.filter((t) => !FTS_STOPWORDS.has(t));
  return Array.from(new Set(meaningful.length ? meaningful : all)).slice(0, 10);
}

function toFtsQuery(raw, op = "AND") {
  const tokens = extractSearchTokens(raw);
  if (!tokens.length) return "";
  return tokens.map((t) => `"${t.replace(/"/g, "")}"*`).join(` ${op} `);
}

/**
 * Federated SQLite WAL store for repository code topology & GUMBridge-typed contract bridges.
 * Designed to live alongside `knowledge-graph.db` and `doc-discourse.db` via ATTACH DATABASE.
 */
function createCodeStore(dbPath = null) {
  const resolvedPath = dbPath || process.env.POCKET_CLOUD_CODE_DB || DEFAULT_CODE_DB;

  function isAvailable() {
    return Boolean(sqliteMod && typeof sqliteMod.DatabaseSync === "function" && resolvedPath);
  }

  function openDb({ readOnly = false } = {}) {
    if (!isAvailable()) return null;
    if (readOnly && !fs.existsSync(resolvedPath)) return null;
    if (!readOnly) {
      fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    }
    const db = new sqliteMod.DatabaseSync(resolvedPath, readOnly ? { readOnly: true } : {});
    if (!readOnly) ensureCodeSchema(db);
    return db;
  }

  function getMeta(db, key) {
    const row = db.prepare("SELECT value FROM code_meta WHERE key = ?").get(key);
    return row ? row.value : null;
  }

  function setMeta(db, key, value) {
    db.prepare(
      "INSERT INTO code_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(key, value === null || value === undefined ? "" : String(value));
  }

  function replaceIndex(indexResult = {}) {
    const db = openDb({ readOnly: false });
    if (!db) return { ok: false, error: "SQLite unavailable" };
    const meta = indexResult.meta || {};
    const files = Array.isArray(indexResult.files) ? indexResult.files : [];
    const symbols = Array.isArray(indexResult.symbols) ? indexResult.symbols : [];
    const refs = Array.isArray(indexResult.refs) ? indexResult.refs : [];
    const bridges = Array.isArray(indexResult.bridges) ? indexResult.bridges : [];

    // Precompute FTS texts per file
    const symByFile = new Map();
    for (const s of symbols) {
      if (!symByFile.has(s.filePath)) symByFile.set(s.filePath, []);
      symByFile.get(s.filePath).push(s.name);
    }
    const contractsByFile = new Map();
    const bridgesTextByFile = new Map();
    for (const b of bridges) {
      for (const fp of [b.fromFile, b.toFile]) {
        if (!contractsByFile.has(fp)) contractsByFile.set(fp, new Set());
        contractsByFile.get(fp).add(b.contractKey);
        if (!bridgesTextByFile.has(fp)) bridgesTextByFile.set(fp, []);
        bridgesTextByFile.get(fp).push(`${b.bridgeKind} ${b.contractKey} ${b.rationale}`);
      }
    }

    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec("DELETE FROM code_files");
      db.exec("DELETE FROM code_symbols");
      db.exec("DELETE FROM code_refs");
      db.exec("DELETE FROM code_bridges");
      db.exec("DELETE FROM code_fts");

      const insFile = db.prepare(`
        INSERT OR REPLACE INTO code_files (file_path, owner_node_id, lang, size_bytes, line_count, content_hash, summary)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const insFts = db.prepare(`
        INSERT INTO code_fts (file_path, owner_node_id, symbols_text, contracts_text, bridges_text)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const f of files) {
        insFile.run(
          f.filePath,
          f.ownerNodeId,
          f.lang,
          Number(f.sizeBytes) || 0,
          Number(f.lineCount) || 0,
          f.contentHash || "",
          f.summary || ""
        );
        insFts.run(
          f.filePath,
          f.ownerNodeId,
          (symByFile.get(f.filePath) || []).join(" "),
          Array.from(contractsByFile.get(f.filePath) || []).join(" "),
          (bridgesTextByFile.get(f.filePath) || []).slice(0, 60).join(" ")
        );
      }

      const insSym = db.prepare(`
        INSERT OR REPLACE INTO code_symbols (id, file_path, owner_node_id, name, kind, line_start, exported)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of symbols) {
        insSym.run(
          s.id,
          s.filePath,
          s.ownerNodeId,
          s.name,
          s.kind,
          Number(s.lineStart) || 1,
          s.exported ? 1 : 0
        );
      }

      const insRef = db.prepare(`
        INSERT OR REPLACE INTO code_refs (id, from_file, to_file, ref_kind, spec, line_start, evidence)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const r of refs) {
        insRef.run(
          r.id,
          r.fromFile,
          r.toFile,
          r.refKind,
          r.spec || "",
          Number(r.lineStart) || 1,
          r.evidence || ""
        );
      }

      const insBr = db.prepare(`
        INSERT OR REPLACE INTO code_bridges
          (id, bridge_kind, subtype, family, kg_edge_hint, contract_key, from_file, to_file, from_owner, to_owner, from_line, to_line, confidence, rationale, evidence)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const b of bridges) {
        insBr.run(
          b.id,
          b.bridgeKind,
          b.subtype || "entity-associative",
          b.family || "entity",
          b.kgEdgeHint || "BRIDGES_TO",
          b.contractKey || "",
          b.fromFile,
          b.toFile,
          b.fromOwner,
          b.toOwner,
          Number(b.fromLine) || 1,
          Number(b.toLine) || 1,
          Number(b.confidence) || 0.8,
          b.rationale || "",
          b.evidence || ""
        );
      }

      setMeta(db, "indexedAt", meta.indexedAt || new Date().toISOString());
      setMeta(db, "gitHead", meta.gitHead || "");
      setMeta(db, "rootDir", meta.rootDir || "");
      setMeta(db, "durationMs", Number(meta.durationMs) || 0);
      setMeta(db, "bridgeCountsByKind", JSON.stringify(meta.bridgeCountsByKind || {}));
      if (indexResult.contractAudit && typeof indexResult.contractAudit === "object") {
        setMeta(db, "contractAuditJson", JSON.stringify(indexResult.contractAudit));
      }

      if (Array.isArray(indexResult.embeddings)) {
        db.exec("DELETE FROM code_embeddings");
        const insEmb = db.prepare(`
          INSERT OR REPLACE INTO code_embeddings (file_path, model, dims, content_hash, vector, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        const nowIso = new Date().toISOString();
        for (const e of indexResult.embeddings) {
          if (!e || !e.filePath || !e.vectorBase64) continue;
          const buf = Buffer.from(e.vectorBase64, "base64");
          if (buf.byteLength < 4 || buf.byteLength % 4 !== 0) continue;
          insEmb.run(
            e.filePath,
            e.model || "nomic-embed-text",
            Number(e.dims) || buf.byteLength / 4,
            e.contentHash || "",
            buf,
            e.updatedAt || nowIso
          );
        }
      } else {
        // Drop embeddings for files that no longer exist or changed hash
        db.exec(`
          DELETE FROM code_embeddings
          WHERE file_path NOT IN (SELECT file_path FROM code_files)
             OR content_hash != COALESCE((SELECT content_hash FROM code_files cf WHERE cf.file_path = code_embeddings.file_path), '')
        `);
      }

      db.exec("COMMIT");
      return { ok: true, stats: getStats() };
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    } finally {
      db.close();
    }
  }

  function getStats() {
    if (!isAvailable() || !fs.existsSync(resolvedPath)) {
      return {
        available: isAvailable(),
        exists: false,
        dbPath: resolvedPath,
        fileCount: 0,
        symbolCount: 0,
        refCount: 0,
        bridgeCount: 0,
        bridgeCountsByKind: {},
        indexedAt: null,
        gitHead: null,
      };
    }
    const db = openDb({ readOnly: true });
    if (!db) {
      return { available: false, exists: false, dbPath: resolvedPath, fileCount: 0, symbolCount: 0, refCount: 0, bridgeCount: 0 };
    }
    try {
      const fileCount = db.prepare("SELECT COUNT(*) AS c FROM code_files").get().c;
      const symbolCount = db.prepare("SELECT COUNT(*) AS c FROM code_symbols").get().c;
      const refCount = db.prepare("SELECT COUNT(*) AS c FROM code_refs").get().c;
      const bridgeCount = db.prepare("SELECT COUNT(*) AS c FROM code_bridges").get().c;
      let embeddingCount = 0;
      try {
        embeddingCount = db.prepare("SELECT COUNT(*) AS c FROM code_embeddings").get().c;
      } catch {}
      const byKindRows = db.prepare("SELECT bridge_kind, COUNT(*) AS c FROM code_bridges GROUP BY bridge_kind").all();
      const bridgeCountsByKind = {};
      for (const r of byKindRows) bridgeCountsByKind[r.bridge_kind] = r.c;
      return {
        available: true,
        exists: true,
        dbPath: resolvedPath,
        fileCount,
        symbolCount,
        refCount,
        bridgeCount,
        embeddingCount,
        bridgeCountsByKind,
        indexedAt: getMeta(db, "indexedAt") || null,
        gitHead: getMeta(db, "gitHead") || null,
      };
    } catch {
      return { available: true, exists: true, dbPath: resolvedPath, fileCount: 0, symbolCount: 0, refCount: 0, bridgeCount: 0, bridgeCountsByKind: {} };
    } finally {
      db.close();
    }
  }

  function listFiles({ ownerNodeId = null, lang = null, query = null, limit = 120 } = {}) {
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const where = [];
      const params = [];
      if (ownerNodeId) {
        where.push("f.owner_node_id = ?");
        params.push(ownerNodeId);
      }
      if (lang) {
        where.push("f.lang = ?");
        params.push(lang);
      }
      if (query) {
        where.push("(f.file_path LIKE ? OR f.owner_node_id LIKE ? OR f.summary LIKE ?)");
        const like = `%${query}%`;
        params.push(like, like, like);
      }
      const sql = `
        SELECT f.file_path, f.owner_node_id, f.lang, f.size_bytes, f.line_count, f.summary,
          (SELECT COUNT(*) FROM code_symbols s WHERE s.file_path = f.file_path) AS symbol_count,
          (SELECT COUNT(*) FROM code_bridges b WHERE b.from_file = f.file_path OR b.to_file = f.file_path) AS bridge_count
        FROM code_files f
        ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY bridge_count DESC, symbol_count DESC, f.file_path ASC
        LIMIT ?
      `;
      params.push(Math.max(1, Math.min(500, Number(limit) || 120)));
      return db.prepare(sql).all(...params).map((r) => ({
        filePath: r.file_path,
        ownerNodeId: r.owner_node_id,
        lang: r.lang,
        sizeBytes: r.size_bytes,
        lineCount: r.line_count,
        summary: r.summary,
        symbolCount: r.symbol_count,
        bridgeCount: r.bridge_count,
      }));
    } finally {
      db.close();
    }
  }

  function getFileDetail(filePath) {
    const db = openDb({ readOnly: true });
    if (!db) return null;
    try {
      const clean = String(filePath || "").replace(/\\/g, "/").replace(/^\.\/+/, "");
      const f = db.prepare("SELECT * FROM code_files WHERE file_path = ?").get(clean);
      if (!f) return null;
      const symbols = db
        .prepare("SELECT id, name, kind, line_start, exported FROM code_symbols WHERE file_path = ? ORDER BY line_start ASC")
        .all(clean)
        .map((s) => ({ id: s.id, name: s.name, kind: s.kind, lineStart: s.line_start, exported: Boolean(s.exported) }));
      const outboundRefs = db
        .prepare("SELECT from_file, to_file, ref_kind, spec, line_start, evidence FROM code_refs WHERE from_file = ? ORDER BY line_start ASC LIMIT 80")
        .all(clean)
        .map((r) => ({ fromFile: r.from_file, toFile: r.to_file, refKind: r.ref_kind, spec: r.spec, lineStart: r.line_start, evidence: r.evidence }));
      const inboundRefs = db
        .prepare("SELECT from_file, to_file, ref_kind, spec, line_start, evidence FROM code_refs WHERE to_file = ? ORDER BY from_file ASC LIMIT 80")
        .all(clean)
        .map((r) => ({ fromFile: r.from_file, toFile: r.to_file, refKind: r.ref_kind, spec: r.spec, lineStart: r.line_start, evidence: r.evidence }));
      const outboundBridges = db
        .prepare("SELECT * FROM code_bridges WHERE from_file = ? ORDER BY confidence DESC, bridge_kind ASC LIMIT 80")
        .all(clean)
        .map(mapBridgeRow);
      const inboundBridges = db
        .prepare("SELECT * FROM code_bridges WHERE to_file = ? ORDER BY confidence DESC, bridge_kind ASC LIMIT 80")
        .all(clean)
        .map(mapBridgeRow);
      return {
        filePath: f.file_path,
        ownerNodeId: f.owner_node_id,
        lang: f.lang,
        sizeBytes: f.size_bytes,
        lineCount: f.line_count,
        contentHash: f.content_hash,
        summary: f.summary,
        symbols,
        outboundRefs,
        inboundRefs,
        outboundBridges,
        inboundBridges,
      };
    } finally {
      db.close();
    }
  }

  function mapBridgeRow(r) {
    return {
      id: r.id,
      bridgeKind: r.bridge_kind,
      subtype: r.subtype,
      family: r.family,
      kgEdgeHint: r.kg_edge_hint,
      contractKey: r.contract_key,
      fromFile: r.from_file,
      toFile: r.to_file,
      fromOwner: r.from_owner,
      toOwner: r.to_owner,
      fromLine: r.from_line,
      toLine: r.to_line,
      confidence: r.confidence,
      rationale: r.rationale,
      evidence: r.evidence,
    };
  }

  function listBridges({ bridgeKind = null, subtype = null, ownerNodeId = null, query = null, limit = 120 } = {}) {
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const where = [];
      const params = [];
      if (bridgeKind) {
        where.push("bridge_kind = ?");
        params.push(bridgeKind);
      }
      if (subtype) {
        where.push("subtype = ?");
        params.push(subtype);
      }
      if (ownerNodeId) {
        where.push("(from_owner = ? OR to_owner = ?)");
        params.push(ownerNodeId, ownerNodeId);
      }
      if (query) {
        where.push("(contract_key LIKE ? OR from_file LIKE ? OR to_file LIKE ? OR rationale LIKE ?)");
        const like = `%${query}%`;
        params.push(like, like, like, like);
      }
      const sql = `
        SELECT * FROM code_bridges
        ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY confidence DESC, bridge_kind ASC, contract_key ASC
        LIMIT ?
      `;
      params.push(Math.max(1, Math.min(500, Number(limit) || 120)));
      return db.prepare(sql).all(...params).map(mapBridgeRow);
    } finally {
      db.close();
    }
  }

  function searchCode(query, { limit = 25 } = {}) {
    const q = String(query || "").trim();
    if (!q) return [];
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const maxRows = Math.max(1, Math.min(100, Number(limit) || 25));
      for (const op of ["AND", "OR"]) {
        const ftsQ = toFtsQuery(q, op);
        if (!ftsQ) break;
        try {
          const rows = db
            .prepare(`
              SELECT cf.file_path, cf.owner_node_id, cf.lang, cf.summary,
                     snippet(code_fts, 3, '[', ']', '…', 10) AS contract_snip,
                     bm25(code_fts) AS rank
              FROM code_fts
              JOIN code_files cf ON cf.file_path = code_fts.file_path
              WHERE code_fts MATCH ?
              ORDER BY rank ASC
              LIMIT ?
            `)
            .all(ftsQ, maxRows);
          if (rows.length > 0) {
            return rows.map((r) => ({
              filePath: r.file_path,
              ownerNodeId: r.owner_node_id,
              lang: r.lang,
              summary: r.summary,
              snippet: r.contract_snip || r.summary,
            }));
          }
        } catch {}
      }
      const like = `%${q}%`;
      return db
        .prepare(`
          SELECT file_path, owner_node_id, lang, summary
          FROM code_files
          WHERE file_path LIKE ? OR summary LIKE ? OR owner_node_id LIKE ?
          LIMIT ?
        `)
        .all(like, like, like, maxRows)
        .map((r) => ({
          filePath: r.file_path,
          ownerNodeId: r.owner_node_id,
          lang: r.lang,
          summary: r.summary,
          snippet: r.summary,
        }));
    } finally {
      db.close();
    }
  }

  /**
   * Recursive cross-stack blast radius using SQLite WITH RECURSIVE over both
   * direct code_refs (imports/loadShared) and implicit GUMBridge code_bridges.
   */
  function traceCodeImpact(target, { maxDepth = 4, limit = 120 } = {}) {
    const q = String(target || "").trim();
    if (!q) return { target: q, seeds: [], impactedFiles: [], impactedOwners: [], paths: [], truncated: false };
    const db = openDb({ readOnly: true });
    if (!db) return { target: q, seeds: [], impactedFiles: [], impactedOwners: [], paths: [], truncated: false };
    const depthCap = Math.max(1, Math.min(6, Number(maxDepth) || 4));
    const rowLimit = Math.max(10, Math.min(300, Number(limit) || 120));

    try {
      const seedSet = new Set();
      const exactFile = db.prepare("SELECT file_path FROM code_files WHERE file_path = ?").get(q);
      if (exactFile) seedSet.add(exactFile.file_path);

      if (seedSet.size === 0) {
        const ownerRows = db.prepare("SELECT file_path FROM code_files WHERE owner_node_id = ? LIMIT 30").all(q);
        for (const r of ownerRows) seedSet.add(r.file_path);
      }
      const brRows = db
        .prepare("SELECT from_file, to_file FROM code_bridges WHERE contract_key = ? OR contract_key LIKE ? LIMIT 40")
        .all(q, `%${q}%`);
      for (const r of brRows) {
        seedSet.add(r.from_file);
        seedSet.add(r.to_file);
      }
      if (seedSet.size === 0) {
        const symRows = db.prepare("SELECT file_path FROM code_symbols WHERE name = ? LIMIT 20").all(q);
        for (const r of symRows) seedSet.add(r.file_path);
      }
      if (seedSet.size === 0) {
        const fRows = db.prepare("SELECT file_path FROM code_files WHERE file_path LIKE ? LIMIT 15").all(`%${q}%`);
        for (const r of fRows) seedSet.add(r.file_path);
      }

      const seeds = Array.from(seedSet).slice(0, 20);
      if (seeds.length === 0) {
        return { target: q, seeds: [], impactedFiles: [], impactedOwners: [], paths: [], truncated: false };
      }

      const placeholders = seeds.map(() => "?").join(", ");
      const sql = `
        WITH RECURSIVE
        edges(src, dst, kind, contract) AS (
          SELECT from_file, to_file, ref_kind, spec FROM code_refs
          UNION
          SELECT to_file, from_file, 'rev:' || ref_kind, spec FROM code_refs
          UNION
          SELECT from_file, to_file, bridge_kind, contract_key FROM code_bridges
          UNION
          SELECT to_file, from_file, 'rev:' || bridge_kind, contract_key FROM code_bridges
        ),
        walk(node, depth, via_kind, via_contract, path_str) AS (
          SELECT file_path, 0, 'seed', ?, file_path
          FROM code_files
          WHERE file_path IN (${placeholders})
          UNION
          SELECT e.dst, w.depth + 1, e.kind, e.contract, w.path_str || ' -> ' || e.dst
          FROM walk w
          JOIN edges e ON e.src = w.node
          WHERE w.depth < ?
            AND instr(w.path_str, e.dst) = 0
        )
        SELECT node, MIN(depth) AS depth, via_kind, via_contract, path_str
        FROM walk
        GROUP BY node
        ORDER BY depth ASC, node ASC
        LIMIT ?
      `;
      const rawRows = db.prepare(sql).all(q, ...seeds, depthCap, rowLimit + 1);
      const truncated = rawRows.length > rowLimit;
      const rows = rawRows.slice(0, rowLimit);

      const ownerStmt = db.prepare("SELECT owner_node_id, lang FROM code_files WHERE file_path = ?");
      const ownerSet = new Set();
      const impactedFiles = rows.map((r) => {
        const meta = ownerStmt.get(r.node);
        const ownerNodeId = meta ? meta.owner_node_id : (r.node.startsWith("discourse:") ? r.node : "external");
        ownerSet.add(ownerNodeId);
        return {
          filePath: r.node,
          ownerNodeId,
          lang: meta ? meta.lang : "doc",
          depth: r.depth,
          viaKind: r.via_kind,
          viaContract: r.via_contract,
        };
      });

      const paths = rows.slice(0, 40).map((r) => ({
        target: r.node,
        depth: r.depth,
        viaKind: r.via_kind,
        viaContract: r.via_contract,
        path: r.path_str,
      }));

      return {
        target: q,
        seeds,
        maxDepth: depthCap,
        impactedFiles,
        impactedOwners: Array.from(ownerSet).sort(),
        paths,
        truncated,
      };
    } finally {
      db.close();
    }
  }

  /**
   * Federate code-graph.db with core knowledge-graph.db via SQLite ATTACH DATABASE.
   */
  function federatedJoinWithCore(coreDbPath, { ownerNodeId = null, limit = 60 } = {}) {
    if (!isAvailable() || !fs.existsSync(resolvedPath) || !coreDbPath || !fs.existsSync(coreDbPath)) {
      return [];
    }
    const db = openDb({ readOnly: false });
    if (!db) return [];
    try {
      db.prepare("ATTACH DATABASE ? AS core").run(path.resolve(coreDbPath));
      const params = [];
      let filterSql = "";
      if (ownerNodeId) {
        filterSql = "WHERE cf.owner_node_id = ?";
        params.push(ownerNodeId);
      }
      params.push(Math.max(1, Math.min(200, Number(limit) || 60)));
      const rows = db
        .prepare(`
          SELECT
            cf.owner_node_id,
            n.label AS core_label,
            n.type AS core_type,
            COUNT(DISTINCT cf.file_path) AS file_count,
            COALESCE((SELECT COUNT(*) FROM code_symbols s WHERE s.owner_node_id = cf.owner_node_id), 0) AS symbol_count,
            COALESCE((SELECT COUNT(*) FROM code_bridges b WHERE b.from_owner = cf.owner_node_id OR b.to_owner = cf.owner_node_id), 0) AS bridge_count
          FROM code_files cf
          LEFT JOIN core.nodes n ON n.id = cf.owner_node_id
          ${filterSql}
          GROUP BY cf.owner_node_id
          ORDER BY bridge_count DESC, file_count DESC
          LIMIT ?
        `)
        .all(...params);
      return rows.map((r) => ({
        ownerNodeId: r.owner_node_id,
        coreLabel: r.core_label || r.owner_node_id,
        coreType: r.core_type || "repo",
        fileCount: r.file_count,
        symbolCount: r.symbol_count,
        bridgeCount: r.bridge_count,
      }));
    } catch {
      return [];
    } finally {
      try {
        db.exec("DETACH DATABASE core");
      } catch {}
      db.close();
    }
  }

  function listCrossOwnerBridges({ limit = 250 } = {}) {
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      return db
        .prepare(`
          SELECT from_owner, to_owner, bridge_kind, subtype, family, kg_edge_hint,
                 COUNT(*) AS cnt, MAX(confidence) AS max_conf,
                 GROUP_CONCAT(DISTINCT contract_key) AS contracts_csv
          FROM code_bridges
          WHERE from_owner != to_owner
          GROUP BY from_owner, to_owner, bridge_kind
          ORDER BY cnt DESC
          LIMIT ?
        `)
        .all(Math.max(1, Math.min(1000, Number(limit) || 250)))
        .map((r) => ({
          fromOwner: r.from_owner,
          toOwner: r.to_owner,
          bridgeKind: r.bridge_kind,
          subtype: r.subtype,
          family: r.family,
          kgEdgeHint: r.kg_edge_hint,
          count: r.cnt,
          confidence: Number(r.max_conf) || 0.8,
          sampleContracts: String(r.contracts_csv || "")
            .split(",")
            .filter(Boolean)
            .slice(0, 8),
        }));
    } finally {
      db.close();
    }
  }

  function upsertEmbedding({ filePath, model = "nomic-embed-text", contentHash = "", vector } = {}) {
    if (!filePath || !Array.isArray(vector) || vector.length === 0) return false;
    const db = openDb({ readOnly: false });
    if (!db) return false;
    try {
      const buf = encodeFloat32Vector(vector);
      db.prepare(`
        INSERT OR REPLACE INTO code_embeddings (file_path, model, dims, content_hash, vector, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(filePath, model, vector.length, contentHash || "", buf, new Date().toISOString());
      return true;
    } finally {
      db.close();
    }
  }

  function upsertEmbeddingsBatch(entries = []) {
    if (!Array.isArray(entries) || entries.length === 0) return 0;
    const db = openDb({ readOnly: false });
    if (!db) return 0;
    const nowIso = new Date().toISOString();
    let written = 0;
    try {
      db.exec("BEGIN IMMEDIATE");
      const stmt = db.prepare(`
        INSERT OR REPLACE INTO code_embeddings (file_path, model, dims, content_hash, vector, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const e of entries) {
        if (!e || !e.filePath || !Array.isArray(e.vector) || e.vector.length === 0) continue;
        stmt.run(
          e.filePath,
          e.model || "nomic-embed-text",
          e.vector.length,
          e.contentHash || "",
          encodeFloat32Vector(e.vector),
          nowIso
        );
        written += 1;
      }
      db.exec("COMMIT");
      return written;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    } finally {
      db.close();
    }
  }

  function getEmbeddingStats() {
    if (!isAvailable() || !fs.existsSync(resolvedPath)) {
      return { count: 0, model: null, dims: 0, updatedAt: null };
    }
    const db = openDb({ readOnly: true });
    if (!db) return { count: 0, model: null, dims: 0, updatedAt: null };
    try {
      const row = db
        .prepare("SELECT COUNT(*) AS c, MAX(model) AS model, MAX(dims) AS dims, MAX(updated_at) AS updated_at FROM code_embeddings")
        .get();
      return {
        count: Number(row && row.c) || 0,
        model: (row && row.model) || null,
        dims: Number(row && row.dims) || 0,
        updatedAt: (row && row.updated_at) || null,
      };
    } catch {
      return { count: 0, model: null, dims: 0, updatedAt: null };
    } finally {
      db.close();
    }
  }

  function listFilesNeedingEmbeddings(model = "nomic-embed-text", { force = false, limit = 2000 } = {}) {
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const maxRows = Math.max(1, Math.min(5000, Number(limit) || 2000));
      const whereSql = force
        ? ""
        : "WHERE ce.file_path IS NULL OR ce.content_hash != COALESCE(cf.content_hash, '') OR ce.model != ?";
      const params = force ? [maxRows] : [model, maxRows];
      const rows = db
        .prepare(`
          SELECT cf.file_path, cf.owner_node_id, cf.lang, cf.content_hash, cf.summary,
                 COALESCE(GROUP_CONCAT(DISTINCT s.name), '') AS symbols_csv
          FROM code_files cf
          LEFT JOIN code_embeddings ce ON ce.file_path = cf.file_path
          LEFT JOIN code_symbols s ON s.file_path = cf.file_path
          ${whereSql}
          GROUP BY cf.file_path
          ORDER BY (CASE WHEN cf.lang IN ('js','py','sh','java','kotlin','c','cpp','sql') THEN 0 ELSE 1 END) ASC,
                   cf.line_count DESC, cf.file_path ASC
          LIMIT ?
        `)
        .all(...params);
      return rows.map((r) => ({
        filePath: r.file_path,
        ownerNodeId: r.owner_node_id,
        lang: r.lang,
        contentHash: r.content_hash || "",
        summary: r.summary || "",
        symbols: String(r.symbols_csv || "")
          .split(",")
          .filter(Boolean)
          .slice(0, 24),
      }));
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  function semanticSearchCode(queryVector, { limit = 6, minScore = 0.35 } = {}) {
    if (!Array.isArray(queryVector) || queryVector.length === 0) return [];
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const qVec = Float32Array.from(queryVector.map((x) => Number(x) || 0));
      const rows = db
        .prepare(`
          SELECT ce.file_path, ce.dims, ce.vector, cf.owner_node_id, cf.lang, cf.summary
          FROM code_embeddings ce
          JOIN code_files cf ON cf.file_path = ce.file_path
          WHERE ce.dims = ?
        `)
        .all(qVec.length);
      const scored = [];
      for (const r of rows) {
        const vec = decodeFloat32Vector(r.vector);
        if (!vec || vec.length !== qVec.length) continue;
        const score = cosineSimilarityTyped(qVec, vec);
        if (score >= minScore) {
          scored.push({
            filePath: r.file_path,
            ownerNodeId: r.owner_node_id,
            lang: r.lang,
            summary: r.summary,
            snippet: r.summary,
            score: Math.round(score * 10000) / 10000,
            matchSource: "embedding",
          });
        }
      }
      scored.sort((a, b) => b.score - a.score);
      return scored.slice(0, Math.max(1, Math.min(50, Number(limit) || 6)));
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  function saveContractAudit(audit) {
    if (!audit || typeof audit !== "object") return false;
    const db = openDb({ readOnly: false });
    if (!db) return false;
    try {
      setMeta(db, "contractAuditJson", JSON.stringify(audit));
      return true;
    } finally {
      db.close();
    }
  }

  function getContractAudit() {
    if (!isAvailable() || !fs.existsSync(resolvedPath)) return null;
    const db = openDb({ readOnly: true });
    if (!db) return null;
    try {
      return safeJsonParse(getMeta(db, "contractAuditJson"), null);
    } finally {
      db.close();
    }
  }

  function exportSyncBundle() {
    const db = openDb({ readOnly: true });
    if (!db) return null;
    try {
      const files = db.prepare("SELECT * FROM code_files").all().map((r) => ({
        filePath: r.file_path,
        ownerNodeId: r.owner_node_id,
        lang: r.lang,
        sizeBytes: r.size_bytes,
        lineCount: r.line_count,
        contentHash: r.content_hash,
        summary: r.summary,
      }));
      const symbols = db.prepare("SELECT * FROM code_symbols").all().map((r) => ({
        id: r.id,
        filePath: r.file_path,
        ownerNodeId: r.owner_node_id,
        name: r.name,
        kind: r.kind,
        lineStart: r.line_start,
        exported: Boolean(r.exported),
      }));
      const refs = db.prepare("SELECT * FROM code_refs").all().map((r) => ({
        id: r.id,
        fromFile: r.from_file,
        toFile: r.to_file,
        refKind: r.ref_kind,
        spec: r.spec,
        lineStart: r.line_start,
        evidence: r.evidence,
      }));
      const bridges = db.prepare("SELECT * FROM code_bridges").all().map(mapBridgeRow);
      let embeddings = [];
      try {
        embeddings = db.prepare("SELECT file_path, model, dims, content_hash, vector, updated_at FROM code_embeddings").all().map((r) => ({
          filePath: r.file_path,
          model: r.model,
          dims: r.dims,
          contentHash: r.content_hash,
          updatedAt: r.updated_at,
          vectorBase64: Buffer.isBuffer(r.vector) ? r.vector.toString("base64") : Buffer.from(r.vector).toString("base64"),
        }));
      } catch {}
      const contractAudit = safeJsonParse(getMeta(db, "contractAuditJson"), null);
      return {
        meta: {
          indexedAt: getMeta(db, "indexedAt") || new Date().toISOString(),
          gitHead: getMeta(db, "gitHead") || "",
          rootDir: getMeta(db, "rootDir") || "",
          durationMs: Number(getMeta(db, "durationMs")) || 0,
          bridgeCountsByKind: safeJsonParse(getMeta(db, "bridgeCountsByKind"), {}),
        },
        files,
        symbols,
        refs,
        bridges,
        embeddings,
        contractAudit,
      };
    } finally {
      db.close();
    }
  }

  function importSyncBundle(bundle) {
    if (!bundle || !Array.isArray(bundle.files)) {
      return { ok: false, error: "Invalid code sync bundle" };
    }
    return replaceIndex(bundle);
  }

  return {
    dbPath: resolvedPath,
    isAvailable,
    replaceIndex,
    getStats,
    listFiles,
    getFileDetail,
    listBridges,
    searchCode,
    traceCodeImpact,
    federatedJoinWithCore,
    listCrossOwnerBridges,
    upsertEmbedding,
    upsertEmbeddingsBatch,
    getEmbeddingStats,
    listFilesNeedingEmbeddings,
    semanticSearchCode,
    saveContractAudit,
    getContractAudit,
    exportSyncBundle,
    importSyncBundle,
  };
}

module.exports = {
  DEFAULT_CODE_DB,
  createCodeStore,
};
