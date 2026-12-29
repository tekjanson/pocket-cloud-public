import asyncio
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

from presets import PRESETS, build_godot_project

app = FastAPI(title="Pocket Cloud Godot 4 Movie Render Service", version="1.0.0")
render_lock = asyncio.Lock()


def get_godot_version() -> str:
    try:
        proc = subprocess.run(["/usr/local/bin/godot", "--version"], capture_output=True, text=True, timeout=10)
        return (proc.stdout or proc.stderr or "").strip()
    except Exception:
        return "unknown"


class GodotRenderRequest(BaseModel):
    preset: str = Field("cluster-orbit")
    durationSec: float = Field(5.0, ge=0.5, le=60.0)
    width: int = Field(1280, ge=320, le=3840)
    height: int = Field(720, ge=320, le=3840)
    fps: int = Field(30, ge=15, le=60)
    accent: str = Field("#ef4444")
    gdscript: Optional[str] = None
    tscn: Optional[str] = None


@app.get("/health")
async def health():
    ver = get_godot_version()
    return {
        "ok": ver != "unknown",
        "godotVersion": ver,
        "driver": "opengl3",
        "presets": [*list(PRESETS.keys()), "custom"],
    }


def _render_sync(req: GodotRenderRequest) -> tuple[bytes, int, str]:
    t0 = time.time()
    work_dir = Path(tempfile.mkdtemp(prefix="godot-render-"))
    proj_dir = work_dir / "proj"
    raw_avi = work_dir / "movie.avi"
    out_mp4 = work_dir / "out.mp4"

    try:
        frames = build_godot_project(
            proj_dir,
            preset=req.preset,
            duration_sec=req.durationSec,
            width=req.width,
            height=req.height,
            fps=req.fps,
            accent=req.accent,
            custom_gdscript=req.gdscript,
            custom_tscn=req.tscn,
        )

        # Render with Xvfb + Godot 4 Movie Maker (--write-movie)
        base_cmd = [
            "xvfb-run",
            "-a",
            "-s",
            f"-screen 0 {req.width}x{req.height}x24",
            "/usr/local/bin/godot",
            "--rendering-driver",
            "opengl3",
            "--windowed",
            "--resolution",
            f"{req.width}x{req.height}",
            "--write-movie",
            str(raw_avi),
            "--fixed-fps",
            str(req.fps),
            "--quit-after",
            str(frames),
            "--path",
            str(proj_dir),
        ]

        driver_used = "opengl3"
        proc = subprocess.run(base_cmd, capture_output=True, text=True, timeout=180)
        combined = (proc.stdout or "") + "\n" + (proc.stderr or "")
        if "SCRIPT ERROR:" in combined or "Failed to load script" in combined:
            raise HTTPException(status_code=500, detail=f"Godot script error: {combined[-600:]}")
        if proc.returncode != 0 or not raw_avi.exists() or raw_avi.stat().st_size < 1024:
            # Fallback explicitly to Mesa llvmpipe software GL if container GL context fails
            env = dict(os.environ)
            env["LIBGL_ALWAYS_SOFTWARE"] = "1"
            driver_used = "opengl3-software"
            proc2 = subprocess.run(base_cmd, env=env, capture_output=True, text=True, timeout=240)
            if proc2.returncode != 0 or not raw_avi.exists() or raw_avi.stat().st_size < 1024:
                err_tail = (proc2.stderr or proc2.stdout or proc.stderr or proc.stdout or "")[-500:]
                raise HTTPException(status_code=500, detail=f"Godot render failed: {err_tail}")

        # Transcode AVI to clean H.264 yuv420p MP4 matching exact target duration
        ff = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-i",
                str(raw_avi),
                "-t",
                f"{req.durationSec:.3f}",
                "-vf",
                f"scale={req.width}:{req.height},fps={req.fps},format=yuv420p",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "19",
                "-pix_fmt",
                "yuv420p",
                "-an",
                str(out_mp4),
            ],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if ff.returncode != 0 or not out_mp4.exists():
            raise HTTPException(status_code=500, detail=f"ffmpeg transcode failed: {ff.stderr[-400:]}")

        return out_mp4.read_bytes(), int((time.time() - t0) * 1000), driver_used
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


@app.post("/v1/render")
async def render_scene(req: GodotRenderRequest):
    async with render_lock:
        mp4_bytes, render_ms, driver_used = await asyncio.to_thread(_render_sync, req)
    return Response(
        content=mp4_bytes,
        media_type="video/mp4",
        headers={
            "X-Render-Ms": str(render_ms),
            "X-Godot-Preset": req.preset,
            "X-Godot-Driver": driver_used,
        },
    )
