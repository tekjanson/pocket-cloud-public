#!/usr/bin/env node
"use strict";

const b2e = require("../shared/b2e-engine");

async function main() {
  const args = process.argv.slice(2);
  const sub = (args[0] || "info").toLowerCase();
  const jsonOut = args.includes("--json");

  if (sub === "info") {
    const surface = b2e.getApiSurface();
    if (jsonOut) {
      console.log(JSON.stringify(surface, null, 2));
    } else {
      console.log(`${surface.name} v${surface.version} (API ${surface.apiVersion}, major ${surface.apiMajor})`);
      console.log(`Modules (${surface.runtimeModules.length}): ${surface.runtimeModules.map((m) => m.file).join(", ")}`);
      console.log(`Capabilities (${surface.capabilities.length}): ${surface.capabilities.join(", ")}`);
      console.log(`Excluded: ${surface.excludes.join(", ")}`);
      console.log(`Docs: ${surface.docs.api} | Skill: ${surface.docs.skill}`);
    }
    return;
  }

  if (sub === "modules") {
    const mods = b2e.listRuntimeModules();
    if (jsonOut) {
      console.log(JSON.stringify({ ok: true, version: b2e.ENGINE_VERSION, apiVersion: b2e.API_VERSION, modules: mods }, null, 2));
    } else {
      for (const m of mods) {
        console.log(`  ${m.exists ? "OK" : "MISSING"}  ${m.urlPath}  (${m.sizeBytes} bytes)`);
      }
    }
    return;
  }

  if (sub === "scripts") {
    const baseIdx = args.indexOf("--base");
    const basePath = baseIdx >= 0 && args[baseIdx + 1] ? args[baseIdx + 1] : "./b2e-engine";
    const tags = b2e.getScriptTags(basePath);
    if (jsonOut) {
      console.log(JSON.stringify({ ok: true, basePath, tags }, null, 2));
    } else {
      console.log(tags.join("\n"));
    }
    return;
  }

  if (sub === "verify") {
    const report = await b2e.harness.runAllRegressionSuites();
    if (jsonOut) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`=== ${report.engineName} v${report.engineVersion} (API ${report.apiVersion}) Verify ===`);
      for (const s of report.suites) {
        console.log(`  [${s.ok ? "PASS" : "FAIL"}] ${s.name}`);
      }
      console.log(`Summary: ${report.passed}/${report.suites.length} passed in ${report.durationMs}ms`);
    }
    if (!report.ok) process.exit(1);
    return;
  }

  if (sub === "--help" || sub === "-h" || sub === "help") {
    console.log("Usage: ./scripts/clusterctl b2e <info|modules|scripts|verify> [--json] [--base ./b2e-engine]");
    return;
  }

  console.error(`Unknown b2e subcommand: ${sub}`);
  console.error("Usage: ./scripts/clusterctl b2e <info|modules|scripts|verify> [--json] [--base ./b2e-engine]");
  process.exit(2);
}

main().catch((err) => {
  console.error("ERROR:", err && err.message ? err.message : err);
  process.exit(1);
});
