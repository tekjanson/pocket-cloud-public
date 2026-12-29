#!/usr/bin/env node
"use strict";

/**
 * Autonomous Local Qwen3-30B-A3B Game Improvement Spinner.
 *
 * Calls a local OpenAI-compatible Qwen endpoint (default http://127.0.0.1:5201)
 * with focused, verbatim code slices from Chrono-Spark 3D and Blink Breaker (2D),
 * applies proposed exact search/replace patches, verifies every round via real
 * SteamOS x86_64 compilation + --sim-audit + Node unit tests + audit-repo.js,
 * retries once with compiler/mismatch stderr on failure, and auto-rolls back
 * anything that fails a gate.
 */

const fs = require("fs");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const ALLOWED_PREFIXES = ["apps/chrono-spark/", "apps/blink-breaker/"];
const DOCKER_IMG = "pocketcloud-steamdeck-builder:latest";

function parseArgs(argv) {
  const opts = {
    url: process.env.QWEN_URL || "http://127.0.0.1:5201",
    model: process.env.QWEN_MODEL || "qwen3-30b-a3b-q4",
    rounds: 3,
    game: "both",
    apply: false,
    deployDeck: false,
    report: path.join(REPO_ROOT, "apps/game-studio/lib/qwen-spin-report.json"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--url" && argv[i + 1]) opts.url = argv[++i].replace(/\/+$/, "");
    else if (a === "--model" && argv[i + 1]) opts.model = argv[++i];
    else if (a === "--rounds" && argv[i + 1]) opts.rounds = Math.max(1, Math.min(12, parseInt(argv[++i], 10) || 3));
    else if (a === "--game" && argv[i + 1]) opts.game = argv[++i];
    else if (a === "--apply") opts.apply = true;
    else if (a === "--deploy-deck") opts.deployDeck = true;
    else if (a === "--report" && argv[i + 1]) opts.report = path.resolve(argv[++i]);
  }
  return opts;
}

function readLines(relFile, start1, end1) {
  const lines = fs.readFileSync(path.join(REPO_ROOT, relFile), "utf8").split("\n");
  return lines.slice(start1 - 1, end1).join("\n");
}

function findLine(relFile, pattern, fallback) {
  const lines = fs.readFileSync(path.join(REPO_ROOT, relFile), "utf8").split("\n");
  const idx = lines.findIndex((l) => l.includes(pattern));
  return idx >= 0 ? idx + 1 : fallback;
}

function buildMissions(gameFilter) {
  const csFile = "apps/chrono-spark/pi-native/chrono-spark-pi.c";
  const bbFile = "apps/blink-breaker/pi-native/blink-breaker-pi.c";

  const missions = [
    {
      id: "cs-flight-hud",
      game: "chrono-spark",
      title: "Chrono-Spark 3D — Live Sky-Ring Streak & Altitude Glide Readout",
      files: [csFile],
      getContext: () => {
        const hudLine = findLine(csFile, "GOAL: %s (%dm %s)", 2720);
        const structLine = findLine(csFile, "skyring_combo_t", 336);
        return [
          `FILE: ${csFile} (Game3D skyring & flight fields, lines ${structLine - 2}-${structLine + 10}):\n${readLines(csFile, structLine - 2, structLine + 10)}`,
          `FILE: ${csFile} (GOAL pill & top-left HUD area, lines ${hudLine - 26}-${hudLine + 16}):\n${readLines(csFile, hudLine - 26, hudLine + 16)}`,
        ].join("\n\n");
      },
      goal: [
        "Playtester loves flying and Sky-Rings in Chrono-Spark 3D and wants crisp, glanceable feedback while airborne.",
        "Add ONE small, tasteful pill right next to the GOAL pill (top-left, y=94*sc, x=586*sc, width ~250*sc, height 28*sc) ONLY when g->gliding || g->skyring_combo > 0 || g->skyring_count > 0:",
        "- Count remaining untaken skyrings (loop i=0..g->skyring_count-1) and show e.g. 'RINGS %d/%d' or when g->skyring_combo > 0 show 'RINGS %d/%d  STREAK x%d!' (or append 'GLIDE' when g->gliding).",
        "- Use ONLY existing hud2d_push_quad, hud2d_push_text, snprintf, ASCII strings, zero extra GL calls, zero overlap with centered banners (which start at y=130*sc and W*0.5f - 310*sc) or the right-hand SP pill (y=14..52*sc).",
        "- Make 1 minimal surgical edit that compiles cleanly under gcc -O2 -std=c11 -Wall -Wextra -Werror.",
      ].join("\n"),
    },
    {
      id: "cs-combat-feedback",
      game: "chrono-spark",
      title: "Chrono-Spark 3D — Crisp Aerial Plunge & Combat Stance Clarity",
      files: [csFile],
      getContext: () => {
        const spLine = findLine(csFile, "SP:%d [TAB]", 2690);
        const qteLine = findLine(csFile, "QTE COUNTER!", 2740);
        return [
          `FILE: ${csFile} (top-right status pill, lines ${spLine - 4}-${spLine + 6}):\n${readLines(csFile, spLine - 4, spLine + 6)}`,
          `FILE: ${csFile} (shrine/qte/banner block, lines ${qteLine - 10}-${qteLine + 14}):\n${readLines(csFile, qteLine - 10, qteLine + 14)}`,
        ].join("\n\n");
      },
      goal: [
        "Make 3D combat states instantly readable in a single glance:",
        "- In the top-right status pill (where it currently says 'COMBAT' or 'IDLE'), show 'AIRBORNE' when !g->grounded, 'COMBAT' when g->combat_stance > 0.5f, else 'EXPLORE' (keep SP:%d [TAB] intact!).",
        "- Or sharpen the QTE counter prompt so players immediately know it is FREE and triggers blink execute.",
        "- Keep 1-2 minimal surgical edits, ASCII-only strings, zero compiler warnings under -Wall -Wextra -Werror.",
      ].join("\n"),
    },
    {
      id: "bb-combat-clarity",
      game: "blink-breaker",
      title: "Blink Breaker (2D) — Controls Guide & Steam Deck Clarity Polish",
      files: [bbFile],
      getContext: () => {
        const ctrlStart = findLine(bbFile, "PH_CONTROLS (ON-DEMAND", 4768);
        return [
          `FILE: ${bbFile} (PH_CONTROLS guide, lines ${ctrlStart}-${ctrlStart + 28}):\n${readLines(bbFile, ctrlStart, ctrlStart + 28)}`,
        ].join("\n\n");
      },
      goal: [
        "Polish the bottom footer hint of PH_CONTROLS so Steam Deck players see exact handheld buttons ('Press [View], [B], or [A] to Close') instead of ambiguous desktop/old labels, and verify concise wording in KEYS/DESC.",
        "Keep 1-2 tiny surgical edits, ASCII-only strings, zero warnings under gcc -O2 -std=c11 -Wall -Wextra -Werror.",
      ].join("\n"),
    },
  ];

  return missions.filter((m) => gameFilter === "both" || m.game === gameFilter);
}

function extractJsonObject(text) {
  let clean = String(text || "").trim();
  clean = clean.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fence = clean.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) clean = fence[1].trim();
  try {
    return JSON.parse(clean);
  } catch {
    const start = clean.indexOf("{");
    const end = clean.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(clean.slice(start, end + 1));
    }
    throw new Error(`Could not parse JSON from model output: ${clean.slice(0, 260)}`);
  }
}

async function callQwen(url, model, messages, maxTokens = 2400) {
  const t0 = Date.now();
  const res = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.3,
      max_tokens: maxTokens,
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  const wallMs = Date.now() - t0;
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} from ${url}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  const msg = data.choices && data.choices[0] && data.choices[0].message;
  const content = (msg && msg.content) || "";
  const usage = data.usage || {};
  const genTok = usage.completion_tokens || 0;
  const tokPerSec = wallMs > 0 && genTok > 0 ? Number((genTok / (wallMs / 1000)).toFixed(2)) : null;
  return { content, wallMs, usage, tokPerSec };
}

function findTrimmedBlockMatch(orig, search) {
  const origLines = orig.split("\n");
  const searchLines = search.split("\n");
  // Trim trailing empty line if model appended one
  while (searchLines.length > 1 && searchLines[searchLines.length - 1].trim() === "") searchLines.pop();
  if (searchLines.length === 0) return { count: 0 };
  const targetTrim = searchLines.map((l) => l.trim());
  const matches = [];
  for (let i = 0; i <= origLines.length - searchLines.length; i++) {
    let ok = true;
    for (let j = 0; j < searchLines.length; j++) {
      if (origLines[i + j].trim() !== targetTrim[j]) { ok = false; break; }
    }
    if (ok) matches.push(i);
  }
  if (matches.length !== 1) return { count: matches.length };
  return { count: 1, startLine: matches[0], lineCount: searchLines.length, origLines };
}

function applyEdits(edits) {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, error: "Model returned zero edits.", touched: [] };
  }
  const backups = new Map();
  const touched = [];
  try {
    for (let i = 0; i < edits.length; i++) {
      const ed = edits[i];
      if (!ed || !ed.file || typeof ed.search !== "string" || typeof ed.replace !== "string") {
        throw new Error(`Edit #${i + 1} missing required file/search/replace fields.`);
      }
      const rel = ed.file.replace(/^\.?\//, "").replace(/\\/g, "/");
      if (!ALLOWED_PREFIXES.some((p) => rel.startsWith(p))) {
        throw new Error(`Edit #${i + 1} refused outside allowed dirs: ${rel}`);
      }
      const abs = path.join(REPO_ROOT, rel);
      if (!fs.existsSync(abs)) {
        throw new Error(`Edit #${i + 1} target file does not exist: ${rel}`);
      }
      const orig = fs.readFileSync(abs, "utf8");
      if (!backups.has(abs)) backups.set(abs, orig);
      const count = orig.split(ed.search).length - 1;
      let matchMode = "exact";
      let updated = null;
      if (count === 1) {
        updated = orig.replace(ed.search, ed.replace);
      } else if (count === 0) {
        const fb = findTrimmedBlockMatch(orig, ed.search);
        if (fb.count === 1) {
          matchMode = "line-trimmed";
          const before = fb.origLines.slice(0, fb.startLine);
          const after = fb.origLines.slice(fb.startLine + fb.lineCount);
          const replLines = ed.replace.split("\n");
          updated = [...before, ...replLines, ...after].join("\n");
        } else if (fb.count > 1) {
          throw new Error(`Edit #${i + 1} ('${ed.title || "untitled"}') whitespace-trimmed fallback matched ${fb.count} times in ${rel} (must be unique).`);
        } else {
          throw new Error(`Edit #${i + 1} ('${ed.title || "untitled"}') search snippet not found in ${rel} (exact or trimmed).`);
        }
      } else {
        throw new Error(`Edit #${i + 1} ('${ed.title || "untitled"}') search snippet matched ${count} times in ${rel} (must be unique).`);
      }
      fs.writeFileSync(abs, updated);
      touched.push({ file: rel, title: ed.title || "edit", why: ed.why || "", matchMode });
    }
    return { ok: true, backups, touched };
  } catch (err) {
    for (const [abs, orig] of backups.entries()) fs.writeFileSync(abs, orig);
    return { ok: false, error: err.message, touched: [] };
  }
}

function rollbackBackups(backups) {
  if (!backups) return;
  for (const [abs, orig] of backups.entries()) fs.writeFileSync(abs, orig);
}

function buildWebMissionsFromAudit(styleAudit, judgeResult) {
  const issues = (styleAudit && Array.isArray(styleAudit.issues)) ? styleAudit.issues.filter((i) => i.id !== "cluster-deploy-sync") : [];
  if (issues.length > 0) {
    return issues.slice(0, 4).map((iss) => {
      const rel = iss.file || "apps/blink-breaker/public/app.js";
      const marker = iss.marker || "g.slashT > 0";
      return {
        id: `bb-web-${iss.id}`,
        game: "blink-breaker-web",
        target: "web",
        title: `Blink the End (Web) — Fix ${iss.id}: ${iss.title}`,
        files: [rel],
        getContext: () => {
          const line = findLine(rel, marker, 1);
          const total = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").split("\n").length;
          const s = Math.max(1, line - 18);
          const e = Math.min(total, line + 36);
          return `FILE: ${rel} (lines ${s}-${e}):\n${readLines(rel, s, e)}`;
        },
        goal: [
          `Detected issue (${iss.severity}): ${iss.detail}`,
          `FIX REQUIRED: ${iss.fixHint}`,
          "Keep edits minimal, WebView 74 safe (NO optional chaining ?. and NO nullish coalescing ??), zero inline style= attributes, zero regressions to existing tests or balance.",
        ].join("\n"),
      };
    });
  }

  const nextHint = (judgeResult && judgeResult.recommendedNextPolish) || "Polish combat feel, visual telegraph clarity, or directional VFX contrast in drawSwordSlashArc without changing balance or breaking tests.";
  const targetFile = /slash|zoom|hud|vfx|arc|ring|glow|color|banner|chip/i.test(nextHint)
    ? "apps/blink-breaker/public/app.js"
    : "apps/blink-breaker/public/app.js";
  return [
    {
      id: "bb-web-polish-slash",
      game: "blink-breaker-web",
      target: "web",
      title: "Blink the End (Web) — Autonomous Visual & Style Polish",
      files: [targetFile],
      getContext: () => {
        const line = findLine(targetFile, "function drawSwordSlashArc(", 1070);
        const total = fs.readFileSync(path.join(REPO_ROOT, targetFile), "utf8").split("\n").length;
        const s = Math.max(1, line - 4);
        const e = Math.min(total, line + 62);
        return `FILE: ${targetFile} (lines ${s}-${e}):\n${readLines(targetFile, s, e)}`;
      },
      goal: [
        `Evaluator recommendation: ${nextHint}`,
        "Apply 1 tiny surgical visual/style polish edit keeping the tapered directional sword crescent (NO 360° drawRingOn on slash), CAM_ZOOM=1.60, WebView 74 safe JS (no ?. or ??), and zero inline style=.",
      ].join("\n"),
    },
  ];
}

function verifyGame(game) {
  if (game === "blink-breaker-web") {
    const styleMod = require(path.join(REPO_ROOT, "apps/blink-breaker/lib/style-audit.js"));
    const styleRep = styleMod.runStyleAudit({ skipDeployCheck: true, skipBalanceSim: true });
    if (!styleRep.ok) {
      return {
        ok: false,
        step: "style-audit(blink-breaker-web)",
        error: `styleScore=${styleRep.styleScore}/100 issues=${styleRep.issues.map((i) => `${i.id}: ${i.detail}`).join(" | ")}`,
        styleAudit: styleRep,
      };
    }
    const ut = spawnSync("node", ["--test", "apps/blink-breaker/test/verify.test.js"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120000 });
    if (ut.status !== 0) {
      return { ok: false, step: "unit-tests(blink-breaker-web)", error: ((ut.stdout || "") + "\n" + (ut.stderr || "")).trim().slice(-1400), styleAudit: styleRep };
    }
    const ar = spawnSync("node", ["scripts/audit-repo.js"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120000 });
    if (ar.status !== 0) {
      return { ok: false, step: "audit-repo", error: ((ar.stdout || "") + "\n" + (ar.stderr || "")).trim().slice(-1000), styleAudit: styleRep };
    }
    const ia = spawnSync("node", ["scripts/interaction-audit.js"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120000 });
    if (ia.status !== 0) {
      return { ok: false, step: "interaction-audit", error: ((ia.stdout || "") + "\n" + (ia.stderr || "")).trim().slice(-1000), styleAudit: styleRep };
    }
    const sm = spawnSync("node", ["scripts/ui-smoke.mjs", "--filter", "blink-breaker"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120000 });
    if (sm.status !== 0) {
      return { ok: false, step: "ui-smoke(blink-breaker)", error: ((sm.stdout || "") + "\n" + (sm.stderr || "")).trim().slice(-1000), styleAudit: styleRep };
    }
    return {
      ok: true,
      detail: `style=${styleRep.styleScore}/100 tests=pass audit=0 ui-smoke=pass`,
      styleAudit: styleRep,
    };
  }

  if (game === "chrono-spark") {
    const r = spawnSync(
      "docker",
      [
        "run", "--rm",
        "-v", `${path.join(REPO_ROOT, "apps/chrono-spark/pi-native")}:/src:ro`,
        "-v", `${path.join(REPO_ROOT, "apps/chrono-spark/public/engine3d/balance-config.json")}:/tmp/balance-config.json:ro`,
        DOCKER_IMG, "bash", "-euo", "pipefail", "-c",
        "cp /src/chrono-spark-pi.c /src/ui-font-metrics.h /tmp/ && cd /tmp && gcc -O2 -std=c11 -Wall -Wextra -Werror -DUSE_PULSE_SIMPLE chrono-spark-pi.c $(pkg-config --cflags --libs sdl2 glesv2 egl libpulse-simple) -lpng -ljpeg -lm -o /tmp/test-cs && ./test-cs --sim-audit",
      ],
      { encoding: "utf8", timeout: 120000 }
    );
    if (r.status !== 0) {
      return { ok: false, step: "compile+sim-audit(chrono-spark)", error: ((r.stderr || "") + "\n" + (r.stdout || "")).trim().slice(0, 1400) };
    }
    const auditLine = (r.stdout || "").trim().split("\n").pop() || "";
    if (!auditLine.includes('"ok":true')) {
      return { ok: false, step: "sim-audit", error: `sim-audit failed: ${auditLine}` };
    }
    return { ok: true, detail: auditLine };
  }

  const r = spawnSync(
    "docker",
    [
      "run", "--rm",
      "-v", `${path.join(REPO_ROOT, "apps/blink-breaker/pi-native")}:/src:ro`,
      DOCKER_IMG, "bash", "-euo", "pipefail", "-c",
      "cp /src/blink-breaker-pi.c /src/ui-font-metrics.h /tmp/ && cd /tmp && gcc -O2 -std=c11 -Wall -Wextra -Werror blink-breaker-pi.c $(pkg-config --cflags --libs sdl2) -lpng -ljpeg -lm -o /tmp/test-bb",
    ],
    { encoding: "utf8", timeout: 120000 }
  );
  if (r.status !== 0) {
    return { ok: false, step: "compile(blink-breaker)", error: ((r.stderr || "") + "\n" + (r.stdout || "")).trim().slice(0, 1400) };
  }
  return { ok: true, detail: "compiled cleanly (Arch/SteamOS x86_64)" };
}

async function runSpinRound(mission, opts = {}) {
  const url = opts.url || process.env.QWEN_URL || "http://127.0.0.1:5201";
  const model = opts.model || process.env.QWEN_MODEL || "qwen3-30b-a3b-q4";
  const apply = Boolean(opts.apply);
  const keepBackups = Boolean(opts.keepBackups);
  const contextText = mission.getContext();
  const isWeb = mission.target === "web" || mission.game === "blink-breaker-web";
  const systemPrompt = isWeb
    ? [
      "You are a senior HTML5 Canvas2D + vanilla JavaScript game developer polishing Blink the End.",
      "Respond ONLY with a single valid JSON object (no markdown prose outside JSON, no comments):",
      '{ "diagnosis": "...", "summary": "...", "edits": [ { "title": "...", "why": "...", "file": "apps/blink-breaker/...", "search": "EXACT verbatim substring from slice", "replace": "replacement JS code" } ] }',
      "Rules:",
      "- Every search string MUST match the provided code slice EXACTLY (character-for-character, including indentation).",
      "- Keep edits small, surgical, WebView 74 safe (NO optional chaining ?. and NO nullish coalescing ??), and ZERO inline style= attributes.",
      "- Preserve directional sword slash crescent (no 360° drawRingOn on slash), CAM_ZOOM=1.60, and boss-gated progression.",
      "- Return 1 to 2 clean edits max.",
    ].join("\n")
    : [
      "You are a senior C11 + SDL2 game developer improving real playable indie games on Steam Deck.",
      "Respond ONLY with a single valid JSON object (no markdown prose outside JSON, no comments):",
      '{ "diagnosis": "...", "summary": "...", "edits": [ { "title": "...", "why": "...", "file": "apps/...", "search": "EXACT verbatim substring from slice", "replace": "replacement C code" } ] }',
      "Rules:",
      "- Every search string MUST match the provided code slice EXACTLY (character-for-character, including indentation).",
      "- Keep edits small, surgical, warning-free under gcc -O2 -std=c11 -Wall -Wextra -Werror, and ASCII-only inside C string literals.",
      "- Do NOT invent helper functions or variables that do not exist in the slice.",
      "- Return 1 to 2 clean edits max.",
    ].join("\n");

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: `MISSION: ${mission.title}\n\nGOALS:\n${mission.goal}\n\nCODE SLICES:\n${contextText}` },
  ];

  const roundRec = {
    missionId: mission.id,
    game: mission.game,
    title: mission.title,
    attempts: [],
    status: "failed",
    diagnosis: "",
    summary: "",
    edits: [],
  };

  let acceptedBackups = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let llmRes = null;
    try {
      llmRes = await callQwen(url, model, messages, 2400);
    } catch (err) {
      roundRec.attempts.push({ attempt, error: err.message });
      console.log(`  [attempt ${attempt}] LLM error: ${err.message}`);
      break;
    }
    console.log(`  [attempt ${attempt}] Qwen responded in ${(llmRes.wallMs / 1000).toFixed(1)}s (${llmRes.usage.completion_tokens || 0} tok, ${llmRes.tokPerSec ?? "?"} tok/s)`);

    let parsed = null;
    try {
      parsed = extractJsonObject(llmRes.content);
    } catch (err) {
      roundRec.attempts.push({ attempt, wallMs: llmRes.wallMs, tokPerSec: llmRes.tokPerSec, error: err.message });
      console.log(`  [attempt ${attempt}] JSON parse error: ${err.message}`);
      messages.push({ role: "assistant", content: llmRes.content.slice(0, 1500) });
      messages.push({ role: "user", content: `That was not valid JSON (${err.message}). Return ONLY the raw JSON object with diagnosis, summary, and edits.` });
      continue;
    }

    const applied = applyEdits(parsed.edits);
    if (!applied.ok) {
      roundRec.attempts.push({ attempt, wallMs: llmRes.wallMs, tokPerSec: llmRes.tokPerSec, error: applied.error });
      console.log(`  [attempt ${attempt}] Patch match failed: ${applied.error}`);
      messages.push({ role: "assistant", content: JSON.stringify(parsed).slice(0, 2000) });
      messages.push({ role: "user", content: `Patch failed to apply: ${applied.error}\nFix the exact verbatim search string from the provided CODE SLICES and return ONLY corrected JSON.` });
      continue;
    }

    const ver = verifyGame(mission.game);
    if (!ver.ok) {
      rollbackBackups(applied.backups);
      roundRec.attempts.push({ attempt, wallMs: llmRes.wallMs, tokPerSec: llmRes.tokPerSec, error: `${ver.step}: ${ver.error}` });
      console.log(`  [attempt ${attempt}] Verification FAILED (${ver.step}), rolled back:\n    ${ver.error.split("\n").slice(0, 4).join("\n    ")}`);
      messages.push({ role: "assistant", content: JSON.stringify(parsed).slice(0, 2000) });
      messages.push({ role: "user", content: `Your patch compiled/tested and FAILED at ${ver.step} with:\n${ver.error}\nFix the bug and return ONLY corrected JSON.` });
      continue;
    }

    roundRec.status = "accepted";
    roundRec.diagnosis = parsed.diagnosis || "";
    roundRec.summary = parsed.summary || "";
    roundRec.edits = applied.touched;
    roundRec.verifyDetail = ver.detail;
    roundRec.attempts.push({ attempt, wallMs: llmRes.wallMs, tokPerSec: llmRes.tokPerSec, completionTokens: llmRes.usage.completion_tokens || 0, ok: true });

    console.log(`  [attempt ${attempt}] ACCEPTED! (${applied.touched.length} edit(s)) — ${roundRec.summary}`);
    console.log(`    Diagnosis: ${roundRec.diagnosis.slice(0, 220)}`);
    console.log(`    Verify: ${ver.detail}`);

    if (!apply) {
      rollbackBackups(applied.backups);
      roundRec.note = "dry-run (rolled back)";
    } else if (keepBackups) {
      acceptedBackups = applied.backups;
    }
    break;
  }

  return { roundRec, backups: acceptedBackups };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const health = await fetch(`${opts.url}/health`).then((r) => r.ok).catch(() => false);
  if (!health) {
    console.error(`[qwen-spinner] ERROR: Qwen server unreachable at ${opts.url}`);
    process.exit(1);
  }
  const missions = buildMissions(opts.game);
  const report = {
    startedAt: new Date().toISOString(),
    url: opts.url,
    model: opts.model,
    applyMode: opts.apply,
    roundsRequested: opts.rounds,
    rounds: [],
    acceptedCount: 0,
    totalEditsAccepted: 0,
  };

  console.log(`[qwen-spinner] Starting ${opts.rounds} round(s) on ${opts.model} @ ${opts.url} (apply=${opts.apply})`);

  for (let rIdx = 0; rIdx < opts.rounds; rIdx++) {
    const mission = missions[rIdx % missions.length];
    console.log(`\n=== Round ${rIdx + 1}/${opts.rounds}: ${mission.title} ===`);
    const { roundRec } = await runSpinRound(mission, { url: opts.url, model: opts.model, apply: opts.apply });
    roundRec.round = rIdx + 1;
    if (roundRec.status === "accepted") {
      report.acceptedCount += 1;
      report.totalEditsAccepted += roundRec.edits.length;
    }
    report.rounds.push(roundRec);
    fs.mkdirSync(path.dirname(opts.report), { recursive: true });
    fs.writeFileSync(opts.report, JSON.stringify(report, null, 2) + "\n");
  }

  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(opts.report, JSON.stringify(report, null, 2) + "\n");
  console.log(`\n[qwen-spinner] Finished: ${report.acceptedCount}/${report.rounds.length} rounds accepted (${report.totalEditsAccepted} edits). Report: ${path.relative(REPO_ROOT, opts.report)}`);

  if (opts.apply && opts.deployDeck && report.acceptedCount > 0) {
    console.log("[qwen-spinner] Deploying improved builds to Steam Deck...");
    execFileSync(path.join(REPO_ROOT, "scripts/game-studio-steamdeck.sh"), ["deploy", "all"], { stdio: "inherit" });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[qwen-spinner] Fatal:", err);
    process.exit(1);
  });
}

module.exports = { callQwen, extractJsonObject, applyEdits, rollbackBackups, verifyGame, buildMissions, buildWebMissionsFromAudit, runSpinRound };
