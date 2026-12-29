#!/usr/bin/env python3
"""
Blink the End — Grounded Boston x Bastion-Craft Art & 2.5D Rig Compiler.

Pure Python 3 + Pillow CLI reusing Pocket Cloud Video Studio chroma-cutout &
silhouette math to deterministically compile, verify, and pack:
  - compile-rig      : 2x2 #00FF00 anatomy sheet -> single-atlas <name>-parts.png + <name>-rig.json
  - compile-tile     : raw painted floor -> seamless 512x512 JPG + Figure-Ground contrast gate
  - compile-wall-prop: #00FF00 North architectural wall (window cutouts) or prop PNG cutout
  - --verify-all     : audits every compiled rig & biome floor tile under assets/

Zero external dependencies beyond Pillow (PIL).
"""

import argparse
import json
import math
import os
import subprocess
import sys
from collections import deque
from statistics import median

from PIL import Image, ImageDraw, ImageEnhance, ImageFilter

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
APP_ASSETS = os.path.join(REPO_ROOT, "apps", "blink-breaker", "public", "assets")
ARTICULATION_JS = os.path.join(REPO_ROOT, "apps", "video-studio", "lib", "articulation-engine.js")


def load_blueprint(family_id):
    cmd = [
        "node",
        "-e",
        f"const a=require({json.dumps(ARTICULATION_JS)});console.log(JSON.stringify(a.getAnatomyBlueprint({json.dumps(family_id)})));",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return json.loads(res.stdout.strip())


def sample_border_rgb(px, w, h):
    rs, gs, bs = [], [], []
    step = max(1, min(w, h) // 120)
    for y in range(0, h, step):
        for x in (0, 2, w - 3, w - 1):
            if 0 <= x < w:
                r, g, b, _ = px[x, y]
                rs.append(r); gs.append(g); bs.append(b)
    for x in range(0, w, step):
        for y in (0, 2, h - 3, h - 1):
            if 0 <= y < h:
                r, g, b, _ = px[x, y]
                rs.append(r); gs.append(g); bs.append(b)
    if not rs:
        return (0, 255, 0)
    return (int(median(rs)), int(median(gs)), int(median(bs)))


def is_green_bg(r, g, b, bg_r, bg_g, bg_b, strict=False):
    margin = 22 if strict else 30
    if g > 88 and (g - max(r, b)) > margin:
        return True
    dist = math.sqrt((r - bg_r) ** 2 + (g - bg_g) ** 2 + (b - bg_b) ** 2)
    if dist < (112 if strict else 96) and g > r + 14 and g > b + 14:
        return True
    return False


def chroma_cutout(img, clear_interior=True, strict_green=False):
    rgba = img.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()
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
                if g > 130 and (g - max(r, b)) > 48:
                    bg_mask[off + x] = 1

    # Zero bg pixels and despill green fringe within 2px of transparency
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
            near_bg = False
            for dy in (-2, -1, 0, 1, 2):
                ny = y + dy
                if ny < 0 or ny >= h:
                    continue
                for dx in (-2, -1, 0, 1, 2):
                    nx = x + dx
                    if 0 <= nx < w and bg_mask[ny * w + nx]:
                        near_bg = True
                        break
                if near_bg:
                    break
            if near_bg:
                r, g, b, a = px[x, y]
                max_rb = max(r, b)
                if g > max_rb:
                    g = int(max_rb + (g - max_rb) * 0.25)
                if abs(dx) <= 1 and abs(dy) <= 1 and (g - max_rb) > 12:
                    a = int(a * 0.55)
                px[x, y] = (r, g, b, a)
    return rgba


def crop_opaque(img, pad=6, thresh=24):
    rgba = img.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()
    min_x, min_y, max_x, max_y = w, h, -1, -1
    for y in range(h):
        for x in range(w):
            if px[x, y][3] > thresh:
                if x < min_x: min_x = x
                if y < min_y: min_y = y
                if x > max_x: max_x = x
                if y > max_y: max_y = y
    if max_x < min_x:
        return rgba
    x0 = max(0, min_x - pad)
    y0 = max(0, min_y - pad)
    x1 = min(w, max_x + pad + 1)
    y1 = min(h, max_y + pad + 1)
    return rgba.crop((x0, y0, x1, y1))


def keep_largest_component(img, thresh=24):
    rgba = img.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()
    seen = bytearray(w * h)
    best = []
    for y in range(h):
        for x in range(w):
            idx = y * w + x
            if seen[idx] or px[x, y][3] <= thresh:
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
                        if not seen[nidx] and px[nx, ny][3] > thresh:
                            seen[nidx] = 1
                            q.append((nx, ny))
            if len(comp) > len(best):
                best = comp
    if not best:
        return rgba
    keep = set(best)
    for y in range(h):
        for x in range(w):
            if (x, y) not in keep and px[x, y][3] > 0:
                r, g, b, _ = px[x, y]
                px[x, y] = (r, g, b, 0)
    return rgba


def opaque_stats(rgba):
    w, h = rgba.size
    px = rgba.load()
    total = max(1, w * h)
    op = 0
    for y in range(h):
        for x in range(w):
            if px[x, y][3] > 28:
                op += 1
    return op / float(total)


def detect_pivot_uv(rgba, slot_kind, slot_id):
    """Estimate natural rotation pivot UV inside a cropped part image."""
    w, h = rgba.size
    px = rgba.load()
    ys, xs = [], []
    for y in range(h):
        for x in range(w):
            if px[x, y][3] > 40:
                xs.append(x)
                ys.append(y)
    if not xs:
        return [0.5, 0.5]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    span_x = max(1, max_x - min_x)
    span_y = max(1, max_y - min_y)

    if slot_kind == "torso" or slot_id in ("outer-ring", "inner-ring", "iris"):
        return [0.5, 0.5]
    if slot_kind == "spring-tail" or slot_id in ("scarf", "tail", "wing", "barrel"):
        # Leftmost 16% centroid = root cap attachment
        cut_x = min_x + span_x * 0.16
        rx = [x for x, y in zip(xs, ys) if x <= cut_x]
        ry = [y for x, y in zip(xs, ys) if x <= cut_x]
        if rx:
            return [round((sum(rx) / len(rx)) / w, 4), round((sum(ry) / len(ry)) / h, 4)]
        return [0.12, 0.5]
    # ik-leg / arm: topmost 18% centroid = rounded shoulder/hip cap
    cut_y = min_y + span_y * 0.18
    tx = [x for x, y in zip(xs, ys) if y <= cut_y]
    ty = [y for x, y in zip(xs, ys) if y <= cut_y]
    if tx:
        return [round((sum(tx) / len(tx)) / w, 4), round((sum(ty) / len(ty)) / h, 4)]
    return [0.5, 0.12]


def detect_tip_uv(rgba, slot_kind, slot_id):
    w, h = rgba.size
    px = rgba.load()
    xs, ys = [], []
    for y in range(h):
        for x in range(w):
            if px[x, y][3] > 40:
                xs.append(x)
                ys.append(y)
    if not xs:
        return [0.5, 0.9]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    span_x = max(1, max_x - min_x)
    span_y = max(1, max_y - min_y)
    if slot_kind == "spring-tail" or slot_id in ("scarf", "tail", "wing", "barrel"):
        cut_x = max_x - span_x * 0.14
        rx = [x for x, y in zip(xs, ys) if x >= cut_x]
        ry = [y for x, y in zip(xs, ys) if x >= cut_x]
        if rx:
            return [round((sum(rx) / len(rx)) / w, 4), round((sum(ry) / len(ry)) / h, 4)]
        return [0.9, 0.5]
    cut_y = max_y - span_y * 0.14
    tx = [x for x, y in zip(xs, ys) if y >= cut_y]
    ty = [y for x, y in zip(xs, ys) if y >= cut_y]
    if tx:
        return [round((sum(tx) / len(tx)) / w, 4), round((sum(ty) / len(ty)) / h, 4)]
    return [0.5, 0.92]


def ensure_ring_hollow(rgba):
    """For gimbal rings, clear any interior green pocket rigorously."""
    return chroma_cutout(rgba, clear_interior=True, strict_green=True)


def check_pin_disk_alpha(rgba, uv, radius=8):
    w, h = rgba.size
    px = rgba.load()
    cx = uv[0] * w
    cy = uv[1] * h
    r2 = radius * radius
    tot = 0
    op = 0
    for y in range(max(0, int(cy) - radius), min(h, int(cy) + radius + 1)):
        for x in range(max(0, int(cx) - radius), min(w, int(cx) + radius + 1)):
            if (x - cx) ** 2 + (y - cy) ** 2 <= r2:
                tot += 1
                if px[x, y][3] > 32:
                    op += 1
    return (op / float(tot)) if tot else 0.0


def compile_rig(sheet_path, family, name, out_dir, qa_path=None, max_part_dim=240):
    bp = load_blueprint(family)
    os.makedirs(out_dir, exist_ok=True)
    src = Image.open(sheet_path).convert("RGBA")
    sw, sh = src.size
    hw, hh = sw // 2, sh // 2
    quads = {
        "TL": (0, 0, hw, hh),
        "TR": (hw, 0, sw, hh),
        "BL": (0, hh, hw, sh),
        "BR": (hw, hh, sw, sh),
    }

    parts_img = {}
    parts_meta = {}
    qa_warnings = []

    for slot in bp["slots"]:
        sid = slot["id"]
        quad = slot.get("quadrant", "TL")
        box = quads.get(quad, (0, 0, sw, sh))
        cell = src.crop(box)
        if sid in ("outer-ring", "inner-ring"):
            cut = ensure_ring_hollow(cell)
        else:
            cut = chroma_cutout(cell, clear_interior=True, strict_green=False)
            cut = keep_largest_component(cut)
        cropped = crop_opaque(cut, pad=4)
        ratio = opaque_stats(cropped)
        if ratio < 0.03:
            qa_warnings.append(f"slot {sid} very low opaque ratio {ratio:.3f}")
        cw, ch = cropped.size
        scale = min(1.0, float(max_part_dim) / max(1, cw, ch))
        if scale < 1.0:
            cropped = cropped.resize((max(16, int(round(cw * scale))), max(16, int(round(ch * scale)))), Image.Resampling.LANCZOS)
        pivot = detect_pivot_uv(cropped, slot["kind"], sid)
        tip = detect_tip_uv(cropped, slot["kind"], sid)
        pin_cov = check_pin_disk_alpha(cropped, pivot, radius=6)
        if slot["kind"] != "torso" and sid not in ("outer-ring", "inner-ring") and pin_cov < 0.45:
            qa_warnings.append(f"slot {sid} low pivot coverage {pin_cov:.2f}")
        parts_img[sid] = cropped
        parts_meta[sid] = {
            "kind": slot["kind"],
            "targetLenToTorsoW": slot.get("targetLenToTorsoW", 1.0),
            "pivotUv": pivot,
            "tipUv": tip,
            "pinCoverage": round(pin_cov, 3),
        }

    # Pack into single 2x2 shelf atlas PNG for fast 1-fetch Web/Mobile/Pi load
    pad = 8
    slot_ids = [s["id"] for s in bp["slots"]]
    while len(slot_ids) < 4:
        slot_ids.append(None)
    p0 = parts_img[slot_ids[0]] if slot_ids[0] else None
    p1 = parts_img[slot_ids[1]] if slot_ids[1] else None
    p2 = parts_img[slot_ids[2]] if slot_ids[2] else None
    p3 = parts_img[slot_ids[3]] if slot_ids[3] else None

    row0_w = (p0.width if p0 else 0) + (p1.width if p1 else 0) + pad * 3
    row1_w = (p2.width if p2 else 0) + (p3.width if p3 else 0) + pad * 3
    row0_h = max(p0.height if p0 else 1, p1.height if p1 else 1)
    row1_h = max(p2.height if p2 else 1, p3.height if p3 else 1)
    atlas_w = max(row0_w, row1_w, 64)
    atlas_h = row0_h + row1_h + pad * 3
    atlas = Image.new("RGBA", (atlas_w, atlas_h), (0, 0, 0, 0))

    placements = [
        (slot_ids[0], pad, pad),
        (slot_ids[1], pad * 2 + (p0.width if p0 else 0), pad),
        (slot_ids[2], pad, pad * 2 + row0_h),
        (slot_ids[3], pad * 2 + (p2.width if p2 else 0), pad * 2 + row0_h),
    ]
    for sid, ox, oy in placements:
        if not sid:
            continue
        im = parts_img[sid]
        atlas.paste(im, (ox, oy))
        parts_meta[sid]["ax"] = ox
        parts_meta[sid]["ay"] = oy
        parts_meta[sid]["aw"] = im.width
        parts_meta[sid]["ah"] = im.height

    atlas_file = f"{name}-parts.png"
    atlas_path = os.path.join(out_dir, atlas_file)
    atlas.save(atlas_path, "PNG", optimize=True)

    manifest = {
        "rigId": name,
        "family": family,
        "medium": bp.get("medium", "ground"),
        "atlas": atlas_file,
        "atlasWidth": atlas_w,
        "atlasHeight": atlas_h,
        "defaultGait": bp.get("defaultGait", "biped-walk"),
        "parts": parts_meta,
        "sockets": bp.get("sockets", {}),
        "eyes": bp.get("eyes", []),
        "layers": bp.get("layers", []),
        "qa": {
            "pass": True,
            "warnings": qa_warnings,
        },
    }
    json_path = os.path.join(out_dir, f"{name}-rig.json")
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    if qa_path:
        os.makedirs(os.path.dirname(qa_path), exist_ok=True)
        qa_img = Image.new("RGBA", (atlas_w, atlas_h), (24, 30, 42, 255))
        qa_img.alpha_composite(atlas)
        draw = ImageDraw.Draw(qa_img)
        for sid, meta in parts_meta.items():
            px_x = meta["ax"] + meta["pivotUv"][0] * meta["aw"]
            px_y = meta["ay"] + meta["pivotUv"][1] * meta["ah"]
            draw.rectangle([meta["ax"], meta["ay"], meta["ax"] + meta["aw"], meta["ay"] + meta["ah"]], outline=(94, 234, 212, 200), width=2)
            draw.ellipse([px_x - 5, px_y - 5, px_x + 5, px_y + 5], fill=(250, 204, 21, 255), outline=(15, 23, 42, 255))
        qa_img.convert("RGB").save(qa_path, "PNG")

    print(f"[compile-rig] {name} ({family}) -> {atlas_file} ({atlas_w}x{atlas_h}), warnings={len(qa_warnings)}")
    if qa_warnings:
        for w in qa_warnings:
            print(f"  WARN: {w}")
    return manifest


def measure_tile_metrics(rgb_img):
    gray = rgb_img.convert("L")
    hist = gray.histogram()
    total = float(sum(hist)) or 1.0
    mean_lum = sum(i * c for i, c in enumerate(hist)) / total
    edges = gray.filter(ImageFilter.FIND_EDGES)
    ehist = edges.histogram()
    edge_mean = sum(i * c for i, c in enumerate(ehist)) / (float(sum(ehist)) or 1.0)
    return mean_lum, edge_mean


def make_seamless_tile(img, size=512):
    im = img.convert("RGB").resize((size, size), Image.Resampling.LANCZOS)
    # Soft edge cross-blend (shifted copy blended inside smooth border mask)
    shifted = Image.new("RGB", (size, size))
    half = size // 2
    shifted.paste(im.crop((0, 0, half, half)), (half, half))
    shifted.paste(im.crop((half, 0, size, half)), (0, half))
    shifted.paste(im.crop((0, half, half, size)), (half, 0))
    shifted.paste(im.crop((half, half, size, size)), (0, 0))

    mask = Image.new("L", (size, size), 0)
    mpx = mask.load()
    margin = int(size * 0.14)
    for y in range(size):
        dy = min(y, size - 1 - y)
        for x in range(size):
            dx = min(x, size - 1 - x)
            d = min(dx, dy)
            if d < margin:
                t = 1.0 - (d / float(margin))
                # Smooth cosine falloff at seams
                mpx[x, y] = int(255 * 0.5 * (1.0 - math.cos(t * math.pi)))
    return Image.composite(shifted, im, mask)


def compile_tile(src_path, out_path, size=512, auto_mute=True):
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    raw = Image.open(src_path).convert("RGB")
    tile = make_seamless_tile(raw, size=size)
    lum, edge = measure_tile_metrics(tile)
    if auto_mute:
        # Enforce grounded Boston figure-ground ceiling (mean lum 36..86, subdued saturation)
        if lum > 88:
            factor = max(0.45, 76.0 / lum)
            tile = ImageEnhance.Brightness(tile).enhance(factor)
        elif lum < 30:
            factor = min(1.55, 42.0 / max(1.0, lum))
            tile = ImageEnhance.Brightness(tile).enhance(factor)
        if edge > 42:
            tile = tile.filter(ImageFilter.GaussianBlur(radius=0.55))
        tile = ImageEnhance.Color(tile).enhance(0.84)
        tile = ImageEnhance.Contrast(tile).enhance(0.86)
    tile.save(out_path, "JPEG", quality=88, optimize=True)
    f_lum, f_edge = measure_tile_metrics(tile)
    print(f"[compile-tile] {os.path.basename(out_path)} lum={f_lum:.1f} (raw {lum:.1f}) edge={f_edge:.1f} (raw {edge:.1f})")
    return {"file": out_path, "lum": f_lum, "edge": f_edge}


def compile_wall_prop(src_path, mode, out_path, width=None, height=None, clear_interior=True):
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    raw = Image.open(src_path).convert("RGBA")
    if mode == "wall":
        cut = chroma_cutout(raw, clear_interior=clear_interior, strict_green=True)
        tw = width or 1024
        th = height or 256
        out = cut.resize((tw, th), Image.Resampling.LANCZOS)
        out.save(out_path, "PNG", optimize=True)
        print(f"[compile-wall] {os.path.basename(out_path)} ({tw}x{th})")
    elif mode == "backdrop":
        tw = width or 1536
        th = height or 320
        out = raw.convert("RGB").resize((tw, th), Image.Resampling.LANCZOS)
        out.save(out_path, "PNG", optimize=True)
        print(f"[compile-backdrop] {os.path.basename(out_path)} ({tw}x{th})")
    elif mode == "poster":
        tw = width or 1024
        th = height or 576
        out = raw.convert("RGB").resize((tw, th), Image.Resampling.LANCZOS)
        out.save(out_path, "JPEG", quality=86, optimize=True)
        print(f"[compile-poster] {os.path.basename(out_path)} ({tw}x{th})")
    elif mode == "atlas":
        cut = chroma_cutout(raw, clear_interior=True, strict_green=False)
        tw = width or 1024
        th = height or 256
        out = cut.resize((tw, th), Image.Resampling.LANCZOS)
        out.save(out_path, "PNG", optimize=True)
        print(f"[compile-atlas] {os.path.basename(out_path)} ({tw}x{th})")
    else:
        cut = chroma_cutout(raw, clear_interior=True, strict_green=False)
        cropped = crop_opaque(cut, pad=6)
        max_dim = max(width or 0, height or 0) or 320
        cw, ch = cropped.size
        scale = min(1.0, float(max_dim) / max(1, cw, ch))
        if scale < 1.0:
            cropped = cropped.resize((max(16, int(round(cw * scale))), max(16, int(round(ch * scale)))), Image.Resampling.LANCZOS)
        cropped.save(out_path, "PNG", optimize=True)
        print(f"[compile-prop] {os.path.basename(out_path)} ({cropped.width}x{cropped.height})")


def verify_all():
    errors = []
    # 1. Verify biome floor tiles
    biomes_dir = os.path.join(APP_ASSETS, "biomes")
    if os.path.isdir(biomes_dir):
        for fn in sorted(os.listdir(biomes_dir)):
            if fn.startswith("floor-") and fn.endswith((".jpg", ".png")):
                im = Image.open(os.path.join(biomes_dir, fn)).convert("RGB")
                lum, edge = measure_tile_metrics(im)
                ok = 24.0 <= lum <= 98.0 and edge <= 48.0
                print(f"  [tile] {fn}: lum={lum:.1f} edge={edge:.1f} {'OK' if ok else 'FAIL'}")
                if not ok:
                    errors.append(f"Tile figure-ground out of bounds: {fn} lum={lum:.1f} edge={edge:.1f}")
    # 2. Verify compiled 2.5D rigs
    rigs_dir = os.path.join(APP_ASSETS, "rigs")
    if os.path.isdir(rigs_dir):
        for fn in sorted(os.listdir(rigs_dir)):
            if not fn.endswith("-rig.json"):
                continue
            full = os.path.join(rigs_dir, fn)
            with open(full, "r", encoding="utf-8") as f:
                data = json.load(f)
            atlas_p = os.path.join(rigs_dir, data.get("atlas", ""))
            if not os.path.isfile(atlas_p):
                errors.append(f"Missing atlas for {fn}: {atlas_p}")
                continue
            atlas = Image.open(atlas_p).convert("RGBA")
            if atlas.size != (data.get("atlasWidth"), data.get("atlasHeight")):
                errors.append(f"Atlas size mismatch for {fn}")
            for pid, pmeta in data.get("parts", {}).items():
                if pmeta.get("aw", 0) <= 0 or pmeta.get("ah", 0) <= 0:
                    errors.append(f"Invalid part bounds in {fn}: {pid}")
            print(f"  [rig]  {fn}: {len(data.get('parts', {}))} parts, atlas={atlas.width}x{atlas.height} OK")
    if errors:
        print("VERIFY FAILED:")
        for e in errors:
            print(" -", e)
        sys.exit(1)
    print("[blink-art-compiler] verify-all OK")


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd")

    p_rig = sub.add_parser("compile-rig")
    p_rig.add_argument("--sheet", required=True)
    p_rig.add_argument("--family", required=True)
    p_rig.add_argument("--name", required=True)
    p_rig.add_argument("--out-dir", default=os.path.join(APP_ASSETS, "rigs"))
    p_rig.add_argument("--qa", default="")
    p_rig.add_argument("--max-part-dim", type=int, default=240)

    p_tile = sub.add_parser("compile-tile")
    p_tile.add_argument("--src", required=True)
    p_tile.add_argument("--out", required=True)
    p_tile.add_argument("--size", type=int, default=512)
    p_tile.add_argument("--no-mute", action="store_true")

    p_wp = sub.add_parser("compile-wall-prop")
    p_wp.add_argument("--src", required=True)
    p_wp.add_argument("--mode", choices=["wall", "prop", "backdrop", "poster", "atlas"], required=True)
    p_wp.add_argument("--out", required=True)
    p_wp.add_argument("--width", type=int, default=0)
    p_wp.add_argument("--height", type=int, default=0)

    ap.add_argument("--verify-all", action="store_true")
    args = ap.parse_args()

    if args.verify_all:
        verify_all()
    elif args.cmd == "compile-rig":
        compile_rig(args.sheet, args.family, args.name, args.out_dir, args.qa or None, args.max_part_dim)
    elif args.cmd == "compile-tile":
        compile_tile(args.src, args.out, args.size, auto_mute=not args.no_mute)
    elif args.cmd == "compile-wall-prop":
        compile_wall_prop(args.src, args.mode, args.out, args.width or None, args.height or None)
    else:
        ap.print_help()
        sys.exit(1)


if __name__ == "__main__":
    main()
