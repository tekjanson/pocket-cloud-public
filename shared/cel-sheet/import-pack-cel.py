#!/usr/bin/env python3
"""
Premade 2D Sprite Strip / Folder -> Pocket Cloud Cel Pack Importer (shared/cel-sheet/import-pack-cel.py).

Normalizes free/commercial 2D sprite packs (Kenney, itch.io, CraftPix, OpenGameArt) into
canonical schemaVersion: 2 cel-sheet atlases with consistent framing, optional ink outline
harmonization, silhouette landmarks, QA sheet, and animated WebP preview.

Modes:
  --dir <folder>                   Import subfolders (idle/, walk/, ...) or PNG strips inside folder
  --strip <png> --cols C --rows R  Slice a single grid sprite sheet into --clip <name>
  --frames a.png,b.png,...         Pack explicit PNG sequence into --clip <name>
"""

import argparse
import importlib.util
import json
import math
import os
import re
import sys

from PIL import Image, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
COMPILER_PY = os.path.join(HERE, "compile-cel-sheet.py")


def _load_compiler():
    spec = importlib.util.spec_from_file_location("compile_cel_sheet", COMPILER_PY)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def add_ink_outline(rgba, px_width=2, color=(20, 18, 29, 255)):
    if px_width <= 0:
        return rgba
    alpha = rgba.split()[3]
    expanded = alpha.filter(ImageFilter.MaxFilter(px_width * 2 + 1))
    outline_layer = Image.new("RGBA", rgba.size, (0, 0, 0, 0))
    solid = Image.new("RGBA", rgba.size, color)
    outline_layer.paste(solid, (0, 0), mask=expanded)
    outline_layer.alpha_composite(rgba)
    return outline_layer


def normalize_frame(img, mod, fw, fh, bg_key="auto", anchor="bottom", outline_px=0):
    rgba = img.convert("RGBA")
    if bg_key == "green":
        rgba = mod.chroma_cutout(rgba, clear_interior=True)
    elif bg_key == "auto":
        px = rgba.load()
        w, h = rgba.size
        corners = [px[0, 0], px[w - 1, 0], px[0, h - 1], px[w - 1, h - 1]]
        opaque_green = sum(1 for r, g, b, a in corners if a > 200 and g > r + 40 and g > b + 40)
        if opaque_green >= 3:
            rgba = mod.chroma_cutout(rgba, clear_interior=True)

    cropped = mod.crop_opaque(rgba, pad=2)
    cw, ch = cropped.size
    max_w = fw * 0.84
    max_h = fh * 0.82
    scale = min(max_w / max(1, cw), max_h / max(1, ch))
    nw = max(1, int(round(cw * scale)))
    nh = max(1, int(round(ch * scale)))
    resized = cropped.resize((nw, nh), Image.Resampling.LANCZOS)
    if outline_px > 0:
        resized = add_ink_outline(resized, px_width=outline_px)
        nw, nh = resized.size

    canvas = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    ox = (fw - nw) // 2
    if anchor == "center":
        oy = (fh - nh) // 2
    else:
        anchor_y = int(round(fh * 0.92))
        oy = max(4, min(fh - nh - 2, anchor_y - nh))
    canvas.alpha_composite(resized, (ox, oy))
    return canvas


def collect_clips(args, mod):
    clips = {}
    if args.frames:
        paths = [p.strip() for p in args.frames.split(",") if p.strip()]
        imgs = [Image.open(p).convert("RGBA") for p in paths if os.path.exists(p)]
        if imgs:
            clips[args.clip or "play"] = imgs
    elif args.strip:
        sheet = Image.open(args.strip).convert("RGBA")
        cols = max(1, int(args.cols))
        rows = max(1, int(args.rows))
        cw = sheet.width // cols
        ch = sheet.height // rows
        imgs = []
        for r in range(rows):
            for c in range(cols):
                cell = sheet.crop((c * cw, r * ch, (c + 1) * cw, (r + 1) * ch))
                bbox = cell.split()[3].getbbox()
                if bbox:
                    imgs.append(cell)
        if imgs:
            clips[args.clip or "play"] = imgs
    elif args.dir:
        base = os.path.abspath(args.dir)
        entries = sorted(os.listdir(base))
        subdirs = [d for d in entries if os.path.isdir(os.path.join(base, d))]
        if subdirs:
            for d in subdirs:
                subp = os.path.join(base, d)
                pngs = sorted(
                    os.path.join(subp, f)
                    for f in os.listdir(subp)
                    if f.lower().endswith((".png", ".webp"))
                )
                if pngs:
                    cname = re.sub(r"[^a-z0-9]+", "-", d.lower()).strip("-") or "play"
                    clips[cname] = [Image.open(p).convert("RGBA") for p in pngs[:16]]
        else:
            pngs = sorted(
                os.path.join(base, f)
                for f in entries
                if f.lower().endswith((".png", ".webp"))
            )
            if pngs:
                cname = args.clip or "play"
                clips[cname] = [Image.open(p).convert("RGBA") for p in pngs[:24]]
    return clips


def main():
    ap = argparse.ArgumentParser(description="Import premade 2D sprite pack into canonical cel-sheet format")
    ap.add_argument("--id", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--label", default="")
    ap.add_argument("--dir", default="")
    ap.add_argument("--strip", default="")
    ap.add_argument("--frames", default="")
    ap.add_argument("--clip", default="play")
    ap.add_argument("--cols", type=int, default=4)
    ap.add_argument("--rows", type=int, default=1)
    ap.add_argument("--fps", type=float, default=10.0)
    ap.add_argument("--loop", default="true")
    ap.add_argument("--hd", action="store_true")
    ap.add_argument("--frame-size", type=int, default=0)
    ap.add_argument("--bg-key", choices=["auto", "transparent", "green"], default="auto")
    ap.add_argument("--anchor", choices=["bottom", "center"], default="bottom")
    ap.add_argument("--outline-px", type=int, default=0)
    ap.add_argument("--template", default="vfx-burst-12")
    ap.add_argument("--style", default="arcade-cel-bold")
    ap.add_argument("--family", default="vfx")
    ap.add_argument("--biome", default="")
    ap.add_argument("--license", default="CC0")
    ap.add_argument("--source-url", default="")
    args = ap.parse_args()

    mod = _load_compiler()
    raw_clips = collect_clips(args, mod)
    if not raw_clips:
        print(json.dumps({"ok": False, "error": "No valid sprite frames found"}))
        sys.exit(2)

    fw = fh = args.frame_size or (512 if args.hd else 256)
    os.makedirs(args.out, exist_ok=True)
    loop_bool = str(args.loop).lower() not in ("false", "0", "no")

    placed_frames = []
    per_frame = []
    frame_labels = []
    clips_out = {}
    idx = 0
    seed_saved = False
    for cname, imgs in raw_clips.items():
        indices = []
        for fi, raw in enumerate(imgs):
            canvas = normalize_frame(
                raw, mod, fw, fh,
                bg_key=args.bg_key,
                anchor=args.anchor,
                outline_px=args.outline_px,
            )
            if not seed_saved:
                canvas.save(os.path.join(args.out, "seed.png"), format="PNG")
                seed_saved = True
            lm = mod.extract_frame_landmarks(canvas, fw, fh)
            st = mod.frame_stats(canvas)
            st["index"] = idx
            st["clip"] = cname
            st["landmarks"] = lm
            placed_frames.append(canvas)
            per_frame.append(st)
            frame_labels.append(f"{cname}[{fi}]")
            indices.append(idx)
            idx += 1
        clips_out[cname] = {
            "frames": indices,
            "fps": float(args.fps),
            "loop": loop_bool,
        }

    total = len(placed_frames)
    cols = min(8, total) if total > 12 else total
    rows = max(1, math.ceil(total / float(cols)))
    atlas = Image.new("RGBA", (fw * cols, fh * rows), (0, 0, 0, 0))
    for i, fr in enumerate(placed_frames):
        atlas.alpha_composite(fr, ((i % cols) * fw, (i // cols) * fh))

    strip_name = f"{args.id}-cel12.png"
    meta_name = f"{args.id}-cel12.json"
    qa_name = f"{args.id}-cel12-qa.png"
    webp_name = f"{args.id}-cel12-preview.webp"
    tpl = mod.load_template_and_schema(args.template)["template"]
    mod._save_atlas_png(atlas, os.path.join(args.out, strip_name), quantize=not args.hd)
    mod.build_qa_sheet(placed_frames, tpl, fw, fh, os.path.join(args.out, qa_name), clips_override=clips_out, frame_labels=frame_labels)
    first_clip = next(iter(clips_out.values()))
    mod.build_webp_preview(placed_frames, tpl, os.path.join(args.out, webp_name), clip_def=first_clip)

    manifest = {
        "schemaVersion": 2,
        "id": args.id,
        "label": args.label or args.id,
        "template": args.template,
        "stylePack": args.style,
        "sourceType": "premade-2d-import",
        "sourceUrl": args.source_url,
        "license": args.license,
        "family": args.family,
        **({"biome": args.biome} if args.biome else {}),
        "image": strip_name,
        "qaImage": qa_name,
        "previewWebp": webp_name,
        "frameCount": total,
        "cols": cols,
        "rows": rows,
        "frameW": fw,
        "frameH": fh,
        "anchorMode": "center" if args.anchor == "center" else "bottom-center",
        "anchor": {"x": 0.5, "y": 0.5 if args.anchor == "center" else 0.92},
        "baseScale": 1.0,
        "clips": clips_out,
        "frames": per_frame,
    }
    with open(os.path.join(args.out, meta_name), "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    spec = {
        "id": args.id,
        "label": args.label or args.id,
        "template": args.template,
        "stylePack": args.style,
        "sourceType": "premade-2d-import",
        "family": args.family,
        **({"biome": args.biome} if args.biome else {}),
        "license": args.license,
        "sourceUrl": args.source_url,
        "seedFile": "seed.png",
        "hd": bool(args.hd),
        "frameW": fw,
        "frameH": fh,
    }
    with open(os.path.join(args.out, "spec.json"), "w", encoding="utf-8") as f:
        json.dump(spec, f, indent=2)

    print(json.dumps({"ok": True, "id": args.id, "frameCount": total, "clips": list(clips_out.keys()), "atlas": strip_name}))


if __name__ == "__main__":
    main()
