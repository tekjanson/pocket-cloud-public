"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");

process.env.POCKET_CLOUD_SITE_CONFIG = "none";

const { KnowledgeGraphStore, GUMBRIDGE_SUBTYPES, standards } = require("../index");

test("SqliteGraphStore WAL persistence, Float32Array BLOB vectors, WITH RECURSIVE, and N-Quads CURIEs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-sqlite-wal-"));
  const jsonPath = path.join(tmpDir, "knowledge-graph.json");
  const vectorsPath = path.join(tmpDir, "knowledge-graph.vectors.json");

  // Seed legacy .vectors.json to verify automatic Float32Array BLOB migration
  fs.writeFileSync(
    vectorsPath,
    JSON.stringify({
      version: 1,
      model: "nomic-embed-text",
      vectors: {
        "host:gpu-host-1": { hash: "h1", model: "nomic-embed-text", vector: [0.5, 0.25, 0.75, 0.125] },
      },
    })
  );

  const store = new KnowledgeGraphStore({ filePath: jsonPath, mirrorJson: false });
  store.load();
  store.upsertNode({
    id: "host:gpu-host-1",
    type: "host",
    label: "GPU Host",
    namespace: "infra",
    privacyScope: "lan",
  });
  store.upsertNode({
    id: "app:pocket-call",
    type: "app",
    label: "Pocket Call",
    namespace: "infra",
    privacyScope: "lan",
  });
  store.upsertNode({
    id: "device:office_plug",
    type: "device",
    label: "Office Plug",
    namespace: "home",
    privacyScope: "private",
    attrs: { criticalWarning: "Do not cut office power" },
  });
  store.upsertEdge({ from: "host:gpu-host-1", to: "app:pocket-call", type: "HOSTS", namespace: "infra" });
  store.upsertEdge({ from: "device:office_plug", to: "host:gpu-host-1", type: "POWERS", namespace: "home" });
  store.save();

  // Reload from SQLite WAL (mirrorJson: false ensured JSON wasn't written)
  assert.strictEqual(fs.existsSync(jsonPath), false, "mirrorJson:false skips legacy JSON rewrite");
  assert.strictEqual(fs.existsSync(store.dbPath), true, "SQLite WAL DB file exists");

  const reloaded = new KnowledgeGraphStore({ filePath: jsonPath, mirrorJson: false });
  reloaded.load();
  assert.strictEqual(reloaded.getNode("host:gpu-host-1").label, "GPU Host");
  const stats = reloaded.getStorageStats();
  assert.strictEqual(stats.engine, "sqlite-wal");
  assert.strictEqual(stats.nodeCount, 3);
  assert.strictEqual(stats.edgeCount, 2);

  // WITH RECURSIVE neighbors & impact
  const nbr = reloaded.neighbors("device:office_plug", { depth: 2, useSqlite: true });
  assert.ok(nbr.neighbors.some((n) => n.id === "app:pocket-call"), "2-hop SQLite recursive CTE reaches Pocket Call");
  const imp = reloaded.impactAnalysis("device:office_plug", { maxDepth: 3, useSqlite: true });
  assert.strictEqual(imp.ok, true);
  assert.ok(imp.impactedNodes.some((n) => n.id === "app:pocket-call"), "SQLite impact CTE traces POWERS -> HOSTS");
  assert.ok(imp.criticalWarnings.includes("Do not cut office power"));

  // Float32Array BLOB vector migration + roundtrip
  const vs = standards.semantic.createVectorStore(vectorsPath, { sqliteStore: reloaded._sqliteStore });
  const migratedVec = vs.getVector("host:gpu-host-1");
  assert.ok(Array.isArray(migratedVec) && migratedVec.length === 4);
  assert.ok(Math.abs(migratedVec[0] - 0.5) < 1e-5);
  assert.strictEqual(reloaded.getStorageStats().embeddingCount, 1);

  // Override journal tracking
  reloaded.patchNodeOverride("host:gpu-host-1", { verified: true, notes: "GPU shelf" });
  assert.strictEqual(reloaded.getStorageStats().journalCount >= 1, true);

  // N-Quads CURIE expansion
  const nquads = standards.exportGraph(reloaded.state, "nquads", { privacyMax: "vault" });
  assert.ok(nquads.body.includes("<https://schema.org/ComputerServer>"), "Expands schema: CURIE cleanly");
  assert.ok(nquads.body.includes("<https://brickschema.org/schema/Brick#Equipment>"), "Expands brick: CURIE cleanly");
  assert.ok(nquads.body.includes("<http://www.w3.org/ns/prov#generatedAtTime>"));
});

test("GUMBridge TSV parser, 4 negative rules, decontextualization, kappa, and federated SQLite ATTACH", async () => {
  assert.strictEqual(GUMBRIDGE_SUBTYPES.length, 11);

  const sampleTsv = [
    "#FORMAT=WebAnno TSV 3.2",
    "#Text=There is a house .",
    "1-1\t0-5\tThere\t_\t_\t_\t_\t_\t_",
    "1-2\t6-8\tis\t_\t_\t_\t_\t_\t_",
    "1-3\t9-10\ta\tobject[1]\tnew[1]\tsssss[1]\t_\tbridge:entity-meronomy\t2-1[2_1]",
    "1-4\t11-16\thouse\tobject[1]\tnew[1]\tsssss[1]\t_\t_\t_",
    "1-5\t17-18\t.\t_\t_\t_\t_\t_\t_",
    "",
    "#Text=The door is red .",
    "2-1\t19-22\tThe\tobject[2]\tacc[2]\tnnssn[2]\t_\t_\t_",
    "2-2\t23-27\tdoor\tobject[2]\tacc[2]\tnnssn[2]\t_\t_\t_",
    "2-3\t28-30\tis\t_\t_\t_\t_\t_\t_",
    "2-4\t31-34\tred\t_\t_\t_\t_\t_\t_",
    "2-5\t35-36\t.\t_\t_\t_\t_\t_\t_",
    "",
  ].join("\n");

  const parsed = standards.gumbridge.parseWebAnnoTsv(sampleTsv, "GUM_fiction_sample");
  assert.strictEqual(parsed.genre, "fiction");
  assert.strictEqual(parsed.bridges.length, 1);
  assert.strictEqual(parsed.bridges[0].antecedent, "a house");
  assert.strictEqual(parsed.bridges[0].anaphor, "The door");
  assert.deepStrictEqual(parsed.bridges[0].subtypes, ["entity-meronomy"]);

  // Mock localAi testing negative rule filtering (explicit possessive + coreference must be stripped)
  const mockAi = {
    async extractJson() {
      return {
        ok: true,
        data: {
          entities: [
            { label: "a house", type: "object", infstat: "new", mentions: ["a house"] },
            { label: "the door", type: "object", infstat: "acc", mentions: ["the door"] },
            { label: "Mark", type: "person", infstat: "new", mentions: ["Mark"] },
          ],
          bridges: [
            { antecedent: "a house", anaphor: "the door", subtypes: ["entity-meronomy"], confidence: 0.91, rationale: "part-whole" },
            { antecedent: "Mark", anaphor: "his car", subtypes: ["entity-associative"], confidence: 0.8 },
            { antecedent: "a house", anaphor: "a house", subtypes: ["other"], confidence: 0.9 },
            { antecedent: "Tuesday, February 2nd", anaphor: "the following week", subtypes: ["comparison-time"], confidence: 0.88, resolvedDate: "2026-02-09" },
          ],
        },
      };
    },
  };

  const docText = "Mark walked up to a house on Tuesday, February 2nd. The door was locked, so he checked his car and returned the following week.";
  const extracted = await standards.gumbridge.extractDocumentDiscourse(
    {
      docId: "call_test_1",
      parentNodeId: "call_session:call_test_1",
      title: "House Inspection Call",
      genre: "conversation",
      sourceKind: "pocket-call",
      text: docText,
    },
    { localAi: mockAi, model: "qwen2.5:3b" }
  );

  // Only valid bridges survive ("his car" & identical "a house" dropped by negative rules)
  assert.strictEqual(extracted.bridges.length, 2);
  assert.ok(extracted.decontextualizedText.includes("[entity-meronomy -> a house]"));
  assert.deepStrictEqual(extracted.resolvedAnchorDates, ["2026-02-09"]);

  // Evaluation metrics & kappa
  const evalRes = standards.gumbridge.evaluateBridgingPredictions([parsed], { GUM_fiction_sample: extracted });
  assert.strictEqual(evalRes.anaphorRecognition.tp, 1);
  assert.strictEqual(evalRes.subtypeClassification.exactAccuracy, 1);
  assert.strictEqual(standards.gumbridge.computeCohensKappa(["a", "b", "a", "c"], ["a", "b", "a", "c"]), 1);

  // Federated Discourse Store + ATTACH DATABASE join + collector promotion
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-disc-fed-"));
  const kgStore = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "kg.json"), mirrorJson: false });
  kgStore.load();
  kgStore.upsertNode({
    id: "call_session:call_test_1",
    type: "call_session",
    label: "House Inspection Call",
    namespace: "memory",
    privacyScope: "private",
  });
  kgStore.save();

  const dStore = standards.createDiscourseStore(path.join(tmpDir, "doc-discourse.db"));
  dStore.upsertDocumentDiscourse(extracted);
  const ftsHits = dStore.searchDiscourse("meronomy");
  assert.ok(ftsHits.some((h) => h.docId === "call_test_1"));

  const fedJoin = dStore.federatedJoinWithCore(kgStore.dbPath);
  assert.strictEqual(fedJoin.length, 1);
  assert.strictEqual(fedJoin[0].coreNodeId, "call_session:call_test_1");

  const colRes = await standards.collectorRegistry.runCollectors(kgStore, {
    only: ["gumbridge-discourse"],
    discourseDbPath: dStore.dbPath,
  });
  assert.strictEqual(colRes["gumbridge-discourse"].ok, true);
  assert.strictEqual(colRes["gumbridge-discourse"].docCount, 1);
  assert.ok(kgStore.state.edges.some((e) => e.type === "FEDERATES_WITH" && e.from === "call_session:call_test_1"));
  assert.ok(kgStore.state.edges.some((e) => e.type === "BRIDGES_TO"));

  // Context compiler integrates federated discourse snippets under private scope
  kgStore.save();
  const ctxRes = kgStore.compileContext({
    query: "locked door house",
    privacyMax: "private",
    discourseStore: dStore,
  });
  assert.ok(ctxRes.federatedDiscourse.length >= 1);
});
