"use strict";

const fs = require("fs");
const path = require("path");
const { schemaRegistry } = require("./schema");

let sqliteMod = null;
try {
  // Concatenate prefix so Node v16 static checks do not fail on node:sqlite
  sqliteMod = require("node:" + "sqlite");
} catch {
  sqliteMod = null;
}

function buildSearchText(node) {
  const attrs = node && node.attrs ? node.attrs : {};
  return [
    node.id,
    node.label,
    node.type,
    node.namespace,
    ...(node.aliases || []),
    ...(node.tags || []),
    node.notes,
    attrs.description,
    attrs.summary,
    attrs.content,
    attrs.roomName,
    attrs.lanIp,
    attrs.entityId,
    attrs.templateHint,
    attrs.url,
  ]
    .filter(Boolean)
    .map((v) => String(v))
    .join(" ");
}

/**
 * Create an optional SQLite WAL + FTS5 sidecar index for fast hybrid search over the Knowledge Graph.
 */
function createSqliteIndex(dbPath) {
  function isAvailable() {
    return Boolean(sqliteMod && typeof sqliteMod.DatabaseSync === "function" && dbPath);
  }

  function openDb() {
    if (!isAvailable()) return null;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new sqliteMod.DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        label TEXT NOT NULL,
        namespace TEXT NOT NULL,
        privacy_scope TEXT NOT NULL,
        verified INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT,
        search_text TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS edges (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        type TEXT NOT NULL,
        namespace TEXT NOT NULL,
        privacy_scope TEXT NOT NULL,
        valid_from TEXT,
        valid_to TEXT,
        observed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(from_id);
      CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_id);
      CREATE INDEX IF NOT EXISTS idx_nodes_ns ON nodes(namespace, privacy_scope);
      CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
        node_id UNINDEXED,
        label,
        search_text
      );
    `);
    return db;
  }

  function rebuild(state) {
    if (!isAvailable() || !state) return { ok: false, available: false };
    const db = openDb();
    try {
      const nodes = Object.values(state.nodes || {});
      const edges = Array.isArray(state.edges) ? state.edges : [];
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec("DELETE FROM nodes; DELETE FROM edges; DELETE FROM nodes_fts;");
        const insNode = db.prepare(
          "INSERT INTO nodes (id, type, label, namespace, privacy_scope, verified, updated_at, search_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        );
        const insFts = db.prepare("INSERT INTO nodes_fts (node_id, label, search_text) VALUES (?, ?, ?)");
        for (const n of nodes) {
          const ns = n.namespace || schemaRegistry.inferNamespace(n.type);
          const priv = n.privacyScope || schemaRegistry.inferPrivacyScope(n.type, n.attrs);
          const text = buildSearchText(n);
          insNode.run(n.id, n.type, n.label || n.id, ns, priv, n.verified ? 1 : 0, n.updatedAt || null, text);
          insFts.run(n.id, n.label || n.id, text);
        }

        const insEdge = db.prepare(
          "INSERT OR REPLACE INTO edges (id, from_id, to_id, type, namespace, privacy_scope, valid_from, valid_to, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        );
        for (const e of edges) {
          const ns = e.namespace || schemaRegistry.getEdgeTypeMeta(e.type).namespace || "custom";
          const priv = e.privacyScope || "private";
          insEdge.run(
            e.id,
            e.from,
            e.to,
            e.type,
            ns,
            priv,
            e.validFrom || null,
            e.validTo || null,
            e.observedAt || null
          );
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return { ok: true, available: true, nodeCount: nodes.length, edgeCount: edges.length };
    } finally {
      db.close();
    }
  }

  function search(query, { type = null, namespace = null, privacyMax = "vault", limit = 25 } = {}) {
    if (!isAvailable() || !fs.existsSync(dbPath)) return [];
    const tokens = String(query || "")
      .toLowerCase()
      .replace(/[^a-z0-9_:-]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 2)
      .slice(0, 8);
    if (!tokens.length) return [];
    const matchExpr = tokens.map((t) => `"${t.replace(/"/g, "")}"*`).join(" OR ");

    const db = openDb();
    try {
      const rows = db
        .prepare(
          `SELECT n.id, n.type, n.label, n.namespace, n.privacy_scope, n.verified, bm25(nodes_fts) AS rank
           FROM nodes_fts
           JOIN nodes n ON n.id = nodes_fts.node_id
           WHERE nodes_fts MATCH ?
           ORDER BY rank ASC
           LIMIT ?`
        )
        .all(matchExpr, Math.max(20, Number(limit) * 3));

      const out = [];
      for (const r of rows) {
        if (type && r.type !== type) continue;
        if (namespace && r.namespace !== namespace) continue;
        if (!schemaRegistry.isAllowedPrivacy(r.privacy_scope, privacyMax)) continue;
        out.push({
          id: r.id,
          type: r.type,
          label: r.label,
          namespace: r.namespace,
          privacyScope: r.privacy_scope,
          verified: Boolean(r.verified),
          score: Number((1 / (1 + Math.abs(Number(r.rank) || 0))).toFixed(4)),
        });
        if (out.length >= limit) break;
      }
      return out;
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  return {
    dbPath,
    isAvailable,
    rebuild,
    search,
  };
}

module.exports = {
  createSqliteIndex,
};
