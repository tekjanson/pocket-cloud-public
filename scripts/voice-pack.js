#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { createLocalAiClient } = require("../shared/app-kit/local-ai");
const vp = require("../shared/voice-pack");

function parseFlag(args, flag, fallback = "") {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return fallback;
}

function parseAllFlags(args, flag) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1] && !args[i + 1].startsWith("--")) {
      out.push(args[i + 1]);
      i++;
    }
  }
  return out;
}

function printHelp() {
  console.log(`voice-pack — Portable 2-Year-Old-Friendly My Voice Pack & Book Rewriter

Usage:
  node scripts/voice-pack.js build [--out-dir DIR] [--extra PATH]... [--max-exemplars N] [--backend agy|local] [--model M] [--no-llm] [--json]
  node scripts/voice-pack.js status [--data-dir DIR] [--json]
  node scripts/voice-pack.js inspect [--mode MODE] [--limit N] [--data-dir DIR] [--json]
  node scripts/voice-pack.js rewrite <input-file> --out <output-file> [--mode storytime|narrative|explainer|playful|conversational] [--simplify] [--chapters 1-3] [--max-words 1800] [--pack PATH] [--backend agy|local] [--model M] [--force] [--dry-run] [--json]
`);
}

function loadStatus(dataDir) {
  const packPath = path.join(dataDir, "my-voice-pack.md");
  const profilePath = path.join(dataDir, "voice-profile.json");
  const reportPath = path.join(dataDir, "build-report.json");
  const exists = fs.existsSync(packPath) && fs.existsSync(profilePath);
  if (!exists) {
    return { exists: false, dataDir, packPath };
  }
  const report = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, "utf8")) : {};
  const profileData = JSON.parse(fs.readFileSync(profilePath, "utf8"));
  return {
    exists: true,
    dataDir,
    packPath,
    profilePath,
    builtAt: profileData.builtAt || report.builtAt || "",
    rating: profileData.rating || "2-year-old-friendly",
    synthesizedWith: profileData.synthesizedWith || report.synthesizedWith || "",
    packBytes: report.packBytes || fs.statSync(packPath).size,
    packWords: report.packWords || 0,
    exemplarCount: Array.isArray(profileData.exemplars) ? profileData.exemplars.length : 0,
    kidSafetyIssues: Array.isArray(report.kidSafetyIssues) ? report.kidSafetyIssues.length : 0,
    stats: report.stats || {},
  };
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || "help";
  const asJson = args.includes("--json");

  if (cmd === "help" || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  if (cmd === "status") {
    const dataDir = parseFlag(args, "--data-dir", vp.getDefaultDataDir());
    const status = loadStatus(dataDir);
    if (asJson) return console.log(JSON.stringify(status, null, 2));
    if (!status.exists) {
      console.log(`My Voice Pack not built yet at ${status.dataDir}`);
      console.log('Run: ./scripts/clusterctl voice-pack build');
      return;
    }
    console.log(`My Voice Pack Status (${status.dataDir})`);
    console.log(`  Pack File    : ${status.packPath} (${(status.packBytes / 1024).toFixed(1)} KB, ${status.packWords} words)`);
    console.log(`  Rating       : ${status.rating} (safety issues: ${status.kidSafetyIssues})`);
    console.log(`  Built At     : ${status.builtAt} (via ${status.synthesizedWith})`);
    console.log(`  Exemplars    : ${status.exemplarCount} curated across ${Object.keys(status.stats.byRegister || {}).length} modes`);
    console.log(`  Clean Corpus : ${status.stats.keptPassages || 0} passages (${(status.stats.totalWords || 0).toLocaleString()} words)`);
    return;
  }

  if (cmd === "inspect") {
    const dataDir = parseFlag(args, "--data-dir", vp.getDefaultDataDir());
    const mode = parseFlag(args, "--mode", "");
    const limit = Math.max(1, parseInt(parseFlag(args, "--limit", "8"), 10) || 8);
    const profilePath = path.join(dataDir, "voice-profile.json");
    if (!fs.existsSync(profilePath)) {
      throw new Error(`No voice-profile.json found in ${dataDir}. Run "build" first.`);
    }
    const data = JSON.parse(fs.readFileSync(profilePath, "utf8"));
    let exemplars = Array.isArray(data.exemplars) ? data.exemplars : [];
    if (mode) exemplars = exemplars.filter((e) => e.register === mode);
    exemplars = exemplars.slice(0, limit);

    if (asJson) {
      return console.log(JSON.stringify({ voiceSummary: data.profile.voiceSummary, mode: mode || "all", exemplars }, null, 2));
    }
    console.log("Voice Summary:");
    console.log(`  ${data.profile.voiceSummary}\n`);
    console.log(`Top ${exemplars.length} Exemplars (${mode || "all modes"}):`);
    for (let i = 0; i < exemplars.length; i++) {
      const e = exemplars[i];
      console.log(`  ${i + 1}. [${e.register} | ${e.source}] ${e.text}`);
    }
    return;
  }

  if (cmd === "build") {
    const outDir = parseFlag(args, "--out-dir", vp.getDefaultDataDir());
    const extraPaths = parseAllFlags(args, "--extra");
    const maxExemplars = Math.max(20, parseInt(parseFlag(args, "--max-exemplars", "120"), 10) || 120);
    const backend = parseFlag(args, "--backend", "agy");
    const model = parseFlag(args, "--model", "") || undefined;
    const noLlm = args.includes("--no-llm");
    const localAi = createLocalAiClient();

    const report = await vp.buildVoicePack({
      dataDir: outDir,
      extraPaths,
      maxExemplars,
      backend,
      model,
      noLlm,
      localAi,
    });

    if (asJson) return console.log(JSON.stringify(report, null, 2));
    console.log(`Built My Voice Pack (${report.synthesizedWith}):`);
    console.log(`  Pack File    : ${report.packPath} (${(report.packBytes / 1024).toFixed(1)} KB, ${report.packWords} words)`);
    console.log(`  Profile JSON : ${report.profilePath}`);
    console.log(`  Clean Corpus : ${report.stats.keptPassages} passages (${report.stats.totalWords.toLocaleString()} words)`);
    console.log(`  Filtered Out : ${report.stats.filteredUnsafe} non-toddler-friendly, ${report.stats.filteredNoise} tech noise, ${report.stats.duplicatesRemoved} duplicates`);
    console.log(`  Exemplars    : ${report.exemplarCount}`);
    console.log(`  By Register  : ${JSON.stringify(report.stats.byRegister)}`);
    console.log(`  By Source    : ${JSON.stringify(report.stats.bySource)}`);
    console.log(`  Safety Check : ${report.kidSafetyIssues.length === 0 ? "PASS (0 issues)" : `${report.kidSafetyIssues.length} issue(s) found`}`);
    return;
  }

  if (cmd === "rewrite") {
    const inputPath = args[1] && !args[1].startsWith("--") ? args[1] : "";
    const outputPath = parseFlag(args, "--out", "");
    if (!inputPath || !outputPath) {
      throw new Error("Usage: voice-pack.js rewrite <input-file> --out <output-file> [--mode ...] [--simplify]");
    }
    const mode = parseFlag(args, "--mode", "narrative");
    const simplify = args.includes("--simplify");
    const chapterSpec = parseFlag(args, "--chapters", "");
    const maxChunkWords = Math.max(200, parseInt(parseFlag(args, "--max-words", "1800"), 10) || 1800);
    const packPath = parseFlag(args, "--pack", "");
    const backend = parseFlag(args, "--backend", "agy");
    const model = parseFlag(args, "--model", "") || undefined;
    const force = args.includes("--force");
    const dryRun = args.includes("--dry-run");
    const localAi = createLocalAiClient();

    const report = await vp.rewriteBook({
      inputPath,
      outputPath,
      packPath,
      mode,
      simplify,
      chapterSpec,
      maxChunkWords,
      backend,
      model,
      force,
      dryRun,
      localAi,
      onProgress: asJson
        ? null
        : (ev) => {
            if (ev.phase === "resume") {
              console.log(`  [${ev.index}/${ev.total}] Resumed ${ev.chunkId}`);
            } else {
              console.log(`  [${ev.index}/${ev.total}] Rewrote ${ev.chunkId} (${ev.ok ? "toddler-safe" : "needs review"})`);
            }
          },
    });

    if (asJson) return console.log(JSON.stringify(report, null, 2));
    if (dryRun) {
      console.log(`Dry run: "${report.bookTitle}" — ${report.chaptersTotal} chapter(s), ${report.chunksPlanned} chunk(s), ${report.totalSourceWords} source words`);
      for (const c of report.chunks) {
        console.log(`  - ${c.id}: ${c.chapterTitle} (${c.wordCount} words)`);
      }
      return;
    }
    console.log(`Rewrite complete: ${report.outputPath}`);
    console.log(`  Book         : ${report.bookTitle} (${report.mode}${report.simplify ? ", simplified" : ""})`);
    console.log(`  Chunks       : ${report.rewrittenCount} rewritten, ${report.resumedCount} resumed (${report.retriedForSafety} safety retries)`);
    console.log(`  Words        : ${report.totalSourceWords} in -> ${report.totalOutputWords} out`);
    console.log(`  Safety Check : ${report.totalSafetyIssues === 0 ? "PASS (0 issues)" : `${report.totalSafetyIssues} issue(s)`} | AI-slop hits: ${report.totalSlopHits}`);
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
