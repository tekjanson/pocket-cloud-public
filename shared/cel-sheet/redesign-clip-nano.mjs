#!/usr/bin/env node
/**
 * Reusable Biomechanical Clip Redesigner (shared/cel-sheet/redesign-clip-nano.mjs).
 *
 * Replaces a single weak/broken clip inside an existing cel-sheet pack without
 * disturbing any other clip. Supports 4 modes:
 *   - serpentine-slither : 6-frame traveling horizontal S-wave slither guide -> Gemini Nano repaint
 *   - aquatic-swim       : 6-frame dynamic lateral S-curve swimming shark/fish guide -> Gemini Nano repaint
 *   - rescale-jump       : deterministic Pillow rescale + parabolic jump arc (fixes clip-scale-collapse)
 *   - pad-clip           : deterministic Pillow inward margin padding (fixes border-clip)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const COMPILER_PY = path.join(__dirname, "compile-cel-sheet.py");
const GRADER_PY = path.join(__dirname, "grade-animation-quality.py");
const CEL_ROOT = path.join(os.homedir(), ".cluster", "data", "cel-sheets");
const VEO_CONFIG_PATH = path.join(os.homedir(), ".cluster", "data", "video-studio", ".veo-config.json");
const IMAGE_MODELS = ["gemini-3.1-flash-image-preview", "gemini-2.5-flash-image"];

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
  throw new Error("Missing Gemini API key");
}

function fileToInlinePart(filePath, mimeType = "image/png") {
  return { inlineData: { mimeType, data: fs.readFileSync(filePath).toString("base64") } };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function generateGeminiImage({ apiKey, parts, aspectRatio = "16:9", imageSize = "1K" }) {
  let lastErr = null;
  for (const model of IMAGE_MODELS) {
    const isV3 = model.startsWith("gemini-3");
    const imageConfig = isV3 ? { aspectRatio, imageSize } : { aspectRatio };
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const delays = [4000, 12000, 25000];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: { responseModalities: ["IMAGE"], imageConfig },
          }),
          signal: AbortSignal.timeout(90000),
        });
        if (!resp.ok) {
          const txt = await resp.text().catch(() => "");
          lastErr = new Error(`${model} HTTP ${resp.status}: ${txt.slice(0, 220)}`);
          if ((resp.status === 429 || resp.status === 503 || resp.status === 500) && attempt < 2) {
            await sleep(delays[attempt]);
            continue;
          }
          break;
        }
        const data = await resp.json();
        const cands = (data && data.candidates) || [];
        for (const cand of cands) {
          for (const p of (cand && cand.content && cand.content.parts) || []) {
            const inline = p.inlineData || p.inline_data;
            if (inline && inline.data) {
              return { model, buffer: Buffer.from(inline.data, "base64") };
            }
          }
        }
        lastErr = new Error(`${model} returned no image`);
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await sleep(delays[attempt]);
      }
    }
  }
  throw lastErr || new Error("Gemini image generation failed");
}

function runPy(code, args) {
  return execFileSync("python3", ["-c", code, ...args], { encoding: "utf8", maxBuffer: 25 * 1024 * 1024 });
}

function makeChromaGreenSeed(srcPng, dstPng, size = 512) {
  runPy(`
import sys
from PIL import Image
src, dst, sz = sys.argv[1], sys.argv[2], int(sys.argv[3])
im = Image.open(src).convert("RGBA")
bg = Image.new("RGBA", (sz, sz), (0, 255, 0, 255))
bb = im.split()[3].getbbox()
if bb: im = im.crop(bb)
sc = min(sz * 0.86 / max(1, im.width), sz * 0.86 / max(1, im.height))
nw, nh = max(1, int(round(im.width * sc))), max(1, int(round(im.height * sc)))
bg.alpha_composite(im.resize((nw, nh), Image.Resampling.LANCZOS), ((sz - nw) // 2, (sz - nh) // 2))
bg.convert("RGB").save(dst)
`, [srcPng, dstPng, String(size)]);
}

function buildSerpentineGuide(outPng, isCobra) {
  runPy(`
import math, sys
from PIL import Image, ImageDraw
out_p, is_cobra = sys.argv[1], sys.argv[2] == "1"
cols, rows, cw, ch = 2, 3, 704, 256
canvas = Image.new("RGB", (cols * cw, rows * ch), (0, 255, 0))
draw = ImageDraw.Draw(canvas)
# 6 phase-stepped horizontal slithering S-waves grounded along belly baseline
for i in range(6):
    gx, gy = (i % cols) * cw, (i // cols) * ch
    phase = (i / 6.0) * math.tau
    base_y = gy + int(ch * 0.80)
    # Slight forward-backward weight shift makes silhouette delta strong across frames
    x_shift = math.sin(phase) * 28.0
    x_start = gx + 70 + x_shift
    x_end = gx + cw - 115 + x_shift * 0.4
    pts = []
    segs = 28
    for k in range(segs + 1):
        t = k / float(segs)  # 0 = tail tip, 1 = neck
        x = x_start + t * (x_end - x_start)
        # Traveling hump wave lifting parts of the belly slightly in alternating arches
        wave = math.sin(t * math.tau * 1.45 - phase)
        arch = max(0.0, wave) * (46.0 if not is_cobra else 42.0) * (1.0 - 0.15 * t)
        # Lateral drop dip on troughs for grounded contact feel
        dip = -min(0.0, wave) * 6.0
        # Raise head slightly at front
        head_lift = (34.0 if is_cobra else 20.0) * (max(0.0, (t - 0.78) / 0.22) ** 1.4)
        y = base_y - arch - head_lift + dip
        pts.append((x, y))
    # Draw tapered body outline + warm slate fill (clear dark guide, zero green)
    for k in range(len(pts) - 1):
        t = k / float(len(pts) - 1)
        rad = int(round(6 + 24 * math.sin(math.pow(t, 0.72) * math.pi * 0.86)))
        x0, y0 = pts[k]
        x1, y1 = pts[k + 1]
        draw.ellipse([x0 - rad - 3, y0 - rad - 3, x0 + rad + 3, y0 + rad + 3], fill=(24, 24, 30))
    for k in range(len(pts) - 1):
        t = k / float(len(pts) - 1)
        rad = int(round(6 + 24 * math.sin(math.pow(t, 0.72) * math.pi * 0.86)))
        x0, y0 = pts[k]
        x1, y1 = pts[k + 1]
        col = (70, 128, 120) if k % 4 < 2 else (95, 148, 122)
        draw.ellipse([x0 - rad, y0 - rad, x0 + rad, y0 + rad], fill=col)
    # Draw head facing right (slightly flared hood silhouette if cobra)
    hx, hy = pts[-1]
    if is_cobra:
        hood_w = 24 + int(4 * math.cos(phase))
        draw.ellipse([hx - 30, hy - 22, hx + 18, hy + 24], fill=(24, 24, 30))
        draw.ellipse([hx - 26, hy - 18, hx + 14, hy + 20], fill=(170, 152, 92))
    draw.ellipse([hx - 14, hy - 17, hx + 40, hy + 13], fill=(24, 24, 30))
    draw.ellipse([hx - 10, hy - 13, hx + 36, hy + 9], fill=(88, 146, 126))
    draw.polygon([(hx + 22, hy - 2), (hx + 52, hy + 3), (hx + 46, hy + 6), (hx + 22, hy + 3)], fill=(190, 60, 60))
    draw.ellipse([hx + 14, hy - 9, hx + 22, hy - 1], fill=(240, 210, 70))
canvas.save(out_p)
`, [outPng, isCobra ? "1" : "0"]);
}

function buildAquaticSwimGuide(outPng) {
  runPy(`
import math, sys
from PIL import Image, ImageDraw
out_p = sys.argv[1]
cols, rows, cw, ch = 2, 3, 704, 256
canvas = Image.new("RGB", (cols * cw, rows * ch), (0, 255, 0))
draw = ImageDraw.Draw(canvas)
# 6 phase-stepped dynamic swimming shark silhouettes: big tail fluke sweep & sinuous body arc
for i in range(6):
    gx, gy = (i % cols) * cw, (i // cols) * ch
    phase = (i / 6.0) * math.tau
    cy = gy + ch * 0.54
    tail_swing = math.sin(phase) * 58.0
    nose_bob = math.cos(phase) * 18.0
    body_arch = -math.sin(phase) * 24.0
    x_shift = math.sin(phase) * 20.0
    tx = gx + 100 + x_shift
    mx = gx + 340 + x_shift * 0.5
    nx = gx + 585 + x_shift * 0.2
    ty = cy + tail_swing
    my = cy + body_arch
    ny = cy + nose_bob
    # Curved spine points
    pts = []
    segs = 24
    for k in range(segs + 1):
        t = k / float(segs)
        # Quadratic bezier tail->mid->nose
        x = (1 - t)**2 * tx + 2 * (1 - t) * t * mx + t**2 * nx
        y = (1 - t)**2 * ty + 2 * (1 - t) * t * my + t**2 * ny
        # Torpedo shark profile thickest around t=0.62
        r = int(round(10 + 44 * math.sin(math.pow(t, 0.85) * math.pi)))
        pts.append((x, y, r))
    # Dorsal fin
    dx, dy, dr = pts[15]
    dorsal = [(dx - 38, dy - dr + 10), (dx - 16, dy - dr - 52 + tail_swing * 0.15), (dx + 28, dy - dr + 10)]
    draw.polygon(dorsal, fill=(24, 24, 30))
    # Pectoral fin swinging subtly
    px0, py0, pr0 = pts[17]
    pec_drop = 58 + math.sin(phase + 0.8) * 18
    pec = [(px0 - 18, py0 + pr0 - 12), (px0 - 52, py0 + pr0 + pec_drop), (px0 + 18, py0 + pr0 - 6)]
    draw.polygon(pec, fill=(24, 24, 30))
    # Sweeping crescent tail fluke
    fx, fy, _ = pts[0]
    fluke = [
        (fx + 14, fy),
        (fx - 46, fy - 64 + tail_swing * 0.2),
        (fx - 18, fy),
        (fx - 38, fy + 48 + tail_swing * 0.2),
    ]
    draw.polygon(fluke, fill=(24, 24, 30))
    for x, y, r in pts:
        draw.ellipse([x - r - 3, y - r - 3, x + r + 3, y + r + 3], fill=(24, 24, 30))
    # Interior muted shark tones
    draw.polygon([(p[0], p[1]) for p in [(dorsal[0][0]+3, dorsal[0][1]), (dorsal[1][0], dorsal[1][1]+4), (dorsal[2][0]-3, dorsal[2][1])]], fill=(92, 108, 126))
    draw.polygon([(pec[0][0]+2, pec[0][1]), (pec[1][0]+3, pec[1][1]-4), (pec[2][0]-2, pec[2][1])], fill=(92, 108, 126))
    draw.polygon([(fluke[0][0]-2, fluke[0][1]), (fluke[1][0]+4, fluke[1][1]+4), (fluke[2][0], fluke[2][1]), (fluke[3][0]+4, fluke[3][1]-4)], fill=(92, 108, 126))
    for x, y, r in pts:
        draw.ellipse([x - r, y - r, x + r, y + r], fill=(104, 120, 138))
    # Brighter belly cue
    for k in range(4, len(pts) - 1):
        x, y, r = pts[k]
        draw.ellipse([x - r + 4, y, x + r - 4, y + r - 2], fill=(210, 214, 220))
    ex, ey, _ = pts[21]
    draw.ellipse([ex - 5, ey - 8, ex + 5, ey + 2], fill=(20, 20, 24))
canvas.save(out_p)
`, [outPng]);
}

function patchClipFromNanoGrid({ packDir, packId, clipName, rawGridPng, mode }) {
  runPy(`
import json, os, sys, importlib.util
from datetime import datetime, timezone
from PIL import Image
pack_dir, pid, cname, raw_p, mode, comp_py = sys.argv[1:]
spec = importlib.util.spec_from_file_location("compile_cel_sheet", comp_py)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

mp = os.path.join(pack_dir, f"{pid}-cel12.json")
meta = json.load(open(mp, "r", encoding="utf-8"))
ap = os.path.join(pack_dir, meta.get("image") or f"{pid}-cel12.png")
atlas = Image.open(ap).convert("RGBA")
fw, fh = int(meta["frameW"]), int(meta["frameH"])
cols_a = int(meta.get("cols") or meta.get("frameCount") or 1)
total_frames = int(meta["frameCount"])
anchor_y = int(round(float((meta.get("anchor") or {}).get("y", 0.92)) * fh))
idxs = [int(i) for i in meta["clips"][cname]["frames"]]

# Unpack existing atlas frames
all_frames = []
for i in range(total_frames):
    sx, sy = (i % cols_a) * fw, (i // cols_a) * fh
    all_frames.append(atlas.crop((sx, sy, sx + fw, sy + fh)))

raw = Image.open(raw_p).convert("RGBA")
gcols, grows = 2, 3
cw, ch = raw.width / gcols, raw.height / grows
new_clip_frs = []
for i in range(min(len(idxs), gcols * grows)):
    x0, y0 = int(round((i % gcols) * cw)), int(round((i // gcols) * ch))
    x1, y1 = int(round(((i % gcols) + 1) * cw)), int(round(((i // gcols) + 1) * ch))
    cell = raw.crop((x0, y0, x1, y1))
    cut = mod.chroma_cutout(cell, clear_interior=True, strict_green=False)
    cut = mod.remove_specks(cut, min_pixels=24, alpha_thresh=24)
    bb = cut.split()[3].getbbox()
    reg = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    if bb:
        crop = cut.crop(bb)
        margin = 16
        max_w = fw - margin * 2
        max_h = int(fh * (0.52 if mode == "serpentine-slither" else 0.72))
        sc = min(max_w / max(1, crop.width), max_h / max(1, crop.height))
        nw, nh = max(1, int(round(crop.width * sc))), max(1, int(round(crop.height * sc)))
        r = crop.resize((nw, nh), Image.Resampling.LANCZOS)
        # Keep slight horizontal phase travel based on cell center relative to cw/2
        cx_rel = ((bb[0] + bb[2]) * 0.5) / max(1.0, cw) - 0.5
        shift_x = int(round(cx_rel * 70.0))
        px = max(margin, min(fw - margin - nw, (fw - nw) // 2 + shift_x))
        if mode == "serpentine-slither":
            py = max(margin, min(fh - margin - nh, anchor_y - nh))
        else:
            cy_rel = ((bb[1] + bb[3]) * 0.5) / max(1.0, ch) - 0.5
            shift_y = int(round(cy_rel * 95.0))
            py = max(margin, min(fh - margin - nh, (fh - nh) // 2 + shift_y))
        reg.alpha_composite(r, (px, py))
    new_clip_frs.append(reg)

# Harmonize luminance gently toward pack seed
seed_p = os.path.join(pack_dir, "seed.png")
if os.path.exists(seed_p):
    seed_img = Image.open(seed_p).convert("RGBA")
    new_clip_frs, _ = mod.harmonize_to_seed(new_clip_frs, seed_img, is_vfx=False)

for k, fidx in enumerate(idxs[:len(new_clip_frs)]):
    all_frames[fidx] = new_clip_frs[k]

# Rebuild atlas, metadata landmarks, QA sheet, and WebP preview
rows_a = int(meta.get("rows") or ((total_frames + cols_a - 1) // cols_a))
new_atlas = Image.new("RGBA", (cols_a * fw, rows_a * fh), (0, 0, 0, 0))
frame_labels = [f"f{i}" for i in range(total_frames)]
for cn, cd in (meta.get("clips") or {}).items():
    for k, fi in enumerate(cd.get("frames") or []):
        if 0 <= int(fi) < total_frames:
            frame_labels[int(fi)] = f"{cn}_{k}"

for i, fr in enumerate(all_frames):
    new_atlas.alpha_composite(fr, ((i % cols_a) * fw, (i // cols_a) * fh))
    st = mod.frame_stats(fr)
    st["index"] = i
    st["landmarks"] = mod.extract_frame_landmarks(fr, fw, fh)
    if i < len(meta.get("frames", [])):
        meta["frames"][i] = st
    else:
        meta.setdefault("frames", []).append(st)

mod._save_atlas_png(new_atlas, ap, quantize=True)
meta.setdefault("redesignedClips", {})[cname] = {"mode": mode, "at": datetime.now(timezone.utc).isoformat()}
with open(mp, "w", encoding="utf-8") as f:
    json.dump(meta, f, indent=2)

tpl_stub = {"id": meta.get("template") or "quadruped-12", "clips": meta.get("clips") or {}, "anchor": meta.get("anchor") or {"x": 0.5, "y": 0.92}}
mod.build_qa_sheet(all_frames, tpl_stub, fw, fh, os.path.join(pack_dir, f"{pid}-cel12-qa.png"), clips_override=meta.get("clips"), frame_labels=frame_labels)
mod.build_webp_preview(all_frames, tpl_stub, os.path.join(pack_dir, f"{pid}-cel12-preview.webp"), clip_def=meta["clips"][cname])
print(json.dumps({"ok": True, "id": pid, "clip": cname, "mode": mode}))
`, [packDir, packId, clipName, rawGridPng, mode, COMPILER_PY]);
}

function deterministicFixClip({ packDir, packId, clipName, mode }) {
  return JSON.parse(runPy(`
import json, math, os, sys, importlib.util
from statistics import median
from datetime import datetime, timezone
from PIL import Image
pack_dir, pid, cname, mode, comp_py = sys.argv[1:]
spec = importlib.util.spec_from_file_location("compile_cel_sheet", comp_py)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

mp = os.path.join(pack_dir, f"{pid}-cel12.json")
meta = json.load(open(mp, "r", encoding="utf-8"))
ap = os.path.join(pack_dir, meta.get("image") or f"{pid}-cel12.png")
atlas = Image.open(ap).convert("RGBA")
fw, fh = int(meta["frameW"]), int(meta["frameH"])
cols_a = int(meta.get("cols") or meta.get("frameCount") or 1)
total_frames = int(meta["frameCount"])
anchor_y = int(round(float((meta.get("anchor") or {}).get("y", 0.92)) * fh))
idxs = [int(i) for i in meta["clips"][cname]["frames"]]

all_frames = [atlas.crop(((i % cols_a) * fw, (i // cols_a) * fh, (i % cols_a) * fw + fw, (i // cols_a) * fh + fh)) for i in range(total_frames)]

# Compute upright median height from idle/walk/run
upright_hs = []
for cn, cd in (meta.get("clips") or {}).items():
    if cn in ("idle", "walk", "run") or cn.endswith(("-idle", "-walk", "-run")):
        for fi in cd.get("frames") or []:
            bb = all_frames[int(fi)].split()[3].getbbox()
            if bb: upright_hs.append(bb[3] - bb[1])
target_base_h = float(median(upright_hs)) if upright_hs else fh * 0.65

changed = 0
n = len(idxs)
for k, fi in enumerate(idxs):
    fr = all_frames[fi]
    bb = fr.split()[3].getbbox()
    if not bb: continue
    crop = fr.crop(bb)
    margin = 14
    if mode == "rescale-jump":
        t = k / float(max(1, n - 1))
        arc = math.sin(t * math.pi)
        lift = int(round(arc * min(96.0, max(44.0, fh - margin - target_base_h - 10))))
        squash = 0.94 if k in (0, n - 1) else (1.03 if k == 1 else 1.0)
        th = max(32.0, min(float(fh - margin * 2 - lift), target_base_h * squash))
        sc = min(th / max(1, crop.height), (fw - margin * 2) / max(1, crop.width))
        nw, nh = max(1, int(round(crop.width * sc))), max(1, int(round(crop.height * sc)))
        out = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
        px = (fw - nw) // 2
        py = max(margin, min(fh - margin - nh, anchor_y - lift - nh))
        out.alpha_composite(crop.resize((nw, nh), Image.Resampling.LANCZOS), (px, py))
        all_frames[fi] = out
        changed += 1
    elif mode == "rescale-clip":
        # Scale every frame in the clip cleanly toward upright target_base_h while preserving bottom anchor
        th = max(32.0, min(float(fh - margin * 2), target_base_h))
        sc = min(th / max(1, crop.height), (fw - margin * 2) / max(1, crop.width))
        nw, nh = max(1, int(round(crop.width * sc))), max(1, int(round(crop.height * sc)))
        out = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
        px = (fw - nw) // 2
        py = max(margin, min(fh - margin - nh, anchor_y - nh))
        out.alpha_composite(crop.resize((nw, nh), Image.Resampling.LANCZOS), (px, py))
        all_frames[fi] = out
        changed += 1
    elif mode == "ground-clip":
        # Deterministically seat grounded frame bottom directly onto anchor_y without distorting pose
        ox0, oy0, ox1, oy1 = bb
        dy = anchor_y - oy1
        if abs(dy) > 1 or oy0 + dy < margin:
            out = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
            py = max(margin, min(fh - margin - crop.height, oy0 + dy))
            px = max(margin, min(fw - margin - crop.width, ox0))
            out.alpha_composite(crop, (px, py))
            all_frames[fi] = out
            changed += 1
    elif mode == "pad-clip":
        ox0, oy0, ox1, oy1 = bb
        if ox0 < margin or oy0 < margin or ox1 > fw - margin or oy1 > fh - margin:
            sc = min(1.0, (fw - margin * 2) / max(1, crop.width), (fh - margin * 2) / max(1, crop.height))
            nw, nh = max(1, int(round(crop.width * sc))), max(1, int(round(crop.height * sc)))
            out = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
            px = max(margin, min(fw - margin - nw, int(round((ox0 + ox1) * 0.5 - nw * 0.5))))
            py = max(margin, min(fh - margin - nh, min(oy1, anchor_y) - nh))
            out.alpha_composite(crop.resize((nw, nh), Image.Resampling.LANCZOS), (px, py))
            all_frames[fi] = out
            changed += 1

rows_a = int(meta.get("rows") or ((total_frames + cols_a - 1) // cols_a))
new_atlas = Image.new("RGBA", (cols_a * fw, rows_a * fh), (0, 0, 0, 0))
frame_labels = [f"f{i}" for i in range(total_frames)]
for cn, cd in (meta.get("clips") or {}).items():
    for k, fi in enumerate(cd.get("frames") or []):
        if 0 <= int(fi) < total_frames: frame_labels[int(fi)] = f"{cn}_{k}"

for i, fr in enumerate(all_frames):
    new_atlas.alpha_composite(fr, ((i % cols_a) * fw, (i // cols_a) * fh))
    st = mod.frame_stats(fr)
    st["index"] = i
    st["landmarks"] = mod.extract_frame_landmarks(fr, fw, fh)
    if i < len(meta.get("frames", [])): meta["frames"][i] = st

mod._save_atlas_png(new_atlas, ap, quantize=True)
meta.setdefault("redesignedClips", {})[cname] = {"mode": mode, "at": datetime.now(timezone.utc).isoformat()}
with open(mp, "w", encoding="utf-8") as f:
    json.dump(meta, f, indent=2)

tpl_stub = {"id": meta.get("template") or "quadruped-12", "clips": meta.get("clips") or {}, "anchor": meta.get("anchor") or {"x": 0.5, "y": 0.92}}
mod.build_qa_sheet(all_frames, tpl_stub, fw, fh, os.path.join(pack_dir, f"{pid}-cel12-qa.png"), clips_override=meta.get("clips"), frame_labels=frame_labels)
print(json.dumps({"ok": True, "id": pid, "clip": cname, "mode": mode, "changed": changed}))
`, [packDir, packId, clipName, mode, COMPILER_PY]).trim());
}

function gradePack(manifestPath) {
  return JSON.parse(execFileSync("python3", [GRADER_PY, manifestPath, "--json"], { encoding: "utf8" }));
}

export async function redesignClip({ packId, clipName, mode, celRoot = CEL_ROOT }) {
  const packDir = path.join(celRoot, packId);
  const manifestPath = path.join(packDir, `${packId}-cel12.json`);
  if (!fs.existsSync(manifestPath)) throw new Error(`Missing manifest: ${manifestPath}`);
  const meta = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!meta.clips || !meta.clips[clipName]) throw new Error(`Missing clip "${clipName}" in ${packId}`);

  if (mode === "rescale-jump" || mode === "rescale-clip" || mode === "ground-clip" || mode === "pad-clip") {
    const res = deterministicFixClip({ packDir, packId, clipName, mode });
    const g = gradePack(manifestPath);
    return { ...res, score: g.overallScore, grade: g.grade, defects: g.defects, clipScore: g.perClip[clipName] };
  }

  const apiKey = loadGeminiApiKey();
  const cacheDir = path.join(packDir, "restyle-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const guidePng = path.join(cacheDir, `redesign-guide-${clipName}.png`);
  const seedGreenPng = path.join(cacheDir, `redesign-seed-green.png`);
  const rawOutPng = path.join(cacheDir, `redesign-${clipName}-nano.png`);
  makeChromaGreenSeed(path.join(packDir, "seed.png"), seedGreenPng, 512);

  const isCobra = /cobra/i.test(packId);
  if (mode === "serpentine-slither") buildSerpentineGuide(guidePng, isCobra);
  else if (mode === "aquatic-swim") buildAquaticSwimGuide(guidePng);
  else throw new Error(`Unknown mode: ${mode}`);

  const label = meta.label || packId;
  const prompt = mode === "serpentine-slither"
    ? `Paint a 2x3 animation sprite sheet (6 cells total, 2 columns x 3 rows, 16:9 widescreen) for "${label}" showing a REALISTIC HORIZONTAL SLITHERING locomotion cycle ("${clipName}"). Follow the EXACT horizontal uncoiled S-wave body poses, head height, phase shifts, and right-facing orientation in Image 1 — DO NOT coil the snake vertically like a statue! Match the EXACT species, colors, markings, hood/face details, scales, and Blink the End hand-inked painterly style of Image 2 (bold dark ink outlines #141016, warm top-left key light, cool slate shadow). ONE single crisp snake centered inside each invisible cell with generous green margin on every side so NO snout or tail touches any cell edge. Completely solid uniform #00FF00 chroma green background everywhere. NO grid lines, NO borders, NO shadows, NO text.`
    : `Paint a 2x3 animation sprite sheet (6 cells total, 2 columns x 3 rows, 16:9 widescreen) for "${label}" showing a DYNAMIC POWERFUL SWIMMING cycle ("${clipName}"). Follow the EXACT curving body arc, wide sweeping tail fluke left->center->right->center, flexing dorsal/pectoral fins, and right-facing silhouette in Image 1 so every frame shows obvious fluid swimming motion! Match the EXACT species, colors, markings, teeth/eye, gills, and Blink the End hand-inked painterly style of Image 2 (bold dark ink outlines #141016, warm top-left key light, cool slate belly bounce light). ONE single crisp creature centered inside each invisible cell with generous green margin on every side. Completely solid uniform #00FF00 chroma green background everywhere. NO grid lines, NO borders, NO shadows, NO text.`;

  let finalGrade = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await generateGeminiImage({
      apiKey,
      aspectRatio: "16:9",
      imageSize: "1K",
      parts: [
        fileToInlinePart(guidePng),
        fileToInlinePart(seedGreenPng),
        { text: prompt },
      ],
    });
    fs.writeFileSync(rawOutPng, res.buffer);
    patchClipFromNanoGrid({ packDir, packId, clipName, rawGridPng: rawOutPng, mode });
    finalGrade = gradePack(manifestPath);
    const cg = finalGrade.perClip[clipName] || {};
    const badSerp = mode === "serpentine-slither" && (cg.defects || []).includes("serpentine-coil-glide");
    const badSpan = (cg.poseSpan || 0) < (mode === "serpentine-slither" ? 0.30 : 0.25);
    if (!badSerp && !badSpan) {
      return { ok: true, id: packId, clip: clipName, mode, model: res.model, attempt: attempt + 1, score: finalGrade.overallScore, grade: finalGrade.grade, defects: finalGrade.defects, clipScore: cg };
    }
    console.warn(`[redesign] ${packId}/${clipName} attempt ${attempt + 1} weak (poseSpan=${cg.poseSpan}, defects=${(cg.defects || []).join(",")}) — retrying`);
  }
  return { ok: true, id: packId, clip: clipName, mode, attempt: 2, score: finalGrade.overallScore, grade: finalGrade.grade, defects: finalGrade.defects, clipScore: finalGrade.perClip[clipName] };
}

function parseCli(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--") && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      out[a.slice(2)] = argv[++i];
    }
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseCli(process.argv);
  if (!args.id || !args.clip || !args.mode) {
    console.error("Usage: node shared/cel-sheet/redesign-clip-nano.mjs --id <packId> --clip <clipName> --mode <serpentine-slither|aquatic-swim|rescale-jump|pad-clip>");
    process.exit(1);
  }
  redesignClip({ packId: args.id, clipName: args.clip, mode: args.mode })
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => { console.error("[redesign error]", e.message || e); process.exit(1); });
}
