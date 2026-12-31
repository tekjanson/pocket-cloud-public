#!/usr/bin/env node
"use strict";

const { runAllRegressionSuites } = require("./headless-harness");

async function main() {
  const jsonOut = process.argv.includes("--json");
  const report = await runAllRegressionSuites();
  if (jsonOut) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`=== B2E Engine v${report.engineVersion} (API ${report.apiVersion}) Headless Regression ===`);
    for (const s of report.suites) {
      const badge = s.ok ? "PASS" : "FAIL";
      console.log(`  [${badge}] ${s.name}${s.reason && s.reason !== "ok" ? ` (${s.reason})` : ""}`);
      if (!s.ok && Array.isArray(s.issues)) {
        for (const iss of s.issues) console.log(`         - ${iss}`);
      }
    }
    console.log(`Summary: ${report.passed}/${report.suites.length} suites passed in ${report.durationMs}ms`);
  }
  if (!report.ok) process.exit(1);
}

main().catch((err) => {
  console.error("ERROR:", err && err.message ? err.message : err);
  process.exit(1);
});
