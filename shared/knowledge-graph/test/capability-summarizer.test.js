"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");

process.env.POCKET_CLOUD_SITE_CONFIG = "none";

const { KnowledgeGraphStore, standards } = require("../index");
const cap = standards.capabilitySummarizer;

test("Layer-1 preserves Waymark WebRTC & Blink waymark-auth hooks and Layer-2 caches by hash", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-cap-sum-"));
  const store = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "kg.json"), mirrorJson: false });
  store.load();
  store.upsertNode({ id: "app:waymark", type: "app", label: "Waymark", namespace: "infra", privacyScope: "lan" });
  store.upsertNode({ id: "app:blink-breaker", type: "app", label: "Blink the End", namespace: "infra", privacyScope: "lan" });
  store.upsertNode({ id: "shared_lib:cel-sheet", type: "shared_lib", label: "cel-sheet", namespace: "infra", privacyScope: "public" });
  store.save();

  const factWm = cap.buildStructuralFactCard("app:waymark", { store });
  assert.ok(factWm.transports.includes("webrtc"), "Preserves webrtc transport on Waymark");
  assert.ok(factWm.transports.includes("google-oauth"), "Preserves google-oauth on Waymark");
  assert.ok(factWm.groundingRefs.some((r) => r.includes("WaymarkConnect")));

  const factBlink = cap.buildStructuralFactCard("app:blink-breaker", { store });
  assert.ok(factBlink.transports.includes("google-oauth"), "Preserves google-oauth on Blink");
  assert.ok(factBlink.groundingRefs.some((r) => r.includes("waymark-auth.js")));

  // Grounding validator rejects dropped transport and hallucinated ref
  const badCheck = cap.validateCardGrounding(
    { transports: ["http"], groundingRefs: ["fake/hallucinated.js"] },
    factWm
  );
  assert.strictEqual(badCheck.ok, false);
  assert.ok(badCheck.issues.some((i) => i.startsWith("dropped_transport:webrtc")));
  assert.ok(badCheck.issues.some((i) => i.startsWith("hallucinated_ref:")));

  // Build & cache all cards
  const run1 = await cap.buildAllCapabilityCards({ store, mode: "deterministic", includeIntegrations: false });
  assert.strictEqual(run1.built, 3);
  assert.strictEqual(run1.cached, 0);
  assert.ok(run1.atlas.markdown.includes("app:waymark"));

  const run2 = await cap.buildAllCapabilityCards({ store, mode: "deterministic", includeIntegrations: false });
  assert.strictEqual(run2.built, 0, "Unchanged evidenceHash uses SQLite cache");
  assert.strictEqual(run2.cached, 3);

  // Split provides/needs embeddings
  const mockLocalAi = {
    async embed(text) {
      const sum = text.length % 10;
      return { ok: true, model: "nomic-embed-text", vector: [0.1 + sum * 0.05, 0.4, 0.8] };
    },
  };
  const embRes = await standards.semantic.embedCapabilityVectors(store, mockLocalAi, { cards: run1.cards });
  assert.strictEqual(embRes.embedded, 6, "2 split vectors per card");
  const vs = standards.semantic.createVectorStore(null, { sqliteStore: store._sqliteStore });
  assert.ok(Array.isArray(vs.getVector("cap:provides:app:waymark")));
  assert.ok(Array.isArray(vs.getVector("cap:needs:app:blink-breaker")));
});
