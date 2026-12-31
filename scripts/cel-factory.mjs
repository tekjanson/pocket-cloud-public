#!/usr/bin/env node
"use strict";

/**
 * Pocket Cloud Cel Sheet Factory CLI (scripts/cel-factory.mjs).
 *
 * Repeatable pipeline for turning a single seed image into a stabilized, QA-verified
 * 12-frame hand-painted sprite/VFX strip usable by Blink the End, Game Studio, and
 * Video Studio's 12fps Cel / Arcade Slop Engine.
 *
 * Usage:
 *   clusterctl cel init <id> --template hero-12 --style boston-bastion-ink --seed path.png [--subject "..."] [--traits "..."] [--weapon "..."] [--guardrails "..."] [--label "..."]
 *   clusterctl cel compile <id> [--sheet-a path] [--sheet-b path] [--frame-w 256] [--frame-h 256] [--keep-interior-green]
 *   clusterctl cel reroll-patch <id> --frame <0-11> --image path.png [--auto-scale] [--keep-interior-green]
 *   clusterctl cel gpu-i2v <id> --prompt "..." [--frames 12] [--fps 12]
 *   clusterctl cel qa <id> [--strict]
 *   clusterctl cel export <id> --to blink-breaker|video-studio|game-studio
 *   clusterctl cel list
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const cel = require(path.join(REPO_ROOT, "shared", "cel-sheet", "index.js"));
const STORE_ROOT = process.env.CEL_STORE_ROOT
  ? path.resolve(process.env.CEL_STORE_ROOT)
  : path.join(os.homedir(), ".cluster", "data", "cel-sheets");

const EXPORT_TARGETS = {
  "blink-breaker": path.join(REPO_ROOT, "apps", "blink-breaker", "public", "assets", "cel-sheets"),
  "video-studio": path.join(REPO_ROOT, "apps", "video-studio", "public", "assets", "cel-sheets"),
  "game-studio": path.join(REPO_ROOT, "apps", "game-studio", "public", "assets", "cel-sheets"),
};

function atomicCopyFile(src, dst) {
  const dir = path.dirname(dst);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${dst}.tmp-${process.pid}-${Date.now()}`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dst);
}

function atomicWriteJson(dst, obj) {
  const dir = path.dirname(dst);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${dst}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, dst);
}

function loadOrSeedRegistry(storeRoot) {
  const storeRegPath = path.join(storeRoot, "cast-registry.json");
  if (fs.existsSync(storeRegPath)) {
    return JSON.parse(fs.readFileSync(storeRegPath, "utf8"));
  }
  const repoReg = cel.loadCastRegistry();
  return repoReg && repoReg.entries ? repoReg : { schemaVersion: 1, entries: {} };
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function packDir(id) {
  return path.join(STORE_ROOT, id);
}

function loadSpec(id) {
  const p = path.join(packDir(id), "spec.json");
  if (!fs.existsSync(p)) {
    throw new Error(`Cel pack "${id}" not found at ${p}. Run "cel init ${id} ..." first.`);
  }
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function saveSpec(id, spec) {
  const dir = packDir(id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "spec.json"), JSON.stringify(spec, null, 2) + "\n", "utf8");
}

function cmdInit(pos, flags) {
  const id = pos[0];
  if (!id || !/^[a-z0-9-]+$/.test(id)) {
    throw new Error("Provide a kebab-case pack id: cel init <id> [--seed path] [--template hero-12]");
  }
  const dir = packDir(id);
  fs.mkdirSync(dir, { recursive: true });

  const template = String(flags.template || "hero-12");
  const stylePack = String(flags.style || flags["style-pack"] || "boston-bastion-ink");
  let seedPath = "";
  if (flags.seed) {
    const src = path.resolve(String(flags.seed));
    if (!fs.existsSync(src)) throw new Error(`Seed file not found: ${src}`);
    const ext = path.extname(src) || ".png";
    seedPath = path.join(dir, `seed${ext}`);
    fs.copyFileSync(src, seedPath);
  }

  const spec = {
    id,
    label: String(flags.label || id),
    template,
    stylePack,
    subject: String(flags.subject || id),
    traits: String(flags.traits || ""),
    weapon: String(flags.weapon || ""),
    guardrails: String(flags.guardrails || ""),
    seedFile: seedPath ? path.basename(seedPath) : "",
    hd: Boolean(flags.hd),
    frameW: Number(flags["frame-w"]) || (flags.hd ? 512 : 256),
    frameH: Number(flags["frame-h"]) || (flags.hd ? 512 : 256),
    keepInteriorGreen: Boolean(flags["keep-interior-green"]),
    createdAt: new Date().toISOString(),
  };
  saveSpec(id, spec);

  const prompts = cel.buildSheetPrompts(spec);
  fs.writeFileSync(path.join(dir, "prompt-sheet-a.txt"), prompts.sheetA + "\n", "utf8");
  fs.writeFileSync(path.join(dir, "prompt-sheet-b.txt"), prompts.sheetB + "\n", "utf8");
  console.log(JSON.stringify({ ok: true, id, dir, template, stylePack, seedFile: spec.seedFile, prompts: ["prompt-sheet-a.txt", "prompt-sheet-b.txt"] }, null, 2));
}

function cmdAddClip(pos, flags) {
  const id = pos[0];
  const clipName = pos[1];
  if (!id || !clipName || !/^[a-z0-9-]+$/.test(clipName)) {
    throw new Error("Usage: cel add-clip <id> <clipName> [--preset walk-8|run-8|...] [--frames N] [--grid CxR] [--fps F] [--loop true|false]");
  }
  const spec = loadSpec(id);
  const presetId = flags.preset ? String(flags.preset) : "";
  const preset = presetId ? cel.getMovesetPreset(presetId) : null;
  if (presetId && !preset) {
    throw new Error(`Unknown preset "${presetId}". Available: ${Object.keys(cel.MOVESET_PRESETS).join(", ")}`);
  }
  let cols = preset ? preset.cols : 4;
  let rows = preset ? preset.rows : 2;
  if (flags.grid) {
    const m = String(flags.grid).match(/^(\d+)[xX](\d+)$/);
    if (!m) throw new Error("--grid must look like 4x2 or 3x2");
    cols = Number(m[1]);
    rows = Number(m[2]);
  }
  const frames = Number(flags.frames) || (preset ? preset.frames : cols * rows);
  const fps = Number(flags.fps) || (preset ? preset.fps : 12);
  const loop = flags.loop !== undefined ? String(flags.loop) !== "false" : (preset ? preset.loop : true);
  spec.dynamicClips = spec.dynamicClips || {};
  const clipDef = {
    preset: presetId,
    clipName,
    label: String(flags.label || (preset ? preset.label : `${frames}-Frame ${clipName}`)),
    cols,
    rows,
    frames,
    fps,
    loop,
    aspect: String(flags.aspect || (preset ? preset.aspect : (cols === 4 && rows === 2 ? "2:1" : cols === 3 && rows === 2 ? "3:2" : "1:1"))),
    isLocomotion: preset ? Boolean(preset.isLocomotion) : (clipName === "walk" || clipName === "run"),
    sheetFile: path.join("clips", `${clipName}.png`),
  };
  spec.dynamicClips[clipName] = clipDef;
  saveSpec(id, spec);

  const dir = packDir(id);
  fs.mkdirSync(path.join(dir, "clips"), { recursive: true });
  const promptText = cel.buildClipPrompt(spec, clipDef);
  const promptFile = `prompt-clip-${clipName}.txt`;
  fs.writeFileSync(path.join(dir, promptFile), promptText + "\n", "utf8");
  console.log(JSON.stringify({ ok: true, id, clipName, clipDef, promptFile }, null, 2));
}

function cmdSetClip(pos, flags) {
  const id = pos[0];
  const clipName = pos[1];
  const sheetSrc = flags.sheet ? path.resolve(String(flags.sheet)) : "";
  if (!id || !clipName || !sheetSrc || !fs.existsSync(sheetSrc)) {
    throw new Error("Usage: cel set-clip <id> <clipName> --sheet path.png");
  }
  const spec = loadSpec(id);
  const dir = packDir(id);
  fs.mkdirSync(path.join(dir, "clips"), { recursive: true });
  const dst = path.join(dir, "clips", `${clipName}.png`);
  fs.copyFileSync(sheetSrc, dst);
  spec.dynamicClips = spec.dynamicClips || {};
  if (!spec.dynamicClips[clipName]) {
    spec.dynamicClips[clipName] = { clipName, cols: 4, rows: 2, frames: 8, fps: 12, loop: true, sheetFile: path.join("clips", `${clipName}.png`) };
  } else {
    spec.dynamicClips[clipName].sheetFile = path.join("clips", `${clipName}.png`);
  }
  saveSpec(id, spec);
  console.log(JSON.stringify({ ok: true, id, clipName, saved: dst }, null, 2));
}

function cmdCompile(pos, flags) {
  const id = pos[0];
  const spec = loadSpec(id);
  const dir = packDir(id);
  const dynEntries = Object.entries(spec.dynamicClips || {}).filter(([k, d]) => {
    const p = path.join(dir, d.sheetFile || path.join("clips", `${k}.png`));
    return fs.existsSync(p);
  });
  const isHd = Boolean(flags.hd || spec.hd);
  const defaultA = path.join(dir, "sheet-a.png");
  const defaultB = path.join(dir, "sheet-b.png");
  const hasBase = fs.existsSync(defaultA) || fs.existsSync(defaultB);
  const singleSheetA = !flags["sheet-a"] && !flags["sheet-b"] && fs.existsSync(defaultA) && !fs.existsSync(defaultB);
  const dynOnlyPack = dynEntries.length > 0 && !hasBase && !flags["sheet-a"] && !flags["sheet-b"];
  if ((dynEntries.length > 0 && !flags["sheet-a"] && !flags["sheet-b"]) || singleSheetA || dynOnlyPack) {
    const baseEst = dynOnlyPack ? 0 : (singleSheetA ? 6 : 12);
    const totalEst = baseEst + dynEntries.reduce((s, [, d]) => s + (Number(d.frames) || 0), 0);
    const fw = Number(flags["frame-w"]) || (isHd ? 512 : (totalEst > 16 ? 224 : spec.frameW || 256));
    const fh = Number(flags["frame-h"]) || (isHd ? 512 : (totalEst > 16 ? 224 : spec.frameH || 256));
    const args = [
      cel.COMPILER_PATH,
      "compile-pack",
      "--spec", path.join(dir, "spec.json"),
      "--out", dir,
      "--frame-w", String(fw),
      "--frame-h", String(fh),
    ];
    if (isHd || flags["no-quantize"]) args.push("--no-quantize");
    if (flags["keep-interior-green"] || spec.keepInteriorGreen) args.push("--keep-interior-green");
    console.log(execFileSync("python3", args, { encoding: "utf8" }).trim());
    return;
  }
  const sheetA = flags["sheet-a"] ? path.resolve(String(flags["sheet-a"])) : path.join(dir, "sheet-a.png");
  const sheetB = flags["sheet-b"] ? path.resolve(String(flags["sheet-b"])) : path.join(dir, "sheet-b.png");
  if (!fs.existsSync(sheetA)) throw new Error(`Missing Sheet A: ${sheetA}`);
  if (!fs.existsSync(sheetB)) throw new Error(`Missing Sheet B: ${sheetB}`);

  // Persist inputs inside pack dir when passed externally
  const dstA = path.join(dir, "sheet-a.png");
  const dstB = path.join(dir, "sheet-b.png");
  if (path.resolve(sheetA) !== path.resolve(dstA)) fs.copyFileSync(sheetA, dstA);
  if (path.resolve(sheetB) !== path.resolve(dstB)) fs.copyFileSync(sheetB, dstB);

  const args = [
    cel.COMPILER_PATH,
    "compile",
    "--sheet-a", dstA,
    "--sheet-b", dstB,
    "--id", id,
    "--label", spec.label || id,
    "--out", dir,
    "--template", spec.template || "hero-12",
    "--style", spec.stylePack || "boston-bastion-ink",
    "--frame-w", String(Number(flags["frame-w"]) || (isHd ? 512 : (spec.frameW || 256))),
    "--frame-h", String(Number(flags["frame-h"]) || (isHd ? 512 : (spec.frameH || 256))),
  ];
  if (isHd || flags["no-quantize"]) args.push("--no-quantize");
  if (spec.seedFile) {
    const sp = path.join(dir, spec.seedFile);
    if (fs.existsSync(sp)) args.push("--seed", sp);
  }
  if (flags["keep-interior-green"] || spec.keepInteriorGreen) args.push("--keep-interior-green");

  const out = execFileSync("python3", args, { encoding: "utf8" });
  console.log(out.trim());
}

function cmdRerollPatch(pos, flags) {
  const id = pos[0];
  const spec = loadSpec(id);
  const dir = packDir(id);
  const frame = flags.frame;
  const img = flags.image;
  if (frame === undefined || !img) {
    throw new Error("Usage: cel reroll-patch <id> --frame <0-11> --image path.png [--auto-scale]");
  }
  const metaPath = path.join(dir, `${id}-cel12.json`);
  if (!fs.existsSync(metaPath)) throw new Error(`Compile "${id}" before reroll-patch.`);
  const args = [
    cel.COMPILER_PATH,
    "reroll-patch",
    "--manifest", metaPath,
    "--frame", String(frame),
    "--image", path.resolve(String(img)),
    "--out", dir,
  ];
  if (spec.seedFile && fs.existsSync(path.join(dir, spec.seedFile))) {
    args.push("--seed", path.join(dir, spec.seedFile));
  }
  if (flags["auto-scale"]) args.push("--auto-scale");
  if (flags["keep-interior-green"] || spec.keepInteriorGreen) args.push("--keep-interior-green");
  console.log(execFileSync("python3", args, { encoding: "utf8" }).trim());
}

function cmdPrompt(pos, flags) {
  const id = pos[0];
  const spec = loadSpec(id);
  const prompts = cel.buildSheetPrompts(spec);
  if (flags.frame !== undefined) {
    console.log(prompts.buildRerollPrompt(Number(flags.frame), String(flags.note || "")));
    return;
  }
  if (flags.sheet === "b" || flags.sheet === "B") {
    console.log(prompts.sheetB);
    return;
  }
  console.log(prompts.sheetA);
}

function cmdQa(pos, flags) {
  const id = pos[0];
  const spec = loadSpec(id);
  const dir = packDir(id);
  const metaPath = path.join(dir, `${id}-cel12.json`);
  if (!fs.existsSync(metaPath)) throw new Error(`Manifest missing: ${metaPath}`);
  const args = [cel.VERIFIER_PATH, metaPath];
  if (spec.seedFile && fs.existsSync(path.join(dir, spec.seedFile))) {
    args.push("--seed", path.join(dir, spec.seedFile));
  }
  if (flags.strict) args.push("--strict");
  const out = execFileSync("python3", args, { encoding: "utf8" });
  fs.writeFileSync(path.join(dir, `${id}-cel12-qa.json`), out, "utf8");
  console.log(out.trim());
}

function cmdExport(pos, flags) {
  const id = pos[0];
  if (!id) throw new Error("Usage: cel export <id> --to all|blink-breaker,video-studio,game-studio [--force]");
  const storeRoot = flags["store-root"] ? path.resolve(String(flags["store-root"])) : STORE_ROOT;
  const targetsMap = flags["targets-json"] ? JSON.parse(String(flags["targets-json"])) : EXPORT_TARGETS;
  const toRaw = String(flags.to || "blink-breaker").trim();
  const targetNames = toRaw === "all"
    ? Object.keys(targetsMap)
    : toRaw.split(",").map((s) => s.trim()).filter(Boolean);
  if (!targetNames.length) {
    throw new Error(`No export targets specified. Valid: all, ${Object.keys(targetsMap).join(", ")}`);
  }
  for (const t of targetNames) {
    if (!targetsMap[t]) {
      throw new Error(`Unknown export target "${t}". Valid: all, ${Object.keys(targetsMap).join(", ")}`);
    }
  }

  const dir = path.join(storeRoot, id);
  const specPath = path.join(dir, "spec.json");
  const spec = fs.existsSync(specPath) ? JSON.parse(fs.readFileSync(specPath, "utf8")) : {};
  const metaPath = path.join(dir, `${id}-cel12.json`);
  const stripPath = path.join(dir, `${id}-cel12.png`);
  if (!fs.existsSync(metaPath)) throw new Error(`Missing compiled manifest: ${metaPath}`);
  if (!fs.existsSync(stripPath)) throw new Error(`Missing compiled strip: ${stripPath}`);

  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const valid = cel.validateCelManifest(meta);
  if (!valid.ok) {
    throw new Error(`Manifest validation failed for "${id}": ${valid.errors.join("; ")}`);
  }

  // Strict QA pre-export gate (block unless --force)
  const qaPath = path.join(dir, `${id}-cel12-qa.json`);
  const qaArgs = [cel.VERIFIER_PATH, metaPath];
  if (spec.seedFile && fs.existsSync(path.join(dir, spec.seedFile))) {
    qaArgs.push("--seed", path.join(dir, spec.seedFile));
  }
  qaArgs.push("--strict");
  let qaResult = null;
  let qaErr = null;
  try {
    const out = execFileSync("python3", qaArgs, { encoding: "utf8" });
    qaResult = JSON.parse(out);
    atomicWriteJson(qaPath, qaResult);
  } catch (err) {
    qaErr = err;
    const rawOut = err && err.stdout ? String(err.stdout).trim() : "";
    if (rawOut.startsWith("{")) {
      try {
        qaResult = JSON.parse(rawOut);
        atomicWriteJson(qaPath, qaResult);
      } catch {}
    }
  }
  if ((!qaResult || qaResult.pass !== true) && !flags.force) {
    const reason = qaResult
      ? `score=${qaResult.score} failedFrames=${(qaResult.failedFrames || []).join(",")}`
      : (qaErr && qaErr.message) || "unknown QA failure";
    throw new Error(`Pre-export QA --strict failed for "${id}" (${reason}). Re-run after fixing or pass --force.`);
  }

  // Ensure cast-registry.json has an entry for this celId
  const registry = loadOrSeedRegistry(storeRoot);
  registry.schemaVersion = 1;
  registry.entries = registry.entries || {};
  const existing = registry.entries[id];
  const tpl = String(meta.template || spec.template || "hero-12");
  const defaultRole = tpl.startsWith("vfx-") ? "vfx" : tpl.startsWith("prop-") ? "prop" : tpl.startsWith("enemy-") ? "enemy" : tpl.startsWith("npc-") ? "npc" : "hero";
  if (!existing) {
    registry.entries[id] = {
      targets: targetNames.slice(),
      gameBinding: { role: defaultRole, scaleMult: 1, yOffsetPx: 0 },
      shortsBinding: {
        displayName: String(meta.label || spec.label || id),
        voiceId: "default",
        voiceMode: "baseline",
        speed: 0.96,
        defaultEmotion: "playful",
        rimColor: "#f8f4e8",
        speechAccent: "#38bdf8",
        traits: [],
      },
    };
  } else {
    const tSet = new Set([...(existing.targets || []), ...targetNames]);
    existing.targets = Array.from(tSet);
  }
  registry.updatedAt = new Date().toISOString();
  const regValid = cel.validateCastRegistry(registry);
  if (!regValid.ok) {
    throw new Error(`Cast registry validation failed: ${regValid.errors.join("; ")}`);
  }
  const storeRegPath = path.join(storeRoot, "cast-registry.json");
  atomicWriteJson(storeRegPath, registry);

  const exported = [];
  for (const t of targetNames) {
    const destDir = targetsMap[t];
    fs.mkdirSync(destDir, { recursive: true });
    const files = [`${id}-cel12.png`, `${id}-cel12.json`];
    atomicCopyFile(stripPath, path.join(destDir, `${id}-cel12.png`));
    atomicCopyFile(metaPath, path.join(destDir, `${id}-cel12.json`));
    atomicWriteJson(path.join(destDir, "cast-registry.json"), registry);
    files.push("cast-registry.json");
    if (t !== "blink-breaker" && fs.existsSync(qaPath)) {
      atomicCopyFile(qaPath, path.join(destDir, `${id}-cel12-qa.json`));
      files.push(`${id}-cel12-qa.json`);
    }
    exported.push({ to: t, destDir, files });
  }
  console.log(JSON.stringify({
    ok: true,
    id,
    qaPass: qaResult ? Boolean(qaResult.pass) : null,
    qaScore: qaResult ? qaResult.score : null,
    forced: Boolean(flags.force && (!qaResult || qaResult.pass !== true)),
    targets: exported,
  }, null, 2));
}

async function cmdGpuI2v(pos, flags) {
  const id = pos[0];
  const spec = loadSpec(id);
  const dir = packDir(id);
  const seedPath = spec.seedFile ? path.join(dir, spec.seedFile) : "";
  if (!seedPath || !fs.existsSync(seedPath)) {
    throw new Error(`gpu-i2v requires a seed image inside ${dir}`);
  }
  const localVideoPath = path.join(REPO_ROOT, "apps", "video-studio", "lib", "local-video-client.js");
  const { createLocalVideoClient } = require(localVideoPath);
  const client = createLocalVideoClient();
  const tmpFrames = path.join(dir, "gpu-frames");
  fs.mkdirSync(tmpFrames, { recursive: true });
  const mp4Path = path.join(dir, "gpu-i2v.mp4");
  const prompt = String(flags.prompt || `${spec.subject} performing dynamic game action cycle facing right on flat solid chroma green #00FF00 background`);
  const res = await client.generateClip({
    engine: "ltx-i2v",
    imagePath: seedPath,
    prompt,
    outputPath: mp4Path,
    durationSec: Number(flags.duration) || 2.0,
    width: Number(flags.width) || 512,
    height: Number(flags.height) || 512,
  });
  if (!res || !fs.existsSync(mp4Path)) {
    throw new Error("GPU i2v backend did not emit mp4 output");
  }
  const count = Number(flags.count) || 12;
  execFileSync("ffmpeg", ["-y", "-i", mp4Path, "-vf", `select='not(mod(n\\,2))',scale=512:-1`, "-frames:v", String(count), path.join(tmpFrames, "f_%02d.png")], { stdio: "ignore" });
  const framePaths = [];
  for (let i = 1; i <= count; i += 1) {
    const fp = path.join(tmpFrames, `f_${String(i).padStart(2, "0")}.png`);
    if (fs.existsSync(fp)) framePaths.push(fp);
  }
  if (framePaths.length < 12) throw new Error(`Expected 12 extracted GPU frames, got ${framePaths.length}`);
  const out = execFileSync("python3", [
    cel.COMPILER_PATH, "from-frames",
    "--frames", framePaths.slice(0, 12).join(","),
    "--id", id, "--label", spec.label || id,
    "--out", dir, "--template", spec.template || "hero-12", "--style", spec.stylePack || "boston-bastion-ink",
    "--seed", seedPath,
  ], { encoding: "utf8" });
  console.log(out.trim());
}

function cmdList() {
  if (!fs.existsSync(STORE_ROOT)) {
    console.log(JSON.stringify({ ok: true, storeRoot: STORE_ROOT, packs: [] }, null, 2));
    return;
  }
  const packs = [];
  for (const name of fs.readdirSync(STORE_ROOT).sort()) {
    const d = path.join(STORE_ROOT, name);
    if (!fs.statSync(d).isDirectory()) continue;
    const specPath = path.join(d, "spec.json");
    const metaPath = path.join(d, `${name}-cel12.json`);
    const qaPath = path.join(d, `${name}-cel12-qa.json`);
    const spec = fs.existsSync(specPath) ? JSON.parse(fs.readFileSync(specPath, "utf8")) : {};
    const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : null;
    const qa = fs.existsSync(qaPath) ? JSON.parse(fs.readFileSync(qaPath, "utf8")) : null;
    const clipFrames = {};
    if (meta && meta.clips) {
      for (const [ck, cv] of Object.entries(meta.clips)) clipFrames[ck] = Array.isArray(cv.frames) ? cv.frames.length : 0;
    }
    packs.push({
      id: name,
      label: spec.label || name,
      template: spec.template || (meta ? meta.template : ""),
      stylePack: spec.stylePack || (meta ? meta.stylePack : ""),
      compiled: Boolean(meta),
      frameCount: meta ? meta.frameCount : 0,
      atlasGrid: meta ? `${meta.cols || meta.frameCount}x${meta.rows || 1}` : null,
      clipFrames,
      qaPass: qa ? qa.pass : null,
      qaScore: qa ? qa.score : null,
      dir: d,
    });
  }
  console.log(JSON.stringify({ ok: true, storeRoot: STORE_ROOT, packs }, null, 2));
}

function cmdBakeGlb(pos, flags) {
  const id = pos[0];
  const glb = flags.glb ? path.resolve(String(flags.glb)) : "";
  if (!id || !/^[a-z0-9-]+$/.test(id) || !glb) {
    throw new Error("Usage: cel bake-glb <id> --glb path/to/model.glb [--hd] [--frames-per-clip 6] [--clips idle,walk,run] [--family quadruped] [--license CC0]");
  }
  const dir = packDir(id);
  const cli = [cel.GLB_BAKER_PATH, "--id", id, "--glb", glb, "--out", dir];
  if (flags.label) cli.push("--label", String(flags.label));
  if (flags.hd) cli.push("--hd");
  if (flags["frame-size"]) cli.push("--frame-size", String(flags["frame-size"]));
  if (flags["frames-per-clip"]) cli.push("--frames-per-clip", String(flags["frames-per-clip"]));
  if (flags["max-clips"]) cli.push("--max-clips", String(flags["max-clips"]));
  if (flags.clips) cli.push("--clips", String(flags.clips));
  if (flags["yaw-deg"] !== undefined) cli.push("--yaw-deg", String(flags["yaw-deg"]));
  if (flags["pitch-deg"] !== undefined) cli.push("--pitch-deg", String(flags["pitch-deg"]));
  if (flags.outline !== undefined) cli.push("--outline", String(flags.outline));
  if (flags.pad !== undefined) cli.push("--pad", String(flags.pad));
  if (flags.family) cli.push("--family", String(flags.family));
  if (flags.biome) cli.push("--biome", String(flags.biome));
  if (flags.prop) cli.push("--prop");
  if (flags.license) cli.push("--license", String(flags.license));
  if (flags["source-url"]) cli.push("--source-url", String(flags["source-url"]));
  if (flags.style) cli.push("--style", String(flags.style));
  if (flags.template) cli.push("--template", String(flags.template));
  const out = execFileSync(process.execPath, cli, { encoding: "utf8" });
  console.log(out.trim());
}

function cmdImportPack(pos, flags) {
  const id = pos[0];
  if (!id || !/^[a-z0-9-]+$/.test(id) || (!flags.dir && !flags.strip && !flags.frames)) {
    throw new Error("Usage: cel import-pack <id> (--dir <folder> | --strip <png> --cols C --rows R | --frames a.png,b.png) [--clip play] [--hd] [--anchor bottom|center] [--outline-px N] [--family vfx] [--license CC0]");
  }
  const dir = packDir(id);
  const cli = [cel.PACK_IMPORTER_PATH, "--id", id, "--out", dir];
  if (flags.label) cli.push("--label", String(flags.label));
  if (flags.dir) cli.push("--dir", path.resolve(String(flags.dir)));
  if (flags.strip) cli.push("--strip", path.resolve(String(flags.strip)));
  if (flags.frames) cli.push("--frames", String(flags.frames));
  if (flags.clip) cli.push("--clip", String(flags.clip));
  if (flags.cols) cli.push("--cols", String(flags.cols));
  if (flags.rows) cli.push("--rows", String(flags.rows));
  if (flags.fps) cli.push("--fps", String(flags.fps));
  if (flags.loop !== undefined) cli.push("--loop", String(flags.loop));
  if (flags.hd) cli.push("--hd");
  if (flags["frame-size"]) cli.push("--frame-size", String(flags["frame-size"]));
  if (flags["bg-key"]) cli.push("--bg-key", String(flags["bg-key"]));
  if (flags.anchor) cli.push("--anchor", String(flags.anchor));
  if (flags["outline-px"]) cli.push("--outline-px", String(flags["outline-px"]));
  if (flags.template) cli.push("--template", String(flags.template));
  if (flags.style) cli.push("--style", String(flags.style));
  if (flags.family) cli.push("--family", String(flags.family));
  if (flags.biome) cli.push("--biome", String(flags.biome));
  if (flags.prop) cli.push("--prop");
  if (flags.license) cli.push("--license", String(flags.license));
  if (flags["source-url"]) cli.push("--source-url", String(flags["source-url"]));
  const out = execFileSync("python3", cli, { encoding: "utf8" });
  console.log(out.trim());
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  const { pos, flags } = parseArgs(rest);
  switch (sub) {
    case "init": return cmdInit(pos, flags);
    case "add-clip": return cmdAddClip(pos, flags);
    case "set-clip": return cmdSetClip(pos, flags);
    case "prompt": return cmdPrompt(pos, flags);
    case "compile": return cmdCompile(pos, flags);
    case "reroll-patch": return cmdRerollPatch(pos, flags);
    case "bake-glb": return cmdBakeGlb(pos, flags);
    case "import-pack": return cmdImportPack(pos, flags);
    case "gpu-i2v": return cmdGpuI2v(pos, flags);
    case "qa": return cmdQa(pos, flags);
    case "export": return cmdExport(pos, flags);
    case "list": return cmdList();
    default:
      console.error("Usage: cel-factory.mjs <init|add-clip|set-clip|prompt|compile|reroll-patch|bake-glb|import-pack|gpu-i2v|qa|export|list> ...");
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
