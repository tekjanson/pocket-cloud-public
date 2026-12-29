#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_BIN="$SCRIPT_DIR/build/esp32-obd-bridge-app.bin"
HOST="${1:-${OBD_BRIDGE_HOST:-pocket-obd.local}}"
ESP_FLASHER_URL="${ESP_FLASHER_URL:-http://127.0.0.1:3800}"

if [ "${SKIP_BUILD:-0}" != "1" ]; then
  "$SCRIPT_DIR/build.sh"
fi

if [ ! -f "$APP_BIN" ]; then
  echo "Missing $APP_BIN" >&2
  exit 1
fi

echo "[deploy-ota] Target host: $HOST"
if curl -fsS --max-time 3 "$ESP_FLASHER_URL/api/firmware" >/dev/null 2>&1; then
  echo "[deploy-ota] Uploading firmware to Pocket Cloud esp-flasher ($ESP_FLASHER_URL)..."
  UPLOAD_JSON=$(curl -fsS -X POST "$ESP_FLASHER_URL/api/firmware/upload" \
    -H "Content-Type: application/octet-stream" \
    -H "x-filename: esp32-obd-bridge-app.bin" \
    -H "x-name: ESP32-CAM Classic BT OBD-II Bridge" \
    -H "x-chip-hint: ESP32" \
    -H "x-offset: 0x10000" \
    --data-binary "@$APP_BIN")
  FW_ID=$(python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["firmware"]["id"])' <<< "$UPLOAD_JSON")
  echo "[deploy-ota] Uploaded firmwareId=$FW_ID; flashing via Wi-Fi OTA..."
  curl -fsS -X POST "$ESP_FLASHER_URL/api/ota/flash" \
    -H "Content-Type: application/json" \
    -d "{\"host\":\"$HOST\",\"protocol\":\"esphome\",\"firmwareId\":\"$FW_ID\"}"
  echo ""
else
  echo "[deploy-ota] esp-flasher offline; flashing directly via HTTP POST http://$HOST/update..."
  curl -fsS -F "update=@$APP_BIN" "http://$HOST/update"
  echo ""
fi

echo "[deploy-ota] Waiting for reboot..."
for i in $(seq 1 35); do
  sleep 1
  if HEALTH=$(curl -fsS --max-time 3 "http://$HOST/health" 2>/dev/null); then
    echo "[deploy-ota] Node online after ${i}s:"
    echo "$HEALTH"
    exit 0
  fi
done

echo "[deploy-ota] Timed out waiting for http://$HOST/health after OTA." >&2
exit 1
