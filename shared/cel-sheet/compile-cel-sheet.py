#!/usr/bin/env python3
"""
Pocket Cloud 12-Frame Cel Sheet Compiler (shared/cel-sheet/compile-cel-sheet.py).

Pure Python 3 + Pillow compiler turning two 3x2 #00FF00 cel sheets (or 12 raw frames)
into a stabilized, despill-cleaned, seed-harmonized 12-frame sprite strip:
  - <id>-cel12.png          (default 3072x256 RGBA horizontal strip)
  - <id>-cel12.json         (manifest + per-frame boxes + scale + clips + QA summary)
  - <id>-cel12-qa.png       (4x3 checkerboard QA sheet + anchor/CoM overlay + onion skin)
  - <id>-cel12-preview.webp (12fps animated WebP preview)

Subcommands:
  compile       --sheet-a A --sheet-b B --id ID --out DIR [--seed SEED] [--template T] [--style S]
  reroll-patch  --manifest M --frame K --image IMG [--out DIR]
  from-frames   --frames F0,F1,... --id ID --out DIR [--seed SEED] [--template T] [--style S]
"""

import argparse
import hashlib
import json
import math
import os
import subprocess
import sys
from collections import deque
from statistics import median

from PIL import Image, ImageDraw, ImageEnhance

HERE = os.path.dirname(os.path.abspath(__file__))
SCHEMA_JS = os.path.join(HERE, "cel-schema.js")


def load_template_and_schema(template_id):
    cmd = [
        "node",
        "-e",
        f"const s=require({json.dumps(SCHEMA_JS)});console.log(JSON.stringify({{version:s.CEL_SCHEMA_VERSION,template:s.getTemplate({json.dumps(template_id)})}}));",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return json.loads(res.stdout.strip())


def sha256_file(path):
    if not path or not os.path.isfile(path):
        return ""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()[:16]


def sample_border_rgb(px, w, h):
    rs, gs, bs = [], [], []
    step = max(1, min(w, h) // 100)
    for y in range(0, h, step):
        for x in (0, 2, w - 3, w - 1):
            if 0 <= x < w:
                r, g, b, _ = px[x, y]
                rs.append(r)
                gs.append(g)
                bs.append(b)
    for x in range(0, w, step):
        for y in (0, 2, h - 3, h - 1):
            if 0 <= y < h:
                r, g, b, _ = px[x, y]
                rs.append(r)
                gs.append(g)
                bs.append(b)
    if not rs:
        return (0, 255, 0)
    return (int(median(rs)), int(median(gs)), int(median(bs)))


def is_green_bg(r, g, b, bg_r, bg_g, bg_b, strict=False):
    margin = 24 if strict else 32
    if g > 86 and (g - max(r, b)) > margin:
        return True
    dist = math.sqrt((r - bg_r) ** 2 + (g - bg_g) ** 2 + (b - bg_b) ** 2)
    if dist < (110 if strict else 94) and g > r + 14 and g > b + 14:
        return True
    return False


def chroma_cutout(img, clear_interior=True, strict_green=False):
    rgba = img.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()
    # If already largely transparent (e.g. pre-cutout seed), skip aggressive green flood
    border_alpha = []
    for x in range(0, w, max(1, w // 24)):
        border_alpha.append(px[x, 0][3])
        border_alpha.append(px[x, h - 1][3])
    if border_alpha and median(border_alpha) < 20:
        return rgba

    bg_r, bg_g, bg_b = sample_border_rgb(px, w, h)
    visited = bytearray(w * h)
    bg_mask = bytearray(w * h)
    q = deque()

    def try_seed(x, y):
        idx = y * w + x
        if visited[idx]:
            return
        r, g, b, a = px[x, y]
        if a < 12 or is_green_bg(r, g, b, bg_r, bg_g, bg_b, strict=strict_green):
            visited[idx] = 1
            bg_mask[idx] = 1
            q.append((x, y))

    for x in range(w):
        try_seed(x, 0)
        try_seed(x, h - 1)
    for y in range(h):
        try_seed(0, y)
        try_seed(w - 1, y)

    while q:
        cx, cy = q.popleft()
        for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
            if 0 <= nx < w and 0 <= ny < h:
                nidx = ny * w + nx
                if not visited[nidx]:
                    r, g, b, a = px[nx, ny]
                    if a < 12 or is_green_bg(r, g, b, bg_r, bg_g, bg_b, strict=strict_green):
                        visited[nidx] = 1
                        bg_mask[nidx] = 1
                        q.append((nx, ny))

    if clear_interior:
        for y in range(h):
            off = y * w
            for x in range(w):
                if bg_mask[off + x]:
                    continue
                r, g, b, _ = px[x, y]
                if g > 132 and (g - max(r, b)) > 48:
                    bg_mask[off + x] = 1

    # Clear background and run 2px edge despill
    for y in range(h):
        off = y * w
        for x in range(w):
            if bg_mask[off + x]:
                r, g, b, _ = px[x, y]
                px[x, y] = (r, g, b, 0)

    for y in range(h):
        off = y * w
        for x in range(w):
            if bg_mask[off + x]:
                continue
            near_d = 9
            for dy in (-2, -1, 0, 1, 2):
                ny = y + dy
                if ny < 0 or ny >= h:
                    continue
                noff = ny * w
                for dx in (-2, -1, 0, 1, 2):
                    nx = x + dx
                    if 0 <= nx < w and bg_mask[noff + nx]:
                        d = max(abs(dx), abs(dy))
                        if d < near_d:
                            near_d = d
            if near_d <= 2:
                r, g, b, a = px[x, y]
                max_rb = max(r, b)
                if g > max_rb:
                    g = int(max_rb + (g - max_rb) * (0.20 if near_d == 1 else 0.40))
                if near_d == 1 and (g - max_rb) > 10:
                    a = int(a * 0.55)
                px[x, y] = (r, g, b, a)
    return rgba


def remove_specks(rgba, min_pixels=18, alpha_thresh=24):
    w, h = rgba.size
    px = rgba.load()
    seen = bytearray(w * h)
    for y in range(h):
        for x in range(w):
            idx = y * w + x
            if seen[idx] or px[x, y][3] <= alpha_thresh:
                continue
            comp = []
            q = deque([(x, y)])
            seen[idx] = 1
            while q:
                cx, cy = q.popleft()
                comp.append((cx, cy))
                for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                    if 0 <= nx < w and 0 <= ny < h:
                        nidx = ny * w + nx
                        if not seen[nidx] and px[nx, ny][3] > alpha_thresh:
                            seen[nidx] = 1
                            q.append((nx, ny))
            if len(comp) < min_pixels:
                for cx, cy in comp:
                    r, g, b, _ = px[cx, cy]
                    px[cx, cy] = (r, g, b, 0)
    return rgba


def slice_grid(rgba, cols=3, rows=2, min_pixels=18, alpha_thresh=24):
    """Blob-aware cols x rows grid slicing so overhanging sword/limb tips stay with their cell."""
    cols = max(1, int(cols))
    rows = max(1, int(rows))
    total = cols * rows
    w, h = rgba.size
    cell_w = w / float(cols)
    cell_h = h / float(rows)
    px = rgba.load()
    seen = bytearray(w * h)
    cell_canvases = [Image.new("RGBA", (w, h), (0, 0, 0, 0)) for _ in range(total)]
    cell_px = [c.load() for c in cell_canvases]
    cell_used = [False] * total
    cell_boxes = [None] * total

    def update_box(ci, x0, y0, x1, y1):
        b = cell_boxes[ci]
        if b is None:
            cell_boxes[ci] = [x0, y0, x1, y1]
        else:
            b[0] = min(b[0], x0)
            b[1] = min(b[1], y0)
            b[2] = max(b[2], x1)
            b[3] = max(b[3], y1)

    for y in range(h):
        for x in range(w):
            idx = y * w + x
            if seen[idx] or px[x, y][3] <= alpha_thresh:
                continue
            comp = []
            q = deque([(x, y)])
            seen[idx] = 1
            sx = sy = 0
            x0 = x1 = x
            y0 = y1 = y
            while q:
                cx, cy = q.popleft()
                comp.append((cx, cy))
                sx += cx
                sy += cy
                if cx < x0: x0 = cx
                if cx > x1: x1 = cx
                if cy < y0: y0 = cy
                if cy > y1: y1 = cy
                for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                    if 0 <= nx < w and 0 <= ny < h:
                        nidx = ny * w + nx
                        if not seen[nidx] and px[nx, ny][3] > alpha_thresh:
                            seen[nidx] = 1
                            q.append((nx, ny))
            if len(comp) < min_pixels:
                continue
            bw = x1 - x0 + 1
            bh = y1 - y0 + 1
            if bw > cell_w * 1.38 or bh > cell_h * 1.38:
                for cx, cy in comp:
                    col = min(cols - 1, max(0, int(cx / cell_w)))
                    row = min(rows - 1, max(0, int(cy / cell_h)))
                    ci = row * cols + col
                    cell_px[ci][cx, cy] = px[cx, cy]
                    cell_used[ci] = True
                    update_box(ci, cx, cy, cx, cy)
            else:
                mx = sx / len(comp)
                my = sy / len(comp)
                col = min(cols - 1, max(0, int(mx / cell_w)))
                row = min(rows - 1, max(0, int(my / cell_h)))
                ci = row * cols + col
                dst = cell_px[ci]
                for cx, cy in comp:
                    dst[cx, cy] = px[cx, cy]
                cell_used[ci] = True
                update_box(ci, x0, y0, x1, y1)

    cropped = []
    for ci in range(total):
        if cell_used[ci] and cell_boxes[ci] is not None:
            x0, y0, x1, y1 = cell_boxes[ci]
            cropped.append(cell_canvases[ci].crop((max(0, x0 - 2), max(0, y0 - 2), min(w, x1 + 3), min(h, y1 + 3))))
        else:
            col = ci % cols
            row = ci // cols
            nx0 = int(round(col * cell_w))
            ny0 = int(round(row * cell_h))
            nx1 = int(round((col + 1) * cell_w))
            ny1 = int(round((row + 1) * cell_h))
            sub = rgba.crop((nx0, ny0, nx1, ny1))
            cropped.append(crop_opaque(sub, pad=2))
    return cropped


def slice_grid_3x2(rgba, min_pixels=18, alpha_thresh=24):
    return slice_grid(rgba, 3, 2, min_pixels=min_pixels, alpha_thresh=alpha_thresh)


def crop_opaque(img, pad=2, alpha_thresh=24):
    rgba = img.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()
    min_x, min_y, max_x, max_y = w, h, -1, -1
    for y in range(h):
        for x in range(w):
            if px[x, y][3] > alpha_thresh:
                if x < min_x: min_x = x
                if y < min_y: min_y = y
                if x > max_x: max_x = x
                if y > max_y: max_y = y
    if max_x < min_x:
        return Image.new("RGBA", (8, 8), (0, 0, 0, 0))
    return rgba.crop((max(0, min_x - pad), max(0, min_y - pad), min(w, max_x + pad + 1), min(h, max_y + pad + 1)))


def frame_stats(rgba, alpha_thresh=24):
    w, h = rgba.size
    px = rgba.load()
    min_x, min_y, max_x, max_y = w, h, -1, -1
    sx = sy = sw = 0.0
    count = 0
    for y in range(h):
        for x in range(w):
            a = px[x, y][3]
            if a > alpha_thresh:
                if x < min_x: min_x = x
                if y < min_y: min_y = y
                if x > max_x: max_x = x
                if y > max_y: max_y = y
                wt = a / 255.0
                sx += x * wt
                sy += y * wt
                sw += wt
                count += 1
    if count == 0:
        return {"empty": True, "w": 0, "h": 0, "bbox": [0, 0, 0, 0], "comX": w * 0.5, "comY": h * 0.5, "opaque": 0}
    return {
        "empty": False,
        "w": max_x - min_x + 1,
        "h": max_y - min_y + 1,
        "bbox": [min_x, min_y, max_x, max_y],
        "comX": sx / max(1e-6, sw),
        "comY": sy / max(1e-6, sw),
        "opaque": count,
    }


def median_luminance(rgba, alpha_thresh=40):
    px = rgba.load()
    w, h = rgba.size
    step = max(1, (w * h) // 6000)
    vals = []
    i = 0
    for y in range(h):
        for x in range(w):
            if i % step == 0:
                r, g, b, a = px[x, y]
                if a > alpha_thresh:
                    vals.append(0.299 * r + 0.587 * g + 0.114 * b)
            i += 1
    return float(median(vals)) if vals else 0.0


def harmonize_to_seed(frames, seed_rgba, is_vfx=False):
    if is_vfx or seed_rgba is None:
        return frames, 1.0
    seed_lum = median_luminance(seed_rgba)
    if seed_lum < 15.0:
        return frames, 1.0
    out = []
    factors = []
    for f in frames:
        fl = median_luminance(f)
        if fl < 15.0:
            out.append(f)
            continue
        ratio = seed_lum / fl
        # Gentle harmonization so we preserve artistic lighting while locking Sheet A & B together
        ratio = max(0.88, min(1.14, 1.0 + (ratio - 1.0) * 0.55))
        factors.append(ratio)
        if abs(ratio - 1.0) > 0.02:
            r, g, b, a = f.split()
            rgb = Image.merge("RGB", (r, g, b))
            rgb = ImageEnhance.Brightness(rgb).enhance(ratio)
            nr, ng, nb = rgb.split()
            out.append(Image.merge("RGBA", (nr, ng, nb, a)))
        else:
            out.append(f)
    return out, (round(sum(factors) / len(factors), 3) if factors else 1.0)


def compute_base_scale(frames, template, frame_w, frame_h, pad_x=10, pad_y=10):
    stats = [frame_stats(f) for f in frames]
    mode = template.get("normalizeMode", "pose-budget")
    anchor_y = float(template.get("anchorY", 0.92))
    if mode in ("global-sheet", "global-center"):
        max_w = max([s["w"] for s in stats if not s["empty"]] or [1])
        max_h = max([s["h"] for s in stats if not s["empty"]] or [1])
        avail_w = max(16, frame_w - pad_x * 2)
        avail_h = max(16, frame_h - pad_y * 2)
        return min(avail_w / max_w, avail_h / max_h)

    upright = template.get("uprightFrames") or [0, 1, 2, 3, 4, 5]
    u_heights = [stats[i]["h"] for i in upright if i < len(stats) and not stats[i]["empty"]]
    if not u_heights:
        u_heights = [s["h"] for s in stats if not s["empty"]] or [1]
    med_h = float(median(u_heights))
    target_h = frame_h * min(0.80, anchor_y - 0.10)
    return target_h / max(1.0, med_h)


def extract_frame_landmarks(canvas, frame_w, frame_h, alpha_thr=24):
    """Extract normalized [u, v] silhouette contact landmarks (facing +X right)."""
    pix = canvas.load()
    pts = []
    min_x, min_y = frame_w, frame_h
    max_x, max_y = -1, -1
    for y in range(frame_h):
        for x in range(frame_w):
            if pix[x, y][3] >= alpha_thr:
                pts.append((x, y))
                if x < min_x: min_x = x
                if x > max_x: max_x = x
                if y < min_y: min_y = y
                if y > max_y: max_y = y
    if not pts:
        return None
    bw = max(1, max_x - min_x + 1)
    bh = max(1, max_y - min_y + 1)

    def _avg(sel, fx, fy):
        if not sel:
            return [round(fx / frame_w, 4), round(fy / frame_h, 4)]
        sx = sum(p[0] for p in sel) / len(sel)
        sy = sum(p[1] for p in sel) / len(sel)
        return [round(sx / frame_w, 4), round(sy / frame_h, 4)]

    # Front tip: rightmost opaque cluster in upper-middle 72% of body bbox
    upper_cut_front = min_y + bh * 0.72
    front_band = [p for p in pts if p[1] <= upper_cut_front]
    front_max_x = max((p[0] for p in front_band), default=max_x)
    front_edge = [p for p in front_band if p[0] >= front_max_x - max(3, bw * 0.04)]
    front_tip = _avg(front_edge, front_max_x, (min_y + max_y) * 0.5)

    # Rear tip: leftmost opaque cluster in upper-middle 78% of body bbox
    upper_cut_rear = min_y + bh * 0.78
    rear_band = [p for p in pts if p[1] <= upper_cut_rear]
    rear_min_x = min((p[0] for p in rear_band), default=min_x)
    rear_edge = [p for p in rear_band if p[0] <= rear_min_x + max(3, bw * 0.04)]
    rear_tip = _avg(rear_edge, rear_min_x, (min_y + max_y) * 0.5)

    # Top tip: highest opaque pixel cluster (ears/crown or raised scorpion stinger)
    top_edge = [p for p in pts if p[1] <= min_y + max(3, bh * 0.06)]
    top_tip = _avg(top_edge, (min_x + max_x) * 0.5, min_y)

    # Head center: centroid of front-most 30% opaque pixels in upper 68% of bbox
    head_cut_x = min_x + bw * 0.70
    head_cut_y = min_y + bh * 0.68
    head_pts = [p for p in pts if p[0] >= head_cut_x and p[1] <= head_cut_y]
    head_center = _avg(head_pts, min_x + bw * 0.80, min_y + bh * 0.36)

    # Feet: bottom 12% opaque band
    foot_cut_y = max_y - max(3, bh * 0.12)
    foot_pts = [p for p in pts if p[1] >= foot_cut_y]
    if foot_pts:
        fl_x = min(p[0] for p in foot_pts)
        fr_x = max(p[0] for p in foot_pts)
        fl_y = sum(p[1] for p in foot_pts if p[0] <= fl_x + 6) / max(1, sum(1 for p in foot_pts if p[0] <= fl_x + 6))
        fr_y = sum(p[1] for p in foot_pts if p[0] >= fr_x - 6) / max(1, sum(1 for p in foot_pts if p[0] >= fr_x - 6))
        foot_left = [round(fl_x / frame_w, 4), round(fl_y / frame_h, 4)]
        foot_right = [round(fr_x / frame_w, 4), round(fr_y / frame_h, 4)]
    else:
        foot_left = [round((min_x + bw * 0.25) / frame_w, 4), round(max_y / frame_h, 4)]
        foot_right = [round((min_x + bw * 0.75) / frame_w, 4), round(max_y / frame_h, 4)]

    return {
        "bodyLengthNorm": round(bw / frame_w, 4),
        "bodyHeightNorm": round(bh / frame_h, 4),
        "frontTip": front_tip,
        "rearTip": rear_tip,
        "topTip": top_tip,
        "headCenter": head_center,
        "footLeft": foot_left,
        "footRight": foot_right,
        "footSpanNorm": round(max(0.05, foot_right[0] - foot_left[0]), 4),
    }


def place_frame(cropped, base_scale, template, frame_w, frame_h, pad_x=8, pad_y=8):
    st = frame_stats(cropped)
    canvas = Image.new("RGBA", (frame_w, frame_h), (0, 0, 0, 0))
    if st["empty"]:
        return canvas, {"empty": True, "scale": 0, "box": [0, 0, 0, 0], "comX": frame_w * 0.5, "comY": frame_h * 0.5}

    x0, y0, x1, y1 = st["bbox"]
    tight = cropped.crop((x0, y0, x1 + 1, y1 + 1))
    tw, th = tight.size
    com_x_local = st["comX"] - x0
    com_y_local = st["comY"] - y0

    anchor_mode = template.get("anchorMode", "bottom-center")
    anchor_x = float(template.get("anchorX", 0.5))
    anchor_y = float(template.get("anchorY", 0.92))

    max_w = max(16, frame_w - pad_x * 2)
    max_h = max(16, int(frame_h * (anchor_y - 0.04)) if anchor_mode == "bottom-center" else frame_h - pad_y * 2)
    scale = min(base_scale, max_w / max(1.0, tw), max_h / max(1.0, th))

    nw = max(1, int(round(tw * scale)))
    nh = max(1, int(round(th * scale)))
    resized = tight.resize((nw, nh), Image.Resampling.LANCZOS)

    if anchor_mode == "center":
        dest_x = int(round(frame_w * anchor_x - nw * 0.5))
        dest_y = int(round(frame_h * anchor_y - nh * 0.5))
    else:
        # Align horizontal center-of-mass softly to frame center, clamped so frame never clips
        scaled_com_x = com_x_local * scale
        desired_x = frame_w * anchor_x - scaled_com_x
        dest_x = int(round(max(pad_x, min(frame_w - pad_x - nw, desired_x))))
        dest_y = int(round(frame_h * anchor_y - nh))

    dest_x = max(0, min(frame_w - nw, dest_x))
    dest_y = max(0, min(frame_h - nh, dest_y))
    canvas.alpha_composite(resized, (dest_x, dest_y))

    final_st = frame_stats(canvas)
    landmarks = extract_frame_landmarks(canvas, frame_w, frame_h)
    meta_out = {
        "empty": False,
        "scale": round(scale, 4),
        "box": final_st["bbox"],
        "w": final_st["w"],
        "h": final_st["h"],
        "comX": round(final_st["comX"], 2),
        "comY": round(final_st["comY"], 2),
        "opaque": final_st["opaque"],
    }
    if landmarks:
        meta_out["landmarks"] = landmarks
    return canvas, meta_out


def draw_checkerboard(draw, x0, y0, w, h, tile=16):
    c1 = (40, 44, 54, 255)
    c2 = (56, 62, 74, 255)
    for y in range(0, h, tile):
        for x in range(0, w, tile):
            col = c1 if ((x // tile) + (y // tile)) % 2 == 0 else c2
            draw.rectangle([x0 + x, y0 + y, x0 + min(w, x + tile) - 1, y0 + min(h, y + tile) - 1], fill=col)


def build_qa_sheet(placed_frames, template, frame_w, frame_h, out_path, clips_override=None, frame_labels=None):
    total = len(placed_frames)
    cols = 4 if total <= 12 else 8
    rows = max(1, math.ceil(total / float(cols)))
    clips_map = clips_override if clips_override is not None else (template.get("clips") or {})
    onion_rows = []
    if clips_override is not None:
        for cname in ("walk", "run", "slash", "idle", "play"):
            cdef = clips_map.get(cname)
            if cdef and isinstance(cdef.get("frames"), list) and len(cdef["frames"]) >= 4:
                onion_rows.append((cname, [i for i in cdef["frames"] if i < total]))
        if not onion_rows:
            onion_rows.append(("cycle", [i for i in (template.get("onionSkinFrames") or [2, 3, 4, 5]) if i < total]))
    else:
        onion_rows.append(("cycle", [i for i in (template.get("onionSkinFrames") or [2, 3, 4, 5]) if i < total]))

    onion_h = len(onion_rows) * (frame_h + 28)
    qa_w = cols * frame_w
    qa_h = rows * frame_h + onion_h
    qa = Image.new("RGBA", (qa_w, qa_h), (24, 26, 34, 255))
    d = ImageDraw.Draw(qa)

    anchor_mode = template.get("anchorMode", "bottom-center")
    anchor_x = float(template.get("anchorX", 0.5))
    anchor_y = float(template.get("anchorY", 0.92))
    frame_defs = template.get("frames") or []

    for i, fr in enumerate(placed_frames):
        cx = (i % cols) * frame_w
        cy = (i // cols) * frame_h
        draw_checkerboard(d, cx, cy, frame_w, frame_h, 16)
        qa.alpha_composite(fr, (cx, cy))
        if anchor_mode == "bottom-center":
            ay = cy + int(round(frame_h * anchor_y))
            d.line([(cx, ay), (cx + frame_w, ay)], fill=(255, 72, 72, 200), width=2)
        else:
            ax = cx + int(round(frame_w * anchor_x))
            ay = cy + int(round(frame_h * anchor_y))
            d.line([(ax - 12, ay), (ax + 12, ay)], fill=(255, 72, 72, 200), width=2)
            d.line([(ax, ay - 12), (ax, ay + 12)], fill=(255, 72, 72, 200), width=2)
        st = frame_stats(fr)
        if not st["empty"]:
            mx = cx + int(round(st["comX"]))
            my = cy + int(round(st["comY"]))
            d.ellipse([mx - 3, my - 3, mx + 3, my + 3], fill=(40, 230, 255, 220))
        d.rectangle([cx, cy, cx + frame_w - 1, cy + frame_h - 1], outline=(100, 110, 130, 160), width=1)
        if frame_labels and i < len(frame_labels):
            label = frame_labels[i]
        elif i < len(frame_defs):
            label = frame_defs[i]["label"]
        else:
            label = f"F{i}"
        d.rectangle([cx + 4, cy + 4, cx + min(frame_w - 6, 152), cy + 22], fill=(10, 12, 18, 195))
        d.text((cx + 8, cy + 7), f"{i}: {label[:18]}", fill=(255, 230, 130, 255))

    tints = [(255, 80, 80), (255, 200, 60), (80, 240, 140), (80, 180, 255)]
    for ri, (cname, onion_idxs) in enumerate(onion_rows):
        strip_y = rows * frame_h + ri * (frame_h + 28)
        d.text((10, strip_y + 6), f"ONION-SKIN [{cname.upper()}] ({len(onion_idxs)}f: {onion_idxs[:8]})", fill=(150, 235, 255, 255))
        ox = 0
        oy = strip_y + 24
        draw_checkerboard(d, ox, oy, frame_w, frame_h, 16)
        for k, fi in enumerate(onion_idxs[:4]):
            src = placed_frames[fi].copy()
            r, g, b, a = src.split()
            a = a.point(lambda v: int(v * 0.42))
            tc = tints[k % len(tints)]
            tinted = Image.merge("RGBA", (
                r.point(lambda v, c=tc[0]: int(v * 0.55 + c * 0.45)),
                g.point(lambda v, c=tc[1]: int(v * 0.55 + c * 0.45)),
                b.point(lambda v, c=tc[2]: int(v * 0.55 + c * 0.45)),
                a,
            ))
            qa.alpha_composite(tinted, (ox, oy))
        d.rectangle([ox, oy, ox + frame_w - 1, oy + frame_h - 1], outline=(255, 200, 80, 200), width=2)
        max_side = max(1, cols - 1)
        for k, fi in enumerate(onion_idxs[:max_side]):
            sx = (k + 1) * frame_w
            draw_checkerboard(d, sx, oy, frame_w, frame_h, 16)
            qa.alpha_composite(placed_frames[fi], (sx, oy))
            if anchor_mode == "bottom-center":
                ay = oy + int(round(frame_h * anchor_y))
                d.line([(sx, ay), (sx + frame_w, ay)], fill=(255, 72, 72, 200), width=2)
            d.text((sx + 8, oy + 6), f"F{fi}", fill=(255, 255, 255, 240))

    qa.convert("RGB").save(out_path, optimize=True)


def build_webp_preview(placed_frames, template, out_path, clip_def=None):
    clips = template.get("clips") or {}
    clip = clip_def if clip_def is not None else (clips.get("run") or clips.get("play") or clips.get("idle"))
    idxs = [i for i in (clip.get("frames") if clip else list(range(len(placed_frames)))) if i < len(placed_frames)]
    if not idxs:
        return
    fps = float(clip.get("fps", 12)) if clip else 12.0
    dur_ms = max(40, int(round(1000.0 / max(1.0, fps))))
    bg = (28, 32, 42, 255)
    seq = []
    for i in idxs:
        frame = Image.new("RGBA", placed_frames[i].size, bg)
        frame.alpha_composite(placed_frames[i])
        seq.append(frame)
    seq[0].save(
        out_path,
        format="WEBP",
        save_all=True,
        append_images=seq[1:],
        duration=dur_ms,
        loop=0,
        lossless=False,
        quality=84,
    )


def _save_atlas_png(atlas, out_path, quantize=True):
    """Save RGBA atlas as PNG; use 256-color FASTOCTREE quantization for compact mobile-safe cel atlases."""
    if quantize:
        pal = atlas.convert("RGBA").quantize(colors=256, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE)
        pal.save(out_path, format="PNG", optimize=True, compress_level=9)
    else:
        atlas.save(out_path, format="PNG", optimize=True, compress_level=9)


def save_outputs(placed_frames, per_frame, base_scale, template, schema_ver, args, out_dir, seed_hash, lum_factor, clips_override=None, frame_labels=None):
    os.makedirs(out_dir, exist_ok=True)
    fw = int(args.frame_w)
    fh = int(args.frame_h)
    total = len(placed_frames)
    atlas_cols = total if total <= 12 else 8
    atlas_rows = max(1, math.ceil(total / float(atlas_cols)))
    atlas = Image.new("RGBA", (fw * atlas_cols, fh * atlas_rows), (0, 0, 0, 0))
    for i, fr in enumerate(placed_frames):
        col = i % atlas_cols
        row = i // atlas_cols
        atlas.alpha_composite(fr, (col * fw, row * fh))

    strip_name = f"{args.id}-cel12.png"
    meta_name = f"{args.id}-cel12.json"
    qa_name = f"{args.id}-cel12-qa.png"
    webp_name = f"{args.id}-cel12-preview.webp"
    clips_out = clips_override if clips_override is not None else template.get("clips", {})

    _save_atlas_png(atlas, os.path.join(out_dir, strip_name), quantize=not getattr(args, "no_quantize", False))
    build_qa_sheet(placed_frames, template, fw, fh, os.path.join(out_dir, qa_name), clips_override=clips_out, frame_labels=frame_labels)
    main_clip = clips_out.get("run") or clips_out.get("play") or clips_out.get("idle")
    build_webp_preview(placed_frames, template, os.path.join(out_dir, webp_name), clip_def=main_clip)
    for cname in ("walk", "run"):
        if cname in clips_out and len(clips_out[cname].get("frames") or []) >= 4:
            build_webp_preview(placed_frames, template, os.path.join(out_dir, f"{args.id}-{cname}-preview.webp"), clip_def=clips_out[cname])

    manifest = {
        "schemaVersion": schema_ver,
        "id": args.id,
        "label": getattr(args, "label", "") or args.id,
        "template": template["id"],
        "stylePack": getattr(args, "style", "boston-bastion-ink") or "boston-bastion-ink",
        "image": strip_name,
        "qaImage": qa_name,
        "previewWebp": webp_name,
        "frameCount": total,
        "cols": atlas_cols,
        "rows": atlas_rows,
        "frameW": fw,
        "frameH": fh,
        "anchorMode": template.get("anchorMode", "bottom-center"),
        "anchor": {"x": float(template.get("anchorX", 0.5)), "y": float(template.get("anchorY", 0.92))},
        "baseScale": round(float(base_scale), 5),
        "sourceSeedHash": seed_hash,
        "luminanceFactor": lum_factor,
        "clips": clips_out,
        "frames": per_frame,
    }
    meta_path = os.path.join(out_dir, meta_name)
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
    return manifest, meta_path


def cmd_compile(args):
    loaded = load_template_and_schema(args.template)
    schema_ver = loaded["version"]
    template = loaded["template"]
    is_vfx = bool(template.get("isVfx"))
    clear_int = not args.keep_interior_green

    sheet_a = remove_specks(chroma_cutout(Image.open(args.sheet_a), clear_interior=clear_int))
    sheet_b = remove_specks(chroma_cutout(Image.open(args.sheet_b), clear_interior=clear_int))

    frames_a = slice_grid_3x2(sheet_a)
    frames_b = slice_grid_3x2(sheet_b)
    raw_frames = frames_a + frames_b

    seed_rgba = None
    seed_hash = ""
    if args.seed and os.path.isfile(args.seed):
        seed_rgba = chroma_cutout(Image.open(args.seed), clear_interior=clear_int)
        seed_hash = sha256_file(args.seed)

    raw_frames, lum_factor = harmonize_to_seed(raw_frames, seed_rgba, is_vfx=is_vfx)
    base_scale = compute_base_scale(raw_frames, template, args.frame_w, args.frame_h)

    placed = []
    per_frame = []
    for i, rf in enumerate(raw_frames):
        pf, meta_f = place_frame(rf, base_scale, template, args.frame_w, args.frame_h)
        meta_f["idx"] = i
        if i < len(template["frames"]):
            meta_f["slot"] = template["frames"][i]["slot"]
        placed.append(pf)
        per_frame.append(meta_f)

    manifest, meta_path = save_outputs(placed, per_frame, base_scale, template, schema_ver, args, args.out, seed_hash, lum_factor)
    print(json.dumps({"ok": True, "manifest": meta_path, "id": manifest["id"], "frameCount": manifest["frameCount"], "baseScale": manifest["baseScale"]}))


def cmd_from_frames(args):
    loaded = load_template_and_schema(args.template)
    schema_ver = loaded["version"]
    template = loaded["template"]
    is_vfx = bool(template.get("isVfx"))
    clear_int = not args.keep_interior_green

    paths = [p.strip() for p in args.frames.split(",") if p.strip()]
    if len(paths) < 12:
        raise SystemExit(f"Need at least 12 frame paths, got {len(paths)}")
    raw_frames = []
    for p in paths[:12]:
        cut = remove_specks(chroma_cutout(Image.open(p), clear_interior=clear_int))
        raw_frames.append(crop_opaque(cut, pad=2))

    seed_rgba = None
    seed_hash = ""
    if args.seed and os.path.isfile(args.seed):
        seed_rgba = chroma_cutout(Image.open(args.seed), clear_interior=clear_int)
        seed_hash = sha256_file(args.seed)

    raw_frames, lum_factor = harmonize_to_seed(raw_frames, seed_rgba, is_vfx=is_vfx)
    base_scale = compute_base_scale(raw_frames, template, args.frame_w, args.frame_h)
    placed = []
    per_frame = []
    for i, rf in enumerate(raw_frames):
        pf, meta_f = place_frame(rf, base_scale, template, args.frame_w, args.frame_h)
        meta_f["idx"] = i
        if i < len(template["frames"]):
            meta_f["slot"] = template["frames"][i]["slot"]
        placed.append(pf)
        per_frame.append(meta_f)

    manifest, meta_path = save_outputs(placed, per_frame, base_scale, template, schema_ver, args, args.out, seed_hash, lum_factor)
    print(json.dumps({"ok": True, "manifest": meta_path, "id": manifest["id"], "frameCount": manifest["frameCount"]}))


def cmd_compile_pack(args):
    with open(args.spec, "r", encoding="utf-8") as f:
        spec = json.load(f)
    spec_dir = os.path.dirname(os.path.abspath(args.spec))
    out_dir = args.out or spec_dir
    pack_id = spec["id"]
    loaded = load_template_and_schema(spec.get("template", "hero-12"))
    schema_ver = loaded["version"]
    template = loaded["template"]
    is_vfx = bool(template.get("isVfx"))
    clear_int = not (args.keep_interior_green or spec.get("keepInteriorGreen"))

    raw_frames = []
    frame_labels = []
    frame_slots = []
    clips_out = {}

    sheet_a_path = os.path.join(spec_dir, "sheet-a.png")
    sheet_b_path = os.path.join(spec_dir, "sheet-b.png")
    if os.path.isfile(sheet_a_path) and os.path.isfile(sheet_b_path):
        sa = remove_specks(chroma_cutout(Image.open(sheet_a_path), clear_interior=clear_int))
        sb = remove_specks(chroma_cutout(Image.open(sheet_b_path), clear_interior=clear_int))
        base_frames = slice_grid(sa, 3, 2) + slice_grid(sb, 3, 2)
        raw_frames.extend(base_frames)
        tframes = template.get("frames") or []
        for i in range(len(base_frames)):
            frame_labels.append(tframes[i]["label"] if i < len(tframes) else f"base_{i}")
            frame_slots.append(tframes[i]["slot"] if i < len(tframes) else f"base_{i}")
        for cname, cdef in (template.get("clips") or {}).items():
            clips_out[cname] = {"frames": list(cdef["frames"]), "fps": cdef["fps"], "loop": bool(cdef.get("loop", True))}
    elif os.path.isfile(sheet_a_path):
        sa = remove_specks(chroma_cutout(Image.open(sheet_a_path), clear_interior=clear_int))
        base_frames = slice_grid(sa, 3, 2)
        raw_frames.extend(base_frames)
        tframes = template.get("frames") or []
        for i in range(len(base_frames)):
            frame_labels.append(tframes[i]["label"] if i < len(tframes) else f"base_{i}")
            frame_slots.append(tframes[i]["slot"] if i < len(tframes) else f"base_{i}")
        tpl_clips = template.get("clips") or {}
        for cname, cdef in tpl_clips.items():
            valid_frames = [fi for fi in (cdef.get("frames") or []) if fi < len(base_frames)]
            if valid_frames:
                clips_out[cname] = {"frames": valid_frames, "fps": cdef["fps"], "loop": bool(cdef.get("loop", True))}
        fallback_clips = {
            "idle": ([0, 1, 2, 3], 6, True),
            "walk": ([0, 1, 2, 3], 8, True),
            "run": ([4, 5, 2, 1], 10, True),
            "attack": ([5, 4, 1, 0], 11, False),
            "hit": ([3], 6, False),
        }
        for cname, (fidxs, fps, loop) in fallback_clips.items():
            valid_frames = [fi for fi in fidxs if fi < len(base_frames)]
            if not valid_frames:
                continue
            cur = clips_out.get(cname)
            if cur is None or (cname != "hit" and len(set(cur["frames"])) < 3):
                clips_out[cname] = {"frames": valid_frames, "fps": fps, "loop": loop}

    dyn = spec.get("dynamicClips") or {}
    upright_indices = list(template.get("uprightFrames") or [0, 1, 2, 3, 4, 5]) if raw_frames else []
    for cname, cdef in dyn.items():
        sheet_rel = cdef.get("sheetFile") or os.path.join("clips", f"{cname}.png")
        cpath = os.path.join(spec_dir, sheet_rel) if not os.path.isabs(sheet_rel) else sheet_rel
        if not os.path.isfile(cpath):
            continue
        cols = max(1, int(cdef.get("cols", 4)))
        rows = max(1, int(cdef.get("rows", 2)))
        nframes = int(cdef.get("frames", cols * rows))
        cut = remove_specks(chroma_cutout(Image.open(cpath), clear_interior=clear_int))
        sliced = slice_grid(cut, cols, rows)[:nframes]
        start_idx = len(raw_frames)
        raw_frames.extend(sliced)
        idxs = list(range(start_idx, start_idx + len(sliced)))
        for k in range(len(sliced)):
            frame_labels.append(f"{cname}_{k}")
            frame_slots.append(f"{cname}_{k}")
        clips_out[cname] = {
            "frames": idxs,
            "fps": float(cdef.get("fps", 12)),
            "loop": bool(cdef.get("loop", True)),
            "preset": cdef.get("preset", ""),
        }
        if cname in ("walk", "idle"):
            upright_indices.extend(idxs)

    if not raw_frames:
        raise SystemExit(f"No sheets found in {spec_dir} to compile")

    seed_rgba = None
    seed_hash = ""
    if spec.get("seedFile"):
        sp = os.path.join(spec_dir, spec["seedFile"])
        if os.path.isfile(sp):
            seed_rgba = chroma_cutout(Image.open(sp), clear_interior=clear_int)
            seed_hash = sha256_file(sp)

    raw_frames, lum_factor = harmonize_to_seed(raw_frames, seed_rgba, is_vfx=is_vfx)
    tpl_norm = dict(template)
    if upright_indices:
        tpl_norm["uprightFrames"] = [i for i in upright_indices if i < len(raw_frames)]
    base_scale = compute_base_scale(raw_frames, tpl_norm, args.frame_w, args.frame_h)

    placed = []
    per_frame = []
    for i, rf in enumerate(raw_frames):
        pf, meta_f = place_frame(rf, base_scale, template, args.frame_w, args.frame_h)
        meta_f["idx"] = i
        meta_f["slot"] = frame_slots[i] if i < len(frame_slots) else f"f_{i}"
        placed.append(pf)
        per_frame.append(meta_f)

    class _Args:
        pass
    a = _Args()
    a.id = pack_id
    a.label = spec.get("label") or pack_id
    a.style = spec.get("stylePack") or "boston-bastion-ink"
    a.frame_w = int(args.frame_w)
    a.frame_h = int(args.frame_h)
    a.no_quantize = bool(getattr(args, "no_quantize", False))

    manifest, meta_path = save_outputs(
        placed, per_frame, base_scale, template, schema_ver, a, out_dir, seed_hash, lum_factor,
        clips_override=clips_out, frame_labels=frame_labels,
    )
    print(json.dumps({
        "ok": True, "manifest": meta_path, "id": manifest["id"],
        "frameCount": manifest["frameCount"], "cols": manifest["cols"], "rows": manifest["rows"],
        "clips": {k: len(v["frames"]) for k, v in clips_out.items()}, "baseScale": manifest["baseScale"],
    }))


def cmd_reroll_patch(args):
    with open(args.manifest, "r", encoding="utf-8") as f:
        manifest = json.load(f)
    out_dir = args.out or os.path.dirname(os.path.abspath(args.manifest))
    loaded = load_template_and_schema(manifest.get("template", "hero-12"))
    template = loaded["template"]
    fw = int(manifest["frameW"])
    fh = int(manifest["frameH"])
    count = int(manifest["frameCount"])
    cols = int(manifest.get("cols") or count)
    rows = int(manifest.get("rows") or max(1, math.ceil(count / float(cols))))
    fi = int(args.frame)
    if fi < 0 or fi >= count:
        raise SystemExit(f"Frame index {fi} out of range")

    strip_path = os.path.join(os.path.dirname(os.path.abspath(args.manifest)), manifest["image"])
    atlas = Image.open(strip_path).convert("RGBA")
    placed = [
        atlas.crop(((i % cols) * fw, (i // cols) * fh, ((i % cols) + 1) * fw, ((i // cols) + 1) * fh))
        for i in range(count)
    ]

    clear_int = not args.keep_interior_green
    patch_rgba = crop_opaque(remove_specks(chroma_cutout(Image.open(args.image), clear_interior=clear_int)), pad=2)
    seed_rgba = None
    if args.seed and os.path.isfile(args.seed):
        seed_rgba = chroma_cutout(Image.open(args.seed), clear_interior=clear_int)
    harmonized, _ = harmonize_to_seed([patch_rgba], seed_rgba, is_vfx=bool(template.get("isVfx")))
    base_scale = float(manifest.get("baseScale") or 1.0)
    if args.auto_scale:
        base_scale = compute_base_scale([harmonized[0]], template, fw, fh)
    pf, meta_f = place_frame(harmonized[0], base_scale, template, fw, fh)
    meta_f["idx"] = fi
    prev_slot = manifest["frames"][fi].get("slot") if fi < len(manifest.get("frames", [])) else None
    meta_f["slot"] = prev_slot or (template["frames"][fi]["slot"] if fi < len(template["frames"]) else f"f_{fi}")

    placed[fi] = pf
    manifest["frames"][fi] = meta_f

    os.makedirs(out_dir, exist_ok=True)
    new_atlas = Image.new("RGBA", (fw * cols, fh * rows), (0, 0, 0, 0))
    for i, fr in enumerate(placed):
        new_atlas.alpha_composite(fr, ((i % cols) * fw, (i // cols) * fh))
    _save_atlas_png(new_atlas, os.path.join(out_dir, manifest["image"]), quantize=not getattr(args, "no_quantize", False))
    clips_out = manifest.get("clips") or template.get("clips") or {}
    frame_labels = [f.get("slot") or f"F{i}" for i, f in enumerate(manifest.get("frames") or [])]
    build_qa_sheet(placed, template, fw, fh, os.path.join(out_dir, manifest["qaImage"]), clips_override=clips_out, frame_labels=frame_labels)
    build_webp_preview(placed, template, os.path.join(out_dir, manifest["previewWebp"]), clip_def=clips_out.get("run") or clips_out.get("play"))
    out_meta = os.path.join(out_dir, os.path.basename(args.manifest))
    with open(out_meta, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
    print(json.dumps({"ok": True, "patchedFrame": fi, "manifest": out_meta, "frameMeta": meta_f}))


def main():
    p = argparse.ArgumentParser(description="Pocket Cloud Dynamic Multi-Moveset Cel Sheet Compiler")
    sub = p.add_subparsers(dest="cmd", required=True)

    c = sub.add_parser("compile")
    c.add_argument("--sheet-a", required=True)
    c.add_argument("--sheet-b", required=True)
    c.add_argument("--id", required=True)
    c.add_argument("--out", required=True)
    c.add_argument("--seed", default="")
    c.add_argument("--label", default="")
    c.add_argument("--template", default="hero-12")
    c.add_argument("--style", default="boston-bastion-ink")
    c.add_argument("--frame-w", type=int, default=256)
    c.add_argument("--frame-h", type=int, default=256)
    c.add_argument("--keep-interior-green", action="store_true")
    c.add_argument("--no-quantize", action="store_true")
    c.set_defaults(func=cmd_compile)

    cp = sub.add_parser("compile-pack")
    cp.add_argument("--spec", required=True)
    cp.add_argument("--out", default="")
    cp.add_argument("--frame-w", type=int, default=224)
    cp.add_argument("--frame-h", type=int, default=224)
    cp.add_argument("--keep-interior-green", action="store_true")
    cp.add_argument("--no-quantize", action="store_true")
    cp.set_defaults(func=cmd_compile_pack)

    ff = sub.add_parser("from-frames")
    ff.add_argument("--frames", required=True)
    ff.add_argument("--id", required=True)
    ff.add_argument("--out", required=True)
    ff.add_argument("--seed", default="")
    ff.add_argument("--label", default="")
    ff.add_argument("--template", default="hero-12")
    ff.add_argument("--style", default="boston-bastion-ink")
    ff.add_argument("--frame-w", type=int, default=256)
    ff.add_argument("--frame-h", type=int, default=256)
    ff.add_argument("--keep-interior-green", action="store_true")
    ff.set_defaults(func=cmd_from_frames)

    rp = sub.add_parser("reroll-patch")
    rp.add_argument("--manifest", required=True)
    rp.add_argument("--frame", type=int, required=True)
    rp.add_argument("--image", required=True)
    rp.add_argument("--seed", default="")
    rp.add_argument("--out", default="")
    rp.add_argument("--auto-scale", action="store_true")
    rp.add_argument("--keep-interior-green", action="store_true")
    rp.add_argument("--no-quantize", action="store_true")
    rp.set_defaults(func=cmd_reroll_patch)

    args = p.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
