"use strict";

const fs = require("fs");
const path = require("path");
const { createLocalAiClient } = require("../app-kit/local-ai");
const kg = require("../knowledge-graph");

const DEFAULT_CORPUS_DOCS = [
  { split: "dev", name: "GUM_conversation_risk.tsv" },
  { split: "dev", name: "GUM_conversation_grounded.tsv" },
  { split: "dev", name: "GUM_academic_exposure.tsv" },
  { split: "dev", name: "GUM_whow_overalls.tsv" },
  { split: "test2", name: "GENTLE_medical_anemia.tsv" },
  { split: "test2", name: "GENTLE_legal_service.tsv" },
];

async function fetchOrLoadCorpusTsv(repoRoot, { split, name }) {
  const cacheDir = path.join(repoRoot, ".cache", "gumbridge", split);
  const localPath = path.join(cacheDir, name);
  if (fs.existsSync(localPath)) {
    return fs.readFileSync(localPath, "utf8");
  }
  const url = process.env.GUMBRIDGE_BASE_URL
    ? `${process.env.GUMBRIDGE_BASE_URL.replace(/\/+$/, "")}/data/${split}/${name}`
    : `https://raw.githubusercontent.com/stanford-nlp/gumbridge/main/data/${split}/${name}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  const text = await res.text();
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(localPath, text, "utf8");
  return text;
}

async function runGumbridgeBenchmark({
  repoRoot = process.cwd(),
  docs = DEFAULT_CORPUS_DOCS,
  model = "qwen2.5:3b",
  mode = "auto",
  maxCharsPerDoc = 2600,
  localAi = null,
} = {}) {
  const ai = localAi || createLocalAiClient();
  const { parseWebAnnoTsv, extractDocumentDiscourse, evaluateBridgingPredictions } = kg.standards.gumbridge;
  const startedAt = Date.now();
  const goldDocs = [];
  const predByDocName = {};
  const perDoc = [];

  for (const spec of docs) {
    const tsv = await fetchOrLoadCorpusTsv(repoRoot, spec);
    const baseName = spec.name.replace(/\.tsv$/i, "");
    const goldFull = parseWebAnnoTsv(tsv, baseName);
    const boundedText = goldFull.text.slice(0, maxCharsPerDoc);
    const boundedGoldBridges = (goldFull.bridges || []).filter((b) => {
      const idx = boundedText.toLowerCase().indexOf(String(b.anaphor || "").toLowerCase());
      return idx >= 0;
    });
    const goldBounded = { ...goldFull, text: boundedText, bridges: boundedGoldBridges };
    goldDocs.push(goldBounded);

    const t0 = Date.now();
    const pred = await extractDocumentDiscourse(
      {
        docId: baseName,
        title: baseName,
        text: boundedText,
        genre: goldFull.genre,
        sourceKind: "gumbridge-benchmark",
      },
      { localAi: ai, model, mode, maxChunks: 3, windowChars: 1150, timeoutMs: 28000 }
    );
    const elapsedMs = Date.now() - t0;
    predByDocName[baseName] = pred;
    perDoc.push({
      docName: baseName,
      split: spec.split,
      genre: goldFull.genre,
      charsEvaluated: boundedText.length,
      goldBridgesInWindow: boundedGoldBridges.length,
      predBridges: pred.bridges.length,
      extractor: pred.extractor,
      elapsedMs,
    });
  }

  const metrics = evaluateBridgingPredictions(goldDocs, predByDocName);
  return {
    ok: true,
    corpus: "stanford-nlp/gumbridge",
    model,
    mode,
    measuredAt: new Date().toISOString(),
    totalElapsedMs: Date.now() - startedAt,
    perDoc,
    metrics,
  };
}

module.exports = {
  DEFAULT_CORPUS_DOCS,
  fetchOrLoadCorpusTsv,
  runGumbridgeBenchmark,
};
