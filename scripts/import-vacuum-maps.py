#!/usr/bin/env python3
"""Import Roborock (LiDAR) and iRobot (.pmap / image) floor maps into Pocket Cloud Home Hub BIM.

Runs interactively on the user's machine so credentials never enter LLM chat context.
Caches OAuth/session tokens under ~/.cluster/ with 0600 permissions.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import datetime
import getpass
import gzip
import hashlib
import hmac
import inspect
import io
import json
import math
import os
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
VENV_PYTHON = REPO_ROOT / ".cache" / "vacuum-venv" / "bin" / "python3"
MM_PER_PX_ROBOROCK = 50.0
FT_PER_MM = 1.0 / 304.8
ROBOROCK_FT_PER_PX = round(MM_PER_PX_ROBOROCK * FT_PER_MM, 6)  # ~0.164042 ft/px

CLUSTER_DIR = Path.home() / ".cluster"
ROBOROCK_CACHE = CLUSTER_DIR / "vacuum-roborock.json"
IROBOT_CACHE = CLUSTER_DIR / "vacuum-irobot.json"
IMPORT_BACKUP_DIR = CLUSTER_DIR / "vacuum-imports"


def _maybe_reexec_venv() -> None:
    """Re-exec inside .cache/vacuum-venv when available and needed."""
    if os.environ.get("POCKET_CLOUD_VACUUM_REEXEC") == "1":
        return
    if sys.argv[1:2] == ["self-test"]:
        pass
    if VENV_PYTHON.exists():
        try:
            in_venv = Path(sys.prefix).resolve() == VENV_PYTHON.parent.parent.resolve()
        except Exception:
            in_venv = False
        if not in_venv:
            env = dict(os.environ)
            env["POCKET_CLOUD_VACUUM_REEXEC"] = "1"
            os.execve(str(VENV_PYTHON), [str(VENV_PYTHON), *sys.argv], env)


_maybe_reexec_venv()

import numpy as np  # noqa: E402
import requests  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402


def write_secret_json(path: Path, data: dict[str, Any]) -> None:
    """Persist sensitive session metadata strictly at mode 0600."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.chmod(tmp, 0o600)
    tmp.replace(path)
    os.chmod(path, 0o600)


def read_secret_json(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def vectorize_wall_mask(
    wall_mask: np.ndarray,
    ft_per_px: float,
    *,
    origin_x_ft: float = 0.0,
    origin_y_ft: float = 0.0,
    min_run_px: int = 3,
    wall_thickness_ft: float = 0.45,
    wall_height_ft: float = 9.0,
) -> list[dict[str, Any]]:
    """Convert a 2D boolean occupancy grid (y, x) into merged horizontal/vertical walls."""
    if wall_mask.size == 0 or not np.any(wall_mask):
        return []
    h, w = wall_mask.shape
    mask = wall_mask.astype(np.uint8)
    raw_segments: list[tuple[float, float, float, float, int]] = []

    # Horizontal runs
    for y in range(h):
        row = mask[y]
        x = 0
        while x < w:
            if row[x]:
                start = x
                while x < w and (row[x] or (x + 1 < w and row[x + 1])):
                    x += 1
                if x - start >= min_run_px:
                    raw_segments.append((float(start), float(y), float(x - 1), float(y), 0))
            else:
                x += 1

    # Vertical runs
    for x in range(w):
        col = mask[:, x]
        y = 0
        while y < h:
            if col[y]:
                start = y
                while y < h and (col[y] or (y + 1 < h and col[y + 1])):
                    y += 1
                if y - start >= min_run_px:
                    raw_segments.append((float(x), float(start), float(x), float(y - 1), 1))
            else:
                y += 1

    # Merge adjacent parallel bands separated by <= 1 px along perpendicular axis
    # and overlapping along primary axis.
    merged: list[list[float]] = []
    for orient in (0, 1):
        bands = [s for s in raw_segments if s[4] == orient]
        if orient == 0:
            bands.sort(key=lambda s: (s[1], s[0]))
        else:
            bands.sort(key=lambda s: (s[0], s[1]))
        used = [False] * len(bands)
        for i, seg in enumerate(bands):
            if used[i]:
                continue
            used[i] = True
            x1, y1, x2, y2, _ = seg
            if orient == 0:
                sum_perp = y1
                count = 1
                for j in range(i + 1, len(bands)):
                    if used[j]:
                        continue
                    bx1, by1, bx2, _by2, _ = bands[j]
                    cur_y = sum_perp / count
                    if abs(by1 - cur_y) <= 2.0 and not (bx2 < x1 - 2 or bx1 > x2 + 2):
                        used[j] = True
                        x1 = min(x1, bx1)
                        x2 = max(x2, bx2)
                        sum_perp += by1
                        count += 1
                cy = sum_perp / count
                if x2 - x1 >= min_run_px:
                    merged.append([x1, cy, x2, cy])
            else:
                sum_perp = x1
                count = 1
                for j in range(i + 1, len(bands)):
                    if used[j]:
                        continue
                    bx1, by1, _bx2, by2, _ = bands[j]
                    cur_x = sum_perp / count
                    if abs(bx1 - cur_x) <= 2.0 and not (by2 < y1 - 2 or by1 > y2 + 2):
                        used[j] = True
                        y1 = min(y1, by1)
                        y2 = max(y2, by2)
                        sum_perp += bx1
                        count += 1
                cx = sum_perp / count
                if y2 - y1 >= min_run_px:
                    merged.append([cx, y1, cx, y2])

    walls: list[dict[str, Any]] = []
    for x1_px, y1_px, x2_px, y2_px in merged:
        x1_ft = round(origin_x_ft + x1_px * ft_per_px, 2)
        y1_ft = round(origin_y_ft + y1_px * ft_per_px, 2)
        x2_ft = round(origin_x_ft + x2_px * ft_per_px, 2)
        y2_ft = round(origin_y_ft + y2_px * ft_per_px, 2)
        if math.hypot(x2_ft - x1_ft, y2_ft - y1_ft) < 0.75:
            continue
        walls.append(
            {
                "x1Ft": x1_ft,
                "y1Ft": y1_ft,
                "x2Ft": x2_ft,
                "y2Ft": y2_ft,
                "thicknessIn": round(wall_thickness_ft * 12.0, 1),
                "heightFt": wall_height_ft,
            }
        )
    return walls


def _merge_cardinal_segments(
    segs: list[tuple[float, float, float, float]],
    *,
    perp_tol: float = 0.45,
    gap_tol: float = 0.8,
    min_len: float = 2.0,
) -> list[tuple[float, float, float, float]]:
    """Snap near-cardinal segments and merge collinear overlapping/nearby runs."""
    horz: list[tuple[float, float, float, float]] = []
    vert: list[tuple[float, float, float, float]] = []
    diag: list[tuple[float, float, float, float]] = []
    for x1, y1, x2, y2 in segs:
        dx, dy = x2 - x1, y2 - y1
        ln = math.hypot(dx, dy)
        if ln < 0.25:
            continue
        ang = abs(math.degrees(math.atan2(dy, dx))) % 180.0
        if ang < 4.5 or ang > 175.5:
            ym = (y1 + y2) / 2.0
            horz.append((min(x1, x2), ym, max(x1, x2), ym))
        elif abs(ang - 90.0) < 4.5:
            xm = (x1 + x2) / 2.0
            vert.append((xm, min(y1, y2), xm, max(y1, y2)))
        elif ln >= min_len:
            diag.append((round(x1, 2), round(y1, 2), round(x2, 2), round(y2, 2)))

    out: list[tuple[float, float, float, float]] = []
    horz.sort(key=lambda s: (s[1], s[0]))
    used_h = [False] * len(horz)
    for i, s in enumerate(horz):
        if used_h[i]:
            continue
        used_h[i] = True
        x1, y, x2, _ = s
        ys_acc = [y]
        changed = True
        while changed:
            changed = False
            cy = sum(ys_acc) / len(ys_acc)
            for j, o in enumerate(horz):
                if used_h[j]:
                    continue
                if abs(o[1] - cy) <= perp_tol and not (o[2] < x1 - gap_tol or o[0] > x2 + gap_tol):
                    used_h[j] = True
                    x1 = min(x1, o[0])
                    x2 = max(x2, o[2])
                    ys_acc.append(o[1])
                    changed = True
        if x2 - x1 >= min_len:
            cy = round(sum(ys_acc) / len(ys_acc), 2)
            out.append((round(x1, 2), cy, round(x2, 2), cy))

    vert.sort(key=lambda s: (s[0], s[1]))
    used_v = [False] * len(vert)
    for i, s in enumerate(vert):
        if used_v[i]:
            continue
        used_v[i] = True
        x, y1, _, y2 = s
        xs_acc = [x]
        changed = True
        while changed:
            changed = False
            cx = sum(xs_acc) / len(xs_acc)
            for j, o in enumerate(vert):
                if used_v[j]:
                    continue
                if abs(o[0] - cx) <= perp_tol and not (o[3] < y1 - gap_tol or o[1] > y2 + gap_tol):
                    used_v[j] = True
                    y1 = min(y1, o[1])
                    y2 = max(y2, o[3])
                    xs_acc.append(o[0])
                    changed = True
        if y2 - y1 >= min_len:
            cx = round(sum(xs_acc) / len(xs_acc), 2)
            out.append((cx, round(y1, 2), cx, round(y2, 2)))

    out.extend(diag)
    return out


def _dedupe_parallel_walls(
    walls: list[dict[str, Any]],
    ref_walls: list[dict[str, Any]],
    *,
    perp_tol: float = 1.0,
) -> list[dict[str, Any]]:
    """Drop interior walls that closely overlap an exterior/reference wall along the same span."""
    kept: list[dict[str, Any]] = []
    for w in walls:
        wx1, wy1, wx2, wy2 = w["x1Ft"], w["y1Ft"], w["x2Ft"], w["y2Ft"]
        is_h = abs(wy1 - wy2) < 0.2
        is_v = abs(wx1 - wx2) < 0.2
        dup = False
        for rw in ref_walls:
            rx1, ry1, rx2, ry2 = rw["x1Ft"], rw["y1Ft"], rw["x2Ft"], rw["y2Ft"]
            if is_h and abs(ry1 - ry2) < 0.2 and abs(wy1 - ry1) <= perp_tol:
                ov = min(max(wx1, wx2), max(rx1, rx2)) - max(min(wx1, wx2), min(rx1, rx2))
                if ov > 0.6 * max(0.1, abs(wx2 - wx1)):
                    dup = True
                    break
            elif is_v and abs(rx1 - rx2) < 0.2 and abs(wx1 - rx1) <= perp_tol:
                ov = min(max(wy1, wy2), max(ry1, ry2)) - max(min(wy1, wy2), min(ry1, ry2))
                if ov > 0.6 * max(0.1, abs(wy2 - wy1)):
                    dup = True
                    break
        if not dup:
            kept.append(w)
    return kept


def _simplify_polygon(pts: list[tuple[float, float]], eps: float = 0.4) -> list[list[float]]:
    """Douglas-Peucker simplification on a closed 2D polygon."""
    if len(pts) < 4:
        return [[round(x, 2), round(y, 2)] for x, y in pts]

    def _dp(seq: list[tuple[float, float]]) -> list[tuple[float, float]]:
        if len(seq) <= 2:
            return seq
        x1, y1 = seq[0]
        x2, y2 = seq[-1]
        dx, dy = x2 - x1, y2 - y1
        ln = math.hypot(dx, dy)
        best_d = -1.0
        best_i = 0
        for i in range(1, len(seq) - 1):
            px, py = seq[i]
            d = math.hypot(px - x1, py - y1) if ln < 1e-6 else abs(dy * px - dx * py + x2 * y1 - y2 * x1) / ln
            if d > best_d:
                best_d = d
                best_i = i
        if best_d > eps:
            left = _dp(seq[: best_i + 1])
            right = _dp(seq[best_i:])
            return left[:-1] + right
        return [seq[0], seq[-1]]

    # Rotate so farthest pair starts at index 0
    ring = list(pts)
    if math.hypot(ring[0][0] - ring[-1][0], ring[0][1] - ring[-1][1]) < 0.05 and len(ring) > 3:
        ring = ring[:-1]
    mid = len(ring) // 2
    s1 = _dp(ring[: mid + 1])
    s2 = _dp(ring[mid:] + [ring[0]])
    res = s1[:-1] + s2[:-1]
    if len(res) < 3:
        res = ring
    return [[round(x, 2), round(y, 2)] for x, y in res]


def _despike_polygon(pts: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Remove sharp 1-vertex SLAM laser spikes (< 32 deg interior apex protruding > 2.8 ft)."""
    if len(pts) < 4:
        return pts
    ring = list(pts)
    if math.hypot(ring[0][0] - ring[-1][0], ring[0][1] - ring[-1][1]) < 0.05 and len(ring) > 3:
        ring = ring[:-1]
    changed = True
    while changed and len(ring) > 3:
        changed = False
        n = len(ring)
        for i in range(n):
            p_prev = ring[(i - 1) % n]
            p_cur = ring[i]
            p_next = ring[(i + 1) % n]
            v1 = (p_prev[0] - p_cur[0], p_prev[1] - p_cur[1])
            v2 = (p_next[0] - p_cur[0], p_next[1] - p_cur[1])
            l1, l2 = math.hypot(*v1), math.hypot(*v2)
            base = math.hypot(p_next[0] - p_prev[0], p_next[1] - p_prev[1])
            if l1 > 2.5 and l2 > 2.5 and base < 3.0:
                cos_a = max(-1.0, min(1.0, (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2)))
                ang_deg = math.degrees(math.acos(cos_a))
                if ang_deg < 32.0:
                    ring.pop(i)
                    changed = True
                    break
    return ring


def _morph_dilate(mask: np.ndarray, r: int) -> np.ndarray:
    h, w = mask.shape
    pad_m = np.pad(mask, r, mode="constant", constant_values=False)
    out = np.zeros_like(mask)
    for dy in range(2 * r + 1):
        for dx in range(2 * r + 1):
            out |= pad_m[dy : dy + h, dx : dx + w]
    return out


def _morph_erode(mask: np.ndarray, r: int) -> np.ndarray:
    h, w = mask.shape
    pad_m = np.pad(mask, r, mode="constant", constant_values=False)
    out = np.ones_like(mask)
    for dy in range(2 * r + 1):
        for dx in range(2 * r + 1):
            out &= pad_m[dy : dy + h, dx : dx + w]
    return out


def _trace_mask_polygon(mask: np.ndarray, cell_ft: float, eps_ft: float = 0.55) -> list[list[float]]:
    """Trace the outer boundary polygon of a 2D boolean mask via boundary-edge chaining."""
    h, w = mask.shape
    if not np.any(mask):
        return []
    # Build directed boundary edges around true cells (clockwise in image coords: x right, y down)
    adj: dict[tuple[int, int], list[tuple[int, int]]] = {}
    for y in range(h):
        for x in range(w):
            if not mask[y, x]:
                continue
            if y == 0 or not mask[y - 1, x]:
                adj.setdefault((x, y), []).append((x + 1, y))
            if x == w - 1 or not mask[y, x + 1]:
                adj.setdefault((x + 1, y), []).append((x + 1, y + 1))
            if y == h - 1 or not mask[y + 1, x]:
                adj.setdefault((x + 1, y + 1), []).append((x, y + 1))
            if x == 0 or not mask[y, x - 1]:
                adj.setdefault((x, y + 1), []).append((x, y))
    if not adj:
        return []

    best_loop: list[tuple[int, int]] = []
    while adj:
        start = next(iter(adj))
        loop = [start]
        cur = start
        while True:
            nxt_list = adj.get(cur)
            if not nxt_list:
                break
            nxt = nxt_list.pop(0)
            if not nxt_list:
                del adj[cur]
            if nxt == start:
                break
            loop.append(nxt)
            cur = nxt
            if len(loop) > h * w * 4:
                break
        if len(loop) > len(best_loop):
            best_loop = loop
    if len(best_loop) < 3:
        return []
    pts_ft = [(x * cell_ft, y * cell_ft) for x, y in best_loop]
    return _simplify_polygon(pts_ft, eps=eps_ft)


def _clean_roborock_from_png(
    rendered_png: bytes,
    raw_walls: list[dict[str, Any]],
    raw_rooms: list[dict[str, Any]],
    ft_per_px: float,
    dock: dict[str, Any] | None,
    *,
    wall_height_ft: float = 9.0,
) -> dict[str, Any]:
    """Strip Roborock blue background, extract clean architectural walls & room polygons."""
    from collections import deque

    with Image.open(io.BytesIO(rendered_png)) as pil_im:
        arr = np.array(pil_im.convert("RGBA"), dtype=np.uint8)

    bg = arr[0, 0, :3]
    non_bg = np.any(arr[:, :, :3] != bg, axis=2) & (arr[:, :, 3] > 20)
    ys_nz, xs_nz = np.where(non_bg)
    if len(xs_nz) == 0:
        return {
            "ftPerPx": ft_per_px,
            "mapImageBase64": base64.b64encode(rendered_png).decode("ascii"),
            "imageMeta": {"widthPx": arr.shape[1], "heightPx": arr.shape[0], "ftPerPx": ft_per_px, "offsetXFt": 0.0, "offsetYFt": 0.0},
            "walls": raw_walls,
            "rooms": raw_rooms,
            "dock": dock,
        }

    pad = 4
    x0 = max(0, int(xs_nz.min()) - pad)
    y0 = max(0, int(ys_nz.min()) - pad)
    x1 = min(arr.shape[1], int(xs_nz.max()) + pad + 1)
    y1 = min(arr.shape[0], int(ys_nz.max()) + pad + 1)
    off_x = x0 * ft_per_px
    off_y = y0 * ft_per_px

    cropped = arr[y0:y1, x0:x1].copy()
    bg_crop = np.all(cropped[:, :, :3] == bg, axis=2)
    cropped[bg_crop, 3] = 0
    cw, ch = cropped.shape[1], cropped.shape[0]
    buf = io.BytesIO()
    Image.fromarray(cropped).save(buf, format="PNG")
    clean_b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    # Resample to 0.25 ft/cell for crisp architectural exterior + room polygons
    cell_ft = 0.25
    gw = max(16, int(round(cw * ft_per_px / cell_ft)))
    gh = max(16, int(round(ch * ft_per_px / cell_ft)))
    small = np.array(Image.fromarray(cropped).resize((gw, gh), Image.Resampling.NEAREST))
    occupied = small[:, :, 3] > 0

    closed = _morph_erode(_morph_dilate(occupied, 3), 3)
    ext_bg = np.zeros((gh, gw), dtype=bool)
    dq: deque[tuple[int, int]] = deque()
    for x in range(gw):
        if not closed[0, x]:
            ext_bg[0, x] = True
            dq.append((0, x))
        if not closed[gh - 1, x]:
            ext_bg[gh - 1, x] = True
            dq.append((gh - 1, x))
    for y in range(gh):
        if not closed[y, 0]:
            ext_bg[y, 0] = True
            dq.append((y, 0))
        if not closed[y, gw - 1]:
            ext_bg[y, gw - 1] = True
            dq.append((y, gw - 1))
    while dq:
        cy, cx = dq.popleft()
        for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
            if 0 <= ny < gh and 0 <= nx < gw and not ext_bg[ny, nx] and not closed[ny, nx]:
                ext_bg[ny, nx] = True
                dq.append((ny, nx))

    holes = (~closed) & (~ext_bg)
    visited = np.zeros_like(holes)
    for y in range(gh):
        for x in range(gw):
            if holes[y, x] and not visited[y, x]:
                comp: list[tuple[int, int]] = []
                hdq = deque([(y, x)])
                visited[y, x] = True
                while hdq:
                    cy, cx = hdq.popleft()
                    comp.append((cy, cx))
                    for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                        if 0 <= ny < gh and 0 <= nx < gw and holes[ny, nx] and not visited[ny, nx]:
                            visited[ny, nx] = True
                            hdq.append((ny, nx))
                if len(comp) * (cell_ft ** 2) < 36.0:
                    for cy, cx in comp:
                        closed[cy, cx] = True

    clean_house = _morph_dilate(_morph_erode(closed, 1), 1)

    # 1. Exterior shell walls from clean_house boundary
    raw_ext: list[tuple[float, float, float, float]] = []
    for y in range(gh + 1):
        row_a = clean_house[y - 1] if y > 0 else np.zeros(gw, dtype=bool)
        row_b = clean_house[y] if y < gh else np.zeros(gw, dtype=bool)
        diff = row_a ^ row_b
        x = 0
        while x < gw:
            if diff[x]:
                flag = bool(row_b[x])
                sx = x
                while x < gw and diff[x] and (bool(row_b[x]) == flag):
                    x += 1
                if (x - sx) * cell_ft >= 1.25:
                    raw_ext.append((sx * cell_ft, y * cell_ft, x * cell_ft, y * cell_ft))
            else:
                x += 1
    for x in range(gw + 1):
        col_a = clean_house[:, x - 1] if x > 0 else np.zeros(gh, dtype=bool)
        col_b = clean_house[:, x] if x < gw else np.zeros(gh, dtype=bool)
        diff = col_a ^ col_b
        y = 0
        while y < gh:
            if diff[y]:
                flag = bool(col_b[y])
                sy = y
                while y < gh and diff[y] and (bool(col_b[y]) == flag):
                    y += 1
                if (y - sy) * cell_ft >= 1.25:
                    raw_ext.append((x * cell_ft, sy * cell_ft, x * cell_ft, y * cell_ft))
            else:
                y += 1

    ext_segs = _merge_cardinal_segments(raw_ext, perp_tol=0.65, gap_tol=1.4, min_len=2.0)
    ext_walls = [
        {
            "x1Ft": x1s,
            "y1Ft": y1s,
            "x2Ft": x2s,
            "y2Ft": y2s,
            "thicknessIn": 6.0,
            "heightFt": wall_height_ft,
            "material": "exterior_wall",
            "isExterior": True,
        }
        for x1s, y1s, x2s, y2s in ext_segs
    ]

    # 2. Clean interior structural walls from raw LiDAR hits (filtering out furniture stubs < 4.0 ft)
    shifted_raw = [
        (
            float(w["x1Ft"]) - off_x,
            float(w["y1Ft"]) - off_y,
            float(w["x2Ft"]) - off_x,
            float(w["y2Ft"]) - off_y,
        )
        for w in raw_walls
    ]
    int_segs = _merge_cardinal_segments(shifted_raw, perp_tol=0.45, gap_tol=0.8, min_len=4.0)
    int_walls = [
        {
            "x1Ft": x1s,
            "y1Ft": y1s,
            "x2Ft": x2s,
            "y2Ft": y2s,
            "thicknessIn": 4.5,
            "heightFt": wall_height_ft,
            "material": "lidar_partition",
            "isExterior": False,
        }
        for x1s, y1s, x2s, y2s in int_segs
    ]
    int_walls = _dedupe_parallel_walls(int_walls, ext_walls, perp_tol=1.15)
    # Self-dedupe parallel interior lines within 0.85ft (keep longer wall)
    int_walls.sort(
        key=lambda w: math.hypot(w["x2Ft"] - w["x1Ft"], w["y2Ft"] - w["y1Ft"]),
        reverse=True,
    )
    unique_int: list[dict[str, Any]] = []
    for w in int_walls:
        if _dedupe_parallel_walls([w], unique_int, perp_tol=0.85):
            unique_int.append(w)
    int_walls = unique_int

    # 3. Simplified room polygons matched to Roborock segment bboxes
    rgb = small[:, :, :3].astype(np.int16)
    known_colors = [np.array([165, 105, 189]), np.array([240, 178, 122]), np.array([133, 193, 233])]
    seed_mask = np.zeros((gh, gw), dtype=bool)
    for col in known_colors:
        seed_mask |= np.abs(rgb - col).sum(axis=2) < 35

    shifted_rooms = [
        {
            **r,
            "xFt": round(float(r["xFt"]) - off_x, 2),
            "yFt": round(float(r["yFt"]) - off_y, 2),
        }
        for r in raw_rooms
    ]
    room_grid = np.zeros((gh, gw), dtype=np.int32)
    rdq: deque[tuple[int, int, int]] = deque()
    for y in range(gh):
        for x in range(gw):
            if not seed_mask[y, x]:
                continue
            fx, fy = x * cell_ft, y * cell_ft
            best_idx = 0
            best_area = 1e18
            for idx, r in enumerate(shifted_rooms, start=1):
                if r["xFt"] - 0.5 <= fx <= r["xFt"] + r["widthFt"] + 0.5 and r["yFt"] - 0.5 <= fy <= r["yFt"] + r["heightFt"] + 0.5:
                    area = r["widthFt"] * r["heightFt"]
                    if area < best_area:
                        best_area = area
                        best_idx = idx
            if best_idx > 0:
                room_grid[y, x] = best_idx
                rdq.append((y, x, best_idx))
    while rdq:
        cy, cx, rid = rdq.popleft()
        for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
            if 0 <= ny < gh and 0 <= nx < gw and clean_house[ny, nx] and room_grid[ny, nx] == 0:
                room_grid[ny, nx] = rid
                rdq.append((ny, nx, rid))

    clean_rooms: list[dict[str, Any]] = []
    for idx, r in enumerate(shifted_rooms, start=1):
        rmask = _morph_dilate(_morph_erode(room_grid == idx, 1), 1)
        poly = _trace_mask_polygon(rmask, cell_ft, eps_ft=0.6)
        if len(poly) >= 3:
            pxs = [p[0] for p in poly]
            pys = [p[1] for p in poly]
            rx0, rx1 = min(pxs), max(pxs)
            ry0, ry1 = min(pys), max(pys)
            # Shoelace area
            area = 0.0
            for k in range(len(poly)):
                ax, ay = poly[k]
                bx, by = poly[(k + 1) % len(poly)]
                area += ax * by - bx * ay
            clean_rooms.append(
                {
                    **r,
                    "xFt": round(rx0, 2),
                    "yFt": round(ry0, 2),
                    "widthFt": round(max(1.0, rx1 - rx0), 2),
                    "heightFt": round(max(1.0, ry1 - ry0), 2),
                    "areaSqFt": round(abs(area) / 2.0, 1),
                    "polygon": poly,
                }
            )
        else:
            clean_rooms.append(r)

    shifted_dock = None
    if dock:
        shifted_dock = {
            **dock,
            "xFt": round(float(dock["xFt"]) - off_x, 2),
            "yFt": round(float(dock["yFt"]) - off_y, 2),
        }

    return {
        "ftPerPx": ft_per_px,
        "mapImageBase64": clean_b64,
        "imageMeta": {
            "widthPx": cw,
            "heightPx": ch,
            "ftPerPx": ft_per_px,
            "offsetXFt": 0.0,
            "offsetYFt": 0.0,
        },
        "boundsFt": {
            "minXFt": 0.0,
            "minYFt": 0.0,
            "maxXFt": round(cw * ft_per_px, 2),
            "maxYFt": round(ch * ft_per_px, 2),
        },
        "walls": ext_walls + int_walls,
        "rooms": clean_rooms,
        "dock": shifted_dock,
    }


def vectorize_screenshot_pil(
    img: Image.Image,
    width_ft: float,
    *,
    max_dim_px: int = 512,
    wall_darkness: int = 115,
) -> dict[str, Any]:
    """Vectorize a raster vacuum screenshot into BIM wall segments + scaled PNG underlay."""
    rgba = img.convert("RGBA")
    orig_w, orig_h = rgba.size
    if orig_w <= 0 or orig_h <= 0:
        raise ValueError("Image has zero width or height")
    scale = min(1.0, max_dim_px / float(max(orig_w, orig_h)))
    w = max(16, int(round(orig_w * scale)))
    h = max(16, int(round(orig_h * scale)))
    resized = rgba.resize((w, h), Image.Resampling.LANCZOS) if (w != orig_w or h != orig_h) else rgba
    arr = np.array(resized, dtype=np.uint8)
    lum = 0.299 * arr[:, :, 0] + 0.587 * arr[:, :, 1] + 0.114 * arr[:, :, 2]
    alpha = arr[:, :, 3]
    dark_mask = (alpha > 128) & (lum < wall_darkness)

    # Fallback edge intensity when screenshot uses colored walls on dark theme
    if int(np.count_nonzero(dark_mask)) < max(12, int(w * h * 0.002)):
        gx = np.abs(np.diff(lum, axis=1, prepend=lum[:, :1]))
        gy = np.abs(np.diff(lum, axis=0, prepend=lum[:1, :]))
        edge_mask = (alpha > 128) & ((gx > 35) | (gy > 35))
        wall_mask = edge_mask
    else:
        wall_mask = dark_mask

    ft_per_px = float(width_ft) / float(w)
    walls = vectorize_wall_mask(wall_mask, ft_per_px)
    buf = io.BytesIO()
    resized.save(buf, format="PNG")
    img_b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return {
        "ftPerPx": round(ft_per_px, 6),
        "mapImageBase64": img_b64,
        "imageMeta": {
            "widthPx": w,
            "heightPx": h,
            "ftPerPx": round(ft_per_px, 6),
            "offsetXFt": 0.0,
            "offsetYFt": 0.0,
        },
        "walls": walls,
    }


def _extract_rr_image_wall_mask(raw_bytes: bytes) -> tuple[np.ndarray, int, int, int, int] | None:
    """Extract native 50mm wall mask + image bounds (left, top, width, height) from raw Roborock RR bytes."""
    from vacuum_map_parser_roborock.map_data_parser import RoborockMapDataParser
    from vacuum_map_parser_roborock.image_parser import RoborockImageParser

    data = raw_bytes
    if data[:2] == b"\x1f\x8b":
        try:
            data = gzip.decompress(data)
        except Exception:
            return None
    if len(data) < 20 or data[:2] != b"rr":
        return None
    map_header_len = RoborockMapDataParser._get_int16(data, 0x02)
    pos = map_header_len
    while pos + 8 <= len(data):
        b_hdr_len = RoborockMapDataParser._get_int16(data, pos + 0x02)
        if b_hdr_len < 8 or pos + b_hdr_len > len(data):
            break
        hdr = data[pos : pos + b_hdr_len]
        b_type = RoborockMapDataParser._get_int16(hdr, 0x00)
        b_len = RoborockMapDataParser._get_int32(hdr, 0x04)
        b_start = pos + b_hdr_len
        if b_type == 2 and b_hdr_len >= 24 and b_start + b_len <= len(data):
            img_top = RoborockMapDataParser._get_int32(hdr, b_hdr_len - 16)
            img_left = RoborockMapDataParser._get_int32(hdr, b_hdr_len - 12)
            img_h = RoborockMapDataParser._get_int32(hdr, b_hdr_len - 8)
            img_w = RoborockMapDataParser._get_int32(hdr, b_hdr_len - 4)
            if img_w <= 0 or img_h <= 0 or b_len < img_w * img_h:
                return None
            payload = np.frombuffer(data, dtype=np.uint8, count=img_w * img_h, offset=b_start).reshape(img_h, img_w)
            # Roborock stores y=0 at bottom and PNG flips to top-down:
            top_down = np.flipud(payload)
            # Wall codes: MAP_WALL (1), or segment pixels where obstacle bits (pixel & 0x07) == 0 or 1
            is_known_scan = (top_down == RoborockImageParser.MAP_OUTSIDE) | (top_down == RoborockImageParser.MAP_INSIDE) | (top_down == RoborockImageParser.MAP_SCAN)
            wall_mask = (top_down == RoborockImageParser.MAP_WALL) | (
                (~is_known_scan) & ((top_down & 0x07) <= 1)
            )
            return wall_mask, img_left, img_top, img_w, img_h
        pos = b_start + b_len
    return None


def _roborock_payload_from_content(
    floor: int,
    map_name: str,
    raw_bytes: bytes | None,
    rendered_png: bytes | None,
    map_data: Any,
    room_names: dict[int, str],
) -> dict[str, Any]:
    """Build Home Hub /api/bim/import-vacuum payload from Roborock MapContent + rooms."""
    from vacuum_map_parser_base.config.color import ColorsPalette, SupportedColor
    from vacuum_map_parser_base.config.image_config import ImageConfig
    from vacuum_map_parser_base.config.size import Sizes
    from vacuum_map_parser_roborock.map_data_parser import RoborockMapDataParser

    ft_per_px = ROBOROCK_FT_PER_PX
    walls: list[dict[str, Any]] = []
    img_left = 0
    img_top = 0
    img_w = 0
    img_h = 0

    raw_extracted = _extract_rr_image_wall_mask(raw_bytes) if raw_bytes else None
    if raw_extracted is not None:
        wall_mask, img_left, img_top, img_w, img_h = raw_extracted
        walls = vectorize_wall_mask(wall_mask, ft_per_px)
    elif raw_bytes:
        palette = ColorsPalette(
            {
                SupportedColor.MAP_OUTSIDE: (0, 0, 0, 0),
                SupportedColor.MAP_INSIDE: (0, 0, 0, 0),
                SupportedColor.SCAN: (0, 0, 0, 0),
                SupportedColor.UNKNOWN: (0, 0, 0, 0),
                SupportedColor.CARPETS: (0, 0, 0, 0),
                SupportedColor.MAP_WALL: (255, 255, 255, 255),
                SupportedColor.MAP_WALL_V2: (255, 255, 255, 255),
                SupportedColor.GREY_WALL: (255, 255, 255, 255),
            },
            {str(rid): (0, 0, 0, 0) for rid in range(1, 64)},
        )
        parser = RoborockMapDataParser(palette, Sizes(), [], ImageConfig(scale=1), [])
        unpacked = raw_bytes
        if unpacked[:2] == b"\x1f\x8b":
            unpacked = parser.unpack_map(unpacked)
        wall_parsed = parser.parse(unpacked)
        if wall_parsed.image and not wall_parsed.image.is_empty:
            dims = wall_parsed.image.dimensions
            img_left, img_top = int(dims.left), int(dims.top)
            img_w, img_h = int(dims.width), int(dims.height)
            rgba = np.array(wall_parsed.image.data.convert("RGBA"), dtype=np.uint8)
            wall_mask = rgba[:, :, 3] > 128
            walls = vectorize_wall_mask(wall_mask, ft_per_px)

    if map_data and getattr(map_data, "image", None) and not map_data.image.is_empty:
        dims = map_data.image.dimensions
        img_left = int(dims.left)
        img_top = int(dims.top)
        img_w = int(dims.width)
        img_h = int(dims.height)

    def mm_to_ft_xy(mm_x: float, mm_y: float) -> tuple[float, float]:
        px_x = (mm_x / MM_PER_PX_ROBOROCK) - img_left
        px_y = img_h - ((mm_y / MM_PER_PX_ROBOROCK) - img_top) - 1 if img_h > 0 else (mm_y / MM_PER_PX_ROBOROCK) - img_top
        return round(px_x * ft_per_px, 2), round(px_y * ft_per_px, 2)

    rooms: list[dict[str, Any]] = []
    if map_data and getattr(map_data, "rooms", None):
        for seg_id, room_obj in map_data.rooms.items():
            x0_ft, y0_ft = mm_to_ft_xy(room_obj.x0, room_obj.y0)
            x1_ft, y1_ft = mm_to_ft_xy(room_obj.x1, room_obj.y1)
            min_x, max_x = min(x0_ft, x1_ft), max(x0_ft, x1_ft)
            min_y, max_y = min(y0_ft, y1_ft), max(y0_ft, y1_ft)
            if max_x - min_x < 1.0 or max_y - min_y < 1.0:
                continue
            rname = room_names.get(int(seg_id)) or getattr(room_obj, "name", None) or f"Room {seg_id}"
            rooms.append(
                {
                    "id": f"roborock-f{floor}-s{seg_id}",
                    "label": rname,
                    "xFt": round(min_x, 2),
                    "yFt": round(min_y, 2),
                    "widthFt": round(max_x - min_x, 2),
                    "heightFt": round(max_y - min_y, 2),
                    "zone": "Main Floor" if floor == 1 else f"Floor {floor}",
                }
            )

    dock = None
    if map_data and getattr(map_data, "charger", None) is not None:
        dx, dy = mm_to_ft_xy(map_data.charger.x, map_data.charger.y)
        dock = {"xFt": dx, "yFt": dy, "label": "Roborock Dock"}

    image_b64 = base64.b64encode(rendered_png).decode("ascii") if rendered_png else None
    out_w_px, out_h_px = img_w, img_h
    out_ft_per_px = ft_per_px
    if rendered_png:
        with Image.open(io.BytesIO(rendered_png)) as pil_png:
            out_w_px, out_h_px = pil_png.size
            if img_w > 0 and out_w_px > 0:
                out_ft_per_px = round(ft_per_px * (float(img_w) / float(out_w_px)), 6)
        cleaned = _clean_roborock_from_png(
            rendered_png,
            walls,
            rooms,
            out_ft_per_px,
            dock,
            wall_height_ft=9.0 if floor == 1 else 8.5,
        )
        return {
            "floor": floor,
            "provider": "roborock",
            "mergeMode": "replace_vacuum",
            "label": map_name,
            **cleaned,
            "vacuumMeta": {
                "resolutionMmPerPx": MM_PER_PX_ROBOROCK,
                "nativeGridWidthPx": img_w,
                "nativeGridHeightPx": img_h,
                "roomCount": len(cleaned["rooms"]),
                "wallCount": len(cleaned["walls"]),
            },
        }

    return {
        "floor": floor,
        "provider": "roborock",
        "mergeMode": "replace_vacuum",
        "label": map_name,
        "ftPerPx": out_ft_per_px,
        "mapImageBase64": image_b64,
        "imageMeta": {
            "widthPx": out_w_px,
            "heightPx": out_h_px,
            "ftPerPx": out_ft_per_px,
            "offsetXFt": 0.0,
            "offsetYFt": 0.0,
        },
        "walls": walls,
        "rooms": rooms,
        "dock": dock,
        "vacuumMeta": {
            "resolutionMmPerPx": MM_PER_PX_ROBOROCK,
            "nativeGridWidthPx": img_w,
            "nativeGridHeightPx": img_h,
            "roomCount": len(rooms),
            "wallCount": len(walls),
        },
    }


async def _fetch_roborock_payload(args: argparse.Namespace) -> dict[str, Any]:
    from roborock.data.containers import UserData
    from roborock.devices.device_manager import UserParams, create_device_manager
    from roborock.web_api import RoborockApiClient

    cache = {} if args.reset_auth else read_secret_json(ROBOROCK_CACHE)
    email = args.email or os.environ.get("ROBOROCK_EMAIL") or cache.get("email")
    password = os.environ.get("ROBOROCK_PASSWORD")
    user_data_dict = cache.get("user_data")
    base_url = cache.get("base_url")

    if not user_data_dict or not email:
        if not email:
            email = input("Roborock account email: ").strip()
        if not email:
            raise RuntimeError("Roborock email is required.")
        client = RoborockApiClient(username=email)
        if password:
            print(f"Attempting password login to Roborock Cloud as {email} ...")
            try:
                user_data = await client.pass_login(password)
            except Exception as exc:
                raise RuntimeError(
                    f"Roborock US cloud rejected password login ({type(exc).__name__}: {exc}). "
                    f"Roborock disabled /api/v1/login on US servers and requires interactive 6-digit email verification code: "
                    f"run `./scripts/import-vacuum-maps.py roborock --floor {args.floor} --email {email} --reset-auth` in your terminal."
                ) from exc
        else:
            print(f"Requesting 6-digit login code for {email} ...")
            used_v4 = True
            try:
                await client.request_code_v4()
            except Exception:
                used_v4 = False
                await client.request_code()
            code = input("Enter 6-digit Roborock verification code from email: ").strip()
            if used_v4:
                user_data = await client.code_login_v4(code)
            else:
                user_data = await client.code_login(code)
        raw_base_url = getattr(client, "base_url", None)
        if inspect.isawaitable(raw_base_url):
            base_url = await raw_base_url
        else:
            base_url = raw_base_url
        base_url = str(base_url) if base_url else None
        write_secret_json(
            ROBOROCK_CACHE,
            {
                "email": email,
                "base_url": base_url,
                "user_data": user_data.as_dict(),
                "saved_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            },
        )
        print(f"Saved session tokens to {ROBOROCK_CACHE} (mode 0600).")
    else:
        user_data = UserData.from_dict(user_data_dict)
        if user_data is None:
            raise RuntimeError("Cached Roborock session could not be decoded; rerun with --reset-auth")

    dm = await create_device_manager(UserParams(username=email, user_data=user_data, base_url=base_url))
    try:
        devices = await dm.get_devices()
        if not devices:
            raise RuntimeError("No Roborock vacuums found on this account.")
        dev = devices[0]
        if len(devices) > 1:
            print("Available Roborock devices:")
            for idx, d in enumerate(devices):
                print(f"  [{idx}] {getattr(d, 'name', 'Roborock')} (duid={getattr(d, 'duid', '')})")
            if sys.stdin.isatty():
                choice = input(f"Select device index [0-{len(devices)-1}] (default 0): ").strip()
                if choice:
                    dev = devices[int(choice)]
            else:
                print("Non-interactive stdin; auto-selecting device [0].")

        v1 = getattr(dev, "v1_properties", None)
        if v1 is None or getattr(v1, "home", None) is None:
            raise RuntimeError("Selected Roborock device does not expose v1 HomeTrait map data.")
        home = v1.home
        try:
            await home.discover_home()
        except Exception as exc:
            print(f"[warn] discover_home fell back to current map refresh ({exc})")
            await home.refresh()

        map_infos = home.home_map_info or {}
        map_contents = home.home_map_content or {}
        if not map_contents:
            raise RuntimeError("No Roborock map data returned (check vacuum is online and has a saved map).")

        flags = list(map_contents.keys())
        chosen_flag = flags[0]
        if args.map_name:
            needle = args.map_name.lower()
            for mf in flags:
                nm = (getattr(map_infos.get(mf), "name", None) or "").lower()
                if needle in nm:
                    chosen_flag = mf
                    break
        elif len(flags) > 1:
            print("Available Roborock maps:")
            for idx, mf in enumerate(flags):
                mi = map_infos.get(mf)
                nm = getattr(mi, "name", None) or f"Map {mf}"
                rc = len(getattr(mi, "rooms", []) or [])
                print(f"  [{idx}] flag={mf} name={nm!r} rooms={rc}")
            if sys.stdin.isatty():
                choice = input(f"Select map index for floor {args.floor} [0-{len(flags)-1}] (default 0): ").strip()
                if choice:
                    chosen_flag = flags[int(choice)]
            else:
                print(f"Non-interactive stdin; auto-selecting map [0] (flag={chosen_flag}).")

        mi = map_infos.get(chosen_flag)
        mc = map_contents[chosen_flag]
        map_name = getattr(mi, "name", None) or f"Roborock Floor {args.floor}"
        room_names: dict[int, str] = {}
        for r in getattr(mi, "rooms", []) or []:
            if getattr(r, "segment_id", None) is not None and getattr(r, "name", None):
                room_names[int(r.segment_id)] = str(r.name)

        return _roborock_payload_from_content(
            floor=args.floor,
            map_name=map_name,
            raw_bytes=mc.raw_api_response,
            rendered_png=mc.image_content,
            map_data=mc.map_data,
            room_names=room_names,
        )
    finally:
        close_fn = getattr(dm, "close", None)
        if callable(close_fn):
            await close_fn()


def aws_sigv4_headers(
    method: str,
    url: str,
    access_key: str,
    secret_key: str,
    session_token: str,
    region: str = "us-east-1",
    service: str = "execute-api",
    body: bytes = b"",
    now: datetime.datetime | None = None,
) -> dict[str, str]:
    """Generate AWS Signature Version 4 headers using Python stdlib hmac/hashlib."""
    parsed = urllib.parse.urlsplit(url)
    host = parsed.netloc
    canonical_uri = parsed.path or "/"
    qs_pairs = sorted(urllib.parse.parse_qsl(parsed.query, keep_blank_values=True))
    canonical_qs = "&".join(
        f"{urllib.parse.quote(k, safe='~')}={urllib.parse.quote(v, safe='~')}" for k, v in qs_pairs
    )
    dt = now or datetime.datetime.now(datetime.timezone.utc)
    amz_date = dt.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = dt.strftime("%Y%m%d")
    payload_hash = hashlib.sha256(body).hexdigest()

    headers_map = {
        "host": host,
        "x-amz-date": amz_date,
        "x-amz-security-token": session_token,
    }
    signed_keys = sorted(headers_map.keys())
    canonical_headers = "".join(f"{k}:{headers_map[k].strip()}\n" for k in signed_keys)
    signed_headers = ";".join(signed_keys)
    canonical_req = "\n".join(
        [method.upper(), canonical_uri, canonical_qs, canonical_headers, signed_headers, payload_hash]
    )
    scope = f"{date_stamp}/{region}/{service}/aws4_request"
    string_to_sign = "\n".join(
        ["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(canonical_req.encode("utf-8")).hexdigest()]
    )

    def _sign(key: bytes, msg: str) -> bytes:
        return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()

    k_date = _sign(("AWS4" + secret_key).encode("utf-8"), date_stamp)
    k_region = _sign(k_date, region)
    k_service = _sign(k_region, service)
    k_signing = _sign(k_service, "aws4_request")
    signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    auth = (
        f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )
    return {
        "Authorization": auth,
        "x-amz-date": amz_date,
        "x-amz-security-token": session_token,
    }


def _extract_pmap_xy(pt: Any, point_lookup: dict[Any, tuple[float, float]], scale_to_ft: float) -> tuple[float, float] | None:
    if isinstance(pt, dict):
        if "x" in pt and "y" in pt:
            return float(pt["x"]) * scale_to_ft, float(pt["y"]) * scale_to_ft
        coords = pt.get("coordinates")
        if isinstance(coords, (list, tuple)) and len(coords) >= 2:
            return float(coords[0]) * scale_to_ft, float(coords[1]) * scale_to_ft
        pid = pt.get("id") or pt.get("point_id")
        if pid is not None and pid in point_lookup:
            return point_lookup[pid]
    elif isinstance(pt, (list, tuple)) and len(pt) >= 2 and isinstance(pt[0], (int, float)):
        return float(pt[0]) * scale_to_ft, float(pt[1]) * scale_to_ft
    elif pt in point_lookup:
        return point_lookup[pt]
    return None


def _render_irobot_underlay_png(
    parsed_regions: list[tuple[str, str, list[tuple[float, float]]]],
    wall_segments: list[tuple[float, float, float, float]],
    door_segments: list[tuple[float, float, float, float]],
    dock_xy: tuple[float, float] | None,
    min_x: float,
    min_y: float,
    max_x: float,
    max_y: float,
    px_per_ft: float = 12.0,
) -> tuple[str | None, dict[str, Any] | None]:
    """Render a crisp transparent architectural underlay PNG matching iRobot UMF geometry."""
    w_ft = max(8.0, max_x - min_x)
    h_ft = max(8.0, max_y - min_y)
    w_px = max(64, int(round(w_ft * px_per_ft)))
    h_px = max(64, int(round(h_ft * px_per_ft)))
    img = Image.new("RGBA", (w_px, h_px), (15, 23, 42, 0))
    draw = ImageDraw.Draw(img, "RGBA")

    def to_px(x_ft: float, y_ft: float) -> tuple[int, int]:
        return int(round((x_ft - min_x) * px_per_ft)), int(round((y_ft - min_y) * px_per_ft))

    palette = [
        (56, 189, 248, 55),
        (52, 211, 153, 55),
        (167, 139, 250, 55),
        (251, 191, 36, 50),
        (244, 114, 182, 50),
        (96, 165, 250, 55),
    ]
    for idx, (_rid, _rname, rpts) in enumerate(parsed_regions):
        if len(rpts) >= 3:
            poly_px = [to_px(px, py) for px, py in rpts]
            draw.polygon(poly_px, fill=palette[idx % len(palette)])
    for x1, y1, x2, y2 in wall_segments:
        draw.line([to_px(x1, y1), to_px(x2, y2)], fill=(226, 232, 240, 235), width=max(2, int(round(px_per_ft * 0.35))))
    for x1, y1, x2, y2 in door_segments:
        draw.line([to_px(x1, y1), to_px(x2, y2)], fill=(251, 191, 36, 255), width=max(2, int(round(px_per_ft * 0.3))))
    if dock_xy is not None:
        dx, dy = to_px(dock_xy[0], dock_xy[1])
        r = max(4, int(round(px_per_ft * 0.6)))
        draw.ellipse((dx - r, dy - r, dx + r, dy + r), fill=(34, 197, 94, 240), outline=(255, 255, 255, 255))

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii"), {
        "widthPx": w_px,
        "heightPx": h_px,
        "ftPerPx": round(1.0 / px_per_ft, 6),
        "offsetXFt": 0.0,
        "offsetYFt": 0.0,
    }


def _irobot_pmap_to_payload(
    pmap: dict[str, Any],
    floor: int,
    *,
    ft_per_px: float = 0.25,
) -> dict[str, Any]:
    """Convert an iRobot .pmap or UMF JSON document into Home Hub /api/bim/import-vacuum payload."""
    is_umf = isinstance(pmap.get("maps"), list) and bool(pmap["maps"])
    if is_umf:
        map_obj = pmap["maps"][0]
        active_details = {}
    else:
        active_details = pmap.get("active_pmapv_details") or {}
        map_obj = active_details.get("map") or pmap.get("map") or pmap

    map_header = map_obj.get("map_header") or active_details.get("map_header") or {}
    # UMF points2d are already in meters; flip Y in UMF mode so +Y points south matching BIM coordinates
    scale_x = 3.28084
    scale_y = -3.28084 if is_umf else 3.28084

    map_name = str(
        pmap.get("name")
        or map_header.get("name")
        or active_details.get("pmapv_name")
        or f"iRobot Floor {floor}"
    )
    rooms: list[dict[str, Any]] = []
    walls: list[dict[str, Any]] = []
    openings: list[dict[str, Any]] = []
    dock = None

    point_lookup: dict[Any, tuple[float, float]] = {}
    for p_idx, pt in enumerate(map_obj.get("points2d") or []):
        if isinstance(pt, dict):
            coords = pt.get("coordinates")
            if isinstance(coords, (list, tuple)) and len(coords) >= 2:
                xy = (float(coords[0]) * scale_x, float(coords[1]) * scale_y)
                point_lookup[p_idx] = xy
                if pt.get("id") is not None:
                    point_lookup[str(pt["id"])] = xy
            elif "x" in pt and "y" in pt:
                xy = (float(pt["x"]) * scale_x, float(pt["y"]) * scale_y)
                point_lookup[p_idx] = xy
                if pt.get("id") is not None:
                    point_lookup[str(pt["id"])] = xy

    pose_lookup: dict[str, tuple[float, float]] = {}
    for ps in map_obj.get("poses2d") or []:
        if isinstance(ps, dict):
            coords = ps.get("coordinates")
            if isinstance(coords, (list, tuple)) and len(coords) >= 2 and ps.get("id") is not None:
                pose_lookup[str(ps["id"])] = (float(coords[0]) * scale_x, float(coords[1]) * scale_y)

    def _pt_from(ref: Any) -> tuple[float, float] | None:
        if isinstance(ref, dict):
            if "x" in ref and "y" in ref:
                return float(ref["x"]) * scale_x, float(ref["y"]) * scale_y
            coords = ref.get("coordinates")
            if isinstance(coords, (list, tuple)) and len(coords) >= 2:
                return float(coords[0]) * scale_x, float(coords[1]) * scale_y
            pid = ref.get("id") or ref.get("point_id")
            if pid is not None and str(pid) in point_lookup:
                return point_lookup[str(pid)]
        elif isinstance(ref, (list, tuple)) and len(ref) >= 2 and isinstance(ref[0], (int, float)):
            return float(ref[0]) * scale_x, float(ref[1]) * scale_y
        elif str(ref) in point_lookup:
            return point_lookup[str(ref)]
        elif ref in point_lookup:
            return point_lookup[ref]
        return None

    # Parse doors first so polygon boundary walls do not close across doorway segments
    door_edge_keys: set[tuple[str, str]] = set()
    raw_doors: list[tuple[float, float, float, float]] = []
    for d in map_obj.get("doors") or pmap.get("doors") or []:
        if not isinstance(d, dict):
            continue
        if all(k in d for k in ("x1", "y1", "x2", "y2")):
            raw_doors.append(
                (float(d["x1"]) * scale_x, float(d["y1"]) * scale_y, float(d["x2"]) * scale_x, float(d["y2"]) * scale_y)
            )
        elif isinstance(d.get("geometry"), dict):
            ids = d["geometry"].get("ids") or []
            if len(ids) >= 2:
                for k in range(len(ids) - 1):
                    a_id, b_id = str(ids[k]), str(ids[k + 1])
                    door_edge_keys.add((min(a_id, b_id), max(a_id, b_id)))
                p1, p2 = _pt_from(ids[0]), _pt_from(ids[-1])
                if p1 and p2:
                    raw_doors.append((p1[0], p1[1], p2[0], p2[1]))

    raw_regions = (
        map_obj.get("regions")
        or map_obj.get("rooms")
        or pmap.get("regions")
        or pmap.get("rooms")
        or []
    )
    pts_all: list[tuple[float, float]] = []
    parsed_regions: list[tuple[str, str, list[tuple[float, float]], list[str]]] = []

    for idx, reg in enumerate(raw_regions):
        if not isinstance(reg, dict):
            continue
        rid = str(reg.get("id") or f"irobot-f{floor}-r{idx + 1}")
        rtype = str(reg.get("region_type") or "").replace("_", " ").strip()
        raw_rname = str(reg.get("name") or reg.get("region_name") or "").strip()
        if raw_rname:
            rname = raw_rname
        elif rtype and rtype.lower() != "unspecified":
            rname = rtype.title()
        else:
            rname = f"Zone {rid}"

        poly_refs: list[Any] = reg.get("polygon") or reg.get("coordinates") or reg.get("points") or []
        geom = reg.get("geometry")
        if isinstance(geom, dict):
            ids_ring = geom.get("ids") or []
            if isinstance(ids_ring, list) and ids_ring and isinstance(ids_ring[0], list):
                poly_refs = ids_ring[0]
            elif isinstance(ids_ring, list) and ids_ring:
                poly_refs = ids_ring
            else:
                coords_ring = geom.get("coordinates") or geom.get("points") or []
                if isinstance(coords_ring, list) and coords_ring and isinstance(coords_ring[0], list) and isinstance(coords_ring[0][0], (list, tuple)):
                    coords_ring = coords_ring[0]
                if coords_ring:
                    poly_refs = coords_ring
        elif isinstance(geom, list) and not poly_refs:
            poly_refs = geom

        rpts: list[tuple[float, float]] = []
        rids: list[str] = []
        for p in poly_refs:
            xy = _pt_from(p)
            if xy is not None:
                rpts.append(xy)
                rids.append(str(p) if isinstance(p, (str, int)) else "")
        if len(rpts) >= 4:
            # Despike extreme <32 deg laser spikes from both polygons and derived wall edges
            cleaned_pts: list[tuple[float, float]] = []
            cleaned_ids: list[str] = []
            ring = list(zip(rpts, rids))
            if len(ring) > 3 and math.hypot(ring[0][0][0] - ring[-1][0][0], ring[0][0][1] - ring[-1][0][1]) < 0.05:
                ring = ring[:-1]
            changed = True
            while changed and len(ring) > 3:
                changed = False
                n = len(ring)
                for i in range(n):
                    p_prev = ring[(i - 1) % n][0]
                    p_cur = ring[i][0]
                    p_next = ring[(i + 1) % n][0]
                    v1 = (p_prev[0] - p_cur[0], p_prev[1] - p_cur[1])
                    v2 = (p_next[0] - p_cur[0], p_next[1] - p_cur[1])
                    l1, l2 = math.hypot(*v1), math.hypot(*v2)
                    base = math.hypot(p_next[0] - p_prev[0], p_next[1] - p_prev[1])
                    if l1 > 2.5 and l2 > 2.5 and base < 3.0:
                        cos_a = max(-1.0, min(1.0, (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2)))
                        if math.degrees(math.acos(cos_a)) < 34.0:
                            ring.pop(i)
                            changed = True
                            break
            cleaned_pts = [x[0] for x in ring]
            cleaned_ids = [x[1] for x in ring]
            rpts, rids = cleaned_pts, cleaned_ids
        if len(rpts) >= 2:
            pts_all.extend(rpts)
            parsed_regions.append((rid, rname, rpts, rids))

    raw_walls = (
        map_obj.get("walls")
        or map_obj.get("segments")
        or pmap.get("walls")
        or pmap.get("segments")
        or []
    )
    parsed_walls: list[tuple[float, float, float, float]] = []
    seen_edges: set[tuple[str, str]] = set()
    for w in raw_walls:
        if isinstance(w, dict) and all(k in w for k in ("x1", "y1", "x2", "y2")):
            p1 = (float(w["x1"]) * scale_x, float(w["y1"]) * scale_y)
            p2 = (float(w["x2"]) * scale_x, float(w["y2"]) * scale_y)
            pts_all.extend([p1, p2])
            parsed_walls.append((p1[0], p1[1], p2[0], p2[1]))

    if not parsed_walls:
        for _rid, _rname, rpts, rids in parsed_regions:
            if len(rpts) < 3:
                continue
            for i in range(len(rpts) - 1):
                a = rpts[i]
                b = rpts[i + 1]
                aid = rids[i] if i < len(rids) else ""
                bid = rids[i + 1] if i + 1 < len(rids) else ""
                if aid and bid:
                    ekey = (min(aid, bid), max(aid, bid))
                    if ekey in door_edge_keys or ekey in seen_edges:
                        continue
                    seen_edges.add(ekey)
                if math.hypot(b[0] - a[0], b[1] - a[1]) >= 0.4:
                    parsed_walls.append((a[0], a[1], b[0], b[1]))
            # Handle unclosed polygons where last point != first point
            if math.hypot(rpts[-1][0] - rpts[0][0], rpts[-1][1] - rpts[0][1]) > 0.05:
                aid, bid = rids[-1], rids[0]
                ekey = (min(aid, bid), max(aid, bid)) if (aid and bid) else None
                if not (ekey and (ekey in door_edge_keys or ekey in seen_edges)):
                    if ekey:
                        seen_edges.add(ekey)
                    if math.hypot(rpts[-1][0] - rpts[0][0], rpts[-1][1] - rpts[0][1]) >= 0.4:
                        parsed_walls.append((rpts[-1][0], rpts[-1][1], rpts[0][0], rpts[0][1]))

    # Add exterior border segments not already present on region edges
    for br in map_obj.get("borders") or []:
        if not isinstance(br, dict) or not isinstance(br.get("geometry"), dict):
            continue
        ids_ring = br["geometry"].get("ids") or []
        if ids_ring and isinstance(ids_ring[0], list):
            ids_ring = ids_ring[0]
        for i in range(len(ids_ring) - 1):
            aid, bid = str(ids_ring[i]), str(ids_ring[i + 1])
            ekey = (min(aid, bid), max(aid, bid))
            if ekey in door_edge_keys or ekey in seen_edges:
                continue
            pa, pb = _pt_from(aid), _pt_from(bid)
            if pa and pb and math.hypot(pb[0] - pa[0], pb[1] - pa[1]) >= 0.5:
                seen_edges.add(ekey)
                parsed_walls.append((pa[0], pa[1], pb[0], pb[1]))
                pts_all.extend([pa, pb])

    for d_seg in raw_doors:
        pts_all.extend([(d_seg[0], d_seg[1]), (d_seg[2], d_seg[3])])

    min_x = min((p[0] for p in pts_all), default=0.0)
    min_y = min((p[1] for p in pts_all), default=0.0)
    max_x = max((p[0] for p in pts_all), default=0.0)
    max_y = max((p[1] for p in pts_all), default=0.0)

    shifted_regions: list[tuple[str, str, list[tuple[float, float]]]] = []
    for rid, rname, rpts, _rids in parsed_regions:
        sr_raw = [(p[0] - min_x, p[1] - min_y) for p in rpts]
        sr_clean = _despike_polygon(sr_raw)
        poly = _simplify_polygon(sr_clean, eps=0.3)
        sr_tuples = [(p[0], p[1]) for p in poly] if len(poly) >= 3 else sr_clean
        shifted_regions.append((rid, rname, sr_tuples))
        xs = [p[0] for p in sr_tuples]
        ys = [p[1] for p in sr_tuples]
        rx0, rx1 = min(xs), max(xs)
        ry0, ry1 = min(ys), max(ys)
        if rx1 - rx0 >= 0.5 and ry1 - ry0 >= 0.5:
            area = 0.0
            for k in range(len(sr_tuples)):
                ax, ay = sr_tuples[k]
                bx, by = sr_tuples[(k + 1) % len(sr_tuples)]
                area += ax * by - bx * ay
            rooms.append(
                {
                    "id": rid,
                    "label": rname,
                    "xFt": round(rx0, 2),
                    "yFt": round(ry0, 2),
                    "widthFt": round(rx1 - rx0, 2),
                    "heightFt": round(ry1 - ry0, 2),
                    "areaSqFt": round(abs(area) / 2.0, 1),
                    "polygon": [[round(px, 2), round(py, 2)] for px, py in sr_tuples],
                    "zone": f"Floor {floor}",
                }
            )

    shifted_raw_walls: list[tuple[float, float, float, float]] = [
        (x1 - min_x, y1 - min_y, x2 - min_x, y2 - min_y)
        for x1, y1, x2, y2 in parsed_walls
    ]
    shifted_walls = _merge_cardinal_segments(shifted_raw_walls, perp_tol=0.35, gap_tol=0.45, min_len=0.8)
    for sx1, sy1, sx2, sy2 in shifted_walls:
        walls.append(
            {
                "x1Ft": round(sx1, 2),
                "y1Ft": round(sy1, 2),
                "x2Ft": round(sx2, 2),
                "y2Ft": round(sy2, 2),
                "thicknessIn": 5.4,
                "heightFt": 9.0 if floor == 1 else 8.5,
            }
        )

    shifted_doors: list[tuple[float, float, float, float]] = []
    for dx1, dy1, dx2, dy2 in raw_doors:
        sdx1, sdy1, sdx2, sdy2 = dx1 - min_x, dy1 - min_y, dx2 - min_x, dy2 - min_y
        cx_d = (sdx1 + sdx2) / 2.0
        cy_d = (sdy1 + sdy2) / 2.0
        if any(math.hypot(cx_d - o["xFt"], cy_d - o["yFt"]) < 1.9 for o in openings):
            continue
        shifted_doors.append((sdx1, sdy1, sdx2, sdy2))
        ang_deg = round(math.degrees(math.atan2(sdy2 - sdy1, sdx2 - sdx1)), 1)
        openings.append(
            {
                "kind": "door",
                "x1Ft": round(sdx1, 2),
                "y1Ft": round(sdy1, 2),
                "x2Ft": round(sdx2, 2),
                "y2Ft": round(sdy2, 2),
                "xFt": round(cx_d, 2),
                "yFt": round(cy_d, 2),
                "angleDeg": ang_deg,
                "widthFt": round(max(2.3, math.hypot(sdx2 - sdx1, sdy2 - sdy1)), 2),
            }
        )

    dock_xy: tuple[float, float] | None = None
    raw_dock = map_obj.get("dock") or pmap.get("dock") or pmap.get("homeBase")
    if isinstance(raw_dock, dict):
        dxy = _pt_from(raw_dock)
        if dxy is not None:
            dock_xy = (dxy[0] - min_x, dxy[1] - min_y)
    if dock_xy is None:
        tposes = map_obj.get("typed_poses") or {}
        for pose_grp in ("dock_poses", "start_pose", "end_pose"):
            ids_list = ((tposes.get(pose_grp) or {}).get("geometry") or {}).get("ids") or []
            if ids_list and str(ids_list[0]) in pose_lookup:
                dxy = pose_lookup[str(ids_list[0])]
                dock_xy = (dxy[0] - min_x, dxy[1] - min_y)
                break
    if dock_xy is not None:
        dock = {
            "xFt": round(dock_xy[0], 2),
            "yFt": round(dock_xy[1], 2),
            "label": "Roomba Dock",
        }

    img_b64 = None
    img_meta = None
    if is_umf and (shifted_walls or shifted_regions):
        img_b64, img_meta = _render_irobot_underlay_png(
            shifted_regions,
            shifted_walls,
            shifted_doors,
            dock_xy,
            0.0,
            0.0,
            max_x - min_x,
            max_y - min_y,
        )

    out_ft_per_px = img_meta["ftPerPx"] if img_meta else ft_per_px
    return {
        "floor": floor,
        "provider": "irobot",
        "mergeMode": "replace_vacuum",
        "label": map_name,
        "ftPerPx": out_ft_per_px,
        "mapImageBase64": img_b64,
        "imageMeta": img_meta,
        "boundsFt": {
            "minXFt": 0.0,
            "minYFt": 0.0,
            "maxXFt": round(max(1.0, max_x - min_x), 2),
            "maxYFt": round(max(1.0, max_y - min_y), 2),
        },
        "walls": walls,
        "rooms": rooms,
        "openings": openings,
        "dock": dock,
        "vacuumMeta": {
            "pmapId": map_header.get("id") or pmap.get("pmap_id") or pmap.get("id") or "",
            "roomCount": len(rooms),
            "wallCount": len(walls),
            "doorCount": len(openings),
        },
    }


def _fetch_irobot_payload(args: argparse.Namespace) -> dict[str, Any]:
    if args.from_json:
        pmap_doc = json.loads(Path(args.from_json).read_text(encoding="utf-8"))
        if isinstance(pmap_doc, dict) and isinstance(pmap_doc.get("pmaps"), list):
            pmap_doc = pmap_doc["pmaps"]
        if isinstance(pmap_doc, list):
            pmap_doc = pmap_doc[0]
        return _irobot_pmap_to_payload(pmap_doc, args.floor)

    cache = {} if args.reset_auth else read_secret_json(IROBOT_CACHE)
    email = args.email or os.environ.get("IROBOT_EMAIL") or cache.get("email") or input("iRobot account email: ").strip()
    if not email:
        raise RuntimeError("iRobot email is required.")
    password = os.environ.get("IROBOT_PASSWORD") or getpass.getpass("iRobot account password (hidden): ")

    disc_url = "https://disc-prod.iot.irobotapi.com/v1/discover/endpoints?country_code=US"
    disc = requests.get(disc_url, timeout=20).json()
    gigya_key = (disc.get("gigya") or {}).get("api_key")
    gigya_dc = (disc.get("gigya") or {}).get("datacenter_domain", "us1.gigya.com")
    deployments = disc.get("deployments") or {}
    cur_dep_key = disc.get("current_deployment") or "v007"
    cur_dep = deployments.get(cur_dep_key) or next(iter(deployments.values()), {})
    unauth_base = cur_dep.get("httpBase")
    auth_base = cur_dep.get("httpBaseAuth") or unauth_base
    aws_region = cur_dep.get("awsRegion") or "us-east-1"
    if not gigya_key or not unauth_base:
        raise RuntimeError("iRobot discovery did not return Gigya API key or deployment httpBase.")

    gigya_resp = requests.post(
        f"https://accounts.{gigya_dc}/accounts.login",
        data={
            "apiKey": gigya_key,
            "loginID": email,
            "password": password,
            "format": "json",
            "targetEnv": "mobile",
        },
        timeout=20,
    ).json()
    uid = gigya_resp.get("UID")
    uid_sig = gigya_resp.get("UIDSignature")
    sig_ts = gigya_resp.get("signatureTimestamp")
    if not uid or not uid_sig:
        err_msg = gigya_resp.get("errorMessage") or gigya_resp.get("errorDetails") or "Gigya login rejected (2FA/SSO accounts must use screenshot import)."
        raise RuntimeError(
            f"iRobot Gigya login failed: {err_msg}\n"
            f"Tip: Take a screenshot of Floor {args.floor} in the iRobot app and import it cleanly via:\n"
            f"  ./scripts/import-vacuum-maps.py image ~/path/to/floor{args.floor}.png --floor {args.floor} --width-ft 40 --provider irobot"
        )

    app_id = os.environ.get("IROBOT_APP_ID") or f"ANDROID-{uuid.uuid4().hex.upper()}"
    auth_resp = requests.post(
        f"{unauth_base.rstrip('/')}/v2/login",
        json={"app_id": app_id, "assume_robot_ownership": 0, "gigya": {"signature": uid_sig, "timestamp": sig_ts, "uid": uid}},
        timeout=20,
    ).json()
    creds = auth_resp.get("credentials") or {}
    robots = auth_resp.get("robots") or {}
    if not creds.get("AccessKeyId") or not robots:
        raise RuntimeError(
            "iRobot cloud did not return AWS STS credentials or robots. Use screenshot import via `./scripts/import-vacuum-maps.py image <file> --floor 2 --width-ft 40 --provider irobot`."
        )

    write_secret_json(IROBOT_CACHE, {"email": email, "robot_ids": list(robots.keys()), "saved_at": datetime.datetime.now(datetime.timezone.utc).isoformat()})
    robot_items = list(robots.items())
    blid = robot_items[0][0]
    if len(robot_items) > 1:
        print("Available Roomba robots:")
        for idx, (rb, rmeta) in enumerate(robot_items):
            print(f"  [{idx}] {rmeta.get('name', 'Roomba')} (blid={rb})")
        if sys.stdin.isatty():
            choice = input(f"Select robot [0-{len(robot_items)-1}] (default 0): ").strip()
            if choice:
                blid = robot_items[int(choice)][0]
        else:
            print("Non-interactive stdin; auto-selecting robot [0].")

    robot_meta = robots.get(blid) or {}
    robot_dep = deployments.get(robot_meta.get("svcDeplId") or "") or {}
    robot_auth_base = robot_dep.get("httpBaseAuth") or auth_base or unauth_base
    robot_region = robot_dep.get("awsRegion") or auth_resp.get("iotRegion") or aws_region

    pmaps_url = f"{robot_auth_base.rstrip('/')}/v1/{blid}/pmaps?activeDetails=1"
    sig_headers = aws_sigv4_headers(
        "GET",
        pmaps_url,
        creds["AccessKeyId"],
        creds["SecretKey"],
        creds["SessionToken"],
        region=robot_region,
    )
    pmap_res = requests.get(pmaps_url, headers=sig_headers, timeout=25)
    if pmap_res.status_code != 200:
        raise RuntimeError(f"iRobot pmaps API returned HTTP {pmap_res.status_code}: {pmap_res.text[:240]}")
    pmaps = pmap_res.json()
    if not pmaps:
        raise RuntimeError("No iRobot persistent maps (.pmap) found on this robot.")

    IMPORT_BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    write_secret_json(IMPORT_BACKUP_DIR / "irobot-raw-pmaps.json", pmaps if isinstance(pmaps, dict) else {"pmaps": pmaps})

    def _pmap_score(pm: dict[str, Any]) -> tuple[int, int]:
        act = pm.get("active_pmapv_details") or {}
        regs = len(act.get("regions") or [])
        lrn = int((act.get("map_header") or {}).get("learning_percentage") or 0)
        return (regs, lrn)

    pmaps_sorted = sorted(pmaps, key=_pmap_score, reverse=True)
    chosen = pmaps_sorted[0]
    if len(pmaps_sorted) > 1:
        print("Available iRobot persistent maps:")
        for idx, pm in enumerate(pmaps_sorted):
            act = pm.get("active_pmapv_details") or {}
            hdr = act.get("map_header") or {}
            nm = pm.get("name") or hdr.get("name") or "Unnamed"
            rc = len(act.get("regions") or [])
            lrn = hdr.get("learning_percentage", 0)
            print(f"  [{idx}] {nm!r} (id={pm.get('pmap_id', '')}, regions={rc}, learned={lrn}%)")
        if sys.stdin.isatty():
            choice = input(f"Select map [0-{len(pmaps_sorted)-1}] (default 0): ").strip()
            if choice:
                chosen = pmaps_sorted[int(choice)]
        else:
            print("Non-interactive stdin; auto-selecting best map [0].")

    pmap_id = chosen.get("pmap_id")
    pmapv_id = chosen.get("active_pmapv_id") or chosen.get("robot_pmapv_id")
    if pmap_id and pmapv_id:
        umf_url = f"{robot_auth_base.rstrip('/')}/v1/{blid}/pmaps/{pmap_id}/versions/{pmapv_id}/umf"
        umf_hdrs = aws_sigv4_headers(
            "GET",
            umf_url,
            creds["AccessKeyId"],
            creds["SecretKey"],
            creds["SessionToken"],
            region=robot_region,
        )
        umf_res = requests.get(umf_url, headers=umf_hdrs, timeout=25)
        if umf_res.status_code == 200:
            umf_doc = umf_res.json()
            write_secret_json(IMPORT_BACKUP_DIR / f"irobot-umf-floor-{args.floor}.json", umf_doc)
            return _irobot_pmap_to_payload(umf_doc, args.floor)
    return _irobot_pmap_to_payload(chosen, args.floor)


def _reprocess_local_payload(floor: int) -> dict[str, Any]:
    """Rebuild cleaned Roborock (F1) or iRobot (F2) payload from local ~/.cluster/vacuum-imports/ cache."""
    if floor == 1:
        rr_file = IMPORT_BACKUP_DIR / "roborock-floor-1.json"
        if not rr_file.exists():
            raise RuntimeError(f"Missing cached Roborock payload: {rr_file}")
        raw = json.loads(rr_file.read_text(encoding="utf-8"))
        b64 = raw.get("mapImageBase64")
        if not b64:
            raise RuntimeError(f"{rr_file} does not contain mapImageBase64")
        ft_per_px = float((raw.get("imageMeta") or {}).get("ftPerPx") or raw.get("ftPerPx") or ROBOROCK_FT_PER_PX)
        cleaned = _clean_roborock_from_png(
            base64.b64decode(b64),
            raw.get("walls") or [],
            raw.get("rooms") or [],
            ft_per_px,
            raw.get("dock"),
            wall_height_ft=9.0,
        )
        return {
            "floor": 1,
            "provider": "roborock",
            "mergeMode": "replace_vacuum",
            "label": raw.get("label") or "Roborock Floor 1",
            **cleaned,
            "vacuumMeta": {
                **(raw.get("vacuumMeta") or {}),
                "roomCount": len(cleaned["rooms"]),
                "wallCount": len(cleaned["walls"]),
            },
        }
    if floor == 2:
        umf_file = IMPORT_BACKUP_DIR / "irobot-upstairs-umf.json"
        if umf_file.exists():
            umf_doc = json.loads(umf_file.read_text(encoding="utf-8"))
            return _irobot_pmap_to_payload(umf_doc, floor=2)
        ir_file = IMPORT_BACKUP_DIR / "irobot-floor-2.json"
        if ir_file.exists():
            return json.loads(ir_file.read_text(encoding="utf-8"))
        raise RuntimeError(f"Missing cached iRobot map in {IMPORT_BACKUP_DIR}")
    raise RuntimeError(f"Unsupported local floor {floor}; use 1 or 2")


def _resolve_hub_target(cli_url: str | None) -> tuple[str, str | None]:
    """Resolve Home Hub base URL and optional cluster auth header."""
    if cli_url:
        return cli_url.rstrip("/"), None

    env_url = os.environ.get("HOME_HUB_URL")
    if env_url:
        return env_url.rstrip("/"), None

    # Prefer active cluster HA VIP if reachable on LAN
    for cand_url in ("http://pocket-cloud.local:8080/home-hub", "http://127.0.0.1:3100/home-hub"):
        try:
            with urllib.request.urlopen(f"{cand_url}/api/health", timeout=2) as r:
                if r.status == 200:
                    return cand_url, None
        except Exception:
            pass

    # Fallback: read active online Android web nodes from inventory/nodes.json
    nodes_file = REPO_ROOT / "inventory" / "nodes.json"
    app_port = 3100
    if nodes_file.exists():
        try:
            inv = json.loads(nodes_file.read_text(encoding="utf-8"))
            raw_nodes = inv.get("nodes") or []
            nodes_list = list(raw_nodes.values()) if isinstance(raw_nodes, dict) else list(raw_nodes)
            for n in nodes_list:
                if not isinstance(n, dict):
                    continue
                nid = str(n.get("id") or n.get("nodeId") or "")
                ip = n.get("lanIp")
                if nid.startswith("android-") and ip and ip != "unknown":
                    cand_url = f"http://{ip}:{app_port}/home-hub"
                    try:
                        with urllib.request.urlopen(f"{cand_url}/api/health", timeout=2) as r:
                            if r.status == 200:
                                return cand_url, None
                    except Exception:
                        continue
        except Exception:
            pass
    return "http://pocket-cloud.local:8080/home-hub", None


def _post_bim_payload(url_base: str, payload: dict[str, Any], token: str | None = None) -> dict[str, Any]:
    target = f"{url_base.rstrip('/')}/api/bim/import-vacuum"
    body = json.dumps(payload).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(target, data=body, headers=headers, method="POST")
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    with urllib.request.urlopen(req, timeout=30, context=ctx) as resp:
        return json.loads(resp.read().decode("utf-8"))


def run_self_test() -> int:
    """Validate vectorizer, iRobot parser, and AWS SigV4 signing offline."""
    # 1. Synthetic 60x48 grid at 50mm/px (9.84ft x 7.87ft room with internal wall)
    grid = np.zeros((48, 60), dtype=bool)
    grid[2, 2:58] = True
    grid[45, 2:58] = True
    grid[2:46, 2] = True
    grid[2:46, 57] = True
    grid[2:30, 30] = True
    walls = vectorize_wall_mask(grid, ROBOROCK_FT_PER_PX)
    assert len(walls) >= 5, f"Expected >=5 walls from box+divider grid, got {len(walls)}"

    # 2. Screenshot PIL vectorization
    img = Image.new("RGBA", (120, 96), (245, 245, 245, 255))
    arr = np.array(img)
    arr[10, 10:110, :3] = [20, 20, 20]
    arr[85, 10:110, :3] = [20, 20, 20]
    arr[10:86, 10, :3] = [20, 20, 20]
    arr[10:86, 109, :3] = [20, 20, 20]
    vec = vectorize_screenshot_pil(Image.fromarray(arr), width_ft=30.0)
    assert vec["walls"] and vec["mapImageBase64"], "Screenshot vectorizer must emit walls and mapImageBase64"

    # 3. iRobot pmap parser
    pmap = {
        "pmap_id": "test-pmap",
        "name": "Upstairs Test",
        "regions": [
            {"id": "1", "name": "Primary Bedroom", "polygon": [{"x": 0.0, "y": 0.0}, {"x": 4.0, "y": 0.0}, {"x": 4.0, "y": 3.5}, {"x": 0.0, "y": 3.5}]}
        ],
        "dock": {"x": 0.5, "y": 0.5},
    }
    ip = _irobot_pmap_to_payload(pmap, floor=2)
    assert ip["floor"] == 2 and len(ip["rooms"]) == 1 and len(ip["walls"]) == 4 and ip["dock"] is not None

    # 4. AWS SigV4 header format
    hdrs = aws_sigv4_headers(
        "GET",
        "https://example.execute-api.us-east-1.amazonaws.com/v1/abc/pmaps?activeDetails=1",
        "AKIAIOSFODNN7EXAMPLE",
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        "AQoDYXdzEJr...",
        now=datetime.datetime(2026, 11, 24, 12, 0, 0, tzinfo=datetime.timezone.utc),
    )
    assert hdrs["Authorization"].startswith("AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261124/us-east-1/execute-api/aws4_request")
    print("[PASS] import-vacuum-maps self-test passed")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Import Roborock / iRobot / Screenshot floor maps into Home Hub 3D BIM")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_rr = sub.add_parser("roborock", help="Login to Roborock Cloud (6-digit email code) and import Floor 1 LiDAR map")
    p_rr.add_argument("--floor", type=int, default=1)
    p_rr.add_argument("--email", help="Roborock account email")
    p_rr.add_argument("--map-name", help="Match map name substring if multiple maps exist")
    p_rr.add_argument("--url", help="Home Hub base URL (default: direct cluster LAN URL)")
    p_rr.add_argument("--token", help="Optional Bearer token if routing via authenticated gateway")
    p_rr.add_argument("--reset-auth", action="store_true", help="Ignore cached ~/.cluster/vacuum-roborock.json")
    p_rr.add_argument("--dry-run", action="store_true", help="Write backup JSON only without posting to Home Hub")

    p_ir = sub.add_parser("irobot", help="Fetch iRobot persistent map (.pmap) for Floor 2")
    p_ir.add_argument("--floor", type=int, default=2)
    p_ir.add_argument("--email", help="iRobot account email")
    p_ir.add_argument("--from-json", help="Parse an exported local .pmap JSON file instead of cloud login")
    p_ir.add_argument("--url", help="Home Hub base URL")
    p_ir.add_argument("--token", help="Optional Bearer token")
    p_ir.add_argument("--reset-auth", action="store_true")
    p_ir.add_argument("--dry-run", action="store_true")

    p_im = sub.add_parser("image", help="Vectorize a local screenshot / floor image PNG/JPG into BIM walls + underlay")
    p_im.add_argument("path", help="Path to PNG/JPEG image file")
    p_im.add_argument("--floor", type=int, default=2)
    p_im.add_argument("--width-ft", type=float, required=True, help="Real-world width of the floor in feet")
    p_im.add_argument("--provider", default="screenshot", help="Label (e.g., irobot, roborock, screenshot)")
    p_im.add_argument("--map-name", default="")
    p_im.add_argument("--url", help="Home Hub base URL")
    p_im.add_argument("--token", help="Optional Bearer token")
    p_im.add_argument("--dry-run", action="store_true")

    p_re = sub.add_parser("reprocess-local", help="Re-clean cached Roborock/iRobot maps from ~/.cluster/vacuum-imports and upload")
    p_re.add_argument("--floor", type=int, choices=[1, 2], help="Specific floor (default: both 1 and 2)")
    p_re.add_argument("--url", help="Home Hub base URL")
    p_re.add_argument("--token", help="Optional Bearer token")
    p_re.add_argument("--dry-run", action="store_true")

    sub.add_parser("self-test", help="Run built-in unit checks offline")

    args = parser.parse_args()
    if args.cmd == "self-test":
        return run_self_test()

    if args.cmd == "reprocess-local":
        floors = [args.floor] if args.floor else [1, 2]
        hub_url, default_token = (None, None) if args.dry_run else _resolve_hub_target(args.url)
        for fl in floors:
            payload = _reprocess_local_payload(fl)
            print(
                f"Reprocessed Floor {fl} ({payload['provider']}): "
                f"{len(payload.get('walls') or [])} walls, {len(payload.get('rooms') or [])} rooms, "
                f"{len(payload.get('openings') or [])} openings"
            )
            if not args.dry_run and hub_url:
                res = _post_bim_payload(hub_url, payload, token=args.token or default_token)
                st = (res.get("bim") or {}).get("stats") or {}
                print(f"[OK] Uploaded Floor {fl} -> BIM now has {st.get('spaceCount', '?')} spaces, {st.get('wallCount', '?')} walls.")
        return 0

    if args.cmd == "roborock":
        payload = asyncio.run(_fetch_roborock_payload(args))
    elif args.cmd == "irobot":
        payload = _fetch_irobot_payload(args)
    elif args.cmd == "image":
        with Image.open(args.path) as pil_img:
            vec = vectorize_screenshot_pil(pil_img, args.width_ft)
        payload = {
            "floor": args.floor,
            "provider": args.provider,
            "mergeMode": "replace_vacuum",
            "label": args.map_name or Path(args.path).stem,
            **vec,
        }
    else:
        raise RuntimeError(f"Unsupported subcommand: {args.cmd}")

    IMPORT_BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    backup_file = IMPORT_BACKUP_DIR / f"{payload['provider']}-floor-{payload['floor']}.json"
    write_secret_json(backup_file, payload)
    print(
        f"Prepared {payload['provider']} map for Floor {payload['floor']}: "
        f"{len(payload.get('walls') or [])} walls, {len(payload.get('rooms') or [])} rooms "
        f"(backup saved to {backup_file})"
    )

    if args.dry_run:
        return 0

    hub_url, default_token = _resolve_hub_target(args.url)
    print(f"Uploading BIM import to {hub_url}/api/bim/import-vacuum ...")
    result = _post_bim_payload(hub_url, payload, token=args.token or default_token)
    print(f"[OK] Imported Floor {payload['floor']} ({result.get('addedWalls', 0)} walls, {result.get('addedRooms', 0)} rooms) -> Home Hub BIM synced.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
