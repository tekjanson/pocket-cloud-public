#!/usr/bin/env python3
"""
Pocket Cloud 12-Frame Cel Sheet QA Verifier (shared/cel-sheet/verify-cel-sheet.py).

Runs 5 automated checks against a compiled <id>-cel12.json + <id>-cel12.png:
  1. border-clip      : opaque pixels touching edges of a frame cell
  2. seed-identity    : RGB histogram cosine similarity vs seed.png (non-VFX)
  3. scale-drift      : frame height deviation vs upright median height
  4. foot-jitter      : bottom alpha row deviation vs anchorY for upright grounded frames
  5. motion-contrast  : consecutive pixel diff inside primary motion cycle (catches frozen dupes)

Outputs JSON: { pass, score, failedFrames, perFrame, metrics }.
"""

import argparse
import importlib.util
import json
import math
import os
import subprocess
import sys
from statistics import median

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
SCHEMA_JS = os.path.join(HERE, "cel-schema.js")
COMPILER_PY = os.path.join(HERE, "compile-cel-sheet.py")


def _load_chroma_cutout():
    spec = importlib.util.spec_from_file_location("compile_cel_sheet", COMPILER_PY)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.chroma_cutout


def load_template(template_id):
    cmd = [
        "node",
        "-e",
        f"const s=require({json.dumps(SCHEMA_JS)});console.log(JSON.stringify(s.getTemplate({json.dumps(template_id)})));",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return json.loads(res.stdout.strip())


def rgb_hist(rgba, bins=8):
    px = rgba.load()
    w, h = rgba.size
    vec = [0.0] * (bins * 3)
    count = 0
    step = max(1, (w * h) // 5000)
    idx = 0
    for y in range(h):
        for x in range(w):
            if idx % step == 0:
                r, g, b, a = px[x, y]
                if a > 40:
                    vec[min(bins - 1, r * bins // 256)] += 1.0
                    vec[bins + min(bins - 1, g * bins // 256)] += 1.0
                    vec[bins * 2 + min(bins - 1, b * bins // 256)] += 1.0
                    count += 1
            idx += 1
    if count == 0:
        return vec
    norm = math.sqrt(sum(v * v for v in vec)) or 1.0
    return [v / norm for v in vec]


def cosine_sim(a, b):
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a)) or 1.0
    nb = math.sqrt(sum(y * y for y in b)) or 1.0
    return dot / (na * nb)


def frame_metrics(frame, alpha_thresh=24):
    w, h = frame.size
    px = frame.load()
    min_x, min_y, max_x, max_y = w, h, -1, -1
    border_hits = 0
    opaque = 0
    for y in range(h):
        for x in range(w):
            if px[x, y][3] > alpha_thresh:
                opaque += 1
                if x < min_x: min_x = x
                if y < min_y: min_y = y
                if x > max_x: max_x = x
                if y > max_y: max_y = y
                if x == 0 or y == 0 or x == w - 1 or y == h - 1:
                    border_hits += 1
    if opaque == 0:
        return {"empty": True, "borderHits": 0, "opaque": 0, "w": 0, "h": 0, "bottomY": -1}
    return {
        "empty": False,
        "borderHits": border_hits,
        "opaque": opaque,
        "w": max_x - min_x + 1,
        "h": max_y - min_y + 1,
        "bottomY": max_y,
    }


def pair_diff(fa, fb, alpha_thresh=24):
    sa = fa.resize((64, 64), Image.Resampling.BILINEAR)
    sb = fb.resize((64, 64), Image.Resampling.BILINEAR)
    pa = sa.load()
    pb = sb.load()
    diff = 0.0
    active = 0
    for y in range(64):
        for x in range(64):
            a0 = pa[x, y][3]
            a1 = pb[x, y][3]
            if a0 > alpha_thresh or a1 > alpha_thresh:
                active += 1
                da = abs(a0 - a1) / 255.0
                dr = abs(pa[x, y][0] - pb[x, y][0]) / 255.0
                dg = abs(pa[x, y][1] - pb[x, y][1]) / 255.0
                db = abs(pa[x, y][2] - pb[x, y][2]) / 255.0
                diff += max(da, (dr + dg + db) / 3.0)
    return diff / max(1, active)


def verify(manifest_path, seed_path="", strict=False):
    with open(manifest_path, "r", encoding="utf-8") as f:
        meta = json.load(f)
    base_dir = os.path.dirname(os.path.abspath(manifest_path))
    strip_path = os.path.join(base_dir, meta["image"])
    strip = Image.open(strip_path).convert("RGBA")
    fw = int(meta["frameW"])
    fh = int(meta["frameH"])
    count = int(meta["frameCount"])
    cols = int(meta.get("cols") or count)
    tpl = load_template(meta.get("template", "hero-12"))
    is_vfx = bool(tpl.get("isVfx"))
    anchor_mode = meta.get("anchorMode", tpl.get("anchorMode", "bottom-center"))
    anchor_y_px = float((meta.get("anchor") or {}).get("y", 0.92)) * fh

    frames = [
        strip.crop(((i % cols) * fw, (i // cols) * fh, ((i % cols) + 1) * fw, ((i // cols) + 1) * fh))
        for i in range(count)
    ]
    f_stats = [frame_metrics(fr) for fr in frames]

    upright = [i for i in (tpl.get("uprightFrames") or [0, 1, 2, 3, 4, 5]) if i < count and not f_stats[i]["empty"]]
    med_h = float(median([f_stats[i]["h"] for i in upright] or [s["h"] for s in f_stats if not s["empty"]] or [1]))

    seed_hist = None
    if not is_vfx and seed_path and os.path.isfile(seed_path):
        chroma_cutout = _load_chroma_cutout()
        seed_rgba = chroma_cutout(Image.open(seed_path).convert("RGBA"))
        seed_hist = rgb_hist(seed_rgba)

    per_frame = []
    failed_frames = []
    score = 100.0
    border_fails = 0
    scale_fails = 0
    jitter_fails = 0
    identity_sims = []

    for i in range(count):
        st = f_stats[i]
        issues = []
        if st["empty"]:
            issues.append("empty-frame")
            score -= 18
        else:
            if st["borderHits"] > 2:
                issues.append(f"border-clip({st['borderHits']})")
                border_fails += 1
                score -= 8
            # Scale drift check (relaxed for VFX and crouch/jump/attack poses)
            if not is_vfx and i in upright:
                ratio = st["h"] / max(1.0, med_h)
                if ratio < 0.72 or ratio > 1.32:
                    issues.append(f"scale-drift({ratio:.2f})")
                    scale_fails += 1
                    score -= 6
            # Foot jitter check for grounded upright frames
            if anchor_mode == "bottom-center" and not is_vfx and i in upright:
                jitter = abs(st["bottomY"] - anchor_y_px)
                if jitter > max(10.0, fh * 0.05):
                    issues.append(f"foot-jitter({jitter:.1f}px)")
                    jitter_fails += 1
                    score -= 5
            sim = None
            if seed_hist is not None:
                sim = round(cosine_sim(seed_hist, rgb_hist(frames[i])), 3)
                identity_sims.append(sim)
                if sim < 0.58:
                    issues.append(f"seed-identity({sim:.2f})")
                    score -= 6

        if issues:
            failed_frames.append(i)
        per_frame.append({
            "idx": i,
            "ok": len(issues) == 0,
            "issues": issues,
            "borderHits": st["borderHits"],
            "h": st["h"],
            "bottomY": st["bottomY"],
            "seedSim": sim if not st["empty"] and seed_hist is not None else None,
        })

    # Motion contrast across cycle frames + per-clip motion metrics
    clips_meta = meta.get("clips") or {}
    m_frames = None
    if meta.get("sourceType") in ("glb-toon-bake", "premade-2d-import") or meta.get("schemaVersion") == 2:
        for pref in ("run", "walk", "attack", "fly", "swim", "burst", "puff", "play"):
            cdef = clips_meta.get(pref)
            if cdef and isinstance(cdef.get("frames"), list):
                valid = [i for i in cdef["frames"] if 0 <= i < count]
                if len(valid) >= 2:
                    m_frames = valid
                    break
    if not m_frames:
        m_frames = [i for i in (tpl.get("motionCheckFrames") or [2, 3, 4, 5]) if i < count]
    diffs = []
    for k in range(len(m_frames) - 1):
        diffs.append(round(pair_diff(frames[m_frames[k]], frames[m_frames[k + 1]]), 3))
    avg_diff = round(sum(diffs) / len(diffs), 3) if diffs else 0.0

    per_clip_motion = {}
    loco_ok = True
    for cname, cdef in clips_meta.items():
        idxs = [i for i in (cdef.get("frames") or []) if 0 <= i < count]
        if len(idxs) < 2:
            continue
        cdiffs = [round(pair_diff(frames[idxs[k]], frames[idxs[k + 1]]), 3) for k in range(len(idxs) - 1)]
        cavg = round(sum(cdiffs) / len(cdiffs), 3)
        half_alt = None
        if len(idxs) >= 6:
            half_alt = round(pair_diff(frames[idxs[0]], frames[idxs[len(idxs) // 2]]), 3)
        c_ok = cavg >= (0.04 if cname == "idle" else 0.08)
        per_clip_motion[cname] = {"frameCount": len(idxs), "diffs": cdiffs, "avgDiff": cavg, "halfCycleAlt": half_alt, "ok": c_ok}
        if cname in ("walk", "run") and not c_ok:
            loco_ok = False

    motion_ok = (avg_diff >= 0.08) and loco_ok
    if not motion_ok:
        score -= 18

    score = max(0, min(100, int(round(score))))
    passed = (len(failed_frames) == 0 or (border_fails == 0 and motion_ok and score >= 75)) and motion_ok
    result = {
        "pass": bool(passed),
        "strictPass": bool(len(failed_frames) == 0 and motion_ok),
        "score": score,
        "id": meta.get("id"),
        "failedFrames": failed_frames,
        "metrics": {
            "borderFails": border_fails,
            "scaleFails": scale_fails,
            "jitterFails": jitter_fails,
            "medianUprightH": round(med_h, 1),
            "avgSeedSim": round(sum(identity_sims) / len(identity_sims), 3) if identity_sims else None,
            "motionDiffs": diffs,
            "avgMotionDiff": avg_diff,
            "perClipMotion": per_clip_motion,
            "motionOk": motion_ok,
        },
        "perFrame": per_frame,
    }
    print(json.dumps(result, indent=2))
    if strict and not result["pass"]:
        sys.exit(1)


def main():
    p = argparse.ArgumentParser(description="Verify compiled 12-frame cel sheet")
    p.add_argument("manifest", help="Path to <id>-cel12.json")
    p.add_argument("--seed", default="", help="Optional reference seed PNG for identity check")
    p.add_argument("--strict", action="store_true", help="Exit non-zero on failure")
    args = p.parse_args()
    verify(args.manifest, seed_path=args.seed, strict=args.strict)


if __name__ == "__main__":
    main()
