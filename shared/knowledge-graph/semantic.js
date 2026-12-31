"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { resolveConversationalQuery } = require("./gumbridge");

function buildSemanticNodeText(node) {
  if (!node) return "";
  const attrs = node.attrs || {};
  return [
    node.type ? `type:${node.type}` : "",
    node.namespace ? `namespace:${node.namespace}` : "",
    node.label || node.id,
    ...(node.aliases || []).slice(0, 6),
    ...(node.tags || []).slice(0, 8),
    node.notes || "",
    attrs.roomName ? `room:${attrs.roomName}` : "",
    attrs.description || "",
    attrs.decontextualizedSummary ? String(attrs.decontextualizedSummary).slice(0, 500) : "",
    Array.isArray(attrs.bridgeAnchors) && attrs.bridgeAnchors.length
      ? `bridges:${attrs.bridgeAnchors.slice(0, 8).join("; ")}`
      : "",
    attrs.capabilitySummary && attrs.capabilitySummary.oneLiner
      ? `capability:${attrs.capabilitySummary.oneLiner}`
      : "",
    attrs.capabilitySummary && Array.isArray(attrs.capabilitySummary.providesPrimitives)
      ? `provides:${attrs.capabilitySummary.providesPrimitives.join(" ")}`
      : "",
    attrs.capabilitySummary && Array.isArray(attrs.capabilitySummary.consumesNeeds)
      ? `needs:${attrs.capabilitySummary.consumesNeeds.join(" ")}`
      : "",
    attrs.summary || "",
    attrs.content ? String(attrs.content).slice(0, 400) : "",
  ]
    .filter(Boolean)
    .map((x) => String(x).trim())
    .join(" | ")
    .slice(0, 1400);
}

function hashText(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 16);
}

/**
 * Create a vector store backed by SQLite binary Float32Array BLOBs when sqliteStore is available,
 * with automatic migration from legacy .vectors.json and transparent JSON fallback.
 */
function createVectorStore(filePath, { sqliteStore = null } = {}) {
  if (sqliteStore && sqliteStore.isAvailable()) {
    let migrated = false;
    function ensureMigrated() {
      if (migrated) return;
      migrated = true;
      if (filePath && fs.existsSync(filePath) && sqliteStore.embeddingStats().count === 0) {
        sqliteStore.importLegacyVectorsJson(filePath);
      }
    }
    return {
      filePath,
      engine: "sqlite-blob",
      load() {
        ensureMigrated();
        return sqliteStore.embeddingStats();
      },
      save() {
        return sqliteStore.embeddingStats();
      },
      getVector(nodeId) {
        ensureMigrated();
        return sqliteStore.getEmbedding(nodeId);
      },
      getRecord(nodeId) {
        ensureMigrated();
        return sqliteStore.getEmbeddingRecord(nodeId);
      },
      setRecord(nodeId, { hash, model, vector }) {
        sqliteStore.setEmbedding(nodeId, { hash, model, vector });
      },
      stats() {
        ensureMigrated();
        return sqliteStore.embeddingStats();
      },
    };
  }

  let loaded = false;
  let state = { version: 1, model: "nomic-embed-text", updatedAt: null, vectors: {} };

  function load() {
    loaded = true;
    try {
      if (filePath && fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (parsed && typeof parsed === "object" && parsed.vectors && typeof parsed.vectors === "object") {
          state = {
            version: parsed.version || 1,
            model: parsed.model || "nomic-embed-text",
            updatedAt: parsed.updatedAt || null,
            vectors: parsed.vectors,
          };
          return state;
        }
      }
    } catch {}
    state = { version: 1, model: "nomic-embed-text", updatedAt: null, vectors: {} };
    return state;
  }

  function ensureLoaded() {
    if (!loaded) load();
    return state;
  }

  function save() {
    ensureLoaded();
    if (!filePath) return state;
    state.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
    return state;
  }

  function getVector(nodeId) {
    ensureLoaded();
    const rec = state.vectors[nodeId];
    return rec && Array.isArray(rec.vector) ? rec.vector : null;
  }

  function getRecord(nodeId) {
    ensureLoaded();
    return state.vectors[nodeId] || null;
  }

  function setRecord(nodeId, { hash, model, vector }) {
    ensureLoaded();
    state.vectors[nodeId] = {
      hash,
      model,
      updatedAt: new Date().toISOString(),
      vector,
    };
  }

  function stats() {
    ensureLoaded();
    return {
      filePath,
      model: state.model,
      updatedAt: state.updatedAt,
      count: Object.keys(state.vectors).length,
    };
  }

  return {
    filePath,
    load,
    save,
    getVector,
    getRecord,
    setRecord,
    stats,
  };
}

/**
 * Incrementally embed Knowledge Graph nodes using a local GPU embedding client.
 */
async function embedGraphNodes(
  store,
  localAi,
  { vectorStore = null, model = "nomic-embed-text", limit = 1500, force = false, concurrency = 4 } = {}
) {
  store.ensureLoaded();
  if (!localAi || typeof localAi.embed !== "function") {
    return { ok: false, error: "Local AI client unavailable", embedded: 0, skipped: 0, failed: 0, totalVectors: 0 };
  }
  const vsPath =
    vectorStore ||
    createVectorStore(store.filePath ? store.filePath.replace(/\.json$/i, "") + ".vectors.json" : null, {
      sqliteStore: store._sqliteStore || null,
    });

  const nodes = Object.values(store.state.nodes || {}).slice(0, Math.max(1, Number(limit) || 1500));
  const pending = [];
  let skipped = 0;

  for (const n of nodes) {
    const text = buildSemanticNodeText(n);
    const hash = hashText(text);
    const existing = vsPath.getRecord(n.id);
    if (!force && existing && existing.hash === hash && existing.model === model && Array.isArray(existing.vector)) {
      skipped += 1;
      continue;
    }
    pending.push({ id: n.id, text, hash });
  }

  const t0 = Date.now();
  let embedded = 0;
  let failed = 0;
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, Number(concurrency) || 4), Math.max(1, pending.length));

  async function worker() {
    while (cursor < pending.length) {
      const idx = cursor++;
      const item = pending[idx];
      const res = await localAi.embed(item.text, { model });
      if (res && res.ok && Array.isArray(res.vector)) {
        vsPath.setRecord(item.id, { hash: item.hash, model: res.model || model, vector: res.vector });
        embedded += 1;
      } else {
        failed += 1;
      }
    }
  }

  if (pending.length > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (embedded > 0) vsPath.save();
  }

  return {
    ok: failed === 0 || embedded > 0 || skipped > 0,
    model,
    nodeCount: nodes.length,
    embedded,
    skipped,
    failed,
    totalVectors: vsPath.stats().count,
    elapsedMs: Date.now() - t0,
  };
}

/**
 * Store split asymmetric nomic-embed-text vectors per Capability Card:
 *   - `cap:provides:<ownerId>` (what this app/lib provides)
 *   - `cap:needs:<ownerId>`    (what this app/lib consumes/needs)
 * Hash-cached inside SQLite `embeddings` so unchanged cards skip re-embedding.
 */
async function embedCapabilityVectors(
  store,
  localAi,
  { cards = [], vectorStore = null, model = "nomic-embed-text", force = false, concurrency = 4 } = {}
) {
  if (!localAi || typeof localAi.embed !== "function") {
    return { ok: false, error: "Local AI client unavailable", embedded: 0, skipped: 0, failed: 0, totalVectors: 0 };
  }
  const vs =
    vectorStore ||
    createVectorStore(store && store.filePath ? store.filePath.replace(/\.json$/i, "") + ".vectors.json" : null, {
      sqliteStore: (store && store._sqliteStore) || null,
    });

  const pending = [];
  let skipped = 0;
  for (const c of cards || []) {
    if (!c || !c.ownerId) continue;
    const providesText = [
      c.displayName || c.ownerId,
      c.oneLiner || "",
      ...(c.providesPrimitives || []),
      ...(c.transports || []),
      ...(c.surfaces || []),
      ...(c.artifactsProduced || []),
      ...(c.coreCapabilities || []),
    ]
      .filter(Boolean)
      .join(" | ")
      .slice(0, 1200);
    const needsText = [
      c.displayName || c.ownerId,
      "needs:",
      ...(c.consumesNeeds || []),
      ...(c.domains || []),
      ...(c.constraints || []),
    ]
      .filter(Boolean)
      .join(" | ")
      .slice(0, 800);

    for (const [key, text] of [
      [`cap:provides:${c.ownerId}`, providesText],
      [`cap:needs:${c.ownerId}`, needsText],
    ]) {
      const hash = hashText(text);
      const existing = vs.getRecord(key);
      if (!force && existing && existing.hash === hash && existing.model === model && Array.isArray(existing.vector)) {
        skipped += 1;
        continue;
      }
      pending.push({ key, text, hash });
    }
  }

  const t0 = Date.now();
  let embedded = 0;
  let failed = 0;
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, Number(concurrency) || 4), Math.max(1, pending.length));

  async function worker() {
    while (cursor < pending.length) {
      const idx = cursor++;
      const item = pending[idx];
      try {
        const res = await localAi.embed(item.text, { model });
        if (res && res.ok && Array.isArray(res.vector)) {
          vs.setRecord(item.key, { hash: item.hash, model: res.model || model, vector: res.vector });
          embedded += 1;
        } else {
          failed += 1;
        }
      } catch {
        failed += 1;
      }
    }
  }

  if (pending.length > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (embedded > 0) vs.save();
  }

  return {
    ok: failed === 0 || embedded > 0 || skipped > 0,
    model,
    cardCount: (cards || []).length,
    embedded,
    skipped,
    failed,
    totalVectors: vs.stats().count,
    elapsedMs: Date.now() - t0,
  };
}

/**
 * Compile privacy-scoped hybrid context combining FTS5, lexical matching, and sidecar vector cosine similarity.
 */
async function semanticContextSearch(
  store,
  query,
  {
    localAi = null,
    vectorStore = null,
    discourseStore = null,
    codeStore = null,
    recentTurns = [],
    privacyMax = "lan",
    namespaces = null,
    tokenBudget = 1200,
    surface = "general",
    asOf = null,
    model = "nomic-embed-text",
  } = {}
) {
  store.ensureLoaded();
  const vs =
    vectorStore ||
    (store.filePath || store._sqliteStore
      ? createVectorStore(store.filePath ? store.filePath.replace(/\.json$/i, "") + ".vectors.json" : null, {
          sqliteStore: store._sqliteStore || null,
        })
      : null);

  // Zero-latency pragmatic bridging resolution against recent turns, discourse, & code graph
  const bridgeResolution = resolveConversationalQuery(query, {
    recentTurns,
    discourseStore,
    codeStore,
  });
  const effectiveQuery = bridgeResolution.expandedQuery || String(query || "").trim();

  let queryVector = null;
  let embeddingUsed = false;
  const hasNodeVectors = Boolean(vs && vs.stats().count > 0);
  const hasCodeVectors = Boolean(
    codeStore && typeof codeStore.getEmbeddingStats === "function" && codeStore.getEmbeddingStats().count > 0
  );
  if (effectiveQuery && localAi && typeof localAi.embed === "function" && (hasNodeVectors || hasCodeVectors)) {
    const emb = await localAi.embed(effectiveQuery, { model, timeoutMs: 2500 });
    if (emb && emb.ok && Array.isArray(emb.vector)) {
      queryVector = emb.vector;
      embeddingUsed = true;
    }
  }

  let codeVectorHits = [];
  if (queryVector && codeStore && typeof codeStore.semanticSearchCode === "function") {
    try {
      codeVectorHits = codeStore.semanticSearchCode(queryVector, { limit: 6, minScore: 0.35 }) || [];
    } catch {}
  }

  const result = store.compileContext({
    query: effectiveQuery,
    surface,
    namespaces,
    privacyMax,
    tokenBudget,
    asOf,
    queryVector,
    vectorLookup: vs ? (id) => vs.getVector(id) : null,
    discourseStore,
    codeStore,
    codeVectorHits,
    resolvedBridges: bridgeResolution.resolutions,
  });

  return {
    ...result,
    originalQuery: bridgeResolution.originalQuery,
    expandedQuery: bridgeResolution.expandedQuery,
    embeddingUsed,
    vectorCount: vs ? vs.stats().count : 0,
    codeVectorCount: hasCodeVectors ? codeStore.getEmbeddingStats().count : 0,
  };
}

/**
 * Ask a local GPU LLM for structured resolution advice on open Knowledge Graph contradictions.
 */
async function adviseContradictions(store, localAi, { limit = 5, model = "qwen2.5:3b" } = {}) {
  store.ensureLoaded();
  const inf = store.state.inferences || {};
  const contradictions = Array.isArray(inf.contradictions) ? inf.contradictions.slice(0, limit) : [];
  if (contradictions.length === 0) {
    return { ok: true, recommendations: [], count: 0 };
  }
  if (!localAi || typeof localAi.extractJson !== "function") {
    return { ok: false, error: "Local AI client unavailable", recommendations: [], count: contradictions.length };
  }
  const res = await localAi.extractJson({
    model,
    system:
      "You are auditing a smart-home & compute cluster knowledge graph. Given contradictions, return JSON: {\"recommendations\":[{\"id\":\"...\",\"likelyTruth\":\"...\",\"confidence\":0.0,\"action\":\"...\"}]}",
    prompt: JSON.stringify(contradictions),
    timeoutMs: 8000,
  });
  if (!res.ok || !res.data) {
    return { ok: false, error: res.error || "Advice failed", recommendations: [], count: contradictions.length };
  }
  const recs = Array.isArray(res.data.recommendations) ? res.data.recommendations : [];
  return {
    ok: true,
    count: contradictions.length,
    recommendations: recs,
    latencyMs: res.latencyMs,
    tokPerSec: res.tokPerSec,
  };
}

module.exports = {
  buildSemanticNodeText,
  createVectorStore,
  embedGraphNodes,
  embedCapabilityVectors,
  semanticContextSearch,
  adviseContradictions,
};
