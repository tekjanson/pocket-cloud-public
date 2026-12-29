#!/usr/bin/env node
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { runGumbridgeBenchmark } = require("../shared/ai-eval/gumbridge-eval");

async function main() {
  const repoRoot = path.resolve(__dirname, "..");
  const model = process.argv[2] || "qwen2.5:3b";
  const outPath =
    process.env.POCKET_CLOUD_GUMBRIDGE_BENCH ||
    path.join(os.homedir(), ".cluster", "data", "knowledge-graph", "gumbridge-benchmark.json");

  console.log(`[gumbridge-benchmark] Running live benchmark with model=${model}...`);
  const report = await runGumbridgeBenchmark({ repoRoot, model });
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`[gumbridge-benchmark] Saved report to ${outPath}`);
  console.log(JSON.stringify(report.metrics, null, 2));
}

main().catch((err) => {
  console.error("[gumbridge-benchmark] fatal:", err);
  process.exit(1);
});
