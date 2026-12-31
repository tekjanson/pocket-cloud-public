"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { GRAPH_VERSION, schemaRegistry } = require("./schema");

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
    attrs.decontextualizedSummary,
    Array.isArray(attrs.bridgeAnchors) ? attrs.bridgeAnchors.join(" ") : "",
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

function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined || raw === "") return fallback;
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
  const view = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  return Array.from(view);
}

function ensureSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      label TEXT NOT NULL,
      namespace TEXT NOT NULL,
      privacy_scope TEXT NOT NULL,
      source TEXT,
      confidence REAL,
      verified INTEGER NOT NULL DEFAULT 0,
      observed_at TEXT,
      valid_from TEXT,
      valid_to TEXT,
      updated_at TEXT NOT NULL,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      tags_json TEXT NOT NULL DEFAULT '[]',
      notes TEXT,
      attrs_json TEXT NOT NULL DEFAULT '{}',
      extra_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS edges (
      id TEXT PRIMARY KEY,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      type TEXT NOT NULL,
      namespace TEXT NOT NULL,
      privacy_scope TEXT NOT NULL,
      source TEXT,
      confidence REAL,
      observed_at TEXT,
      valid_from TEXT,
      valid_to TEXT,
      superseded_by TEXT,
      retired_reason TEXT,
      attrs_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE INDEX IF NOT EXISTS idx_edges_from_type ON edges(from_id, type, valid_to);
    CREATE INDEX IF NOT EXISTS idx_edges_to_type ON edges(to_id, type, valid_to);
    CREATE INDEX IF NOT EXISTS idx_nodes_type_ns ON nodes(type, namespace, privacy_scope);

    CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
      node_id UNINDEXED,
      label,
      search_text
    );

    CREATE TABLE IF NOT EXISTS embeddings (
      node_id TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      vector_blob BLOB NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS override_journal (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      op_id TEXT UNIQUE NOT NULL,
      ts TEXT NOT NULL,
      actor TEXT NOT NULL,
      op_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      metrics_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS capability_summaries (
      owner_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 1,
      evidence_hash TEXT NOT NULL,
      fact_card_json TEXT NOT NULL,
      capability_card_json TEXT NOT NULL,
      summarizer TEXT NOT NULL DEFAULT 'deterministic',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bridge_proposals (
      id TEXT PRIMARY KEY,
      pair_key TEXT NOT NULL,
      from_owner TEXT NOT NULL,
      to_owner TEXT NOT NULL,
      gumbridge_subtype TEXT NOT NULL,
      code_bridge_kind TEXT NOT NULL,
      title TEXT NOT NULL,
      proposal_json TEXT NOT NULL,
      score REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'proposed',
      feedback_note TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bridge_proposals_pair ON bridge_proposals(pair_key);
    CREATE INDEX IF NOT EXISTS idx_bridge_proposals_status ON bridge_proposals(status, score DESC);
  `);
}

/**
 * Create the canonical zero-dependency SQLite WAL storage engine for Pocket Cloud Knowledge Graph.
 * Supports ACID persistence, FTS5 search, packed Float32Array vectors, WITH RECURSIVE traversals,
 * override journaling, and ATTACH DATABASE federation.
 */
function createSqliteGraphStore(dbPath) {
  function isAvailable() {
    return Boolean(sqliteMod && typeof sqliteMod.DatabaseSync === "function" && dbPath);
  }

  function hasData() {
    if (!isAvailable() || !fs.existsSync(dbPath)) return false;
    const db = openDb({ readOnly: true });
    if (!db) return false;
    try {
      const row = db.prepare("SELECT COUNT(*) AS c FROM nodes").get();
      const metaRow = db.prepare("SELECT COUNT(*) AS c FROM meta").get();
      return Boolean((row && row.c > 0) || (metaRow && metaRow.c > 0));
    } catch {
      return false;
    } finally {
      try { db.close(); } catch {}
    }
  }

  function openDb({ readOnly = false } = {}) {
    if (!isAvailable()) return null;
    if (readOnly) {
      if (!fs.existsSync(dbPath)) return null;
      const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 5000;");
      return db;
    }
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new sqliteMod.DatabaseSync(dbPath);
    ensureSchema(db);
    return db;
  }

  function rowToNode(r) {
    const extra = safeJsonParse(r.extra_json, {});
    const node = {
      id: r.id,
      type: r.type,
      label: r.label,
      aliases: safeJsonParse(r.aliases_json, []),
      tags: safeJsonParse(r.tags_json, []),
      namespace: r.namespace,
      privacyScope: r.privacy_scope,
      attrs: safeJsonParse(r.attrs_json, {}),
      observedAt: r.observed_at || null,
      validFrom: r.valid_from || null,
      validTo: r.valid_to || null,
      updatedAt: r.updated_at,
    };
    if (r.notes !== null && r.notes !== undefined) node.notes = r.notes;
    if (r.verified) node.verified = true;
    if (r.source) node.source = r.source;
    if (r.confidence !== null && r.confidence !== undefined) node.confidence = Number(r.confidence);
    if (extra && typeof extra === "object") {
      if (extra.verifiedAt !== undefined) node.verifiedAt = extra.verifiedAt;
      if (extra.curated !== undefined) node.curated = extra.curated;
      if (extra.curatedAt !== undefined) node.curatedAt = extra.curatedAt;
      if (extra.hidden !== undefined) node.hidden = extra.hidden;
    }
    return node;
  }

  function rowToEdge(r) {
    const edge = {
      id: r.id,
      from: r.from_id,
      to: r.to_id,
      type: r.type,
      namespace: r.namespace,
      privacyScope: r.privacy_scope,
      observedAt: r.observed_at || null,
      validFrom: r.valid_from || null,
      validTo: r.valid_to || null,
      attrs: safeJsonParse(r.attrs_json, {}),
    };
    if (r.source) edge.source = r.source;
    if (r.confidence !== null && r.confidence !== undefined) edge.confidence = Number(r.confidence);
    if (r.superseded_by) edge.supersededBy = r.superseded_by;
    if (r.retired_reason) edge.retiredReason = r.retired_reason;
    return edge;
  }

  function loadState() {
    if (!isAvailable() || !fs.existsSync(dbPath)) return null;
    const db = openDb({ readOnly: true });
    if (!db) return null;
    try {
      const metaRows = db.prepare("SELECT key, value_json FROM meta").all();
      if (!metaRows.length) {
        const countRow = db.prepare("SELECT COUNT(*) AS c FROM nodes").get();
        if (!countRow || !countRow.c) return null;
      }
      const meta = {};
      for (const r of metaRows) {
        meta[r.key] = safeJsonParse(r.value_json, null);
      }
      const nodeRows = db.prepare("SELECT * FROM nodes").all();
      const edgeRows = db.prepare("SELECT * FROM edges").all();
      const nodes = {};
      for (const nr of nodeRows) {
        const n = rowToNode(nr);
        nodes[n.id] = n;
      }
      const edges = edgeRows.map(rowToEdge);
      return {
        version: meta.version || GRAPH_VERSION,
        updatedAt: meta.updatedAt || new Date().toISOString(),
        syncedAt: meta.syncedAt || null,
        fingerprint: meta.fingerprint || null,
        sources: meta.sources || {},
        nodes,
        edges,
        actions: meta.actions || {},
        inferences: meta.inferences || undefined,
        versionControl: meta.versionControl || undefined,
        history: Array.isArray(meta.history) ? meta.history : [],
        overrides: meta.overrides || undefined,
      };
    } catch {
      return null;
    } finally {
      try { db.close(); } catch {}
    }
  }

  function saveState(state) {
    if (!isAvailable() || !state) return { ok: false, available: false };
    const db = openDb();
    try {
      const nodes = Object.values(state.nodes || {});
      const edges = Array.isArray(state.edges) ? state.edges : [];
      const now = state.updatedAt || new Date().toISOString();

      db.exec("BEGIN IMMEDIATE");
      try {
        const existingNodeIds = new Set(
          db.prepare("SELECT id FROM nodes").all().map((r) => r.id)
        );
        const existingEdgeIds = new Set(
          db.prepare("SELECT id FROM edges").all().map((r) => r.id)
        );

        const nextNodeIds = new Set();
        const upsertNodeStmt = db.prepare(`
          INSERT INTO nodes (
            id, type, label, namespace, privacy_scope, source, confidence,
            verified, observed_at, valid_from, valid_to, updated_at,
            aliases_json, tags_json, notes, attrs_json, extra_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            type = excluded.type,
            label = excluded.label,
            namespace = excluded.namespace,
            privacy_scope = excluded.privacy_scope,
            source = excluded.source,
            confidence = excluded.confidence,
            verified = excluded.verified,
            observed_at = excluded.observed_at,
            valid_from = excluded.valid_from,
            valid_to = excluded.valid_to,
            updated_at = excluded.updated_at,
            aliases_json = excluded.aliases_json,
            tags_json = excluded.tags_json,
            notes = excluded.notes,
            attrs_json = excluded.attrs_json,
            extra_json = excluded.extra_json
        `);
        const delFtsStmt = db.prepare("DELETE FROM nodes_fts WHERE node_id = ?");
        const insFtsStmt = db.prepare("INSERT INTO nodes_fts (node_id, label, search_text) VALUES (?, ?, ?)");

        for (const n of nodes) {
          if (!n || !n.id) continue;
          nextNodeIds.add(n.id);
          const ns = n.namespace || schemaRegistry.inferNamespace(n.type);
          const priv = n.privacyScope || schemaRegistry.inferPrivacyScope(n.type, n.attrs);
          const extra = {};
          if (n.verifiedAt !== undefined) extra.verifiedAt = n.verifiedAt;
          if (n.curated !== undefined) extra.curated = n.curated;
          if (n.curatedAt !== undefined) extra.curatedAt = n.curatedAt;
          if (n.hidden !== undefined) extra.hidden = n.hidden;

          upsertNodeStmt.run(
            n.id,
            n.type,
            n.label || n.id,
            ns,
            priv,
            n.source || null,
            n.confidence !== undefined && n.confidence !== null ? Number(n.confidence) : null,
            n.verified ? 1 : 0,
            n.observedAt || null,
            n.validFrom || null,
            n.validTo || null,
            n.updatedAt || now,
            JSON.stringify(n.aliases || []),
            JSON.stringify(n.tags || []),
            n.notes !== undefined && n.notes !== null ? String(n.notes) : null,
            JSON.stringify(n.attrs || {}),
            JSON.stringify(extra)
          );
          delFtsStmt.run(n.id);
          insFtsStmt.run(n.id, n.label || n.id, buildSearchText(n));
        }

        const delNodeStmt = db.prepare("DELETE FROM nodes WHERE id = ?");
        for (const oldId of existingNodeIds) {
          if (!nextNodeIds.has(oldId)) {
            delNodeStmt.run(oldId);
            delFtsStmt.run(oldId);
          }
        }

        const nextEdgeIds = new Set();
        const upsertEdgeStmt = db.prepare(`
          INSERT INTO edges (
            id, from_id, to_id, type, namespace, privacy_scope, source,
            confidence, observed_at, valid_from, valid_to, superseded_by,
            retired_reason, attrs_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            from_id = excluded.from_id,
            to_id = excluded.to_id,
            type = excluded.type,
            namespace = excluded.namespace,
            privacy_scope = excluded.privacy_scope,
            source = excluded.source,
            confidence = excluded.confidence,
            observed_at = excluded.observed_at,
            valid_from = excluded.valid_from,
            valid_to = excluded.valid_to,
            superseded_by = excluded.superseded_by,
            retired_reason = excluded.retired_reason,
            attrs_json = excluded.attrs_json
        `);
        for (const e of edges) {
          if (!e || !e.id) continue;
          nextEdgeIds.add(e.id);
          const ns = e.namespace || schemaRegistry.getEdgeTypeMeta(e.type).namespace || "custom";
          const priv = e.privacyScope || "private";
          upsertEdgeStmt.run(
            e.id,
            e.from,
            e.to,
            e.type,
            ns,
            priv,
            e.source || null,
            e.confidence !== undefined && e.confidence !== null ? Number(e.confidence) : null,
            e.observedAt || null,
            e.validFrom || null,
            e.validTo || null,
            e.supersededBy || null,
            e.retiredReason || null,
            JSON.stringify(e.attrs || {})
          );
        }

        const delEdgeStmt = db.prepare("DELETE FROM edges WHERE id = ?");
        for (const oldEdgeId of existingEdgeIds) {
          if (!nextEdgeIds.has(oldEdgeId)) {
            delEdgeStmt.run(oldEdgeId);
          }
        }

        const upsertMetaStmt = db.prepare(
          "INSERT INTO meta (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json"
        );
        const metaKeys = {
          version: state.version || GRAPH_VERSION,
          updatedAt: now,
          syncedAt: state.syncedAt || null,
          fingerprint: state.fingerprint || null,
          sources: state.sources || {},
          actions: state.actions || {},
          inferences: state.inferences || {},
          versionControl: state.versionControl || {},
          history: Array.isArray(state.history) ? state.history : [],
          overrides: state.overrides || {},
        };
        for (const [k, v] of Object.entries(metaKeys)) {
          upsertMetaStmt.run(k, JSON.stringify(v));
        }

        const lastSnap = db.prepare("SELECT fingerprint FROM snapshots ORDER BY id DESC LIMIT 1").get();
        if (state.fingerprint && (!lastSnap || lastSnap.fingerprint !== state.fingerprint)) {
          db.prepare("INSERT INTO snapshots (ts, fingerprint, metrics_json) VALUES (?, ?, ?)").run(
            now,
            state.fingerprint,
            JSON.stringify({ nodeCount: nodes.length, edgeCount: edges.length })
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

  function appendOverrideOp({ opId = null, actor = "system", opType, targetId, payload = {} }) {
    if (!isAvailable() || !opType || !targetId) return { ok: false };
    const db = openDb();
    try {
      const id = opId || `op_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      db.prepare(`
        INSERT OR IGNORE INTO override_journal (op_id, ts, actor, op_type, target_id, payload_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        id,
        new Date().toISOString(),
        String(actor || "system"),
        String(opType),
        String(targetId),
        JSON.stringify(payload || {})
      );
      return { ok: true, opId: id };
    } finally {
      db.close();
    }
  }

  function searchFts(query, { type = null, namespace = null, privacyMax = "vault", limit = 25 } = {}) {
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

    const db = openDb({ readOnly: true });
    if (!db) return [];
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

  function neighborsRecursive(rootId, { depth = 1, direction = "both", edgeTypes = null, asOf = null } = {}) {
    if (!isAvailable() || !fs.existsSync(dbPath) || !rootId) return null;
    const maxDepth = Math.min(Math.max(Number(depth) || 1, 1), 4);
    const typeFilter = Array.isArray(edgeTypes) && edgeTypes.length ? new Set(edgeTypes) : null;
    const db = openDb({ readOnly: true });
    if (!db) return null;
    try {
      const rootRow = db.prepare("SELECT * FROM nodes WHERE id = ?").get(rootId);
      if (!rootRow) return { node: null, neighbors: [], edges: [] };

      const dirClause =
        direction === "out"
          ? "e.from_id = t.node_id"
          : direction === "in"
            ? "e.to_id = t.node_id"
            : "(e.from_id = t.node_id OR e.to_id = t.node_id)";

      const activeClause = asOf
        ? "((e.valid_from IS NULL OR e.valid_from <= ?) AND (e.valid_to IS NULL OR e.valid_to > ?))"
        : "(e.valid_to IS NULL OR e.valid_to = '')";

      const sql = `
        WITH RECURSIVE trav(node_id, depth, path) AS (
          SELECT ?, 0, ',' || ? || ','
          UNION ALL
          SELECT
            CASE WHEN e.from_id = t.node_id THEN e.to_id ELSE e.from_id END AS next_id,
            t.depth + 1,
            t.path || (CASE WHEN e.from_id = t.node_id THEN e.to_id ELSE e.from_id END) || ','
          FROM trav t
          JOIN edges e ON ${dirClause}
          WHERE t.depth < ?
            AND ${activeClause}
            AND instr(t.path, ',' || (CASE WHEN e.from_id = t.node_id THEN e.to_id ELSE e.from_id END) || ',') = 0
        )
        SELECT DISTINCT node_id, MIN(depth) AS min_depth FROM trav WHERE depth > 0 GROUP BY node_id
      `;
      const params = asOf
        ? [rootId, rootId, maxDepth, String(asOf), String(asOf)]
        : [rootId, rootId, maxDepth];
      const visitedRows = db.prepare(sql).all(...params);
      const visitedIds = new Set(visitedRows.map((r) => r.node_id));
      visitedIds.add(rootId);

      const allIdList = Array.from(visitedIds);
      const placeholders = allIdList.map(() => "?").join(",");
      const edgeRows = db
        .prepare(`SELECT * FROM edges WHERE from_id IN (${placeholders}) OR to_id IN (${placeholders})`)
        .all(...allIdList, ...allIdList);

      const matchedEdges = [];
      const neighborIdSet = new Set();
      for (const er of edgeRows) {
        if (typeFilter && !typeFilter.has(er.type)) continue;
        if (asOf) {
          if (er.valid_from && er.valid_from > asOf) continue;
          if (er.valid_to && er.valid_to <= asOf) continue;
        }
        const matchOut = (direction === "out" || direction === "both") && visitedIds.has(er.from_id);
        const matchIn = (direction === "in" || direction === "both") && visitedIds.has(er.to_id);
        if (!matchOut && !matchIn) continue;
        matchedEdges.push(rowToEdge(er));
        if (er.from_id !== rootId && visitedIds.has(er.from_id)) neighborIdSet.add(er.from_id);
        if (er.to_id !== rootId && visitedIds.has(er.to_id)) neighborIdSet.add(er.to_id);
      }

      const neighborList = Array.from(neighborIdSet);
      const neighbors = neighborList.length
        ? db
            .prepare(`SELECT * FROM nodes WHERE id IN (${neighborList.map(() => "?").join(",")})`)
            .all(...neighborList)
            .map(rowToNode)
        : [];

      return {
        node: rowToNode(rootRow),
        neighbors,
        edges: matchedEdges,
      };
    } finally {
      db.close();
    }
  }

  function impactRecursive(rootId, { maxDepth = 4 } = {}) {
    if (!isAvailable() || !fs.existsSync(dbPath) || !rootId) return null;
    const depthLimit = Math.min(Math.max(Number(maxDepth) || 4, 1), 6);
    const db = openDb({ readOnly: true });
    if (!db) return null;
    try {
      const rootRow = db.prepare("SELECT * FROM nodes WHERE id = ?").get(rootId);
      if (!rootRow) return null;
      const rootNode = rowToNode(rootRow);

      const rows = db
        .prepare(
          `
          WITH RECURSIVE imp(node_id, depth, via, path_trace, visited) AS (
            SELECT ?, 0, '', ?, ',' || ? || ','
            UNION ALL
            SELECT
              CASE
                WHEN e.from_id = i.node_id AND e.type IN ('POWERS', 'HOSTS', 'CASTS_TO') THEN e.to_id
                WHEN e.to_id = i.node_id AND e.type IN ('DEPENDS_ON', 'USES_LIB') THEN e.from_id
              END AS target_id,
              i.depth + 1,
              CASE
                WHEN e.from_id = i.node_id AND e.type IN ('POWERS', 'HOSTS', 'CASTS_TO')
                  THEN i.node_id || ' --' || e.type || '--> ' || e.to_id
                ELSE e.from_id || ' --' || e.type || '--> ' || i.node_id
              END AS via_edge,
              i.path_trace || '||' || (
                CASE
                  WHEN e.from_id = i.node_id AND e.type IN ('POWERS', 'HOSTS', 'CASTS_TO')
                    THEN i.node_id || ' --' || e.type || '--> ' || e.to_id
                  ELSE e.from_id || ' --' || e.type || '--> ' || i.node_id
                END
              ),
              i.visited || (
                CASE
                  WHEN e.from_id = i.node_id AND e.type IN ('POWERS', 'HOSTS', 'CASTS_TO') THEN e.to_id
                  ELSE e.from_id
                END
              ) || ','
            FROM imp i
            JOIN edges e ON (
              (e.from_id = i.node_id AND e.type IN ('POWERS', 'HOSTS', 'CASTS_TO')) OR
              (e.to_id = i.node_id AND e.type IN ('DEPENDS_ON', 'USES_LIB'))
            )
            WHERE i.depth < ?
              AND instr(
                i.visited,
                ',' || (
                  CASE
                    WHEN e.from_id = i.node_id AND e.type IN ('POWERS', 'HOSTS', 'CASTS_TO') THEN e.to_id
                    ELSE e.from_id
                  END
                ) || ','
              ) = 0
          )
          SELECT i.node_id, i.depth, i.via, i.path_trace, n.type, n.label, n.attrs_json
          FROM imp i
          LEFT JOIN nodes n ON n.id = i.node_id
          WHERE i.depth > 0
          ORDER BY i.depth ASC, i.node_id ASC
          `
        )
        .all(rootId, rootId, rootId, depthLimit);

      const impactedMap = new Map();
      const paths = [];
      const criticalWarnings = [];
      if (rootNode.attrs && rootNode.attrs.criticalWarning) {
        criticalWarnings.push(rootNode.attrs.criticalWarning);
      }
      for (const r of rows) {
        if (!impactedMap.has(r.node_id)) {
          const attrs = safeJsonParse(r.attrs_json, {});
          if (r.type && r.label) {
            impactedMap.set(r.node_id, {
              id: r.node_id,
              type: r.type,
              label: r.label,
              depth: r.depth,
              via: r.via,
            });
          }
          if (attrs && attrs.criticalWarning) {
            criticalWarnings.push(attrs.criticalWarning);
          }
        }
        paths.push(String(r.path_trace || "").split("||").filter(Boolean));
      }

      return {
        ok: true,
        root: rootNode,
        impactedCount: impactedMap.size,
        impactedNodes: Array.from(impactedMap.values()),
        paths,
        criticalWarnings: Array.from(new Set(criticalWarnings)),
      };
    } finally {
      db.close();
    }
  }

  function getEmbeddingRecord(nodeId) {
    if (!isAvailable() || !fs.existsSync(dbPath)) return null;
    const db = openDb({ readOnly: true });
    if (!db) return null;
    try {
      const row = db
        .prepare("SELECT node_id, model, dim, content_hash, vector_blob, updated_at FROM embeddings WHERE node_id = ?")
        .get(nodeId);
      if (!row) return null;
      const vector = decodeFloat32Vector(row.vector_blob);
      if (!vector) return null;
      return {
        nodeId: row.node_id,
        model: row.model,
        dim: row.dim,
        hash: row.content_hash,
        updatedAt: row.updated_at,
        vector,
      };
    } finally {
      db.close();
    }
  }

  function getEmbedding(nodeId) {
    const rec = getEmbeddingRecord(nodeId);
    return rec ? rec.vector : null;
  }

  function setEmbedding(nodeId, { hash, model = "nomic-embed-text", vector }) {
    if (!isAvailable() || !nodeId || !Array.isArray(vector)) return false;
    const db = openDb();
    try {
      const blob = encodeFloat32Vector(vector);
      db.prepare(`
        INSERT INTO embeddings (node_id, model, dim, content_hash, vector_blob, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id) DO UPDATE SET
          model = excluded.model,
          dim = excluded.dim,
          content_hash = excluded.content_hash,
          vector_blob = excluded.vector_blob,
          updated_at = excluded.updated_at
      `).run(nodeId, String(model || "nomic-embed-text"), vector.length, String(hash || ""), blob, new Date().toISOString());
      return true;
    } finally {
      db.close();
    }
  }

  function setEmbeddingsBatch(records) {
    if (!isAvailable() || !Array.isArray(records) || !records.length) return 0;
    const db = openDb();
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const stmt = db.prepare(`
          INSERT INTO embeddings (node_id, model, dim, content_hash, vector_blob, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(node_id) DO UPDATE SET
            model = excluded.model,
            dim = excluded.dim,
            content_hash = excluded.content_hash,
            vector_blob = excluded.vector_blob,
            updated_at = excluded.updated_at
        `);
        const now = new Date().toISOString();
        let count = 0;
        for (const r of records) {
          if (!r || !r.nodeId || !Array.isArray(r.vector)) continue;
          stmt.run(
            r.nodeId,
            String(r.model || "nomic-embed-text"),
            r.vector.length,
            String(r.hash || ""),
            encodeFloat32Vector(r.vector),
            r.updatedAt || now
          );
          count += 1;
        }
        db.exec("COMMIT");
        return count;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    } finally {
      db.close();
    }
  }

  function embeddingStats() {
    if (!isAvailable() || !fs.existsSync(dbPath)) {
      return { engine: "sqlite-blob", dbPath, model: "nomic-embed-text", updatedAt: null, count: 0 };
    }
    const db = openDb({ readOnly: true });
    if (!db) return { engine: "sqlite-blob", dbPath, model: "nomic-embed-text", updatedAt: null, count: 0 };
    try {
      const row = db
        .prepare("SELECT COUNT(*) AS count, MAX(updated_at) AS updatedAt, MAX(model) AS model FROM embeddings")
        .get();
      return {
        engine: "sqlite-blob",
        dbPath,
        model: (row && row.model) || "nomic-embed-text",
        updatedAt: (row && row.updatedAt) || null,
        count: row ? Number(row.count) || 0 : 0,
      };
    } catch {
      return { engine: "sqlite-blob", dbPath, model: "nomic-embed-text", updatedAt: null, count: 0 };
    } finally {
      db.close();
    }
  }

  function importLegacyVectorsJson(vectorsJsonPath) {
    if (!isAvailable() || !vectorsJsonPath || !fs.existsSync(vectorsJsonPath)) {
      return { imported: 0, skipped: true };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(vectorsJsonPath, "utf8"));
      const map = parsed && parsed.vectors && typeof parsed.vectors === "object" ? parsed.vectors : {};
      const records = [];
      for (const [nodeId, rec] of Object.entries(map)) {
        if (!rec || !Array.isArray(rec.vector)) continue;
        records.push({
          nodeId,
          hash: rec.hash || "",
          model: rec.model || parsed.model || "nomic-embed-text",
          vector: rec.vector,
          updatedAt: rec.updatedAt || parsed.updatedAt || new Date().toISOString(),
        });
      }
      const imported = setEmbeddingsBatch(records);
      return { ok: true, imported };
    } catch (err) {
      return { ok: false, imported: 0, error: err.message };
    }
  }

  function queryWithAttachedDb(alias, attachedDbPath, fn) {
    if (!isAvailable() || !attachedDbPath || !fs.existsSync(attachedDbPath)) return null;
    const safeAlias = String(alias || "").replace(/[^a-zA-Z0-9_]/g, "");
    if (!safeAlias || safeAlias === "main" || safeAlias === "temp") {
      throw new Error(`Invalid ATTACH alias '${alias}'`);
    }
    const db = openDb();
    try {
      db.prepare(`ATTACH DATABASE ? AS ${safeAlias}`).run(attachedDbPath);
      try {
        return fn(db, safeAlias);
      } finally {
        try {
          db.exec(`DETACH DATABASE ${safeAlias}`);
        } catch {}
      }
    } finally {
      db.close();
    }
  }

  function getStorageStats() {
    const exists = Boolean(dbPath && fs.existsSync(dbPath));
    const dbSizeBytes = exists ? fs.statSync(dbPath).size : 0;
    if (!isAvailable() || !exists) {
      return {
        engine: "json-fallback",
        dbPath,
        dbSizeBytes,
        nodeCount: 0,
        edgeCount: 0,
        embeddingCount: 0,
        journalCount: 0,
      };
    }
    const db = openDb({ readOnly: true });
    try {
      const nodeCount = db.prepare("SELECT COUNT(*) AS c FROM nodes").get().c || 0;
      const edgeCount = db.prepare("SELECT COUNT(*) AS c FROM edges").get().c || 0;
      const embeddingCount = db.prepare("SELECT COUNT(*) AS c FROM embeddings").get().c || 0;
      const journalCount = db.prepare("SELECT COUNT(*) AS c FROM override_journal").get().c || 0;
      return {
        engine: "sqlite-wal",
        dbPath,
        dbSizeBytes,
        nodeCount,
        edgeCount,
        embeddingCount,
        journalCount,
      };
    } catch {
      return {
        engine: "sqlite-wal",
        dbPath,
        dbSizeBytes,
        nodeCount: 0,
        edgeCount: 0,
        embeddingCount: 0,
        journalCount: 0,
      };
    } finally {
      db.close();
    }
  }

  function upsertCapabilitySummary(rec) {
    if (!isAvailable() || !rec || !rec.ownerId) return false;
    const db = openDb();
    try {
      db.prepare(`
        INSERT INTO capability_summaries (
          owner_id, kind, schema_version, evidence_hash,
          fact_card_json, capability_card_json, summarizer, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_id) DO UPDATE SET
          kind = excluded.kind,
          schema_version = excluded.schema_version,
          evidence_hash = excluded.evidence_hash,
          fact_card_json = excluded.fact_card_json,
          capability_card_json = excluded.capability_card_json,
          summarizer = excluded.summarizer,
          updated_at = excluded.updated_at
      `).run(
        rec.ownerId,
        rec.kind || "app",
        Number(rec.schemaVersion) || 1,
        String(rec.evidenceHash || ""),
        JSON.stringify(rec.factCard || {}),
        JSON.stringify(rec.capabilityCard || {}),
        String(rec.summarizer || "deterministic"),
        rec.updatedAt || new Date().toISOString()
      );
      return true;
    } finally {
      db.close();
    }
  }

  function getCapabilitySummary(ownerId) {
    if (!isAvailable() || !ownerId || !fs.existsSync(dbPath)) return null;
    const db = openDb({ readOnly: true });
    if (!db) return null;
    try {
      const r = db
        .prepare("SELECT * FROM capability_summaries WHERE owner_id = ?")
        .get(ownerId);
      if (!r) return null;
      return {
        ownerId: r.owner_id,
        kind: r.kind,
        schemaVersion: r.schema_version,
        evidenceHash: r.evidence_hash,
        factCard: safeJsonParse(r.fact_card_json, {}),
        capabilityCard: safeJsonParse(r.capability_card_json, {}),
        summarizer: r.summarizer,
        updatedAt: r.updated_at,
      };
    } catch {
      return null;
    } finally {
      db.close();
    }
  }

  function listCapabilitySummaries({ kind = null } = {}) {
    if (!isAvailable() || !fs.existsSync(dbPath)) return [];
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const rows = kind
        ? db.prepare("SELECT * FROM capability_summaries WHERE kind = ? ORDER BY owner_id ASC").all(kind)
        : db.prepare("SELECT * FROM capability_summaries ORDER BY owner_id ASC").all();
      return rows.map((r) => ({
        ownerId: r.owner_id,
        kind: r.kind,
        schemaVersion: r.schema_version,
        evidenceHash: r.evidence_hash,
        factCard: safeJsonParse(r.fact_card_json, {}),
        capabilityCard: safeJsonParse(r.capability_card_json, {}),
        summarizer: r.summarizer,
        updatedAt: r.updated_at,
      }));
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  function upsertBridgeProposal(rec) {
    if (!isAvailable() || !rec || !rec.id) return false;
    const db = openDb();
    try {
      const existing = db.prepare("SELECT status, feedback_note FROM bridge_proposals WHERE id = ?").get(rec.id);
      // Preserve explicit user feedback status (accept/shortlist/dismiss/built) on re-exploration
      const preservedStatus =
        existing && existing.status && existing.status !== "proposed" ? existing.status : rec.status || "proposed";
      const preservedNote =
        existing && existing.feedback_note ? existing.feedback_note : rec.feedbackNote || "";
      db.prepare(`
        INSERT INTO bridge_proposals (
          id, pair_key, from_owner, to_owner, gumbridge_subtype, code_bridge_kind,
          title, proposal_json, score, status, feedback_note, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          pair_key = excluded.pair_key,
          from_owner = excluded.from_owner,
          to_owner = excluded.to_owner,
          gumbridge_subtype = excluded.gumbridge_subtype,
          code_bridge_kind = excluded.code_bridge_kind,
          title = excluded.title,
          proposal_json = excluded.proposal_json,
          score = excluded.score,
          status = excluded.status,
          feedback_note = excluded.feedback_note,
          updated_at = excluded.updated_at
      `).run(
        rec.id,
        rec.pairKey || [rec.fromOwner, rec.toOwner].sort().join("<->"),
        rec.fromOwner || "",
        rec.toOwner || "",
        rec.gumbridgeSubtype || "entity-associative",
        rec.suggestedCodeBridgeKind || rec.codeBridgeKind || "route-bridge",
        rec.title || rec.id,
        JSON.stringify({ ...rec, status: preservedStatus, feedbackNote: preservedNote }),
        Number(rec.score != null ? rec.score : rec.scores && rec.scores.composite) || 0,
        preservedStatus,
        preservedNote,
        rec.updatedAt || rec.createdAt || new Date().toISOString()
      );
      return true;
    } finally {
      db.close();
    }
  }

  function getBridgeProposal(id) {
    if (!isAvailable() || !id || !fs.existsSync(dbPath)) return null;
    const db = openDb({ readOnly: true });
    if (!db) return null;
    try {
      const r = db.prepare("SELECT * FROM bridge_proposals WHERE id = ?").get(id);
      if (!r) return null;
      return {
        ...safeJsonParse(r.proposal_json, {}),
        id: r.id,
        pairKey: r.pair_key,
        fromOwner: r.from_owner,
        toOwner: r.to_owner,
        gumbridgeSubtype: r.gumbridge_subtype,
        suggestedCodeBridgeKind: r.code_bridge_kind,
        title: r.title,
        score: r.score,
        status: r.status,
        feedbackNote: r.feedback_note,
        updatedAt: r.updated_at,
      };
    } catch {
      return null;
    } finally {
      db.close();
    }
  }

  function listBridgeProposals({ status = null, ownerId = null, limit = 100 } = {}) {
    if (!isAvailable() || !fs.existsSync(dbPath)) return [];
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const where = [];
      const params = [];
      if (status) {
        where.push("status = ?");
        params.push(status);
      }
      if (ownerId) {
        where.push("(from_owner = ? OR to_owner = ?)");
        params.push(ownerId, ownerId);
      }
      params.push(Math.max(1, Number(limit) || 100));
      const rows = db
        .prepare(
          `SELECT * FROM bridge_proposals
           ${where.length ? "WHERE " + where.join(" AND ") : ""}
           ORDER BY score DESC, updated_at DESC
           LIMIT ?`
        )
        .all(...params);
      return rows.map((r) => ({
        ...safeJsonParse(r.proposal_json, {}),
        id: r.id,
        pairKey: r.pair_key,
        fromOwner: r.from_owner,
        toOwner: r.to_owner,
        gumbridgeSubtype: r.gumbridge_subtype,
        suggestedCodeBridgeKind: r.code_bridge_kind,
        title: r.title,
        score: r.score,
        status: r.status,
        feedbackNote: r.feedback_note,
        updatedAt: r.updated_at,
      }));
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  function updateBridgeProposalFeedback(id, { status = "proposed", feedbackNote = "" } = {}) {
    if (!isAvailable() || !id) return null;
    const allowed = new Set(["proposed", "accept", "accepted", "shortlist", "shortlisted", "dismiss", "dismissed", "built"]);
    const normMap = { accept: "accepted", shortlist: "shortlisted", dismiss: "dismissed" };
    const raw = String(status || "proposed").toLowerCase();
    const normStatus = normMap[raw] || (allowed.has(raw) ? raw : "proposed");
    const db = openDb();
    try {
      const existing = db.prepare("SELECT * FROM bridge_proposals WHERE id = ?").get(id);
      if (!existing) return null;
      const now = new Date().toISOString();
      const note = String(feedbackNote || existing.feedback_note || "");
      const updatedObj = {
        ...safeJsonParse(existing.proposal_json, {}),
        status: normStatus,
        feedbackNote: note,
        updatedAt: now,
      };
      db.prepare(
        "UPDATE bridge_proposals SET status = ?, feedback_note = ?, proposal_json = ?, updated_at = ? WHERE id = ?"
      ).run(normStatus, note, JSON.stringify(updatedObj), now, id);
      return updatedObj;
    } finally {
      db.close();
    }
  }

  return {
    dbPath,
    isAvailable,
    hasData,
    openDb,
    loadState,
    saveState,
    appendOverrideOp,
    searchFts,
    neighborsRecursive,
    impactRecursive,
    getEmbedding,
    getEmbeddingRecord,
    setEmbedding,
    setEmbeddingsBatch,
    embeddingStats,
    importLegacyVectorsJson,
    queryWithAttachedDb,
    getStorageStats,
    upsertCapabilitySummary,
    getCapabilitySummary,
    listCapabilitySummaries,
    upsertBridgeProposal,
    getBridgeProposal,
    listBridgeProposals,
    updateBridgeProposalFeedback,
  };
}

module.exports = {
  createSqliteGraphStore,
  encodeFloat32Vector,
  decodeFloat32Vector,
  buildSearchText,
};
