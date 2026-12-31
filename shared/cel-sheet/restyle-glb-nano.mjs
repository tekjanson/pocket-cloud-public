#!/usr/bin/env node
/**
 * Identity-Locked GLB -> Blink the End / Nano Banana Painterly Cel Restyler.
 *
 * Reads original GLB pose sheets from <packDir>/orig-glb-backup/ (creating the
 * non-destructive backup on first run), repaints a cohesive Stage 1 character seed
 * using a family-matched Blink Nano style anchor, repaints every clip pose grid
 * using both the Stage 1 seed (identity lock) and the Blink anchor (style lock),
 * then slices, chroma-keys, registers every frame to the exact GLB silhouette &
 * footline, verifies IoU/alpha, and recompiles the canonical cel-sheet pack.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const COMPILER_PY = path.join(__dirname, "compile-cel-sheet.py");
const CEL_ROOT = path.join(os.homedir(), ".cluster", "data", "cel-sheets");
const VEO_CONFIG_PATH = path.join(os.homedir(), ".cluster", "data", "video-studio", ".veo-config.json");
const IMAGE_MODELS = ["gemini-3.1-flash-image-preview", "gemini-2.5-flash-image"];
const RESTYLE_VERSION = 2;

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
  throw new Error("Missing Gemini API key (env GEMINI_API_KEY or ~/.cluster/data/video-studio/.veo-config.json)");
}

function buildStyleDirection(packId, meta, isProp) {
  const base =
    "Bold tapered dark charcoal-purple ink outlines (#141016) with thicker outer contour and crisp interior linework; warm sunlit top-left key light with a soft golden rim highlight; cool slate-indigo ambient shadow washes (#2B3048); rich hand-painted gouache cel shading with subtle watercolor paper grain; high readability and clear separation between face, body, and limbs (never muddy dark gray, ZERO low-poly faceted triangles, ZERO 3D plastic shading).";
  if (isProp) {
    const id = String(packId || "").toLowerCase();
    if (/cyber|scifi|terminal|antenna|column|lamp|bridge|street|industrial|building|boston/.test(id)) {
      return `${base} Weathered industrial/sci-fi Blink the End environment prop texture: brushed painted steel plates, riveted panels, chipped dark enamel, subtle grime, concrete/iron struts, and crisp glowing teal or warm amber optics/bulbs (NO trees, NO bushes, NO wood grain unless present in Image 1).`;
    }
    return `${base} Hand-painted indie storybook environment prop texture: weathered wood grain, leafy brush clusters, mossy stone, carved bark, or softly glowing hand-painted embers/runes.`;
  }
  const fam = String((meta && meta.family) || "").toLowerCase();
  const id = String(packId || "").toLowerCase();
  if (/mech|drone|walker/.test(id) || fam === "mech") {
    return `${base} Tactile hand-painted industrial mecha surfaces: brushed painted armor plates, tiny rivets, worn edge chips, recessed mechanical joints, and crisp glowing lens/optic accents.`;
  }
  if (/knight|soldier|hero/.test(id) || (fam === "biped" && !/parasaurolophus/.test(id))) {
    return `${base} Classic Blink the End storybook adventurer look: crisp expressive painted face, layered cloth folds, leather straps, painted steel highlights, and heroic hand-inked silhouettes.`;
  }
  if (/wolf|fox|husky|shiba|alpaca|horse|stag|deer|cow|bull|donkey|rat/.test(id)) {
    return `${base} Soft hand-painted fur tufts and coat markings with natural layered value shifts, lively expressive animal eyes, warm nose/ear highlights, and crisp painted hooves or paws.`;
  }
  if (/shark|whale|dolphin|fish|orca|turtle|squid|octo|eel|ray|manta/.test(id)) {
    return `${base} Smooth aquatic painterly shading with glistening top-lit skin highlights, subtle painted fins/spots/stripes, cool underwater belly bounce light, and crisp expressive eyes.`;
  }
  return `${base} Organic hand-painted reptile/dinosaur/insect texture with subtle overlapping scales, dappled hides, or glossy segmented chitin, vivid expressive eyes, and crisp claws or feet.`;
}

function fileToInlinePart(filePath, mimeType = "image/png") {
  const buf = fs.readFileSync(filePath);
  return { inlineData: { mimeType, data: buf.toString("base64") } };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function generateGeminiImage({ apiKey, parts, aspectRatio = "1:1", imageSize = "1K" }) {
  let lastErr = null;
  for (const model of IMAGE_MODELS) {
    const isV3 = model.startsWith("gemini-3");
    const imageConfig = isV3 ? { aspectRatio, imageSize } : { aspectRatio };
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const delays = [5000, 15000, 30000];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: {
              responseModalities: ["IMAGE"],
              imageConfig,
            },
          }),
          signal: AbortSignal.timeout(90000),
        });
        if (!resp.ok) {
          const txt = await resp.text().catch(() => "");
          lastErr = new Error(`${model} HTTP ${resp.status}: ${txt.slice(0, 240)}`);
          if ((resp.status === 429 || resp.status === 503 || resp.status === 500) && attempt < 2) {
            await sleep(delays[attempt]);
            continue;
          }
          break;
        }
        const data = await resp.json();
        const cands = (data && data.candidates) || [];
        for (const cand of cands) {
          const cParts = (cand && cand.content && cand.content.parts) || [];
          for (const p of cParts) {
            const inline = p.inlineData || p.inline_data;
            if (inline && inline.data) {
              return {
                model,
                mimeType: inline.mimeType || inline.mime_type || "image/png",
                buffer: Buffer.from(inline.data, "base64"),
              };
            }
          }
        }
        lastErr = new Error(`${model} returned no image payload`);
      } catch (err) {
        lastErr = err;
        if (attempt < 2) {
          await sleep(delays[attempt]);
          continue;
        }
      }
    }
  }
  throw lastErr || new Error("Gemini image generation failed across all fallback models");
}

function runPy(code, args) {
  return execFileSync("python3", ["-c", code, ...args], {
    encoding: "utf8",
    maxBuffer: 25 * 1024 * 1024,
  });
}

function prepareBackup(packDir, packId) {
  const backupDir = path.join(packDir, "orig-glb-backup");
  fs.mkdirSync(backupDir, { recursive: true });
  const files = [`${packId}-cel12.png`, `${packId}-cel12.json`, "seed.png"];
  for (const fn of files) {
    const src = path.join(packDir, fn);
    const dst = path.join(backupDir, fn);
    if (!fs.existsSync(dst) && fs.existsSync(src)) {
      fs.copyFileSync(src, dst);
    }
  }
  const origMeta = JSON.parse(fs.readFileSync(path.join(backupDir, `${packId}-cel12.json`), "utf8"));
  return {
    backupDir,
    origAtlas: path.join(backupDir, `${packId}-cel12.png`),
    origMetaPath: path.join(backupDir, `${packId}-cel12.json`),
    origSeed: path.join(backupDir, "seed.png"),
    origMeta,
  };
}

function makeChromaGreenFile(srcPng, dstPng, size = 512) {
  const code = `
import sys
from PIL import Image
src, dst, sz = sys.argv[1], sys.argv[2], int(sys.argv[3])
im = Image.open(src).convert("RGBA")
bg = Image.new("RGBA", (sz, sz), (0, 255, 0, 255))
# Fit preserving aspect with gentle padding
max_side = int(round(sz * 0.90))
w, h = im.size
sc = min(max_side / max(1, w), max_side / max(1, h))
nw, nh = max(1, int(round(w * sc))), max(1, int(round(h * sc)))
resized = im.resize((nw, nh), Image.Resampling.LANCZOS)
ox, oy = (sz - nw) // 2, (sz - nh) // 2
bg.alpha_composite(resized, (ox, oy))
bg.convert("RGB").save(dst)
`;
  runPy(code, [srcPng, dstPng, String(size)]);
}

function cutoutSeedFile(rawNanoPng, outCutoutPng) {
  const code = `
import sys, importlib.util
from PIL import Image
raw_p, out_p, comp_py = sys.argv[1], sys.argv[2], sys.argv[3]
spec = importlib.util.spec_from_file_location("compile_cel_sheet", comp_py)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
im = Image.open(raw_p).convert("RGBA")
cut = mod.chroma_cutout(im, clear_interior=True, strict_green=False)
cut = mod.remove_specks(cut, min_pixels=24, alpha_thresh=24)
# Fit tightly inside 512x512 RGBA preserving aspect
bb = cut.split()[3].getbbox()
if bb:
    crop = cut.crop(bb)
    sc = min(460 / max(1, crop.width), 460 / max(1, crop.height))
    nw, nh = max(1, int(round(crop.width * sc))), max(1, int(round(crop.height * sc)))
    r = crop.resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
    canvas.alpha_composite(r, ((512 - nw) // 2, min(504 - nh, int(round(512 * 0.92)) - nh)))
    canvas.save(out_p)
else:
    cut.resize((512, 512), Image.Resampling.LANCZOS).save(out_p)
`;
  runPy(code, [rawNanoPng, outCutoutPng, COMPILER_PY]);
}

function evaluateSeedIoU(cutoutSeedPng, origSeedPng) {
  const code = `
import json, sys
from PIL import Image
new_p, old_p = sys.argv[1], sys.argv[2]
def norm_mask(p):
    im = Image.open(p).convert("RGBA")
    bb = im.split()[3].getbbox()
    if not bb:
        return [0] * (128 * 128)
    crop = im.crop(bb)
    sc = min(112.0 / max(1, crop.width), 112.0 / max(1, crop.height))
    nw, nh = max(1, int(round(crop.width * sc))), max(1, int(round(crop.height * sc)))
    r = crop.resize((nw, nh), Image.Resampling.LANCZOS)
    c = Image.new("RGBA", (128, 128), (0, 0, 0, 0))
    c.alpha_composite(r, ((128 - nw) // 2, (128 - nh) // 2))
    return list(c.split()[3].get_flattened_data())
mn = norm_mask(new_p)
mo = norm_mask(old_p)
nz = sum(1 for v in mn if v > 24)
inter = sum(1 for a, b in zip(mn, mo) if a > 24 and b > 24)
union = sum(1 for a, b in zip(mn, mo) if a > 24 or b > 24)
print(json.dumps({"iou": round(inter / max(1, union), 3), "alphaPct": round(100.0 * nz / (128 * 128), 2)}))
`;
  return JSON.parse(runPy(code, [cutoutSeedPng, origSeedPng]).trim());
}

function buildClipGridPng(origAtlas, origMetaPath, clipName, outGridPng) {
  const code = `
import json, sys
from PIL import Image
atlas_p, meta_p, cname, out_p = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
meta = json.load(open(meta_p, "r", encoding="utf-8"))
atlas = Image.open(atlas_p).convert("RGBA")
fw, fh = int(meta["frameW"]), int(meta["frameH"])
cols_a = int(meta.get("cols") or meta.get("frameCount") or 1)
frames = meta["clips"][cname]["frames"]
n = len(frames)
raw_frs = []
ux0, uy0, ux1, uy1 = fw, fh, 0, 0
for fidx in frames[:6]:
    sx = (int(fidx) % cols_a) * fw
    sy = (int(fidx) // cols_a) * fh
    fr = atlas.crop((sx, sy, sx + fw, sy + fh))
    raw_frs.append(fr)
    bb = fr.split()[3].getbbox()
    if bb:
        ux0, uy0 = min(ux0, bb[0]), min(uy0, bb[1])
        ux1, uy1 = max(ux1, bb[2]), max(uy1, bb[3])
if ux1 <= ux0 or uy1 <= uy0:
    ux0, uy0, ux1, uy1 = 0, 0, fw, fh
uw, uh = max(1, ux1 - ux0), max(1, uy1 - uy0)
ar = uw / float(uh)
# Exact aspect-matched rectangular grid leaves ZERO empty vertical sky bands
if n <= 4:
    gcols, grows, cw, ch, aspect = 2, 2, 512, 512, "1:1"
elif ar >= 2.0:
    gcols, grows, cw, ch, aspect = 2, 3, 704, 256, "16:9"
elif ar >= 1.35:
    gcols, grows, cw, ch, aspect = 2, 3, 640, 320, "4:3"
else:
    gcols, grows, cw, ch, aspect = 3, 2, 512, 512, "3:2"
target_w, target_h = cw * 0.86, ch * 0.84
sc = min(target_w / uw, target_h / uh)
nw, nh = max(1, int(round(uw * sc))), max(1, int(round(uh * sc)))
ox_in_cell = (cw - nw) // 2
oy_in_cell = (ch - nh) // 2
canvas = Image.new("RGBA", (gcols * cw, grows * ch), (0, 255, 0, 255))
for i, fr in enumerate(raw_frs[:gcols * grows]):
    cropped = fr.crop((ux0, uy0, ux1, uy1)).resize((nw, nh), Image.Resampling.LANCZOS)
    dx = (i % gcols) * cw + ox_in_cell
    dy = (i // gcols) * ch + oy_in_cell
    canvas.alpha_composite(cropped, (dx, dy))
canvas.convert("RGB").save(out_p)
print(json.dumps({"cols": gcols, "rows": grows, "count": min(len(raw_frs), gcols * grows), "aspectRatio": aspect, "unionBox": [ux0, uy0, ux1, uy1]}))
`;
  return JSON.parse(runPy(code, [origAtlas, origMetaPath, clipName, outGridPng]).trim());
}

function evaluateClipGrid(rawClipPng, origAtlas, origMetaPath, clipName, gcols, grows, seedCutoutPng) {
  const code = `
import json, sys, importlib.util
from PIL import Image
raw_p, atlas_p, meta_p, cname, gcols, grows, seed_p, comp_py = sys.argv[1:]
gcols, grows = int(gcols), int(grows)
spec = importlib.util.spec_from_file_location("compile_cel_sheet", comp_py)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
meta = json.load(open(meta_p, "r", encoding="utf-8"))
atlas = Image.open(atlas_p).convert("RGBA")
fw, fh = int(meta["frameW"]), int(meta["frameH"])
cols_a = int(meta.get("cols") or meta.get("frameCount") or 1)
frames = meta["clips"][cname]["frames"]
raw = Image.open(raw_p).convert("RGBA")
max_w = gcols * 704
if raw.width > max_w:
    raw = raw.resize((max_w, max(1, int(round(raw.height * (max_w / raw.width))))), Image.Resampling.LANCZOS)
rw, rh = raw.size
cw, ch = rw / gcols, rh / grows
seed_rgba = Image.open(seed_p).convert("RGBA") if seed_p else None
ious, alphas = [], []
for i, fidx in enumerate(frames[:gcols * grows]):
    x0, y0 = int(round((i % gcols) * cw)), int(round((i // gcols) * ch))
    x1, y1 = int(round(((i % gcols) + 1) * cw)), int(round(((i // gcols) + 1) * ch))
    cell = raw.crop((x0, y0, x1, y1))
    cut = mod.chroma_cutout(cell, clear_interior=True, strict_green=False)
    cut = mod.remove_specks(cut, min_pixels=20, alpha_thresh=24)
    bb = cut.split()[3].getbbox()
    orig_fr = atlas.crop(((int(fidx) % cols_a) * fw, (int(fidx) // cols_a) * fh, (int(fidx) % cols_a) * fw + fw, (int(fidx) // cols_a) * fh + fh))
    obb = orig_fr.split()[3].getbbox()
    if not bb:
        alphas.append(0.0)
        ious.append(0.0)
        continue
    crop = cut.crop(bb)
    # Register repainted sprite onto original GLB frame bbox + footline
    reg = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    if obb:
        ox0, oy0, ox1, oy1 = obb
        ocx = (ox0 + ox1) * 0.5
        oh = max(16, oy1 - oy0)
        ow = max(16, ox1 - ox0)
        sc = min(oh / max(1, crop.height), (ow * 1.18) / max(1, crop.width))
        nw, nh = max(1, int(round(crop.width * sc))), max(1, int(round(crop.height * sc)))
        r = crop.resize((nw, nh), Image.Resampling.LANCZOS)
        px = int(round(ocx - nw * 0.5))
        py = int(round(oy1 - nh))
        px = max(6, min(fw - 6 - nw, px))
        py = max(6, min(fh - 6 - nh, py))
        reg.alpha_composite(r, (px, py))
    else:
        sc = min((fw - 24) / max(1, crop.width), (fh - 24) / max(1, crop.height))
        nw, nh = max(1, int(round(crop.width * sc))), max(1, int(round(crop.height * sc)))
        reg.alpha_composite(crop.resize((nw, nh), Image.Resampling.LANCZOS), ((fw - nw) // 2, (fh - nh) // 2))
    # Compute alphaPct and silhouette IoU at 128x128 for speed
    m_new = list(reg.split()[3].resize((128, 128)).get_flattened_data())
    m_old = list(orig_fr.split()[3].resize((128, 128)).get_flattened_data())
    nz = sum(1 for v in m_new if v > 24)
    inter = sum(1 for a, b in zip(m_new, m_old) if a > 24 and b > 24)
    union = sum(1 for a, b in zip(m_new, m_old) if a > 24 or b > 24)
    alphas.append(round(100.0 * nz / (128 * 128), 2))
    ious.append(round(inter / max(1, union), 3))
print(json.dumps({"minAlphaPct": min(alphas) if alphas else 0, "meanIoU": round(sum(ious) / max(1, len(ious)), 3), "alphas": alphas, "ious": ious}))
`;
  return JSON.parse(runPy(code, [rawClipPng, origAtlas, origMetaPath, clipName, String(gcols), String(grows), seedCutoutPng || "", COMPILER_PY]).trim());
}

function recompileRestyledPack({ packDir, packId, origAtlas, origMetaPath, clipCacheMap, seedCutoutPng, isProp, restyleModel, clipQaMap, seedIoU }) {
  const cfgPath = path.join(packDir, "restyle-cache", "recompile-cfg.json");
  fs.writeFileSync(cfgPath, JSON.stringify({
    packDir, packId, origAtlas, origMetaPath, clipCacheMap, seedCutoutPng,
    isProp, restyleModel, restyleVersion: RESTYLE_VERSION, clipQaMap, seedIoU: seedIoU ?? null,
    compilerPy: COMPILER_PY,
  }, null, 2));

  const code = `
import json, math, os, sys, importlib.util
from datetime import datetime, timezone
from PIL import Image
cfg = json.load(open(sys.argv[1], "r", encoding="utf-8"))
spec = importlib.util.spec_from_file_location("compile_cel_sheet", cfg["compilerPy"])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

meta = json.load(open(cfg["origMetaPath"], "r", encoding="utf-8"))
orig_atlas = Image.open(cfg["origAtlas"]).convert("RGBA")
fw, fh = int(meta["frameW"]), int(meta["frameH"])
cols_a = int(meta.get("cols") or meta.get("frameCount") or 1)
total_frames = int(meta.get("frameCount") or 0)
placed_frames = [None] * total_frames
frame_labels = [""] * total_frames
is_prop = bool(cfg["isProp"])

def register_cell(cell_rgba, orig_fr):
    cut = mod.chroma_cutout(cell_rgba, clear_interior=True, strict_green=False)
    cut = mod.remove_specks(cut, min_pixels=20, alpha_thresh=24)
    bb = cut.split()[3].getbbox()
    reg = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    if not bb:
        return reg
    crop = cut.crop(bb)
    obb = orig_fr.split()[3].getbbox()
    if obb:
        ox0, oy0, ox1, oy1 = obb
        ocx = (ox0 + ox1) * 0.5
        oh = max(16, oy1 - oy0)
        ow = max(16, ox1 - ox0)
        sc = min(oh / max(1, crop.height), (ow * 1.18) / max(1, crop.width))
        nw, nh = max(1, int(round(crop.width * sc))), max(1, int(round(crop.height * sc)))
        r = crop.resize((nw, nh), Image.Resampling.LANCZOS)
        px = max(6, min(fw - 6 - nw, int(round(ocx - nw * 0.5))))
        py = max(6, min(fh - 6 - nh, int(round(oy1 - nh))))
        reg.alpha_composite(r, (px, py))
    else:
        sc = min((fw - 24) / max(1, crop.width), (fh - 24) / max(1, crop.height))
        nw, nh = max(1, int(round(crop.width * sc))), max(1, int(round(crop.height * sc)))
        reg.alpha_composite(crop.resize((nw, nh), Image.Resampling.LANCZOS), ((fw - nw) // 2, (fh - nh) // 2))
    return reg

for cname, entry in cfg["clipCacheMap"].items():
    if cname not in meta["clips"]:
        continue
    raw_p = entry["rawPath"] if isinstance(entry, dict) else entry
    frames = meta["clips"][cname]["frames"]
    n = len(frames)
    if isinstance(entry, dict):
        gcols, grows = int(entry["cols"]), int(entry["rows"])
    else:
        gcols, grows = (2, 2) if n <= 4 else (3, 2)
    raw = Image.open(raw_p).convert("RGBA")
    max_w = gcols * 704
    if raw.width > max_w:
        raw = raw.resize((max_w, max(1, int(round(raw.height * (max_w / raw.width))))), Image.Resampling.LANCZOS)
    cw, ch = raw.width / gcols, raw.height / grows
    for i, fidx in enumerate(frames[:gcols * grows]):
        fidx = int(fidx)
        x0, y0 = int(round((i % gcols) * cw)), int(round((i // gcols) * ch))
        x1, y1 = int(round(((i % gcols) + 1) * cw)), int(round(((i // gcols) + 1) * ch))
        cell = raw.crop((x0, y0, x1, y1))
        orig_fr = orig_atlas.crop(((fidx % cols_a) * fw, (fidx // cols_a) * fh, (fidx % cols_a) * fw + fw, (fidx // cols_a) * fh + fh))
        placed_frames[fidx] = register_cell(cell, orig_fr)
        frame_labels[fidx] = f"{cname}_{i}"

for i in range(total_frames):
    if placed_frames[i] is None:
        placed_frames[i] = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))

# Seed cutout for color harmonization and Vault portrait
if is_prop:
    seed_img = placed_frames[0]
else:
    seed_img = Image.open(cfg["seedCutoutPng"]).convert("RGBA") if cfg.get("seedCutoutPng") and os.path.exists(cfg["seedCutoutPng"]) else placed_frames[0]

# Gentle luminance harmonization toward Stage 1 seed
harmonized, lum_factor = mod.harmonize_to_seed(placed_frames, seed_img, is_vfx=False)
placed_frames = harmonized

# Rebuild atlas
cols = int(meta.get("cols") or math.ceil(math.sqrt(total_frames)))
rows = int(meta.get("rows") or math.ceil(total_frames / cols))
atlas = Image.new("RGBA", (cols * fw, rows * fh), (0, 0, 0, 0))
new_frames_meta = []
for i, fr in enumerate(placed_frames):
    atlas.alpha_composite(fr, ((i % cols) * fw, (i // cols) * fh))
    st = mod.frame_stats(fr)
    st["index"] = i
    orig_fm = meta["frames"][i] if i < len(meta.get("frames", [])) else {}
    lm = mod.extract_frame_landmarks(fr, fw, fh)
    if isinstance(orig_fm.get("landmarks"), dict) and orig_fm["landmarks"].get("boneLandmarks"):
        lm["boneLandmarks"] = orig_fm["landmarks"]["boneLandmarks"]
    st["landmarks"] = lm
    new_frames_meta.append(st)

pack_dir = cfg["packDir"]
pid = cfg["packId"]
mod._save_atlas_png(atlas, os.path.join(pack_dir, f"{pid}-cel12.png"), quantize=True)

# Save clean transparent seed.png
seed_out = os.path.join(pack_dir, "seed.png")
if is_prop:
    placed_frames[0].save(seed_out)
else:
    seed_img.save(seed_out)

# Update metadata JSON preserving clips/fps/loop/biome/label/family
now_iso = datetime.now(timezone.utc).isoformat()
meta["sourceType"] = "glb-prop-nano" if is_prop else "glb-nano-restyle"
meta["restyleVersion"] = int(cfg["restyleVersion"])
meta["restyleModel"] = cfg["restyleModel"]
meta["restyledAt"] = now_iso
meta["restyleQa"] = cfg["clipQaMap"]
if cfg.get("seedIoU") is not None:
    meta["restyleSeedIoU"] = round(float(cfg["seedIoU"]), 3)
meta["luminanceFactor"] = round(float(lum_factor), 3)
meta["frames"] = new_frames_meta
with open(os.path.join(pack_dir, f"{pid}-cel12.json"), "w", encoding="utf-8") as f:
    json.dump(meta, f, indent=2)

# Rebuild QA contact sheet & animated WebP preview
tpl_stub = {"id": meta.get("template") or "quadruped-12", "clips": meta.get("clips") or {}, "anchor": meta.get("anchor") or {"x": 0.5, "y": 0.92}}
mod.build_qa_sheet(placed_frames, tpl_stub, fw, fh, os.path.join(pack_dir, f"{pid}-cel12-qa.png"), clips_override=meta.get("clips"), frame_labels=frame_labels)
first_clip = next(iter((meta.get("clips") or {}).values()), None)
preview_clip = meta["clips"].get("run") or meta["clips"].get("walk") or meta["clips"].get("idle") or first_clip
if preview_clip:
    mod.build_webp_preview(placed_frames, tpl_stub, os.path.join(pack_dir, f"{pid}-cel12-preview.webp"), clip_def=preview_clip)

# Update spec.json
spec_p = os.path.join(pack_dir, "spec.json")
spec_obj = json.load(open(spec_p, "r", encoding="utf-8")) if os.path.exists(spec_p) else {"id": pid}
spec_obj["sourceType"] = meta["sourceType"]
spec_obj["restyleVersion"] = meta["restyleVersion"]
spec_obj["restyledAt"] = now_iso
with open(spec_p, "w", encoding="utf-8") as f:
    json.dump(spec_obj, f, indent=2)
print(json.dumps({"ok": True, "id": pid, "sourceType": meta["sourceType"], "frames": total_frames}))
`;
  return JSON.parse(runPy(code, [cfgPath]).trim());
}

export async function restyleGlbPackToNano({ packId, celRoot = CEL_ROOT, force = false }) {
  const apiKey = loadGeminiApiKey();
  const packDir = path.join(celRoot, packId);
  if (!fs.existsSync(path.join(packDir, `${packId}-cel12.json`))) {
    throw new Error(`Pack not found: ${packId}`);
  }
  const curMeta = JSON.parse(fs.readFileSync(path.join(packDir, `${packId}-cel12.json`), "utf8"));
  if (!force && curMeta.restyleVersion >= RESTYLE_VERSION && /^glb-(prop-)?nano/.test(String(curMeta.sourceType || ""))) {
    return { id: packId, status: "skipped-already-restyled", sourceType: curMeta.sourceType };
  }

  const { origAtlas, origMetaPath, origSeed, origMeta } = prepareBackup(packDir, packId);
  const isProp = origMeta.sourceType === "glb-prop-bake" || packId.startsWith("prop-");
  const cacheDir = path.join(packDir, "restyle-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const styleDir = buildStyleDirection(packId, origMeta, isProp);

  let usedModel = IMAGE_MODELS[0];
  let seedCutoutPng = "";
  let seedGreenPng = "";
  let seedIoU = null;

  // Stage 1: Zero-bleed self-only seed repaint (NO foreign creature anchor image!)
  if (!isProp) {
    const rawSeedNano = path.join(cacheDir, "seed-nano.png");
    seedCutoutPng = path.join(cacheDir, "nano-seed-cutout.png");
    seedGreenPng = path.join(cacheDir, "nano-seed-green.png");
    const origSeedGreen = path.join(cacheDir, "orig-seed-green.png");
    makeChromaGreenFile(origSeed, origSeedGreen, 512);
    const label = origMeta.label || packId;

    let bestSeedBuf = null;
    let bestSeedScore = -1;
    let bestSeedQa = null;
    const maxSeedAttempts = 2;
    for (let attempt = 0; attempt < maxSeedAttempts; attempt += 1) {
      const needGen = force || attempt > 0 || !fs.existsSync(rawSeedNano);
      if (needGen) {
        const prompt = [
          `Repaint the EXACT subject in Image 1 ("${label}", ${origMeta.family || "creature"}) into a cohesive hand-inked painterly 2D indie game sprite (Blink the End art style).`,
          `ART STYLE: ${styleDir}`,
          "CRITICAL IDENTITY LOCK: Keep the EXACT species, body shape, head, tail, limbs/wings/fins/wheels/turret count, markings, primary color palette, silhouette, proportions, pose, and facing direction of Image 1! DO NOT invent extra limbs, claws, horns, stingers, armor pauldrons, or swap species.",
          "Output ONLY the single crisp sprite centered on a completely flat, solid uniform #00FF00 chroma green background. NO ground shadow, NO floor, NO text, NO borders, NO glow halo.",
        ].join(" ");
        const res = await generateGeminiImage({
          apiKey,
          aspectRatio: "1:1",
          imageSize: "1K",
          parts: [
            fileToInlinePart(origSeedGreen),
            { text: prompt },
          ],
        });
        usedModel = res.model;
        fs.writeFileSync(rawSeedNano, res.buffer);
      }
      cutoutSeedFile(rawSeedNano, seedCutoutPng);
      const sqa = evaluateSeedIoU(seedCutoutPng, origSeed);
      const score = sqa.alphaPct >= 2.0 ? sqa.iou : sqa.iou * 0.1;
      if (score > bestSeedScore) {
        bestSeedScore = score;
        bestSeedQa = sqa;
        bestSeedBuf = fs.readFileSync(rawSeedNano);
      }
      if (sqa.alphaPct >= 2.0 && sqa.iou >= 0.65) break;
      if (attempt < maxSeedAttempts - 1) {
        console.warn(`[restyle] ${packId}/seed weak QA (alpha=${sqa.alphaPct}%, IoU=${sqa.iou}) — retrying`);
      }
    }
    if (bestSeedBuf) {
      fs.writeFileSync(rawSeedNano, bestSeedBuf);
      cutoutSeedFile(rawSeedNano, seedCutoutPng);
    }
    seedIoU = bestSeedQa ? bestSeedQa.iou : null;
    makeChromaGreenFile(seedCutoutPng, seedGreenPng, 512);
  }

  // Stage 2: Per-clip pose-locked grid repaint (ONLY orig pose grid + OWN Nano seed — ZERO foreign anchor!)
  const clipNames = Object.keys(origMeta.clips || {});
  const clipCacheMap = {};
  const clipQaMap = {};
  const label = origMeta.label || packId;

  for (const cname of clipNames) {
    const rawClipPng = path.join(cacheDir, `clip-${cname}-nano.png`);
    const gridPng = path.join(cacheDir, `orig-grid-${cname}.png`);
    const gridInfo = buildClipGridPng(origAtlas, origMetaPath, cname, gridPng);
    const aspectRatio = gridInfo.aspectRatio || (gridInfo.count <= 4 ? "1:1" : "3:2");
    const imageSize = "1K";

    let bestQa = null;
    let bestScore = -1;
    let bestBuf = null;
    let bestCols = gridInfo.cols;
    let bestRows = gridInfo.rows;
    const maxAttempts = 2;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const needGen = force || attempt > 0 || !fs.existsSync(rawClipPng);
      if (needGen) {
        const promptParts = isProp
          ? [
              fileToInlinePart(gridPng),
              {
                text: `Repaint EVERY cell of the exact ${gridInfo.cols}x${gridInfo.rows} turnaround grid in Image 1 ("${label}" game prop) into a cohesive hand-inked painterly 2D game sprite sheet. ART STYLE: ${styleDir} STRICT LOCK: Keep the EXACT prop object, proportions, angle, silhouette, and slot position of EVERY cell in the invisible ${gridInfo.cols}x${gridInfo.rows} grid (${gridInfo.count} total sprites, ONE single crisp sprite per cell). Solid flat uniform #00FF00 chroma green background everywhere. NO grid lines, NO borders, NO cast floor shadows, NO characters, NO text.`,
              },
            ]
          : [
              fileToInlinePart(gridPng),
              fileToInlinePart(seedGreenPng),
              {
                text: `Repaint EVERY cell of the exact ${gridInfo.cols}x${gridInfo.rows} animation pose grid in Image 1 ("${label}", clip "${cname}"). There are EXACTLY ${gridInfo.count} sprites total (${gridInfo.cols} columns x ${gridInfo.rows} rows). Each rectangular cell contains EXACTLY ONE single crisp sprite — ZERO duplicate mini-sprites, ZERO stacked sub-rows, ZERO 3x3 grids, ZERO onion-skin ghosts. Match the EXACT character identity, species, colors, markings, face, linework, and painterly hand-inked shading of Image 2 (which is the SAME "${label}"!). ART STYLE: ${styleDir} STRICT POSE LOCK: Keep every sprite centered inside its exact invisible ${gridInfo.cols}x${gridInfo.rows} cell matching Image 1's exact pose, limb placement, tail angle, head tilt, scale, and facing direction. Solid flat uniform #00FF00 chroma green background everywhere. NO grid lines, NO borders, NO cast shadows, NO text, NO extra limbs, NO foreign anatomy.`,
              },
            ];
        const res = await generateGeminiImage({ apiKey, aspectRatio, imageSize, parts: promptParts });
        usedModel = res.model;
        fs.writeFileSync(rawClipPng, res.buffer);
      }
      let qa = evaluateClipGrid(rawClipPng, origAtlas, origMetaPath, cname, gridInfo.cols, gridInfo.rows, seedCutoutPng);
      let cCols = gridInfo.cols;
      let cRows = gridInfo.rows;
      if (gridInfo.count > 4 && gridInfo.cols !== gridInfo.rows && qa.meanIoU < 0.62) {
        const altQa = evaluateClipGrid(rawClipPng, origAtlas, origMetaPath, cname, gridInfo.rows, gridInfo.cols, seedCutoutPng);
        if (altQa.meanIoU > qa.meanIoU + 0.08) {
          qa = altQa;
          cCols = gridInfo.rows;
          cRows = gridInfo.cols;
        }
      }
      const score = qa.minAlphaPct >= 1.0 ? qa.meanIoU : qa.meanIoU * 0.25;
      if (score > bestScore) {
        bestScore = score;
        bestQa = qa;
        bestCols = cCols;
        bestRows = cRows;
        bestBuf = fs.readFileSync(rawClipPng);
      }
      if (qa.minAlphaPct >= 1.5 && qa.meanIoU >= 0.48) break;
      if (attempt < maxAttempts - 1) {
        console.warn(`[restyle] ${packId}/${cname} weak QA (minAlpha=${qa.minAlphaPct}%, IoU=${qa.meanIoU}) — retrying`);
      }
    }
    if (bestBuf) fs.writeFileSync(rawClipPng, bestBuf);
    clipCacheMap[cname] = { rawPath: rawClipPng, cols: bestCols, rows: bestRows };
    clipQaMap[cname] = bestQa;
  }

  // Stage 3: Deterministic pose-locked recompile
  const compiled = recompileRestyledPack({
    packDir, packId, origAtlas, origMetaPath, clipCacheMap, seedCutoutPng,
    isProp, restyleModel: usedModel, clipQaMap, seedIoU,
  });
  const ious = Object.values(clipQaMap).map((q) => q.meanIoU);
  const meanIoU = ious.length ? Number((ious.reduce((a, b) => a + b, 0) / ious.length).toFixed(3)) : 0;
  return {
    id: packId,
    status: "ok",
    sourceType: compiled.sourceType,
    model: usedModel,
    clips: clipNames.length,
    frames: compiled.frames,
    seedIoU,
    meanIoU,
    clipQa: clipQaMap,
  };
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) { out[k] = next; i += 1; }
    else { out[k] = true; }
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseCliArgs(process.argv);
  if (!args.id) {
    console.error("Usage: node shared/cel-sheet/restyle-glb-nano.mjs --id <packId> [--force]");
    process.exit(1);
  }
  restyleGlbPackToNano({ packId: String(args.id), force: Boolean(args.force) })
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((err) => { console.error("[restyle error]", err.message || err); process.exit(1); });
}
