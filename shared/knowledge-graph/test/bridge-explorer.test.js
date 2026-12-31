"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");

process.env.POCKET_CLOUD_SITE_CONFIG = "none";

const { KnowledgeGraphStore, standards } = require("../index");
const cap = standards.capabilitySummarizer;
const be = standards.bridgeExplorer;

test("Bridge Explorer scores pairs asymmetrically, enforces anti-slop gate, learns dismissals, and passes 5-pair retrodiction", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-bridge-exp-"));
  const store = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "kg.json"), mirrorJson: false });
  store.load();

  const apps = [
    "app:waymark",
    "app:blink-breaker",
    "app:pocket-call",
    "app:even-caster",
    "app:video-studio",
    "app:home-hub",
    "app:mqtt-profiler",
    "app:agent-studio",
    "app:sound-caster",
    "app:media-caster",
    "app:cad-studio",
    "app:esp-flasher",
    "app:vision-lab",
    "app:site-pulse",
    "app:paper-caster",
    "app:drone-caster",
    "app:christmas-caster",
    "app:remote-caster",
    "app:disc-caster",
    "app:game-caster",
  ];
  for (const id of apps) {
    store.upsertNode({ id, type: "app", label: id.split(":")[1], namespace: "infra", privacyScope: "lan" });
  }
  store.save();

  const built = await cap.buildAllCapabilityCards({ store, mode: "deterministic", includeIntegrations: false });
  const bench = be.runRetrodictionBenchmark({ store, cards: built.cards });
  assert.strictEqual(bench.ok, true);
  assert.ok(bench.recallAt20 >= 0.6, `Expected recallAt20 >= 0.6, got ${bench.recallAt20}`);
  assert.ok(bench.waymarkBlinkRank <= 25, `Expected waymark<->blink in top 25, got ${bench.waymarkBlinkRank}`);
  assert.strictEqual(bench.waymarkBlinkSubtype, "entity-associative");
  assert.strictEqual(bench.passed, true);

  // Anti-slop gate rejects buzzword slop & ungrounded text
  const wm = built.cards.find((c) => c.ownerId === "app:waymark");
  const bk = built.cards.find((c) => c.ownerId === "app:blink-breaker");
  const badGate = be.passesAntiSlopGate(
    {
      pairKey: be.makePairKey(wm.ownerId, bk.ownerId),
      title: "Unified AI Dashboard",
      mechanism: "Seamless synergy for smart insights.",
      suggestedCodeBridgeKind: "route-bridge",
    },
    wm,
    bk
  );
  assert.strictEqual(badGate.ok, false);
  assert.ok(badGate.reasons.includes("buzzword_slop_detected"));
  assert.ok(badGate.reasons.some((r) => r.startsWith("ungrounded_side_a:")));

  // Explore & persist top proposals, then dismiss one and verify dismissal feedback
  const exp = await be.exploreBridgeCombos({ store, cards: built.cards, top: 8, mode: "deterministic", persist: true });
  assert.strictEqual(exp.ok, true);
  assert.ok(exp.proposals.length >= 5);
  const first = exp.proposals[0];
  const fb = be.recordComboFeedback(store, first.id, { status: "dismiss", feedbackNote: "not needed" });
  assert.strictEqual(fb.ok, true);
  assert.strictEqual(fb.proposal.status, "dismissed");

  const exp2 = await be.exploreBridgeCombos({ store, cards: built.cards, top: 8, mode: "deterministic", persist: true });
  assert.ok(!exp2.proposals.some((p) => p.pairKey === first.pairKey), "Dismissed pair excluded on re-exploration");
});
