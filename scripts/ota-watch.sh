#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKETCH_DIR="$REPO_ROOT/firmware/waveshare-amoled-206-watch"
BUILD_DIR="$SKETCH_DIR/build"
FQBN="esp32:esp32:esp32c6:PartitionScheme=zigbee_16MB,FlashSize=16M,ZigbeeMode=ed,CDCOnBoot=cdc"
MQTT_HOST="${MQTT_HOST:-pocket-cloud.local}"
MQTT_PORT="${MQTT_PORT:-1883}"
CHANNEL="amoled-206"
DEFAULT_VER="$(sed -n 's/.*#define FW_VERSION "\([^"]*\)".*/\1/p' "$SKETCH_DIR/config.h" | head -n 1 || true)"
VERSION="${FW_VERSION:-${DEFAULT_VER:-2.1.0}}"

# Default mode is direct Wi-Fi Push OTA (fast, reliable, no esp-flasher round-trip)
MODE="push"
USB_PORT=""
PUSH_IP=""
SYNC_FLASHER=0
SKIP_UPLOAD=0
SKIP_BUILD=0
NO_TRIGGER=0
NO_VERIFY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --push)
      MODE="push"
      if [[ $# -gt 1 && "$2" != --* ]]; then
        PUSH_IP="$2"
        shift
      fi
      shift
      ;;
    --usb)
      MODE="usb"
      if [[ $# -gt 1 && "$2" != --* ]]; then
        USB_PORT="$2"
        shift
      fi
      shift
      ;;
    --pull|--mqtt)
      MODE="mqtt"
      SYNC_FLASHER=1
      shift
      ;;
    --sync-flasher)
      SYNC_FLASHER=1
      shift
      ;;
    --no-trigger)
      NO_TRIGGER=1
      shift
      ;;
    --skip-upload)
      SKIP_UPLOAD=1
      SYNC_FLASHER=0
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --no-verify)
      NO_VERIFY=1
      shift
      ;;
    --version)
      VERSION="${2:?Missing version value}"
      shift 2
      ;;
    -h|--help)
      cat <<EOF
Usage: $0 [OPTIONS]

Modes (default: --push with auto-discovery):
  --push [IP]     Direct Wi-Fi Push OTA to POST http://<IP>/update (auto-discovers mDNS -> MQTT)
  --usb [PORT]    Flash directly over USB-C serial
  --pull|--mqtt   Legacy pull-OTA fallback (uploads to esp-flasher & triggers MQTT pull)

Options:
  --sync-flasher  Also upload compiled .bin to esp-flasher nodes (always on for --pull/--mqtt)
  --skip-build    Reuse existing build binary without recompiling
  --skip-upload   Do not upload to esp-flasher nodes
  --no-trigger    Build/sync only; do not flash the watch
  --no-verify     Skip post-push reboot verification poll
  --version VER   Override firmware version string (default: ${VERSION})
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1 (try --help)" >&2
      exit 1
      ;;
  esac
done

BIN_PATH="$BUILD_DIR/waveshare-amoled-206-watch.ino.bin"

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  LOCAL_SECRETS="$SKETCH_DIR/local_secrets.h"
  if node -e '
const fs = require("fs");
const path = require("path");
const { createVaultClient } = require(path.join(process.argv[1], "shared/vault"));
const esc = (s) => String(s || "").replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
(async () => {
  try {
    const vault = createVaultClient();
    const secret = await vault.resolveSecret("house-wifi", { source: "waymark" });
    if (!secret || !secret.password) { process.exit(2); }
    const ssid = secret.username || process.env.WIFI_SSID || "";
    const hdr = `// Auto-generated from Waymark Secret Vault (house-wifi) — git-ignored\n#pragma once\n#define WIFI_SSID "${esc(ssid)}"\n#define WIFI_PASS "${esc(secret.password)}"\n`;
    fs.writeFileSync(process.argv[2], hdr, { mode: 0o600 });
    fs.chmodSync(process.argv[2], 0o600);
    console.log("==> Hydrated local_secrets.h from Waymark Vault (house-wifi, SSID=" + ssid + ")");
  } catch (err) {
    console.warn("==> Vault house-wifi unavailable (" + err.message + "); continuing without rewriting local_secrets.h");
  }
})();
' "$REPO_ROOT" "$LOCAL_SECRETS"; then
    :
  fi
  echo "==> Compiling PocketCloud Watch v${VERSION} (${FQBN})..."
  mkdir -p "$BUILD_DIR"
  arduino-cli compile \
    --fqbn "$FQBN" \
    --build-property "compiler.cpp.extra_flags=-DFW_VERSION=\"${VERSION}\"" \
    --output-dir "$BUILD_DIR" \
    "$SKETCH_DIR"
else
  echo "==> Skipping build (--skip-build set)"
fi

if [[ ! -f "$BIN_PATH" ]]; then
  echo "ERROR: Compiled binary not found at $BIN_PATH" >&2
  exit 1
fi
BIN_SIZE="$(stat -c%s "$BIN_PATH")"
echo "==> Binary: $BIN_PATH (${BIN_SIZE} bytes)"

if [[ "$SYNC_FLASHER" -eq 1 && "$SKIP_UPLOAD" -eq 0 ]]; then
  NODES="${ESP_FLASHER_NODES:-http://pocket-cloud.local:8080/esp-flasher}"
  UPLOADED=0
  for base in $NODES; do
    echo "==> Uploading to ${base} (channel '${CHANNEL}')..."
    if curl -fsS --max-time 15 -X POST "${base}/api/firmware/upload" \
      -H "Content-Type: application/octet-stream" \
      -H "X-Chip-Hint: ${CHANNEL}" \
      -H "X-Filename: pocketcloud-watch-${VERSION}.bin" \
      -H "X-Name: ${CHANNEL} ${VERSION}" \
      --data-binary "@${BIN_PATH}"; then
      echo ""
      UPLOADED=$((UPLOADED + 1))
    else
      echo "    (skipped unreachable node: ${base})"
    fi
  done
  if [[ "$UPLOADED" -eq 0 ]]; then
    echo "ERROR: Failed to upload firmware to any esp-flasher node." >&2
    exit 1
  fi
  echo "==> Synced firmware to ${UPLOADED} esp-flasher node(s)."
fi

if [[ "$NO_TRIGGER" -eq 1 ]]; then
  echo "==> Done (--no-trigger set)."
  exit 0
fi

resolve_watch_ip() {
  local ip=""
  if command -v avahi-resolve >/dev/null 2>&1; then
    ip="$(avahi-resolve -n pocketcloud-watch.local -4 2>/dev/null | awk '{print $2}' | head -n 1 || true)"
  fi
  if [[ -z "$ip" ]] && command -v getent >/dev/null 2>&1; then
    ip="$(getent ahostsv4 pocketcloud-watch.local 2>/dev/null | awk '{print $1}' | head -n 1 || true)"
  fi
  if [[ -z "$ip" ]] && command -v mosquitto_sub >/dev/null 2>&1; then
    local payload
    payload="$(timeout 3 mosquitto_sub -h "$MQTT_HOST" -p "$MQTT_PORT" -t "pocket-cloud/watch/${CHANNEL}/telemetry" -C 1 -W 2 2>/dev/null || true)"
    if [[ -n "$payload" ]]; then
      ip="$(node -e 'try{const d=JSON.parse(process.argv[1]);if(d.ip && d.ip!=="0.0.0.0")console.log(d.ip)}catch{}' "$payload" 2>/dev/null || true)"
    fi
  fi
  echo "$ip"
}

case "$MODE" in
  usb)
    PORT="${USB_PORT:-$(ls /dev/serial/by-id/*Espressif* /dev/serial/by-id/*USB_JTAG* 2>/dev/null | head -n 1 || true)}"
    if [[ -z "$PORT" ]]; then
      echo "ERROR: No Espressif USB device found. Plug in the watch or pass --usb /dev/ttyACM1." >&2
      exit 1
    fi
    echo "==> Flashing over USB: $PORT"
    arduino-cli upload --fqbn "$FQBN" -p "$PORT" --input-dir "$BUILD_DIR" "$SKETCH_DIR"
    ;;

  push)
    TARGET_IP="$PUSH_IP"
    if [[ -z "$TARGET_IP" ]]; then
      echo "==> Auto-discovering watch IP (mDNS -> retained MQTT telemetry)..."
      TARGET_IP="$(resolve_watch_ip)"
    fi
    if [[ -z "$TARGET_IP" ]]; then
      echo "ERROR: Could not find watch IP automatically." >&2
      echo "  - Pass the watch IP directly: $0 --push <WATCH_IP>" >&2
      echo "  - Or flash once over USB-C:   $0 --usb --skip-build" >&2
      exit 1
    fi

    echo "==> Pushing v${VERSION} (${BIN_SIZE} bytes) directly to http://${TARGET_IP}/update (raw stream)..."
    PUSH_RESP=""
    if PUSH_RESP="$(curl -fsS --max-time 90 -X POST "http://${TARGET_IP}/update" \
      -H "Content-Type: application/octet-stream" \
      -H "X-Firmware-Size: ${BIN_SIZE}" \
      --data-binary "@${BIN_PATH}" 2>&1)"; then
      echo "==> Push response: ${PUSH_RESP}"
    else
      echo "    (raw push failed: ${PUSH_RESP}; falling back to multipart for legacy firmware...)"
      PUSH_RESP="$(curl -fsS --max-time 90 -X POST "http://${TARGET_IP}/update" \
        -H "X-Firmware-Size: ${BIN_SIZE}" \
        -F "update=@${BIN_PATH}")"
      echo "==> Multipart push response: ${PUSH_RESP}"
    fi

    if [[ "$NO_VERIFY" -eq 0 ]]; then
      echo "==> Waiting for watch to reboot and confirm http://${TARGET_IP}/status..."
      VERIFIED=0
      for i in $(seq 1 25); do
        sleep 1
        if STATUS_JSON="$(curl -fsS --max-time 2 "http://${TARGET_IP}/status" 2>/dev/null)"; then
          echo "==> Watch back online after ${i}s: ${STATUS_JSON}"
          VERIFIED=1
          break
        fi
      done
      if [[ "$VERIFIED" -eq 0 ]]; then
        echo "WARNING: Push succeeded, but watch did not answer /status within 25s." >&2
      fi
    fi
    ;;

  mqtt)
    echo "==> Triggering legacy MQTT pull OTA on ${MQTT_HOST}:${MQTT_PORT} (pocket-cloud/watch/${CHANNEL}/cmd)..."
    node -e '
const net = require("net");
const [host, port, topic, msg] = process.argv.slice(1);
const s = net.connect(Number(port), host, () => {
  const cid = Buffer.from("otapub");
  const vh = Buffer.concat([Buffer.from([0,4,77,81,84,84,4,2,0,10,0,cid.length]), cid]);
  s.write(Buffer.concat([Buffer.from([0x10, vh.length]), vh]));
  const tl = Buffer.from([(topic.length >> 8) & 0xff, topic.length & 0xff]);
  const pl = Buffer.concat([tl, Buffer.from(topic), Buffer.from(msg)]);
  s.write(Buffer.concat([Buffer.from([0x30, pl.length]), pl]));
  setTimeout(() => s.end(), 300);
});
s.on("error", (e) => { console.error(e.message); process.exit(1); });
' "$MQTT_HOST" "$MQTT_PORT" "pocket-cloud/watch/${CHANNEL}/cmd" '{"action":"ota"}'
    echo "==> Sent pull OTA command."
    ;;
esac
