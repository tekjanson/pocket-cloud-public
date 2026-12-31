#!/usr/bin/env python3
"""
B2E Vision Room Geometry, Layer Slicer & Dual-Layer Collision/NavGrid Compiler (v2).

Supports TWO modes:
  1. Geometry-First Pixel-Locked v2 (--blueprint-spec <path>):
     Uses exact ground-truth walkBounds, spawnPoint, plats, ramps, pillars, pads,
     skyAnchors, lights, cadSockets from render-room-blueprint.py (+ optional
     audited extra-obstacles JSON). NEVER drops pillars or platforms.
     Emits BOTH exact 160x90 (12px cell) collisionGrid AND 48x27 NavGrid A*.
  2. Legacy Custom-Image Mode (--layout <path>):
     For arbitrary external images passed via compile-vision-room.mjs --input.
"""

import argparse
import base64
import json
import math
import os
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy.ndimage import gaussian_filter

ROOM_W = 1920
ROOM_H = 1080
WALL_T = 64
P3_LIFT = 0.72

CG_CELL = 12
CG_W = ROOM_W // CG_CELL  # 160
CG_H = ROOM_H // CG_CELL  # 90

NAV_CELL = 40
NAV_W = ROOM_W // NAV_CELL  # 48
NAV_H = ROOM_H // NAV_CELL  # 27


def clamp(v, lo, hi):
    return lo if v < lo else (hi if v > hi else v)


def norm_to_px_box(b, min_w=56, min_h=48, pad_wall=WALL_T + 14):
    x = float(b.get("x", 0.2)) * ROOM_W
    y = float(b.get("y", 0.2)) * ROOM_H
    w = max(min_w, float(b.get("w", 0.12)) * ROOM_W)
    h = max(min_h, float(b.get("h", 0.10)) * ROOM_H)
    x = clamp(x, pad_wall, ROOM_W - pad_wall - min_w)
    y = clamp(y, pad_wall + 42, ROOM_H - pad_wall - min_h)
    w = min(w, ROOM_W - pad_wall - x)
    h = min(h, ROOM_H - pad_wall - y)
    return int(round(x)), int(round(y)), int(round(w)), int(round(h))


def blocks_door_or_spawn(x, y, w, h, spawn_xy=(960, 630), spawn_r=96, is_platform=False):
    near_x = clamp(spawn_xy[0], x, x + w)
    near_y = clamp(spawn_xy[1], y, y + h)
    if math.hypot(spawn_xy[0] - near_x, spawn_xy[1] - near_y) < spawn_r:
        return True
    if is_platform:
        return False
    if x < ROOM_W * 0.5 + 100 and x + w > ROOM_W * 0.5 - 100:
        if y < WALL_T + 95 or y + h > ROOM_H - WALL_T - 85:
            return True
    if y < ROOM_H * 0.5 + 90 and y + h > ROOM_H * 0.5 - 90:
        if x < WALL_T + 85 or x + w > ROOM_W - WALL_T - 85:
            return True
    return False


def rects_overlap(a, b, pad=12):
    return (
        a["x"] - pad < b["x"] + b["w"]
        and a["x"] + a["w"] + pad > b["x"]
        and a["y"] - pad < b["y"] + b["h"]
        and a["y"] + a["h"] + pad > b["y"]
    )


def enhance_normal_from_depth(depth_arr, bg_rgb_arr):
    d = depth_arr.astype(np.float32) / 255.0
    d_smooth = gaussian_filter(d, sigma=3.0)
    luma = (0.299 * bg_rgb_arr[..., 0] + 0.587 * bg_rgb_arr[..., 1] + 0.114 * bg_rgb_arr[..., 2]) / 255.0
    luma_detail = luma - gaussian_filter(luma, sigma=2.2)
    h_field = d_smooth * 1.0 + luma_detail * 0.28
    gy, gx = np.gradient(h_field)
    strength = 7.5
    nx = -gx * strength
    ny = gy * strength
    nz = np.ones_like(nx)
    ln = np.sqrt(nx * nx + ny * ny + nz * nz + 1e-8)
    nx, ny, nz = nx / ln, ny / ln, nz / ln
    rgb = np.stack([nx * 0.5 + 0.5, ny * 0.5 + 0.5, nz * 0.5 + 0.5], axis=-1)
    return np.clip(rgb * 255.0 + 0.5, 0, 255).astype(np.uint8)


def build_collision_grid(walk_bounds, plats, ramps, pillars, gaps):
    """Exact 160x90 uint8 grid: 0=solid, 1=z0, 2=z64, 3=z128, 4=ramp, 5=gap."""
    grid = np.zeros((CG_H, CG_W), dtype=np.uint8)
    min_x, max_x = walk_bounds["minX"], walk_bounds["maxX"]
    min_y, max_y = walk_bounds["minY"], walk_bounds["maxY"]

    for gy in range(CG_H):
        cy = gy * CG_CELL + CG_CELL * 0.5
        if cy < min_y or cy > max_y:
            continue
        for gx in range(CG_W):
            cx = gx * CG_CELL + CG_CELL * 0.5
            if min_x <= cx <= max_x:
                grid[gy, gx] = 1

    for gp in gaps:
        for gy in range(CG_H):
            cy = gy * CG_CELL + CG_CELL * 0.5
            if cy < gp["y"] or cy > gp["y"] + gp["h"]:
                continue
            for gx in range(CG_W):
                cx = gx * CG_CELL + CG_CELL * 0.5
                if gp["x"] <= cx <= gp["x"] + gp["w"]:
                    grid[gy, gx] = 5

    for pl in plats:
        code = 3 if pl["z"] >= 112 else 2
        for gy in range(CG_H):
            cy = gy * CG_CELL + CG_CELL * 0.5
            if cy < pl["y"] or cy > pl["y"] + pl["h"]:
                continue
            for gx in range(CG_W):
                cx = gx * CG_CELL + CG_CELL * 0.5
                if pl["x"] <= cx <= pl["x"] + pl["w"]:
                    grid[gy, gx] = code

    for rm in ramps:
        for gy in range(CG_H):
            cy = gy * CG_CELL + CG_CELL * 0.5
            if cy < rm["y"] or cy > rm["y"] + rm["h"]:
                continue
            for gx in range(CG_W):
                cx = gx * CG_CELL + CG_CELL * 0.5
                if rm["x"] <= cx <= rm["x"] + rm["w"]:
                    grid[gy, gx] = 4

    for pil in pillars:
        for gy in range(CG_H):
            cy = gy * CG_CELL + CG_CELL * 0.5
            if cy < pil["y"] or cy > pil["y"] + pil["h"]:
                continue
            for gx in range(CG_W):
                cx = gx * CG_CELL + CG_CELL * 0.5
                if pil["x"] <= cx <= pil["x"] + pil["w"]:
                    grid[gy, gx] = 0

    return grid


def build_nav_from_collision_grid(cgrid, plats, pads):
    """Build 48x27 NavGrid A* directly by sampling & radius-checking the exact 160x90 collisionGrid."""
    walkable = []
    tier_z = []
    pad_px = 14  # Conservative actor-clearance check around cell center
    for gy in range(NAV_H):
        row_w = []
        row_z = []
        cy = gy * NAV_CELL + NAV_CELL * 0.5
        for gx in range(NAV_W):
            cx = gx * NAV_CELL + NAV_CELL * 0.5
            blocked = False
            tz = 0
            # Sample 3x3 patch around cell center at actor radius
            for dy in (-pad_px, 0, pad_px):
                for dx in (-pad_px, 0, pad_px):
                    cgx = int(clamp((cx + dx) // CG_CELL, 0, CG_W - 1))
                    cgy = int(clamp((cy + dy) // CG_CELL, 0, CG_H - 1))
                    code = int(cgrid[cgy, cgx])
                    if code == 0 or code == 5:
                        blocked = True
                        break
                    if dy == 0 and dx == 0:
                        if code == 2:
                            tz = 64
                        elif code == 3:
                            tz = 128
                if blocked:
                    break
            row_w.append(0 if blocked else 1)
            row_z.append(tz)
        walkable.append(row_w)
        tier_z.append(row_z)

    jump_links = []
    for idx, pd in enumerate(pads):
        if not plats:
            break
        best_pl = min(
            plats,
            key=lambda pl: math.hypot((pl["x"] + pl["w"] * 0.5) - pd["x"], (pl["y"] + pl["h"] * 0.5) - pd["y"]),
        )
        tx = clamp(pd["x"], best_pl["x"] + 32, best_pl["x"] + best_pl["w"] - 32)
        ty = clamp(pd["y"], best_pl["y"] + 32, best_pl["y"] + best_pl["h"] - 32)
        jump_links.append({
            "fromGx": int(clamp(pd["x"] // NAV_CELL, 0, NAV_W - 1)),
            "fromGy": int(clamp(pd["y"] // NAV_CELL, 0, NAV_H - 1)),
            "toGx": int(clamp(tx // NAV_CELL, 0, NAV_W - 1)),
            "toGy": int(clamp(ty // NAV_CELL, 0, NAV_H - 1)),
            "fromX": int(round(pd["x"])),
            "fromY": int(round(pd["y"])),
            "toX": int(round(tx)),
            "toY": int(round(ty)),
            "toZ": int(best_pl["z"]),
            "padIdx": idx,
        })

    return {
        "cellSize": NAV_CELL,
        "width": NAV_W,
        "height": NAV_H,
        "walkable": walkable,
        "tierZ": tier_z,
        "jumpLinks": jump_links,
    }


def build_elevated_layer(bg_rgba, plats):
    """Slice elevated platform top decks using EXACT P3 oblique projection (y - z*0.72)."""
    w, h = bg_rgba.size
    mask_img = Image.new("L", (w, h), 0)
    draw = ImageDraw.Draw(mask_img)
    for pl in plats:
        lift = int(round(pl["z"] * P3_LIFT))
        x0 = max(0, pl["x"] - 4)
        y0 = max(0, pl["y"] - lift - 4)
        x1 = min(w, pl["x"] + pl["w"] + 4)
        y1 = min(h, pl["y"] + pl["h"] - lift + 6)
        draw.rectangle([x0, y0, x1, y1], fill=255)
    mask_arr = np.asarray(mask_img.filter(ImageFilter.GaussianBlur(radius=2.0)), dtype=np.uint8)
    out = np.asarray(bg_rgba, dtype=np.uint8).copy()
    out[mask_arr == 0, :3] = 0
    out[..., 3] = mask_arr
    return Image.fromarray(out, mode="RGBA")


def build_occluder_layer(bg_rgba, pillars):
    """Slice exact upper vertical shafts of solid pillars/columns (skip flat pedestals)."""
    w, h = bg_rgba.size
    mask_img = Image.new("L", (w, h), 0)
    draw = ImageDraw.Draw(mask_img)
    occ_boxes = []
    for pil in pillars:
        if pil.get("kind") in ("pedestal", "extra"):
            continue
        ph = int(round(pil.get("height", 130) * P3_LIFT))
        if ph < 40:
            continue
        x0 = max(0, pil["x"] - 10)
        x1 = min(w, pil["x"] + pil["w"] + 10)
        y0 = max(0, pil["y"] - ph - 8)
        y1 = min(h, pil["y"] + int(round(pil["h"] * 0.45)))
        if y1 <= y0 + 12:
            continue
        draw.rounded_rectangle([x0, y0, x1, y1], radius=8, fill=255)
        occ_boxes.append({"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0, "sortY": pil["y"] + pil["h"]})
    mask_arr = np.asarray(mask_img.filter(ImageFilter.GaussianBlur(radius=2.5)), dtype=np.uint8)
    out = np.asarray(bg_rgba, dtype=np.uint8).copy()
    out[mask_arr == 0, :3] = 0
    out[..., 3] = mask_arr
    return Image.fromarray(out, mode="RGBA"), occ_boxes


def render_qa_sheet(bg_rgb, room_map, occ_boxes, out_path):
    """Render crisp 1280x720 quantized QA overlay showing floor footprints + P3 elevated top decks + ramps."""
    base = bg_rgb.convert("RGBA")
    ov = Image.new("RGBA", (ROOM_W, ROOM_H), (0, 0, 0, 0))
    d = ImageDraw.Draw(ov)

    wb = room_map.get("walkBounds") or {"minX": WALL_T, "maxX": ROOM_W - WALL_T, "minY": WALL_T, "maxY": ROOM_H - WALL_T}
    # Walkable boundary outline (bright green)
    d.rectangle([wb["minX"], wb["minY"], wb["maxX"], wb["maxY"]], outline=(34, 197, 94, 235), width=5)

    # Blocked outer wall shading
    d.rectangle([0, 0, ROOM_W, wb["minY"]], fill=(239, 68, 68, 34))
    d.rectangle([0, wb["maxY"], ROOM_W, ROOM_H], fill=(239, 68, 68, 34))
    d.rectangle([0, wb["minY"], wb["minX"], wb["maxY"]], fill=(239, 68, 68, 34))
    d.rectangle([wb["maxX"], wb["minY"], ROOM_W, wb["maxY"]], fill=(239, 68, 68, 34))

    # Platforms: ground collision footprint (translucent blue) + P3 top deck (bright cyan dashed-look solid)
    for pl in room_map["plats"]:
        lift = int(round(pl["z"] * P3_LIFT))
        d.rectangle([pl["x"], pl["y"], pl["x"] + pl["w"], pl["y"] + pl["h"]], fill=(59, 130, 246, 52), outline=(96, 165, 250, 255), width=4)
        d.rectangle([pl["x"], pl["y"] - lift, pl["x"] + pl["w"], pl["y"] + pl["h"] - lift], outline=(34, 211, 238, 255), width=4)
        d.text((pl["x"] + 8, pl["y"] - lift + 8), f"DECK z={pl['z']} {pl.get('label', '')}", fill=(224, 242, 254, 255))

    # Ramps (yellow)
    for rm in room_map.get("ramps", []):
        d.rectangle([rm["x"], rm["y"], rm["x"] + rm["w"], rm["y"] + rm["h"]], fill=(250, 204, 21, 70), outline=(254, 240, 138, 255), width=4)
        d.text((rm["x"] + 6, rm["y"] + 8), f"RAMP->{rm['dir']}", fill=(254, 249, 195, 255))

    # Solid pillars / braziers / lamps / pedestals / extra obstacles (orange/red)
    for pil in room_map["pillars"]:
        d.rectangle([pil["x"], pil["y"], pil["x"] + pil["w"], pil["y"] + pil["h"]], fill=(239, 68, 68, 92), outline=(251, 146, 60, 255), width=4)
        d.text((pil["x"] + 4, pil["y"] + 4), f"{pil.get('kind', 'pil').upper()}", fill=(254, 226, 226, 255))

    # Jump pads (gold circles)
    for pd in room_map["pads"]:
        r = pd["r"]
        d.ellipse([pd["x"] - r, pd["y"] - r, pd["x"] + r, pd["y"] + r], fill=(250, 204, 21, 75), outline=(254, 240, 138, 255), width=3)

    # Lights (amber dot)
    for lt in room_map["lights"]:
        d.ellipse([lt["x"] - 10, lt["y"] - 10, lt["x"] + 10, lt["y"] + 10], fill=(245, 158, 11, 200), outline=(255, 255, 255, 230), width=2)

    # CAD sockets (magenta)
    for sk in room_map["cadSockets"]:
        r = 28
        d.rectangle([sk["x"] - r, sk["y"] - r, sk["x"] + r, sk["y"] + r], outline=(232, 121, 249, 255), width=4)

    # Spawn point (white crosshair)
    sp = room_map["spawnPoint"]
    d.ellipse([sp["x"] - 22, sp["y"] - 22, sp["x"] + 22, sp["y"] + 22], fill=(255, 255, 255, 110), outline=(255, 255, 255, 255), width=3)
    d.text((sp["x"] - 22, sp["y"] - 6), "SPAWN", fill=(15, 23, 42, 255))

    # Legend bar
    d.rectangle([0, 0, ROOM_W, 42], fill=(8, 12, 22, 228))
    d.text(
        (20, 14),
        f"QA v2 PIXEL-LOCK: {room_map['id']} (F{room_map['floorNum']})  |  GREEN=WalkBounds  BLUE=Footprint  CYAN=TopDeck(P3)  YELLOW=Ramps({len(room_map.get('ramps', []))})  RED/ORG=Solid({len(room_map['pillars'])})  160x90 Grid",
        fill=(226, 232, 240, 255),
    )

    comp = Image.alpha_composite(base, ov).convert("RGB").resize((1280, 720), Image.Resampling.LANCZOS)
    comp = comp.quantize(colors=192, method=Image.Quantize.FASTOCTREE)
    comp.save(out_path, format="PNG", optimize=True)


def normalize_plat(p, i=0):
    x, y, w, h, z = int(p["x"]), int(p["y"]), int(p["w"]), int(p["h"]), int(p["z"])
    return {
        "x": x, "y": y, "w": w, "h": h, "z": z,
        "baseX": x, "baseY": y, "baseZ": z,
        "floating": bool(p.get("floating", False)),
        "thick": int(p.get("thick", 26)),
        "moveAxis": None, "moveAmp": 0, "moveSpeed": 0, "movePhase": 0,
        "dx": 0, "dy": 0, "dz": 0,
        "label": str(p.get("label", f"LEDGE {i+1}"))[:28],
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--depth", required=True)
    ap.add_argument("--blueprint-spec", default="", help="v2 geometry-first spec JSON")
    ap.add_argument("--extra-obstacles", default="", help="Optional JSON list of audited extra floor props")
    ap.add_argument("--layout", default="", help="Legacy custom-input layout JSON")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--id", required=True)
    ap.add_argument("--label", required=True)
    ap.add_argument("--floor", type=int, default=1)
    ap.add_argument("--chapter-ref", default="")
    ap.add_argument("--ambient", default="#6f7d94")
    ap.add_argument("--ambient-strength", type=float, default=0.62)
    ap.add_argument("--cad-prop-id", default="")
    ap.add_argument("--vision-meta", default="")
    args = ap.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    bg_rgb = Image.open(args.input).convert("RGB").resize((ROOM_W, ROOM_H), Image.Resampling.LANCZOS)
    bg_rgba = bg_rgb.convert("RGBA")
    bg_arr = np.asarray(bg_rgb, dtype=np.float32)

    depth_img = Image.open(args.depth).convert("L").resize((ROOM_W, ROOM_H), Image.Resampling.BICUBIC)
    depth_arr = np.asarray(depth_img, dtype=np.uint8)

    vision_meta = {}
    if args.vision_meta and os.path.exists(args.vision_meta):
        try:
            with open(args.vision_meta, "r", encoding="utf-8") as fp:
                vision_meta = json.load(fp)
        except Exception:
            vision_meta = {}

    if args.blueprint_spec and os.path.exists(args.blueprint_spec):
        with open(args.blueprint_spec, "r", encoding="utf-8") as fp:
            spec = json.load(fp)
        walk_bounds = spec["walkBounds"]
        spawn_pt = spec["spawnPoint"]
        plats = [normalize_plat(p, i) for i, p in enumerate(spec.get("plats", []))]
        ramps = list(spec.get("ramps", []))
        pillars = list(spec.get("pillars", []))
        gaps = list(spec.get("gaps", []))
        pads = list(spec.get("pads", []))
        sky_anchors = list(spec.get("skyAnchors", []))
        lights = list(spec.get("lights", []))
        cad_sockets = list(spec.get("cadSockets", []))
        compiler_mode = "geometry-first-v2"

        # Auto-bake any small extra floor props detected by the alignment auditor
        if args.extra_obstacles and os.path.exists(args.extra_obstacles):
            try:
                with open(args.extra_obstacles, "r", encoding="utf-8") as fp:
                    extras = json.load(fp)
                for idx, eo in enumerate(extras if isinstance(extras, list) else []):
                    ex = float(eo.get("x", 0))
                    ey = float(eo.get("y", 0))
                    ew = float(eo.get("w", 0))
                    eh = float(eo.get("h", 0))
                    if max(ex, ey, ew, eh) <= 1.2:
                        ex, ey, ew, eh = norm_to_px_box(eo, min_w=36, min_h=36, pad_wall=walk_bounds["minX"] + 4)
                    else:
                        ex, ey, ew, eh = int(round(ex)), int(round(ey)), max(32, int(round(ew))), max(32, int(round(eh)))
                    if blocks_door_or_spawn(ex, ey, ew, eh, (spawn_pt["x"], spawn_pt["y"]), spawn_r=80):
                        continue
                    pillars.append({
                        "x": ex, "y": ey, "w": ew, "h": eh,
                        "height": 44, "kind": "extra",
                        "label": str(eo.get("label", f"PROP {idx+1}"))[:22],
                    })
            except Exception as err:
                print(f"[warn] extra_obstacles ignored: {err}")
    else:
        with open(args.layout, "r", encoding="utf-8") as fp:
            layout = json.load(fp)
        walk_bounds = {"minX": WALL_T + 14, "maxX": ROOM_W - WALL_T - 14, "minY": WALL_T + 46, "maxY": ROOM_H - WALL_T - 14}
        spawn_pt = {"x": 960, "y": 630}
        ramps = []
        plats = []
        for i, raw_p in enumerate(layout.get("platforms") or []):
            if i >= 4:
                break
            x, y, w, h = norm_to_px_box(raw_p, min_w=130, min_h=78)
            zt = 128 if int(raw_p.get("zTier", 64)) >= 96 else 64
            plats.append(normalize_plat({"x": x, "y": y, "w": w, "h": h, "z": zt, "label": raw_p.get("label", f"LEDGE {i+1}")}, i))
        pillars = []
        for i, raw_c in enumerate(layout.get("pillars") or []):
            if i >= 6:
                break
            x, y, w, h = norm_to_px_box(raw_c, min_w=52, min_h=48)
            pillars.append({"x": x, "y": y, "w": min(w, 190), "h": min(h, 150), "height": int(clamp(raw_c.get("height", 120), 60, 200)), "kind": "pillar", "label": str(raw_c.get("label", f"COL {i+1}"))[:20]})
        gaps = []
        for i, raw_g in enumerate(layout.get("gaps") or []):
            if i >= 2:
                break
            x, y, w, h = norm_to_px_box(raw_g, min_w=80, min_h=60)
            gaps.append({"x": x, "y": y, "w": w, "h": h})
        pads, sky_anchors = [], []
        for pl in plats:
            cx, cy = pl["x"] + pl["w"] * 0.5, pl["y"] + pl["h"] + 54
            pads.append({"x": int(round(cx)), "y": int(round(clamp(cy, 120, ROOM_H - 120))), "z": 0, "r": 38, "power": 690, "bounceT": 0})
            sky_anchors.append({"x": int(round(cx)), "y": int(round(pl["y"] + pl["h"] * 0.5)), "z": int(pl["z"] + 62), "r": 32, "cooldown": 0, "nextX": 960, "nextY": 630, "nextZ": 80})
        lights = []
        for lt in (layout.get("lights") or [])[:6]:
            lights.append({"x": int(round(clamp(float(lt.get("x", 0.5)) * ROOM_W, 40, ROOM_W - 40))), "y": int(round(clamp(float(lt.get("y", 0.4)) * ROOM_H, 40, ROOM_H - 40))), "z": int(clamp(lt.get("z", 70), 20, 220)), "color": str(lt.get("color", "#f59e0b")), "radius": int(clamp(lt.get("radius", 420), 180, 760)), "intensity": round(float(clamp(lt.get("intensity", 1.15), 0.3, 2.2)), 2), "flicker": bool(lt.get("flicker", True))})
        cad_sockets = []
        if args.cad_prop_id:
            cad_sockets.append({"x": 960, "y": 310, "z": 0, "propId": args.cad_prop_id, "scale": 1.05, "label": "CAD PROP"})
        compiler_mode = "legacy-custom-input"

    cgrid = build_collision_grid(walk_bounds, plats, ramps, pillars, gaps)
    nav_grid = build_nav_from_collision_grid(cgrid, plats, pads)

    norm_rgb = enhance_normal_from_depth(depth_arr, bg_arr)
    elev_rgba = build_elevated_layer(bg_rgba, plats)
    occ_rgba, occ_boxes = build_occluder_layer(bg_rgba, pillars)

    bg_rgb.save(out_dir / "bg.webp", format="WEBP", quality=85, method=5)
    Image.fromarray(norm_rgb, mode="RGB").resize((960, 540), Image.Resampling.BICUBIC).save(
        out_dir / "normal.webp", format="WEBP", quality=86, method=5
    )
    depth_img.resize((480, 270), Image.Resampling.BICUBIC).save(
        out_dir / "depth.webp", format="WEBP", quality=80, method=5
    )
    elev_rgba.save(out_dir / "elevated.png", format="PNG", optimize=True)
    occ_rgba.save(out_dir / "occluders.png", format="PNG", optimize=True)

    room_map = {
        "schemaVersion": 2,
        "compilerMode": compiler_mode,
        "id": args.id,
        "label": args.label,
        "floorNum": args.floor,
        "chapterRef": args.chapter_ref,
        "roomW": ROOM_W,
        "roomH": ROOM_H,
        "wallT": WALL_T,
        "walkBounds": walk_bounds,
        "spawn": spawn_pt,
        "spawnPoint": spawn_pt,
        "ambient": args.ambient,
        "ambientStrength": args.ambient_strength,
        "files": {
            "bg": "bg.webp",
            "normal": "normal.webp",
            "depth": "depth.webp",
            "elevated": "elevated.png",
            "occluders": "occluders.png",
            "qa": "map-qa.png",
        },
        "plats": plats,
        "ramps": ramps,
        "pillars": pillars,
        "gaps": gaps,
        "pads": pads,
        "skyAnchors": sky_anchors,
        "lights": lights,
        "cadSockets": cad_sockets,
        "occluderBoxes": occ_boxes,
        "collisionGrid": {
            "width": CG_W,
            "height": CG_H,
            "cellSize": CG_CELL,
            "walkableCells": int(np.sum(cgrid > 0)),
            "blockedCells": int(np.sum(cgrid == 0)),
            "dataB64": base64.b64encode(cgrid.tobytes()).decode("ascii"),
        },
        "navGrid": nav_grid,
        "provenance": {
            "generator": "compile-vision-room.mjs",
            "compilerMode": compiler_mode,
            "depthModel": vision_meta.get("depthModel", "depth-anything/Depth-Anything-V2-Small-hf"),
            "depthHost": vision_meta.get("depthHost", os.environ.get("GPU_HOST_NAME", "gpu-host")),
            "alignmentAudit": vision_meta.get("alignmentAudit", None),
            "yoloDetections": vision_meta.get("yoloDetections", []),
            "samMasksCount": vision_meta.get("samMasksCount", 0),
            "visionLabNode": vision_meta.get("visionLabNode", None),
        },
    }

    with open(out_dir / "room-map.json", "w", encoding="utf-8") as fp:
        json.dump(room_map, fp, indent=2)

    render_qa_sheet(bg_rgb, room_map, occ_boxes, out_dir / "map-qa.png")

    print(json.dumps({
        "ok": True,
        "id": args.id,
        "mode": compiler_mode,
        "plats": len(plats),
        "ramps": len(ramps),
        "pillars": len(pillars),
        "pads": len(pads),
        "walkableCells160x90": int(np.sum(cgrid > 0)),
        "navWalkable48x27": sum(sum(r) for r in nav_grid["walkable"]),
        "alignmentScore": (vision_meta.get("alignmentAudit") or {}).get("alignmentScore"),
    }))


if __name__ == "__main__":
    main()
