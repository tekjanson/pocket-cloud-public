#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_BIN="$SCRIPT_DIR/build/esp32-wifi-scout-app.bin"
PROXY_HOST="${1:-pocket-solar-proxy.local}"
ESP_FLASHER_URL="${ESP_FLASHER_URL:-http://127.0.0.1:3800}"

if [ "${SKIP_BUILD:-0}" != "1" ]; then
  "$SCRIPT_DIR/build.sh"
fi

if [ ! -f "$APP_BIN" ]; then
  echo "Missing $APP_BIN" >&2
  exit 1
fi

if curl -fsS --max-time 3 "$ESP_FLASHER_URL/api/firmware" >/dev/null 2>&1; then
  echo "[deploy-ble-ota] Registering $APP_BIN in Pocket Cloud esp-flasher..."
  curl -fsS -X POST "$ESP_FLASHER_URL/api/firmware/upload" \
    -H "Content-Type: application/octet-stream" \
    -H "x-filename: esp32-wifi-scout-app.bin" \
    -H "x-name: ESP32-CAM Wi-Fi Scout App (BLE-OTA)" \
    -H "x-chip-hint: ESP32" \
    -H "x-offset: 0x10000" \
    --data-binary "@$APP_BIN" >/dev/null || true
fi

echo "[deploy-ble-ota] Pushing $APP_BIN to pocket-solar-scout via BLE relay $PROXY_HOST..."
"$SCRIPT_DIR/../esp32-ble-proxy/ble-probe.py" --host "$PROXY_HOST" scout ota "$APP_BIN"
