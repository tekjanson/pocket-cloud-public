#!/usr/bin/env node
/**
 * Pocket Cloud Animation Vault Quality Ranker & Worst-First Remediation Queue.
 *
 * Scans ~/.cluster/data/cel-sheets/ for compiled cel packs, grades every pack with
 * shared/cel-sheet/grade-animation-quality.py, optionally critiques the bottom N
 * animated packs with Gemini vision, persists the worst->best leaderboard to
 * ~/.cluster/data/cel-sheets/animation-quality-ranking.json, and exposes --next
 * for the worst-first repair loop (fix #1 until score > #2, then switch to new #1).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { syncRankingToWaymark } from "./sync-ranking-waymark.mjs";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const GRADER_PY = path.join(REPO_ROOT, "shared", "cel-sheet", "grade-animation-quality.py");
const CEL_ROOT = path.join(os.homedir(), ".cluster", "data", "cel-sheets");
const RANKING_PATH = path.join(CEL_ROOT, "animation-quality-ranking.json");
const HISTORY_PATH = path.join(CEL_ROOT, "animation-quality-history.json");
const WAYMARK_MATRIX_PATH = path.join(CEL_ROOT, "animation-ranking-waymark-rows.json");
const VEO_CONFIG_PATH = path.join(os.homedir(), ".cluster", "data", "video-studio", ".veo-config.json");
const VISION_MODEL = "gemini-flash-latest";

function parseArgs(argv) {
  const out = { writeMeta: false, exportWaymarkMatrix: false, syncWaymark: false, visionBottom: 0, visionAll: false, next: false, kind: "all", json: false, concurrency: 6 };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--write-meta") out.writeMeta = true;
    else if (a === "--export-waymark-matrix") out.exportWaymarkMatrix = true;
    else if (a === "--sync-waymark") { out.syncWaymark = true; out.exportWaymarkMatrix = true; }
    else if (a === "--vision-all") out.visionAll = true;
    else if (a === "--next") out.next = true;
    else if (a === "--json") out.json = true;
    else if (a === "--vision-bottom" && argv[i + 1]) out.visionBottom = Math.max(0, Number(argv[++i]) || 0);
    else if (a === "--kind" && argv[i + 1]) out.kind = String(argv[++i]).toLowerCase();
    else if (a === "--concurrency" && argv[i + 1]) out.concurrency = Math.max(1, Math.min(8, Number(argv[++i]) || 6));
  }
  return out;
}

function loadGeminiApiKey() {
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
    return process.env.GEMINI_API_KEY.trim();
  }
  try {
    if (fs.existsSync(VEO_CONFIG_PATH)) {
      const cfg = JSON.parse(fs.readFileSync(VEO_CONFIG_PATH, "utf8"));
      if (cfg && typeof cfg.apiKey === "string" && cfg.apiKey.trim()) {
        return cfg.apiKey.trim();
      }
    }
  } catch {}
  return "";
}

function letterGrade(score) {
  if (score >= 92) return "S";
  if (score >= 84) return "A";
  if (score >= 74) return "B";
  if (score >= 62) return "C";
  if (score >= 50) return "D";
  return "F";
}

function findManifests() {
  const out = [];
  if (!fs.existsSync(CEL_ROOT)) return out;
  for (const id of fs.readdirSync(CEL_ROOT).sort()) {
    const dir = path.join(CEL_ROOT, id);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch { continue; }
    const mp = path.join(dir, `${id}-cel12.json`);
    if (fs.existsSync(mp)) out.push({ id, dir, manifestPath: mp });
  }
  return out;
}

async function runGrader(item) {
  const { stdout } = await execFileAsync("python3", [GRADER_PY, item.manifestPath, "--json"], {
    maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim());
}

async function compressQaForVision(qaPath) {
  const stat = fs.statSync(qaPath);
  if (stat.size <= 1_400_000) {
    return { mimeType: "image/png", data: fs.readFileSync(qaPath).toString("base64") };
  }
  const { stdout } = await execFileAsync("python3", ["-c", `
import base64, io, sys
from PIL import Image
im = Image.open(sys.argv[1]).convert("RGB")
if max(im.size) > 1280:
    sc = 1280.0 / max(im.size)
    im = im.resize((max(1, int(im.width * sc)), max(1, int(im.height * sc))), Image.Resampling.LANCZOS)
buf = io.BytesIO()
im.save(buf, format="JPEG", quality=82)
sys.stdout.write(base64.b64encode(buf.getvalue()).decode("ascii"))
`, qaPath], { maxBuffer: 12 * 1024 * 1024 });
  return { mimeType: "image/jpeg", data: stdout.trim() };
}

async function runVisionCritique(apiKey, entry) {
  const qaPath = path.join(CEL_ROOT, entry.id, `${entry.id}-cel12-qa.png`);
  if (!fs.existsSync(qaPath)) return null;
  let inline;
  try { inline = await compressQaForVision(qaPath); } catch (e) {
    console.warn(`[vision-fail] ${entry.id}: encode failed`);
    return null;
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${VISION_MODEL}:generateContent`;
  const prompt = [
    `You are a brutal senior 2D game animation director inspecting the sprite contact sheet for "${entry.label}" (${entry.family}, id: ${entry.id}).`,
    `Automated checks flagged: ${entry.defects.join(", ") || "none"} (worst clip: ${entry.worstClip || "n/a"}, base ${entry.baseScore85}/85).`,
    "Look closely for: weird/uncanny anatomy, stiff rocking-horse whole-body tilting with frozen legs, thick ugly white sticker halo outlines, duplicate ghosts, clipped borders, identical walk/run frames, blurry low-res art, or unnatural locomotion.",
    "Score anatomyScore (0-10: 0 = broken/uncanny/terrible halo, 10 = cohesive clean studio art) and motionScore (0-10: 0 = stiff rocking/gliding puppet, 10 = fluid believable biomechanics).",
    'Respond ONLY with valid JSON: {"anatomyScore": 0-10, "motionScore": 0-10, "critique": "<1 crisp honest sentence>", "fix": "<1 actionable fix>"}',
  ].join(" ");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ inlineData: inline }, { text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
        }),
        signal: AbortSignal.timeout(45000),
      });
      if (!resp.ok) {
        if ((resp.status === 429 || resp.status === 503 || resp.status === 500) && attempt === 0) {
          await new Promise((r) => setTimeout(r, 3500));
          continue;
        }
        console.warn(`[vision-fail] ${entry.id}: HTTP ${resp.status}`);
        return null;
      }
      const data = await resp.json();
      const txt = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts
        ? data.candidates[0].content.parts.map((p) => p.text || "").join("")
        : "";
      if (!txt) { console.warn(`[vision-fail] ${entry.id}: empty text`); return null; }
      const cleaned = txt.replace(/^```json\s*|\s*```$/g, "").trim();
      const parsed = JSON.parse(cleaned);
      const anatomyScore = Math.max(0, Math.min(10, Math.round(Number(parsed.anatomyScore) || 0)));
      const motionScore = Math.max(0, Math.min(10, Math.round(Number(parsed.motionScore) || 0)));
      return {
        anatomyScore,
        motionScore,
        visionTotal: anatomyScore + motionScore,
        critique: String(parsed.critique || "").slice(0, 240),
        fix: String(parsed.fix || "").slice(0, 220),
      };
    } catch (err) {
      if (attempt === 0) { await new Promise((r) => setTimeout(r, 2500)); continue; }
      console.warn(`[vision-fail] ${entry.id}: ${String(err && err.message || err).slice(0, 90)}`);
      return null;
    }
  }
  return null;
}

function writePackMeta(entry, gradedAt) {
  const mp = path.join(CEL_ROOT, entry.id, `${entry.id}-cel12.json`);
  if (!fs.existsSync(mp)) return;
  const meta = JSON.parse(fs.readFileSync(mp, "utf8"));
  meta.qualityScore = entry.overallScore;
  meta.qualityGrade = entry.grade;
  meta.qualityWorstClip = entry.worstClip || null;
  meta.qualityDefects = entry.defects || [];
  meta.qualityRemediation = entry.recommendedStrategy || null;
  meta.qualityGradedAt = gradedAt;
  if (typeof entry.visionScore === "number") meta.qualityVisionScore = entry.visionScore;
  if (entry.visionCritique) meta.qualityVisionCritique = entry.visionCritique;
  fs.writeFileSync(mp, JSON.stringify(meta, null, 2));
}

function printNext(animated) {
  if (!animated.length) {
    console.log("No animated packs graded.");
    return;
  }
  const worst = animated[0];
  const second = animated[1] || null;
  const targetScore = second ? Math.min(100, second.overallScore + 1) : 85;
  console.log("=== WORST-FIRST NEXT TARGET ===");
  console.log(`#1 WORST : ${worst.id} (${worst.label}) [${worst.family}] — ${worst.overallScore}/100 (${worst.grade})`);
  console.log(`CLIP     : ${worst.worstClip || "n/a"}`);
  console.log(`DEFECTS  : ${(worst.defects || []).join(", ") || "none"}`);
  console.log(`STRATEGY : ${worst.recommendedStrategy}`);
  if (worst.visionCritique) console.log(`VISION   : ${worst.visionCritique}`);
  if (worst.visionFix) console.log(`FIX      : ${worst.visionFix}`);
  if (second) {
    console.log(`#2 NEXT  : ${second.id} — ${second.overallScore}/100 (${second.grade})`);
    console.log(`EXIT BAR : Raise ${worst.id} to >= ${targetScore}/100 (beats #2), then switch to ${second.id}.`);
  }
}

function loadHistory() {
  try {
    if (fs.existsSync(HISTORY_PATH)) return JSON.parse(fs.readFileSync(HISTORY_PATH, "utf8"));
  } catch {}
  return {};
}

function buildWaymarkMatrix(animated, staticProps, vfxAndTiles, history, gradedAt) {
  const rows = [["Goal", "Progress", "Target", "Started", "Notes"]];
  const dateTag = gradedAt.slice(0, 10);
  const all = [
    ...animated.map((e, i) => ({ e, rank: i + 1, section: "animated" })),
    ...staticProps.map((e, i) => ({ e, rank: animated.length + i + 1, section: "static-prop" })),
    ...vfxAndTiles.map((e, i) => ({ e, rank: animated.length + staticProps.length + i + 1, section: "vfx-tile" })),
  ];
  for (const { e, rank, section } of all) {
    const prev = history[e.id];
    const baseline = prev && typeof prev.baselineScore === "number" ? prev.baselineScore : e.overallScore;
    const lastScore = prev && typeof prev.lastScore === "number" ? prev.lastScore : e.overallScore;
    const delta = e.overallScore - baseline;
    const deltaStr = delta === 0 ? `${baseline}` : `${baseline} -> ${e.overallScore} (${delta > 0 ? "+" : ""}${delta})`;
    const statusLabel = section !== "animated"
      ? `${section} · ${e.worstClip || "static"}`
      : delta > 0
        ? `Improved (+${delta}) · ${dateTag}`
        : (e.overallScore < 74 ? `Worst #${rank} · ${e.worstClip || "clip"}` : (e.overallScore < 92 ? `Queued · ${e.worstClip || "clip"}` : `Polished · ${e.grade}`));
    const p = e.pillars || {};
    const pillarTxt = section === "animated"
      ? `Loco ${p.locomotion ?? "-"}/25 · Smooth ${p.smoothness ?? "-"}/15 · Frame ${p.framing ?? "-"}/15 · Ground ${p.grounding ?? "-"}/15 · Style ${p.styleIntegrity ?? "-"}/15`
      : `Frame ${p.framing ?? "-"}/15 · Style ${p.styleIntegrity ?? "-"}/15`;
    const vStr = typeof e.visionScore === "number" ? `Vision: ${e.visionScore}/20${e.visionCritique ? ` (${e.visionCritique})` : ""}` : "";
    const notes = [
      `Defects: ${(e.defects || []).join(", ") || "clean"}`,
      `Strategy: ${e.recommendedStrategy || "polish-minor"}`,
      pillarTxt,
      vStr,
      `History: ${deltaStr}`,
    ].filter(Boolean).join(" | ");
    rows.push([
      `#${String(rank).padStart(2, "0")} · ${e.label} (${e.id}) [${e.family} · ${e.grade}]`,
      String(e.overallScore),
      "100",
      statusLabel,
      notes,
    ]);
    history[e.id] = {
      baselineScore: baseline,
      lastScore: e.overallScore,
      prevScore: lastScore,
      updatedAt: gradedAt,
      sprintNotes: Array.isArray(prev && prev.sprintNotes) ? prev.sprintNotes : [],
    };
  }
  return rows;
}

async function main() {
  const opts = parseArgs(process.argv);
  const manifests = findManifests();
  const graded = [];
  let idx = 0;
  async function worker() {
    while (idx < manifests.length) {
      const item = manifests[idx++];
      try {
        const res = await runGrader(item);
        graded.push(res);
      } catch (err) {
        console.error(`[grade-fail] ${item.id}: ${err.message || err}`);
      }
    }
  }
  await Promise.all(Array.from({ length: opts.concurrency }, () => worker()));

  const animated = graded
    .filter((e) => e.kind === "animated")
    .sort((a, b) => (a.overallScore - b.overallScore) || (b.defects.length - a.defects.length) || a.id.localeCompare(b.id));
  const staticProps = graded
    .filter((e) => e.kind === "static-prop")
    .sort((a, b) => (a.overallScore - b.overallScore) || a.id.localeCompare(b.id));
  const vfxAndTiles = graded
    .filter((e) => e.kind === "vfx-or-tile")
    .sort((a, b) => (a.overallScore - b.overallScore) || a.id.localeCompare(b.id));

  if (opts.visionAll || opts.visionBottom > 0) {
    const apiKey = loadGeminiApiKey();
    if (!apiKey) {
      console.warn("[vision] Missing Gemini API key; skipping vision critique.");
    } else {
      const targets = opts.visionAll ? animated.slice() : animated.slice(0, opts.visionBottom);
      let vIdx = 0;
      let vOk = 0;
      async function vWorker() {
        while (vIdx < targets.length) {
          const t = targets[vIdx++];
          const v = await runVisionCritique(apiKey, t);
          if (v) {
            vOk += 1;
            t.visionScore = v.visionTotal;
            t.visionAnatomy = v.anatomyScore;
            t.visionMotion = v.motionScore;
            t.visionCritique = v.critique;
            t.visionFix = v.fix;
            let blended = Math.round((t.baseScore85 * 80) / 85) + v.visionTotal;
            if (v.anatomyScore <= 4) {
              if (!t.defects.includes("vision-anatomy-defect")) t.defects.push("vision-anatomy-defect");
              blended = Math.min(blended, 55);
            }
            if (v.visionTotal < 10) blended = Math.min(blended, 52);
            else if (v.visionTotal < 13) blended = Math.min(blended, 68);
            t.overallScore = Math.max(0, Math.min(100, blended));
            t.grade = letterGrade(t.overallScore);
            t.defects.sort();
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(opts.concurrency, 6) }, () => vWorker()));
      if (!opts.json) console.log(`[vision] Audited ${vOk}/${targets.length} animated pack(s) with ${VISION_MODEL}.`);
      animated.sort((a, b) => (a.overallScore - b.overallScore) || (b.defects.length - a.defects.length) || a.id.localeCompare(b.id));
    }
  }

  animated.forEach((e, i) => { e.rank = i + 1; });
  staticProps.forEach((e, i) => { e.rank = i + 1; });
  vfxAndTiles.forEach((e, i) => { e.rank = i + 1; });

  const gradedAt = new Date().toISOString();
  if (opts.writeMeta) {
    for (const e of [...animated, ...staticProps, ...vfxAndTiles]) {
      writePackMeta(e, gradedAt);
    }
  }

  const targetScore = animated[1] ? Math.min(100, animated[1].overallScore + 1) : 85;
  const ledger = {
    generatedAt: gradedAt,
    summary: {
      totalPacks: graded.length,
      animatedCount: animated.length,
      staticPropCount: staticProps.length,
      vfxTileCount: vfxAndTiles.length,
      animatedMeanScore: animated.length ? Number((animated.reduce((s, e) => s + e.overallScore, 0) / animated.length).toFixed(1)) : 0,
      currentWorstId: animated[0] ? animated[0].id : null,
      currentWorstScore: animated[0] ? animated[0].overallScore : null,
      nextTargetScore: animated[0] ? targetScore : null,
    },
    animated,
    staticProps,
    vfxAndTiles,
  };
  fs.mkdirSync(CEL_ROOT, { recursive: true });
  fs.writeFileSync(RANKING_PATH, JSON.stringify(ledger, null, 2));

  if (opts.exportWaymarkMatrix) {
    const history = loadHistory();
    const matrix = buildWaymarkMatrix(animated, staticProps, vfxAndTiles, history, gradedAt);
    fs.writeFileSync(WAYMARK_MATRIX_PATH, JSON.stringify(matrix, null, 2));
    fs.writeFileSync(HISTORY_PATH, JSON.stringify(history, null, 2));
    if (!opts.json) {
      console.log(`Saved Waymark matrix (${matrix.length - 1} packs): ${WAYMARK_MATRIX_PATH}`);
    }
    if (opts.syncWaymark) {
      const syncRes = await syncRankingToWaymark();
      if (!opts.json) {
        console.log(`Synced live Waymark sheet: ${syncRes.waymarkUrl} (${syncRes.updatedRows} rows, ${syncRes.updatedCells} cells)`);
      }
    }
  }

  if (opts.json) {
    const out = opts.kind === "animated" ? animated : (opts.kind === "prop" ? staticProps : ledger);
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (opts.next) {
    printNext(animated);
    return;
  }

  console.log(`=== Animation Quality Ranking (${animated.length} animated, ${staticProps.length} static props, ${vfxAndTiles.length} vfx/tiles | mean=${ledger.summary.animatedMeanScore}/100) ===`);
  const list = opts.kind === "prop" ? staticProps : animated;
  console.log("\nBottom 15 (Worst -> Best):");
  for (const e of list.slice(0, 15)) {
    const vTag = typeof e.visionScore === "number" ? ` vis=${e.visionScore}/20` : "";
    console.log(`  #${String(e.rank).padEnd(2)} ${e.id.padEnd(24)} ${String(e.overallScore).padStart(3)}/100 (${e.grade}) [${e.family}] worst=${e.worstClip || "-"}${vTag} -> ${e.recommendedStrategy} | ${e.defects.join(", ") || "clean"}`);
  }
  console.log("\nTop 5 (Best):");
  for (const e of list.slice(-5).reverse()) {
    console.log(`  #${String(e.rank).padEnd(2)} ${e.id.padEnd(24)} ${String(e.overallScore).padStart(3)}/100 (${e.grade}) [${e.family}]`);
  }
  console.log(`\nSaved ranking ledger: ${RANKING_PATH}`);
  if (opts.kind !== "prop" && animated.length) {
    console.log("");
    printNext(animated);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
