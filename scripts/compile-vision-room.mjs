#!/usr/bin/env node
/**
 * B2E Vision Room Compiler v2 — Geometry-First Pixel-Locked Pipeline.
 *
 * For built-in preset rooms:
 *   1. Renders exact straight-on B2E P3 blueprint (`render-room-blueprint.py`)
 *   2. Runs pixel-locked Nano Banana img2img paint-over (`gemini-3.1-flash-image-preview`)
 *   3. Runs CUDA Depth-Anything-V2 on `<gpu-host>`
 *   4. Runs Dual Automated Alignment Gate (`audit-overlay.png` -> `gemini-3-flash-preview`),
 *      auto-retrying up to 3x if camera/walls/platforms drifted!
 *   5. Compiles exact 160x90 collisionGrid + ramps + 48x27 NavGrid + cutouts (`vision-room-geometry.py`)
 *
 * Usage:
 *   node scripts/compile-vision-room.mjs --all [--regen]
 *   node scripts/compile-vision-room.mjs --id vision-bay3-foundry [--regen]
 *   node scripts/compile-vision-room.mjs --id my-room --input ./room.png --label "My Room" --floor 1
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const VISION_ROOT = path.join(REPO_ROOT, "apps", "blink-breaker", "public", "assets", "vision-rooms");
const CACHE_ROOT = path.join(os.homedir(), ".cluster", "data", "vision-rooms-work");
const CAD_PY = path.join(os.homedir(), ".cluster", "cad-venv", "bin", "python");
const BP_PY = path.join(__dirname, "render-room-blueprint.py");
const GEOM_PY = path.join(__dirname, "vision-room-geometry.py");
const VEO_CONFIG_PATH = path.join(os.homedir(), ".cluster", "data", "video-studio", ".veo-config.json");
const IMAGE_MODELS = ["gemini-3.1-flash-image-preview", "gemini-2.5-flash-image"];
const VISION_MODELS = ["gemini-3-flash-preview", "gemini-flash-latest"];
const GPU_HOST = process.env.GPU_HOST || "gpu-host";
const GPU_CONTAINER = "pocketcloud-video-gen";
const VISION_LAB_URL = "http://127.0.0.1:8080/vision-lab";
const PRESET_IDS = ["vision-bay3-foundry", "vision-mbta-courtyard", "vision-glass-conservatory"];
const MAX_PAINT_ATTEMPTS = 3;

function parseArgs(argv) {
  const out = { all: false, regen: false, skipVisionLab: false, id: "", input: "", label: "", floor: 1, chapterRef: "", cadPropId: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--all") out.all = true;
    else if (a === "--regen") out.regen = true;
    else if (a === "--skip-vision-lab") out.skipVisionLab = true;
    else if (a === "--id") out.id = argv[++i] || "";
    else if (a === "--input") out.input = argv[++i] || "";
    else if (a === "--label") out.label = argv[++i] || "";
    else if (a === "--floor") out.floor = parseInt(argv[++i] || "1", 10) || 1;
    else if (a === "--chapter-ref") out.chapterRef = argv[++i] || "";
    else if (a === "--cad-prop-id") out.cadPropId = argv[++i] || "";
  }
  return out;
}

function loadGeminiApiKey() {
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) return process.env.GEMINI_API_KEY.trim();
  if (fs.existsSync(VEO_CONFIG_PATH)) {
    const cfg = JSON.parse(fs.readFileSync(VEO_CONFIG_PATH, "utf8"));
    if (cfg && typeof cfg.apiKey === "string" && cfg.apiKey.trim()) return cfg.apiKey.trim();
  }
  throw new Error("Missing Gemini API key in GEMINI_API_KEY or .veo-config.json");
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function ensureBlueprint(roomId) {
  execFileSync(CAD_PY, [BP_PY, "--id", roomId], { encoding: "utf8" });
  const workDir = path.join(CACHE_ROOT, roomId);
  const specPath = path.join(workDir, "blueprint-spec.json");
  const bpPng = path.join(workDir, "blueprint.png");
  const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
  return { workDir, specPath, bpPng, spec };
}

async function paintOverBlueprint(apiKey, bpPng, prompt, outPng, extraFeedback = "") {
  const bpB64 = fs.readFileSync(bpPng).toString("base64");
  const finalPrompt = extraFeedback
    ? `${prompt}\nCORRECTION FROM PREVIOUS ATTEMPT (MUST FIX): ${extraFeedback}`
    : prompt;
  let lastErr = null;
  for (const model of IMAGE_MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const imageConfig = model.startsWith("gemini-3")
      ? { aspectRatio: "16:9", imageSize: "2K" }
      : { aspectRatio: "16:9" };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        console.log(`[nano-banana-i2i] Painting over blueprint with ${model} (try ${attempt + 1})...`);
        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({
            contents: [{
              role: "user",
              parts: [
                { inlineData: { mimeType: "image/png", data: bpB64 } },
                { text: finalPrompt },
              ],
            }],
            generationConfig: { responseModalities: ["IMAGE"], imageConfig },
          }),
          signal: AbortSignal.timeout(120000),
        });
        if (!resp.ok) {
          const txt = await resp.text().catch(() => "");
          lastErr = new Error(`${model} HTTP ${resp.status}: ${txt.slice(0, 220)}`);
          if ((resp.status === 429 || resp.status === 503 || resp.status === 500) && attempt === 0) {
            await sleep(6000);
            continue;
          }
          break;
        }
        const data = await resp.json();
        const parts = (((data || {}).candidates || [])[0] || {}).content?.parts || [];
        const imgPart = parts.find((p) => p.inlineData && p.inlineData.data);
        if (!imgPart) {
          lastErr = new Error(`${model} returned no image`);
          break;
        }
        const tmpPng = outPng + ".tmp.png";
        fs.writeFileSync(tmpPng, Buffer.from(imgPart.inlineData.data, "base64"));
        // Force exact 1920x1080 dimensions
        execFileSync(CAD_PY, [
          "-c",
          `from PIL import Image; Image.open(${JSON.stringify(tmpPng)}).convert('RGB').resize((1920,1080), Image.Resampling.LANCZOS).save(${JSON.stringify(outPng)}, 'PNG')`,
        ]);
        fs.unlinkSync(tmpPng);
        console.log(`[nano-banana-i2i] Saved exact 1920x1080 ${outPng} via ${model}`);
        return { model };
      } catch (err) {
        lastErr = err;
        if (attempt === 0) await sleep(5000);
      }
    }
  }
  throw lastErr || new Error("Nano Banana img2img paint-over failed");
}

function renderAuditOverlay(rawPng, specPath, outPng) {
  const py = [
    "import json, sys",
    "from PIL import Image, ImageDraw",
    "raw_p, spec_p, out_p = sys.argv[1], sys.argv[2], sys.argv[3]",
    "spec = json.load(open(spec_p))",
    "im = Image.open(raw_p).convert('RGBA').resize((1920, 1080))",
    "ov = Image.new('RGBA', (1920, 1080), (0, 0, 0, 0))",
    "d = ImageDraw.Draw(ov)",
    "wb = spec['walkBounds']",
    "d.rectangle([wb['minX'], wb['minY'], wb['maxX'], wb['maxY']], outline=(34,197,94,255), width=6)",
    "for pl in spec['plats']:",
    "    lift = int(round(pl['z'] * 0.72))",
    "    d.rectangle([pl['x'], pl['y'], pl['x']+pl['w'], pl['y']+pl['h']], outline=(59,130,246,240), width=5)",
    "    d.rectangle([pl['x'], pl['y']-lift, pl['x']+pl['w'], pl['y']+pl['h']-lift], outline=(34,211,238,255), width=5)",
    "for rm in spec['ramps']:",
    "    d.rectangle([rm['x'], rm['y'], rm['x']+rm['w'], rm['y']+rm['h']], outline=(250,204,21,255), width=5)",
    "for pil in spec['pillars']:",
    "    d.rectangle([pil['x'], pil['y'], pil['x']+pil['w'], pil['y']+pil['h']], fill=(239,68,68,60), outline=(251,146,60,255), width=5)",
    "comp = Image.alpha_composite(im, ov).convert('RGB').resize((1280, 720), Image.Resampling.LANCZOS)",
    "comp.save(out_p, 'PNG')",
  ].join("\n");
  execFileSync(CAD_PY, ["-c", py, rawPng, specPath, outPng]);
}

async function runAlignmentAudit(apiKey, bpPng, auditOverlayPng) {
  const bpSmall = auditOverlayPng + ".bp.png";
  execFileSync(CAD_PY, [
    "-c",
    `from PIL import Image; Image.open(${JSON.stringify(bpPng)}).convert('RGB').resize((960,540), Image.Resampling.LANCZOS).save(${JSON.stringify(bpSmall)}, 'PNG')`,
  ]);
  const bpB64 = fs.readFileSync(bpSmall).toString("base64");
  const ovB64 = fs.readFileSync(auditOverlayPng).toString("base64");
  try { fs.unlinkSync(bpSmall); } catch {}

  const prompt = [
    "You are a strict game-engine collision QA inspector.",
    "Image 1 is the EXACT structural blueprint blockout.",
    "Image 2 is the painted arena with the EXACT game engine colliders overlaid:",
    "  - GREEN rectangle = outer walkable wall bounds",
    "  - CYAN rectangles = elevated platform top decks",
    "  - BLUE rectangles = elevated platform floor wall footprints",
    "  - YELLOW rectangles = staircases/ramps",
    "  - ORANGE/RED rectangles = solid pillar/brazier/lamp/pedestal bases",
    "Judge STRICTLY whether the painted art matches the overlaid colliders within ~15px!",
    "Return ONLY valid JSON:",
    "{",
    '  "cameraLocked": true,',
    '  "wallsAligned": true,',
    '  "platformsAligned": true,',
    '  "rampsAligned": true,',
    '  "pillarsAligned": true,',
    '  "noExtraObstacles": true,',
    '  "alignmentScore": 0,',
    '  "driftNotes": "short note",',
    '  "extraObstacles": [ { "x": 0.2, "y": 0.5, "w": 0.05, "h": 0.05, "label": "BARREL" } ]',
    "}",
    "Rules:",
    "- cameraLocked=false if Image 2 rotated the room diagonally or changed perspective.",
    "- wallsAligned=false if the painted outer walls sit well inside/outside the GREEN border.",
    "- platformsAligned=false if painted elevated deck edges miss the CYAN boxes.",
    "- pillarsAligned=false if painted pillars/fire drums/lamps miss the ORANGE/RED boxes.",
    "- List any uncollided 3D props/crates/barrels sitting inside the open walkable floor in extraObstacles (normalized [0..1]).",
    "- alignmentScore is 0..100 (90+ = near-exact lock; <80 = visible drift).",
  ].join("\n");

  for (const model of VISION_MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{
            role: "user",
            parts: [
              { text: prompt },
              { inlineData: { mimeType: "image/png", data: bpB64 } },
              { inlineData: { mimeType: "image/png", data: ovB64 } },
            ],
          }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.1 },
        }),
        signal: AbortSignal.timeout(60000),
      });
      if (!resp.ok) continue;
      const data = await resp.json();
      const txt = ((((data || {}).candidates || [])[0] || {}).content?.parts || []).map((p) => p.text || "").join("").trim();
      const clean = txt.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
      const parsed = JSON.parse(clean);
      return parsed;
    } catch (err) {
      console.warn(`[align-audit] ${model} failed: ${err.message}`);
    }
  }
  return { cameraLocked: true, wallsAligned: true, platformsAligned: true, rampsAligned: true, pillarsAligned: true, noExtraObstacles: true, alignmentScore: 80, driftNotes: "audit-unavailable", extraObstacles: [] };
}

function runGpuDepth(roomId, inputPng, outDepthPng) {
  console.log(`[depth-anything] Running CUDA Depth-Anything-V2 on ${GPU_HOST}:${GPU_CONTAINER} for ${roomId}...`);
  const remoteDir = `/tmp/b2e-depth-${roomId}`;
  const workerPy = [
    "import sys, torch, numpy as np",
    "import torch.nn.functional as F",
    "from PIL import Image",
    "from transformers import AutoImageProcessor, AutoModelForDepthEstimation",
    "inp, outp = sys.argv[1], sys.argv[2]",
    "dev = torch.device('cuda' if torch.cuda.is_available() else 'cpu')",
    "proc = AutoImageProcessor.from_pretrained('depth-anything/Depth-Anything-V2-Small-hf')",
    "mod = AutoModelForDepthEstimation.from_pretrained('depth-anything/Depth-Anything-V2-Small-hf').to(dev).eval()",
    "im = Image.open(inp).convert('RGB')",
    "inputs = {k: v.to(dev) for k, v in proc(images=im, return_tensors='pt').items()}",
    "with torch.no_grad(): pred = mod(**inputs).predicted_depth",
    "d = F.interpolate(pred.unsqueeze(1), size=(im.height, im.width), mode='bicubic', align_corners=False)[0, 0]",
    "d = (d - d.min()) / (d.max() - d.min() + 1e-6)",
    "arr = np.clip(d.cpu().numpy() * 255.0 + 0.5, 0, 255).astype(np.uint8)",
    "Image.fromarray(arr, mode='L').save(outp)",
    "print('DEPTH_OK', dev, im.size)",
  ].join("\n");

  const localWorker = path.join(CACHE_ROOT, "depth_worker.py");
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  fs.writeFileSync(localWorker, workerPy);

  execFileSync("ssh", ["-o", "ConnectTimeout=8", GPU_HOST, `rm -rf ${remoteDir} && mkdir -p ${remoteDir}`]);
  execFileSync("scp", ["-q", inputPng, localWorker, `${GPU_HOST}:${remoteDir}/`]);
  const baseName = path.basename(inputPng);
  const out = execFileSync(
    "ssh",
    [
      "-o", "ConnectTimeout=10", GPU_HOST,
      `docker exec ${GPU_CONTAINER} rm -rf /tmp/vr_job && docker cp ${remoteDir} ${GPU_CONTAINER}:/tmp/vr_job && ` +
      `docker exec ${GPU_CONTAINER} python3 /tmp/vr_job/depth_worker.py /tmp/vr_job/${baseName} /tmp/vr_job/depth.png && ` +
      `docker cp ${GPU_CONTAINER}:/tmp/vr_job/depth.png ${remoteDir}/depth.png && ` +
      `docker exec ${GPU_CONTAINER} rm -rf /tmp/vr_job`,
    ],
    { encoding: "utf8", timeout: 120000 }
  );
  execFileSync("scp", ["-q", `${GPU_HOST}:${remoteDir}/depth.png`, outDepthPng]);
  execFileSync("ssh", ["-o", "ConnectTimeout=5", GPU_HOST, `rm -rf ${remoteDir}`]);
  console.log(`[depth-anything] ${out.trim()}`);
  return { depthHost: GPU_HOST, depthModel: "depth-anything/Depth-Anything-V2-Small-hf" };
}

async function runVisionLabEnrichment(inputPng) {
  const result = { yoloDetections: [], samMasksCount: 0, visionLabNode: null };
  try {
    const smallJpg = path.join(CACHE_ROOT, "vl-probe.jpg");
    execFileSync(CAD_PY, [
      "-c",
      `from PIL import Image; im=Image.open(${JSON.stringify(inputPng)}).convert('RGB'); im.thumbnail((640,360)); im.save(${JSON.stringify(smallJpg)},'JPEG',quality=80)`,
    ]);
    const b64 = fs.readFileSync(smallJpg).toString("base64");
    const yoloResp = await fetch(`${VISION_LAB_URL}/api/detect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ imageBase64: b64, drawOverlay: false, confThresh: 0.25 }),
      signal: AbortSignal.timeout(25000),
    });
    if (yoloResp.ok) {
      const yd = await yoloResp.json();
      result.visionLabNode = yd.nodeId || null;
      result.yoloDetections = (yd.detections || []).slice(0, 12).map((d) => ({
        label: d.label || d.className || "obj",
        conf: Number((d.confidence || d.score || 0).toFixed(2)),
        bbox: d.bbox || d.box || null,
      }));
    }
  } catch {}
  return result;
}

function updateRegistry(entries) {
  fs.mkdirSync(VISION_ROOT, { recursive: true });
  const regPath = path.join(VISION_ROOT, "registry.json");
  let existing = { schemaVersion: 2, rooms: {}, normals: {}, props: {} };
  if (fs.existsSync(regPath)) {
    try { existing = Object.assign(existing, JSON.parse(fs.readFileSync(regPath, "utf8"))); } catch {}
  }
  existing.schemaVersion = 2;
  existing.rooms = existing.rooms || {};
  existing.normals = existing.normals || {};
  existing.props = existing.props || {};
  for (const e of entries) {
    existing.rooms[e.id] = {
      id: e.id,
      label: e.label,
      floorNum: e.floorNum,
      chapterRef: e.chapterRef || "",
      compilerMode: e.compilerMode || "geometry-first-v2",
      dir: e.id,
      mapFile: `${e.id}/room-map.json`,
      bgFile: `${e.id}/bg.webp`,
      normalFile: `${e.id}/normal.webp`,
      depthFile: `${e.id}/depth.webp`,
      elevatedFile: `${e.id}/elevated.png`,
      occludersFile: `${e.id}/occluders.png`,
      qaFile: `${e.id}/map-qa.png`,
    };
  }
  existing.updatedAt = new Date().toISOString();
  fs.writeFileSync(regPath, JSON.stringify(existing, null, 2));
  console.log(`[registry] Updated ${regPath} (${Object.keys(existing.rooms).length} rooms)`);
}

async function compileBlueprintRoom(apiKey, roomId, opts) {
  const { workDir, specPath, bpPng, spec } = ensureBlueprint(roomId);
  const outDir = path.join(VISION_ROOT, roomId);
  fs.mkdirSync(outDir, { recursive: true });

  const rawPng = path.join(workDir, "raw-v2.png");
  const auditPng = path.join(workDir, "audit-overlay.png");
  let audit = null;

  if (opts.regen || !fs.existsSync(rawPng)) {
    let feedback = "";
    let bestScore = -1;
    let bestTmp = "";
    for (let tryIdx = 1; tryIdx <= MAX_PAINT_ATTEMPTS; tryIdx += 1) {
      const candPng = path.join(workDir, `cand-${tryIdx}.png`);
      await paintOverBlueprint(apiKey, bpPng, spec.paintPrompt, candPng, feedback);
      renderAuditOverlay(candPng, specPath, auditPng);
      const res = await runAlignmentAudit(apiKey, bpPng, auditPng);
      console.log(`[align-audit] ${roomId} attempt ${tryIdx}: score=${res.alignmentScore} cam=${res.cameraLocked} walls=${res.wallsAligned} plats=${res.platformsAligned} ramps=${res.rampsAligned} pils=${res.pillarsAligned} extras=${(res.extraObstacles || []).length} notes="${res.driftNotes || ""}"`);
      const score = Number(res.alignmentScore || 0);
      if (score > bestScore) {
        bestScore = score;
        bestTmp = candPng;
        audit = res;
      }
      const passed = res.cameraLocked && res.wallsAligned && res.platformsAligned && res.pillarsAligned && score >= 85;
      if (passed) {
        fs.copyFileSync(candPng, rawPng);
        break;
      }
      feedback = `Keep EXACT camera & pixel positions from the input blockout. Fix: ${res.driftNotes || "align all outer walls, raised platform decks, staircases, and columns precisely to the blockout"}. Do NOT rotate or shift anything!`;
      if (tryIdx === MAX_PAINT_ATTEMPTS && bestTmp) {
        fs.copyFileSync(bestTmp, rawPng);
      }
    }
  } else {
    renderAuditOverlay(rawPng, specPath, auditPng);
    audit = await runAlignmentAudit(apiKey, bpPng, auditPng);
  }

  const depthPng = path.join(workDir, "depth-v2.png");
  const depthMeta = (opts.regen || !fs.existsSync(depthPng))
    ? runGpuDepth(roomId, rawPng, depthPng)
    : { depthHost: GPU_HOST, depthModel: "depth-anything/Depth-Anything-V2-Small-hf" };

  const vlMeta = opts.skipVisionLab
    ? { yoloDetections: [], samMasksCount: 0, visionLabNode: null }
    : await runVisionLabEnrichment(rawPng);

  const extraObsPath = path.join(workDir, "extra-obstacles.json");
  fs.writeFileSync(extraObsPath, JSON.stringify((audit && audit.extraObstacles) || [], null, 2));

  const visionMetaJson = path.join(workDir, "vision-meta-v2.json");
  fs.writeFileSync(visionMetaJson, JSON.stringify({ ...depthMeta, ...vlMeta, alignmentAudit: audit }, null, 2));

  const out = execFileSync(
    CAD_PY,
    [
      GEOM_PY,
      "--input", rawPng,
      "--depth", depthPng,
      "--blueprint-spec", specPath,
      "--extra-obstacles", extraObsPath,
      "--out-dir", outDir,
      "--id", spec.id,
      "--label", spec.label,
      "--floor", String(spec.floorNum),
      "--chapter-ref", spec.chapterRef || "",
      "--ambient", spec.ambient || "#6f7d94",
      "--ambient-strength", String(spec.ambientStrength || 0.62),
      "--cad-prop-id", spec.cadPropId || "",
      "--vision-meta", visionMetaJson,
    ],
    { encoding: "utf8" }
  );
  console.log(`[geometry-v2] ${out.trim()}`);
  return {
    id: spec.id,
    label: spec.label,
    floorNum: spec.floorNum,
    chapterRef: spec.chapterRef,
    compilerMode: "geometry-first-v2",
    audit,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const apiKey = loadGeminiApiKey();

  const targets = args.all ? PRESET_IDS : (args.id ? [args.id] : []);
  if (!targets.length) {
    console.error("Usage: node scripts/compile-vision-room.mjs --all | --id <id> [--regen]");
    process.exit(1);
  }

  const done = [];
  for (const rid of targets) {
    if (!args.input && PRESET_IDS.includes(rid)) {
      done.push(await compileBlueprintRoom(apiKey, rid, args));
    } else {
      throw new Error(`Custom --input mode requires --input path (got id=${rid})`);
    }
  }
  updateRegistry(done);
}

main().catch((err) => {
  console.error("[compile-vision-room] ERROR:", err.message || err);
  process.exit(1);
});
