"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");

const kg = require("../index");
const {
  CODE_BRIDGE_TAXONOMY,
  matchMqttTopic,
  routePatternMatches,
  indexCodebase,
} = kg.standards.codeBridge;
const { createCodeStore } = kg.standards;

function writeFixtureRepo(root) {
  const write = (rel, content) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  };

  write(
    "shared/demo-kit/index.js",
    `
function createDemoClient() {
  const dbSql = "CREATE TABLE IF NOT EXISTS doc_bridges (id TEXT PRIMARY KEY, doc_id TEXT)";
  const topic = process.env.DEMO_SHARED_KEY || "x";
  return { dbSql, topic };
}
module.exports = { createDemoClient };
`
  );
  write(
    "apps/demo-app/server.js",
    `
const { createDemoClient } = require("../../shared/demo-kit");
function handleReq(p, client) {
  const key = process.env.DEMO_SHARED_KEY;
  client.publish("pocket-cloud/demo/updated");
  const rows = "SELECT id FROM doc_bridges WHERE doc_id = ?";
  if (p === "/api/demo/items") return { rows, key };
  return null;
}
module.exports = { handleReq };
`
  );
  write(
    "apps/demo-app/public/app.js",
    `
async function loadItems() {
  const res = await fetch("api/demo/items");
  return res.json();
}
function runHelper() {
  return "python3 scripts/helper.py";
}
`
  );
  write(
    "apps/other-app/worker.js",
    `
function attach(bus) {
  bus.subscribe("pocket-cloud/demo/+");
}
module.exports = { attach };
`
  );
  write(
    "scripts/helper.py",
    `
import os
def process_item(name):
    return os.environ.get("DEMO_SHARED_KEY", name)
`
  );
  write(
    "AGENTS.md",
    `
# Demo Rules
See \`apps/demo-app/server.js\` and route \`/api/demo/items\`.
`
  );
}

test("code-bridge matches MQTT wildcards and HTTP route patterns accurately", () => {
  assert.ok(CODE_BRIDGE_TAXONOMY.length === 6);
  assert.equal(matchMqttTopic("pocket-cloud/+/updated", "pocket-cloud/demo/updated"), true);
  assert.equal(matchMqttTopic("pocket-cloud/#", "pocket-cloud/demo/a/b"), true);
  assert.equal(matchMqttTopic("pocket-cloud/demo/+", "zigbee2mqtt/lamp"), false);
  assert.equal(routePatternMatches("/api/demo/:id", "/api/demo/42"), true);
  assert.equal(routePatternMatches("/api/demo/", "/api/demo/items"), true);
});

test("indexCodebase and code-store support all 6 bridge kinds, FTS5 search, recursive impact, ATTACH federation, and sync bundle", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pc-code-bridge-"));
  try {
    const repoDir = path.join(tmp, "repo");
    const codeDb = path.join(tmp, "code-graph.db");
    const coreJson = path.join(tmp, "knowledge-graph.json");
    writeFixtureRepo(repoDir);

    const indexed = indexCodebase({ rootDir: repoDir, gitHead: "abc1234", extraRepos: [] });
    assert.ok(indexed.files.length >= 6, `Expected >=6 files, got ${indexed.files.length}`);
    assert.ok(indexed.symbols.some((s) => s.name === "createDemoClient"));
    assert.ok(indexed.symbols.some((s) => s.name === "process_item"));
    assert.ok(indexed.refs.some((r) => r.fromFile === "apps/demo-app/server.js" && r.toFile === "shared/demo-kit/index.js"));

    const kinds = new Set(indexed.bridges.map((b) => b.bridgeKind));
    for (const expected of [
      "route-bridge",
      "mqtt-bridge",
      "schema-bridge",
      "env-config-bridge",
      "cross-lang-bridge",
      "doc-code-bridge",
    ]) {
      assert.ok(kinds.has(expected), `Missing bridge kind '${expected}' in ${Array.from(kinds).join(", ")}`);
    }

    const cStore = createCodeStore(codeDb);
    const saved = cStore.replaceIndex(indexed);
    assert.equal(saved.ok, true);
    assert.equal(saved.stats.fileCount, indexed.files.length);

    // FTS5 search
    const hits = cStore.searchCode("doc_bridges", { limit: 10 });
    assert.ok(hits.some((h) => h.filePath === "apps/demo-app/server.js"));

    // Recursive blast radius across import + route + MQTT + schema + doc bridges
    const impact = cStore.traceCodeImpact("doc_bridges", { maxDepth: 4 });
    const impactedSet = new Set(impact.impactedFiles.map((f) => f.filePath));
    assert.ok(impactedSet.has("shared/demo-kit/index.js"));
    assert.ok(impactedSet.has("apps/demo-app/server.js"));
    assert.ok(impactedSet.has("apps/demo-app/public/app.js"));
    assert.ok(impactedSet.has("apps/other-app/worker.js"));

    // ATTACH DATABASE federation with core Knowledge Graph
    const gStore = new kg.KnowledgeGraphStore({ filePath: coreJson });
    gStore.load();
    gStore.upsertNode({ id: "app:demo-app", type: "app", label: "Demo App" });
    gStore.upsertNode({ id: "shared_lib:demo-kit", type: "shared_lib", label: "Demo Kit" });
    gStore.save();

    const fed = cStore.federatedJoinWithCore(gStore.dbPath, { limit: 20 });
    const demoRow = fed.find((r) => r.ownerNodeId === "app:demo-app");
    assert.ok(demoRow && demoRow.coreLabel === "Demo App" && demoRow.fileCount >= 2);

    // Sync bundle roundtrip
    const bundle = cStore.exportSyncBundle();
    const replicaStore = createCodeStore(path.join(tmp, "replica-code.db"));
    const rep = replicaStore.importSyncBundle(bundle);
    assert.equal(rep.ok, true);
    assert.equal(rep.stats.bridgeCount, saved.stats.bridgeCount);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("code-bridge covers Java Android, C++ firmware, real pocketcloud/zigbee2mqtt template topics, and extraRepos federation", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pc-code-full-"));
  try {
    const repoDir = path.join(tmp, "pocket-cloud");
    const waymarkDir = path.join(tmp, "Waymark");
    const write = (base, rel, content) => {
      const abs = path.join(base, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    };

    // Java Android route & import
    write(
      repoDir,
      "android-bridge/src/com/cluster/bridge/LocalBridgeServer.java",
      `
package com.cluster.bridge;
import com.cluster.bridge.BridgeConfig;
public class LocalBridgeServer {
  public void handle(String path) {
    if (path.equals("/api/android/status")) return;
  }
}
`
    );
    write(
      repoDir,
      "android-bridge/src/com/cluster/bridge/BridgeConfig.java",
      `
package com.cluster.bridge;
public class BridgeConfig {
  public String endpoint = "/api/android/status";
}
`
    );
    // C++ ESP32 firmware header include
    write(repoDir, "firmware/esp32/sensor_cfg.h", `#define SENSOR_PIN 14\n`);
    write(
      repoDir,
      "firmware/esp32/main.cpp",
      `
#include "sensor_cfg.h"
void readSensor() {
  const char* t = "pocketcloud/v1/telemetry/esp32";
}
`
    );
    // Real Pocket Cloud EventBus / template literal MQTT pub & sub
    write(
      repoDir,
      "apps/home-hub/server.js",
      `
function notify(bus, ev) {
  bus.publishEvent("riddles_diary.reply");
  const msg = { topic: \`zigbee2mqtt/\${ev.name}\` };
  return msg;
}
`
    );
    write(
      repoDir,
      "apps/mqtt-profiler/listener.js",
      `
const cfg = {
  subscribeTopics: [
    "zigbee2mqtt/+",
    "pocketcloud/v1/events/#",
    \`\${TOPIC_ROOT}/apps/+/+/status\`
  ]
};
`
    );
    // Sibling Waymark repo
    write(
      waymarkDir,
      "package.json",
      `{"name":"waymark","version":"1.0.0"}`
    );
    write(
      waymarkDir,
      "server/index.js",
      `function startWaymark(p) { if (p === "/api/sheets") return "ok"; }`
    );
    write(
      waymarkDir,
      "public/js/app.js",
      `async function loadSheets() { return fetch("/api/sheets"); }`
    );

    const indexed = indexCodebase({
      rootDir: repoDir,
      gitHead: "fedbeef",
      extraRepos: [{ id: "waymark", rootDir: waymarkDir, ownerNodeId: "app:waymark" }],
    });

    assert.ok(indexed.refs.some((r) => r.refKind === "java-import" && r.toFile.endsWith("BridgeConfig.java")));
    assert.ok(indexed.refs.some((r) => r.refKind === "c-include" && r.toFile.endsWith("sensor_cfg.h")));
    assert.ok(indexed.bridges.some((b) => b.bridgeKind === "route-bridge" && b.contractKey === "/api/android/status"));
    assert.ok(
      indexed.bridges.some((b) => b.bridgeKind === "mqtt-bridge" && b.contractKey.startsWith("zigbee2mqtt/")),
      "Expected template-literal zigbee2mqtt mqtt-bridge"
    );
    assert.ok(
      indexed.bridges.some((b) => b.bridgeKind === "mqtt-bridge" && b.contractKey === "pocketcloud/v1/events/riddles_diary.reply"),
      "Expected publishEvent -> pocketcloud/v1/events/# mqtt-bridge"
    );
    assert.ok(
      indexed.files.some((f) => f.filePath === "waymark/server/index.js" && f.ownerNodeId === "app:waymark"),
      "Expected sibling Waymark repo mapped to app:waymark"
    );
    assert.ok(
      indexed.bridges.some((b) => b.bridgeKind === "route-bridge" && b.fromFile === "waymark/public/js/app.js" && b.toFile === "waymark/server/index.js"),
      "Expected internal Waymark route bridge"
    );

    const cStore = createCodeStore(path.join(tmp, "code.db"));
    cStore.replaceIndex(indexed);
    const gStore = new kg.KnowledgeGraphStore({ filePath: path.join(tmp, "kg.json") });
    gStore.load();
    gStore.upsertNode({ id: "app:waymark", type: "app", label: "Waymark" });
    gStore.save();
    const fed = cStore.federatedJoinWithCore(gStore.dbPath, { limit: 20 });
    assert.ok(fed.some((r) => r.ownerNodeId === "app:waymark" && r.coreLabel === "Waymark" && r.fileCount >= 2));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auditCodeContracts, code_embeddings BLOBs, resolveConversationalQuery, and federated semanticContextSearch", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pc-ling-max-"));
  try {
    const repoDir = path.join(tmp, "repo");
    const write = (rel, content) => {
      const abs = path.join(repoDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    };
    write(
      "apps/drift/server.js",
      `
const sql = "CREATE TABLE IF NOT EXISTS orphan_notes (id TEXT PRIMARY KEY)";
function pub(bus) {
  bus.publish("pocketcloud/v1/ghost/event");
}
`
    );
    write(
      "apps/drift/public/app.js",
      `async function broken() { return fetch("/api/drift/nonexistent"); }`
    );
    write("docs/01-overview.md", "# Overview\nSee `apps/drift/missing-file.js` for details.\n");

    const indexed = indexCodebase({ rootDir: repoDir, extraRepos: [] });
    assert.ok(indexed.contractAudit, "indexCodebase should emit contractAudit");
    const kinds = new Set(indexed.contractAudit.findings.map((f) => f.kind));
    assert.ok(kinds.has("stale-doc-ref"), "expected stale-doc-ref finding");
    assert.ok(kinds.has("orphan-route-call"), "expected orphan-route-call finding");
    assert.ok(kinds.has("orphan-mqtt-pub"), "expected orphan-mqtt-pub finding");
    assert.ok(kinds.has("unreferenced-schema-table"), "expected unreferenced-schema-table finding");

    // Embedding BLOB storage + cosine search + sync bundle preservation
    const cStore = createCodeStore(path.join(tmp, "code.db"));
    cStore.replaceIndex(indexed);
    cStore.upsertEmbedding({
      filePath: "apps/drift/server.js",
      model: "nomic-embed-text",
      contentHash: indexed.files.find((f) => f.filePath === "apps/drift/server.js").contentHash,
      vector: [1, 0, 0, 0],
    });
    cStore.upsertEmbedding({
      filePath: "apps/drift/public/app.js",
      model: "nomic-embed-text",
      contentHash: indexed.files.find((f) => f.filePath === "apps/drift/public/app.js").contentHash,
      vector: [0, 1, 0, 0],
    });
    assert.equal(cStore.getEmbeddingStats().count, 2);
    const semHits = cStore.semanticSearchCode([0.95, 0.05, 0, 0], { limit: 2, minScore: 0.3 });
    assert.equal(semHits[0].filePath, "apps/drift/server.js");

    const bundle = cStore.exportSyncBundle();
    assert.equal(bundle.embeddings.length, 2);
    assert.ok(bundle.contractAudit && bundle.contractAudit.totalFindings >= 4);
    const replica = createCodeStore(path.join(tmp, "replica.db"));
    replica.importSyncBundle(bundle);
    assert.equal(replica.getEmbeddingStats().count, 2);
    assert.equal(replica.getContractAudit().totalFindings, bundle.contractAudit.totalFindings);

    // Deterministic pragmatic bridging resolution
    const dStore = kg.standards.createDiscourseStore(path.join(tmp, "disc.db"));
    const extracted = await kg.standards.gumbridge.extractDocumentDiscourse(
      {
        docId: "disc_ota",
        title: "Xiaomi OTA Guide",
        genre: "technical",
        text: "On the Xiaomi phone, the battery check runs before silent OTA. We checked the logs in apps/drift/server.js.",
      },
      { mode: "heuristic" }
    );
    dStore.upsertDocumentDiscourse(extracted);

    const resolved = kg.standards.gumbridge.resolveConversationalQuery("How do I fix the battery on it?", {
      recentTurns: [{ role: "user", text: "Looking at node-1 running pocket-call right now." }],
      discourseStore: dStore,
      codeStore: cStore,
    });
    assert.ok(resolved.resolutions.length >= 1, "expected at least one pragmatic resolution");
    assert.ok(resolved.expandedQuery.includes("node-1") || resolved.expandedQuery !== resolved.originalQuery);

    // Combined semanticContextSearch with fake embedder
    const gStore = new kg.KnowledgeGraphStore({ filePath: path.join(tmp, "kg.json") });
    gStore.load();
    gStore.upsertNode({ id: "app:drift", type: "app", label: "Drift App", attrs: { summary: "handles ghost events" } });
    gStore.save();
    const fakeAi = {
      async embed() {
        return { ok: true, model: "nomic-embed-text", vector: [1, 0, 0, 0] };
      },
    };
    const res = await kg.standards.semantic.semanticContextSearch(gStore, "how does it handle orphan_notes", {
      localAi: fakeAi,
      discourseStore: dStore,
      codeStore: cStore,
      recentTurns: [{ role: "user", text: "Checking apps/drift/server.js on node-1" }],
      privacyMax: "private",
    });
    assert.equal(res.embeddingUsed, true);
    assert.ok(Array.isArray(res.codeBridges) && res.codeBridges.some((b) => b.filePath === "apps/drift/server.js"));
    assert.ok(Array.isArray(res.resolvedBridges) && res.resolvedBridges.length >= 1);
    assert.ok(res.contextText.includes("Resolved Bridges:"), "expected Resolved Bridges line in contextText");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
