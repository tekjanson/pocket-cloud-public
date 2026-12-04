#!/usr/bin/env bash
# upgrade-bridge-usb.sh
# Builds (if stale) and installs ClusterBridge.apk onto a USB-connected node,
# preserves/writes config.json, restarts ClusterBridgeService, re-binds Accessibility,
# and verifies local /health.
#
# Usage:
#   ./scripts/upgrade-bridge-usb.sh [--serial SERIAL] [--node-id ID]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/lib/cluster-init.sh
source "$SCRIPT_DIR/lib/cluster-init.sh"
init_cluster_env "$REPO_ROOT"

SERIAL="${ADB_SERIAL:-}"
NODE_ID="${NODE_ID:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --serial)
      SERIAL="${2:-}"
      shift 2
      ;;
    --node-id)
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

if [ -z "$SERIAL" ]; then
  mapfile -t SERIALS < <(adb devices | awk 'NR>1 && $2=="device" {print $1}')
  if [ "${#SERIALS[@]}" -eq 0 ]; then
    echo "ERROR: No ADB device connected." >&2
    exit 1
  elif [ "${#SERIALS[@]}" -gt 1 ]; then
    echo "ERROR: Multiple ADB devices connected (${SERIALS[*]}). Specify --serial <SERIAL>." >&2
    exit 1
  fi
  SERIAL="${SERIALS[0]}"
fi

ADB=(adb -s "$SERIAL")
"${ADB[@]}" get-state >/dev/null

BRIDGE_DIR="$REPO_ROOT/android-bridge"
BRIDGE_APK="$BRIDGE_DIR/build/ClusterBridge.apk"
if [ ! -f "$BRIDGE_APK" ] || [ -n "$(find "$BRIDGE_DIR/src" "$BRIDGE_DIR/res" "$BRIDGE_DIR/AndroidManifest.xml" "$BRIDGE_DIR/VERSION" "$BRIDGE_DIR/build.sh" -newer "$BRIDGE_APK" 2>/dev/null)" ]; then
  "$BRIDGE_DIR/build.sh"
fi

SAVED_ACC="$("${ADB[@]}" shell "settings get secure enabled_accessibility_services" 2>/dev/null | tr -d '\r' || true)"

echo "[1/4] Installing ClusterBridge.apk onto $SERIAL..."
"${ADB[@]}" install -r -g -i com.cluster.bridge "$BRIDGE_APK" \
  || "${ADB[@]}" install -r -i com.cluster.bridge "$BRIDGE_APK" \
  || "${ADB[@]}" install -r -g "$BRIDGE_APK" \
  || "${ADB[@]}" install -r "$BRIDGE_APK"
"${ADB[@]}" shell "cmd appops set com.cluster.bridge REQUEST_INSTALL_PACKAGES allow" >/dev/null 2>&1 || true

if [ -n "$NODE_ID" ]; then
  echo "[2/4] Updating ClusterBridge config.json for nodeId=$NODE_ID..."
  node -e 'process.stdout.write(JSON.stringify({nodeId:process.argv[1],clusterToken:process.argv[2],bridgePort:8765,agentPort:8080,btEnabled:true},null,2)+"\n")' \
    "$NODE_ID" "$CLUSTER_TOKEN" \
    | "${ADB[@]}" shell "run-as com.cluster.bridge sh -c 'mkdir -p files && cat > files/config.json && chmod 600 files/config.json'"
else
  # Ensure config.json exists even if first install
  if ! "${ADB[@]}" shell "run-as com.cluster.bridge test -f files/config.json" >/dev/null 2>&1; then
    MODEL="$("${ADB[@]}" shell getprop ro.product.model | tr -d '\r')"
    FALLBACK_ID="$(printf '%s' "$MODEL" | tr -cs 'A-Za-z0-9._-' '-' | sed 's/^-//;s/-$//')"
    node -e 'process.stdout.write(JSON.stringify({nodeId:process.argv[1],clusterToken:process.argv[2],bridgePort:8765,agentPort:8080,btEnabled:true},null,2)+"\n")' \
      "$FALLBACK_ID" "$CLUSTER_TOKEN" \
      | "${ADB[@]}" shell "run-as com.cluster.bridge sh -c 'mkdir -p files && cat > files/config.json && chmod 600 files/config.json'"
  fi
fi

echo "[3/4] Restarting ClusterBridgeService & re-binding Accessibility..."
"${ADB[@]}" shell "am force-stop com.cluster.bridge" >/dev/null 2>&1 || true
sleep 1
"${ADB[@]}" shell "am start-foreground-service -n com.cluster.bridge/.ClusterBridgeService" >/dev/null 2>&1 \
  || "${ADB[@]}" shell "am startservice -n com.cluster.bridge/.ClusterBridgeService" >/dev/null 2>&1 || true

"${ADB[@]}" shell "cmd appops set com.cluster.bridge ACCESS_RESTRICTED_SETTINGS allow" >/dev/null 2>&1 || true
"${ADB[@]}" shell "cmd appops set com.cluster.bridge SYSTEM_ALERT_WINDOW allow" >/dev/null 2>&1 || true

CUR_ACC="$("${ADB[@]}" shell "settings get secure enabled_accessibility_services" 2>/dev/null | tr -d '\r' || true)"
SVC_COMP="com.cluster.bridge/.ClusterAccessibilityService"
RESTORE_ACC=""
if [[ "$CUR_ACC" == *"$SVC_COMP"* ]]; then
  RESTORE_ACC="$CUR_ACC"
elif [[ "$SAVED_ACC" == *"$SVC_COMP"* ]]; then
  if [ -z "$CUR_ACC" ] || [ "$CUR_ACC" = "null" ]; then
    RESTORE_ACC="$SVC_COMP"
  else
    RESTORE_ACC="${CUR_ACC}:${SVC_COMP}"
  fi
fi
if [ -n "$RESTORE_ACC" ]; then
  WITHOUT="$(printf '%s' "$RESTORE_ACC" | tr ':' '\n' | grep -vxF "$SVC_COMP" | paste -sd: - || true)"
  "${ADB[@]}" shell "settings put secure enabled_accessibility_services '${WITHOUT}'" >/dev/null 2>&1 || true
  sleep 1
  "${ADB[@]}" shell "settings put secure enabled_accessibility_services '${RESTORE_ACC}'" >/dev/null 2>&1 || true
  "${ADB[@]}" shell "settings put secure accessibility_enabled 1" >/dev/null 2>&1 || true
fi

echo "[4/4] Verifying ClusterBridge /health & /info..."
LOCAL_PORT="$((18765 + RANDOM % 200))"
"${ADB[@]}" forward "tcp:${LOCAL_PORT}" "tcp:8765" >/dev/null
cleanup_fwd() {
  "${ADB[@]}" forward --remove "tcp:${LOCAL_PORT}" >/dev/null 2>&1 || true
}
trap cleanup_fwd EXIT

for _ in $(seq 1 10); do
  if curl -sf --max-time 2 "http://127.0.0.1:${LOCAL_PORT}/health" >/dev/null 2>&1; then
    curl -sf --max-time 3 -H "X-Cluster-Token: ${CLUSTER_TOKEN}" "http://127.0.0.1:${LOCAL_PORT}/info" \
      | jq '{ok, nodeId, version, versionCode, isDeviceOwner, accessibilityEnabled, bluetooth}'
    exit 0
  fi
  sleep 1
done

echo "ERROR: ClusterBridge failed to answer /health after upgrade." >&2
exit 1
