#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const {
  runEval,
  listAvailableSuites,
  loadSuite,
  loadRun,
  compareRuns,
  createJudge,
  promoteFeedbackToScenario,
  getEvalsRoot,
} = require("../shared/ai-eval");

const REPO_ROOT = path.resolve(__dirname, "..");

function printHelp() {
  console.log(`ai-eval — Pocket Cloud AI Human-Feel Evaluation Loop

Usage:
  node scripts/ai-eval.js run [--suite pocket-call,riddles-diary,cross-surface] [--tag NAME] [--judge auto|frontier|local|heuristic|mock] [--model M] [--acoustic] [--in-process] [--mock] [--json]
  node scripts/ai-eval.js compare <baselineIdOrTag> <candidateIdOrTag> [--judge auto|frontier|local|heuristic|mock] [--json]
  node scripts/ai-eval.js report <runIdOrTag>
  node scripts/ai-eval.js scenarios
  node scripts/ai-eval.js promote <feedbackJsonlPath> [feedbackId]
`);
}

function parseFlag(args, flag, fallback = "") {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return fallback;
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || "help";
  const asJson = args.includes("--json");

  if (cmd === "help" || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  if (cmd === "scenarios") {
    const names = listAvailableSuites();
    for (const name of names) {
      const s = loadSuite(name);
      console.log(`${name}: ${(s.scenarios || []).length} scenarios — ${s.description || ""}`);
      for (const sc of s.scenarios || []) {
        console.log(`  - ${sc.id}: ${sc.title} (${(sc.turns || [1]).length} turns)`);
      }
    }
    return;
  }

  if (cmd === "report") {
    const idOrTag = args[1];
    if (!idOrTag) throw new Error("Missing runId or tag");
    const run = loadRun(idOrTag, REPO_ROOT);
    const reviewPath = path.join(getEvalsRoot(REPO_ROOT), "runs", run.runId, "review.md");
    if (fs.existsSync(reviewPath)) {
      console.log(fs.readFileSync(reviewPath, "utf8"));
    } else {
      console.log(JSON.stringify(run.summary || run, null, 2));
    }
    return;
  }

  if (cmd === "compare") {
    const baseId = args[1];
    const candId = args[2];
    if (!baseId || !candId) throw new Error("Usage: ai-eval.js compare <baseline> <candidate>");
    const judgeMode = parseFlag(args, "--judge", "auto");
    const frontierModel = parseFlag(args, "--model", "gemini-4-neon-high");
    const judge = createJudge({ mode: judgeMode, frontierModel });
    const cmp = await compareRuns(baseId, candId, { judge, repoRoot: REPO_ROOT });
    if (asJson) {
      console.log(JSON.stringify(cmp, null, 2));
      return;
    }
    console.log(`Comparison: ${cmp.baseline.runId} (${cmp.baseline.tag || "-"}) -> ${cmp.candidate.runId} (${cmp.candidate.tag || "-"})`);
    console.log(`  Overall Score : ${cmp.baseline.overallScore}/5 -> ${cmp.candidate.overallScore}/5 (delta ${cmp.scoreDelta >= 0 ? "+" : ""}${cmp.scoreDelta})`);
    console.log(`  Pairwise Win  : ${cmp.pairwiseWinRatePct}% (${cmp.pairwise.length} scenarios)`);
    console.log(`  Hygiene Errors: ${cmp.baseline.errorViolations} -> ${cmp.candidate.errorViolations} (delta ${cmp.errorDelta >= 0 ? "+" : ""}${cmp.errorDelta})`);
    console.log(`  Latency p50   : ${cmp.baseline.latencyP50Ms}ms -> ${cmp.candidate.latencyP50Ms}ms (${cmp.latencyP50DeltaMs >= 0 ? "+" : ""}${cmp.latencyP50DeltaMs}ms)`);
    for (const pw of cmp.pairwise) {
      console.log(`  [${pw.verdict.toUpperCase().padEnd(9)}] ${pw.id} (${pw.baseScore} -> ${pw.candScore}) ${pw.reason}`);
    }
    return;
  }

  if (cmd === "promote") {
    const jsonlPath = args[1] || path.join(REPO_ROOT, ".cluster", "data", "pocket-call", "call-feedback.jsonl");
    const targetId = args[2] || "";
    if (!fs.existsSync(jsonlPath)) throw new Error(`Feedback file not found: ${jsonlPath}`);
    const lines = fs.readFileSync(jsonlPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const chosen = targetId ? lines.find((l) => l.feedbackId === targetId) : lines[lines.length - 1];
    if (!chosen) throw new Error("Matching feedback record not found");
    console.log(JSON.stringify(promoteFeedbackToScenario(chosen), null, 2));
    return;
  }

  if (cmd === "run") {
    const suiteArg = parseFlag(args, "--suite", "pocket-call,riddles-diary,cross-surface");
    const suites = suiteArg.split(",").map((s) => s.trim()).filter(Boolean);
    const tag = parseFlag(args, "--tag", "");
    const mockMode = args.includes("--mock");
    const acoustic = args.includes("--acoustic");
    const inProcessRouter = args.includes("--in-process");
    const judgeMode = parseFlag(args, "--judge", mockMode ? "mock" : "auto");
    const frontierModel = parseFlag(args, "--model", "gemini-4-neon-high");

    const out = await runEval({
      suites,
      tag,
      mockMode,
      judgeMode,
      frontierModel,
      acoustic,
      inProcessRouter,
      repoRoot: REPO_ROOT,
    });
    if (asJson) {
      console.log(JSON.stringify({ summary: out.summary, reviewPath: out.reviewPath }, null, 2));
      return;
    }
    const s = out.summary;
    console.log(`Run ${s.runId}${s.tag ? ` [${s.tag}]` : ""}`);
    console.log(`  Overall Score : ${s.overallScore} / 5.0 (${s.scenarioCount} scenarios, ${s.turnCount} turns)`);
    console.log(`  Hygiene       : ${s.errorViolations} errors, ${s.warnViolations} warnings`);
    console.log(`  Latency       : p50=${s.latencyP50Ms}ms, p95=${s.latencyP95Ms}ms${s.ttfaP50Ms ? ` | TTFA p50=${s.ttfaP50Ms}ms` : ""}`);
    if (s.acousticWerAvg !== null) {
      console.log(`  Acoustic      : avg WER=${(s.acousticWerAvg * 100).toFixed(1)}%, acoustic TTFA p50=${s.acousticTtfaP50Ms}ms`);
    }
    for (const [suite, ss] of Object.entries(s.bySuite)) {
      console.log(`  - ${suite}: ${ss.avgScore}/5 | err=${ss.errors} warn=${ss.warnings} | p50=${ss.p50Ms}ms p95=${ss.p95Ms}ms`);
    }
    console.log(`  Review        : ${out.reviewPath}`);
    return;
  }

  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
