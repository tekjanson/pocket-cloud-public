#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="$SCRIPT_DIR/build"
IMAGE_NAME="pocketcloud-atom-echo-builder:latest"

mkdir -p "$BUILD_DIR"

if ! docker image inspect "$IMAGE_NAME" >/dev/null 2>&1; then
  echo "Missing Docker image $IMAGE_NAME" >&2
  exit 1
fi

echo "[atom-echo-drone-bridge] Building Proxy + Scout firmwares..."
docker run --rm \
  -v "$SCRIPT_DIR/src:/src/src:ro" \
  -v "$SCRIPT_DIR/platformio.ini:/src/platformio.ini:ro" \
  -v "$BUILD_DIR:/out" \
  "$IMAGE_NAME" bash -c '
  set -e
  BOOT_APP0=$(find /root/.platformio/packages/framework-arduinoespressif32 -name boot_app0.bin | head -n1)

  build_role() {
    local name="$1"
    local env_name="$2"
    local pio_dir="/src/.pio/build/${env_name}"
    echo "[build] Compiling $name (-e $env_name)..."
    rm -rf "$pio_dir/src"
    pio run -e "$env_name"
    cp "$pio_dir/firmware.bin" "/out/atom-echo-drone-${name}-app.bin"
    python3 -m esptool --chip esp32 merge_bin \
      -o "/out/atom-echo-drone-${name}-factory.bin" \
      --flash_mode dio --flash_freq 40m --flash_size 4MB \
      0x1000 "$pio_dir/bootloader.bin" \
      0x8000 "$pio_dir/partitions.bin" \
      0xe000 "$BOOT_APP0" \
      0x10000 "$pio_dir/firmware.bin"
  }

  build_role proxy m5stack-atom-proxy
  build_role scout m5stack-atom-scout
'

ls -lh "$BUILD_DIR"/atom-echo-drone-*.bin
