FROM pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/data/hf-cache \
    TORCH_HOME=/data/torch-cache \
    VIDEO_GEN_DATA=/data \
    IDLE_UNLOAD_SEC=180 \
    PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    git \
    curl \
    libgl1 \
    libglib2.0-0 \
 && rm -rf /var/lib/apt/lists/*

# Pin torch + torchvision to 2.6.0+cu124 for NVIDIA GTX 1070 (Pascal sm_61).
# PyTorch 2.7+ CUDA 12.8 drops sm_61 kernels.
RUN python -c "import torch, torchvision; open('/tmp/constraints.txt','w').write(f'torch=={torch.__version__.split(\"+\")[0]}\ntorchvision=={torchvision.__version__.split(\"+\")[0]}\n')" && \
    pip install --no-cache-dir -c /tmp/constraints.txt \
      fastapi \
      "uvicorn[standard]" \
      python-multipart \
      "diffusers>=0.32.2" \
      "transformers>=4.49.0" \
      "accelerate>=1.2.0" \
      "safetensors>=0.4.5" \
      sentencepiece \
      protobuf \
      imageio \
      imageio-ffmpeg \
      Pillow \
      spandrel \
      "numpy<2" && \
    python -c "import spandrel; from diffusers import LTXImageToVideoPipeline; print('LTXImageToVideoPipeline + spandrel OK')" && \
    rm -f /tmp/constraints.txt

WORKDIR /app
COPY app.py /app/app.py

VOLUME ["/data"]
EXPOSE 8883

CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8883"]
