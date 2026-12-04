#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="$SCRIPT_DIR/build"
IMAGE_NAME="pocketcloud-esp32-ble-proxy-builder:latest"
REBUILD=0

for arg in "$@"; do
  case "$arg" in
    --rebuild-image) REBUILD=1 ;;
  esac
done

mkdir -p "$BUILD_DIR"

if [ "$REBUILD" -eq 1 ] || ! docker image inspect "$IMAGE_NAME" >/dev/null 2>&1; then
  echo "[esp32-ble-proxy] Building PlatformIO Docker image..."
  docker build -t "$IMAGE_NAME" "$SCRIPT_DIR"
fi

echo "[esp32-ble-proxy] Compiling firmware & merging factory image (0x0)..."
docker run --rm \
  -v "$SCRIPT_DIR/src:/src/src:ro" \
  -v "$SCRIPT_DIR/platformio.ini:/src/platformio.ini:ro" \
  -v "$BUILD_DIR:/out" \
  "$IMAGE_NAME" bash -c '
  set -e
  pio run -e esp32cam
  PIO_DIR="/src/.pio/build/esp32cam"
  BOOT_APP0=$(find /root/.platformio/packages/framework-arduinoespressif32 -name boot_app0.bin | head -n1)
  cp "$PIO_DIR/firmware.bin" /out/esp32-ble-proxy-app.bin
  python3 -m esptool --chip esp32 merge-bin \
    -o /out/esp32-ble-proxy-factory.bin \
    --flash-mode dio --flash-freq 40m --flash-size 4MB \
    0x1000 "$PIO_DIR/bootloader.bin" \
    0x8000 "$PIO_DIR/partitions.bin" \
    0xe000 "$BOOT_APP0" \
    0x10000 "$PIO_DIR/firmware.bin"
'

ls -lh "$BUILD_DIR"/esp32-ble-proxy-*.bin
