#!/usr/bin/env node
"use strict";

const path = require("path");
const { createLocalAiClient } = require("../shared/app-kit/local-ai");
const kg = require("../shared/knowledge-graph");
const discourseSources = require("../shared/knowledge-graph/discourse-sources");

function getArgValue(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1] !== undefined) return process.argv[idx + 1];
  return fallback;
}

function selectAgyCandidates(pendingDocs, budget) {
  if (budget <= 0 || pendingDocs.length === 0) return new Set();
  // Round-robin across sourceKinds so the cheap-AGY budget upgrades diverse sources
  // including Blink the End book chapters, Waymark sheets, Pocket Calls, repo docs, agent outputs, and videos.
  const buckets = new Map();
  const priorityOrder = [
    "blink-book",
    "waymark-sheet",
    "pocket-call",
    "agent-output",
    "repo-doc",
    "google-drive",
    "riddles-diary",
    "video-studio",
  ];
  for (const doc of pendingDocs) {
    const sk = doc.sourceKind || "document";
    if (!buckets.has(sk)) buckets.set(sk, []);
    buckets.get(sk).push(doc);
  }
  const orderedKinds = [
    ...priorityOrder.filter((k) => buckets.has(k)),
    ...Array.from(buckets.keys()).filter((k) => !priorityOrder.includes(k)),
  ];
  const selected = new Set();
  let round = 0;
  while (selected.size < budget) {
    let addedInRound = 0;
    for (const sk of orderedKinds) {
      if (selected.size >= budget) break;
      const list = buckets.get(sk);
      if (round < list.length) {
        selected.add(list[round].docId);
        addedInRound += 1;
      }
    }
    if (addedInRound === 0) break;
    round += 1;
  }
  return selected;
}

async function main() {
  const repoRoot = path.resolve(__dirname, "..");
  const sources = getArgValue("--sources", "all");
  const mode = getArgValue("--mode", "auto");
  const model = getArgValue("--model", "qwen2.5:3b");
  const agyModel = getArgValue("--agy-model", null);
  const agyBudget = Math.max(0, parseInt(getArgValue("--agy-budget", "16"), 10) || 16);
  const concurrency = Math.max(1, Math.min(6, parseInt(getArgValue("--concurrency", "3"), 10) || 3));
  const callsLimit = Math.max(0, parseInt(getArgValue("--calls", "35"), 10) || 35);
  const diaryLimit = Math.max(0, parseInt(getArgValue("--diary", "20"), 10) || 20);
  const driveLimit = Math.max(0, parseInt(getArgValue("--drive", "30"), 10) || 30);
  const docsLimit = Math.max(0, parseInt(getArgValue("--docs", "24"), 10) || 24);
  const waymarkLimit = Math.max(0, parseInt(getArgValue("--waymark", "35"), 10) || 35);
  const videoLimit = Math.max(0, parseInt(getArgValue("--video", "30"), 10) || 30);
  const agentLimit = Math.max(0, parseInt(getArgValue("--agent", "30"), 10) || 30);
  const blinkBookLimit = Math.max(0, parseInt(getArgValue("--blink-book", "40"), 10) || 40);
  const hydrateDrive = process.argv.includes("--hydrate-drive");
  const liveSheets = process.argv.includes("--live-sheets");
  const agyUpgrade = process.argv.includes("--agy-upgrade");
  const force = process.argv.includes("--force");

  const dStore = kg.standards.createDiscourseStore();
  const localAi = createLocalAiClient();
  const { extractDocumentDiscourse, createAgyJsonExtractor, resolveCheapAgyModel } = kg.standards.gumbridge;
  const store = new kg.KnowledgeGraphStore({
    filePath: process.env.POCKET_CLOUD_GRAPH_PATH || path.join(repoRoot, ".cluster", "knowledge-graph.json"),
  });
  store.load();

  const wantsAgy = mode === "auto" || mode === "agy" || mode === "hybrid-agy";
  const agyExtractor = wantsAgy ? createAgyJsonExtractor({ model: agyModel, timeoutMs: 45000 }) : null;
  const agyReady = Boolean(agyExtractor && agyExtractor.available());
  const effAgyModel = agyExtractor ? agyExtractor.model : resolveCheapAgyModel(agyModel);

  const { docs: candidates, counts: sourceCounts } = await discourseSources.collectAllDiscourseSources({
    sources,
    repoRoot,
    store,
    hydrateDrive,
    liveSheets,
    limits: {
      calls: callsLimit,
      diary: diaryLimit,
      drive: driveLimit,
      docs: docsLimit,
      waymark: waymarkLimit,
      video: videoLimit,
      agent: agentLimit,
      blinkBook: blinkBookLimit,
    },
  });

  console.log(
    `[extract-discourse] Discovered ${candidates.length} candidate docs (mode=${mode}, agy=${agyReady ? effAgyModel : "unavailable"}, agyBudget=${agyBudget}) -> ${dStore.dbPath}`
  );
  console.log(`[extract-discourse] Source counts:`, JSON.stringify(sourceCounts));

  const pending = [];
  let skipped = 0;
  let totalBridges = 0;
  let totalEntities = 0;

  for (const doc of candidates) {
    if (String(doc.privacyScope || "private").toLowerCase() === "vault") {
      skipped += 1;
      continue;
    }
    const contentHash = discourseSources.sha16(doc.text);
    const existing = dStore.getDoc(doc.docId);
    const needsUpgrade = agyUpgrade && agyReady && existing && existing.extractor === "heuristic";
    if (!force && !needsUpgrade && existing && existing.contentHash === contentHash) {
      skipped += 1;
      totalBridges += existing.bridgeCount || 0;
      totalEntities += existing.entityCount || 0;
      continue;
    }
    pending.push({ doc, contentHash });
  }

  const agySelectedIds = agyReady && wantsAgy ? selectAgyCandidates(pending.map((p) => p.doc), agyBudget) : new Set();
  if (agySelectedIds.size > 0) {
    console.log(`[extract-discourse] Upgrading ${agySelectedIds.size} diverse docs via cheap AGY hybrid (${effAgyModel}) + ${pending.length - agySelectedIds.size} via expanded heuristic`);
  }

  let extracted = 0;
  let agyUpgradedCount = 0;
  let agyFailedCount = 0;

  const processItem = async ({ doc, contentHash }) => {
    const useAgyForDoc = agySelectedIds.has(doc.docId);
    const docMode = useAgyForDoc
      ? mode === "agy"
        ? "agy"
        : "hybrid-agy"
      : mode === "llm"
      ? "llm"
      : "heuristic";

    const res = await extractDocumentDiscourse(doc, {
      agyExtractor: useAgyForDoc ? agyExtractor : null,
      useAgy: useAgyForDoc,
      agyModel: effAgyModel,
      localAi: docMode === "llm" ? localAi : null,
      model,
      mode: docMode,
      maxChunks: useAgyForDoc ? 1 : 4,
      windowChars: useAgyForDoc ? 3400 : 1450,
      timeoutMs: 30000,
      agyTimeoutMs: 45000,
    });
    if (!res || res.rejected === "vault") return;
    res.contentHash = contentHash;
    dStore.upsertDocumentDiscourse(res);
    extracted += 1;
    if (useAgyForDoc) {
      if (String(res.extractor || "").includes("agy:")) agyUpgradedCount += 1;
      else agyFailedCount += 1;
    }
    totalBridges += res.bridges.length;
    totalEntities += res.entities.length;
    console.log(
      `  + ${res.docId} [${res.sourceKind}/${res.domain}${res.subgraphId ? `:${res.subgraphId}` : ""}] entities=${res.entities.length} bridges=${res.bridges.length} (${res.extractor})`
    );
  };

  // Run AGY-selected docs with bounded concurrency, heuristic docs sequentially (instant)
  const agyQueue = pending.filter((p) => agySelectedIds.has(p.doc.docId));
  const heurQueue = pending.filter((p) => !agySelectedIds.has(p.doc.docId));

  for (const item of heurQueue) {
    await processItem(item);
  }

  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, agyQueue.length)) }, async () => {
    while (cursor < agyQueue.length) {
      const idx = cursor++;
      await processItem(agyQueue[idx]);
    }
  });
  await Promise.all(workers);

  const stats = dStore.getStats();
  console.log(
    JSON.stringify(
      {
        ok: true,
        extracted,
        skipped,
        agyModel: agyReady ? effAgyModel : null,
        agyUpgradedCount,
        agyFailedCount,
        sourceCounts,
        totalDocs: stats.docCount,
        totalEntities,
        totalBridges,
        subgraphs: dStore.listSubgraphs(),
        stats,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("[extract-discourse] fatal:", err);
  process.exit(1);
});
