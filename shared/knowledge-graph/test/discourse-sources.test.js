"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");

process.env.POCKET_CLOUD_SITE_CONFIG = "none";

const { KnowledgeGraphStore, GUMBRIDGE_SUBTYPES, standards } = require("../index");
const ds = standards.discourseSources;

test("Blink the End book splits into chapters with dedicated subgraph and feathers into KG", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-blink-book-"));
  const bookPath = path.join(tmpDir, "THE-END-OF-US.md");
  fs.writeFileSync(
    bookPath,
    [
      "# The End of Us",
      "## Table of Contents",
      "- Prologue: The Last Station",
      "",
      "# Part I: The First Quiet",
      "## Prologue: The Last Station",
      "The station hummed softly through the winter. Marcy checked the radio on the porch while the sweeper waited near the door. The silence grew heavy as the broadcast triggered a quiet echo. The radio was the first one among the stations to fade during that winter, leaving behind the aftermath.",
      "",
      "## Chapter 1: M-09",
      "Marcy walked to the archive with M-09. The machines lined the corridor, and the oldest machine flickered beside the cabinet. The heat drifted through the room during the morning. Another station answered later on the following day, and the remaining machines went dark.",
      "",
    ].join("\n"),
    "utf8"
  );

  const docs = ds.collectBlinkBookDocs({ repoRoot: tmpDir, blinkBookPath: bookPath });
  assert.strictEqual(docs.length, 2);
  assert.strictEqual(docs[0].subgraphId, "subgraph:blink-the-end-book");
  assert.strictEqual(docs[0].parentNodeId, "app:blink-breaker");
  assert.strictEqual(docs[0].sourceKind, "blink-book");
  assert.strictEqual(docs[0].privacyScope, "public");
  assert.strictEqual(docs[0].domain, "creative");

  const dStore = standards.createDiscourseStore(path.join(tmpDir, "doc-discourse.db"));
  for (const d of docs) {
    const ext = await standards.gumbridge.extractDocumentDiscourse(d, { mode: "heuristic" });
    assert.strictEqual(ext.subgraphId, "subgraph:blink-the-end-book");
    const saved = dStore.upsertDocumentDiscourse(ext);
    assert.strictEqual(saved.ok, true);
  }

  const subgraphs = dStore.listSubgraphs();
  assert.strictEqual(subgraphs.length, 1);
  assert.strictEqual(subgraphs[0].subgraphId, "subgraph:blink-the-end-book");
  assert.strictEqual(subgraphs[0].docCount, 2);

  // Verify gumbridge-discourse collector feathers subgraph into KG as single connected component
  const kgStore = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "kg.json"), mirrorJson: false });
  kgStore.load();
  kgStore.upsertNode({ id: "app:blink-breaker", type: "app", label: "Blink the End", namespace: "infra", privacyScope: "public" });
  kgStore.upsertNode({ id: "app:knowledge-graph", type: "app", label: "Knowledge Graph", namespace: "infra", privacyScope: "public" });
  kgStore.upsertEdge({ from: "app:knowledge-graph", to: "app:blink-breaker", type: "RELATES_TO", namespace: "infra" });

  const results = await standards.collectorRegistry.runCollectors(kgStore, {
    discourseDbPath: dStore.dbPath,
    only: ["gumbridge-discourse"],
  });
  const res = results["gumbridge-discourse"];
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.docCount, 2);
  assert.strictEqual(res.subgraphHubs, 1);
  assert.ok(kgStore.getNode("discourse_doc:subgraph_blink_the_end_book"), "Subgraph hub created");

  const conn = kgStore._computeConnectivityMetrics();
  assert.strictEqual(conn.connectedComponents, 1, "Single connected component after feathering");
  assert.strictEqual(conn.isolatedNodeCount, 0, "Zero isolated nodes after feathering");
});

test("Waymark/Drive privacy guards reject vault sheets and generated 00-05 Context Docs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-privacy-guard-"));
  const statePath = path.join(tmpDir, "gemini-context-sync.json");
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      docs: { doc01: { fileId: "ctx_doc_123", title: "01 — Pocket Cloud Executive Brief & Cluster Topology" } },
      sheets: {},
    }),
    "utf8"
  );

  const store = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "kg.json"), mirrorJson: false });
  store.load();
  store.upsertNode({
    id: "waymark_sheet:vault_secrets",
    type: "waymark_sheet",
    label: "Pocket Cloud Vault",
    privacyScope: "vault",
    attrs: { sheetId: "vault_1", templateHint: "vault", summary: "Secrets storage" },
  });
  store.upsertNode({
    id: "waymark_sheet:pw_mgr",
    type: "waymark_sheet",
    label: "My Accounts List",
    privacyScope: "private",
    attrs: { sheetId: "pw_1", templateHint: "passwords", summary: "Login entries" },
  });
  store.upsertNode({
    id: "waymark_sheet:ctx_hub",
    type: "waymark_sheet",
    label: "Pocket Cloud — AI Context Hub",
    privacyScope: "private",
    attrs: { sheetId: "hub_1", templateHint: "linker", summary: "Generated context hub" },
  });
  store.upsertNode({
    id: "waymark_sheet:blink_roadmap",
    type: "waymark_sheet",
    label: "Blink the End Roadmap",
    privacyScope: "private",
    attrs: { sheetId: "blink_1", templateHint: "kanban", summary: "Tracks multiplayer WebRTC co-op and cel sheet art upgrades for Blink the End." },
  });

  const docs = await ds.collectWaymarkSheetDocs({ store, contextSyncStatePath: statePath });
  assert.strictEqual(docs.length, 1);
  assert.strictEqual(docs[0].title, "Blink the End Roadmap");

  // Discourse store itself must fail-closed on vault docs
  const dStore = standards.createDiscourseStore(path.join(tmpDir, "doc-discourse.db"));
  const rejected = dStore.upsertDocumentDiscourse({ docId: "vault_x", title: "Vault", privacyScope: "vault", rawText: "nope" });
  assert.strictEqual(rejected.ok, false);
  assert.strictEqual(rejected.error, "vault_rejected");

  const extRejected = await standards.gumbridge.extractDocumentDiscourse(
    { docId: "vault_x", title: "Vault", privacyScope: "vault", text: "secret" },
    { mode: "heuristic" }
  );
  assert.strictEqual(extRejected.rejected, "vault");
});

test("Cheap AGY hybrid extraction merges LLM subtypes with expanded heuristic & strips META blocks", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-agy-hybrid-"));
  const threadsPath = path.join(tmpDir, "ai-threads.json");
  fs.writeFileSync(
    threadsPath,
    JSON.stringify([
      {
        id: "t1",
        title: "Bridge Design Thread",
        rollingSummary:
          "Discussed connecting WaymarkConnect WebRTC signaling to Blink the End. <<<META>>>{\"secret\":true}<<<END_META>>> The pipeline produces the bridge config cleanly across all nodes with low latency during the morning.",
        updatedAt: "2026-12-30T10:00:00Z",
      },
    ]),
    "utf8"
  );
  const agentDocs = ds.collectAgentOutputDocs({
    callsDbPath: path.join(tmpDir, "missing-calls.db"),
    chronoDbPath: path.join(tmpDir, "missing-chrono.db"),
    threadsPath,
  });
  assert.strictEqual(agentDocs.length, 1);
  assert.ok(!agentDocs[0].text.includes("<<<META>>>"), "Strips META tags");

  const mockAgy = {
    model: "gemini-helium-low",
    available: () => true,
    async extractJson() {
      return {
        ok: true,
        model: "gemini-helium-low",
        data: {
          entities: [
            { label: "Waymark", type: "object", infstat: "new" },
            { label: "the latency", type: "abstract", infstat: "acc" },
            { label: "the nodes", type: "object", infstat: "new" },
            { label: "the first node", type: "object", infstat: "acc" },
          ],
          bridges: [
            { antecedent: "Waymark", anaphor: "the latency", subtypes: ["entity-property"], confidence: 0.9, rationale: "property" },
            { antecedent: "the nodes", anaphor: "the first node", subtypes: ["set-member"], confidence: 0.88, rationale: "member" },
          ],
        },
      };
    },
  };

  const ext = await standards.gumbridge.extractDocumentDiscourse(
    {
      docId: "agy_test_1",
      title: "AGY Hybrid Test",
      sourceKind: "repo-doc",
      text: "Waymark coordinates the nodes over WebRTC. The latency stayed low while the pipeline generates the config. The first node answered during the morning of the week.",
    },
    { agyExtractor: mockAgy, mode: "hybrid-agy" }
  );
  assert.ok(ext.extractor.includes("hybrid:agy:gemini-helium-low+heuristic"), `Got ${ext.extractor}`);
  const seenSubtypes = new Set(ext.bridges.flatMap((b) => b.subtypes));
  assert.ok(seenSubtypes.has("entity-property"), "AGY populated entity-property");
  assert.ok(seenSubtypes.has("set-member"), "AGY populated set-member");
  assert.ok(GUMBRIDGE_SUBTYPES.length === 11);

  // Verify listDocsBalanced caps per sourceKind without starving smaller sources
  const dStore = standards.createDiscourseStore(path.join(tmpDir, "bal.db"));
  for (let i = 0; i < 6; i++) {
    dStore.upsertDocumentDiscourse({ docId: `vid_${i}`, title: `Video ${i}`, sourceKind: "video-studio", genre: "script", rawText: "x" });
  }
  dStore.upsertDocumentDiscourse({ docId: "wm_1", title: "Waymark Sheet", sourceKind: "waymark-sheet", genre: "sheet", rawText: "x" });
  const bal = dStore.listDocsBalanced({ perSourceLimit: 2, totalLimit: 10 });
  assert.strictEqual(bal.filter((d) => d.sourceKind === "video-studio").length, 2);
  assert.strictEqual(bal.filter((d) => d.sourceKind === "waymark-sheet").length, 1);
});
