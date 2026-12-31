#!/usr/bin/env python3
"""
Pocket Cloud Animation Movement Realism Grader (shared/cel-sheet/grade-animation-quality.py).

Scores a compiled cel-sheet pack across 5 deterministic pillars (base 0-85, scaled to 0-100):
  1. locomotion     (0-25): gait amplitude, full-cycle silhouette span, family biomechanics
  2. smoothness     (0-15): loop closure seam, duplicate-freeze frames, teleport pops
  3. framing        (0-15): cell border clipping, bbox area stability
  4. grounding      (0-15): footline grounding jitter, jump lift arc, death collapse
  5. styleIntegrity (0-15): B2E Nano art-style parity, restyle IoU, chroma leak, seed identity

Separates animated packs (`kind: "animated"`), static 4-angle props (`kind: "static-prop"`),
and VFX/tile sheets (`kind: "vfx-or-tile"`).
"""

import argparse
import importlib.util
import json
import math
import os
import re
import sys
from collections import deque
from statistics import median

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
COMPILER_PY = os.path.join(HERE, "compile-cel-sheet.py")

SERPENT_RE = re.compile(r"snake|cobra|serpent|viper|python|worm|eel", re.IGNORECASE)
QUADRUPED_RE = re.compile(
    r"wolf|fox|husky|shiba|alpaca|horse|stag|deer|cow|bull|donkey|rat|cat|mouse|dog|boar|bear|lion|tiger|apatosaurus|triceratops|stegosaurus|parasaurolophus",
    re.IGNORECASE,
)
AQUATIC_RE = re.compile(r"shark|whale|dolphin|fish|orca|ray|manta|piranha|angler|blob|clown|lionfish|puffer|swordfish|turtle|squid", re.IGNORECASE)
AVIAN_RE = re.compile(r"bird|sparrow|hawk|owl|eagle|crow|bat|drone", re.IGNORECASE)
ARACHNID_RE = re.compile(r"spider|scorpion|crab|beetle|ant|wasp|bee", re.IGNORECASE)
LOCO_PRIMARY_RE = re.compile(r"(^|-)(walk|run|swim|fly|crawl|slither|sprint|gallop|trot|stalk)$", re.IGNORECASE)
LOCO_SECONDARY_RE = re.compile(r"(^|-)(hover|glide)$", re.IGNORECASE)
GROUNDED_RE = re.compile(r"(^|-)(walk|run|idle|eat|attack|stalk|slam|charge|bite|claw|howl)", re.IGNORECASE)
JUMP_RE = re.compile(r"(^|-)(jump|leap|pounce|hop)", re.IGNORECASE)
DEATH_RE = re.compile(r"(^|-)(death|die|ko|defeat|collapse)", re.IGNORECASE)
PROP_ONLY_RE = re.compile(r"^prop-", re.IGNORECASE)


def _load_chroma_cutout():
    spec = importlib.util.spec_from_file_location("compile_cel_sheet", COMPILER_PY)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.chroma_cutout


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


def mask_and_rgb(frame, size=96, alpha_thresh=24):
    small = frame.resize((size, size), Image.Resampling.BILINEAR)
    px = list(small.get_flattened_data())
    mask = [1 if p[3] > alpha_thresh else 0 for p in px]
    return mask, px


def mask_iou(m1, m2):
    inter = 0
    union = 0
    for a, b in zip(m1, m2):
        if a and b:
            inter += 1
            union += 1
        elif a or b:
            union += 1
    if union == 0:
        return 1.0
    return inter / union


def frame_pair_diff(p1, p2, alpha_thresh=24):
    diff = 0.0
    active = 0
    for a, b in zip(p1, p2):
        a0, a1 = a[3], b[3]
        if a0 > alpha_thresh or a1 > alpha_thresh:
            active += 1
            da = abs(a0 - a1) / 255.0
            dr = abs(a[0] - b[0]) / 255.0
            dg = abs(a[1] - b[1]) / 255.0
            db = abs(a[2] - b[2]) / 255.0
            diff += max(da, (dr + dg + db) / 3.0)
    return diff / max(1, active)


def band_xor(m1, m2, size, y0_frac, y1_frac, x0_frac=0.0, x1_frac=1.0):
    y0 = int(size * y0_frac)
    y1 = int(size * y1_frac)
    x0 = int(size * x0_frac)
    x1 = int(size * x1_frac)
    xor = 0
    union = 0
    for y in range(y0, y1):
        row = y * size
        for x in range(x0, x1):
            a = m1[row + x]
            b = m2[row + x]
            if a or b:
                union += 1
                if a != b:
                    xor += 1
    return xor / max(1, union)


def frame_geometry(frame, alpha_thresh=24):
    w, h = frame.size
    data = list(frame.get_flattened_data())
    min_x, min_y, max_x, max_y = w, h, -1, -1
    opaque = 0
    border_hits = 0
    green_hits = 0
    for idx, (r, g, b, a) in enumerate(data):
        if a > alpha_thresh:
            opaque += 1
            y, x = divmod(idx, w)
            if x < min_x: min_x = x
            if y < min_y: min_y = y
            if x > max_x: max_x = x
            if y > max_y: max_y = y
            if x == 0 or y == 0 or x == w - 1 or y == h - 1:
                border_hits += 1
            if g > 180 and g > r + 45 and g > b + 45:
                green_hits += 1
    if opaque == 0:
        return {
            "empty": True, "opaque": 0, "borderHits": 0, "greenPct": 0.0,
            "x0": 0, "y0": 0, "x1": 0, "y1": 0, "bw": 0, "bh": 0,
            "aspect": 0.0, "area": 0, "bottomY": -1, "topY": -1,
            "cx": 0.5,
        }
    bw = max_x - min_x + 1
    bh = max_y - min_y + 1
    return {
        "empty": False, "opaque": opaque, "borderHits": border_hits,
        "greenPct": 100.0 * green_hits / max(1, opaque),
        "x0": min_x, "y0": min_y, "x1": max_x, "y1": max_y,
        "bw": bw, "bh": bh, "aspect": bw / float(max(1, bh)),
        "area": bw * bh, "bottomY": max_y, "topY": min_y,
        "cx": ((min_x + max_x) * 0.5) / float(max(1, w)),
    }


def spine_wave_energy(frame, geom, alpha_thresh=24):
    """Horizontal center-of-mass variance across vertical slices (detects coil-statue vs slither)."""
    if geom["empty"] or geom["bh"] < 8:
        return 0.0
    w, _ = frame.size
    data = list(frame.get_flattened_data())
    thirds = []
    for k in range(3):
        ys = int(geom["y0"] + (k / 3.0) * geom["bh"])
        ye = int(geom["y0"] + ((k + 1) / 3.0) * geom["bh"])
        sx = 0.0
        cnt = 0
        for y in range(ys, max(ys + 1, ye)):
            row = y * w
            for x in range(geom["x0"], geom["x1"] + 1):
                if data[row + x][3] > alpha_thresh:
                    sx += x
                    cnt += 1
        thirds.append((sx / cnt) / float(max(1, w)) if cnt else geom["cx"])
    return max(thirds) - min(thirds)


def rgb_hist(rgba, bins=8):
    small = rgba.resize((96, 96), Image.Resampling.BILINEAR)
    vec = [0.0] * (bins * 3)
    cnt = 0
    for r, g, b, a in small.get_flattened_data():
        if a > 40:
            vec[min(bins - 1, r * bins // 256)] += 1.0
            vec[bins + min(bins - 1, g * bins // 256)] += 1.0
            vec[bins * 2 + min(bins - 1, b * bins // 256)] += 1.0
            cnt += 1
    if cnt == 0:
        return vec
    norm = math.sqrt(sum(v * v for v in vec)) or 1.0
    return [v / norm for v in vec]


def cosine_sim(a, b):
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a)) or 1.0
    nb = math.sqrt(sum(y * y for y in b)) or 1.0
    return dot / (na * nb)


def infer_pack_kind(pack_id, meta):
    st = str(meta.get("sourceType") or "")
    fam = str(meta.get("family") or "").lower()
    clips = meta.get("clips") or {}
    cnames = list(clips.keys())
    if PROP_ONLY_RE.match(pack_id) or st in ("glb-prop-bake", "glb-prop-nano"):
        return "static-prop"
    if cnames == ["views"]:
        return "static-prop"
    if fam in ("vfx",) or pack_id.startswith(("fx-", "vfx-", "biome-")):
        return "vfx-or-tile"
    if fam == "prop" and len(cnames) <= 1:
        return "vfx-or-tile"
    return "animated"


def infer_loco_family(pack_id, meta):
    fam = str(meta.get("family") or "").lower()
    if fam in ("serpentine", "quadruped", "biped", "aquatic", "avian", "arachnid", "hopper", "mech"):
        return fam
    if SERPENT_RE.search(pack_id):
        return "serpentine"
    if AQUATIC_RE.search(pack_id):
        return "aquatic"
    if ARACHNID_RE.search(pack_id):
        return "arachnid"
    if AVIAN_RE.search(pack_id):
        return "avian"
    if QUADRUPED_RE.search(pack_id):
        return "quadruped"
    return fam or "biped"


def letter_grade(score):
    if score >= 92: return "S"
    if score >= 84: return "A"
    if score >= 74: return "B"
    if score >= 62: return "C"
    if score >= 50: return "D"
    return "F"


def has_horizontal_split_wrap(frame, alpha_thresh=24):
    """Detects misaligned grid-wrap frames touching both left/right edges with an empty center gap."""
    small = frame.resize((96, 96), Image.Resampling.BILINEAR)
    px = list(small.get_flattened_data())
    sw, sh = 96, 96
    col_has = [False] * sw
    for y in range(sh):
        row = y * sw
        for x in range(sw):
            if px[row + x][3] > alpha_thresh:
                col_has[x] = True
    left_touch = any(col_has[: int(sw * 0.08)])
    right_touch = any(col_has[int(sw * 0.92) :])
    if not (left_touch and right_touch):
        return False
    x0, x1 = int(sw * 0.15), int(sw * 0.85)
    min_gap = max(8, int(sw * 0.10))
    run = 0
    for x in range(x0, x1):
        if not col_has[x]:
            run += 1
            if run >= min_gap:
                return True
        else:
            run = 0
    return False


def has_double_blob_split(frame, alpha_thresh=24):
    """Detects duplicate side-by-side foreground bodies inside a single cell (e.g., double-frog idle)."""
    small = frame.resize((96, 96), Image.Resampling.BILINEAR)
    px = small.load()
    vis = [[False] * 96 for _ in range(96)]
    tot = 0
    for y in range(96):
        for x in range(96):
            if px[x, y][3] > alpha_thresh:
                tot += 1
    if tot < 40:
        return False
    comps = []
    min_comp = max(25, tot * 0.16)
    for y in range(96):
        for x in range(96):
            if vis[y][x] or px[x, y][3] <= alpha_thresh:
                continue
            q = deque([(x, y)])
            vis[y][x] = True
            minx = maxx = x
            cnt = 0
            while q:
                cx, cy = q.popleft()
                cnt += 1
                if cx < minx: minx = cx
                if cx > maxx: maxx = cx
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nx, ny = cx + dx, cy + dy
                    if 0 <= nx < 96 and 0 <= ny < 96 and not vis[ny][nx] and px[nx, ny][3] > alpha_thresh:
                        vis[ny][nx] = True
                        q.append((nx, ny))
            if cnt >= min_comp:
                comps.append((cnt, minx, maxx))
    if len(comps) < 2:
        return False
    comps.sort(key=lambda c: (c[1] + c[2]) * 0.5)
    return (comps[-1][1] - comps[0][2]) >= 3


def compute_white_halo_pct(frames, alpha_thresh=24):
    """Measures percentage of outer silhouette contour pixels that are bright pale white sticker borders."""
    total_edge = 0
    white_edge = 0
    for fr in frames:
        small = fr.resize((128, 128), Image.Resampling.BILINEAR)
        w, h = small.size
        px = small.load()
        for y in range(h):
            for x in range(w):
                r, g, b, a = px[x, y]
                if a <= 120:
                    continue
                is_edge = (
                    x == 0 or y == 0 or x == w - 1 or y == h - 1
                    or px[x - 1, y][3] <= alpha_thresh
                    or px[x + 1, y][3] <= alpha_thresh
                    or px[x, y - 1][3] <= alpha_thresh
                    or px[x, y + 1][3] <= alpha_thresh
                )
                if not is_edge:
                    continue
                total_edge += 1
                if r > 205 and g > 205 and b > 195:
                    white_edge += 1
    if total_edge < 20:
        return 0.0
    return 100.0 * white_edge / float(total_edge)


def centroid_aligned_mask(frame, size=96, alpha_thresh=24):
    """Returns a size x size binary mask shifted so the sprite's alpha center of mass sits at the grid center."""
    small = frame.resize((size, size), Image.Resampling.BILINEAR)
    px = list(small.get_flattened_data())
    sx = sy = cnt = 0
    for idx, p in enumerate(px):
        if p[3] > alpha_thresh:
            y, x = divmod(idx, size)
            sx += x
            sy += y
            cnt += 1
    if cnt == 0:
        return [0] * (size * size)
    cx = int(round(sx / float(cnt)))
    cy = int(round(sy / float(cnt)))
    dx = (size // 2) - cx
    dy = (size // 2) - cy
    out = [0] * (size * size)
    for idx, p in enumerate(px):
        if p[3] > alpha_thresh:
            y, x = divmod(idx, size)
            nx, ny = x + dx, y + dy
            if 0 <= nx < size and 0 <= ny < size:
                out[ny * size + nx] = 1
    return out


def choose_strategy(defects, source_type, score):
    dset = set(defects)
    if "rigid-rock-gait" in dset or "serpentine-coil-glide" in dset or "static-glide" in dset or "stiff-legs-glide" in dset or "stiff-swim-fly" in dset:
        return "cel-sheet-redesign"
    if "white-sticker-halo" in dset:
        return "restyle-reroll"
    if "split-wrap-clip" in dset:
        return "restyle-reroll"
    if "clip-scale-collapse" in dset:
        return "frame-timing-reanchor"
    if "border-clip" in dset or "frame-shrink-glitch" in dset:
        return "glb-re-bake-fix" if source_type.startswith("glb-") else "cel-sheet-redesign"
    if "identity-drift" in dset or "low-restyle-iou" in dset or "green-chroma-leak" in dset or "unconverted-glb-style" in dset:
        return "restyle-reroll"
    if "foot-float-jitter" in dset or "harsh-loop-pop" in dset or "duplicate-freeze" in dset:
        return "frame-timing-reanchor"
    if score >= 84:
        return "polish-minor"
    return "cel-sheet-redesign"


def grade_manifest(manifest_path, seed_path=""):
    with open(manifest_path, "r", encoding="utf-8") as f:
        meta = json.load(f)
    base_dir = os.path.dirname(os.path.abspath(manifest_path))
    pack_id = str(meta.get("id") or os.path.basename(base_dir))
    strip_path = os.path.join(base_dir, meta.get("image") or f"{pack_id}-cel12.png")
    if not os.path.isfile(strip_path):
        raise FileNotFoundError(f"Missing atlas PNG: {strip_path}")

    atlas = Image.open(strip_path).convert("RGBA")
    fw = int(meta.get("frameW") or 256)
    fh = int(meta.get("frameH") or 256)
    count = int(meta.get("frameCount") or 0)
    cols = int(meta.get("cols") or count or 1)
    source_type = str(meta.get("sourceType") or "")
    kind = infer_pack_kind(pack_id, meta)
    family = infer_loco_family(pack_id, meta)
    clips_meta = meta.get("clips") or {}

    frames = []
    geoms = []
    masks = []
    rgbs = []
    for i in range(count):
        sx = (i % cols) * fw
        sy = (i // cols) * fh
        fr = atlas.crop((sx, sy, sx + fw, sy + fh))
        frames.append(fr)
        geoms.append(frame_geometry(fr))
        m, p = mask_and_rgb(fr, size=96)
        masks.append(m)
        rgbs.append(p)

    # Seed similarity check
    if not seed_path:
        cand = os.path.join(base_dir, "seed.png")
        if os.path.isfile(cand):
            seed_path = cand
    seed_sims = []
    if seed_path and os.path.isfile(seed_path) and kind != "vfx-or-tile":
        s_img = Image.open(seed_path).convert("RGBA")
        # Only run chroma_cutout if corners look chroma green
        s_px = s_img.getpixel((0, 0))
        if s_px[3] > 200 and s_px[1] > 180 and s_px[1] > s_px[0] + 45:
            s_img = _load_chroma_cutout()(s_img)
        s_hist = rgb_hist(s_img)
        for i, fr in enumerate(frames):
            if not geoms[i]["empty"]:
                seed_sims.append(cosine_sim(s_hist, rgb_hist(fr)))
    avg_seed_sim = round(sum(seed_sims) / len(seed_sims), 3) if seed_sims else None

    # Style / chroma integrity (0-15)
    style_score = 15.0
    style_defects = []
    max_green_pct = max((g["greenPct"] for g in geoms), default=0.0)
    if max_green_pct > 1.5:
        pen = min(8.0, 2.5 + max_green_pct * 0.6)
        style_score -= pen
        style_defects.append("green-chroma-leak")
    if source_type in ("glb-toon-bake", "glb-prop-bake"):
        style_score -= 8.0
        style_defects.append("unconverted-glb-style")
    restyle_qa = meta.get("restyleQa")
    mean_restyle_iou = None
    if isinstance(restyle_qa, dict) and restyle_qa:
        vals = [float(v["meanIoU"]) for v in restyle_qa.values() if isinstance(v, dict) and "meanIoU" in v]
        if vals:
            mean_restyle_iou = round(sum(vals) / len(vals), 3)
            if mean_restyle_iou < 0.45:
                style_score -= 5.0
                style_defects.append("low-restyle-iou")
            elif mean_restyle_iou < 0.60:
                style_score -= 2.0
    if avg_seed_sim is not None and avg_seed_sim < 0.60:
        style_score -= 5.0
        style_defects.append("identity-drift")
    elif avg_seed_sim is not None and avg_seed_sim < 0.72:
        style_score -= 1.5
    empty_count = sum(1 for g in geoms if g["empty"])
    if empty_count > 0:
        style_score -= min(10.0, empty_count * 4.0)
        style_defects.append("empty-frame")
    white_halo_pct = compute_white_halo_pct(frames) if kind == "animated" else 0.0
    if white_halo_pct >= 32.0:
        style_score -= 12.0
        style_defects.append("white-sticker-halo")
    if kind == "animated" and fw < 480:
        style_score -= 5.0
        style_defects.append("low-res-256")
    style_score = clamp(style_score, 0.0, 15.0)

    # Upright baseline height preferring idle/walk (75th percentile fallback) so a shrunk run cannot poison its own baseline
    idle_hs = []
    loco_hs = []
    for cname, cdef in clips_meta.items():
        if re.search(r"(^|-)(idle)$", cname, re.IGNORECASE):
            for i in (cdef.get("frames") or []):
                ii = int(i)
                if 0 <= ii < count and not geoms[ii]["empty"]:
                    idle_hs.append(geoms[ii]["bh"])
        elif re.search(r"(^|-)(walk|run)$", cname, re.IGNORECASE):
            for i in (cdef.get("frames") or []):
                ii = int(i)
                if 0 <= ii < count and not geoms[ii]["empty"]:
                    loco_hs.append(geoms[ii]["bh"])
    upright_hs = idle_hs if idle_hs else loco_hs
    if not upright_hs:
        upright_hs = [g["bh"] for g in geoms if not g["empty"]]
    if upright_hs:
        shs = sorted(upright_hs)
        upright_med_h = float(median(shs) if idle_hs else shs[min(len(shs) - 1, int(len(shs) * 0.75))])
    else:
        upright_med_h = 0.0

    has_primary_loco = any(LOCO_PRIMARY_RE.search(cn) for cn in clips_meta.keys())

    # Framing / border-clip / scale stability / split-wrap (0-15)
    framing_score = 15.0
    framing_defects = []
    border_clip_clips = []
    shrink_clips = []
    scale_collapse_clips = []
    split_wrap_clips = []
    for cname, cdef in clips_meta.items():
        idxs = [int(i) for i in (cdef.get("frames") or []) if 0 <= int(i) < count]
        if not idxs:
            continue
        c_border = max((geoms[i]["borderHits"] for i in idxs), default=0)
        if c_border > 2:
            border_clip_clips.append((cname, c_border))
        if not DEATH_RE.search(cname) and "out-of-water" not in cname and not JUMP_RE.search(cname):
            areas = [geoms[i]["area"] for i in idxs if not geoms[i]["empty"]]
            if len(areas) >= 2 and max(areas) > 0:
                ratio = min(areas) / float(max(areas))
                if ratio < 0.35:
                    shrink_clips.append((cname, round(ratio, 3)))
        # Catch severe per-frame scale shrink on jump/swim clips using max(w, h) so wingbeats aren't falsely flagged
        if kind == "animated" and (JUMP_RE.search(cname) or "swim" in cname.lower()):
            cmaxs = [max(geoms[i]["bw"], geoms[i]["bh"]) for i in idxs if not geoms[i]["empty"]]
            if len(cmaxs) >= 2 and max(cmaxs) > 0 and (min(cmaxs) / float(max(cmaxs))) < 0.56:
                if not any(cn == cname for cn, _ in shrink_clips):
                    shrink_clips.append((cname, round(min(cmaxs) / float(max(cmaxs)), 3)))
        if kind == "animated" and not DEATH_RE.search(cname) and not re.search(r"(^|-)(eat|graze|crouch)$", cname, re.IGNORECASE) and "out-of-water" not in cname and upright_med_h > 16:
            chs = [geoms[i]["bh"] for i in idxs if not geoms[i]["empty"]]
            casps = [geoms[i]["aspect"] for i in idxs if not geoms[i]["empty"]]
            # Outstretched horizontal slither is naturally shorter than rearing hooded idle
            if family == "serpentine" and casps and median(casps) >= 1.8:
                pass
            elif chs and (median(chs) / upright_med_h) < 0.62:
                scale_collapse_clips.append((cname, round(median(chs) / upright_med_h, 3)))
        if kind == "animated":
            wrap_hits = sum(1 for i in idxs if has_horizontal_split_wrap(frames[i]) or has_double_blob_split(frames[i]))
            if wrap_hits >= 2:
                split_wrap_clips.append((cname, wrap_hits))
    if border_clip_clips:
        framing_score -= min(10.0, 4.0 + len(border_clip_clips) * 2.5)
        framing_defects.append("border-clip")
    if shrink_clips:
        framing_score -= min(8.0, 3.0 + len(shrink_clips) * 2.0)
        framing_defects.append("frame-shrink-glitch")
    if scale_collapse_clips:
        framing_score -= 16.0
        framing_defects.append("clip-scale-collapse")
    if split_wrap_clips:
        framing_score -= 14.0
        framing_defects.append("split-wrap-clip")
    framing_score = clamp(framing_score, 0.0, 15.0)

    # Static props & VFX/tiles get separate non-locomotion grading
    if kind != "animated":
        base85 = style_score * (55.0 / 15.0) + framing_score * (30.0 / 15.0)
        overall = int(round(clamp(base85 * 100.0 / 85.0, 0.0, 100.0)))
        all_defects = sorted(set(style_defects + framing_defects))
        return {
            "id": pack_id,
            "label": meta.get("label") or pack_id,
            "kind": kind,
            "family": family,
            "sourceType": source_type or "blink-native",
            "frameCount": count,
            "overallScore": overall,
            "baseScore85": round(base85, 2),
            "grade": letter_grade(overall),
            "worstClip": border_clip_clips[0][0] if border_clip_clips else (next(iter(clips_meta.keys()), None)),
            "defects": all_defects,
            "recommendedStrategy": "restyle-reroll" if ("unconverted-glb-style" in all_defects or "green-chroma-leak" in all_defects) else ("glb-re-bake-fix" if "border-clip" in all_defects else "polish-minor"),
            "pillars": {
                "locomotion": None,
                "smoothness": None,
                "framing": round(framing_score, 2),
                "grounding": None,
                "styleIntegrity": round(style_score, 2),
            },
            "metrics": {
                "avgSeedSim": avg_seed_sim,
                "meanRestyleIoU": mean_restyle_iou,
                "maxGreenPct": round(max_green_pct, 2),
                "borderClipClips": [c for c, _ in border_clip_clips],
                "emptyFrames": empty_count,
            },
            "perClip": {},
        }

    # --- Full Animated Pack Grading ---
    per_clip = {}
    loco_candidates = []
    smooth_score = 15.0
    smooth_defects = []
    ground_score = 15.0
    ground_defects = []
    aligned_masks = [centroid_aligned_mask(fr, size=96) for fr in frames]

    # Check aliased walk/run identical frame arrays & single-frame action clips
    w_def = clips_meta.get("walk")
    r_def = clips_meta.get("run")
    if w_def and r_def and list(w_def.get("frames") or []) == list(r_def.get("frames") or []) and len(w_def.get("frames") or []) > 0:
        smooth_score -= 6.0
        smooth_defects.append("aliased-loco-clips")
    single_frame_hit = False
    for ac in ("jump", "attack"):
        adef = clips_meta.get(ac)
        if adef and len(adef.get("frames") or []) < 2:
            single_frame_hit = True
    if single_frame_hit:
        smooth_score -= 6.0
        smooth_defects.append("single-frame-clip")

    for cname, cdef in clips_meta.items():
        idxs = [int(i) for i in (cdef.get("frames") or []) if 0 <= int(i) < count]
        if not idxs:
            continue
        is_loop = cdef.get("loop") is not False
        is_loco = bool(LOCO_PRIMARY_RE.search(cname)) or (not has_primary_loco and bool(LOCO_SECONDARY_RE.search(cname)))
        is_ground = bool(GROUNDED_RE.search(cname)) and "out-of-water" not in cname and family != "aquatic" and family != "avian"
        is_jump = bool(JUMP_RE.search(cname))
        is_death = bool(DEATH_RE.search(cname))

        step_ious = []
        step_diffs = []
        for k in range(len(idxs) - 1):
            a, b = idxs[k], idxs[k + 1]
            step_ious.append(1.0 - mask_iou(masks[a], masks[b]))
            step_diffs.append(frame_pair_diff(rgbs[a], rgbs[b]))

        min_pair_iou = 1.0
        if len(idxs) >= 2:
            for i_pos in range(len(idxs)):
                for j_pos in range(i_pos + 1, len(idxs)):
                    iou = mask_iou(masks[idxs[i_pos]], masks[idxs[j_pos]])
                    if iou < min_pair_iou:
                        min_pair_iou = iou
        pose_span = 1.0 - min_pair_iou
        min_aligned_iou = 1.0
        if is_loco and len(idxs) >= 2:
            for i_pos in range(len(idxs)):
                for j_pos in range(i_pos + 1, len(idxs)):
                    aiou = mask_iou(aligned_masks[idxs[i_pos]], aligned_masks[idxs[j_pos]])
                    if aiou < min_aligned_iou:
                        min_aligned_iou = aiou
        aligned_pose_span = 1.0 - min_aligned_iou
        avg_step_delta = sum(step_ious) / len(step_ious) if step_ious else 0.0
        avg_rgb_diff = sum(step_diffs) / len(step_diffs) if step_diffs else 0.0
        med_step = median(step_diffs) if step_diffs else 0.0
        max_step = max(step_diffs) if step_diffs else 0.0

        seam_ratio = None
        seam_diff = None
        c_defects = []
        if is_loop and len(idxs) >= 3:
            seam_diff = frame_pair_diff(rgbs[idxs[-1]], rgbs[idxs[0]])
            seam_ratio = seam_diff / max(0.015, med_step)
            if seam_ratio > 2.2 and seam_diff > 0.18:
                c_defects.append("harsh-loop-pop")
        if is_loco and any(d < 0.015 for d in step_diffs):
            c_defects.append("duplicate-freeze")
        if is_loco and med_step > 0 and max_step > 2.8 * med_step and max_step > 0.35:
            c_defects.append("frame-teleport")

        # Border clip & shrink per clip
        c_border = max((geoms[i]["borderHits"] for i in idxs), default=0)
        if c_border > 2:
            c_defects.append("border-clip")
        if not is_death and not is_jump and "out-of-water" not in cname:
            areas = [geoms[i]["area"] for i in idxs if not geoms[i]["empty"]]
            if len(areas) >= 2 and max(areas) > 0 and min(areas) / float(max(areas)) < 0.35:
                c_defects.append("frame-shrink-glitch")
        if any(cn == cname for cn, _ in shrink_clips) and "frame-shrink-glitch" not in c_defects:
            c_defects.append("frame-shrink-glitch")
        if any(cn == cname for cn, _ in scale_collapse_clips):
            c_defects.append("clip-scale-collapse")
        if any(cn == cname for cn, _ in split_wrap_clips):
            c_defects.append("split-wrap-clip")

        # Grounding / action arc
        valid_bots = [geoms[i]["bottomY"] for i in idxs if not geoms[i]["empty"]]
        bot_spread = (max(valid_bots) - min(valid_bots)) if len(valid_bots) >= 2 else 0
        if is_ground and len(valid_bots) >= 2 and bot_spread > 0.06 * fh:
            c_defects.append("foot-float-jitter")
        if is_jump and len(valid_bots) >= 2 and bot_spread < 0.07 * fh:
            c_defects.append("flat-jump")
        if is_death and len(idxs) >= 2 and not geoms[idxs[0]]["empty"] and not geoms[idxs[-1]]["empty"]:
            h0 = max(1, geoms[idxs[0]]["bh"])
            h1 = geoms[idxs[-1]]["bh"]
            b0 = geoms[idxs[0]]["bottomY"]
            b1 = geoms[idxs[-1]]["bottomY"]
            if (h1 / float(h0)) > 0.78 and (b1 - b0) < 0.05 * fh:
                c_defects.append("stiff-death")

        # Family-specific locomotion energy
        leg_energy = None
        outer_delta = None
        aspects = [geoms[i]["aspect"] for i in idxs if not geoms[i]["empty"]]
        med_aspect = median(aspects) if aspects else 1.0
        wave_vals = [spine_wave_energy(frames[i], geoms[i]) for i in idxs if not geoms[i]["empty"]]
        wave_range = (max(wave_vals) - min(wave_vals)) if len(wave_vals) >= 2 else 0.0

        if is_loco and len(idxs) >= 2:
            if family in ("quadruped", "biped", "arachnid", "hopper", "mech"):
                leg_xs = [band_xor(masks[idxs[k]], masks[idxs[k + 1]], 96, 0.65, 1.0) for k in range(len(idxs) - 1)]
                leg_energy = round(sum(leg_xs) / len(leg_xs), 3)
                if leg_energy < 0.12:
                    c_defects.append("stiff-legs-glide")
            elif family in ("aquatic", "avian"):
                out_l = [band_xor(masks[idxs[k]], masks[idxs[k + 1]], 96, 0.0, 1.0, 0.0, 0.30) for k in range(len(idxs) - 1)]
                out_r = [band_xor(masks[idxs[k]], masks[idxs[k + 1]], 96, 0.0, 1.0, 0.70, 1.0) for k in range(len(idxs) - 1)]
                outer_delta = round(max(sum(out_l) / len(out_l), sum(out_r) / len(out_r)), 3)
                if outer_delta < 0.10:
                    c_defects.append("stiff-swim-fly")
            elif family == "serpentine":
                if med_aspect < 1.15 or pose_span < 0.28:
                    c_defects.append("serpentine-coil-glide")
            if pose_span < 0.14 or avg_step_delta < 0.05:
                c_defects.append("static-glide")
            elif pose_span < 0.22 or avg_step_delta < 0.09:
                c_defects.append("low-locomotion-span")
            if pose_span > 0.22 and aligned_pose_span < 0.20:
                c_defects.append("rigid-rock-gait")

        # Per-clip score (0-100) for worstClip ranking
        c_score = 100.0
        for d in c_defects:
            c_score -= {
                "serpentine-coil-glide": 38,
                "rigid-rock-gait": 36,
                "static-glide": 34,
                "stiff-legs-glide": 26,
                "stiff-swim-fly": 24,
                "low-locomotion-span": 18,
                "border-clip": 18,
                "frame-shrink-glitch": 16,
                "clip-scale-collapse": 36,
                "split-wrap-clip": 32,
                "harsh-loop-pop": 14,
                "duplicate-freeze": 14,
                "frame-teleport": 14,
                "foot-float-jitter": 14,
                "flat-jump": 14,
                "stiff-death": 12,
            }.get(d, 10)
        if is_loco:
            c_score = min(c_score, 45.0 + pose_span * 110.0)
        c_score = int(round(clamp(c_score, 0.0, 100.0)))

        rec = {
            "score": c_score,
            "frames": len(idxs),
            "isLoco": is_loco,
            "poseSpan": round(pose_span, 3),
            "alignedPoseSpan": round(aligned_pose_span, 3),
            "avgStepDelta": round(avg_step_delta, 3),
            "avgRgbDiff": round(avg_rgb_diff, 3),
            "seamRatio": round(seam_ratio, 2) if seam_ratio is not None else None,
            "seamDiff": round(seam_diff, 3) if seam_diff is not None else None,
            "medianAspect": round(med_aspect, 3),
            "waveRange": round(wave_range, 3),
            "legEnergy": leg_energy,
            "outerDelta": outer_delta,
            "bottomSpreadPx": int(bot_spread),
            "borderHitsMax": int(c_border),
            "defects": c_defects,
        }
        per_clip[cname] = rec
        if is_loco:
            loco_candidates.append((cname, rec))
        # Aggregate smoothness & grounding penalties
        if "harsh-loop-pop" in c_defects:
            smooth_score -= 3.5
            smooth_defects.append("harsh-loop-pop")
        if "duplicate-freeze" in c_defects:
            smooth_score -= 5.0
            smooth_defects.append("duplicate-freeze")
        if "frame-teleport" in c_defects:
            smooth_score -= 4.0
            smooth_defects.append("frame-teleport")
        if "foot-float-jitter" in c_defects:
            ground_score -= 4.0
            ground_defects.append("foot-float-jitter")
        if "flat-jump" in c_defects:
            ground_score -= 3.5
            ground_defects.append("flat-jump")
        if "stiff-death" in c_defects:
            ground_score -= 3.0
            ground_defects.append("stiff-death")

    smooth_score = clamp(smooth_score, 0.0, 15.0)
    ground_score = clamp(ground_score, 0.0, 15.0)

    # Locomotion pillar (0-25)
    if not loco_candidates:
        for pref in ("attack", "idle"):
            if pref in per_clip:
                loco_candidates.append((pref, per_clip[pref]))
                break
        if not loco_candidates and per_clip:
            first_c = next(iter(per_clip.items()))
            loco_candidates.append(first_c)

    loco_defects = []
    if loco_candidates:
        # Weight toward primary walk/run/swim/fly clip (pick weakest loco clip partially so bad walk drags score down)
        best_loco = max(loco_candidates, key=lambda x: x[1]["poseSpan"])[1]
        weak_loco = min(loco_candidates, key=lambda x: x[1]["poseSpan"])[1]
        eff_span = 0.55 * weak_loco["poseSpan"] + 0.45 * best_loco["poseSpan"]
        eff_step = 0.55 * weak_loco["avgStepDelta"] + 0.45 * best_loco["avgStepDelta"]
        loco_score = clamp((eff_span / 0.42) * 16.0 + (eff_step / 0.22) * 9.0, 0.0, 25.0)
        for _, lr in loco_candidates:
            for d in ("rigid-rock-gait", "serpentine-coil-glide", "static-glide", "low-locomotion-span", "stiff-legs-glide", "stiff-swim-fly"):
                if d in lr["defects"] and d not in loco_defects:
                    loco_defects.append(d)
        if "rigid-rock-gait" in loco_defects:
            loco_score -= 14.0
        if "serpentine-coil-glide" in loco_defects:
            loco_score -= 14.0
        if "static-glide" in loco_defects:
            loco_score -= 10.0
        elif "low-locomotion-span" in loco_defects:
            loco_score -= 5.0
        if "stiff-legs-glide" in loco_defects:
            loco_score -= 7.0
        if "stiff-swim-fly" in loco_defects:
            loco_score -= 6.0
        loco_score = clamp(loco_score, 0.0, 25.0)
    else:
        loco_score = 10.0

    base85 = loco_score + smooth_score + framing_score + ground_score + style_score
    overall = int(round(clamp(base85 * 100.0 / 85.0, 0.0, 100.0)))
    all_defects = sorted(set(loco_defects + smooth_defects + framing_defects + ground_defects + style_defects))
    # Cap overall score when core locomotion is visibly broken so gliding statues never grade B/C
    dset = set(all_defects)
    if "serpentine-coil-glide" in dset and "static-glide" in dset:
        overall = min(overall, 42)
    elif "serpentine-coil-glide" in dset or "static-glide" in dset:
        overall = min(overall, 52)
    elif "clip-scale-collapse" in dset:
        overall = min(overall, 54)
    elif "rigid-rock-gait" in dset:
        overall = min(overall, 55)
    elif "split-wrap-clip" in dset:
        overall = min(overall, 58)
    elif "stiff-legs-glide" in dset or "stiff-swim-fly" in dset:
        overall = min(overall, 60)
    elif "white-sticker-halo" in dset:
        overall = min(overall, 65)
    # Keep base85 consistent when capped so --vision-bottom cannot push a broken statue to B/C
    if overall < round(base85 * 100.0 / 85.0):
        base85 = round(overall * 85.0 / 100.0, 2)

    worst_clip = None
    if per_clip:
        worst_clip = min(per_clip.items(), key=lambda x: (x[1]["score"], -len(x[1]["defects"])))[0]

    return {
        "id": pack_id,
        "label": meta.get("label") or pack_id,
        "kind": kind,
        "family": family,
        "sourceType": source_type or "blink-native",
        "frameCount": count,
        "overallScore": overall,
        "baseScore85": round(base85, 2),
        "grade": letter_grade(overall),
        "worstClip": worst_clip,
        "defects": all_defects,
        "recommendedStrategy": choose_strategy(all_defects, source_type, overall),
        "pillars": {
            "locomotion": round(loco_score, 2),
            "smoothness": round(smooth_score, 2),
            "framing": round(framing_score, 2),
            "grounding": round(ground_score, 2),
            "styleIntegrity": round(style_score, 2),
        },
        "metrics": {
            "avgSeedSim": avg_seed_sim,
            "meanRestyleIoU": mean_restyle_iou,
            "maxGreenPct": round(max_green_pct, 2),
            "whiteHaloPct": round(white_halo_pct, 1),
            "borderClipClips": [c for c, _ in border_clip_clips],
            "shrinkClips": [c for c, _ in shrink_clips],
            "scaleCollapseClips": [c for c, _ in scale_collapse_clips],
            "splitWrapClips": [c for c, _ in split_wrap_clips],
            "emptyFrames": empty_count,
        },
        "perClip": per_clip,
    }


def main():
    p = argparse.ArgumentParser(description="Grade cel-sheet animation movement realism")
    p.add_argument("manifest", help="Path to <id>-cel12.json")
    p.add_argument("--seed", default="", help="Optional reference seed PNG")
    p.add_argument("--json", action="store_true", help="Output compact JSON")
    args = p.parse_args()
    res = grade_manifest(args.manifest, seed_path=args.seed)
    print(json.dumps(res) if args.json else json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
