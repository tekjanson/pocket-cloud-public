#!/usr/bin/env node
"use strict";

const path = require("path");
const { checkRollingStatus, applyRuntimeSync } = require(path.resolve(__dirname, "..", "shared", "agent-harness", "rolling-update"));

function parseArgs(argv) {
  const args = argv.slice(2);
  return {
    check: args.includes("--check"),
    applyRuntime: args.includes("--apply-runtime") || args.includes("--sync"),
    updateCli: args.includes("--update-cli"),
    asJson: args.includes("--json"),
    offline: args.includes("--offline"),
  };
}

function formatStatusText(st) {
  const lines = [
    `AGY Rolling Status (${st.checkedAt})`,
    `  CLI Version     : local=${st.localCliVersion || "-"} | latest=${st.latestCliVersion || "-"} | updateAvailable=${st.cliUpdateAvailable}`,
    `  Model Release   : adopted=${st.adoptedModelRelease || "-"} | latest=${st.latestModelRelease || "-"} (${st.latestModelReleaseDate || "-"}) | newRelease=${st.newModelRelease}`,
    `  Available Models: ${st.availableModelsCount} | new=${st.newModels.length} | removed=${st.removedModels.length}`,
    `  Config Drift    : ${st.configDrift.length}`,
    `  Needs Update    : ${st.needsUpdate} | fingerprint=${st.changeFingerprint}`,
    `  Tiers           : chat=${st.tiers.chat} fast=${st.tiers.fast} balanced=${st.tiers.balanced} json=${st.tiers.json} judge=${st.tiers.judge}`,
    `  Orchestrator    : planner=${st.tiers.orchestratorPlanner} | executor=${st.tiers.orchestratorExecutor}`,
  ];
  if (st.newModels.length) {
    lines.push(`  New Models      : ${st.newModels.map((m) => m.id).join(", ")}`);
  }
  if (st.removedModels.length) {
    lines.push(`  Removed Models  : ${st.removedModels.map((m) => `${m.tier}=${m.model}`).join(", ")}`);
  }
  if (st.configDrift.length) {
    for (const d of st.configDrift) {
      lines.push(`  Drift           : ${d.target} :: ${d.key} (${d.current ?? "unset"} -> ${d.expected})`);
    }
  }
  if (st.errors.length) {
    lines.push(`  Warnings        : ${st.errors.join("; ")}`);
  }
  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.applyRuntime) {
    const syncRes = await applyRuntimeSync({ updateCli: opts.updateCli });
    if (opts.asJson) {
      console.log(JSON.stringify(syncRes, null, 2));
      return;
    }
    console.log(`AGY Runtime Sync: ${syncRes.updated.length} change(s) applied.`);
    for (const u of syncRes.updated) {
      console.log(`  - ${u.target} :: ${u.key}: ${JSON.stringify(u.from)} -> ${JSON.stringify(u.to)}`);
    }
    if (syncRes.cliUpdate) {
      console.log(`  - CLI update: ok=${syncRes.cliUpdate.ok} ${syncRes.cliUpdate.output || syncRes.cliUpdate.error || ""}`);
    }
    if (!opts.check) return;
  }

  const st = await checkRollingStatus({ disableNetwork: opts.offline });
  if (opts.asJson) {
    console.log(JSON.stringify(st, null, 2));
    return;
  }
  console.log(formatStatusText(st));
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
