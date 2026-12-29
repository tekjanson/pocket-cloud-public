#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

PROXY_HOST="${DRONE_PROXY_HOST:-pocket-drone-proxy.local}"
HOTSPOT_SSID=""
HOTSPOT_PASS=""
CAM_SSID="auto"
CAM_PASS="12345678"
CAM_IP="192.168.1.254"
CAM_PORT="554"
INTERVAL_MS="3000"
PUSH_URL="https://home.pocket-cloud.dev/even-caster/api/vision/frame?sourceType=sjcam-camera&sourceLabel=sjcam-c300&cacheOnly=1"
MODE="sjcam"
JOIN_NOW="true"

usage() {
  cat <<'EOF'
Configure Dual ATOM Echo Bridge for Pocket SJCAM C300 -> Pocket Cloud (5G Hotspot / LAN)

Usage:
  ./sjcam-pocket-setup.sh --hotspot-ssid "<iPhone>" --hotspot-pass "<Pass>" --cam-ssid "<SJCAM_SSID>" [options]
  ./sjcam-pocket-setup.sh --drone-mode [--proxy <host>]
  ./sjcam-pocket-setup.sh --status [--proxy <host>]

Options:
  --hotspot-ssid SSID   iPhone Personal Hotspot SSID (turn on "Maximize Compatibility" for 2.4 GHz)
  --hotspot-pass PASS   iPhone Personal Hotspot password
  --cam-ssid SSID       SJCAM C300 2.4 GHz Wi-Fi AP SSID (default: auto-discover)
  --cam-pass PASS       SJCAM C300 Wi-Fi password (default: 12345678)
  --cam-ip IP           Camera host IP (default: 192.168.1.254)
  --cam-port PORT       Camera MJPEG preview port (default: 8192)
  --interval MS         Push interval in ms, 1500..30000 (default: 3000)
  --url URL             Override Pocket Cloud ingest URL
  --proxy HOST          Echo A (Proxy) IP or hostname (default: pocket-drone-proxy.local)
  --no-join             Save config without immediately joining camera AP
  --drone-mode          Restore Echo A/B back to standard Drone Caster mode
  --status              Show Echo A + Echo B status
  -h, --help            Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hotspot-ssid) HOTSPOT_SSID="${2:-}"; shift 2 ;;
    --hotspot-pass) HOTSPOT_PASS="${2:-}"; shift 2 ;;
    --cam-ssid) CAM_SSID="${2:-}"; shift 2 ;;
    --cam-pass) CAM_PASS="${2:-}"; shift 2 ;;
    --cam-ip) CAM_IP="${2:-}"; shift 2 ;;
    --cam-port) CAM_PORT="${2:-}"; shift 2 ;;
    --interval) INTERVAL_MS="${2:-}"; shift 2 ;;
    --url) PUSH_URL="${2:-}"; shift 2 ;;
    --proxy) PROXY_HOST="${2:-}"; shift 2 ;;
    --no-join) JOIN_NOW="false"; shift ;;
    --drone-mode) MODE="drone"; shift ;;
    --status) MODE="status"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; usage; exit 1 ;;
  esac
done

BASE_URL="http://${PROXY_HOST#http://}"
BASE_URL="${BASE_URL%/}"

if [[ "$MODE" == "status" ]]; then
  echo "=== Echo A (Proxy: $BASE_URL) ==="
  curl -fsS --max-time 4 "$BASE_URL/health"
  echo ""
  echo "=== Echo B (Scout via UART) ==="
  curl -fsS --max-time 4 "$BASE_URL/scout/status"
  echo ""
  exit 0
fi

if [[ "$MODE" == "drone" ]]; then
  echo "[setup] Restoring Echo A + Echo B to Drone Caster mode..."
  curl -fsS --max-time 5 -X POST -H "Content-Type: application/json" \
    -d '{"push_enabled":false}' \
    "$BASE_URL/config" >/dev/null
  curl -fsS --max-time 20 -X POST -H "Content-Type: application/json" \
    -d '{"c":"sjcam_config","bridge_mode":"drone","home":true}' \
    "$BASE_URL/scout/cmd"
  echo ""
  echo "[setup] Restored to Drone Caster mode."
  exit 0
fi

if [[ -z "$CAM_SSID" ]]; then
  CAM_SSID="auto"
fi

echo "[setup] Minting 365-day scoped even-caster device token..."
TOKEN="$(node -e 'const { createRemoteAuth } = require(process.argv[1]); const res = createRemoteAuth().issueDeviceToken({ scope: "even-caster", ttlSec: 365 * 86400 }); process.stdout.write(res.token);' "$REPO_ROOT/agent/remote-auth.js")"

echo "[setup] Pushing Proxy config + token + hotspot fallback to $BASE_URL/config ..."
python3 - "$BASE_URL" "$TOKEN" "$PUSH_URL" "$INTERVAL_MS" "$HOTSPOT_SSID" "$HOTSPOT_PASS" <<'PY'
import json, sys, urllib.request

base, token, url, interval_ms, ssid2, pass2 = sys.argv[1:7]
payload = {
    "push_enabled": True,
    "push_url": url,
    "push_token": token,
    "push_interval_ms": int(interval_ms),
    "push_source_type": "sjcam-camera",
    "push_source_label": "sjcam-c300",
}
if ssid2:
    payload["ssid2"] = ssid2
    payload["pass2"] = pass2

req = urllib.request.Request(
    base + "/config",
    data=json.dumps(payload).encode("utf-8"),
    headers={"Content-Type": "application/json"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=8) as resp:
    print("[setup] Echo A /config:", resp.read().decode("utf-8"))
PY

echo "[setup] Configuring Echo B (Scout) for SJCAM C300 (SSID=$CAM_SSID, join=$JOIN_NOW)..."
python3 - "$BASE_URL" "$CAM_SSID" "$CAM_PASS" "$CAM_IP" "$CAM_PORT" "$JOIN_NOW" <<'PY'
import json, sys, urllib.request

base, cam_ssid, cam_pass, cam_ip, cam_port, join_now = sys.argv[1:7]
payload = {
    "c": "sjcam_config",
    "bridge_mode": "sjcam",
    "cam_ssid": cam_ssid,
    "cam_pass": cam_pass,
    "cam_ip": cam_ip,
    "cam_port": int(cam_port),
    "join": join_now == "true",
}
req = urllib.request.Request(
    base + "/scout/cmd?timeout_ms=20000",
    data=json.dumps(payload).encode("utf-8"),
    headers={"Content-Type": "application/json"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=22) as resp:
    print("[setup] Echo B sjcam_config:", resp.read().decode("utf-8"))
PY

echo ""
echo "[setup] Done! Summary:"
curl -fsS --max-time 4 "$BASE_URL/health"
echo ""
