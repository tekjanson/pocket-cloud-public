#!/usr/bin/env node
"use strict";

/**
 * Arena Forge v11 — Game Loop Knowledge Graph & "Fun Score" Auditor
 *
 * Reads a playtest-swarm JSON report, evaluates all 22 nodes & 34 directed edges
 * via apps/blink-breaker/lib/loop-graph.js, persists apps/blink-breaker/lib/last-swarm-snapshot.json
 * (so the live Web /api/loop-graph endpoint reflects real swarm telemetry),
 * prints the visual health breakdown, and exits non-zero if funScore < 85 or deadEdges > 0.
 */

const fs = require("fs");
const path = require("path");
const { analyzeLoopGraph } = require("../apps/blink-breaker/lib/loop-graph");

const REPO_ROOT = path.resolve(__dirname, "..");
const SNAPSHOT_OUT = path.join(REPO_ROOT, "apps/blink-breaker/lib/last-swarm-snapshot.json");
const inputPath = process.argv[2] || "/tmp/af-swarm-v11.json";

if (!fs.existsSync(inputPath)) {
  console.error(`Swarm report not found: ${inputPath}`);
  process.exit(1);
}

const swarm = JSON.parse(fs.readFileSync(inputPath, "utf8"));
const analysis = analyzeLoopGraph(swarm);

fs.writeFileSync(SNAPSHOT_OUT, JSON.stringify(swarm, null, 2) + "\n", "utf8");

console.log("\n=== ARENA FORGE v11 — GAME LOOP KNOWLEDGE GRAPH AUDIT ===");
console.log(`Snapshot saved: ${SNAPSHOT_OUT}`);
console.log(`Runs: ${analysis.totalRuns} | Nodes: ${analysis.nodeCount} | Edges: ${analysis.edgeCount} | Dead: ${analysis.deadEdgeCount} | Underused: ${analysis.underusedEdgeCount}`);
console.log(`Tarjan SCC: ${analysis.scc.largestSize}/${analysis.scc.totalNodes} nodes in main closed loop (${Math.round(analysis.scc.coverage * 100)}%)`);
console.log(`\nOVERALL FUN SCORE: ${analysis.funScore} / 100  [${analysis.verdict}]`);
console.log("\nSub-Scores:");
for (const [k, v] of Object.entries(analysis.subScores)) {
  const bar = "#".repeat(Math.round(v / 5)).padEnd(20, ".");
  console.log(`  ${k.padEnd(20)} [${bar}] ${v}%`);
}
if (Object.keys(analysis.byDanger).length > 0) {
  console.log("\nDanger Curve:");
  for (const [k, v] of Object.entries(analysis.byDanger)) {
    console.log(`  ${k}: ${v.wins}/${v.runs} (${v.winRatePct}%) avgFloor=${v.avgFloor}`);
  }
}
if (Object.keys(analysis.byPreset).length > 0) {
  console.log("\nBy Deck Preset:");
  for (const [k, v] of Object.entries(analysis.byPreset)) {
    console.log(`  ${k.padEnd(18)} ${v.wins}/${v.runs} (${v.winRatePct}%) avgFusions=${v.avgFusions} avgTraps=${v.avgTraps}`);
  }
}
console.log("\nBottlenecks & Hints:");
for (const bn of analysis.bottlenecks) {
  console.log(`  [${bn.severity.toUpperCase()}] ${bn.title} — ${bn.hint}`);
}

const pass = analysis.funScore >= 85 && analysis.deadEdgeCount === 0;
console.log(`\nLOOP GRAPH RESULT: ${pass ? "FUN-READY (PASS)" : "NEEDS TUNING (FAIL)"}\n`);
process.exit(pass ? 0 : 1);
