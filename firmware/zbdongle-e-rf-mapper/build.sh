#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
IMAGE_NAME="${ZBDONGLE_BUILDER_IMAGE:-pocketcloud-zbdongle-e-builder:latest}"

echo "[rf-mapper-fw] Building Docker image ($IMAGE_NAME)..."
docker build -t "$IMAGE_NAME" "$SCRIPT_DIR"

echo "[rf-mapper-fw] Compiling pocketcloud-rf-mapper.gbl..."
mkdir -p "$SCRIPT_DIR/build"
docker run --rm \
  --user "$(id -u):$(id -g)" \
  -v "$SCRIPT_DIR:/src" \
  "$IMAGE_NAME" \
  make -C /src all

ls -lh "$SCRIPT_DIR/build/pocketcloud-rf-mapper.gbl" "$SCRIPT_DIR/build/pocketcloud-rf-mapper.elf"
