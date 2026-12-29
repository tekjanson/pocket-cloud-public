"use strict";

const fs = require("fs");
const path = require("path");
const { predictResponse, computeTokenF1 } = require("./predictor");
const { ensureDir, cosineSimilarity } = require("./store");

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function selectStratifiedHoldout(holdoutRows, limit) {
  if (holdoutRows.length <= limit) return holdoutRows;
  const pushbacks = holdoutRows.filter((r) => Boolean(r.is_pushback));
  const nonPushbacks = holdoutRows.filter((r) => !r.is_pushback);
  const half = Math.floor(limit / 2);

  const pickEven = (arr, n) => {
    if (arr.length <= n) return arr;
    const out = [];
    const step = arr.length / n;
    for (let i = 0; i < n; i++) {
      out.push(arr[Math.floor(i * step)]);
    }
    return out;
  };

  const chosenPush = pickEven(pushbacks, Math.min(half, pushbacks.length));
  const chosenNon = pickEven(nonPushbacks, Math.min(limit - chosenPush.length, nonPushbacks.length));
  const combined = [...chosenPush, ...chosenNon];
  if (combined.length < limit) {
    const usedIds = new Set(combined.map((r) => r.pair_id));
    for (const r of holdoutRows) {
      if (combined.length >= limit) break;
      if (!usedIds.has(r.pair_id)) combined.push(r);
    }
  }
  return combined.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/**
 * Evaluate User Twin prediction accuracy on a strictly chronological hold-out split.
 */
async function evaluateHoldout({
  db,
  playbook = null,
  localAi = null,
  dataDir = null,
  backend = "local",
  ollamaModel = "qwen2.5:3b",
  embedModel = "nomic-embed-text",
  holdoutRatio = 0.2,
  limit = 30,
  surfaces = null,
  timeoutMs = 20000,
  concurrency = backend === "agy" ? 3 : 1,
} = {}) {
  const surfaceList = Array.isArray(surfaces) && surfaces.length ? surfaces : null;
  const allRows = db
    .prepare(
      "SELECT pair_id, session_id, surface, domain, timestamp, turn_index, user_request, assistant_draft, actual_user_reply, reaction_class, is_pushback FROM interactions ORDER BY timestamp ASC"
    )
    .all()
    .filter((r) => !surfaceList || surfaceList.includes(r.surface));

  if (allRows.length < 5) {
    throw new Error(`Not enough mined interaction pairs (${allRows.length}) for hold-out evaluation.`);
  }

  const splitIdx = Math.max(1, Math.floor(allRows.length * (1 - holdoutRatio)));
  const holdoutPool = allRows.slice(splitIdx);
  const testRows = selectStratifiedHoldout(holdoutPool, Math.max(1, Number(limit) || 30));

  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let classExact = 0;
  let tokenF1Sum = 0;
  let embedSimSum = 0;
  let embedSimCount = 0;
  const latencies = new Array(testRows.length);
  const samples = new Array(testRows.length);

  let cursor = 0;
  const poolSize = Math.min(Math.max(1, Number(concurrency) || 1), testRows.length);
  async function evalWorker() {
    while (true) {
      const idx = cursor++;
      if (idx >= testRows.length) return;
      const row = testRows[idx];
      const pred = await predictResponse({
        userRequest: row.user_request,
        assistantDraft: row.assistant_draft,
        surface: row.surface,
        domain: row.domain,
        db,
        playbook,
        localAi,
        backend,
        ollamaModel,
        embedModel,
        maxTimestamp: row.timestamp,
        excludeSessionId: row.session_id,
        timeoutMs: Math.max(timeoutMs, 25000),
      });

      const actualPush = Boolean(row.is_pushback);
      const predPush = Boolean(pred.isPushback);
      if (predPush && actualPush) tp++;
      else if (predPush && !actualPush) fp++;
      else if (!predPush && !actualPush) tn++;
      else fn++;

      if (pred.reaction === row.reaction_class) classExact++;
      const tokF1 = computeTokenF1(pred.predictedUserReply, row.actual_user_reply);
      tokenF1Sum += tokF1;
      latencies[idx] = pred.latencyMs || 0;

      samples[idx] = {
        pairId: row.pair_id,
        surface: row.surface,
        domain: row.domain,
        timestamp: row.timestamp,
        actualReaction: row.reaction_class,
        actualPushback: actualPush,
        predictedReaction: pred.reaction,
        predictedPushback: predPush,
        confidence: pred.confidence,
        matchedPushback: predPush === actualPush,
        tokenF1: tokF1,
        replyCosine: null,
        actualReply: row.actual_user_reply.slice(0, 180),
        predictedReply: pred.predictedUserReply.slice(0, 180),
        actualFullReply: row.actual_user_reply,
        predictedFullReply: pred.predictedUserReply,
        backendUsed: pred.backend,
        latencyMs: pred.latencyMs,
      };
    }
  }

  await Promise.all(Array.from({ length: poolSize }, evalWorker));

  // Post-loop semantic similarity pass so embeddings do not interleave with LLM calls
  if (localAi && typeof localAi.embed === "function" && backend !== "heuristic") {
    for (const s of samples) {
      try {
        const [e1, e2] = await Promise.all([
          localAi.embed(String(s.predictedFullReply || "").slice(0, 400), { model: embedModel, timeoutMs: 1500 }),
          localAi.embed(String(s.actualFullReply || "").slice(0, 400), { model: embedModel, timeoutMs: 1500 }),
        ]);
        if (e1.ok && e2.ok) {
          s.replyCosine = Number(cosineSimilarity(e1.vector, e2.vector).toFixed(3));
          embedSimSum += s.replyCosine;
          embedSimCount++;
        }
      } catch {}
    }
  }
  for (const s of samples) {
    delete s.actualFullReply;
    delete s.predictedFullReply;
  }

  const n = testRows.length;
  const accuracy = Number(((tp + tn) / n).toFixed(3));
  const precision = tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(3)) : 0;
  const recall = tp + fn > 0 ? Number((tp / (tp + fn)).toFixed(3)) : 0;
  const f1 = precision + recall > 0 ? Number(((2 * precision * recall) / (precision + recall)).toFixed(3)) : 0;

  const report = {
    generatedAt: new Date().toISOString(),
    backend,
    totalCorpus: allRows.length,
    historyCutIndex: splitIdx,
    holdoutPoolSize: holdoutPool.length,
    evaluatedCount: n,
    metrics: {
      pushbackAccuracy: accuracy,
      pushbackPrecision: precision,
      pushbackRecall: recall,
      pushbackF1: f1,
      confusion: { tp, fp, tn, fn },
      reactionClassAccuracy: Number((classExact / n).toFixed(3)),
      avgReplyTokenF1: Number((tokenF1Sum / n).toFixed(3)),
      avgReplySemanticSim: embedSimCount > 0 ? Number((embedSimSum / embedSimCount).toFixed(3)) : null,
      latencyP50Ms: percentile(latencies, 50),
      latencyP95Ms: percentile(latencies, 95),
    },
    samples,
  };

  const mdLines = [
    `# User Twin Chronological Hold-Out Evaluation (${backend})`,
    "",
    `Generated: ${report.generatedAt}`,
    `- Corpus split: ${splitIdx} historical / ${holdoutPool.length} hold-out (${n} evaluated)`,
    `- **Pushback Accuracy**: ${(accuracy * 100).toFixed(1)}% (TP=${tp}, FP=${fp}, TN=${tn}, FN=${fn})`,
    `- **Pushback Precision / Recall / F1**: ${(precision * 100).toFixed(1)}% / ${(recall * 100).toFixed(1)}% / ${(f1 * 100).toFixed(1)}%`,
    `- **6-Class Reaction Accuracy**: ${(report.metrics.reactionClassAccuracy * 100).toFixed(1)}%`,
    `- **Reply Token F1**: ${report.metrics.avgReplyTokenF1}${report.metrics.avgReplySemanticSim !== null ? ` | **Semantic Cosine Sim**: ${report.metrics.avgReplySemanticSim}` : ""}`,
    `- **Latency**: p50=${report.metrics.latencyP50Ms}ms, p95=${report.metrics.latencyP95Ms}ms`,
    "",
    "## Sample Predictions",
  ];

  for (const s of samples.slice(0, 10)) {
    mdLines.push(
      `- [${s.matchedPushback ? "HIT" : "MISS"} | ${s.domain}] pred=${s.predictedReaction} (${s.confidence}) vs actual=${s.actualReaction}`
    );
    mdLines.push(`  - Actual: "${s.actualReply.replace(/\s+/g, " ")}"`);
    mdLines.push(`  - Predicted: "${s.predictedReply.replace(/\s+/g, " ")}"`);
  }

  const markdown = mdLines.join("\n") + "\n";

  if (dataDir) {
    ensureDir(dataDir);
    fs.writeFileSync(path.join(dataDir, `eval-report-${backend}.json`), JSON.stringify(report, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(dataDir, "eval-report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(dataDir, "eval-report.md"), markdown, "utf8");
  }

  return { report, markdown };
}

module.exports = {
  evaluateHoldout,
  selectStratifiedHoldout,
  percentile,
};
