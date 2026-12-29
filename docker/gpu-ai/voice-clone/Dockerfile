FROM pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/data/hf-cache \
    TORCH_HOME=/data/torch-cache \
    VOICE_CLONE_DATA=/data \
    VOICE_CLONE_ENGINE=chatterbox

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    ffmpeg \
    libsndfile1 \
    git \
    curl \
 && rm -rf /var/lib/apt/lists/*

# Keep torch/torchaudio pinned to 2.6.0+cu124 for NVIDIA GTX 1070 (Pascal sm_61)
# Pin shared runtime deps directly so both Chatterbox 0.1.6 and F5-TTS coexist without gradio/torchcodec backtracking
RUN python -c "import torch, torchaudio; open('/tmp/constraints.txt','w').write(f'torch=={torch.__version__.split(\"+\")[0]}\ntorchaudio=={torchaudio.__version__.split(\"+\")[0]}\n')" && \
    pip install --no-cache-dir -c /tmp/constraints.txt \
      fastapi \
      "uvicorn[standard]" \
      python-multipart \
      soundfile \
      numpy==1.26.4 \
      "pyarrow>=14,<18" \
      httpx \
      accelerate \
      cached_path \
      click \
      conformer==0.3.2 \
      datasets \
      diffusers==0.29.0 \
      "ema_pytorch>=0.5.2,<0.8" \
      huggingface_hub \
      "hydra-core>=1.3.0" \
      librosa==0.11.0 \
      matplotlib \
      omegaconf \
      pydub \
      pykakasi==2.3.0 \
      pyloudnorm \
      pypinyin \
      resemble-perth==1.0.1 \
      rjieba \
      s3tokenizer \
      safetensors==0.5.3 \
      spacy-pkuseg \
      tomli \
      torchdiffeq \
      "tqdm>=4.65.0" \
      transformers==4.46.3 \
      transformers_stream_generator \
      unidecode \
      vocos \
      wandb \
      einops \
      einx \
      "x_transformers==1.42.9" && \
    pip install --no-cache-dir --no-deps f5-tts chatterbox-tts==0.1.6 && \
    python -c "from chatterbox.tts import ChatterboxTTS; from f5_tts.api import F5TTS; print('BOTH ENGINES OK')" && \
    rm -f /tmp/constraints.txt

WORKDIR /app
COPY app.py /app/app.py

VOLUME ["/data"]
EXPOSE 8881

CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8881"]
