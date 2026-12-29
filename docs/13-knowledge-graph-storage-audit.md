# 13 — Knowledge Graph Storage Audit & Standardization Proposal

> **Scope:** Evaluation of Pocket Cloud's current Knowledge Graph persistence, indexing, vector storage, and query layer (`shared/knowledge-graph/` + `apps/knowledge-graph/`), along with a standardized, zero-dependency target architecture.

---

## 1. Current Storage & Query Architecture (Measured Findings)

Today, the Pocket Cloud Knowledge Graph persists state across three separate files per runtime instance:

| Artifact | Path (Workstation CLI) | Measured Size | Producer / Consumer | Format & Role |
|---|---|---|---|---|
| Primary Graph State | `.cluster/knowledge-graph.json` | 1,661,844 bytes (~1.58 MiB) | `shared/knowledge-graph/graph-store.js` (`KnowledgeGraphStore`) | Monolithic pretty-printed JSON containing `nodes` (714), `edges` (1,339), `actions` (23), `inferences`, `versionControl`, `history` (57 snapshots), and `overrides` (72 overrides) |
| SQLite FTS5 Sidecar | `.cluster/knowledge-graph.sqlite` | 1,712,128 bytes (~1.63 MiB) | `shared/knowledge-graph/sqlite-index.js` (`createSqliteIndex`) | `node:sqlite` WAL database (`nodes`, `edges`, `nodes_fts` virtual table) used as a read-only full-text search accelerator |
| Semantic Vector Sidecar | `.cluster/knowledge-graph.vectors.json` | 9,515,918 bytes (~9.08 MiB) | `shared/knowledge-graph/semantic.js` (`createVectorStore`) | Uncompressed JSON map of `nodeId -> { hash, model, updatedAt, vector: number[] }` |

### Existing Open-Standards Foundations Already Built
`shared/knowledge-graph/` already includes strong building blocks for standards-based interoperability:
- **Ontology & Privacy Governance (`schema.js`)**: `schemaRegistry` maps node and edge types to `schema.org`, `brickschema.org/schema/Brick#`, and `W3C PROV-O` (`http://www.w3.org/ns/prov#`) URIs, exposes `getJsonLdContext()`, and enforces `namespace` and `privacyScope` (`public` < `lan` < `private` < `vault`).
- **Bi-Temporal Fields (`graph-store.js`)**: Nodes and edges carry `observedAt`, `validFrom`, `validTo`, `source`, and `confidence`, with `isEdgeActiveAt(edge, asOf)` and `retireEdge()`.
- **Multi-Format Exporters (`exporters.js`)**: `exportGraph(state, format, opts)` already exports privacy- and namespace-filtered subgraphs as `json`, `jsonld` (JSON-LD 1.1 `@context` + `@graph`), `graphml`, `nquads` (RDF 1.1 N-Quads with named graphs per namespace), and `cypher` (openCypher `MERGE` statements).
- **Extensible Collector Registry (`collectors.js`)**: `collectorRegistry` ingests external stores (`riddles-diary`, `even-caster-palace`, `pocket-call`, `ai-threads`) into the unified graph.

---

## 2. Concrete Bottlenecks & Drift Identified

1. **Full-Graph Write Amplification (`graph-store.js` + `sqlite-index.js`)**
   - Every `KnowledgeGraphStore.save()` performs a synchronous `JSON.stringify(this.state, null, 2)` of the entire ~1.6 MiB state, writes a temp file, atomically renames it, and then calls `_syncSqliteIndex()`.
   - `sqliteIndex.rebuild(state)` executes `DELETE FROM nodes; DELETE FROM edges; DELETE FROM nodes_fts;` and re-inserts every node, edge, and FTS5 row inside a blocking `BEGIN IMMEDIATE` transaction on every save—even when only a single node override or action stat changed.
   - Furthermore, `sqlite-index.js` omits `attrs`, `aliases`, `tags`, `overrides`, `actions`, and `history`, so SQLite cannot replace the JSON file today.

2. **Quadratic / Linear In-Memory Graph Traversals (`graph-store.js`)**
   - `upsertEdge()` calls `this.state.edges.findIndex((e) => e.id === id)` on a flat array, making bulk sync `O(E^2)`.
   - `neighbors()`, `impactAnalysis()`, `queryPattern()`, and `compileContext()` perform linear scans over `this.state.edges` at every hop rather than maintaining adjacency lists or executing indexed SQLite queries.

3. **Split-Brain Paths & Multi-File Sprawl**
   - The workstation CLI (`controller/lib/graph.js`) reads and writes `<repo>/.cluster/knowledge-graph.json`, whereas `apps/knowledge-graph/server.js` defaults to `~/.cluster/knowledge-graph-app/knowledge-graph.json`.
   - Meanwhile, semantic embeddings live in a separate 9.5 MB `.vectors.json` file, creating three separate persistence lifecycles that can drift out of sync or suffer concurrent write races when multiple local apps read/write simultaneously.

4. **Uncompressed Vector JSON Overhead (`semantic.js`)**
   - Storing dense `nomic-embed-text` embedding floats as formatted JSON text inflates 9.5 MB of disk/parse cost. Packing the same floats as IEEE-754 `Float32Array` binary `BLOB`s cuts size by ~3.5x–4x (to ~2.4 MB) and eliminates `JSON.parse()` overhead on every vector lookup.
   - `compileContext()` also performs a linear brute-force `cosineSimilarity()` scan across nodes in JavaScript.

5. **Schema Registry & N-Quads Exporter Drift**
   - `NODE_TYPES` in `schema.js` lists 20 static types, omitting dynamic types registered at runtime by collectors and sync (`notebook`, `call_session`, `ai_thread`, `feedback`). Static inspection or exporters relying solely on `NODE_TYPES` miss these types unless `schemaRegistry.listNodeTypes()` is consulted.
   - In `exporters.js` (`serializeNQuads`), lines 192–194 evaluate a ternary where both branches produce `<${PC_BASE}${encodeURIComponent(n.type)}>` instead of resolving non-`pc:` ontology IRIs (`schema:`, `brick:`, `prov:`) to full RDF IRIs.

6. **Override Replication Without Causal Tombstones (`apps/knowledge-graph/server.js`)**
   - `POST /api/overrides/sync` calls `store.mergeOverrides()`, which merges raw `nodePatches`, `addedNodes`, `addedEdges`, `removedEdges`, and `dismissedProposals` JSON snapshots. Deletions of `addedNodes` are not tracked with tombstones, and concurrent edits across peers lack an append-only causal journal.

---

## 3. Recommended Standardized Target Architecture

To stay **100% zero-npm-dependency** and run identically on **Termux (Android 12–15)**, **Linux**, and **macOS**, Pocket Cloud should standardize on **SQLite WAL (`node:sqlite`) as the single canonical property-graph store**, paired with **JSON-LD 1.1 / RDF N-Quads** as the canonical portable interchange standard.

### 3.1 Storage Layer: Single SQLite WAL Database (`knowledge-graph.db`)
Replace the three separate files (`.json` + `.sqlite` + `.vectors.json`) with one transactional `node:sqlite` WAL database behind a `StorageAdapter` interface (`SqliteGraphAdapter` primary, `JsonGraphAdapter` fallback if `node:sqlite` is unavailable):

```sql
-- Canonical Property-Graph + Bi-Temporal + Vector Schema (SQLite WAL + JSON1 + FTS5)
CREATE TABLE nodes (
  id             TEXT PRIMARY KEY,
  type           TEXT NOT NULL,
  label          TEXT NOT NULL,
  namespace      TEXT NOT NULL,
  privacy_scope  TEXT NOT NULL,
  source         TEXT,
  confidence     REAL,
  verified       INTEGER NOT NULL DEFAULT 0,
  observed_at    TEXT,
  valid_from     TEXT,
  valid_to       TEXT,
  updated_at     TEXT NOT NULL,
  aliases_json   TEXT NOT NULL DEFAULT '[]',
  tags_json      TEXT NOT NULL DEFAULT '[]',
  notes          TEXT,
  attrs_json     TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE edges (
  id             TEXT PRIMARY KEY,
  from_id        TEXT NOT NULL,
  to_id          TEXT NOT NULL,
  type           TEXT NOT NULL,
  namespace      TEXT NOT NULL,
  privacy_scope  TEXT NOT NULL,
  source         TEXT,
  confidence     REAL,
  observed_at    TEXT,
  valid_from     TEXT,
  valid_to       TEXT,
  superseded_by  TEXT,
  retired_reason TEXT,
  attrs_json     TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX idx_edges_from_type ON edges(from_id, type, valid_to);
CREATE INDEX idx_edges_to_type   ON edges(to_id, type, valid_to);
CREATE INDEX idx_nodes_type_ns   ON nodes(type, namespace, privacy_scope);

-- Trigger-maintained FTS5 (incremental updates, zero full-table rebuilds)
CREATE VIRTUAL TABLE nodes_fts USING fts5(
  node_id UNINDEXED,
  label,
  aliases,
  tags,
  notes,
  attrs_text,
  content='nodes',
  content_rowid='rowid'
);

-- Packed Float32Array embeddings (~4x smaller than vectors.json)
CREATE TABLE embeddings (
  node_id     TEXT PRIMARY KEY,
  model       TEXT NOT NULL,
  dim         INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  vector_blob BLOB NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Append-only override mutation log for conflict-free peer replication
CREATE TABLE override_journal (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id       TEXT UNIQUE NOT NULL,
  ts          TEXT NOT NULL,
  actor       TEXT NOT NULL,
  op_type     TEXT NOT NULL, -- patch_node | add_node | delete_node | add_edge | remove_edge | dismiss_proposal
  target_id   TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE TABLE snapshots (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  metrics_json TEXT NOT NULL
);
```

**Why this wins on Android + Linux + macOS:**
- **ACID concurrency:** Multiple readers (`apps/work-timeline`, `apps/pocket-call`, `clusterctl graph`) can query concurrently in WAL mode without contending on monolithic JSON rewrites.
- **Incremental mutations:** Updating one node, override, or action updates a single row and FTS5 trigger instead of rewriting 1.6 MiB of JSON + 1.7 MiB of SQLite.
- **Unified vectors:** Embeddings live alongside nodes in `embeddings(vector_blob)` as `Buffer.from(new Float32Array(vec).buffer)`, cutting ~9.5 MB JSON down to ~2.4 MB binary with instant zero-parse reads.

### 3.2 Query Layer: Recursive CTEs + Lightweight openCypher Subset
1. **Indexed Multi-Hop Traversals (`WITH RECURSIVE`)**:
   - `neighbors()`, `impactAnalysis()`, and `queryPattern()` execute recursive SQLite CTEs over `(idx_edges_from_type, idx_edges_to_type)` with cycle guards and `valid_to IS NULL` / `asOf` bi-temporal predicates.
2. **Standardized Declarative Query Language (openCypher Read-Subset)**:
   - Support a constrained openCypher `MATCH` compiler (matching Pocket Cloud's existing `exporters.js` Cypher `MERGE` export):
     ```cypher
     MATCH (a:app)-[r:USES_LIB]->(b:shared_lib)
     WHERE b.id = 'shared_lib:knowledge-graph' AND r.validTo IS NULL
     RETURN a.id, a.label
     ```
   - Compile supported `MATCH` clauses directly into parameterized SQLite `WITH RECURSIVE` queries—giving agents and apps one standard graph query language without installing Neo4j or Kuzu.

### 3.3 Interchange & Timeline Ontology: JSON-LD 1.1 + DOAP/PROV-O
- Keep **JSON-LD 1.1** (`@context` + `@graph`) and **RDF N-Quads** as the canonical export/import interchange formats, fixing `serializeNQuads()` in `exporters.js` to expand `schema:`, `brick:`, `prov:`, and `doap:` CURIEs to full IRIs.
- Extend `schema.js` with work-timeline domain classes so git commits, releases, and repositories stitch cleanly into the standard ontology:
  - `repository` -> `doap:GitRepository` / `schema:SoftwareSourceCode`
  - `commit` / `work_event` -> `prov:Activity` (`prov:wasAssociatedWith`, `prov:used`, `prov:generated`)
  - `release` -> `schema:SoftwareApplication` version snapshot (`prov:wasGeneratedBy`)

---

## 4. Phased Migration Plan

1. **Phase 1 — Dual-Write & Unify Path Resolution (Zero Breaking Changes)**
   - Introduce `StorageAdapter` in `shared/knowledge-graph/` (`SqliteGraphAdapter` + `JsonGraphAdapter`), unify the default path (`~/.cluster/knowledge-graph.db` or `POCKET_CLOUD_GRAPH_DB`), and keep exporting `.cluster/knowledge-graph.json` read-only mirrors during transition.
   - Fix `exporters.js` N-Quads prefix expansion and unify `schemaRegistry` so dynamic collector types (`notebook`, `call_session`, `ai_thread`, `feedback`) appear in schema exports.
2. **Phase 2 — Migrate Embeddings to `Float32Array` BLOBs**
   - Add one-time importer from `.cluster/knowledge-graph.vectors.json` into the SQLite `embeddings` table; drop `.vectors.json` after verification (~75% storage reduction).
3. **Phase 3 — Enable Incremental Writes & `WITH RECURSIVE` Traversals**
   - Replace full-table SQLite rebuilds with incremental `UPSERT` statements + FTS5 triggers; switch `neighbors()`, `impactAnalysis()`, and `queryPattern()` to indexed SQLite queries and `override_journal` peer sync.
4. **Phase 4 — Add Read-Only openCypher Query Endpoint & Timeline Stitching**
   - Expose `POST /api/query` (openCypher read-subset + `asOf` + `privacyMax`) in `apps/knowledge-graph` and let timeline/context consumers (`apps/work-timeline`, `apps/pocket-call`, `shared/context-router`) query live subgraphs over a single standard interface.
