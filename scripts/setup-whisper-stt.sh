#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
MODEL_DIR="$HOME/.cluster/whisper/models"
MODEL_FILE="$MODEL_DIR/ggml-base.en.bin"
MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin"
IMAGE_NAME="pocketcloud-whisper:latest"
CONTAINER_NAME="pocketcloud-whisper"
PORT="${WHISPER_PORT:-8787}"
THREADS="${WHISPER_THREADS:-6}"
REBUILD=0

for arg in "$@"; do
  case "$arg" in
    --rebuild) REBUILD=1 ;;
  esac
done

mkdir -p "$MODEL_DIR"

if [ ! -f "$MODEL_FILE" ] || [ ! -s "$MODEL_FILE" ]; then
  echo "[whisper-stt] Downloading ggml-base.en.bin..."
  curl -fL --progress-bar "$MODEL_URL" -o "${MODEL_FILE}.tmp"
  mv "${MODEL_FILE}.tmp" "$MODEL_FILE"
fi

if [ "$REBUILD" -eq 1 ] || ! docker image inspect "$IMAGE_NAME" >/dev/null 2>&1; then
  echo "[whisper-stt] Building $IMAGE_NAME..."
  docker build -t "$IMAGE_NAME" "$REPO_ROOT/docker/whisper-stt"
fi

docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true

echo "[whisper-stt] Starting $CONTAINER_NAME on 127.0.0.1:${PORT}..."
docker run -d \
  --name "$CONTAINER_NAME" \
  --restart unless-stopped \
  -p "127.0.0.1:${PORT}:8787" \
  -v "$MODEL_DIR:/models:ro" \
  "$IMAGE_NAME" \
  --host 0.0.0.0 --port 8787 -m /models/ggml-base.en.bin -t "$THREADS" >/dev/null

echo -n "[whisper-stt] Waiting for health check"
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    echo " OK"
    curl -fsS "http://127.0.0.1:${PORT}/health"
    echo ""
    exit 0
  fi
  echo -n "."
  sleep 1
done

echo " FAILED"
docker logs --tail 40 "$CONTAINER_NAME" >&2 || true
exit 1
