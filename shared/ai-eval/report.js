"use strict";

const fs = require("fs");
const path = require("path");
const { RUBRIC_DIMENSIONS } = require("./rubric");

function getEvalsRoot(repoRoot) {
  return path.join(repoRoot || process.cwd(), ".cluster", "ai-evals");
}

function percentile(values, p) {
  const arr = (values || []).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!arr.length) return 0;
  const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1));
  return Math.round(arr[idx]);
}

function summarizeRun(runData) {
  const scenarios = Array.isArray(runData.scenarios) ? runData.scenarios : [];
  const bySuite = {};
  const dimSums = {};
  const dimCounts = {};
  const latencies = [];
  const ttfas = [];
  let errorViolations = 0;
  let warnViolations = 0;
  let totalTurns = 0;

  for (const sc of scenarios) {
    const suite = sc.suite || "unknown";
    if (!bySuite[suite]) {
      bySuite[suite] = { count: 0, compositeSum: 0, errors: 0, warnings: 0, latencies: [], ttfas: [] };
    }
    bySuite[suite].count += 1;
    const comp = sc.judge && typeof sc.judge.composite === "number" ? sc.judge.composite : 0;
    bySuite[suite].compositeSum += comp;

    if (sc.judge && sc.judge.scores) {
      for (const dim of RUBRIC_DIMENSIONS) {
        const val = Number(sc.judge.scores[dim.id]);
        if (Number.isFinite(val) && val > 0) {
          dimSums[dim.id] = (dimSums[dim.id] || 0) + val;
          dimCounts[dim.id] = (dimCounts[dim.id] || 0) + 1;
        }
      }
    }

    for (const t of sc.turns || []) {
      totalTurns += 1;
      for (const v of (t.deterministic && t.deterministic.violations) || []) {
        if (v.severity === "error") {
          errorViolations += 1;
          bySuite[suite].errors += 1;
        } else {
          warnViolations += 1;
          bySuite[suite].warnings += 1;
        }
      }
      const lat = Number(t.ttftMs || t.latencyMs || 0);
      if (lat > 0) {
        latencies.push(lat);
        bySuite[suite].latencies.push(lat);
      }
      const ttfa = Number(t.ttfaMs || 0);
      if (ttfa > 0) {
        ttfas.push(ttfa);
        bySuite[suite].ttfas.push(ttfa);
      }
    }
  }

  const suiteSummaries = {};
  for (const [k, s] of Object.entries(bySuite)) {
    suiteSummaries[k] = {
      scenarios: s.count,
      avgScore: s.count ? Number((s.compositeSum / s.count).toFixed(2)) : 0,
      errors: s.errors,
      warnings: s.warnings,
      p50Ms: percentile(s.latencies, 50),
      p95Ms: percentile(s.latencies, 95),
      ttfaP50Ms: percentile(s.ttfas, 50),
      ttfaP95Ms: percentile(s.ttfas, 95),
    };
  }

  const dimensionAverages = {};
  let overallSum = 0;
  let overallCnt = 0;
  for (const dim of RUBRIC_DIMENSIONS) {
    const c = dimCounts[dim.id] || 0;
    dimensionAverages[dim.id] = c ? Number((dimSums[dim.id] / c).toFixed(2)) : 0;
  }
  for (const sc of scenarios) {
    if (sc.judge && sc.judge.composite > 0) {
      overallSum += sc.judge.composite;
      overallCnt += 1;
    }
  }

  const acousticRuns = Array.isArray(runData.acoustic) ? runData.acoustic : [];
  const acousticWerAvg = acousticRuns.length
    ? Number(
        (
          acousticRuns.reduce((acc, a) => acc + (typeof a.roundtripWer === "number" ? a.roundtripWer : 0), 0) /
          Math.max(1, acousticRuns.filter((a) => typeof a.roundtripWer === "number").length)
        ).toFixed(3)
      )
    : null;
  const acousticTtfaP50 = percentile(
    acousticRuns.map((a) => a.measuredTtfaMs).filter(Boolean),
    50
  );

  return {
    runId: runData.runId,
    tag: runData.tag || "",
    createdAt: runData.createdAt,
    mode: runData.mode || "live",
    scenarioCount: scenarios.length,
    turnCount: totalTurns,
    overallScore: overallCnt ? Number((overallSum / overallCnt).toFixed(2)) : 0,
    errorViolations,
    warnViolations,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    ttfaP50Ms: percentile(ttfas, 50),
    ttfaP95Ms: percentile(ttfas, 95),
    acousticWerAvg,
    acousticTtfaP50Ms: acousticTtfaP50,
    dimensionAverages,
    bySuite: suiteSummaries,
  };
}

function renderReviewMarkdown(runData, summary) {
  const lines = [
    `# AI Human-Feel Eval Review — \`${summary.runId}\`${summary.tag ? ` (${summary.tag})` : ""}`,
    "",
    `- **Created:** ${summary.createdAt}`,
    `- **Overall Human-Feel Score:** **${summary.overallScore} / 5.0** (${summary.scenarioCount} scenarios, ${summary.turnCount} turns)`,
    `- **Deterministic Hygiene:** ${summary.errorViolations} errors, ${summary.warnViolations} warnings`,
    `- **Latency:** p50=${summary.latencyP50Ms}ms, p95=${summary.latencyP95Ms}ms` +
      (summary.ttfaP50Ms ? ` | TTFA p50=${summary.ttfaP50Ms}ms, p95=${summary.ttfaP95Ms}ms` : ""),
  ];
  if (summary.acousticWerAvg !== null) {
    lines.push(`- **Acoustic Roundtrip (Kokoro ↔ Whisper):** avg WER=${(summary.acousticWerAvg * 100).toFixed(1)}%, acoustic TTFA p50=${summary.acousticTtfaP50Ms}ms`);
  }

  lines.push("", "## Suite Breakdown", "", "| Suite | Scenarios | Avg Score | Errors | Warnings | p50 | p95 | TTFA p50 |", "|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const [suite, s] of Object.entries(summary.bySuite)) {
    lines.push(`| ${suite} | ${s.scenarios} | ${s.avgScore}/5 | ${s.errors} | ${s.warnings} | ${s.p50Ms}ms | ${s.p95Ms}ms | ${s.ttfaP50Ms || "-"}ms |`);
  }

  lines.push("", "## Rubric Dimensions", "");
  for (const dim of RUBRIC_DIMENSIONS) {
    lines.push(`- **${dim.label}** (\`${dim.id}\`): ${summary.dimensionAverages[dim.id] || 0}/5`);
  }

  const sorted = [...(runData.scenarios || [])].sort(
    (a, b) => ((a.judge && a.judge.composite) || 0) - ((b.judge && b.judge.composite) || 0)
  );
  lines.push("", "## Scenario Highlights (Lowest-Scoring First)", "");
  for (const sc of sorted) {
    const score = sc.judge ? sc.judge.composite : 0;
    const critique = sc.judge ? sc.judge.critique : "";
    lines.push(`### ${sc.id} — ${sc.title} (${score}/5)`);
    if (critique) lines.push(`> Judge: ${critique}`);
    for (let i = 0; i < (sc.turns || []).length; i += 1) {
      const t = sc.turns[i];
      const viols = ((t.deterministic && t.deterministic.violations) || []).map((v) => `${v.severity}:${v.code}`).join(", ");
      lines.push(`- **Turn ${i + 1} User:** ${t.userText || t.inkText || "(action)"}`);
      lines.push(`- **Assistant (${t.latencyMs || 0}ms${t.ttfaMs ? `, ttfa=${t.ttfaMs}ms` : ""}${viols ? `, ${viols}` : ""}):** ${t.assistantText || (t.actualIncomplete ? "[WAITING_INCOMPLETE]" : "(empty)")}`);
    }
    lines.push("");
  }

  if (Array.isArray(runData.acoustic) && runData.acoustic.length) {
    lines.push("## Acoustic Roundtrip Samples", "");
    for (const a of runData.acoustic) {
      lines.push(`- **Prompt:** "${a.inputPrompt}" | **Whisper heard user:** "${a.heardUserText}" | **TTFA:** ${a.measuredTtfaMs}ms | **WER:** ${a.roundtripWer}`);
      lines.push(`  - **Assistant:** ${a.assistantText}`);
      lines.push(`  - **Whisper Roundtrip:** ${a.whisperRoundtripText}`);
    }
  }

  return lines.join("\n");
}

function saveRunArtifacts(runData, repoRoot = process.cwd()) {
  const summary = summarizeRun(runData);
  const runDir = path.join(getEvalsRoot(repoRoot), "runs", runData.runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "summary.json"), JSON.stringify({ summary, ...runData }, null, 2));
  const jsonl = (runData.scenarios || []).map((s) => JSON.stringify(s)).join("\n");
  fs.writeFileSync(path.join(runDir, "results.jsonl"), jsonl ? `${jsonl}\n` : "");
  const reviewMd = renderReviewMarkdown(runData, summary);
  const reviewPath = path.join(runDir, "review.md");
  fs.writeFileSync(reviewPath, reviewMd);

  if (runData.tag) {
    const tagsDir = path.join(getEvalsRoot(repoRoot), "tags");
    fs.mkdirSync(tagsDir, { recursive: true });
    fs.writeFileSync(path.join(tagsDir, `${runData.tag}.json`), JSON.stringify({ runId: runData.runId, tag: runData.tag, updatedAt: new Date().toISOString() }, null, 2));
  }
  return { summary, runDir, reviewPath };
}

function loadRun(idOrTag, repoRoot = process.cwd()) {
  const root = getEvalsRoot(repoRoot);
  const tagFile = path.join(root, "tags", `${idOrTag}.json`);
  let runId = idOrTag;
  if (fs.existsSync(tagFile)) {
    const t = JSON.parse(fs.readFileSync(tagFile, "utf8"));
    if (t && t.runId) runId = t.runId;
  }
  const summaryPath = path.join(root, "runs", runId, "summary.json");
  if (!fs.existsSync(summaryPath)) {
    throw new Error(`Eval run '${idOrTag}' not found at ${summaryPath}`);
  }
  return JSON.parse(fs.readFileSync(summaryPath, "utf8"));
}

async function compareRuns(baselineIdOrTag, candidateIdOrTag, { judge = null, repoRoot = process.cwd() } = {}) {
  const baseRun = loadRun(baselineIdOrTag, repoRoot);
  const candRun = loadRun(candidateIdOrTag, repoRoot);
  const baseSum = baseRun.summary || summarizeRun(baseRun);
  const candSum = candRun.summary || summarizeRun(candRun);

  const candById = new Map((candRun.scenarios || []).map((s) => [s.id, s]));
  const pairwise = [];
  let winSum = 0;

  for (const baseSc of baseRun.scenarios || []) {
    const candSc = candById.get(baseSc.id);
    if (!candSc) continue;
    let pw;
    if (judge && typeof judge.comparePairwise === "function") {
      pw = await judge.comparePairwise(baseSc, candSc, baseSc.surface || baseSc.suite);
    } else {
      const b = (baseSc.judge && baseSc.judge.composite) || 0;
      const c = (candSc.judge && candSc.judge.composite) || 0;
      const w = c > b + 0.1 ? 1 : c < b - 0.1 ? 0 : 0.5;
      pw = { winScore: w, verdict: w === 1 ? "candidate" : w === 0 ? "baseline" : "tie", consistent: true, reason: `Delta ${(c - b).toFixed(2)}` };
    }
    winSum += pw.winScore;
    pairwise.push({
      id: baseSc.id,
      suite: baseSc.suite,
      baseScore: (baseSc.judge && baseSc.judge.composite) || 0,
      candScore: (candSc.judge && candSc.judge.composite) || 0,
      ...pw,
    });
  }

  const winRate = pairwise.length ? Number(((winSum / pairwise.length) * 100).toFixed(1)) : 0;
  return {
    baseline: baseSum,
    candidate: candSum,
    scoreDelta: Number((candSum.overallScore - baseSum.overallScore).toFixed(2)),
    errorDelta: candSum.errorViolations - baseSum.errorViolations,
    latencyP50DeltaMs: candSum.latencyP50Ms - baseSum.latencyP50Ms,
    ttfaP50DeltaMs: (candSum.ttfaP50Ms || 0) - (baseSum.ttfaP50Ms || 0),
    pairwiseWinRatePct: winRate,
    pairwise,
  };
}

function promoteFeedbackToScenario(feedbackRecord) {
  const fb = feedbackRecord && typeof feedbackRecord === "object" ? feedbackRecord : {};
  const turns = Array.isArray(fb.transcript) ? fb.transcript : [];
  const convTurns = [];
  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i];
    if (t && t.role === "user" && t.text) {
      convTurns.push({
        user: String(t.text).trim(),
        expect: fb.note ? `Address real call issue: ${fb.note}` : "Respond cleanly without the flagged regression.",
      });
    }
  }
  return {
    id: `promoted-${fb.feedbackId || Date.now().toString(36)}`,
    title: `Promoted Feedback (${fb.category || "call_quality"})`,
    tags: ["promoted", fb.category || "call_quality"],
    turns: convTurns.slice(-4),
  };
}

module.exports = {
  getEvalsRoot,
  summarizeRun,
  renderReviewMarkdown,
  saveRunArtifacts,
  loadRun,
  compareRuns,
  promoteFeedbackToScenario,
};
