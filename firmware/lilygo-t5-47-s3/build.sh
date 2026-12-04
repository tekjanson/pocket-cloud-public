#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="$SCRIPT_DIR/build"
IMAGE_NAME="pocketcloud-lilygo-t5-s3-builder:latest"

mkdir -p "$BUILD_DIR"

if ! docker image inspect "$IMAGE_NAME" >/dev/null 2>&1 || [ "${REBUILD_IMAGE:-0}" = "1" ]; then
  echo "[lilygo-t5-47-s3] Building Docker builder image ($IMAGE_NAME)..."
  docker build -t "$IMAGE_NAME" "$SCRIPT_DIR"
fi

echo "[lilygo-t5-47-s3] Compiling firmware & merging ESP32-S3 factory image (0x0)..."
docker run --rm \
  -v "$SCRIPT_DIR/boards:/src/boards:ro" \
  -v "$SCRIPT_DIR/partitions_ota_16mb.csv:/src/partitions_ota_16mb.csv:ro" \
  -v "$SCRIPT_DIR/platformio.ini:/src/platformio.ini:ro" \
  -v "$SCRIPT_DIR/src:/src/src:ro" \
  -v "$BUILD_DIR:/out" \
  "$IMAGE_NAME" bash -c '
  set -e
  pio run -e T5-ePaper-S3
  PIO_DIR="/src/.pio/build/T5-ePaper-S3"
  BOOT_APP0=$(find /root/.platformio/packages/framework-arduinoespressif32 -name boot_app0.bin | head -n1)
  cp "$PIO_DIR/firmware.bin" /out/lilygo-t5-47-s3-app.bin
  python3 -m esptool --chip esp32s3 merge-bin \
    -o /out/lilygo-t5-47-s3-factory.bin \
    --flash-mode dio --flash-freq 80m --flash-size 16MB \
    0x0 "$PIO_DIR/bootloader.bin" \
    0x8000 "$PIO_DIR/partitions.bin" \
    0xe000 "$BOOT_APP0" \
    0x10000 "$PIO_DIR/firmware.bin"
'

ls -lh "$BUILD_DIR"/lilygo-t5-47-s3-*.bin
