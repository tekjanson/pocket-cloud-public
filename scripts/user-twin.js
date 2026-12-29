#!/usr/bin/env node
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createLocalAiClient } = require("../shared/app-kit/local-ai");
const twin = require("../shared/user-twin");

const REPO_ROOT = path.resolve(__dirname, "..");

function parseFlag(args, flag, fallback = "") {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return fallback;
}

function getHooksJsonPath() {
  return process.env.AGY_HOOKS_CONFIG || path.join(os.homedir(), ".gemini", "config", "hooks.json");
}

function installHooks({ uninstall = false } = {}) {
  const hooksPath = getHooksJsonPath();
  fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
  let cfg = {};
  if (fs.existsSync(hooksPath)) {
    cfg = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
  }

  if (uninstall) {
    delete cfg["user-twin"];
  } else {
    const hookScript = path.join(REPO_ROOT, "scripts", "user-twin-hook.js");
    cfg["user-twin"] = {
      enabled: true,
      PreInvocation: [
        {
          type: "command",
          command: `node "${hookScript}"`,
          timeout: 5,
        },
      ],
      Stop: [
        {
          type: "command",
          command: `node "${hookScript}"`,
          timeout: 22,
        },
      ],
    };
  }

  fs.writeFileSync(hooksPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return { hooksPath, installed: !uninstall, keys: Object.keys(cfg) };
}

function printHelp() {
  console.log(`user-twin — Historical Session Review, User-Response Predictor & Loop Automation

Usage:
  node scripts/user-twin.js sync [--no-embed] [--embed-limit N] [--json]
  node scripts/user-twin.js review [--json]
  node scripts/user-twin.js playbook [--no-llm] [--json]
  node scripts/user-twin.js predict --request "..." --draft "..." [--backend local|heuristic|agy] [--json]
  node scripts/user-twin.js eval [--backend local|heuristic|agy] [--limit N] [--holdout 0.2] [--surfaces s1,s2] [--json]
  node scripts/user-twin.js status [--json]
  node scripts/user-twin.js mode <active|shadow|off> [--min-confidence 0.78] [--json]
  node scripts/user-twin.js calibration [--json]
  node scripts/user-twin.js export-lora [--out PATH] [--json]
  node scripts/user-twin.js install-hooks [--uninstall] [--json]
`);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || "help";
  const asJson = args.includes("--json");
  const dataDir = parseFlag(args, "--data-dir", twin.getDefaultDataDir());

  if (cmd === "help" || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  if (cmd === "install-hooks") {
    const uninstall = args.includes("--uninstall");
    const res = installHooks({ uninstall });
    if (asJson) return console.log(JSON.stringify(res, null, 2));
    console.log(`${uninstall ? "Removed" : "Installed"} 'user-twin' hooks in ${res.hooksPath}`);
    console.log(`Active hook groups: ${res.keys.join(", ")}`);
    return;
  }

  if (cmd === "mode") {
    const mode = args[1];
    if (!["active", "shadow", "off"].includes(mode)) {
      throw new Error("Usage: user-twin.js mode <active|shadow|off> [--min-confidence 0.78]");
    }
    const patch = { mode };
    const confStr = parseFlag(args, "--min-confidence", "");
    if (confStr) {
      const c = Number(confStr);
      if (!Number.isFinite(c) || c < 0.1 || c > 0.99) throw new Error("Invalid --min-confidence");
      patch.minConfidence = c;
    }
    const backendArg = parseFlag(args, "--backend", "");
    if (backendArg) {
      if (!["agy", "local", "heuristic"].includes(backendArg)) throw new Error("Invalid --backend");
      patch.predictorBackend = backendArg;
    }
    const next = twin.saveConfig(dataDir, patch);
    if (asJson) return console.log(JSON.stringify(next, null, 2));
    console.log(`User Twin mode set to '${next.mode}' (backend=${next.predictorBackend}, minConfidence=${next.minConfidence})`);
    return;
  }

  const localAi = createLocalAiClient();
  const { db } = twin.openStore(dataDir);

  try {
    const config = twin.loadConfig(dataDir);

    if (cmd === "sync") {
      const noEmbed = args.includes("--no-embed");
      const embedLimit = parseInt(parseFlag(args, "--embed-limit", "2500"), 10) || 2500;
      const mined = twin.mineAllSessions();
      const upserted = twin.upsertInteractions(db, mined.pairs);
      const pruned = twin.pruneInteractionsExcept(db, mined.pairs.map((p) => p.pairId));
      twin.setMeta(db, "lastSyncAt", new Date().toISOString());
      twin.setMeta(db, "lastSources", mined.sources);

      let embedRes = { ok: true, skipped: true, embedded: 0 };
      if (!noEmbed) {
        embedRes = await twin.syncEmbeddings(db, {
          localAi,
          model: config.embedModel || "nomic-embed-text",
          limit: embedLimit,
          concurrency: 6,
        });
      }
      const stats = twin.getCorpusStats(db);
      const out = { minedSources: mined.sources, upserted: upserted.upserted, embeddings: embedRes, stats };
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Synced ${upserted.upserted} interaction pairs across all surfaces (total in DB: ${stats.totalPairs}).`);
      console.log(`Sources:`, JSON.stringify(mined.sources));
      console.log(`Embeddings: ${stats.embeddedPairs}/${stats.totalPairs} pairs embedded`, embedRes.error ? `(${embedRes.error})` : "");
      return;
    }

    if (cmd === "review") {
      const rev = twin.generateSessionReview(db, { dataDir });
      if (asJson) return console.log(JSON.stringify({ stats: rev.stats, topSignals: rev.topSignals }, null, 2));
      console.log(rev.markdown);
      console.log(`Saved: ${path.join(dataDir, "session-review.md")}`);
      return;
    }

    if (cmd === "playbook") {
      const noLlm = args.includes("--no-llm");
      const res = await twin.distillPlaybook(db, {
        dataDir,
        localAi: noLlm ? null : localAi,
        model: config.ollamaModel || "qwen2.5:3b",
      });
      if (asJson) return console.log(JSON.stringify(res.playbook, null, 2));
      console.log(res.markdown);
      console.log(`Saved: ${path.join(dataDir, "playbook.json")} and ${path.join(dataDir, "playbook.md")}`);
      return;
    }

    if (cmd === "predict") {
      const userRequest = parseFlag(args, "--request", "");
      const assistantDraft = parseFlag(args, "--draft", "");
      const backend = parseFlag(args, "--backend", config.predictorBackend || "agy");
      if (!userRequest || !assistantDraft) {
        throw new Error('Usage: user-twin.js predict --request "..." --draft "..."');
      }
      const playbook = twin.loadPlaybook(dataDir);
      const pred = await twin.predictResponse({
        userRequest,
        assistantDraft,
        db,
        playbook,
        localAi,
        backend,
        agyModel: config.agyModel || "gemini-helium-high",
        ollamaModel: config.ollamaModel || "qwen2.5:3b",
        embedModel: config.embedModel || "nomic-embed-text",
      });
      if (asJson) return console.log(JSON.stringify(pred, null, 2));
      console.log(`Domain          : ${pred.domain} (backend: ${pred.backend}, ${pred.latencyMs}ms)`);
      console.log(`Reaction        : ${pred.reaction} | Pushback: ${pred.isPushback} | Needs Revision: ${pred.needsRevision} (conf=${pred.confidence})`);
      console.log(`Predicted Reply : "${pred.predictedUserReply}"`);
      if (pred.blindSpots.length) console.log(`Blind Spots     : ${pred.blindSpots.join(" | ")}`);
      if (pred.suggestedFixes.length) console.log(`Suggested Fixes : ${pred.suggestedFixes.join(" | ")}`);
      return;
    }

    if (cmd === "eval") {
      const backend = parseFlag(args, "--backend", config.predictorBackend || "agy");
      const limit = parseInt(parseFlag(args, "--limit", "30"), 10) || 30;
      const holdoutRatio = parseFloat(parseFlag(args, "--holdout", "0.2")) || 0.2;
      const surfacesArg = parseFlag(args, "--surfaces", "");
      const surfaces = surfacesArg ? surfacesArg.split(",").map((s) => s.trim()).filter(Boolean) : null;
      const playbook = twin.loadPlaybook(dataDir);
      const res = await twin.evaluateHoldout({
        db,
        playbook,
        localAi: backend === "heuristic" ? null : localAi,
        dataDir,
        backend,
        ollamaModel: config.ollamaModel || "qwen2.5:3b",
        embedModel: config.embedModel || "nomic-embed-text",
        holdoutRatio,
        limit,
        surfaces,
      });
      if (asJson) return console.log(JSON.stringify(res.report, null, 2));
      console.log(res.markdown);
      return;
    }

    if (cmd === "export-lora") {
      const outPath = parseFlag(args, "--out", path.join(dataDir, "lora-train.jsonl"));
      const res = twin.exportLoraDataset(db, outPath);
      if (asJson) return console.log(JSON.stringify(res, null, 2));
      console.log(`Exported ${res.count} ChatML training pairs to ${res.outPath}`);
      return;
    }

    if (cmd === "calibration") {
      const rows = db
        .prepare("SELECT id, created_at, domain, predicted_reaction, predicted_pushback, confidence, actual_reaction, actual_pushback, matched_pushback FROM predictions ORDER BY created_at DESC LIMIT 30")
        .all();
      const stats = twin.getCorpusStats(db);
      if (asJson) return console.log(JSON.stringify({ summary: stats.predictions, recent: rows }, null, 2));
      console.log(`Predictions: total=${stats.predictions.total}, resolved=${stats.predictions.resolved}, matched=${stats.predictions.matchedPushback}, accuracy=${stats.predictions.accuracy ?? "n/a"}`);
      for (const r of rows.slice(0, 10)) {
        console.log(`  - [${r.created_at.slice(0, 16)}] ${r.domain} pred=${r.predicted_reaction}(${r.confidence}) -> actual=${r.actual_reaction || "pending"} match=${r.matched_pushback ?? "-"}`);
      }
      return;
    }

    if (cmd === "status") {
      const stats = twin.getCorpusStats(db);
      const hooksPath = getHooksJsonPath();
      let hooksInstalled = false;
      try {
        if (fs.existsSync(hooksPath)) {
          const h = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
          hooksInstalled = Boolean(h["user-twin"] && h["user-twin"].enabled !== false);
        }
      } catch {}
      const out = {
        dataDir,
        config,
        hooksPath,
        hooksInstalled,
        lastSyncAt: twin.getMeta(db, "lastSyncAt", null),
        stats,
      };
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`User Twin Status (${dataDir})`);
      console.log(`  Mode           : ${config.mode} (backend=${config.predictorBackend || "agy"}, minConfidence=${config.minConfidence}, model=${config.predictorBackend === "local" ? config.ollamaModel : config.agyModel || "gemini-helium-high"})`);
      console.log(`  Hooks          : ${hooksInstalled ? "INSTALLED" : "NOT INSTALLED"} (${hooksPath})`);
      console.log(`  Corpus         : ${stats.totalPairs} pairs (${stats.embeddedPairs} embedded, ${stats.pushbackCount} pushbacks = ${(stats.pushbackRate * 100).toFixed(1)}%)`);
      console.log(`  Calibration    : ${stats.predictions.resolved}/${stats.predictions.total} resolved, accuracy=${stats.predictions.accuracy ?? "n/a"}`);
      console.log(`  Last Sync      : ${out.lastSyncAt || "never"}`);
      return;
    }

    printHelp();
    process.exit(1);
  } finally {
    try {
      db.close();
    } catch {}
  }
}

main().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
