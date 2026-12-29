#!/usr/bin/env node
"use strict";
// Print-readiness gate for a CAD Studio project: reads builds/latest/metrics.json,
// prints the per-part DFM audit (single solid, flat base, support-free, bed fit,
// assembly interference) and exits 1 if anything fails or no audit exists.
// Usage: node scripts/cad-print-check.js <projectId> [--json]
const fs = require("fs");
const os = require("os");
const path = require("path");

const id = process.argv[2];
const asJson = process.argv.includes("--json");
if (!id) { console.error("usage: cad-print-check.js <projectId> [--json]"); process.exit(2); }
const root = process.env.CAD_STUDIO_DIR || path.join(os.homedir(), ".cluster", "cad-studio", "projects");
const metricsPath = path.join(root, id, "builds", "latest", "metrics.json");
if (!fs.existsSync(metricsPath)) { console.error(`no build for ${id}: run cluster_cad build first`); process.exit(2); }
const m = JSON.parse(fs.readFileSync(metricsPath, "utf8"));
const dfm = m.dfm;
const problems = [];
if (!dfm || !Array.isArray(dfm.checks) || !dfm.checks.length) {
  problems.push("model.py returned no 'dfm' audit (use print_kit: audit_print_part / audit_assembly + summarize_dfm)");
} else {
  for (const c of dfm.checks) if (!c.ok) problems.push(`${c.name}: ${c.detail}`);
}
const parts = (m.files && m.files.extraParts) || [];
if (parts.length < 2) problems.push("single-piece model: split into printable/assemblable parts (parts{} in model.py)");
const opt = m.optimization || null;
const result = {
  project: id, ok: problems.length === 0, parts: parts.map((p) => p.name),
  passed: dfm ? dfm.passed : 0, total: dfm ? dfm.total : 0,
  volumeCm3: m.volumeCm3 ?? null,
  estPrintMin: m.estPrintMin ?? (opt ? opt.estPrintMin : null),
  brittleRisk: opt ? opt.brittleRisk : null,
  volumeSavedPct: opt && opt.volumeSavedPct !== undefined ? opt.volumeSavedPct : null,
  problems,
  dir: path.dirname(metricsPath),
};
if (asJson) console.log(JSON.stringify(result, null, 2));
else {
  const optBits = [];
  if (result.volumeCm3 !== null) optBits.push(`${result.volumeCm3} cm³`);
  if (result.estPrintMin !== null) optBits.push(`~${result.estPrintMin}m`);
  if (result.brittleRisk) optBits.push(`risk=${result.brittleRisk}`);
  if (result.volumeSavedPct !== null) optBits.push(`saved=${result.volumeSavedPct}%`);
  const optSummary = optBits.length ? ` [${optBits.join(", ")}]` : "";
  console.log(`${result.ok ? "PASS" : "FAIL"} ${id}: ${result.passed}/${result.total} checks${optSummary}, parts: ${result.parts.join(", ")}`);
  for (const p of problems) console.log(`  - ${p}`);
  console.log(`  files: ${result.dir}`);
}
process.exit(result.ok ? 0 : 1);
