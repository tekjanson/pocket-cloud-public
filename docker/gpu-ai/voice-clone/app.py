import asyncio
import base64
import ctypes
import gc
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Dict, List, Optional

import httpx
import librosa
import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

DATA_DIR = Path(os.environ.get("VOICE_CLONE_DATA", "/data"))
VOICES_DIR = DATA_DIR / "voices"
DEFAULT_ENGINE = os.environ.get("VOICE_CLONE_ENGINE", "chatterbox").strip().lower() or "chatterbox"
IDLE_UNLOAD_SEC = max(30, int(os.environ.get("IDLE_UNLOAD_SEC", "300")))
WHISPER_URL = os.environ.get("WHISPER_URL", "http://pocketcloud-whisper-gpu:8787/inference")
WHISPER_FALLBACK_URL = os.environ.get("WHISPER_FALLBACK_URL", "http://host.docker.internal:8787/inference")
TARGET_SAMPLE_RATE = 24000

VOICES_DIR.mkdir(parents=True, exist_ok=True)

EMOTION_PRESETS: Dict[str, Dict[str, float]] = {
    "neutral": {"exaggeration": 0.56, "cfg_weight": 0.48, "temperature": 0.74, "speed": 1.00, "pitch_semitones": 0.0},
    "warm": {"exaggeration": 0.64, "cfg_weight": 0.46, "temperature": 0.75, "speed": 1.00, "pitch_semitones": 0.0},
    "curious": {"exaggeration": 0.70, "cfg_weight": 0.44, "temperature": 0.76, "speed": 1.01, "pitch_semitones": 0.0},
    "passionate": {"exaggeration": 0.76, "cfg_weight": 0.42, "temperature": 0.76, "speed": 1.01, "pitch_semitones": 0.0},
    "excited": {"exaggeration": 0.80, "cfg_weight": 0.40, "temperature": 0.78, "speed": 1.02, "pitch_semitones": 0.0},
    "hype": {"exaggeration": 0.84, "cfg_weight": 0.38, "temperature": 0.78, "speed": 1.03, "pitch_semitones": 0.0},
    "serious": {"exaggeration": 0.50, "cfg_weight": 0.54, "temperature": 0.70, "speed": 0.97, "pitch_semitones": 0.0},
    "sad": {"exaggeration": 0.54, "cfg_weight": 0.56, "temperature": 0.72, "speed": 0.96, "pitch_semitones": 0.0},
    "calm": {"exaggeration": 0.46, "cfg_weight": 0.54, "temperature": 0.70, "speed": 0.97, "pitch_semitones": 0.0},
    "whisper": {"exaggeration": 0.44, "cfg_weight": 0.56, "temperature": 0.70, "speed": 0.96, "pitch_semitones": 0.0},
    "skeptical": {"exaggeration": 0.52, "cfg_weight": 0.52, "temperature": 0.72, "speed": 0.98, "pitch_semitones": 0.0},
}


def slugify(value: str) -> str:
    cleaned = re.sub(r"[^a-z0-9_-]+", "-", str(value or "").strip().lower())
    cleaned = re.sub(r"-{2,}", "-", cleaned).strip("-_")
    return cleaned[:48] or f"voice-{uuid.uuid4().hex[:8]}"


def sanitize_voice_id(voice_id: str) -> str:
    if not voice_id or not re.match(r"^[a-zA-Z0-9_-]{1,64}$", voice_id):
        raise HTTPException(status_code=400, detail="Invalid voiceId")
    return voice_id


def _trim_host_memory() -> None:
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except Exception:
        pass


def sanitize_mood(mood: str) -> str:
    m = re.sub(r"[^a-z0-9_-]+", "", str(mood or "").strip().lower())
    if not m or len(m) > 32:
        raise HTTPException(status_code=400, detail="Invalid mood name")
    return m


def split_sentences(text: str, max_chars: int = 210) -> List[str]:
    clean = re.sub(r"\s+", " ", str(text or "")).strip()
    if not clean:
        return []
    raw_parts = re.split(r"(?<=[.!?])\s+", clean)
    chunks: List[str] = []
    current = ""
    for part in raw_parts:
        part = part.strip()
        if not part:
            continue
        if len(part) > max_chars:
            subparts = re.split(r"(?<=[,;:])\s+", part)
            for sub in subparts:
                sub = sub.strip()
                if not sub:
                    continue
                if len(current) + len(sub) + 1 <= max_chars:
                    current = f"{current} {sub}".strip()
                else:
                    if current:
                        chunks.append(current)
                    current = sub
            continue
        if len(current) + len(part) + 1 <= max_chars:
            current = f"{current} {part}".strip()
        else:
            if current:
                chunks.append(current)
            current = part
    if current:
        chunks.append(current)
    return chunks


def probe_duration_sec(wav_path: Path) -> float:
    info = sf.info(str(wav_path))
    if info.samplerate <= 0:
        return 0.0
    return round(float(info.frames) / float(info.samplerate), 3)


def trim_to_f5_window(wav_path: Path, max_ms: int = 10500) -> float:
    """Keep reference audio cleanly <=10.5s so both F5-TTS and Chatterbox clone accurately without cutoff."""
    from pydub import AudioSegment, silence

    aseg = AudioSegment.from_file(str(wav_path))
    if len(aseg) > max_ms:
        segs = silence.split_on_silence(
            aseg, min_silence_len=450, silence_thresh=-42, keep_silence=250, seek_step=10
        )
        if len(segs) <= 1:
            segs = silence.split_on_silence(
                aseg, min_silence_len=150, silence_thresh=-36, keep_silence=150, seek_step=10
            )
        picked = AudioSegment.silent(duration=0)
        for seg in segs:
            if len(picked) >= 5500 and len(picked) + len(seg) > max_ms:
                break
            if len(picked) + len(seg) <= max_ms:
                picked += seg
            elif len(picked) == 0:
                picked = seg[:max_ms]
                break
            else:
                break
        if len(picked) >= 3000:
            aseg = picked
        if len(aseg) > max_ms:
            aseg = aseg[:max_ms]
    aseg = aseg + AudioSegment.silent(duration=50)
    aseg.set_channels(1).set_frame_rate(TARGET_SAMPLE_RATE).export(str(wav_path), format="wav")
    return probe_duration_sec(wav_path)


def normalize_reference_audio(src_path: Path, dst_path: Path) -> float:
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(src_path),
        "-t",
        "25",
        "-af",
        "highpass=f=80,silenceremove=start_periods=1:start_silence=0.15:start_threshold=-45dB,loudnorm=I=-16:TP=-1.5:LRA=11",
        "-ac",
        "1",
        "-ar",
        str(TARGET_SAMPLE_RATE),
        "-c:a",
        "pcm_s16le",
        str(dst_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0 or not dst_path.exists():
        raise HTTPException(status_code=400, detail=f"ffmpeg audio normalization failed: {proc.stderr[-300:]}")
    dur = trim_to_f5_window(dst_path, max_ms=10500)
    if dur < 2.0:
        raise HTTPException(status_code=400, detail=f"Reference audio too short ({dur:.2f}s); provide at least 4-10 seconds of clear speech")
    return dur


def chain_atempo(factor: float) -> str:
    """Build safe ffmpeg atempo chain (each stage constrained to 0.5..2.0)."""
    f = max(0.35, min(2.8, float(factor)))
    parts: List[str] = []
    while f > 1.95:
        parts.append("atempo=1.95")
        f /= 1.95
    while f < 0.52:
        parts.append("atempo=0.52")
        f /= 0.52
    parts.append(f"atempo={f:.5f}")
    return ",".join(parts)


def apply_speed_and_pitch_ffmpeg(wav_path: Path, sr: int, speed: float, pitch_semitones: float) -> None:
    if abs(speed - 1.0) <= 0.015 and abs(pitch_semitones) <= 0.05:
        return
    pitch_ratio = float(2.0 ** (float(pitch_semitones) / 12.0))
    effective_tempo = max(0.45, min(2.2, float(speed) / max(0.5, pitch_ratio)))
    filters: List[str] = []
    if abs(pitch_semitones) > 0.05:
        shifted_sr = max(8000, int(round(sr * pitch_ratio)))
        filters.append(f"asetrate={shifted_sr}")
        filters.append(f"aresample={sr}")
    if abs(effective_tempo - 1.0) > 0.015:
        filters.append(chain_atempo(effective_tempo))
    if not filters:
        return
    out_tmp = wav_path.with_suffix(".ps.wav")
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(wav_path),
        "-af",
        ",".join(filters),
        "-ar",
        str(sr),
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        str(out_tmp),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode == 0 and out_tmp.exists() and out_tmp.stat().st_size > 44:
        out_tmp.replace(wav_path)
    else:
        out_tmp.unlink(missing_ok=True)


async def auto_transcribe(wav_path: Path) -> str:
    urls = [u for u in [WHISPER_URL, WHISPER_FALLBACK_URL] if u]
    data_bytes = wav_path.read_bytes()
    async with httpx.AsyncClient(timeout=45.0) as client:
        for url in urls:
            try:
                files = {"file": ("ref.wav", data_bytes, "audio/wav")}
                resp = await client.post(url, files=files, data={"response_format": "json"})
                if resp.status_code == 200:
                    payload = resp.json()
                    txt = re.sub(r"\s+", " ", str(payload.get("text") or "")).strip()
                    if txt:
                        return txt
            except Exception:
                continue
    return ""


class VoiceEngineManager:
    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._model = None
        self._loaded_engine: Optional[str] = None
        self._last_used = 0.0
        self._device = "cuda" if torch.cuda.is_available() else "cpu"

    def gpu_info(self) -> Dict[str, object]:
        cuda_ok = torch.cuda.is_available()
        info: Dict[str, object] = {
            "cudaAvailable": cuda_ok,
            "device": self._device,
            "gpuName": None,
            "vramTotalMb": 0,
            "vramFreeMb": 0,
            "loaded": self._model is not None,
            "loadedEngine": self._loaded_engine,
            "availableEngines": ["chatterbox", "f5tts"],
            "emotions": list(EMOTION_PRESETS.keys()),
        }
        if cuda_ok:
            try:
                free_b, total_b = torch.cuda.mem_get_info(0)
                info["gpuName"] = torch.cuda.get_device_name(0)
                info["vramTotalMb"] = int(total_b / (1024 * 1024))
                info["vramFreeMb"] = int(free_b / (1024 * 1024))
            except Exception:
                pass
        return info

    def _unload_sync(self) -> None:
        if self._model is not None:
            self._model = None
            self._loaded_engine = None
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            _trim_host_memory()

    def _load_chatterbox_sync(self):
        from huggingface_hub import snapshot_download
        from chatterbox.tts import ChatterboxTTS

        # Explicit token=False avoids HF LocalTokenNotFoundError on public repo
        ckpt_dir = snapshot_download(repo_id="ResembleAI/chatterbox", token=False)
        # Keep FP32 on Pascal GTX 1070 (sm_61) to avoid bfloat16 runtime failures
        return ChatterboxTTS.from_local(ckpt_dir, device=self._device)

    def _load_f5tts_sync(self):
        from f5_tts.api import F5TTS

        return F5TTS(model="F5TTS_v1_Base", device=self._device)

    def _ensure_loaded_sync(self, engine_name: str):
        target = (engine_name or DEFAULT_ENGINE).strip().lower()
        if target not in ("chatterbox", "f5tts"):
            target = DEFAULT_ENGINE if DEFAULT_ENGINE in ("chatterbox", "f5tts") else "chatterbox"

        if self._model is not None and self._loaded_engine == target:
            self._last_used = time.time()
            return self._model, target

        if self._model is not None and self._loaded_engine != target:
            self._unload_sync()

        if target == "chatterbox":
            self._model = self._load_chatterbox_sync()
        else:
            self._model = self._load_f5tts_sync()
        self._loaded_engine = target
        self._last_used = time.time()
        return self._model, target

    async def maybe_unload_idle(self) -> None:
        if self._model is None:
            return
        if time.time() - self._last_used < IDLE_UNLOAD_SEC:
            return
        async with self._lock:
            if self._model is not None and (time.time() - self._last_used >= IDLE_UNLOAD_SEC):
                self._unload_sync()

    async def synthesize(
        self,
        *,
        ref_wav: Path,
        ref_text: str,
        text: str,
        engine_name: Optional[str] = None,
        emotion: Optional[str] = None,
        exaggeration: Optional[float] = None,
        cfg_weight: Optional[float] = None,
        temperature: Optional[float] = None,
        pitch_semitones: Optional[float] = None,
        speed: Optional[float] = None,
        seed: int = -1,
        remove_silence: bool = False,
    ) -> tuple[bytes, float, int, str, str, float]:
        emo_key = str(emotion or "neutral").strip().lower()
        if emo_key not in EMOTION_PRESETS:
            emo_key = "neutral"
        preset = EMOTION_PRESETS[emo_key]

        use_exag = float(exaggeration) if exaggeration is not None else float(preset["exaggeration"])
        use_exag = max(0.15, min(1.8, use_exag))
        use_cfg = float(cfg_weight) if cfg_weight is not None else float(preset["cfg_weight"])
        use_cfg = max(0.10, min(0.95, use_cfg))
        use_temp = float(temperature) if temperature is not None else float(preset["temperature"])
        use_temp = max(0.35, min(1.3, use_temp))
        use_speed = float(speed) if speed is not None else float(preset["speed"])
        use_speed = max(0.7, min(1.4, use_speed))
        use_pitch = float(pitch_semitones) if pitch_semitones is not None else float(preset["pitch_semitones"])
        use_pitch = max(-4.0, min(4.0, use_pitch))

        use_engine = (engine_name or DEFAULT_ENGINE).strip().lower()
        max_chunk = 210 if use_engine == "chatterbox" else 230
        chunks = split_sentences(text, max_chars=max_chunk)
        if not chunks:
            raise HTTPException(status_code=400, detail="Text is empty")
        use_seed = int(seed) if seed is not None and int(seed) >= 0 else int(time.time() * 1000) % 2147483647

        async with self._lock:
            def _run_sync() -> tuple[bytes, float, str]:
                model, active_engine = self._ensure_loaded_sync(use_engine)
                segments: List[np.ndarray] = []
                sr_out = int(getattr(model, "sr", TARGET_SAMPLE_RATE) or TARGET_SAMPLE_RATE)
                gap_len = int(sr_out * 0.12)
                gap = np.zeros(gap_len, dtype=np.float32)

                if active_engine == "chatterbox":
                    for idx, chunk in enumerate(chunks):
                        chunk_seed = use_seed + idx
                        torch.manual_seed(chunk_seed)
                        if torch.cuda.is_available():
                            torch.cuda.manual_seed_all(chunk_seed)
                        with torch.inference_mode():
                            wav_t = model.generate(
                                chunk,
                                audio_prompt_path=str(ref_wav),
                                exaggeration=use_exag,
                                cfg_weight=use_cfg,
                                temperature=use_temp,
                            )
                        arr = wav_t.squeeze().detach().cpu().numpy().astype(np.float32)
                        if arr.ndim > 1:
                            arr = np.mean(arr, axis=0)
                        try:
                            trimmed, _ = librosa.effects.trim(arr, top_db=36)
                            if trimmed.size > int(sr_out * 0.12):
                                pad_s = np.zeros(int(sr_out * 0.03), dtype=np.float32)
                                arr = np.concatenate([pad_s, trimmed, pad_s])
                        except Exception:
                            pass
                        if idx > 0:
                            segments.append(gap)
                        segments.append(arr)
                else:
                    ref_dur = max(1.0, probe_duration_sec(ref_wav))
                    ref_cps = len(ref_text.encode("utf-8")) / ref_dur
                    rate_for_fix = 15.2 if ref_cps > 21.0 or ref_cps < 6.0 else None
                    for idx, chunk in enumerate(chunks):
                        chunk_seed = use_seed + idx
                        fix_dur = None
                        if rate_for_fix is not None:
                            fix_dur = ref_dur + max(1.0, len(chunk.encode("utf-8")) / rate_for_fix / use_speed)
                        wav, sr, _ = model.infer(
                            ref_file=str(ref_wav),
                            ref_text=ref_text,
                            gen_text=chunk,
                            speed=use_speed,
                            seed=chunk_seed,
                            fix_duration=fix_dur,
                            remove_silence=bool(remove_silence),
                        )
                        arr = np.asarray(wav, dtype=np.float32)
                        if arr.ndim > 1:
                            arr = np.mean(arr, axis=0)
                        sr_out = int(sr or TARGET_SAMPLE_RATE)
                        if idx > 0:
                            cur_gap = np.zeros(int(sr_out * 0.14), dtype=np.float32)
                            segments.append(cur_gap)
                        segments.append(arr)

                merged = np.concatenate(segments) if len(segments) > 1 else segments[0]
                peak = float(np.max(np.abs(merged))) if merged.size else 0.0
                if peak > 0.98:
                    merged = merged * (0.95 / peak)

                with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
                    tmp_path = Path(tf.name)
                try:
                    sf.write(str(tmp_path), merged, sr_out, subtype="PCM_16")
                    if active_engine == "chatterbox":
                        apply_speed_and_pitch_ffmpeg(tmp_path, sr_out, use_speed, use_pitch)
                    elif abs(use_pitch) > 0.05:
                        apply_speed_and_pitch_ffmpeg(tmp_path, sr_out, 1.0, use_pitch)
                    wav_bytes = tmp_path.read_bytes()
                    dur = probe_duration_sec(tmp_path)
                    return wav_bytes, dur, active_engine
                finally:
                    tmp_path.unlink(missing_ok=True)
                    self._last_used = time.time()

            wav_bytes, dur, active_engine = await asyncio.to_thread(_run_sync)
            return wav_bytes, dur, use_seed, active_engine, emo_key, use_exag


engine = VoiceEngineManager()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    stop_event = asyncio.Event()

    async def reaper():
        while not stop_event.is_set():
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=30.0)
            except asyncio.TimeoutError:
                await engine.maybe_unload_idle()

    task = asyncio.create_task(reaper())
    try:
        yield
    finally:
        stop_event.set()
        task.cancel()


app = FastAPI(title="Pocket Cloud Voice Clone Service", version="1.2.0", lifespan=lifespan)


def load_voice_meta(voice_id: str) -> Dict[str, object]:
    vid = sanitize_voice_id(voice_id)
    vdir = VOICES_DIR / vid
    meta_path = vdir / "meta.json"
    ref_path = vdir / "ref.wav"
    if not meta_path.exists() or not ref_path.exists():
        raise HTTPException(status_code=404, detail=f"Voice '{vid}' not found")
    return json.loads(meta_path.read_text(encoding="utf-8"))


def list_all_voices() -> List[Dict[str, object]]:
    out = []
    if not VOICES_DIR.exists():
        return out
    for entry in sorted(VOICES_DIR.iterdir()):
        meta_path = entry / "meta.json"
        if entry.is_dir() and meta_path.exists():
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
                moods = []
                for f in sorted(entry.glob("ref_*.wav")):
                    m = f.stem.replace("ref_", "", 1)
                    if m and m != "orig":
                        moods.append(m)
                meta["moodClips"] = moods
                out.append(meta)
            except Exception:
                pass
    return out


class SynthesizeRequest(BaseModel):
    voiceId: str = Field(..., min_length=1)
    text: str = Field(..., min_length=1)
    engine: Optional[str] = None
    emotion: Optional[str] = None
    exaggeration: Optional[float] = Field(None, ge=0.1, le=2.0)
    cfgWeight: Optional[float] = Field(None, ge=0.1, le=1.0)
    temperature: Optional[float] = Field(None, ge=0.3, le=1.4)
    pitchSemitones: Optional[float] = Field(None, ge=-4.0, le=4.0)
    speed: Optional[float] = Field(None, ge=0.7, le=1.4)
    seed: int = Field(-1)
    removeSilence: bool = Field(False)


@app.get("/health")
async def health():
    info = engine.gpu_info()
    voices = list_all_voices()
    return {
        "ok": True,
        "engine": DEFAULT_ENGINE,
        "voiceCount": len(voices),
        "idleUnloadSec": IDLE_UNLOAD_SEC,
        **info,
    }


@app.get("/v1/voices")
async def get_voices():
    return {"ok": True, "voices": list_all_voices()}


@app.post("/v1/voices")
async def create_voice(
    request: Request,
    name: Optional[str] = Form(None),
    voiceId: Optional[str] = Form(None),
    transcript: Optional[str] = Form(None),
    file: Optional[UploadFile] = File(None),
):
    raw_bytes = b""
    ext = ".wav"
    use_name = name
    use_vid = voiceId
    use_transcript = transcript

    ct = (request.headers.get("content-type") or "").lower()
    if "application/json" in ct:
        body = await request.json()
        use_name = body.get("name") or use_name
        use_vid = body.get("voiceId") or use_vid
        use_transcript = body.get("transcript") or use_transcript
        b64 = body.get("audioBase64") or body.get("audio") or ""
        if not b64:
            raise HTTPException(status_code=400, detail="Missing audioBase64")
        if "," in b64 and b64.startswith("data:"):
            b64 = b64.split(",", 1)[1]
        raw_bytes = base64.b64decode(b64)
        ext = str(body.get("ext") or ".wav")
        if not ext.startswith("."):
            ext = f".{ext}"
    else:
        if file is None:
            raise HTTPException(status_code=400, detail="Missing audio file")
        raw_bytes = await file.read()
        if file.filename and "." in file.filename:
            ext = "." + file.filename.rsplit(".", 1)[1].lower()

    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Empty audio payload")

    display_name = str(use_name or use_vid or "My Voice").strip()
    vid = sanitize_voice_id(use_vid or slugify(display_name))
    vdir = VOICES_DIR / vid
    vdir.mkdir(parents=True, exist_ok=True)
    ref_wav = vdir / "ref.wav"

    with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as tf:
        tf.write(raw_bytes)
        tmp_in = Path(tf.name)

    try:
        dur = normalize_reference_audio(tmp_in, ref_wav)
    finally:
        tmp_in.unlink(missing_ok=True)

    clean_transcript = str(use_transcript or "").strip()
    if not clean_transcript:
        clean_transcript = await auto_transcribe(ref_wav)

    meta = {
        "id": vid,
        "name": display_name,
        "transcript": clean_transcript,
        "durationSec": dur,
        "speakingRateCps": round(len(clean_transcript) / max(dur, 0.5), 2),
        "sampleRate": TARGET_SAMPLE_RATE,
        "engine": DEFAULT_ENGINE,
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    (vdir / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return JSONResponse({"ok": True, "voice": meta}, status_code=201)


@app.post("/v1/voices/{voice_id}/moods/{mood}")
async def upload_voice_mood(voice_id: str, mood: str, request: Request):
    meta = load_voice_meta(voice_id)
    vid = meta["id"]
    m = sanitize_mood(mood)
    body = await request.json()
    b64 = body.get("audioBase64") or body.get("audio") or ""
    if not b64:
        raise HTTPException(status_code=400, detail="Missing audioBase64")
    if "," in b64 and b64.startswith("data:"):
        b64 = b64.split(",", 1)[1]
    raw_bytes = base64.b64decode(b64)
    ext = str(body.get("ext") or ".wav")
    if not ext.startswith("."):
        ext = f".{ext}"

    vdir = VOICES_DIR / vid
    mood_wav = vdir / f"ref_{m}.wav"
    with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as tf:
        tf.write(raw_bytes)
        tmp_in = Path(tf.name)
    try:
        dur = normalize_reference_audio(tmp_in, mood_wav)
    finally:
        tmp_in.unlink(missing_ok=True)

    return {"ok": True, "voiceId": vid, "mood": m, "durationSec": dur}


@app.post("/v1/voices/{voice_id}/recalibrate")
async def recalibrate_voice(voice_id: str):
    meta = load_voice_meta(voice_id)
    vid = meta["id"]
    vdir = VOICES_DIR / vid
    ref_wav = vdir / "ref.wav"
    orig_wav = vdir / "ref_orig.wav"
    if not orig_wav.exists():
        shutil.copy2(ref_wav, orig_wav)
    dur = normalize_reference_audio(orig_wav, ref_wav)
    clean_transcript = await auto_transcribe(ref_wav)
    if clean_transcript:
        meta["transcript"] = clean_transcript
    meta["durationSec"] = dur
    meta["speakingRateCps"] = round(len(meta.get("transcript", "")) / max(dur, 0.5), 2)
    meta["recalibratedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    (vdir / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return {"ok": True, "voice": meta}


@app.delete("/v1/voices/{voice_id}")
async def delete_voice(voice_id: str):
    vid = sanitize_voice_id(voice_id)
    vdir = VOICES_DIR / vid
    if not vdir.exists():
        raise HTTPException(status_code=404, detail=f"Voice '{vid}' not found")
    shutil.rmtree(vdir)
    return {"ok": True, "deleted": vid}


@app.post("/v1/synthesize")
async def synthesize(req: SynthesizeRequest):
    meta = load_voice_meta(req.voiceId)
    vid = meta["id"]
    vdir = VOICES_DIR / vid
    ref_wav = vdir / "ref.wav"

    # Prefer optional mood-specific reference clip when uploaded (e.g. ref_excited.wav, ref_sad.wav)
    if req.emotion:
        m = re.sub(r"[^a-z0-9_-]+", "", req.emotion.strip().lower())
        mood_candidate = vdir / f"ref_{m}.wav"
        alt_dir_candidate = VOICES_DIR / f"{vid}-{m}" / "ref.wav"
        if mood_candidate.exists():
            ref_wav = mood_candidate
        elif alt_dir_candidate.exists():
            ref_wav = alt_dir_candidate

    ref_text = str(meta.get("transcript") or "").strip()
    if not ref_text:
        ref_text = await auto_transcribe(ref_wav)
        if ref_text:
            meta["transcript"] = ref_text
            (vdir / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    wav_bytes, dur, used_seed, active_engine, emo_key, used_exag = await engine.synthesize(
        ref_wav=ref_wav,
        ref_text=ref_text,
        text=req.text,
        engine_name=req.engine,
        emotion=req.emotion,
        exaggeration=req.exaggeration,
        cfg_weight=req.cfgWeight,
        temperature=req.temperature,
        pitch_semitones=req.pitchSemitones,
        speed=req.speed,
        seed=req.seed,
        remove_silence=req.removeSilence,
    )
    return Response(
        content=wav_bytes,
        media_type="audio/wav",
        headers={
            "X-Audio-Duration-Sec": str(dur),
            "X-Voice-Engine": active_engine,
            "X-Voice-Emotion": emo_key,
            "X-Exaggeration": str(round(used_exag, 3)),
            "X-Seed": str(used_seed),
            "X-Voice-Id": str(vid),
        },
    )
