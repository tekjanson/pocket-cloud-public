#!/usr/bin/env bash
# pair-wireless-adb.sh
# Pairs Android Wireless Debugging (Android 11+) once over Wi-Fi (no USB cable),
# installs ClusterBridge.apk with `-i com.cluster.bridge` + `REQUEST_INSTALL_PACKAGES allow`,
# and verifies `silentSelfUpdateReady: true` for permanent 0-tap OTA updates.
#
# Usage:
#   ./scripts/pair-wireless-adb.sh <ip:pair-port> <6-digit-code> [--node <node-id>]

set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "Usage: $0 <ip:pair-port> <6-digit-code> [--node <node-id>]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PAIR_TARGET="$1"
PAIR_CODE="$2"
shift 2

NODE_ID=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --node)
      NODE_ID="${2:-}"
      shift 2
      ;;
    -h|--help)
      sed -n '2,9p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

IP="${PAIR_TARGET%%:*}"
if [ -z "$IP" ] || [ "$IP" = "$PAIR_TARGET" ]; then
  echo "ERROR: Expected <ip:pair-port>, got '$PAIR_TARGET'." >&2
  exit 1
fi

echo "[1/5] Pairing Wireless Debugging with ${PAIR_TARGET}..."
PAIR_OUT=""
if ! PAIR_OUT="$(adb pair "$PAIR_TARGET" "$PAIR_CODE" 2>&1)"; then
  echo "$PAIR_OUT"
  if echo "$PAIR_OUT" | grep -qi "protocol fault.*Success"; then
    echo "NOTE: adb pair reported 'protocol fault: Success' (known Android Wireless ADB close quirk); continuing to verify TLS connect..."
  else
    exit 1
  fi
else
  echo "$PAIR_OUT"
fi

echo "[2/5] Discovering and connecting to ADB TLS endpoint for ${IP}..."
CONNECT_TARGET=""
for _ in $(seq 1 10); do
  CANDIDATES="$(
    {
      adb devices 2>/dev/null | awk 'NR>1 && $2=="device" {print $1}' | grep -E "^${IP}:[0-9]+$" || true
      adb mdns services 2>/dev/null | grep '_adb-tls-connect._tcp' | grep -oE "${IP}:[0-9]+" || true
    } | awk '!seen[$0]++'
  )"
  for candidate in $CANDIDATES; do
    adb connect "$candidate" >/dev/null 2>&1 || true
    if [ "$(adb -s "$candidate" get-state 2>/dev/null || true)" = "device" ]; then
      CONNECT_TARGET="$candidate"
      break
    fi
  done
  if [ -n "$CONNECT_TARGET" ]; then
    break
  fi
  sleep 1
done

if [ -z "$CONNECT_TARGET" ]; then
  echo "ERROR: Paired with ${PAIR_TARGET}, but could not find or connect to ${IP}:<port> via 'adb mdns services'." >&2
  echo "       Keep Settings -> Developer options -> Wireless debugging open and pass 'adb connect <ip:port>' manually." >&2
  exit 1
fi

echo "[3/5] Connected to ${CONNECT_TARGET}..."

if [ -z "$NODE_ID" ] && [ -f "$REPO_ROOT/inventory/nodes.json" ]; then
  NODE_ID="$(node -e '
    const fs = require("fs");
    const inv = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const match = (inv.nodes || []).find((n) => n.lanIp === process.argv[2]);
    if (match) process.stdout.write(match.id);
  ' "$REPO_ROOT/inventory/nodes.json" "$IP" || true)"
fi

BRIDGE_DIR="$REPO_ROOT/android-bridge"
BRIDGE_APK="$BRIDGE_DIR/build/ClusterBridge.apk"
if [ ! -f "$BRIDGE_APK" ] || [ -n "$(find "$BRIDGE_DIR/src" "$BRIDGE_DIR/res" "$BRIDGE_DIR/AndroidManifest.xml" "$BRIDGE_DIR/VERSION" "$BRIDGE_DIR/build.sh" -newer "$BRIDGE_APK" 2>/dev/null)" ]; then
  "$BRIDGE_DIR/build.sh"
fi

echo "[4/5] Installing ClusterBridge.apk with self-installer attribution (-i com.cluster.bridge)..."
adb -s "$CONNECT_TARGET" install -r -g -i com.cluster.bridge "$BRIDGE_APK" \
  || adb -s "$CONNECT_TARGET" install -r -i com.cluster.bridge "$BRIDGE_APK" \
  || adb -s "$CONNECT_TARGET" install -r -g "$BRIDGE_APK"

adb -s "$CONNECT_TARGET" shell "cmd appops set com.cluster.bridge REQUEST_INSTALL_PACKAGES allow" >/dev/null 2>&1 || true
for perm in \
  android.permission.BLUETOOTH_SCAN \
  android.permission.BLUETOOTH_CONNECT \
  android.permission.BLUETOOTH_ADVERTISE \
  android.permission.POST_NOTIFICATIONS; do
  adb -s "$CONNECT_TARGET" shell "pm grant com.cluster.bridge $perm" >/dev/null 2>&1 || true
done

echo "[5/5] Starting ClusterBridgeService (preserving Accessibility) & checking OTA status..."
adb -s "$CONNECT_TARGET" shell "am start-foreground-service -n com.cluster.bridge/.ClusterBridgeService" >/dev/null 2>&1 \
  || adb -s "$CONNECT_TARGET" shell "am startservice -n com.cluster.bridge/.ClusterBridgeService" >/dev/null 2>&1 || true
sleep 3

if [ -n "$NODE_ID" ]; then
  echo "OTA update-status for ${NODE_ID}:"
  "$SCRIPT_DIR/clusterctl" android "$NODE_ID" update-status
else
  echo "ClusterBridge updated over Wireless Debugging on ${CONNECT_TARGET} (no matching lanIp in inventory/nodes.json; pass --node <id> to check update-status)."
fi
