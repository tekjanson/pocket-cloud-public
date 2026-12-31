#!/usr/bin/env python3
"""
Bake Depth-Anything-V2 pillowed tangent-space normal maps for B2E Test Cell cel sheets.

Runs CUDA Depth-Anything-V2 inside <gpu-host>:pocketcloud-video-gen (same pillowed
volume math as apps/video-studio/scripts/gpu-lookdev.py), outputs compact WebP
normal sheets to apps/blink-breaker/public/assets/vision-rooms/normals/, and
registers them in registry.json.
"""

import json
import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CEL_DIR = REPO_ROOT / "apps" / "blink-breaker" / "public" / "assets" / "cel-sheets"
OUT_DIR = REPO_ROOT / "apps" / "blink-breaker" / "public" / "assets" / "vision-rooms" / "normals"
REG_PATH = REPO_ROOT / "apps" / "blink-breaker" / "public" / "assets" / "vision-rooms" / "registry.json"
CACHE_DIR = Path.home() / ".cluster" / "data" / "vision-rooms-work" / "sprite-normals"

GPU_HOST = os.environ.get("GPU_HOST", "gpu-host")
GPU_CONTAINER = "pocketcloud-video-gen"

TARGETS = [
    "hero-marcy-cel12.png",
    "enemy-swarmer-cel12.png",
    "enemy-brute-cel12.png",
    "enemy-charger-cel12.png",
    "enemy-sniper-cel12.png",
]

REMOTE_WORKER = r"""
import json, sys
from pathlib import Path
import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image
from transformers import AutoImageProcessor, AutoModelForDepthEstimation

def gauss_kernel(size, sigma, dev):
    ax = torch.arange(size, device=dev, dtype=torch.float32) - (size - 1) * 0.5
    k1 = torch.exp(-(ax * ax) / (2.0 * sigma * sigma))
    k1 = k1 / k1.sum()
    return (k1[:, None] * k1[None, :])[None, None]

def smooth2d(x, k=7, s=2.0):
    t = x[None, None] if x.ndim == 2 else x
    pad = k // 2
    out = F.conv2d(F.pad(t, (pad, pad, pad, pad), mode="replicate"), gauss_kernel(k, s, t.device))
    return out[0, 0] if x.ndim == 2 else out

def depth_to_normal(d01, a01, strength=4.2):
    dev = d01.device
    d = smooth2d(d01, 7, 1.8)
    mask = (a01 > 0.15).float()
    pillow = smooth2d(smooth2d(mask, 15, 4.2), 15, 4.2) * mask
    d = smooth2d((d * 0.55 + pillow * 0.65) * mask, 5, 1.4)
    sx = torch.tensor([[-1,0,1],[-2,0,2],[-1,0,1]], device=dev, dtype=torch.float32)[None,None] / 8.0
    sy = torch.tensor([[-1,-2,-1],[0,0,0],[1,2,1]], device=dev, dtype=torch.float32)[None,None] / 8.0
    dp = F.pad(d[None,None], (1,1,1,1), mode="replicate")
    gx, gy = F.conv2d(dp, sx)[0,0], F.conv2d(dp, sy)[0,0]
    nx, ny, nz = -gx * strength, gy * strength, torch.ones_like(gx)
    ln = torch.sqrt(nx*nx + ny*ny + nz*nz + 1e-8)
    nx, ny, nz = nx/ln, ny/ln, nz/ln
    m = (a01 > 0.05).float()
    nx, ny, nz = nx * m, ny * m, nz * m + (1.0 - m)
    rgb = torch.stack([nx*0.5+0.5, ny*0.5+0.5, nz*0.5+0.5], dim=-1)
    return np.clip(rgb.cpu().numpy() * 255.0 + 0.5, 0, 255).astype(np.uint8)

in_dir, out_dir = Path(sys.argv[1]), Path(sys.argv[2])
files = json.loads(sys.argv[3])
out_dir.mkdir(parents=True, exist_ok=True)
dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
proc = AutoImageProcessor.from_pretrained("depth-anything/Depth-Anything-V2-Small-hf")
mod = AutoModelForDepthEstimation.from_pretrained("depth-anything/Depth-Anything-V2-Small-hf").to(dev).eval()

for fn in files:
    fp = in_dir / fn
    if not fp.exists():
        continue
    im = Image.open(fp).convert("RGBA")
    arr = np.asarray(im, dtype=np.float32) / 255.0
    rgb_u8 = np.clip(arr[..., :3] * arr[..., 3:4] * 255.0 + 18.0 * (1.0 - arr[..., 3:4]), 0, 255).astype(np.uint8)
    a_t = torch.from_numpy(arr[..., 3]).to(dev)
    inputs = {k: v.to(dev) for k, v in proc(images=Image.fromarray(rgb_u8, mode="RGB"), return_tensors="pt").items()}
    with torch.no_grad():
        pred = mod(**inputs).predicted_depth
    d = F.interpolate(pred.unsqueeze(1), size=(im.height, im.width), mode="bicubic", align_corners=False)[0, 0]
    d01 = (d - d.min()) / (d.max() - d.min() + 1e-6)
    nrgb = depth_to_normal(d01, a_t, strength=4.2)
    out_stem = fn.replace(".png", "-normal.webp")
    # Save compact lossless-ish WebP normal sheet (half-res keeps it tiny while smooth for lighting!)
    out_im = Image.fromarray(nrgb, mode="RGB")
    out_im = out_im.resize((max(1, im.width // 2), max(1, im.height // 2)), Image.Resampling.BICUBIC)
    out_im.save(out_dir / out_stem, format="WEBP", quality=88, method=5)
    print(f"NORMAL_OK {out_stem} {out_im.size}", flush=True)
"""


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    in_local = CACHE_DIR / "in"
    in_local.mkdir(parents=True, exist_ok=True)
    worker_py = CACHE_DIR / "worker.py"
    worker_py.write_text(REMOTE_WORKER, encoding="utf-8")

    files = []
    for fn in TARGETS:
        src = CEL_DIR / fn
        if src.exists():
            dst = in_local / fn
            dst.write_bytes(src.read_bytes())
            files.append(fn)
    if not files:
        raise RuntimeError("No target cel sheets found")

    remote_dir = "/tmp/b2e-sprite-normals"
    subprocess.run(["ssh", "-o", "ConnectTimeout=8", GPU_HOST, f"rm -rf {remote_dir} && mkdir -p {remote_dir}/in {remote_dir}/out"], check=True)
    subprocess.run(["scp", "-q", str(worker_py), f"{GPU_HOST}:{remote_dir}/worker.py"], check=True)
    subprocess.run(["scp", "-q"] + [str(in_local / f) for f in files] + [f"{GPU_HOST}:{remote_dir}/in/"], check=True)
    res = subprocess.run(
        [
            "ssh", "-o", "ConnectTimeout=10", GPU_HOST,
            f"docker exec {GPU_CONTAINER} rm -rf /tmp/sn_job && docker cp {remote_dir} {GPU_CONTAINER}:/tmp/sn_job && "
            f"docker exec {GPU_CONTAINER} python3 /tmp/sn_job/worker.py /tmp/sn_job/in /tmp/sn_job/out '{json.dumps(files)}' && "
            f"docker cp {GPU_CONTAINER}:/tmp/sn_job/out/. {remote_dir}/out/ && "
            f"docker exec {GPU_CONTAINER} rm -rf /tmp/sn_job",
        ],
        capture_output=True, text=True, check=True, timeout=180,
    )
    print(res.stdout.strip())
    for fn in files:
        norm_fn = fn.replace(".png", "-normal.webp")
        subprocess.run(["scp", "-q", f"{GPU_HOST}:{remote_dir}/out/{norm_fn}", str(OUT_DIR / norm_fn)], check=True)
    subprocess.run(["ssh", "-o", "ConnectTimeout=5", GPU_HOST, f"rm -rf {remote_dir}"], check=False)

    reg = {"schemaVersion": 1, "rooms": {}, "normals": {}, "props": {}}
    if REG_PATH.exists():
        reg.update(json.loads(REG_PATH.read_text(encoding="utf-8")))
    reg.setdefault("normals", {})
    for fn in files:
        cel_id = fn.replace("-cel12.png", "")
        norm_fn = fn.replace(".png", "-normal.webp")
        if (OUT_DIR / norm_fn).exists():
            reg["normals"][cel_id] = f"normals/{norm_fn}"
    REG_PATH.write_text(json.dumps(reg, indent=2), encoding="utf-8")
    print(f"[sprite-normals] Registered {len(reg['normals'])} normal sheets in {REG_PATH}")


if __name__ == "__main__":
    main()
