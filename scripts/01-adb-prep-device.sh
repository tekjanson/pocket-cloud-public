#!/usr/bin/env bash
# 01-adb-prep-device.sh
# Prepares an unrooted Android device (Android 12-15+) over ADB:
#   - Auto-detects CPU ABI & caches official GitHub Termux APKs
#   - Installs Tailscale APK only if not already installed (preserves existing logins)
#   - Builds (if needed), installs, and configures ClusterBridge companion APK
#   - Configures Android persistence flags (Phantom Process Killer, Doze, hibernation)
#   - Optionally sets Device Owner (--device-owner) and Accessibility (--enable-accessibility)
#   - Initializes Termux:Boot (stopped=false) and extracts Termux bootstrap
#
# Usage:
#   ./scripts/01-adb-prep-device.sh [--serial SERIAL] [--node-id ID] [--device-owner] [--enable-accessibility] [--skip-tailscale-install]
#   ./scripts/01-adb-prep-device.sh [ADB_SERIAL]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/lib/cluster-init.sh
source "$SCRIPT_DIR/lib/cluster-init.sh"
init_cluster_env "$REPO_ROOT"

SERIAL="${ADB_SERIAL:-}"
NODE_ID="${NODE_ID:-}"
ENABLE_DO=0
ENABLE_ACC=0
SKIP_TS_INSTALL=0

if [ "$#" -ge 1 ] && [[ "$1" != --* ]]; then
  SERIAL="$1"
  shift
fi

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
    --device-owner)
      ENABLE_DO=1
      shift
      ;;
    --enable-accessibility)
      ENABLE_ACC=1
      shift
      ;;
    --skip-tailscale-install)
      SKIP_TS_INSTALL=1
      shift
      ;;
    -h|--help)
      sed -n '2,14p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

ADB=(adb)
if [ -n "$SERIAL" ]; then
  ADB=(adb -s "$SERIAL")
fi

echo "[1/7] Checking ADB connectivity & device info..."
"${ADB[@]}" get-state >/dev/null
"${ADB[@]}" devices -l

ABI="$("${ADB[@]}" shell getprop ro.product.cpu.abi | tr -d '\r')"
MODEL="$("${ADB[@]}" shell getprop ro.product.model | tr -d '\r')"
SDK="$("${ADB[@]}" shell getprop ro.build.version.sdk | tr -d '\r')"
if [ -z "$NODE_ID" ]; then
  NODE_ID="$(printf '%s' "$MODEL" | tr -cs 'A-Za-z0-9._-' '-' | sed 's/^-//;s/-$//')"
fi
echo "Device: model='$MODEL' sdk='$SDK' abi='$ABI' nodeId='$NODE_ID'"

LOCK_DISABLED="$("${ADB[@]}" shell locksettings get-disabled 2>/dev/null | head -n 1 | tr -d '\r' || true)"
LOCK_DUMP="$("${ADB[@]}" shell "dumpsys lock_settings 2>/dev/null" | tr -d '\r' || true)"
LOCK_CRED="$(printf '%s\n' "$LOCK_DUMP" | awk '/CredentialType:/{print $2; exit}')"
if [ -z "$LOCK_CRED" ] && printf '%s\n' "$LOCK_DUMP" | grep -q 'Cred Type = -1, Secure Mode = 0'; then
  LOCK_CRED="NONE"
fi
if [ "$LOCK_DISABLED" != "true" ] && [ "${LOCK_CRED^^}" != "NONE" ]; then
  echo "WARNING: Screen lock appears enabled (disabled=${LOCK_DISABLED:-error}, credential=${LOCK_CRED:-unknown})."
  echo "         Android FBE blocks Termux:Boot on reboot until the screen lock is set to None/Swipe."
fi

case "$ABI" in
  arm64-v8a) TERMUX_ABI="arm64-v8a" ;;
  armeabi-v7a|armeabi) TERMUX_ABI="armeabi-v7a" ;;
  x86_64) TERMUX_ABI="x86_64" ;;
  x86) TERMUX_ABI="x86" ;;
  *) TERMUX_ABI="universal" ;;
esac

TERMUX_APP_URL="https://github.com/termux/termux-app/releases/download/v0.118.3/termux-app_v0.118.3%2Bgithub-debug_${TERMUX_ABI}.apk"
TERMUX_BOOT_URL="https://github.com/termux/termux-boot/releases/download/v0.8.1/termux-boot-app_v0.8.1%2Bgithub.debug.apk"
TERMUX_BOOT_SHA256="97e6d336f05b59f7cb25e8efa7173e0a6e665f3022b75c6d55a69b6399ecacc8"
TERMUX_API_URL="https://github.com/termux/termux-api/releases/download/v0.53.0/termux-api-app_v0.53.0%2Bgithub.debug.apk"
TERMUX_API_SHA256="ecf916ff80ae751e65c092f51c055cce4de417ebeea8e449cd0f294afdbde39a"

CACHE_DIR="$REPO_ROOT/.cache/apks"
mkdir -p "$CACHE_DIR"

download_cached_apk() {
  local filename="$1" url="$2" expected_sha="${3:-}"
  local dest="$CACHE_DIR/$filename"
  if [ -f "$dest" ]; then
    if [ -n "$expected_sha" ]; then
      if printf '%s  %s\n' "$expected_sha" "$dest" | sha256sum -c - >/dev/null 2>&1; then
        echo "  cached: $filename"
        return 0
      fi
    elif unzip -tq "$dest" >/dev/null 2>&1; then
      echo "  cached: $filename"
      return 0
    fi
    rm -f "$dest"
  fi
  echo "  downloading: $filename"
  curl -fL -o "${dest}.tmp" "$url"
  if [ -n "$expected_sha" ]; then
    printf '%s  %s\n' "$expected_sha" "${dest}.tmp" | sha256sum -c -
  else
    unzip -tq "${dest}.tmp" >/dev/null
  fi
  mv "${dest}.tmp" "$dest"
}

echo "[2/7] Resolving & caching Termux + Tailscale APKs..."
TERMUX_APK_NAME="termux-app_v0.118.3+github-debug_${TERMUX_ABI}.apk"
download_cached_apk "$TERMUX_APK_NAME" "$TERMUX_APP_URL"
download_cached_apk "termux-boot-app_v0.8.1+github.debug.apk" "$TERMUX_BOOT_URL" "$TERMUX_BOOT_SHA256"
download_cached_apk "termux-api-app_v0.53.0+github.debug.apk" "$TERMUX_API_URL" "$TERMUX_API_SHA256"

NEED_TS_INSTALL=0
if "${ADB[@]}" shell pm list packages com.tailscale.ipn | tr -d '\r' | grep -q '^package:com.tailscale.ipn$'; then
  echo "  [Tailscale] com.tailscale.ipn already installed — skipping reinstall to preserve active login."
elif [ "$SKIP_TS_INSTALL" -eq 0 ]; then
  NEED_TS_INSTALL=1
  TS_APK_NAME="$(curl -fsSL https://pkgs.tailscale.com/stable/ | grep -oE 'tailscale-android-universal-[^"<> ]+\.apk' | sort -V | tail -n 1 || true)"
  if [ -n "$TS_APK_NAME" ]; then
    download_cached_apk "$TS_APK_NAME" "https://pkgs.tailscale.com/stable/$TS_APK_NAME"
  else
    echo "WARNING: Could not resolve latest Tailscale APK filename; skipping Tailscale APK install." >&2
    NEED_TS_INSTALL=0
  fi
fi

install_apk() {
  local apk="$1"
  local out=""
  if out="$("${ADB[@]}" install -r -g "$apk" 2>&1)"; then
    printf '%s\n' "$out"
    return 0
  fi

  if [ "${SDK:-0}" -ge 34 ] && printf '%s' "$out" | grep -q 'INSTALL_FAILED_DEPRECATED_SDK_VERSION'; then
    if out="$("${ADB[@]}" install -r -g --bypass-low-target-sdk-block "$apk" 2>&1)"; then
      printf '%s\n' "$out"
      return 0
    fi
  fi

  if printf '%s' "$out" | grep -q 'INSTALL_GRANT_RUNTIME_PERMISSIONS'; then
    if out="$("${ADB[@]}" install -r "$apk" 2>&1)"; then
      printf '%s\n' "$out"
      return 0
    fi
    if [ "${SDK:-0}" -ge 34 ] && printf '%s' "$out" | grep -q 'INSTALL_FAILED_DEPRECATED_SDK_VERSION'; then
      if out="$("${ADB[@]}" install -r --bypass-low-target-sdk-block "$apk" 2>&1)"; then
        printf '%s\n' "$out"
        return 0
      fi
    fi
  fi

  if printf '%s' "$out" | grep -q 'INSTALL_FAILED_VERIFICATION_FAILURE'; then
    printf '%s\n' "$out" >&2
    echo "ERROR: Google Play Protect / 'Verify apps over USB' blocked installing $(basename "$apk")." >&2
    echo "       Disable 'Verify apps over USB' in Settings -> System -> Developer options (and/or Play Protect scan) and retry." >&2
    return 1
  fi

  if printf '%s' "$out" | grep -q 'INSTALL_FAILED_USER_RESTRICTED'; then
    printf '%s\n' "$out" >&2
    echo "ERROR: Device policy restricted ADB installation of $(basename "$apk")." >&2
    echo "       On Xiaomi MIUI/HyperOS, enable Developer options -> 'Install via USB' and 'USB debugging (Security settings)' and retry." >&2
    echo "       If Xiaomi requires a SIM card for those toggles, run ./scripts/stage-apks.sh --serial <SERIAL>, install the APKs via the phone's File Manager, then re-run onboard-node.sh." >&2
    return 1
  fi

  printf '%s\n' "$out" >&2
  return 1
}

is_pkg_ready() {
  local pkg="$1" expected_ver="$2"
  "${ADB[@]}" shell pm list packages "$pkg" | tr -d '\r' | grep -q "^package:${pkg}$" || return 1
  local dump
  dump="$("${ADB[@]}" shell dumpsys package "$pkg" | tr -d '\r')"
  printf '%s\n' "$dump" | grep -q "DEBUGGABLE" || return 1
  printf '%s\n' "$dump" | grep -q "versionName=${expected_ver}" || return 1
  return 0
}

echo "[3/7] Installing Termux suite (replacing Play Store build if incompatible)..."
if "${ADB[@]}" shell pm list packages com.termux | tr -d '\r' | grep -q '^package:com.termux$'; then
  INSTALLER="$("${ADB[@]}" shell dumpsys package com.termux | awk -F= '/installerPackageName=/{print $2; exit}' | tr -d '\r')"
  IS_DEBUG="$("${ADB[@]}" shell dumpsys package com.termux | grep -c 'DEBUGGABLE' || true)"
  if [ "$INSTALLER" = "com.android.vending" ] || [ "$IS_DEBUG" -eq 0 ]; then
    echo "Uninstalling incompatible com.termux (installer=$INSTALLER)..."
    "${ADB[@]}" uninstall com.termux
  fi
fi

if is_pkg_ready com.termux "0.118.3"; then
  echo "  com.termux 0.118.3 (+debug) already installed — skipping."
else
  install_apk "$CACHE_DIR/$TERMUX_APK_NAME"
fi

if is_pkg_ready com.termux.boot "0.8.1"; then
  echo "  com.termux.boot 0.8.1 (+debug) already installed — skipping."
else
  install_apk "$CACHE_DIR/termux-boot-app_v0.8.1+github.debug.apk"
fi

if is_pkg_ready com.termux.api "0.53.0"; then
  echo "  com.termux.api 0.53.0 (+debug) already installed — skipping."
else
  install_apk "$CACHE_DIR/termux-api-app_v0.53.0+github.debug.apk"
fi

if [ "$NEED_TS_INSTALL" -eq 1 ] && [ -n "${TS_APK_NAME:-}" ]; then
  echo "Installing Tailscale ($TS_APK_NAME)..."
  install_apk "$CACHE_DIR/$TS_APK_NAME"
fi

echo "[4/7] Building, installing, and configuring ClusterBridge APK..."
BRIDGE_DIR="$REPO_ROOT/android-bridge"
BRIDGE_APK="$BRIDGE_DIR/build/ClusterBridge.apk"
if [ ! -f "$BRIDGE_APK" ] || [ -n "$(find "$BRIDGE_DIR/src" "$BRIDGE_DIR/res" "$BRIDGE_DIR/AndroidManifest.xml" "$BRIDGE_DIR/VERSION" "$BRIDGE_DIR/build.sh" -newer "$BRIDGE_APK" 2>/dev/null)" ]; then
  "$BRIDGE_DIR/build.sh"
fi

BRIDGE_VER="$(tr -d ' \r\n' < "$BRIDGE_DIR/VERSION")"
install_bridge_apk() {
  "${ADB[@]}" install -r -g -i com.cluster.bridge "$BRIDGE_APK" >/dev/null 2>&1 \
    || "${ADB[@]}" install -r -i com.cluster.bridge "$BRIDGE_APK" >/dev/null 2>&1 \
    || install_apk "$BRIDGE_APK"
}
if is_pkg_ready com.cluster.bridge "$BRIDGE_VER"; then
  echo "  com.cluster.bridge ${BRIDGE_VER} (+debug) already installed — skipping."
elif "${ADB[@]}" shell pm list packages com.cluster.bridge | tr -d '\r' | grep -q '^package:com.cluster.bridge$'; then
  install_bridge_apk || {
    "${ADB[@]}" uninstall com.cluster.bridge >/dev/null 2>&1 || true
    install_bridge_apk
  }
else
  install_bridge_apk
fi

# Stream private config.json via stdin (never /data/local/tmp)
node -e 'process.stdout.write(JSON.stringify({nodeId:process.argv[1],clusterToken:process.argv[2],bridgePort:8765,agentPort:8080,btEnabled:true},null,2)+"\n")' \
  "$NODE_ID" "$CLUSTER_TOKEN" \
  | "${ADB[@]}" shell "run-as com.cluster.bridge sh -c 'mkdir -p files && cat > files/config.json && chmod 600 files/config.json'"

echo "[5/7] Applying Android persistence, Doze, Bluetooth, and anti-kill settings..."
"${ADB[@]}" shell "device_config set_sync_disabled_for_tests persistent" 2>/dev/null || true
"${ADB[@]}" shell "device_config put activity_manager max_phantom_processes 2147483647" 2>/dev/null || true
"${ADB[@]}" shell "settings put global settings_enable_monitor_phantom_procs false" 2>/dev/null || true

for pkg in com.termux com.termux.boot com.termux.api com.tailscale.ipn com.cluster.bridge; do
  "${ADB[@]}" shell "pm enable --user 0 $pkg" >/dev/null 2>&1 || true
  "${ADB[@]}" shell "dumpsys deviceidle whitelist +$pkg" >/dev/null 2>&1 || true
  "${ADB[@]}" shell "am set-standby-bucket $pkg active" >/dev/null 2>&1 || true
  "${ADB[@]}" shell "cmd appops set $pkg RUN_ANY_IN_BACKGROUND allow" >/dev/null 2>&1 || true
  "${ADB[@]}" shell "cmd appops set $pkg RUN_IN_BACKGROUND allow" >/dev/null 2>&1 || true
  "${ADB[@]}" shell "cmd appops set $pkg SYSTEM_ALERT_WINDOW allow" >/dev/null 2>&1 || true
  "${ADB[@]}" shell "cmd appops set $pkg WAKE_LOCK allow" >/dev/null 2>&1 || true
  "${ADB[@]}" shell "cmd appops set $pkg AUTO_REVOKE_PERMISSIONS_IF_UNUSED ignore" >/dev/null 2>&1 || true
  "${ADB[@]}" shell "cmd app_hibernation set-state $pkg false" >/dev/null 2>&1 || true
  "${ADB[@]}" shell "pm grant $pkg android.permission.POST_NOTIFICATIONS" >/dev/null 2>&1 || true
done
"${ADB[@]}" shell "cmd appops set com.termux MANAGE_EXTERNAL_STORAGE allow" >/dev/null 2>&1 || true
"${ADB[@]}" shell "cmd appops set com.cluster.bridge REQUEST_INSTALL_PACKAGES allow" >/dev/null 2>&1 || true
"${ADB[@]}" shell "settings put global wifi_sleep_policy 2" >/dev/null 2>&1 || true
if "${ADB[@]}" shell "pm list packages com.agui.appblock 2>/dev/null" | tr -d '\r' | grep -q '^package:com.agui.appblock$'; then
  "${ADB[@]}" shell "settings put system appblock_enabled 0" >/dev/null 2>&1 || true
  "${ADB[@]}" shell "settings put system background_power_saving_enable 0" >/dev/null 2>&1 || true
fi

for perm in \
  android.permission.BLUETOOTH_CONNECT \
  android.permission.BLUETOOTH_SCAN \
  android.permission.BLUETOOTH_ADVERTISE \
  android.permission.ACCESS_FINE_LOCATION \
  android.permission.ACCESS_COARSE_LOCATION \
  android.permission.POST_NOTIFICATIONS; do
  "${ADB[@]}" shell "pm grant com.cluster.bridge $perm" >/dev/null 2>&1 || true
done

echo "[6/7] Starting ClusterBridgeService & configuring optional OS control..."
"${ADB[@]}" shell "am start-foreground-service -n com.cluster.bridge/.ClusterBridgeService" >/dev/null 2>&1 \
  || "${ADB[@]}" shell "am startservice -n com.cluster.bridge/.ClusterBridgeService" >/dev/null 2>&1 || true
sleep 2

LOCAL_BRIDGE_PORT="$((18765 + RANDOM % 200))"
"${ADB[@]}" forward "tcp:${LOCAL_BRIDGE_PORT}" "tcp:8765"
cleanup_bridge_fwd() {
  "${ADB[@]}" forward --remove "tcp:${LOCAL_BRIDGE_PORT}" >/dev/null 2>&1 || true
}
trap cleanup_bridge_fwd EXIT

BRIDGE_HEALTH=""
for _ in $(seq 1 10); do
  if BRIDGE_HEALTH="$(curl -sf --max-time 2 "http://127.0.0.1:${LOCAL_BRIDGE_PORT}/health" 2>/dev/null)"; then
    break
  fi
  sleep 1
done

if [ -n "$BRIDGE_HEALTH" ]; then
  echo "  ClusterBridge healthy: $BRIDGE_HEALTH"
else
  echo "WARNING: ClusterBridge /health did not respond yet over local forward." >&2
fi

if [ "$ENABLE_DO" -eq 1 ]; then
  ACCT_COUNT="$("${ADB[@]}" shell "dumpsys account 2>/dev/null | grep -E '^[[:space:]]*Account \{' | wc -l" 2>/dev/null | tr -d ' \r\n')"
  ACCT_COUNT="${ACCT_COUNT:-0}"
  if [ "$ACCT_COUNT" -eq 0 ]; then
    echo "  Attempting Device Owner enrollment..."
    if "${ADB[@]}" shell "dpm set-device-owner com.cluster.bridge/.ClusterDeviceAdminReceiver"; then
      echo "  Device Owner enabled! Configuring Always-On Tailscale VPN..."
      curl -sf -X POST "http://127.0.0.1:${LOCAL_BRIDGE_PORT}/admin/always-on-vpn" \
        -H "X-Cluster-Token: ${CLUSTER_TOKEN}" \
        -H "Content-Type: application/json" \
        -d '{"packageName":"com.tailscale.ipn","lockdown":false}' || true
      echo ""
    else
      echo "WARNING: dpm set-device-owner failed (continuing without Device Owner)." >&2
    fi
  else
    echo "WARNING: Skipping --device-owner because $ACCT_COUNT account(s) are signed in on device." >&2
    echo "         Remove all accounts in Settings -> Passwords & accounts on dedicated nodes to enable Device Owner." >&2
  fi
fi

if [ "$ENABLE_ACC" -eq 1 ]; then
  "${ADB[@]}" shell "cmd appops set com.cluster.bridge ACCESS_RESTRICTED_SETTINGS allow" >/dev/null 2>&1 || true
  CUR_ACC="$("${ADB[@]}" shell "settings get secure enabled_accessibility_services" 2>/dev/null | tr -d '\r' || true)"
  SVC_COMP="com.cluster.bridge/.ClusterAccessibilityService"
  if [[ "$CUR_ACC" == *"$SVC_COMP"* ]]; then
    WITHOUT="$(printf '%s' "$CUR_ACC" | tr ':' '\n' | grep -vxF "$SVC_COMP" | paste -sd: - || true)"
    "${ADB[@]}" shell "settings put secure enabled_accessibility_services '${WITHOUT}'" >/dev/null 2>&1 || true
    sleep 1
    "${ADB[@]}" shell "settings put secure enabled_accessibility_services '${CUR_ACC}'" >/dev/null 2>&1 || true
  else
    if [ -z "$CUR_ACC" ] || [ "$CUR_ACC" = "null" ]; then
      NEW_ACC="$SVC_COMP"
    else
      NEW_ACC="${CUR_ACC}:${SVC_COMP}"
    fi
    "${ADB[@]}" shell "settings put secure enabled_accessibility_services '$NEW_ACC'" >/dev/null 2>&1 || true
  fi
  "${ADB[@]}" shell "settings put secure accessibility_enabled 1" >/dev/null 2>&1 || true
fi

cleanup_bridge_fwd
trap - EXIT

echo "[7/7] Launching Termux:Boot (clear stopped=true) and extracting Termux bootstrap..."
"${ADB[@]}" shell "input keyevent KEYCODE_WAKEUP" >/dev/null 2>&1 || true
"${ADB[@]}" shell "am start -n com.termux.boot/.BootActivity" >/dev/null 2>&1 || true
sleep 2
"${ADB[@]}" shell "dumpsys package com.termux.boot | grep -E 'stopped='" || true

"${ADB[@]}" shell "input keyevent KEYCODE_WAKEUP" >/dev/null 2>&1 || true
"${ADB[@]}" shell "am start -n com.termux/.app.TermuxActivity" >/dev/null 2>&1 || true

READY=""
for i in $(seq 1 40); do
  if "${ADB[@]}" shell "run-as com.termux sh -c 'test -x /data/data/com.termux/files/usr/bin/bash && test -x /data/data/com.termux/files/usr/bin/apt-get'" 2>/dev/null; then
    READY="1"
    echo "Termux bootstrap ready after ${i}s."
    break
  fi
  sleep 1
done

if [ -z "$READY" ]; then
  echo "ERROR: Timed out waiting for Termux bootstrap extraction." >&2
  exit 1
fi

echo "Device prep complete for '$NODE_ID'. Next step: ./scripts/02-termux-provision.sh"
