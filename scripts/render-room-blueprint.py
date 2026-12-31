#!/usr/bin/env python3
"""
Geometry-First B2E Vision Room Architectural Blueprint Renderer.

Generates deterministic, B2E-native (1920x1080, straight-on oblique P3 lift y' = y - z*0.72)
architectural blockouts + exact pixel-locked ground-truth room specs + 160x90 collision grids.

Outputs into ~/.cluster/data/vision-rooms-work/<room_id>/:
  - blueprint.png       (clean matte-shaded 3D oblique blockout for Nano Banana img2img)
  - blueprint-spec.json (exact ground-truth walkBounds, spawn, plats, ramps, pillars, pads, lights, cadSockets)
  - collision-grid.npy  (90x160 uint8 grid: 0=solid, 1=z0, 2=z64, 3=z128, 4=ramp, 5=gap)

Usage:
  ~/.cluster/cad-venv/bin/python scripts/render-room-blueprint.py --all
  ~/.cluster/cad-venv/bin/python scripts/render-room-blueprint.py --id vision-bay3-foundry
"""

import argparse
import base64
import json
import math
import os
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOM_W = 1920
ROOM_H = 1080
WALL_T = 64
CG_CELL = 12
CG_W = ROOM_W // CG_CELL  # 160
CG_H = ROOM_H // CG_CELL  # 90
P3_LIFT = 0.72

CACHE_ROOT = Path(os.path.expanduser("~/.cluster/data/vision-rooms-work"))

WALK_BOUNDS = {"minX": 92, "maxX": 1828, "minY": 112, "maxY": 988}
SPAWN_POINT = {"x": 960, "y": 630}


ROOM_BLUEPRINTS = {
    "vision-bay3-foundry": {
        "id": "vision-bay3-foundry",
        "label": "Bay 3 Foundry",
        "floorNum": 3,
        "chapterRef": "Ch. 15 · The Foundry Detour",
        "ambient": "#685b59",
        "ambientStrength": 0.62,
        "cadPropId": "bay3-welding-arm",
        "walkBounds": WALK_BOUNDS,
        "spawnPoint": SPAWN_POINT,
        "palette": {
            "wallTop": (52, 48, 52),
            "wallFace": (76, 68, 70),
            "wallTrim": (118, 96, 82),
            "floor": (96, 94, 98),
            "floorGrid": (82, 80, 84),
            "platTop": (132, 138, 148),
            "platFront": (68, 58, 56),
            "platTrim": (196, 152, 74),
            "rampTop": (122, 126, 136),
            "rampSide": (70, 64, 62),
            "pillarTop": (128, 120, 120),
            "pillarFront": (86, 78, 78),
            "brazier": (235, 132, 46),
            "pedestal": (108, 114, 124),
        },
        "paintPrompt": (
            "Repaint this EXACT 16:9 orthographic straight-on top-down 3/4 architectural blockout into a rich "
            "hand-painted Boston x Bastion action-RPG industrial foundry bay ('Bay Three'). "
            "CRITICAL STRUCTURAL LOCK: Preserve EVERY perimeter wall, doorway arch, raised platform top deck, "
            "vertical front cliff riser, stepped staircase, column base footprint, round orange fire drum, "
            "center-north steel machinery pedestal, and wide flat open floor region in its EXACT pixel position! "
            "Do NOT rotate the camera, do NOT make walls diagonal, and do NOT place ANY extra barrels, crates, "
            "pipes, debris, rocks, or 3D obstacles anywhere on the flat open gray floor (keep floor details "
            "strictly flat: riveted iron plates, weathered concrete cracks, subtle oil stains, faint dust). "
            "Paint the two raised upper-left and upper-right decks as riveted dark steel catwalks with worn "
            "yellow-hazard edge trim and crisp vertical steel girder front faces. Paint the two staircases as "
            "solid riveted iron steps descending smoothly onto the floor. Paint the three rectangular columns as "
            "chunky weathered steel I-beam support pillars. Paint the two glowing orange cylinders as blazing "
            "oil-drum brazier fires casting rich warm amber light across the concrete. Paint the flat rectangular "
            "center-north pad as a clean bolted steel mounting plate. Add cool blue skylight shafts on the back "
            "north wall. Bold dark #141824 ink outlines, warm painterly cel shading. "
            "NO characters, NO people, NO robots, NO welding arms, NO weapons, NO text, NO UI, NO labels."
        ),
        "plats": [
            {"x": 140, "y": 176, "w": 360, "h": 250, "z": 64, "floating": False, "label": "WEST CATWALK"},
            {"x": 1420, "y": 176, "w": 360, "h": 250, "z": 64, "floating": False, "label": "EAST CATWALK"},
        ],
        "ramps": [
            {"x": 500, "y": 236, "w": 120, "h": 120, "z0": 0, "z1": 64, "dir": "W", "label": "WEST STAIRS"},
            {"x": 1300, "y": 236, "w": 120, "h": 120, "z0": 0, "z1": 64, "dir": "E", "label": "EAST STAIRS"},
        ],
        "pillars": [
            {"x": 580, "y": 690, "w": 96, "h": 80, "height": 145, "kind": "pillar", "label": "SW STEEL COLUMN"},
            {"x": 1244, "y": 690, "w": 96, "h": 80, "height": 145, "kind": "pillar", "label": "SE STEEL COLUMN"},
            {"x": 1460, "y": 640, "w": 96, "h": 80, "height": 145, "kind": "pillar", "label": "EAST GIRDER COLUMN"},
            {"x": 250, "y": 740, "w": 68, "h": 64, "height": 70, "kind": "brazier", "label": "WEST FIRE DRUM"},
            {"x": 930, "y": 840, "w": 68, "h": 64, "height": 70, "kind": "brazier", "label": "SOUTH FIRE DRUM"},
            {"x": 912, "y": 274, "w": 96, "h": 68, "height": 48, "kind": "pedestal", "label": "WELDING ARM BASE"},
        ],
        "gaps": [],
        "pads": [
            {"x": 320, "y": 486, "z": 0, "r": 40, "power": 690, "bounceT": 0},
            {"x": 1600, "y": 486, "z": 0, "r": 40, "power": 690, "bounceT": 0},
        ],
        "skyAnchors": [
            {"x": 320, "y": 300, "z": 126, "r": 32, "cooldown": 0, "nextX": 960, "nextY": 630, "nextZ": 80},
            {"x": 1600, "y": 300, "z": 126, "r": 32, "cooldown": 0, "nextX": 960, "nextY": 630, "nextZ": 80},
        ],
        "lights": [
            {"x": 284, "y": 772, "z": 78, "color": "#f59e0b", "radius": 470, "intensity": 1.35, "flicker": True},
            {"x": 964, "y": 872, "z": 78, "color": "#f97316", "radius": 460, "intensity": 1.30, "flicker": True},
            {"x": 960, "y": 145, "z": 130, "color": "#38bdf8", "radius": 520, "intensity": 0.90, "flicker": False},
        ],
        "cadSockets": [
            {"x": 960, "y": 310, "z": 0, "scale": 1.05, "propId": "bay3-welding-arm", "label": "BAY 3 WELDING ARM"},
        ],
    },
    "vision-mbta-courtyard": {
        "id": "vision-mbta-courtyard",
        "label": "MBTA Courtyard",
        "floorNum": 1,
        "chapterRef": "Ch. 4 · Wetware & Oak St",
        "ambient": "#64768d",
        "ambientStrength": 0.65,
        "cadPropId": "",
        "walkBounds": WALK_BOUNDS,
        "spawnPoint": SPAWN_POINT,
        "palette": {
            "wallTop": (58, 48, 54),
            "wallFace": (98, 66, 62),
            "wallTrim": (128, 124, 126),
            "floor": (108, 102, 100),
            "floorGrid": (92, 86, 86),
            "platTop": (146, 146, 142),
            "platFront": (88, 86, 88),
            "platTrim": (204, 174, 72),
            "rampTop": (136, 134, 130),
            "rampSide": (82, 80, 82),
            "pillarTop": (126, 78, 70),
            "pillarFront": (102, 62, 56),
            "brazier": (240, 172, 72),
            "pedestal": (104, 108, 114),
        },
        "paintPrompt": (
            "Repaint this EXACT 16:9 orthographic straight-on top-down 3/4 architectural blockout into a rich "
            "hand-painted Boston MBTA red-brick courtyard plaza in crisp autumn twilight (Bastion / Hades style). "
            "CRITICAL STRUCTURAL LOCK: Preserve EVERY perimeter brick wall, iron doorway gate, raised platform "
            "top deck, vertical front cliff riser, stepped concrete staircase, rectangular pillar base footprint, "
            "round warm glowing lamp base, and wide flat open cobblestone floor in its EXACT pixel position! "
            "Do NOT rotate the camera, do NOT make walls diagonal, and do NOT add extra benches, trash cans, "
            "crates, rubble piles, or 3D obstacles anywhere on the flat open floor (floor details must remain "
            "completely flat: weathered cobblestones, cracked red brick, flat scattered golden autumn maple leaves). "
            "Paint the two raised terraces (upper-left and lower-right) as worn concrete MBTA transit platforms "
            "with yellow safety edge stripes and crisp vertical concrete front walls. Paint both staircases as "
            "solid concrete steps meeting the floor cleanly. Paint the three rectangular columns as weathered "
            "red-brick and wrought-iron overpass pillars. Paint the two glowing warm cylinders as ornate vintage "
            "Boston wrought-iron streetlamps casting warm golden pools of light. Cool misty blue-gray harbor fog "
            "along the north wall archway. Bold dark #141824 ink outlines, warm painterly cel shading. "
            "NO characters, NO people, NO vehicles, NO text, NO UI, NO signs with letters, NO labels."
        ),
        "plats": [
            {"x": 150, "y": 180, "w": 420, "h": 220, "z": 64, "floating": False, "label": "NW TRANSIT TERRACE"},
            {"x": 1340, "y": 540, "w": 420, "h": 230, "z": 64, "floating": False, "label": "SE OVERPASS PLATFORM"},
        ],
        "ramps": [
            {"x": 290, "y": 400, "w": 130, "h": 112, "z0": 0, "z1": 64, "dir": "N", "label": "NW STAIRS"},
            {"x": 1220, "y": 600, "w": 120, "h": 116, "z0": 0, "z1": 64, "dir": "E", "label": "SE STAIRS"},
        ],
        "pillars": [
            {"x": 1240, "y": 230, "w": 96, "h": 82, "height": 150, "kind": "pillar", "label": "NE BRICK PILLAR"},
            {"x": 540, "y": 720, "w": 96, "h": 82, "height": 150, "kind": "pillar", "label": "SW BRICK PILLAR"},
            {"x": 920, "y": 320, "w": 92, "h": 78, "height": 140, "kind": "pillar", "label": "NORTH ARCH PILLAR"},
            {"x": 220, "y": 730, "w": 66, "h": 62, "height": 115, "kind": "lamp", "label": "SW STREETLAMP"},
            {"x": 1560, "y": 250, "w": 66, "h": 62, "height": 115, "kind": "lamp", "label": "NE STREETLAMP"},
        ],
        "gaps": [],
        "pads": [
            {"x": 630, "y": 310, "z": 0, "r": 40, "power": 690, "bounceT": 0},
            {"x": 1520, "y": 470, "z": 0, "r": 40, "power": 690, "bounceT": 0},
        ],
        "skyAnchors": [
            {"x": 360, "y": 290, "z": 126, "r": 32, "cooldown": 0, "nextX": 960, "nextY": 630, "nextZ": 80},
            {"x": 1550, "y": 655, "z": 126, "r": 32, "cooldown": 0, "nextX": 960, "nextY": 630, "nextZ": 80},
        ],
        "lights": [
            {"x": 253, "y": 761, "z": 110, "color": "#fbbf24", "radius": 470, "intensity": 1.30, "flicker": True},
            {"x": 1593, "y": 281, "z": 110, "color": "#fbbf24", "radius": 470, "intensity": 1.25, "flicker": True},
            {"x": 960, "y": 140, "z": 140, "color": "#7dd3fc", "radius": 520, "intensity": 0.85, "flicker": False},
        ],
        "cadSockets": [],
    },
    "vision-glass-conservatory": {
        "id": "vision-glass-conservatory",
        "label": "Glass Conservatory",
        "floorNum": 10,
        "chapterRef": "Ch. 25 · Glass Sanctum",
        "ambient": "#6a8878",
        "ambientStrength": 0.68,
        "cadPropId": "",
        "walkBounds": WALK_BOUNDS,
        "spawnPoint": SPAWN_POINT,
        "palette": {
            "wallTop": (58, 74, 68),
            "wallFace": (92, 114, 102),
            "wallTrim": (176, 152, 92),
            "floor": (118, 124, 118),
            "floorGrid": (102, 108, 102),
            "platTop": (152, 162, 146),
            "platFront": (94, 102, 92),
            "platTrim": (196, 168, 94),
            "rampTop": (146, 150, 140),
            "rampSide": (90, 96, 88),
            "pillarTop": (156, 142, 102),
            "pillarFront": (122, 112, 86),
            "brazier": (244, 198, 86),
            "pedestal": (132, 134, 120),
        },
        "paintPrompt": (
            "Repaint this EXACT 16:9 orthographic straight-on top-down 3/4 architectural blockout into a lush "
            "hand-painted weathered-brass and sunlit glass Boston botanical conservatory sanctum (Bastion / Hades "
            "style). CRITICAL STRUCTURAL LOCK: Preserve EVERY perimeter glass/stone wall, archway doorway, raised "
            "limestone terrace top deck, vertical front riser cliff, stepped marble staircase, rectangular column "
            "base footprint, round warm glowing lantern pedestal, and wide flat open flagstone floor in its EXACT "
            "pixel position! Do NOT rotate the camera, do NOT make walls diagonal, and do NOT add extra pots, "
            "planters, vines, benches, or 3D obstacles anywhere on the flat open flagstone floor (floor details "
            "must remain completely flat: warm slate flagstones inlaid with delicate brass trim, subtle moss cracks, "
            "flat fallen petals). Paint the two raised upper-left and upper-right terraces as carved limestone "
            "garden decks edged with brass trim and crisp stone vertical front walls with tiny flat fern borders "
            "along the back rim. Paint both staircases as clean white-marble steps descending smoothly onto the "
            "floor. Paint the three rectangular columns as slender weathered brass-and-limestone conservatory "
            "columns. Paint the two glowing warm cylinders as brass tin lantern pedestals casting golden pools. "
            "Golden sunbeams through arched north greenhouse glass. Bold dark #141824 ink outlines, serene warm "
            "painterly cel shading. NO characters, NO people, NO creatures, NO text, NO UI, NO labels."
        ),
        "plats": [
            {"x": 140, "y": 176, "w": 380, "h": 240, "z": 64, "floating": False, "label": "WEST TERRACE"},
            {"x": 1400, "y": 176, "w": 380, "h": 240, "z": 64, "floating": False, "label": "EAST TERRACE"},
        ],
        "ramps": [
            {"x": 520, "y": 236, "w": 120, "h": 120, "z0": 0, "z1": 64, "dir": "W", "label": "WEST MARBLE STAIRS"},
            {"x": 1280, "y": 236, "w": 120, "h": 120, "z0": 0, "z1": 64, "dir": "E", "label": "EAST MARBLE STAIRS"},
        ],
        "pillars": [
            {"x": 620, "y": 680, "w": 88, "h": 76, "height": 152, "kind": "pillar", "label": "SW BRASS COLUMN"},
            {"x": 1212, "y": 680, "w": 88, "h": 76, "height": 152, "kind": "pillar", "label": "SE BRASS COLUMN"},
            {"x": 916, "y": 286, "w": 88, "h": 76, "height": 156, "kind": "pillar", "label": "NORTH SANCTUM COLUMN"},
            {"x": 270, "y": 730, "w": 64, "h": 62, "height": 95, "kind": "lamp", "label": "WEST LANTERN"},
            {"x": 1586, "y": 730, "w": 64, "h": 62, "height": 95, "kind": "lamp", "label": "EAST LANTERN"},
        ],
        "gaps": [],
        "pads": [
            {"x": 330, "y": 480, "z": 0, "r": 40, "power": 690, "bounceT": 0},
            {"x": 1590, "y": 480, "z": 0, "r": 40, "power": 690, "bounceT": 0},
        ],
        "skyAnchors": [
            {"x": 330, "y": 296, "z": 126, "r": 32, "cooldown": 0, "nextX": 960, "nextY": 630, "nextZ": 80},
            {"x": 1590, "y": 296, "z": 126, "r": 32, "cooldown": 0, "nextX": 960, "nextY": 630, "nextZ": 80},
        ],
        "lights": [
            {"x": 302, "y": 761, "z": 92, "color": "#fde047", "radius": 470, "intensity": 1.25, "flicker": True},
            {"x": 1618, "y": 761, "z": 92, "color": "#fde047", "radius": 470, "intensity": 1.25, "flicker": True},
            {"x": 960, "y": 140, "z": 140, "color": "#bbf7d0", "radius": 520, "intensity": 0.95, "flicker": False},
        ],
        "cadSockets": [],
    },
}


def build_collision_grid(spec, extra_obstacles=None):
    """Build exact 160x90 uint8 grid: 0=solid, 1=z0, 2=z64, 3=z128, 4=ramp, 5=gap."""
    grid = np.zeros((CG_H, CG_W), dtype=np.uint8)
    wb = spec["walkBounds"]
    for gy in range(CG_H):
        cy = gy * CG_CELL + CG_CELL * 0.5
        for gx in range(CG_W):
            cx = gx * CG_CELL + CG_CELL * 0.5
            if wb["minX"] <= cx <= wb["maxX"] and wb["minY"] <= cy <= wb["maxY"]:
                grid[gy, gx] = 1
    for gp in spec.get("gaps", []):
        for gy in range(CG_H):
            cy = gy * CG_CELL + CG_CELL * 0.5
            for gx in range(CG_W):
                cx = gx * CG_CELL + CG_CELL * 0.5
                if gp["x"] <= cx <= gp["x"] + gp["w"] and gp["y"] <= cy <= gp["y"] + gp["h"]:
                    grid[gy, gx] = 5
    for pl in spec.get("plats", []):
        code = 3 if pl["z"] >= 112 else 2
        for gy in range(CG_H):
            cy = gy * CG_CELL + CG_CELL * 0.5
            for gx in range(CG_W):
                cx = gx * CG_CELL + CG_CELL * 0.5
                if pl["x"] <= cx <= pl["x"] + pl["w"] and pl["y"] <= cy <= pl["y"] + pl["h"]:
                    grid[gy, gx] = code
    for rm in spec.get("ramps", []):
        for gy in range(CG_H):
            cy = gy * CG_CELL + CG_CELL * 0.5
            for gx in range(CG_W):
                cx = gx * CG_CELL + CG_CELL * 0.5
                if rm["x"] <= cx <= rm["x"] + rm["w"] and rm["y"] <= cy <= rm["y"] + rm["h"]:
                    grid[gy, gx] = 4
    all_solid = list(spec.get("pillars", [])) + list(extra_obstacles or [])
    for pil in all_solid:
        for gy in range(CG_H):
            cy = gy * CG_CELL + CG_CELL * 0.5
            for gx in range(CG_W):
                cx = gx * CG_CELL + CG_CELL * 0.5
                if pil["x"] <= cx <= pil["x"] + pil["w"] and pil["y"] <= cy <= pil["y"] + pil["h"]:
                    grid[gy, gx] = 0
    return grid


def render_blueprint_png(spec, out_path):
    """Render clean, matte-shaded straight-on B2E P3 oblique architectural blockout (no text!)."""
    pal = spec["palette"]
    wb = spec["walkBounds"]
    img = Image.new("RGB", (ROOM_W, ROOM_H), pal["wallTop"])
    d = ImageDraw.Draw(img)

    # Outer walls with inner bevel
    d.rectangle([0, 0, ROOM_W, ROOM_H], fill=pal["wallTop"])
    # Vertical north inner wall face
    d.rectangle([wb["minX"], 28, wb["maxX"], wb["minY"]], fill=pal["wallFace"])
    # Subtle side wall bevels
    d.rectangle([wb["minX"] - 18, wb["minY"], wb["minX"], wb["maxY"]], fill=pal["wallFace"])
    d.rectangle([wb["maxX"], wb["minY"], wb["maxX"] + 18, wb["maxY"]], fill=pal["wallFace"])
    d.rectangle([wb["minX"] - 18, wb["maxY"], wb["maxX"] + 18, wb["maxY"] + 18], fill=pal["wallFace"])

    # Flat open walkable floor
    d.rectangle([wb["minX"], wb["minY"], wb["maxX"], wb["maxY"]], fill=pal["floor"])
    # Very subtle architectural floor seam grid so Nano Banana keeps orthographic straight perspective
    for gx in range(wb["minX"], wb["maxX"], 120):
        d.line([(gx, wb["minY"]), (gx, wb["maxY"])], fill=pal["floorGrid"], width=2)
    for gy in range(wb["minY"], wb["maxY"], 120):
        d.line([(wb["minX"], gy), (wb["maxX"], gy)], fill=pal["floorGrid"], width=2)

    # Recessed doorway arches at N/S/E/W midpoints (matches B2E's room topology)
    door_fill = tuple(max(0, c - 26) for c in pal["wallFace"])
    d.rectangle([880, 16, 1040, wb["minY"]], fill=door_fill, outline=pal["wallTrim"], width=4)
    d.rectangle([880, wb["maxY"], 1040, ROOM_H - 16], fill=door_fill, outline=pal["wallTrim"], width=4)
    d.rectangle([16, 470, wb["minX"], 630], fill=door_fill, outline=pal["wallTrim"], width=4)
    d.rectangle([wb["maxX"], 470, ROOM_W - 16, 630], fill=door_fill, outline=pal["wallTrim"], width=4)

    # Crisp dark wall perimeter boundary
    d.rectangle([wb["minX"], wb["minY"], wb["maxX"], wb["maxY"]], outline=(24, 24, 30), width=6)

    # Draw elevated platform drop shadows first
    shadow_layer = Image.new("RGBA", (ROOM_W, ROOM_H), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow_layer)
    for pl in spec.get("plats", []):
        sd.rectangle([pl["x"] + 6, pl["y"] + 8, pl["x"] + pl["w"] + 16, pl["y"] + pl["h"] + 14], fill=(10, 12, 18, 95))
    for pil in spec.get("pillars", []):
        if pil.get("kind") == "pedestal":
            continue
        sd.rectangle([pil["x"] + 8, pil["y"] + 8, pil["x"] + pil["w"] + 16, pil["y"] + pil["h"] + 14], fill=(10, 12, 18, 95))
    img = Image.alpha_composite(img.convert("RGBA"), shadow_layer).convert("RGB")
    d = ImageDraw.Draw(img)

    # Gather depth-sorted drawable architectural blocks (plats, ramps, pillars)
    items = []
    for pl in spec.get("plats", []):
        items.append(("plat", pl["y"] + pl["h"], pl))
    for rm in spec.get("ramps", []):
        items.append(("ramp", rm["y"] + rm["h"], rm))
    for pil in spec.get("pillars", []):
        items.append(("pillar", pil["y"] + pil["h"], pil))
    items.sort(key=lambda t: t[1])

    for kind, _, obj in items:
        if kind == "plat":
            x, y, w, h, z = obj["x"], obj["y"], obj["w"], obj["h"], obj["z"]
            lift = int(round(z * P3_LIFT))
            # Vertical front cliff riser from top deck front edge down to exact ground footprint bottom
            d.rectangle([x, y + h - lift, x + w, y + h], fill=pal["platFront"], outline=(24, 24, 30), width=4)
            # Subtle vertical girder ribs on cliff riser
            for rx in range(x + 40, x + w - 20, 60):
                d.line([(rx, y + h - lift + 4), (rx, y + h - 4)], fill=tuple(max(0, c - 14) for c in pal["platFront"]), width=3)
            # Top walkable deck shifted UP by exact P3 lift
            d.rectangle([x, y - lift, x + w, y + h - lift], fill=pal["platTop"], outline=pal["platTrim"], width=6)
            d.rectangle([x, y - lift, x + w, y + h - lift], outline=(24, 24, 30), width=3)
            # Crisp edge highlight line on front lip
            d.line([(x + 6, y + h - lift - 2), (x + w - 6, y + h - lift - 2)], fill=tuple(min(255, c + 36) for c in pal["platTrim"]), width=4)

        elif kind == "ramp":
            x, y, w, h = obj["x"], obj["y"], obj["w"], obj["h"]
            z0, z1 = obj["z0"], obj["z1"]
            direction = obj["dir"]  # Direction pointing UP toward high edge: W, E, N, S
            steps = 6
            for i in range(steps):
                # Draw low-to-high for clean occlusion (except when going N, high is back)
                idx = i if direction != "N" else (steps - 1 - i)
                t0 = idx / steps
                t1 = (idx + 1) / steps
                z_top = z0 + (z1 - z0) * ((idx + 1) / steps)
                lift = int(round(z_top * P3_LIFT))
                shade = int(idx * 6)
                top_c = tuple(min(255, c + shade - 12) for c in pal["rampTop"])
                side_c = tuple(max(0, c + shade // 2 - 8) for c in pal["rampSide"])
                if direction == "W":
                    sx0 = x + int(round((1.0 - t1) * w))
                    sx1 = x + int(round((1.0 - t0) * w))
                    sy0, sy1 = y, y + h
                elif direction == "E":
                    sx0 = x + int(round(t0 * w))
                    sx1 = x + int(round(t1 * w))
                    sy0, sy1 = y, y + h
                elif direction == "N":
                    sx0, sx1 = x, x + w
                    sy0 = y + int(round((1.0 - t1) * h))
                    sy1 = y + int(round((1.0 - t0) * h))
                else:
                    sx0, sx1 = x, x + w
                    sy0 = y + int(round(t0 * h))
                    sy1 = y + int(round(t1 * h))
                d.rectangle([sx0, sy1 - lift, sx1, sy1], fill=side_c, outline=(28, 28, 34), width=2)
                d.rectangle([sx0, sy0 - lift, sx1, sy1 - lift], fill=top_c, outline=(28, 28, 34), width=3)

        elif kind == "pillar":
            x, y, w, h = obj["x"], obj["y"], obj["w"], obj["h"]
            pkind = obj.get("kind", "pillar")
            ph = int(round(obj.get("height", 130) * P3_LIFT))
            if pkind == "pedestal":
                # Flat bolted steel mounting pad (keeps CAD welding arm unobstructed!)
                d.rectangle([x, y - 10, x + w, y + h], fill=pal["platFront"], outline=(24, 24, 30), width=4)
                d.rectangle([x, y - 14, x + w, y + h - 14], fill=pal["pedestal"], outline=pal["platTrim"], width=4)
                cx, cy = x + w // 2, y + h // 2 - 14
                d.ellipse([cx - 18, cy - 12, cx + 18, cy + 12], fill=(72, 76, 84), outline=(30, 32, 38), width=3)
            elif pkind in ("brazier", "lamp"):
                # Warm glowing circular light source sitting inside exact footprint box
                cx, cy = x + w // 2, y + h // 2
                rx, ry = w // 2, h // 2
                base_c = (62, 58, 60)
                if pkind == "brazier":
                    d.rectangle([x + 6, y + 6 - 38, x + w - 6, y + h - 4], fill=base_c, outline=(24, 24, 30), width=4)
                    d.ellipse([x + 4, y - 46, x + w - 4, y + h - 38], fill=pal["brazier"], outline=(255, 224, 130), width=4)
                else:
                    # Streetlamp/lantern post base strictly within footprint
                    d.ellipse([x + 6, y + 6, x + w - 6, y + h - 4], fill=base_c, outline=(24, 24, 30), width=4)
                    d.rectangle([cx - 10, y - ph, cx + 10, y + h // 2], fill=(56, 56, 62), outline=(22, 22, 28), width=3)
                    d.ellipse([cx - 22, y - ph - 26, cx + 22, y - ph + 16], fill=pal["brazier"], outline=(255, 240, 170), width=4)
            else:
                # Solid vertical structural column with exact plinth base
                d.rectangle([x, y, x + w, y + h], fill=pal["pillarFront"], outline=(22, 22, 28), width=4)
                d.rectangle([x, y + h - ph, x + w, y + h], fill=pal["pillarFront"], outline=(22, 22, 28), width=4)
                # Slightly lighter top cap
                d.rectangle([x - 4, y - ph + int(h * 0.15), x + w + 4, y + h - ph], fill=pal["pillarTop"], outline=(22, 22, 28), width=4)
                # Vertical accent bevel
                d.rectangle([x + 12, y + h - ph + 6, x + 26, y + h - 6], fill=tuple(min(255, c + 16) for c in pal["pillarFront"]))

    # Soft warm ambient glow markers on floor around braziers/lamps (helps Nano Banana paint real light!)
    glow = Image.new("RGBA", (ROOM_W, ROOM_H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    for lt in spec.get("lights", []):
        r = min(190, lt.get("radius", 400) // 2)
        col_hex = lt.get("color", "#f59e0b").lstrip("#")
        rgb = tuple(int(col_hex[i:i+2], 16) for i in (0, 2, 4))
        gd.ellipse([lt["x"] - r, lt["y"] - r * 0.72, lt["x"] + r, lt["y"] + r * 0.72], fill=rgb + (42,))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=42))
    img = Image.alpha_composite(img.convert("RGBA"), glow).convert("RGB")

    # Subtle spring pad circular floor rings (flat painted marks)
    d = ImageDraw.Draw(img)
    for pd in spec.get("pads", []):
        pr = pd["r"]
        d.ellipse([pd["x"] - pr, pd["y"] - pr * 0.78, pd["x"] + pr, pd["y"] + pr * 0.78], fill=(120, 128, 134), outline=pal["platTrim"], width=5)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path, format="PNG", optimize=True)


def export_room(room_id):
    spec = ROOM_BLUEPRINTS[room_id]
    work_dir = CACHE_ROOT / room_id
    work_dir.mkdir(parents=True, exist_ok=True)

    bp_png = work_dir / "blueprint.png"
    render_blueprint_png(spec, bp_png)

    grid = build_collision_grid(spec)
    np.save(work_dir / "collision-grid.npy", grid)

    spec_out = dict(spec)
    spec_out["collisionGridMeta"] = {
        "width": CG_W,
        "height": CG_H,
        "cellSize": CG_CELL,
        "walkableCells": int(np.sum(grid > 0)),
        "blockedCells": int(np.sum(grid == 0)),
        "dataB64": base64.b64encode(grid.tobytes()).decode("ascii"),
    }
    spec_path = work_dir / "blueprint-spec.json"
    with open(spec_path, "w", encoding="utf-8") as fp:
        json.dump(spec_out, fp, indent=2)

    return {
        "ok": True,
        "id": room_id,
        "blueprint": str(bp_png),
        "spec": str(spec_path),
        "walkableCells": int(np.sum(grid > 0)),
        "blockedCells": int(np.sum(grid == 0)),
        "plats": len(spec["plats"]),
        "ramps": len(spec["ramps"]),
        "pillars": len(spec["pillars"]),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--id", default="")
    ap.add_argument("--list", action="store_true")
    args = ap.parse_args()

    if args.list:
        print(json.dumps(list(ROOM_BLUEPRINTS.keys())))
        return

    ids = list(ROOM_BLUEPRINTS.keys()) if args.all else ([args.id] if args.id in ROOM_BLUEPRINTS else [])
    if not ids:
        raise SystemExit("Pass --all or --id <vision-bay3-foundry|vision-mbta-courtyard|vision-glass-conservatory>")

    results = [export_room(rid) for rid in ids]
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
