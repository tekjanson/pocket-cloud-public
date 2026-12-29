#!/usr/bin/env node
"use strict";

/**
 * Automated Multi-Archetype Combat Balancing Workforce (Chrono-Spark 3D v15).
 * Compiles chrono-spark-pi.c with -DHEADLESS_BENCH, executes a 240-simulation
 * matrix (4 archetypes x 6 Danger tiers D0..D5 x 10 seeds), scores the curve
 * via apps/chrono-spark/lib/balance-engine.js, and optionally performs bounded
 * coordinate hill-climb optimization on balance-config.json.
 */
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..");
const APP_DIR = path.join(REPO_ROOT, "apps", "chrono-spark");
const SRC_C = path.join(APP_DIR, "pi-native", "chrono-spark-pi.c");
const CFG_PATH = path.join(APP_DIR, "public", "engine3d", "balance-config.json");
const REPORT_PATH = path.join(APP_DIR, "lib", "balance-report.json");
const BIN_PATH = path.join(os.tmpdir(), "chrono-spark-bench");
const TMP_CFG = path.join(os.tmpdir(), "chrono-spark-balance-candidate.json");

const { evaluateBalanceMatrix } = require(path.join(APP_DIR, "lib", "balance-engine.js"));

function parseArgs(argv) {
  const opts = {
    tune: false,
    iterations: 5,
    runsPerCell: 10,
    baseSeed: 20261220,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tune") opts.tune = true;
    else if (a === "--iterations" && argv[i + 1]) opts.iterations = Math.max(1, parseInt(argv[++i], 10) || 5);
    else if (a === "--runs" && argv[i + 1]) opts.runsPerCell = Math.max(2, parseInt(argv[++i], 10) || 10);
    else if (a === "--seed" && argv[i + 1]) opts.baseSeed = parseInt(argv[++i], 10) || opts.baseSeed;
    else if (a === "--quiet") opts.quiet = true;
  }
  return opts;
}

function compileBenchBinary() {
  const stderr = execFileSync(
    "gcc",
    ["-O2", "-std=c11", "-Wall", "-Wextra", "-DHEADLESS_BENCH", SRC_C, "-lm", "-o", BIN_PATH],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  return stderr || "";
}

function runMatrix(configObj, runsPerCell, baseSeed) {
  fs.writeFileSync(TMP_CFG, JSON.stringify(configObj, null, 2));
  const cells = [];
  for (let danger = 0; danger < 6; danger++) {
    for (let archetype = 0; archetype < 4; archetype++) {
      const seed = baseSeed + danger * 1009 + archetype * 313;
      const out = execFileSync(
        BIN_PATH,
        ["--combat-bench", String(seed), String(runsPerCell), String(danger), String(archetype), TMP_CFG],
        { encoding: "utf8" }
      ).trim();
      const parsed = JSON.parse(out);
      cells.push(parsed);
    }
  }
  return evaluateBalanceMatrix(cells, configObj);
}

function cloneJson(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

function r3(v) {
  return Math.round(v * 1000) / 1000;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

const KNOBS = [
  {
    name: "player.baseHp",
    step: 10,
    min: 90,
    max: 220,
    get: (c) => c.player.baseHp,
    set: (c, v) => { c.player.baseHp = Math.round(v); },
  },
  {
    name: "player.blinkDmg",
    step: 4,
    min: 26,
    max: 78,
    get: (c) => c.player.blinkDmg,
    set: (c, v) => { c.player.blinkDmg = Math.round(v); },
  },
  {
    name: "player.slashDmg",
    step: 3,
    min: 16,
    max: 52,
    get: (c) => c.player.slashDmg,
    set: (c, v) => { c.player.slashDmg = Math.round(v); },
  },
  {
    name: "player.emitterDmg",
    step: 2,
    min: 8,
    max: 30,
    get: (c) => c.player.emitterDmg,
    set: (c, v) => { c.player.emitterDmg = Math.round(v); },
  },
  {
    name: "enemies.floor_boss.hp",
    step: 55,
    min: 280,
    max: 980,
    get: (c) => c.enemies.floor_boss.hp,
    set: (c, v) => { c.enemies.floor_boss.hp = Math.round(v); },
  },
  {
    name: "enemies.grand_strategist.hp",
    step: 75,
    min: 520,
    max: 1450,
    get: (c) => c.enemies.grand_strategist.hp,
    set: (c, v) => { c.enemies.grand_strategist.hp = Math.round(v); },
  },
  {
    name: "dangerScale.enemyHpMult[D0]",
    step: 0.09,
    min: 0.70,
    max: 1.55,
    get: (c) => c.dangerScale.enemyHpMult[0],
    set: (c, v) => {
      const slope = Math.max(0.45, c.dangerScale.enemyHpMult[5] - c.dangerScale.enemyHpMult[0]);
      const base = r2(v);
      const top = clamp(base + slope, base + 0.45, 2.85);
      for (let d = 0; d < 6; d++) {
        c.dangerScale.enemyHpMult[d] = r2(base + (top - base) * Math.pow(d / 5, 1.05));
      }
    },
  },
  {
    name: "dangerScale.enemyHpMult[slope]",
    step: 0.14,
    min: 0.35,
    max: 1.9,
    get: (c) => c.dangerScale.enemyHpMult[5] - c.dangerScale.enemyHpMult[0],
    set: (c, v) => {
      const base = c.dangerScale.enemyHpMult[0];
      const top = clamp(base + v, base + 0.35, 2.85);
      for (let d = 0; d < 6; d++) {
        c.dangerScale.enemyHpMult[d] = r2(base + (top - base) * Math.pow(d / 5, 1.05));
      }
    },
  },
  {
    name: "dangerScale.enemyDmgMult[D0]",
    step: 0.08,
    min: 0.68,
    max: 1.48,
    get: (c) => c.dangerScale.enemyDmgMult[0],
    set: (c, v) => {
      const slope = Math.max(0.35, c.dangerScale.enemyDmgMult[5] - c.dangerScale.enemyDmgMult[0]);
      const base = r2(v);
      const top = clamp(base + slope, base + 0.35, 2.45);
      for (let d = 0; d < 6; d++) {
        c.dangerScale.enemyDmgMult[d] = r2(base + (top - base) * Math.pow(d / 5, 1.02));
      }
    },
  },
  {
    name: "dangerScale.enemyDmgMult[slope]",
    step: 0.12,
    min: 0.28,
    max: 1.65,
    get: (c) => c.dangerScale.enemyDmgMult[5] - c.dangerScale.enemyDmgMult[0],
    set: (c, v) => {
      const base = c.dangerScale.enemyDmgMult[0];
      const top = clamp(base + v, base + 0.28, 2.45);
      for (let d = 0; d < 6; d++) {
        c.dangerScale.enemyDmgMult[d] = r2(base + (top - base) * Math.pow(d / 5, 1.02));
      }
    },
  },
  {
    name: "dangerScale.tiltDmg",
    step: 0.14,
    min: -0.6,
    max: 0.8,
    get: (c) => r2(c.dangerScale.enemyDmgMult[0] - (c.dangerScale.enemyDmgMult[5] - 1.5)),
    set: (c, v) => {
      const mid = (c.dangerScale.enemyDmgMult[0] + c.dangerScale.enemyDmgMult[5]) * 0.5;
      const curSlope = c.dangerScale.enemyDmgMult[5] - c.dangerScale.enemyDmgMult[0];
      const nextSlope = clamp(curSlope - v * 0.65, 0.25, 1.5);
      const base = clamp(mid - nextSlope * 0.5, 0.72, 1.45);
      const top = clamp(base + nextSlope, base + 0.25, 2.25);
      for (let d = 0; d < 6; d++) {
        c.dangerScale.enemyDmgMult[d] = r2(base + (top - base) * (d / 5));
      }
    },
  },
  {
    name: "enemies.telegraphSec",
    step: 0.05,
    min: 0.42,
    max: 0.92,
    get: (c) => c.enemies.lamp_knight.telegraphSec,
    set: (c, v) => {
      const delta = r3(v - c.enemies.lamp_knight.telegraphSec);
      for (const k of Object.keys(c.enemies)) {
        c.enemies[k].telegraphSec = r2(clamp(c.enemies[k].telegraphSec + delta, 0.38, 0.98));
      }
    },
  },
];

function formatTable(report) {
  const lines = [];
  lines.push(`Balance Score: ${report.balanceScore.toFixed(1)}/100 (runs=${report.totalRuns}, inBand=${report.bandHits}/6, bossTTK=${report.avgBossTtk}s, spread=${(report.archetypeSpread * 100).toFixed(1)}%, maxHit=${(report.maxSingleHitPctHp * 100).toFixed(1)}%)`);
  lines.push("  Danger | Wins/Runs | WinRate | Target     | BossTTK | MaxHit | Status");
  for (const d of report.byDanger) {
    const band = `${Math.round(d.targetBand[0] * 100)}-${Math.round(d.targetBand[1] * 100)}%`.padEnd(10);
    lines.push(
      `  D${d.danger}     | ${String(d.wins).padStart(2)}/${String(d.runs).padEnd(6)} | ${(d.winRate * 100).toFixed(1).padStart(5)}%  | ${band} | ${String(d.avgBossTtk).padStart(5)}s  | ${(d.maxHitPctHp * 100).toFixed(1).padStart(5)}% | ${d.inBand ? "OK" : "TUNE"}`
    );
  }
  lines.push("  Archetype      | WinRate | BossTTK | Blinks | Execs | Glides");
  for (const a of report.byArchetype) {
    lines.push(
      `  ${a.archetype.padEnd(14)} | ${(a.winRate * 100).toFixed(1).padStart(5)}%  | ${String(a.avgBossTtk).padStart(5)}s  | ${String(a.avgBlinks).padStart(6)} | ${String(a.avgExecs).padStart(5)} | ${String(a.avgGlides).padStart(6)}`
    );
  }
  return lines.join("\n");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const compilerWarnings = compileBenchBinary();
  let bestCfg = JSON.parse(fs.readFileSync(CFG_PATH, "utf8"));
  const initialReport = runMatrix(bestCfg, opts.runsPerCell, opts.baseSeed);
  let bestReport = initialReport;

  const history = [
    {
      iteration: 0,
      acceptedKnob: "baseline",
      balanceScore: initialReport.balanceScore,
      bandHits: initialReport.bandHits,
      avgBossTtk: initialReport.avgBossTtk,
      archetypeSpread: initialReport.archetypeSpread,
      maxSingleHitPctHp: initialReport.maxSingleHitPctHp,
    },
  ];

  if (!opts.quiet) {
    console.log(`[combat-balance] compiled headless bench (warnings=${compilerWarnings.trim() ? "yes" : "0"})`);
    console.log(`[combat-balance] baseline:\n${formatTable(initialReport)}`);
  }

  if (opts.tune) {
    let stepScale = 1.0;
    for (let iter = 1; iter <= opts.iterations; iter++) {
      let bestIterCfg = null;
      let bestIterReport = bestReport;
      let bestIterMove = null;

      for (const knob of KNOBS) {
        const cur = knob.get(bestCfg);
        for (const dir of [-1, 1]) {
          const nextVal = clamp(cur + dir * knob.step * stepScale, knob.min, knob.max);
          if (Math.abs(nextVal - cur) < 1e-6) continue;
          const cand = cloneJson(bestCfg);
          knob.set(cand, nextVal);
          const rep = runMatrix(cand, opts.runsPerCell, opts.baseSeed);
          if (rep.balanceScore > bestIterReport.balanceScore + 0.05) {
            bestIterReport = rep;
            bestIterCfg = cand;
            bestIterMove = `${knob.name}=${typeof nextVal === "number" ? r2(nextVal) : nextVal}`;
          }
        }
      }

      if (bestIterCfg) {
        bestCfg = bestIterCfg;
        bestReport = bestIterReport;
        history.push({
          iteration: iter,
          acceptedKnob: bestIterMove,
          balanceScore: bestReport.balanceScore,
          bandHits: bestReport.bandHits,
          avgBossTtk: bestReport.avgBossTtk,
          archetypeSpread: bestReport.archetypeSpread,
          maxSingleHitPctHp: bestReport.maxSingleHitPctHp,
        });
        if (!opts.quiet) {
          console.log(`[combat-balance] iter ${iter}: ACCEPTED ${bestIterMove} -> ${bestReport.balanceScore.toFixed(1)}/100 (inBand=${bestReport.bandHits}/6, bossTTK=${bestReport.avgBossTtk}s, spread=${(bestReport.archetypeSpread * 100).toFixed(1)}%)`);
        }
      } else {
        stepScale *= 0.6;
        history.push({
          iteration: iter,
          acceptedKnob: `shrink-step(${r2(stepScale)})`,
          balanceScore: bestReport.balanceScore,
          bandHits: bestReport.bandHits,
          avgBossTtk: bestReport.avgBossTtk,
          archetypeSpread: bestReport.archetypeSpread,
          maxSingleHitPctHp: bestReport.maxSingleHitPctHp,
        });
        if (!opts.quiet) {
          console.log(`[combat-balance] iter ${iter}: plateau -> shrinking step to ${r2(stepScale)}`);
        }
      }
    }

    // Re-evaluate final config on a larger validation matrix (same base seed + offset when tuning done)
    fs.writeFileSync(CFG_PATH, `${JSON.stringify(bestCfg, null, 2)}\n`);
  }

  const finalReport = {
    updatedAt: new Date().toISOString(),
    engine: "chrono-spark-3d-headless-bench",
    tuned: opts.tune,
    compilerWarnings: compilerWarnings.trim() ? compilerWarnings.trim().split("\n").length : 0,
    baselineScore: initialReport.balanceScore,
    improvement: r2(bestReport.balanceScore - initialReport.balanceScore),
    configSnapshot: {
      player: bestCfg.player,
      dangerScale: bestCfg.dangerScale,
      floorBossHp: bestCfg.enemies.floor_boss.hp,
      grandStrategistHp: bestCfg.enemies.grand_strategist.hp,
      lampKnightTelegraphSec: bestCfg.enemies.lamp_knight.telegraphSec,
    },
    history,
    ...bestReport,
  };

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(finalReport, null, 2)}\n`);

  if (!opts.quiet) {
    console.log(`\n[combat-balance] final:\n${formatTable(finalReport)}`);
    console.log(`[combat-balance] saved config -> ${path.relative(REPO_ROOT, CFG_PATH)}`);
    console.log(`[combat-balance] saved report -> ${path.relative(REPO_ROOT, REPORT_PATH)}`);
  }

  // Cleanup temp candidate file
  try { fs.unlinkSync(TMP_CFG); } catch {}
}

main();
