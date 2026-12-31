"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { GUMBRIDGE_SUBTYPES } = require("./schema");

let sqliteMod = null;
try {
  // Concatenate prefix so Node v16 static checks do not fail on node:sqlite
  sqliteMod = require("node:" + "sqlite");
} catch {
  sqliteMod = null;
}

const DEFAULT_DISCOURSE_DB = path.join(
  os.homedir(),
  ".cluster",
  "data",
  "knowledge-graph",
  "doc-discourse.db"
);

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function ensureDiscourseSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS discourse_docs (
      doc_id TEXT PRIMARY KEY,
      parent_node_id TEXT,
      title TEXT NOT NULL,
      genre TEXT NOT NULL DEFAULT 'general',
      source_kind TEXT NOT NULL DEFAULT 'document',
      extractor TEXT NOT NULL DEFAULT 'ollama',
      content_hash TEXT,
      raw_text TEXT NOT NULL DEFAULT '',
      decontextualized_text TEXT NOT NULL DEFAULT '',
      entity_count INTEGER NOT NULL DEFAULT 0,
      mention_count INTEGER NOT NULL DEFAULT 0,
      bridge_count INTEGER NOT NULL DEFAULT 0,
      subtype_counts_json TEXT NOT NULL DEFAULT '{}',
      resolved_dates_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS doc_entities (
      id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL,
      entity_key TEXT NOT NULL,
      label TEXT NOT NULL,
      type TEXT NOT NULL,
      infstat TEXT NOT NULL DEFAULT 'new',
      salience REAL NOT NULL DEFAULT 0.2,
      mention_count INTEGER NOT NULL DEFAULT 1,
      bridge_in_degree INTEGER NOT NULL DEFAULT 0,
      bridge_out_degree INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS doc_mentions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT NOT NULL,
      entity_key TEXT NOT NULL,
      text TEXT NOT NULL,
      char_start INTEGER,
      char_end INTEGER,
      infstat TEXT NOT NULL DEFAULT 'new'
    );

    CREATE TABLE IF NOT EXISTS doc_bridges (
      id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL,
      antecedent TEXT NOT NULL,
      anaphor TEXT NOT NULL,
      antecedent_entity_key TEXT NOT NULL,
      anaphor_entity_key TEXT NOT NULL,
      ante_char_start INTEGER,
      ante_char_end INTEGER,
      ana_char_start INTEGER,
      ana_char_end INTEGER,
      subtypes_json TEXT NOT NULL DEFAULT '[]',
      subtype_string TEXT NOT NULL,
      family TEXT NOT NULL,
      kg_edge_hint TEXT NOT NULL DEFAULT 'BRIDGES_TO',
      confidence REAL NOT NULL DEFAULT 0.7,
      rationale TEXT NOT NULL DEFAULT '',
      resolved_date TEXT,
      evidence_snippet TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_doc_entities_doc ON doc_entities(doc_id, salience DESC);
    CREATE INDEX IF NOT EXISTS idx_doc_mentions_doc ON doc_mentions(doc_id, entity_key);
    CREATE INDEX IF NOT EXISTS idx_doc_bridges_doc ON doc_bridges(doc_id, family);
    CREATE INDEX IF NOT EXISTS idx_discourse_docs_parent ON discourse_docs(parent_node_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS discourse_fts USING fts5(
      doc_id UNINDEXED,
      title,
      genre,
      decontextualized_text,
      bridges_text
    );
  `);

  // Idempotent column migrations for privacy scope, federated sub-graphs, and domain partitioning
  const cols = new Set(
    db
      .prepare("PRAGMA table_info(discourse_docs)")
      .all()
      .map((r) => r.name)
  );
  if (!cols.has("privacy_scope")) {
    db.exec("ALTER TABLE discourse_docs ADD COLUMN privacy_scope TEXT NOT NULL DEFAULT 'private'");
  }
  if (!cols.has("subgraph_id")) {
    db.exec("ALTER TABLE discourse_docs ADD COLUMN subgraph_id TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.has("domain")) {
    db.exec("ALTER TABLE discourse_docs ADD COLUMN domain TEXT NOT NULL DEFAULT 'engineering'");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_discourse_docs_subgraph ON discourse_docs(subgraph_id, source_kind)");
}

/**
 * Federated document-level SQLite WAL store for GUMBridge entities, mentions, coref, and bridging edges.
 * Designed to live alongside `knowledge-graph.db` and join seamlessly via SQLite ATTACH DATABASE.
 */
function createDiscourseStore(dbPath = null) {
  const resolvedPath = dbPath || process.env.POCKET_CLOUD_DISCOURSE_DB || DEFAULT_DISCOURSE_DB;

  function isAvailable() {
    return Boolean(sqliteMod && typeof sqliteMod.DatabaseSync === "function" && resolvedPath);
  }

  function openDb({ readOnly = false } = {}) {
    if (!isAvailable()) return null;
    if (readOnly) {
      if (!fs.existsSync(resolvedPath)) return null;
      const db = new sqliteMod.DatabaseSync(resolvedPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 5000;");
      return db;
    }
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    const db = new sqliteMod.DatabaseSync(resolvedPath);
    ensureDiscourseSchema(db);
    return db;
  }

  function upsertDocumentDiscourse(doc) {
    if (!isAvailable() || !doc || !doc.docId) return { ok: false };
    const privacyScope = String(doc.privacyScope || "private").toLowerCase();
    if (privacyScope === "vault") {
      return { ok: false, error: "vault_rejected", docId: doc.docId };
    }
    const safePrivacy = ["public", "lan", "private"].includes(privacyScope) ? privacyScope : "private";
    const subgraphId = String(doc.subgraphId || "").trim();
    const domain = String(doc.domain || inferDomain(doc.sourceKind, doc.genre)).trim() || "engineering";
    const db = openDb();
    try {
      const now = doc.updatedAt || new Date().toISOString();
      const entities = Array.isArray(doc.entities) ? doc.entities : [];
      const mentions = Array.isArray(doc.mentions) ? doc.mentions : [];
      const bridges = Array.isArray(doc.bridges) ? doc.bridges : [];

      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("DELETE FROM doc_entities WHERE doc_id = ?").run(doc.docId);
        db.prepare("DELETE FROM doc_mentions WHERE doc_id = ?").run(doc.docId);
        db.prepare("DELETE FROM doc_bridges WHERE doc_id = ?").run(doc.docId);
        db.prepare("DELETE FROM discourse_fts WHERE doc_id = ?").run(doc.docId);

        db.prepare(`
          INSERT INTO discourse_docs (
            doc_id, parent_node_id, title, genre, source_kind, extractor, content_hash,
            raw_text, decontextualized_text, entity_count, mention_count, bridge_count,
            subtype_counts_json, resolved_dates_json, privacy_scope, subgraph_id, domain, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(doc_id) DO UPDATE SET
            parent_node_id = excluded.parent_node_id,
            title = excluded.title,
            genre = excluded.genre,
            source_kind = excluded.source_kind,
            extractor = excluded.extractor,
            content_hash = excluded.content_hash,
            raw_text = excluded.raw_text,
            decontextualized_text = excluded.decontextualized_text,
            entity_count = excluded.entity_count,
            mention_count = excluded.mention_count,
            bridge_count = excluded.bridge_count,
            subtype_counts_json = excluded.subtype_counts_json,
            resolved_dates_json = excluded.resolved_dates_json,
            privacy_scope = excluded.privacy_scope,
            subgraph_id = excluded.subgraph_id,
            domain = excluded.domain,
            updated_at = excluded.updated_at
        `).run(
          doc.docId,
          doc.parentNodeId || null,
          doc.title || doc.docId,
          doc.genre || "general",
          doc.sourceKind || "document",
          doc.extractor || "ollama",
          doc.contentHash || null,
          doc.rawText || "",
          doc.decontextualizedText || doc.rawText || "",
          entities.length,
          mentions.length,
          bridges.length,
          JSON.stringify(doc.subtypeCounts || {}),
          JSON.stringify(doc.resolvedAnchorDates || []),
          safePrivacy,
          subgraphId,
          domain,
          now
        );

        const insEnt = db.prepare(`
          INSERT INTO doc_entities (
            id, doc_id, entity_key, label, type, infstat, salience,
            mention_count, bridge_in_degree, bridge_out_degree
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const e of entities) {
          insEnt.run(
            `${doc.docId}:${e.entityKey}`,
            doc.docId,
            e.entityKey,
            e.label,
            e.type || "abstract",
            e.infstat || "new",
            Number(e.salience) || 0.2,
            Number(e.mentionCount) || 1,
            Number(e.bridgeInDegree) || 0,
            Number(e.bridgeOutDegree) || 0
          );
        }

        const insMen = db.prepare(`
          INSERT INTO doc_mentions (doc_id, entity_key, text, char_start, char_end, infstat)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const m of mentions) {
          insMen.run(
            doc.docId,
            m.entityKey,
            m.text,
            Number.isFinite(m.charStart) ? m.charStart : null,
            Number.isFinite(m.charEnd) ? m.charEnd : null,
            m.infstat || "new"
          );
        }

        const insBr = db.prepare(`
          INSERT INTO doc_bridges (
            id, doc_id, antecedent, anaphor, antecedent_entity_key, anaphor_entity_key,
            ante_char_start, ante_char_end, ana_char_start, ana_char_end,
            subtypes_json, subtype_string, family, kg_edge_hint, confidence,
            rationale, resolved_date, evidence_snippet
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const bridgeSummaryLines = [];
        bridges.forEach((b, idx) => {
          const bId = `${doc.docId}:bridge:${idx + 1}`;
          insBr.run(
            bId,
            doc.docId,
            b.antecedent,
            b.anaphor,
            b.antecedentEntityKey,
            b.anaphorEntityKey,
            Number.isFinite(b.anteCharStart) ? b.anteCharStart : null,
            Number.isFinite(b.anteCharEnd) ? b.anteCharEnd : null,
            Number.isFinite(b.anaCharStart) ? b.anaCharStart : null,
            Number.isFinite(b.anaCharEnd) ? b.anaCharEnd : null,
            JSON.stringify(b.subtypes || []),
            b.subtypeString || (b.subtypes || []).join(";"),
            b.family || "entity",
            b.kgEdgeHint || "BRIDGES_TO",
            Number(b.confidence) || 0.7,
            b.rationale || "",
            b.resolvedDate || null,
            b.evidenceSnippet || ""
          );
          bridgeSummaryLines.push(`${b.antecedent} ${b.subtypeString} ${b.anaphor} ${b.rationale || ""}`);
        });

        db.prepare(
          "INSERT INTO discourse_fts (doc_id, title, genre, decontextualized_text, bridges_text) VALUES (?, ?, ?, ?, ?)"
        ).run(
          doc.docId,
          doc.title || doc.docId,
          doc.genre || "general",
          doc.decontextualizedText || doc.rawText || "",
          bridgeSummaryLines.join(" | ")
        );

        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return {
        ok: true,
        docId: doc.docId,
        entityCount: entities.length,
        mentionCount: mentions.length,
        bridgeCount: bridges.length,
      };
    } finally {
      db.close();
    }
  }

  function mapDocSummaryRow(r) {
    return {
      docId: r.doc_id,
      parentNodeId: r.parent_node_id,
      title: r.title,
      genre: r.genre,
      sourceKind: r.source_kind,
      extractor: r.extractor,
      contentHash: r.content_hash,
      privacyScope: r.privacy_scope || "private",
      subgraphId: r.subgraph_id || "",
      domain: r.domain || inferDomain(r.source_kind, r.genre),
      entityCount: r.entity_count,
      mentionCount: r.mention_count,
      bridgeCount: r.bridge_count,
      subtypeCounts: safeJsonParse(r.subtype_counts_json, {}),
      resolvedAnchorDates: safeJsonParse(r.resolved_dates_json, []),
      updatedAt: r.updated_at,
    };
  }

  function listDocs({
    genre = null,
    sourceKind = null,
    subgraphId = null,
    domain = null,
    excludeVault = true,
    limit = 500,
    offset = 0,
  } = {}) {
    if (!isAvailable() || !fs.existsSync(resolvedPath)) return [];
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const clauses = [];
      const params = [];
      if (excludeVault !== false) {
        clauses.push("COALESCE(privacy_scope, 'private') != 'vault'");
      }
      if (genre) {
        clauses.push("genre = ?");
        params.push(genre);
      }
      if (sourceKind) {
        clauses.push("source_kind = ?");
        params.push(sourceKind);
      }
      if (subgraphId) {
        clauses.push("COALESCE(subgraph_id, '') = ?");
        params.push(subgraphId);
      }
      if (domain) {
        clauses.push("COALESCE(domain, 'engineering') = ?");
        params.push(domain);
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      params.push(Math.max(1, Number(limit) || 500));
      params.push(Math.max(0, Number(offset) || 0));
      const rows = db
        .prepare(
          `SELECT * FROM discourse_docs ${where}
           ORDER BY bridge_count DESC, updated_at DESC
           LIMIT ? OFFSET ?`
        )
        .all(...params);
      return rows.map(mapDocSummaryRow);
    } finally {
      db.close();
    }
  }

  function listDocsBalanced({ perSourceLimit = 45, totalLimit = 320, excludeVault = true } = {}) {
    if (!isAvailable() || !fs.existsSync(resolvedPath)) return [];
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const where = excludeVault !== false ? "WHERE COALESCE(privacy_scope, 'private') != 'vault'" : "";
      const rows = db
        .prepare(
          `WITH ranked AS (
             SELECT *,
                    ROW_NUMBER() OVER (
                      PARTITION BY source_kind
                      ORDER BY bridge_count DESC, updated_at DESC
                    ) AS rn
             FROM discourse_docs
             ${where}
           )
           SELECT * FROM ranked
           WHERE rn <= ?
           ORDER BY bridge_count DESC, updated_at DESC
           LIMIT ?`
        )
        .all(Math.max(1, Number(perSourceLimit) || 45), Math.max(1, Number(totalLimit) || 320));
      return rows.map(mapDocSummaryRow);
    } finally {
      db.close();
    }
  }

  function listSubgraphs() {
    if (!isAvailable() || !fs.existsSync(resolvedPath)) return [];
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const rows = db
        .prepare(
          `SELECT subgraph_id, source_kind, domain,
                  COUNT(*) AS doc_count,
                  SUM(entity_count) AS entity_count,
                  SUM(bridge_count) AS bridge_count,
                  MAX(updated_at) AS updated_at
           FROM discourse_docs
           WHERE COALESCE(subgraph_id, '') != '' AND COALESCE(privacy_scope, 'private') != 'vault'
           GROUP BY subgraph_id, source_kind, domain
           ORDER BY doc_count DESC, bridge_count DESC`
        )
        .all();
      return rows.map((r) => ({
        subgraphId: r.subgraph_id,
        sourceKind: r.source_kind,
        domain: r.domain || "creative",
        docCount: Number(r.doc_count) || 0,
        entityCount: Number(r.entity_count) || 0,
        bridgeCount: Number(r.bridge_count) || 0,
        updatedAt: r.updated_at || null,
      }));
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  function getDoc(docIdOrParent) {
    if (!isAvailable() || !fs.existsSync(resolvedPath) || !docIdOrParent) return null;
    const db = openDb({ readOnly: true });
    if (!db) return null;
    try {
      const docRow = db
        .prepare("SELECT * FROM discourse_docs WHERE doc_id = ? OR parent_node_id = ? LIMIT 1")
        .get(docIdOrParent, docIdOrParent);
      if (!docRow) return null;

      const entities = db
        .prepare("SELECT * FROM doc_entities WHERE doc_id = ? ORDER BY salience DESC, bridge_in_degree DESC")
        .all(docRow.doc_id)
        .map((e) => ({
          id: e.id,
          entityKey: e.entity_key,
          label: e.label,
          type: e.type,
          infstat: e.infstat,
          salience: e.salience,
          mentionCount: e.mention_count,
          bridgeInDegree: e.bridge_in_degree,
          bridgeOutDegree: e.bridge_out_degree,
        }));

      const mentions = db
        .prepare("SELECT * FROM doc_mentions WHERE doc_id = ? ORDER BY char_start ASC, id ASC")
        .all(docRow.doc_id)
        .map((m) => ({
          id: m.id,
          entityKey: m.entity_key,
          text: m.text,
          charStart: m.char_start,
          charEnd: m.char_end,
          infstat: m.infstat,
        }));

      const bridges = db
        .prepare("SELECT * FROM doc_bridges WHERE doc_id = ? ORDER BY ana_char_start ASC, confidence DESC")
        .all(docRow.doc_id)
        .map((b) => ({
          id: b.id,
          antecedent: b.antecedent,
          anaphor: b.anaphor,
          antecedentEntityKey: b.antecedent_entity_key,
          anaphorEntityKey: b.anaphor_entity_key,
          anteCharStart: b.ante_char_start,
          anteCharEnd: b.ante_char_end,
          anaCharStart: b.ana_char_start,
          anaCharEnd: b.ana_char_end,
          subtypes: safeJsonParse(b.subtypes_json, [b.subtype_string]),
          subtypeString: b.subtype_string,
          family: b.family,
          kgEdgeHint: b.kg_edge_hint,
          confidence: b.confidence,
          rationale: b.rationale,
          resolvedDate: b.resolved_date,
          evidenceSnippet: b.evidence_snippet,
        }));

      return {
        docId: docRow.doc_id,
        parentNodeId: docRow.parent_node_id,
        title: docRow.title,
        genre: docRow.genre,
        sourceKind: docRow.source_kind,
        extractor: docRow.extractor,
        contentHash: docRow.content_hash,
        privacyScope: docRow.privacy_scope || "private",
        subgraphId: docRow.subgraph_id || "",
        domain: docRow.domain || inferDomain(docRow.source_kind, docRow.genre),
        rawText: docRow.raw_text,
        decontextualizedText: docRow.decontextualized_text,
        entityCount: docRow.entity_count,
        mentionCount: docRow.mention_count,
        bridgeCount: docRow.bridge_count,
        subtypeCounts: safeJsonParse(docRow.subtype_counts_json, {}),
        resolvedAnchorDates: safeJsonParse(docRow.resolved_dates_json, []),
        updatedAt: docRow.updated_at,
        entities,
        mentions,
        bridges,
      };
    } finally {
      db.close();
    }
  }

  function searchDiscourse(query, { limit = 15 } = {}) {
    if (!isAvailable() || !fs.existsSync(resolvedPath)) return [];
    const tokens = String(query || "")
      .toLowerCase()
      .replace(/[^a-z0-9_:-]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 2)
      .slice(0, 8);
    if (!tokens.length) return [];
    const matchExpr = tokens.map((t) => `"${t.replace(/"/g, "")}"*`).join(" OR ");

    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const rows = db
        .prepare(
          `SELECT d.doc_id, d.parent_node_id, d.title, d.genre, d.source_kind, d.bridge_count,
                  d.decontextualized_text, bm25(discourse_fts) AS rank
           FROM discourse_fts
           JOIN discourse_docs d ON d.doc_id = discourse_fts.doc_id
           WHERE discourse_fts MATCH ?
           ORDER BY rank ASC
           LIMIT ?`
        )
        .all(matchExpr, Math.max(1, Number(limit) || 15));
      return rows.map((r) => ({
        docId: r.doc_id,
        parentNodeId: r.parent_node_id,
        title: r.title,
        genre: r.genre,
        sourceKind: r.source_kind,
        bridgeCount: r.bridge_count,
        snippet: String(r.decontextualized_text || "").slice(0, 260),
        decontextualizedText: r.decontextualized_text,
        score: Number((1 / (1 + Math.abs(Number(r.rank) || 0))).toFixed(4)),
      }));
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  function getStats() {
    const exists = Boolean(resolvedPath && fs.existsSync(resolvedPath));
    const dbSizeBytes = exists ? fs.statSync(resolvedPath).size : 0;
    const subtypeHistogram = {};
    for (const s of GUMBRIDGE_SUBTYPES) subtypeHistogram[s] = 0;
    if (!isAvailable() || !exists) {
      return {
        available: false,
        dbPath: resolvedPath,
        dbSizeBytes,
        docCount: 0,
        entityCount: 0,
        mentionCount: 0,
        bridgeCount: 0,
        subtypeHistogram,
        familyHistogram: { entity: 0, set: 0, comparison: 0, other: 0 },
      };
    }
    const db = openDb({ readOnly: true });
    if (!db) return { available: false, dbPath: resolvedPath, dbSizeBytes, docCount: 0, entityCount: 0, mentionCount: 0, bridgeCount: 0 };
    try {
      const docCount = db.prepare("SELECT COUNT(*) AS c FROM discourse_docs").get().c || 0;
      const entityCount = db.prepare("SELECT COUNT(*) AS c FROM doc_entities").get().c || 0;
      const mentionCount = db.prepare("SELECT COUNT(*) AS c FROM doc_mentions").get().c || 0;
      const bridgeCount = db.prepare("SELECT COUNT(*) AS c FROM doc_bridges").get().c || 0;
      const bridgeRows = db.prepare("SELECT subtypes_json, family FROM doc_bridges").all();
      const familyHistogram = { entity: 0, set: 0, comparison: 0, other: 0 };
      for (const r of bridgeRows) {
        if (r.family && familyHistogram[r.family] !== undefined) familyHistogram[r.family] += 1;
        for (const st of safeJsonParse(r.subtypes_json, [])) {
          subtypeHistogram[st] = (subtypeHistogram[st] || 0) + 1;
        }
      }
      const sourceKindHistogram = {};
      const domainHistogram = {};
      const extractorHistogram = {};
      const subgraphs = new Set();
      let docMetaRows = [];
      try {
        docMetaRows = db
          .prepare("SELECT source_kind, extractor, COALESCE(domain, 'engineering') AS domain, COALESCE(subgraph_id, '') AS subgraph_id FROM discourse_docs")
          .all();
      } catch {
        docMetaRows = db.prepare("SELECT source_kind, extractor FROM discourse_docs").all();
      }
      for (const r of docMetaRows) {
        const sk = r.source_kind || "document";
        sourceKindHistogram[sk] = (sourceKindHistogram[sk] || 0) + 1;
        const dom = r.domain || inferDomain(sk, null);
        domainHistogram[dom] = (domainHistogram[dom] || 0) + 1;
        const ext = r.extractor || "unknown";
        extractorHistogram[ext] = (extractorHistogram[ext] || 0) + 1;
        if (r.subgraph_id) subgraphs.add(r.subgraph_id);
      }
      return {
        available: true,
        dbPath: resolvedPath,
        dbSizeBytes,
        docCount,
        entityCount,
        mentionCount,
        bridgeCount,
        subgraphCount: subgraphs.size,
        subtypeHistogram,
        familyHistogram,
        sourceKindHistogram,
        domainHistogram,
        extractorHistogram,
      };
    } finally {
      db.close();
    }
  }

  /**
   * Perform a real cross-database federated SQLite query via ATTACH DATABASE
   * joining federated document discourse rows against the core Knowledge Graph SQLite DB.
   */
  function federatedJoinWithCore(coreDbPath, { docId = null, limit = 40 } = {}) {
    if (!isAvailable() || !fs.existsSync(resolvedPath) || !coreDbPath || !fs.existsSync(coreDbPath)) {
      return [];
    }
    const db = openDb();
    if (!db) return [];
    try {
      db.prepare("ATTACH DATABASE ? AS core_kg").run(coreDbPath);
      try {
        const where = docId ? "WHERE d.doc_id = ?" : "";
        const params = docId ? [docId, Math.max(1, Number(limit) || 40)] : [Math.max(1, Number(limit) || 40)];
        const rows = db
          .prepare(
            `SELECT d.doc_id, d.title AS doc_title, d.genre, d.bridge_count, d.entity_count,
                    n.id AS core_node_id, n.type AS core_node_type, n.label AS core_node_label,
                    COUNT(DISTINCT e.id) AS core_edge_count
             FROM discourse_docs d
             JOIN core_kg.nodes n ON (n.id = d.parent_node_id OR n.id = 'discourse_doc:' || d.doc_id)
             LEFT JOIN core_kg.edges e ON (e.from_id = n.id OR e.to_id = n.id)
             ${where}
             GROUP BY d.doc_id, n.id
             ORDER BY d.bridge_count DESC, core_edge_count DESC
             LIMIT ?`
          )
          .all(...params);
        return rows.map((r) => ({
          docId: r.doc_id,
          docTitle: r.doc_title,
          genre: r.genre,
          bridgeCount: r.bridge_count,
          entityCount: r.entity_count,
          coreNodeId: r.core_node_id,
          coreNodeType: r.core_node_type,
          coreNodeLabel: r.core_node_label,
          coreEdgeCount: r.core_edge_count,
        }));
      } finally {
        try {
          db.exec("DETACH DATABASE core_kg");
        } catch {}
      }
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  return {
    dbPath: resolvedPath,
    isAvailable,
    openDb,
    upsertDocumentDiscourse,
    listDocs,
    listDocsBalanced,
    listSubgraphs,
    getDoc,
    searchDiscourse,
    getStats,
    federatedJoinWithCore,
  };
}

function inferDomain(sourceKind, genre) {
  const sk = String(sourceKind || "").toLowerCase();
  const g = String(genre || "").toLowerCase();
  if (sk === "blink-book" || sk === "video-studio" || g === "fiction" || g === "script") return "creative";
  if (sk === "riddles-diary" || g === "diary") return "personal";
  return "engineering";
}

module.exports = {
  DEFAULT_DISCOURSE_DB,
  createDiscourseStore,
  inferDomain,
};
