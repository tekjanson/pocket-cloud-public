#!/usr/bin/env node
"use strict";

/**
 * Automated Local LLM Playtest Eval + Polish Loop for Pocket Cloud Game Studio.
 *
 * Phases:
 *   1. Deterministic Ground Truth:
 *      - Arch/SteamOS x86_64 gcc -Wall -Wextra -Werror compile + --sim-audit (Chrono-Spark 3D)
 *      - Arch/SteamOS x86_64 gcc -Wall -Wextra -Werror compile (Blink Breaker 2D)
 *      - Node unit tests + audit-repo.js + asset-graph-audit.js
 *   2. 5-Axis Qwen3-30B-A3B Playtest Eval Judge (real telemetry + code slices)
 *   3. Optional --improve spin via scripts/qwen-game-spinner.js:
 *      - Keeps accepted patches ONLY if deterministic gates pass AND afterOverall >= beforeOverall
 *      - Auto-rolls back any regression
 *   4. Appends every run to apps/game-studio/lib/eval-loop-history.json (retains last 30 runs)
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const {
  callQwen,
  extractJsonObject,
  rollbackBackups,
  verifyGame,
  buildMissions,
  buildWebMissionsFromAudit,
  runSpinRound,
} = require("./qwen-game-spinner");

const REPO_ROOT = path.resolve(__dirname, "..");
const LOCK_PATH = "/tmp/pocketcloud-game-eval-loop.lock";
const MAX_HISTORY = 30;

function parseArgs(argv) {
  const opts = {
    game: "both",
    web: false,
    improve: false,
    rounds: 1,
    apply: false,
    deploy: false,
    loop: false,
    intervalSec: 60,
    maxCycles: 1,
    url: process.env.QWEN_URL || "http://127.0.0.1:5201",
    model: process.env.QWEN_MODEL || "qwen3-30b-a3b-q4",
    history: path.join(REPO_ROOT, "apps/game-studio/lib/eval-loop-history.json"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--game" && argv[i + 1]) opts.game = argv[++i];
    else if (a === "--web") opts.web = true;
    else if (a === "--improve") opts.improve = true;
    else if (a === "--rounds" && argv[i + 1]) opts.rounds = Math.max(1, Math.min(6, parseInt(argv[++i], 10) || 1));
    else if (a === "--apply") opts.apply = true;
    else if (a === "--deploy") opts.deploy = true;
    else if (a === "--loop") opts.loop = true;
    else if (a === "--interval" && argv[i + 1]) opts.intervalSec = Math.max(5, Math.min(3600, parseInt(argv[++i], 10) || 60));
    else if (a === "--max-cycles" && argv[i + 1]) opts.maxCycles = Math.max(1, Math.min(100, parseInt(argv[++i], 10) || 1));
    else if (a === "--url" && argv[i + 1]) opts.url = argv[++i].replace(/\/+$/, "");
    else if (a === "--model" && argv[i + 1]) opts.model = argv[++i];
    else if (a === "--history" && argv[i + 1]) opts.history = path.resolve(argv[++i]);
  }
  if (opts.web && (opts.game === "blink-breaker" || opts.game === "both")) {
    opts.game = "blink-breaker-web";
  }
  if (opts.loop && !argv.includes("--max-cycles")) {
    opts.maxCycles = 100;
  }
  return opts;
}

function acquireLock() {
  if (fs.existsSync(LOCK_PATH)) {
    try {
      const pid = parseInt(fs.readFileSync(LOCK_PATH, "utf8").trim(), 10);
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          throw new Error(`Another game-eval-loop is already running (pid ${pid})`);
        } catch (err) {
          if (err.code !== "ESRCH") throw err;
        }
      }
    } catch (err) {
      if (err.message.includes("already running")) throw err;
    }
  }
  fs.writeFileSync(LOCK_PATH, `${process.pid}\n`);
}

function releaseLock() {
  try {
    if (fs.existsSync(LOCK_PATH)) fs.unlinkSync(LOCK_PATH);
  } catch {
    // ignore cleanup error
  }
}

function readSnippet(relFile, marker, before, after) {
  const abs = path.join(REPO_ROOT, relFile);
  const lines = fs.readFileSync(abs, "utf8").split("\n");
  const idx = lines.findIndex((l) => l.includes(marker));
  if (idx < 0) return "";
  const s = Math.max(0, idx - before);
  const e = Math.min(lines.length, idx + after);
  return lines.slice(s, e).join("\n");
}

function runCmd(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: REPO_ROOT, encoding: "utf8", timeout: 120000 });
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: (r.stdout || "").trim(),
    stderr: (r.stderr || "").trim(),
  };
}

function runDeterministicGates(gameFilter) {
  const games = gameFilter === "both" ? ["chrono-spark", "blink-breaker"] : [gameFilter];
  const results = { games: {}, unitTests: null, auditRepo: null, assetAudit: null, allOk: true };

  for (const g of games) {
    const v = verifyGame(g);
    let parsedAudit = null;
    if (g === "chrono-spark" && v.ok && v.detail && v.detail.startsWith("{")) {
      try {
        parsedAudit = JSON.parse(v.detail);
      } catch {
        parsedAudit = null;
      }
    }
    results.games[g] = {
      ok: v.ok,
      detail: v.ok ? v.detail : `${v.step}: ${v.error}`,
      simAudit: parsedAudit,
      styleAudit: v.styleAudit || null,
    };
    if (!v.ok) results.allOk = false;
  }

  const testFiles = [];
  if (games.includes("chrono-spark")) testFiles.push("apps/chrono-spark/test/verify.test.js");
  if (games.includes("blink-breaker") || games.includes("blink-breaker-web")) testFiles.push("apps/blink-breaker/test/verify.test.js");
  testFiles.push("apps/game-studio/test/verify.test.js");

  const ut = runCmd("node", ["--test", ...testFiles]);
  results.unitTests = {
    ok: ut.ok,
    summary: ut.stdout.split("\n").filter((l) => l.includes("pass ") || l.includes("fail ")).join(" | ") || (ut.ok ? "pass" : ut.stderr.slice(0, 180)),
  };
  if (!ut.ok) results.allOk = false;

  const ar = runCmd("node", ["scripts/audit-repo.js"]);
  results.auditRepo = { ok: ar.ok, summary: ar.stdout.split("\n").pop() || (ar.ok ? "ok" : ar.stderr.slice(0, 180)) };
  if (!ar.ok) results.allOk = false;

  const aa = runCmd("node", ["scripts/asset-graph-audit.js"]);
  results.assetAudit = { ok: aa.ok, summary: aa.stdout.split("\n").slice(-2).join(" ").slice(0, 220) || (aa.ok ? "ok" : aa.stderr.slice(0, 180)) };
  if (!aa.ok) results.allOk = false;

  return results;
}

function buildEvalContext(game, detResult) {
  if (game === "chrono-spark") {
    const f = "apps/chrono-spark/pi-native/chrono-spark-pi.c";
    return [
      `GAME: Chrono-Spark 3D (Sky-Platformer Action RPG, Steam Deck native C11+GLES3)`,
      `DETERMINISTIC GATE: ok=${detResult.ok} detail=${detResult.detail}`,
      `SIM-AUDIT TELEMETRY: ${JSON.stringify(detResult.simAudit || {})}`,
      `CONTROLS SLICE:\n${readSnippet(f, "step_game3d(&g, dt, mx", 6, 4)}`,
      `HELP SLICE:\n${readSnippet(f, "static const char *HELP_L[8]", 0, 11)}`,
      `FLIGHT / SKYRING SLICE:\n${readSnippet(f, "SKY-RING x%d!", 16, 6)}`,
      `COMBAT / PLUNGE SLICE:\n${readSnippet(f, "SKY-PLUNGE CRIT!", 22, 6)}`,
      `WAYFINDER HUD SLICE:\n${readSnippet(f, "GOAL: %s (%dm %s)", 18, 12)}`,
    ].join("\n\n");
  }

  if (game === "blink-breaker-web") {
    const appF = "apps/blink-breaker/public/app.js";
    const engF = "apps/blink-breaker/public/game-engine.js";
    const sa = detResult.styleAudit || {};
    return [
      `GAME: Blink the End — Web (Boston, MA 2D Action Roguelite, HTML5 Canvas2D)`,
      `DETERMINISTIC GATE: ok=${detResult.ok} detail=${detResult.detail}`,
      `STYLE AUDIT: score=${sa.styleScore ?? "?"}/100 categories=${JSON.stringify(sa.categoryScores || {})} issues=${JSON.stringify((sa.issues || []).map((i) => ({ id: i.id, severity: i.severity, detail: i.detail })))}`,
      `SWORD SLASH VFX SLICE:\n${readSnippet(appF, "function drawSwordSlashArc(", 0, 26)}`,
      `CAMERA ZOOM SLICE:\n${readSnippet(appF, "CAM_ZOOM = 1.60", 2, 16)}`,
      `MELEE CLEAVE SLICE:\n${readSnippet(engF, "if (g.slashReq && g.slashCd <= 0)", 0, 22)}`,
      `RELAY SEALS & FLOOR DEPTH SLICE:\n${readSnippet(engF, "const sealsTarget =", 0, 18)}`,
    ].join("\n\n");
  }

  const f = "apps/blink-breaker/pi-native/blink-breaker-pi.c";
  return [
    `GAME: Blink Breaker (2D Action Roguelite & Deck Duel, Steam Deck native C11+SDL2)`,
    `DETERMINISTIC GATE: ok=${detResult.ok} detail=${detResult.detail}`,
    `CONTROLS SLICE:\n${readSnippet(f, "int any_blink =", 2, 34)}`,
    `GUIDE SLICE:\n${readSnippet(f, "PH_CONTROLS (ON-DEMAND", 0, 22)}`,
  ].join("\n\n");
}

function clampScore(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

async function judgeGame(game, detResult, opts) {
  const systemPrompt = [
    "You are a tough, honest Steam Deck playtest evaluator judging an indie game from real deterministic telemetry and source slices.",
    "Respond ONLY with a single valid JSON object (no markdown fences, no commentary):",
    "{",
    '  "overallScore": 0,',
    '  "axes": {',
    '    "controlsErgonomics": 0,',
    '    "flyingAndMovement": 0,',
    '    "combatTightness": 0,',
    '    "clarityAndWayfinding": 0,',
    '    "progressionAndLoop": 0,',
    '    "visualStyleAndCraft": 0',
    "  },",
    '  "strengths": ["short point"],',
    '  "topBottlenecks": ["short actionable bottleneck 1", "short actionable bottleneck 2"],',
    '  "recommendedNextPolish": "single concise next edit"',
    "}",
    "Scoring rules:",
    "- overallScore is 0-100 integer; each axis is 1-10 integer.",
    "- Ground every score strictly in the evidence provided. Penalize missing features, compile/test failures, or confusing HUD/controls.",
    "- Keep strengths and topBottlenecks concise (max 3 items each).",
  ].join("\n");

  const userPrompt = buildEvalContext(game, detResult);
  const llm = await callQwen(opts.url, opts.model, [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ], 1000);

  const parsed = extractJsonObject(llm.content);
  const rawAxes = parsed.axes || {};
  const axes = {
    controlsErgonomics: clampScore(rawAxes.controlsErgonomics, 1, 10, 5),
    flyingAndMovement: clampScore(rawAxes.flyingAndMovement, 1, 10, 5),
    combatTightness: clampScore(rawAxes.combatTightness, 1, 10, 5),
    clarityAndWayfinding: clampScore(rawAxes.clarityAndWayfinding, 1, 10, 5),
    progressionAndLoop: clampScore(rawAxes.progressionAndLoop, 1, 10, 5),
    visualStyleAndCraft: clampScore(rawAxes.visualStyleAndCraft, 1, 10, 6),
  };
  const axisAvg = Math.round(((axes.controlsErgonomics + axes.flyingAndMovement + axes.combatTightness + axes.clarityAndWayfinding + axes.progressionAndLoop + axes.visualStyleAndCraft) / 60) * 100);
  const overallScore = clampScore(parsed.overallScore, 0, 100, axisAvg);

  return {
    game,
    overallScore,
    axes,
    strengths: Array.isArray(parsed.strengths) ? parsed.strengths.slice(0, 3).map(String) : [],
    topBottlenecks: Array.isArray(parsed.topBottlenecks) ? parsed.topBottlenecks.slice(0, 3).map(String) : [],
    recommendedNextPolish: String(parsed.recommendedNextPolish || ""),
    tokPerSec: llm.tokPerSec,
    wallMs: llm.wallMs,
  };
}

function loadHistory(historyPath) {
  try {
    if (!fs.existsSync(historyPath)) return [];
    const data = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    return Array.isArray(data) ? data : (Array.isArray(data.runs) ? data.runs : []);
  } catch {
    return [];
  }
}

function saveHistory(historyPath, runs) {
  const trimmed = runs.slice(-MAX_HISTORY);
  fs.mkdirSync(path.dirname(historyPath), { recursive: true });
  fs.writeFileSync(historyPath, JSON.stringify({ updatedAt: new Date().toISOString(), runs: trimmed }, null, 2) + "\n");
}

async function runOneCycle(opts, cycleIdx) {
    const games = opts.game === "both" ? ["chrono-spark", "blink-breaker"] : [opts.game];
    console.log(`[game-eval-loop] Cycle ${cycleIdx + 1}/${opts.maxCycles} — Running deterministic gates for [${games.join(", ")}] + Qwen3-30B eval @ ${opts.url}`);

    const detBefore = runDeterministicGates(opts.game);
    const runRecord = {
      id: `eval-${Date.now()}`,
      timestamp: new Date().toISOString(),
      model: opts.model,
      url: opts.url,
      gameFilter: opts.game,
      cycle: cycleIdx + 1,
      improveRequested: opts.improve,
      applyMode: opts.apply,
      deterministicBefore: detBefore,
      evalBefore: {},
      spins: [],
      evalAfter: {},
      scoreDelta: {},
      acceptedSpins: 0,
      rejectedSpins: 0,
    };

    console.log(`[game-eval-loop] Deterministic gates: allOk=${detBefore.allOk} (tests=${detBefore.unitTests.ok}, audit=${detBefore.auditRepo.ok}, assets=${detBefore.assetAudit.ok})`);

    for (const g of games) {
      try {
        const j = await judgeGame(g, detBefore.games[g], opts);
        runRecord.evalBefore[g] = j;
        console.log(`  [EVAL BEFORE] ${g}: ${j.overallScore}/100 (${j.tokPerSec ?? "?"} tok/s) axes=${JSON.stringify(j.axes)}`);
        if (j.topBottlenecks.length) console.log(`    Bottlenecks: ${j.topBottlenecks.join(" | ")}`);
      } catch (err) {
        runRecord.evalBefore[g] = { game: g, error: err.message, overallScore: null };
        console.log(`  [EVAL BEFORE] ${g} ERROR: ${err.message}`);
      }
    }

    if (opts.improve) {
      const missions = opts.game === "blink-breaker-web"
        ? buildWebMissionsFromAudit(detBefore.games["blink-breaker-web"].styleAudit, runRecord.evalBefore["blink-breaker-web"])
        : buildMissions(opts.game);
      for (let i = 0; i < opts.rounds; i++) {
        const mission = missions[i % missions.length];
        console.log(`\n[game-eval-loop] === Improve Round ${i + 1}/${opts.rounds}: ${mission.title} ===`);
        const beforeScore = runRecord.evalBefore[mission.game] ? runRecord.evalBefore[mission.game].overallScore : null;
        const beforeStyle = detBefore.games[mission.game] && detBefore.games[mission.game].styleAudit
          ? detBefore.games[mission.game].styleAudit.styleScore
          : null;
        const { roundRec, backups } = await runSpinRound(mission, {
          url: opts.url,
          model: opts.model,
          apply: opts.apply,
          keepBackups: opts.apply,
        });
        roundRec.round = i + 1;

        if (roundRec.status === "accepted" && opts.apply) {
          const detAfter = runDeterministicGates(mission.game);
          const afterStyle = detAfter.games[mission.game] && detAfter.games[mission.game].styleAudit
            ? detAfter.games[mission.game].styleAudit.styleScore
            : null;
          if (!detAfter.allOk) {
            rollbackBackups(backups);
            roundRec.status = "rejected";
            roundRec.rejectReason = "post-edit-gate-failed";
            runRecord.rejectedSpins += 1;
            console.log(`  [REGRESSION GATE] Rolled back ${mission.id}: post-edit deterministic gate failed.`);
          } else if (beforeStyle !== null && afterStyle !== null && afterStyle < beforeStyle) {
            rollbackBackups(backups);
            roundRec.status = "rejected";
            roundRec.rejectReason = `style-regression (${beforeStyle} -> ${afterStyle})`;
            runRecord.rejectedSpins += 1;
            console.log(`  [REGRESSION GATE] Rolled back ${mission.id}: style score regressed ${beforeStyle} -> ${afterStyle}`);
          } else {
            try {
              const afterJudge = await judgeGame(mission.game, detAfter.games[mission.game], opts);
              runRecord.evalAfter[mission.game] = afterJudge;
              const delta = beforeScore !== null ? afterJudge.overallScore - beforeScore : 0;
              runRecord.scoreDelta[mission.game] = delta;
              roundRec.afterScore = afterJudge.overallScore;
              roundRec.scoreDelta = delta;
              if (beforeScore !== null && afterJudge.overallScore < beforeScore) {
                rollbackBackups(backups);
                roundRec.status = "rejected";
                roundRec.rejectReason = `score-regression (${beforeScore} -> ${afterJudge.overallScore})`;
                runRecord.rejectedSpins += 1;
                console.log(`  [REGRESSION GATE] Rolled back ${mission.id}: ${beforeScore} -> ${afterJudge.overallScore}`);
              } else {
                runRecord.acceptedSpins += 1;
                console.log(`  [REGRESSION GATE] KEPT ${mission.id}: ${beforeScore ?? "?"} -> ${afterJudge.overallScore} (delta ${delta >= 0 ? "+" : ""}${delta})`);
              }
            } catch (err) {
              // Deterministic gates passed; keep record honest
              runRecord.acceptedSpins += 1;
              roundRec.reEvalError = err.message;
              console.log(`  [REGRESSION GATE] Re-eval failed (${err.message}), kept patch because all deterministic gates passed.`);
            }
          }
        } else if (roundRec.status === "accepted") {
          runRecord.acceptedSpins += 1;
        } else {
          runRecord.rejectedSpins += 1;
        }
        runRecord.spins.push(roundRec);
      }

      if (opts.deploy && opts.game === "blink-breaker-web" && runRecord.acceptedSpins > 0) {
        console.log("[game-eval-loop] Auto-deploying improved blink-breaker to cluster...");
        const dep = runCmd("./scripts/clusterctl", ["apps", "deploy", "blink-breaker"]);
        runRecord.deployed = dep.ok;
        console.log(`[game-eval-loop] Deploy ${dep.ok ? "SUCCEEDED" : "FAILED"}`);
      }
    }

    const history = loadHistory(opts.history);
    history.push(runRecord);
    saveHistory(opts.history, history);
    console.log(`\n[game-eval-loop] Saved run ${runRecord.id} to ${path.relative(REPO_ROOT, opts.history)} (accepted=${runRecord.acceptedSpins}, rejected=${runRecord.rejectedSpins})`);
    return runRecord;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  acquireLock();
  try {
    const health = await fetch(`${opts.url}/health`).then((r) => r.ok).catch(() => false);
    if (!health) {
      console.error(`[game-eval-loop] ERROR: Qwen server unreachable at ${opts.url}`);
      process.exit(1);
    }

    for (let c = 0; c < opts.maxCycles; c++) {
      await runOneCycle(opts, c);
      if (opts.loop && c + 1 < opts.maxCycles) {
        console.log(`[game-eval-loop] Sleeping ${opts.intervalSec}s before next cycle...`);
        await new Promise((r) => setTimeout(r, opts.intervalSec * 1000));
      }
    }
  } finally {
    releaseLock();
  }
}

main().catch((err) => {
  releaseLock();
  console.error("[game-eval-loop] Fatal:", err);
  process.exit(1);
});
