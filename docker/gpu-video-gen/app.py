import base64
import ctypes
import gc
import inspect
import io
import json
import math
import os
import queue
import subprocess
import threading
import time
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

import numpy as np
import torch
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from PIL import Image, ImageOps
from pydantic import BaseModel, Field

VIDEO_GEN_DATA = Path(os.environ.get("VIDEO_GEN_DATA", "/data"))
JOBS_DIR = VIDEO_GEN_DATA / "jobs"
UPSCALERS_DIR = VIDEO_GEN_DATA / "upscalers"
JOBS_DIR.mkdir(parents=True, exist_ok=True)
UPSCALERS_DIR.mkdir(parents=True, exist_ok=True)

IDLE_UNLOAD_SEC = max(30, int(os.environ.get("IDLE_UNLOAD_SEC", "90")))
MAX_CPU_THREADS = max(1, min(8, int(os.environ.get("MAX_CPU_THREADS", "2"))))
MAX_CONCURRENCY = 1
MAX_INFLIGHT_JOBS = max(1, int(os.environ.get("MAX_INFLIGHT_JOBS", "1")))
MAX_GPU_TEMP_C = int(os.environ.get("MAX_GPU_TEMP_C", "75"))
RESUME_GPU_TEMP_C = int(os.environ.get("RESUME_GPU_TEMP_C", "68"))
ABORT_GPU_TEMP_C = int(os.environ.get("ABORT_GPU_TEMP_C", "84"))
MAX_CPU_TEMP_C = int(os.environ.get("MAX_CPU_TEMP_C", "79"))
RESUME_CPU_TEMP_C = int(os.environ.get("RESUME_CPU_TEMP_C", "72"))
ABORT_CPU_TEMP_C = int(os.environ.get("ABORT_CPU_TEMP_C", "88"))
STEP_COOLDOWN_EVERY = max(1, int(os.environ.get("STEP_COOLDOWN_EVERY", "1")))
STEP_COOLDOWN_SEC = max(0.0, float(os.environ.get("STEP_COOLDOWN_SEC", "2.5")))
CHUNK_COOLDOWN_SEC = max(0.0, float(os.environ.get("CHUNK_COOLDOWN_SEC", "15")))
JOB_COOLDOWN_SEC = max(0.0, float(os.environ.get("JOB_COOLDOWN_SEC", "20")))
GPU_DUTY_CYCLE = max(0.1, min(1.0, float(os.environ.get("GPU_DUTY_CYCLE", "0.75"))))
MAX_JOB_COOLDOWN_SEC = max(JOB_COOLDOWN_SEC, float(os.environ.get("MAX_JOB_COOLDOWN_SEC", "120")))
UPSCALE_FRAME_COOLDOWN_SEC = max(0.0, float(os.environ.get("UPSCALE_FRAME_COOLDOWN_SEC", "0.5")))
UPSCALE_TILE_COOLDOWN_SEC = max(0.0, float(os.environ.get("UPSCALE_TILE_COOLDOWN_SEC", "0.05")))
UPSCALE_THERMAL_CHECK_EVERY = max(1, int(os.environ.get("UPSCALE_THERMAL_CHECK_EVERY", "2")))
MAX_THERMAL_WAIT_SEC = max(30, int(os.environ.get("MAX_THERMAL_WAIT_SEC", "180")))
MAX_STEPS = max(8, min(50, int(os.environ.get("MAX_STEPS", "24"))))
MAX_DURATION_SEC = max(1.0, min(20.0, float(os.environ.get("MAX_DURATION_SEC", "8.0"))))
MAX_CHUNK_SEC = max(1.0, min(3.5, float(os.environ.get("MAX_CHUNK_SEC", "2.5"))))
MAX_CHUNKS = max(1, min(8, int(os.environ.get("MAX_CHUNKS", "2"))))
MAX_LONG_SIDE = max(256, min(1024, (max(256, min(1024, int(os.environ.get("MAX_LONG_SIDE", "896")))) // 32) * 32))
MAX_SHORT_SIDE = max(256, min(1024, (max(256, min(1024, int(os.environ.get("MAX_SHORT_SIDE", "576")))) // 32) * 32))
MAX_FPS = max(12, min(30, int(os.environ.get("MAX_FPS", "24"))))
OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://pocketcloud-ollama:11434").strip().rstrip("/")

try:
    torch.set_num_threads(MAX_CPU_THREADS)
    torch.set_num_interop_threads(1)
except Exception:
    pass
try:
    os.nice(10)
except Exception:
    pass
LTX_MODEL_ID = os.environ.get("LTX_MODEL_ID", "Lightricks/LTX-Video-0.9.5").strip()
LTX_FALLBACK_MODEL_ID = os.environ.get("LTX_FALLBACK_MODEL_ID", "Lightricks/LTX-Video").strip()
WAN_MODEL_ID = os.environ.get("WAN_MODEL_ID", "Wan-AI/Wan2.1-T2V-1.3B-Diffusers").strip()
REALESRGAN_X2_URL = os.environ.get(
    "REALESRGAN_X2_URL",
    "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.1/RealESRGAN_x2plus.pth",
).strip()
REALESRGAN_X2_PATH = UPSCALERS_DIR / "RealESRGAN_x2plus.pth"

DEFAULT_NEGATIVE_PROMPT = (
    "worst quality, inconsistent motion, blurry, jittery, distorted, "
    "static freeze frame, watermark, text overlay, black frame, artifacts"
)

app = FastAPI(title="Pocket Cloud Local Video Gen", version="1.3.0")

_state_lock = threading.Lock()
_gpu_lock = threading.Lock()
_job_queue: "queue.Queue[str]" = queue.Queue()
_jobs: Dict[str, Dict[str, Any]] = {}
_job_order: List[str] = []
_inflight_job_ids: set = set()

_loaded_engine: Optional[str] = None
_loaded_model_id: Optional[str] = None
_loaded_pipe: Any = None
_last_used_ts: float = 0.0
_active_job_id: Optional[str] = None
_last_job_finished_ts: float = 0.0
_last_job_gpu_sec: float = 0.0


class JobRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=2000)
    negative_prompt: Optional[str] = None
    image_b64: Optional[str] = None
    engine: str = "ltx-i2v"
    aspect_ratio: str = "9:16"
    width: Optional[int] = None
    height: Optional[int] = None
    duration_sec: float = 4.0
    chunk_sec: float = 2.0
    max_chunks: Optional[int] = None
    fps: int = 24
    target_fps: Optional[int] = None
    steps: int = 20
    guidance_scale: float = 3.5
    seed: Optional[int] = None
    super_res: Optional[str] = None
    upscale_to: Optional[str] = None


def _snap32(val: int, lo: int = 256, hi: int = 1024) -> int:
    clamped = max(lo, min(hi, int(val)))
    return max(lo, (clamped // 32) * 32)


def _read_thermals() -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "gpuTempC": None,
        "gpuPowerW": None,
        "gpuPowerLimitW": None,
        "cpuTempC": None,
    }
    try:
        res = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=temperature.gpu,power.draw,power.limit",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if res.returncode == 0 and res.stdout.strip():
            parts = [p.strip() for p in res.stdout.strip().splitlines()[0].split(",")]
            if len(parts) >= 1 and parts[0] not in ("", "N/A", "[N/A]"):
                out["gpuTempC"] = int(float(parts[0]))
            if len(parts) >= 2 and parts[1] not in ("", "N/A", "[N/A]"):
                out["gpuPowerW"] = round(float(parts[1]), 2)
            if len(parts) >= 3 and parts[2] not in ("", "N/A", "[N/A]"):
                out["gpuPowerLimitW"] = round(float(parts[2]), 2)
    except Exception:
        pass

    try:
        zones = sorted(Path("/sys/class/thermal").glob("thermal_zone*"))
        fallback_cpu: Optional[int] = None
        for z in zones:
            ztype = (z / "type").read_text().strip() if (z / "type").exists() else ""
            raw = (z / "temp").read_text().strip() if (z / "temp").exists() else ""
            if not raw:
                continue
            temp_c = int(round(int(raw) / 1000.0))
            if temp_c <= 0 or temp_c > 130:
                continue
            if ztype == "x86_pkg_temp":
                out["cpuTempC"] = temp_c
                break
            if ztype == "acpitz" and fallback_cpu is None:
                fallback_cpu = temp_c
        if out["cpuTempC"] is None and fallback_cpu is not None:
            out["cpuTempC"] = fallback_cpu
    except Exception:
        pass
    return out


def _compute_inter_job_cooldown_sec(last_gpu_sec: float) -> float:
    base = max(0.0, float(JOB_COOLDOWN_SEC))
    cap = max(base, float(MAX_JOB_COOLDOWN_SEC))
    if GPU_DUTY_CYCLE < 1.0 and last_gpu_sec > 0.0:
        duty_rest = float(last_gpu_sec) * ((1.0 - GPU_DUTY_CYCLE) / GPU_DUTY_CYCLE)
        return min(cap, max(base, duty_rest))
    return base


def _thermal_guard_config() -> Dict[str, Any]:
    return {
        "maxConcurrency": MAX_CONCURRENCY,
        "maxInflightJobs": MAX_INFLIGHT_JOBS,
        "maxGpuTempC": MAX_GPU_TEMP_C,
        "resumeGpuTempC": RESUME_GPU_TEMP_C,
        "abortGpuTempC": ABORT_GPU_TEMP_C,
        "maxCpuTempC": MAX_CPU_TEMP_C,
        "resumeCpuTempC": RESUME_CPU_TEMP_C,
        "abortCpuTempC": ABORT_CPU_TEMP_C,
        "stepCooldownEvery": STEP_COOLDOWN_EVERY,
        "stepCooldownSec": STEP_COOLDOWN_SEC,
        "chunkCooldownSec": CHUNK_COOLDOWN_SEC,
        "jobCooldownSec": JOB_COOLDOWN_SEC,
        "gpuDutyCycle": GPU_DUTY_CYCLE,
        "maxJobCooldownSec": MAX_JOB_COOLDOWN_SEC,
        "upscaleFrameCooldownSec": UPSCALE_FRAME_COOLDOWN_SEC,
        "upscaleTileCooldownSec": UPSCALE_TILE_COOLDOWN_SEC,
        "upscaleThermalCheckEvery": UPSCALE_THERMAL_CHECK_EVERY,
        "maxCpuThreads": MAX_CPU_THREADS,
        "maxSteps": MAX_STEPS,
        "maxDurationSec": MAX_DURATION_SEC,
        "maxChunkSec": MAX_CHUNK_SEC,
        "maxChunks": MAX_CHUNKS,
        "maxLongSide": MAX_LONG_SIDE,
        "maxShortSide": MAX_SHORT_SIDE,
        "maxFps": MAX_FPS,
    }


def _record_thermal_peak(th: Dict[str, Any], stats: Optional[Dict[str, Any]]) -> None:
    if stats is None:
        return
    gpu = th.get("gpuTempC")
    cpu = th.get("cpuTempC")
    if gpu is not None:
        prev = stats.get("peakGpuTempC")
        stats["peakGpuTempC"] = gpu if prev is None else max(prev, gpu)
    if cpu is not None:
        prev = stats.get("peakCpuTempC")
        stats["peakCpuTempC"] = cpu if prev is None else max(prev, cpu)


def _evict_ollama_models() -> List[str]:
    if not OLLAMA_URL:
        return []
    evicted: List[str] = []
    try:
        req = urllib.request.Request(f"{OLLAMA_URL}/api/ps", method="GET")
        with urllib.request.urlopen(req, timeout=3) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        for m in data.get("models") or []:
            name = (m.get("name") or m.get("model") or "").strip()
            if not name:
                continue
            body = json.dumps({"model": name, "keep_alive": 0}).encode("utf-8")
            post_req = urllib.request.Request(
                f"{OLLAMA_URL}/api/generate",
                data=body,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(post_req, timeout=5) as pr:
                pr.read()
            evicted.append(name)
        if evicted:
            print(f"[video-gen] Evicted Ollama model(s) before GPU render: {', '.join(evicted)}")
    except Exception as exc:
        print(f"[video-gen] Ollama VRAM eviction skipped: {exc}")
    return evicted


def _wait_for_safe_thermals(
    job_id: Optional[str],
    phase: str,
    stats: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    th = _read_thermals()
    _record_thermal_peak(th, stats)
    gpu = th.get("gpuTempC")
    cpu = th.get("cpuTempC")
    is_hot = (gpu is not None and gpu >= MAX_GPU_TEMP_C) or (cpu is not None and cpu >= MAX_CPU_TEMP_C)
    if not is_hot:
        return th

    print(
        f"[video-gen] Thermal guard triggered during {phase}: "
        f"GPU={gpu}C CPU={cpu}C; cooling to <= {RESUME_GPU_TEMP_C}C / {RESUME_CPU_TEMP_C}C..."
    )
    if torch.cuda.is_available():
        try:
            torch.cuda.synchronize()
            torch.cuda.empty_cache()
        except Exception:
            pass
    if stats is not None:
        stats["thermalPauses"] = int(stats.get("thermalPauses") or 0) + 1

    wait_start = time.time()
    abort_since: Optional[float] = None
    while True:
        gpu = th.get("gpuTempC")
        cpu = th.get("cpuTempC")
        above_abort = (gpu is not None and gpu >= ABORT_GPU_TEMP_C) or (cpu is not None and cpu >= ABORT_CPU_TEMP_C)
        if above_abort:
            if abort_since is None:
                abort_since = time.time()
        else:
            abort_since = None

        if job_id:
            _update_job(
                job_id,
                status="cooling",
                message=(
                    f"Thermal cooldown ({phase}): GPU {gpu}C / CPU {cpu}C "
                    f"-> waiting for <= {RESUME_GPU_TEMP_C}C/{RESUME_CPU_TEMP_C}C"
                ),
            )

        elapsed = time.time() - wait_start
        if abort_since is not None and (time.time() - abort_since) >= 30.0:
            _unload_pipeline_locked()
            raise RuntimeError(f"Thermal safety abort during {phase}: GPU={gpu}C CPU={cpu}C")
        if elapsed >= MAX_THERMAL_WAIT_SEC:
            still_hot = (gpu is not None and gpu >= MAX_GPU_TEMP_C) or (cpu is not None and cpu >= MAX_CPU_TEMP_C)
            if still_hot:
                _unload_pipeline_locked()
                raise RuntimeError(f"Thermal safety abort during {phase}: GPU={gpu}C CPU={cpu}C")
            print(
                f"[video-gen] Thermal wait budget ({MAX_THERMAL_WAIT_SEC}s) reached during {phase} "
                f"with safe temps GPU={gpu}C CPU={cpu}C (< {MAX_GPU_TEMP_C}C/{MAX_CPU_TEMP_C}C); resuming."
            )
            break

        time.sleep(3.0)
        th = _read_thermals()
        _record_thermal_peak(th, stats)
        gpu = th.get("gpuTempC")
        cpu = th.get("cpuTempC")
        if (gpu is None or gpu <= RESUME_GPU_TEMP_C) and (cpu is None or cpu <= RESUME_CPU_TEMP_C):
            break

    if stats is not None:
        stats["thermalPauseSec"] = float(stats.get("thermalPauseSec") or 0.0) + (time.time() - wait_start)
    return th


def _gpu_info() -> Dict[str, Any]:
    info: Dict[str, Any] = {
        "gpu": None,
        "computeCap": None,
        "vramTotalMB": None,
        "vramFreeMB": None,
    }
    try:
        if torch.cuda.is_available():
            props = torch.cuda.get_device_properties(0)
            free_b, total_b = torch.cuda.mem_get_info(0)
            info["gpu"] = props.name
            info["computeCap"] = f"{props.major}.{props.minor}"
            info["vramTotalMB"] = int(total_b / (1024 * 1024))
            info["vramFreeMB"] = int(free_b / (1024 * 1024))
    except Exception:
        pass
    info.update(_read_thermals())
    return info


def _trim_host_memory() -> None:
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except Exception:
        pass


def _unload_pipeline_locked() -> bool:
    global _loaded_engine, _loaded_model_id, _loaded_pipe
    had = _loaded_pipe is not None
    _loaded_pipe = None
    _loaded_engine = None
    _loaded_model_id = None
    gc.collect()
    if torch.cuda.is_available():
        try:
            torch.cuda.empty_cache()
            torch.cuda.ipc_collect()
        except Exception:
            pass
    _trim_host_memory()
    return had


def _ensure_realesrgan_weights() -> Path:
    if REALESRGAN_X2_PATH.exists() and REALESRGAN_X2_PATH.stat().st_size > 10_000_000:
        return REALESRGAN_X2_PATH
    UPSCALERS_DIR.mkdir(parents=True, exist_ok=True)
    tmp = REALESRGAN_X2_PATH.with_suffix(".pth.tmp")
    print(f"[video-gen] Downloading RealESRGAN_x2plus.pth from {REALESRGAN_X2_URL}...")
    req = urllib.request.Request(REALESRGAN_X2_URL, headers={"User-Agent": "PocketCloudVideoGen/1.1"})
    with urllib.request.urlopen(req, timeout=180) as r:
        tmp.write_bytes(r.read())
    if tmp.stat().st_size < 10_000_000:
        tmp.unlink(missing_ok=True)
        raise RuntimeError("Downloaded RealESRGAN_x2plus.pth is unexpectedly small")
    tmp.rename(REALESRGAN_X2_PATH)
    print(f"[video-gen] Cached RealESRGAN_x2plus.pth ({REALESRGAN_X2_PATH.stat().st_size} bytes)")
    return REALESRGAN_X2_PATH


def _upscale_frames_realesrgan(
    frames: List[Image.Image],
    job_id: str,
    tile_size: int = 384,
    tile_pad: int = 16,
    thermal_stats: Optional[Dict[str, Any]] = None,
) -> List[Image.Image]:
    """Tiled RealESRGAN x2 super-resolution via spandrel in float32 (Pascal sm_61 safe)."""
    from spandrel import ImageModelDescriptor, ModelLoader

    weights_path = _ensure_realesrgan_weights()

    if torch.cuda.is_available():
        gc.collect()
        torch.cuda.empty_cache()
        free_b, _ = torch.cuda.mem_get_info(0)
        if free_b < 2_200 * 1024 * 1024:
            print("[video-gen] Low VRAM before RealESRGAN; unloading LTX pipeline temporarily...")
            _unload_pipeline_locked()

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    model_desc = ModelLoader().load_from_file(str(weights_path))
    if not isinstance(model_desc, ImageModelDescriptor):
        raise RuntimeError(f"Unexpected spandrel model descriptor: {type(model_desc)}")
    scale = int(getattr(model_desc, "scale", 2) or 2)
    net = model_desc.model
    net.to(device=device, dtype=torch.float32)
    net.eval()

    out_frames: List[Image.Image] = []
    try:
        total = len(frames)
        with torch.no_grad():
            for idx, img in enumerate(frames):
                arr = np.asarray(img.convert("RGB"), dtype=np.float32) / 255.0
                h, w, c = arr.shape
                out = np.zeros((h * scale, w * scale, c), dtype=np.float32)
                step_y = max(64, tile_size)
                step_x = max(64, tile_size)
                for y in range(0, h, step_y):
                    for x in range(0, w, step_x):
                        y0 = max(0, y - tile_pad)
                        x0 = max(0, x - tile_pad)
                        y1 = min(h, y + step_y + tile_pad)
                        x1 = min(w, x + step_x + tile_pad)
                        patch = torch.from_numpy(arr[y0:y1, x0:x1, :]).permute(2, 0, 1).unsqueeze(0).to(device)
                        sr_patch = net(patch).squeeze(0).clamp(0.0, 1.0).permute(1, 2, 0).cpu().numpy()

                        in_y0 = (y - y0) * scale
                        in_x0 = (x - x0) * scale
                        in_y1 = in_y0 + min(step_y, h - y) * scale
                        in_x1 = in_x0 + min(step_x, w - x) * scale
                        out[y * scale : min(h, y + step_y) * scale, x * scale : min(w, x + step_x) * scale, :] = sr_patch[
                            in_y0:in_y1, in_x0:in_x1, :
                        ]
                        if UPSCALE_TILE_COOLDOWN_SEC > 0:
                            if torch.cuda.is_available():
                                try:
                                    torch.cuda.synchronize()
                                except Exception:
                                    pass
                            time.sleep(UPSCALE_TILE_COOLDOWN_SEC)
                out_u8 = np.clip(np.round(out * 255.0), 0, 255).astype(np.uint8)
                out_frames.append(Image.fromarray(out_u8, mode="RGB"))
                if UPSCALE_FRAME_COOLDOWN_SEC > 0:
                    if torch.cuda.is_available():
                        try:
                            torch.cuda.synchronize()
                        except Exception:
                            pass
                    time.sleep(UPSCALE_FRAME_COOLDOWN_SEC)
                if (idx + 1) % UPSCALE_THERMAL_CHECK_EVERY == 0 and idx + 1 < total:
                    _wait_for_safe_thermals(job_id, f"upscale {idx + 1}/{total}", thermal_stats)
                if idx == 0 or (idx + 1) % 6 == 0 or idx + 1 == total:
                    pct = 86 + int(((idx + 1) / max(1, total)) * 8)
                    _update_job(
                        job_id,
                        status="upscaling",
                        progressPct=min(94, pct),
                        message=f"RealESRGAN x2 upscaling frame {idx + 1}/{total}...",
                    )
        return out_frames
    finally:
        del net
        del model_desc
        gc.collect()
        if torch.cuda.is_available():
            try:
                torch.cuda.empty_cache()
                torch.cuda.ipc_collect()
            except Exception:
                pass


def _install_fp32_vae_wrapper(pipe: Any) -> None:
    """Keep Pascal sm_61 VAE decode/encode in float32 to prevent fp16 NaNs / black frames."""
    if not hasattr(pipe, "vae") or pipe.vae is None:
        return
    pipe.vae.to(dtype=torch.float32)
    if hasattr(pipe.vae, "enable_tiling"):
        try:
            pipe.vae.enable_tiling()
        except Exception:
            pass
    if hasattr(pipe.vae, "enable_slicing"):
        try:
            pipe.vae.enable_slicing()
        except Exception:
            pass

    orig_decode = pipe.vae.decode
    if not getattr(orig_decode, "_pc_fp32_wrapped", False):
        def _safe_decode(z, *args, **kwargs):
            if torch.is_tensor(z) and z.dtype != torch.float32:
                z = z.to(dtype=torch.float32)
            return orig_decode(z, *args, **kwargs)

        _safe_decode._pc_fp32_wrapped = True  # type: ignore[attr-defined]
        pipe.vae.decode = _safe_decode

    if hasattr(pipe.vae, "encode"):
        orig_encode = pipe.vae.encode
        if not getattr(orig_encode, "_pc_fp32_wrapped", False):
            def _safe_encode(x, *args, **kwargs):
                if torch.is_tensor(x) and x.dtype != torch.float32:
                    x = x.to(dtype=torch.float32)
                return orig_encode(x, *args, **kwargs)

            _safe_encode._pc_fp32_wrapped = True  # type: ignore[attr-defined]
            pipe.vae.encode = _safe_encode


def _load_pipeline(engine: str) -> Any:
    global _loaded_engine, _loaded_model_id, _loaded_pipe, _last_used_ts
    engine = engine.strip().lower()
    if _loaded_pipe is not None and _loaded_engine == engine:
        _last_used_ts = time.time()
        return _loaded_pipe

    _unload_pipeline_locked()

    if engine == "ltx-i2v":
        from diffusers import LTXImageToVideoPipeline

        candidates = [LTX_MODEL_ID]
        if LTX_FALLBACK_MODEL_ID and LTX_FALLBACK_MODEL_ID not in candidates:
            candidates.append(LTX_FALLBACK_MODEL_ID)

        last_err: Optional[Exception] = None
        pipe = None
        used_id = None
        for model_id in candidates:
            try:
                print(f"[video-gen] Loading LTX-Video I2V ({model_id}) float16 + sequential CPU offload...")
                pipe = LTXImageToVideoPipeline.from_pretrained(
                    model_id,
                    torch_dtype=torch.float16,
                )
                used_id = model_id
                break
            except Exception as exc:
                last_err = exc
                print(f"[video-gen] Failed loading {model_id}: {exc}")
        if pipe is None:
            raise RuntimeError(f"Failed to load LTX-Video I2V pipeline: {last_err}")

        _install_fp32_vae_wrapper(pipe)
        pipe.enable_sequential_cpu_offload()
        _loaded_pipe = pipe
        _loaded_engine = "ltx-i2v"
        _loaded_model_id = used_id
        _last_used_ts = time.time()
        return pipe

    if engine == "wan-t2v":
        from diffusers import WanPipeline

        print(f"[video-gen] Loading Wan2.1 T2V ({WAN_MODEL_ID}) float16 + sequential CPU offload...")
        pipe = WanPipeline.from_pretrained(
            WAN_MODEL_ID,
            torch_dtype=torch.float16,
        )
        _install_fp32_vae_wrapper(pipe)
        pipe.enable_sequential_cpu_offload()
        _loaded_pipe = pipe
        _loaded_engine = "wan-t2v"
        _loaded_model_id = WAN_MODEL_ID
        _last_used_ts = time.time()
        return pipe

    raise ValueError(f"Unsupported engine '{engine}' (expected 'ltx-i2v' or 'wan-t2v')")


def _decode_b64_image(image_b64: str, width: int, height: int) -> Image.Image:
    raw = image_b64.strip()
    if "," in raw and raw.lower().startswith("data:"):
        raw = raw.split(",", 1)[1]
    data = base64.b64decode(raw)
    img = Image.open(io.BytesIO(data)).convert("RGB")
    return ImageOps.fit(img, (width, height), method=Image.Resampling.LANCZOS)


def _mean_luma(frames: List[Image.Image]) -> float:
    if not frames:
        return 0.0
    idxs = sorted({0, len(frames) // 4, len(frames) // 2, (3 * len(frames)) // 4, len(frames) - 1})
    vals = []
    for i in idxs:
        arr = np.asarray(frames[i].convert("L"), dtype=np.float32)
        vals.append(float(arr.mean()))
    return round(float(sum(vals) / len(vals)), 3)


def _parse_upscale(spec: Optional[str]) -> Optional[tuple]:
    if not spec:
        return None
    clean = spec.strip().lower()
    if "x" not in clean:
        return None
    parts = clean.split("x", 1)
    try:
        w = int(parts[0])
        h = int(parts[1])
        if 128 <= w <= 2160 and 128 <= h <= 2160:
            return (w - (w % 2), h - (h % 2))
    except Exception:
        return None
    return None


def _encode_mp4(
    frames: List[Image.Image],
    out_path: Path,
    gen_fps: int,
    target_fps: int,
    duration_sec: float,
    upscale_to: Optional[str] = None,
    used_super_res: bool = False,
) -> None:
    tmp_dir = out_path.parent / "frames"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    for i, frame in enumerate(frames):
        frame.save(tmp_dir / f"f-{i:05d}.png", format="PNG")

    vf_parts: List[str] = []
    if target_fps and target_fps != gen_fps:
        vf_parts.append(f"minterpolate=fps={target_fps}:mi_mode=blend")
    up = _parse_upscale(upscale_to)
    if up:
        if used_super_res:
            vf_parts.append(f"scale={up[0]}:{up[1]}:flags=lanczos")
        else:
            vf_parts.append(f"scale={up[0]}:{up[1]}:flags=lanczos,unsharp=3:3:0.35")

    cmd = [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-framerate",
        str(gen_fps),
        "-i",
        str(tmp_dir / "f-%05d.png"),
    ]
    if vf_parts:
        cmd += ["-vf", ",".join(vf_parts)]
    if duration_sec > 0:
        cmd += ["-t", f"{duration_sec:.3f}"]
    cmd += [
        "-threads",
        str(MAX_CPU_THREADS),
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-preset",
        "medium",
        "-crf",
        "17" if used_super_res else "18",
        "-movflags",
        "+faststart",
        str(out_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    if res.returncode != 0:
        raise RuntimeError(f"ffmpeg encode failed: {(res.stderr or res.stdout)[-500:]}")
    for p in tmp_dir.glob("*.png"):
        try:
            p.unlink()
        except Exception:
            pass
    try:
        tmp_dir.rmdir()
    except Exception:
        pass


def _update_job(job_id: str, **patch: Any) -> None:
    with _state_lock:
        job = _jobs.get(job_id)
        if job is not None:
            job.update(patch)
            job["updatedAt"] = time.time()


def _run_job(job_id: str) -> None:
    global _active_job_id, _last_used_ts, _last_job_finished_ts, _last_job_gpu_sec
    with _state_lock:
        job = _jobs.get(job_id)
        if not job:
            _inflight_job_ids.discard(job_id)
            return
        req_dict = dict(job["_req"])

    _active_job_id = job_id
    t0 = time.time()
    gpu_t0: Optional[float] = None
    peak_vram_mb = 0
    super_res_elapsed = 0.0
    thermal_stats: Dict[str, Any] = {
        "peakGpuTempC": None,
        "peakCpuTempC": None,
        "thermalPauses": 0,
        "thermalPauseSec": 0.0,
    }
    try:
        engine = str(req_dict.get("engine") or "ltx-i2v").strip().lower()
        if engine == "ltx-i2v" and not req_dict.get("image_b64"):
            engine = "wan-t2v"

        aspect = str(req_dict.get("aspect_ratio") or "9:16").strip()
        def_w, def_h = (384, 672) if aspect == "9:16" else (672, 384)
        max_w = MAX_SHORT_SIDE if aspect == "9:16" else MAX_LONG_SIDE
        max_h = MAX_LONG_SIDE if aspect == "9:16" else MAX_SHORT_SIDE
        width = _snap32(req_dict.get("width") or def_w, 256, max_w)
        height = _snap32(req_dict.get("height") or def_h, 256, max_h)
        gen_fps = max(12, min(MAX_FPS, int(req_dict.get("fps") or 24)))
        target_fps_raw = req_dict.get("target_fps")
        target_fps = max(12, min(60, int(target_fps_raw))) if target_fps_raw else gen_fps
        duration_sec = max(1.0, min(MAX_DURATION_SEC, float(req_dict.get("duration_sec") or 4.0)))
        chunk_sec = max(1.0, min(MAX_CHUNK_SEC, float(req_dict.get("chunk_sec") or 2.0)))
        steps = max(8, min(MAX_STEPS, int(req_dict.get("steps") or 20)))
        guidance = max(1.0, min(10.0, float(req_dict.get("guidance_scale") or 3.5)))
        prompt = str(req_dict["prompt"]).strip()
        neg_prompt = str(req_dict.get("negative_prompt") or DEFAULT_NEGATIVE_PROMPT).strip()
        super_res = str(req_dict.get("super_res") or "none").strip().lower()
        upscale_to = req_dict.get("upscale_to")
        seed = req_dict.get("seed")
        if seed is None:
            seed = int(time.time()) % 2147483647
        else:
            seed = int(seed)

        num_frames = max(17, round((chunk_sec * gen_fps - 1) / 8.0) * 8 + 1)
        chunk_dur = num_frames / float(gen_fps)
        max_c = max(1, min(MAX_CHUNKS, int(req_dict.get("max_chunks") or MAX_CHUNKS)))
        total_chunks = max(1, min(max_c, math.ceil((duration_sec - 0.15) / chunk_dur)))

        _update_job(
            job_id,
            status="loading",
            engine=engine,
            width=width,
            height=height,
            fps=gen_fps,
            targetFps=target_fps,
            superRes=super_res,
            numFramesPerChunk=num_frames,
            totalChunks=total_chunks,
            chunkIndex=0,
            step=0,
            totalSteps=steps,
            progressPct=2,
            message=f"Loading {engine} pipeline on GPU...",
        )

        with _gpu_lock:
            _evict_ollama_models()
            if _last_job_finished_ts > 0.0:
                req_cd = _compute_inter_job_cooldown_sec(_last_job_gpu_sec)
                remaining_cd = req_cd - (time.time() - _last_job_finished_ts)
                if remaining_cd > 0.0:
                    _update_job(
                        job_id,
                        status="cooling",
                        message=(
                            f"Inter-job cooldown: resting {remaining_cd:.1f}s "
                            f"(dutyCycle={GPU_DUTY_CYCLE}) before starting..."
                        ),
                    )
                    print(
                        f"[video-gen] Inter-job cooldown: sleeping {remaining_cd:.1f}s "
                        f"(req={req_cd:.1f}s, dutyCycle={GPU_DUTY_CYCLE})..."
                    )
                    time.sleep(remaining_cd)
            _wait_for_safe_thermals(job_id, "pre-job", thermal_stats)
            gpu_t0 = time.time()
            pipe = _load_pipeline(engine)
            _last_used_ts = time.time()
            if torch.cuda.is_available():
                torch.cuda.reset_peak_memory_stats(0)

            sig_params = set(inspect.signature(pipe.__call__).parameters.keys())
            supports_cb = "callback_on_step_end" in sig_params
            supports_decode_ts = "decode_timestep" in sig_params

            init_img: Optional[Image.Image] = None
            if req_dict.get("image_b64"):
                init_img = _decode_b64_image(req_dict["image_b64"], width, height)

            all_frames: List[Image.Image] = []
            mean_luma = 0.0
            gen_span = 80 if super_res == "realesrgan-x2" else 88

            for attempt in range(2):
                all_frames = []
                cond_img = init_img
                for chunk_idx in range(total_chunks):
                    chunk_seed = seed + chunk_idx + (attempt * 101)
                    gen_dev = "cuda" if torch.cuda.is_available() else "cpu"
                    gen = torch.Generator(device=gen_dev).manual_seed(chunk_seed)

                    def _on_step_end(_pipe, step_idx, _timestep, cb_kwargs, _cidx=chunk_idx):
                        done_steps = step_idx + 1
                        pct = int(5 + (((_cidx + (done_steps / max(1, steps))) / total_chunks) * gen_span))
                        _update_job(
                            job_id,
                            status="running",
                            chunkIndex=_cidx + 1,
                            step=done_steps,
                            totalSteps=steps,
                            progressPct=min(85 if super_res == "realesrgan-x2" else 92, pct),
                            message=f"Chunk {_cidx + 1}/{total_chunks} · step {done_steps}/{steps}",
                        )
                        if done_steps < steps and done_steps % STEP_COOLDOWN_EVERY == 0:
                            if STEP_COOLDOWN_SEC > 0:
                                if torch.cuda.is_available():
                                    try:
                                        torch.cuda.synchronize()
                                    except Exception:
                                        pass
                                time.sleep(STEP_COOLDOWN_SEC)
                            _wait_for_safe_thermals(job_id, f"chunk {_cidx + 1} step {done_steps}", thermal_stats)
                        return cb_kwargs

                    kwargs: Dict[str, Any] = {
                        "prompt": prompt,
                        "negative_prompt": neg_prompt,
                        "width": width,
                        "height": height,
                        "num_frames": num_frames,
                        "num_inference_steps": steps,
                        "guidance_scale": guidance,
                        "generator": gen,
                        "output_type": "pil",
                    }
                    if engine == "ltx-i2v" and cond_img is not None:
                        kwargs["image"] = cond_img
                    if supports_decode_ts:
                        kwargs["decode_timestep"] = 0.05
                    if supports_cb:
                        kwargs["callback_on_step_end"] = _on_step_end

                    _update_job(
                        job_id,
                        status="running",
                        chunkIndex=chunk_idx + 1,
                        step=0,
                        totalSteps=steps,
                        progressPct=int(5 + (chunk_idx / total_chunks) * gen_span),
                        message=f"Generating chunk {chunk_idx + 1}/{total_chunks} ({num_frames} frames @ {width}x{height})...",
                    )

                    result = pipe(**kwargs)
                    raw_frames = result.frames[0]
                    chunk_frames: List[Image.Image] = [
                        f.convert("RGB") if isinstance(f, Image.Image) else Image.fromarray(np.asarray(f).astype("uint8")).convert("RGB")
                        for f in raw_frames
                    ]
                    if chunk_idx == 0:
                        all_frames.extend(chunk_frames)
                    else:
                        all_frames.extend(chunk_frames[1:])
                    cond_img = chunk_frames[-1]
                    _last_used_ts = time.time()

                    if torch.cuda.is_available():
                        peak_vram_mb = max(peak_vram_mb, int(torch.cuda.max_memory_allocated(0) / (1024 * 1024)))
                        torch.cuda.empty_cache()

                    if chunk_idx + 1 < total_chunks:
                        if CHUNK_COOLDOWN_SEC > 0:
                            _update_job(
                                job_id,
                                status="cooling",
                                message=f"Post-chunk cooldown ({CHUNK_COOLDOWN_SEC:.0f}s) after chunk {chunk_idx + 1}/{total_chunks}...",
                            )
                            time.sleep(CHUNK_COOLDOWN_SEC)
                        _wait_for_safe_thermals(job_id, f"post-chunk {chunk_idx + 1}", thermal_stats)

                mean_luma = _mean_luma(all_frames)
                if mean_luma >= 1.5:
                    break
                print(f"[video-gen] WARNING: meanLuma={mean_luma} on attempt {attempt + 1}; retrying with new seed...")

            if mean_luma < 1.5:
                raise RuntimeError(f"Black/NaN frames detected (meanLuma={mean_luma} < 1.5)")

            used_super_res = False
            if super_res == "realesrgan-x2":
                _wait_for_safe_thermals(job_id, "pre-upscale", thermal_stats)
                sr_t0 = time.time()
                _update_job(job_id, status="upscaling", progressPct=86, message="Loading RealESRGAN x2 upscaler...")
                all_frames = _upscale_frames_realesrgan(
                    all_frames,
                    job_id=job_id,
                    tile_size=384,
                    tile_pad=16,
                    thermal_stats=thermal_stats,
                )
                super_res_elapsed = round(time.time() - sr_t0, 2)
                used_super_res = True
                if torch.cuda.is_available():
                    peak_vram_mb = max(peak_vram_mb, int(torch.cuda.max_memory_allocated(0) / (1024 * 1024)))

        job_dir = JOBS_DIR / job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        out_mp4 = job_dir / "video.mp4"
        _update_job(job_id, status="encoding", progressPct=95, message="Encoding H.264 MP4...")
        _encode_mp4(
            all_frames,
            out_mp4,
            gen_fps=gen_fps,
            target_fps=target_fps,
            duration_sec=duration_sec,
            upscale_to=upscale_to,
            used_super_res=used_super_res,
        )

        elapsed_sec = round(time.time() - t0, 2)
        size_bytes = out_mp4.stat().st_size if out_mp4.exists() else 0
        metrics = {
            "meanLuma": mean_luma,
            "frameCount": len(all_frames),
            "chunks": total_chunks,
            "numFramesPerChunk": num_frames,
            "width": width,
            "height": height,
            "genFps": gen_fps,
            "targetFps": target_fps,
            "superRes": super_res if used_super_res else "none",
            "superResElapsedSec": super_res_elapsed,
            "upscaleTo": upscale_to,
            "peakVramMB": peak_vram_mb,
            "peakGpuTempC": thermal_stats["peakGpuTempC"],
            "peakCpuTempC": thermal_stats["peakCpuTempC"],
            "thermalPauses": thermal_stats["thermalPauses"],
            "thermalPauseSec": round(float(thermal_stats["thermalPauseSec"]), 1),
            "elapsedSec": elapsed_sec,
            "sizeBytes": size_bytes,
            "modelId": _loaded_model_id,
        }
        _update_job(
            job_id,
            status="completed",
            progressPct=100,
            message=f"Completed in {elapsed_sec}s (meanLuma={mean_luma}, peakVRAM={peak_vram_mb}MB, sr={metrics['superRes']})",
            outputPath=str(out_mp4),
            metrics=metrics,
            elapsedSec=elapsed_sec,
            completedAt=time.time(),
        )
    except Exception as exc:
        elapsed_sec = round(time.time() - t0, 2)
        err_msg = f"{type(exc).__name__}: {exc}"
        print(f"[video-gen] Job {job_id} FAILED after {elapsed_sec}s: {err_msg}")
        _update_job(
            job_id,
            status="failed",
            error=err_msg,
            message=err_msg,
            elapsedSec=elapsed_sec,
            completedAt=time.time(),
        )
    finally:
        finished_now = time.time()
        _last_job_finished_ts = finished_now
        if gpu_t0 is not None:
            _last_job_gpu_sec = max(0.0, finished_now - gpu_t0)
        _active_job_id = None
        _last_used_ts = finished_now
        with _state_lock:
            _inflight_job_ids.discard(job_id)


def _worker_loop() -> None:
    while True:
        job_id = _job_queue.get()
        try:
            _run_job(job_id)
        finally:
            _job_queue.task_done()


def _idle_watcher_loop() -> None:
    while True:
        time.sleep(15)
        if _active_job_id is not None or not _job_queue.empty():
            continue
        if _loaded_pipe is not None and (time.time() - _last_used_ts) >= IDLE_UNLOAD_SEC:
            if _gpu_lock.acquire(blocking=False):
                try:
                    if _loaded_pipe is not None and (time.time() - _last_used_ts) >= IDLE_UNLOAD_SEC:
                        print(f"[video-gen] Idle >= {IDLE_UNLOAD_SEC}s; unloading {_loaded_engine} to free GPU VRAM.")
                        _unload_pipeline_locked()
                finally:
                    _gpu_lock.release()


threading.Thread(target=_worker_loop, daemon=True).start()
threading.Thread(target=_idle_watcher_loop, daemon=True).start()


def _public_job(job: Dict[str, Any]) -> Dict[str, Any]:
    return {k: v for k, v in job.items() if not k.startswith("_")}


@app.get("/health")
def health() -> Dict[str, Any]:
    g = _gpu_info()
    with _state_lock:
        inflight_count = len(_inflight_job_ids)
    return {
        "ok": True,
        "service": "pocketcloud-video-gen",
        "version": "1.3.0",
        **g,
        "thermalGuard": _thermal_guard_config(),
        "loadedEngine": _loaded_engine,
        "loadedModelId": _loaded_model_id,
        "activeJobId": _active_job_id,
        "inflightCount": inflight_count,
        "lastJobFinishedAt": _last_job_finished_ts or None,
        "queueDepth": _job_queue.qsize(),
        "idleUnloadSec": IDLE_UNLOAD_SEC,
        "engines": ["ltx-i2v", "wan-t2v"],
        "superResModes": ["none", "realesrgan-x2"],
    }


@app.post("/api/jobs", status_code=202)
def create_job(req: JobRequest) -> Dict[str, Any]:
    engine = req.engine.strip().lower()
    if engine not in ("ltx-i2v", "wan-t2v"):
        raise HTTPException(status_code=400, detail=f"Unsupported engine '{engine}'")
    if engine == "ltx-i2v" and not req.image_b64:
        raise HTTPException(status_code=400, detail="image_b64 keyframe is required for ltx-i2v (or use engine='wan-t2v')")

    job_id = f"lv-{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
    now = time.time()
    job = {
        "id": job_id,
        "status": "queued",
        "engine": engine,
        "prompt": req.prompt,
        "durationSec": req.duration_sec,
        "chunkSec": req.chunk_sec,
        "progressPct": 0,
        "chunkIndex": 0,
        "totalChunks": 0,
        "step": 0,
        "totalSteps": req.steps,
        "message": "Queued for GPU worker",
        "createdAt": now,
        "updatedAt": now,
        "error": None,
        "metrics": None,
        "_req": req.model_dump() if hasattr(req, "model_dump") else req.dict(),
    }
    with _state_lock:
        if len(_inflight_job_ids) >= MAX_INFLIGHT_JOBS:
            raise HTTPException(
                status_code=429,
                detail=(
                    f"Worker busy (strict concurrency=1, active={_active_job_id}, "
                    f"inflight={len(_inflight_job_ids)}/{MAX_INFLIGHT_JOBS})"
                ),
            )
        _inflight_job_ids.add(job_id)
        _jobs[job_id] = job
        _job_order.insert(0, job_id)
        del _job_order[50:]
    _job_queue.put(job_id)
    return {"ok": True, "jobId": job_id, "job": _public_job(job)}


@app.get("/api/jobs")
def list_jobs() -> Dict[str, Any]:
    with _state_lock:
        items = [_public_job(_jobs[jid]) for jid in _job_order if jid in _jobs]
    return {"ok": True, "jobs": items}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str) -> Dict[str, Any]:
    with _state_lock:
        job = _jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job not found")
        pub = _public_job(job)
    return {"ok": True, "job": pub}


@app.get("/api/jobs/{job_id}/video.mp4")
def get_job_video(job_id: str):
    with _state_lock:
        job = _jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job not found")
        out_path = job.get("outputPath")
    if not out_path or not Path(out_path).exists():
        raise HTTPException(status_code=404, detail="Video output not ready yet")
    return FileResponse(out_path, media_type="video/mp4", filename=f"{job_id}.mp4")


@app.post("/api/unload")
def unload_now() -> Dict[str, Any]:
    if _active_job_id is not None:
        return {"ok": False, "error": f"Job {_active_job_id} is currently running"}
    with _gpu_lock:
        unloaded = _unload_pipeline_locked()
    return {"ok": True, "unloaded": unloaded, **_gpu_info()}
