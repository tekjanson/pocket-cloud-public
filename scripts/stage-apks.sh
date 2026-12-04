#!/usr/bin/env bash
# stage-apks.sh
# Stages the 4 required cluster APKs (Termux, Termux:Boot, Termux:API, ClusterBridge)
# onto /sdcard/Download/cluster-apks/ over ADB so they can be installed via the
# phone's File Manager when Xiaomi MIUI/HyperOS restricts `adb install` without a SIM.
#
# Usage:
#   ./scripts/stage-apks.sh [--serial SERIAL] [--dest /sdcard/Download/cluster-apks] [--all]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

SERIAL="${ADB_SERIAL:-}"
DEST="/sdcard/Download/cluster-apks"
STAGE_ALL=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --serial)
      SERIAL="${2:-}"
      shift 2
      ;;
    --dest)
      DEST="${2:-/sdcard/Download/cluster-apks}"
      shift 2
      ;;
    --all)
      STAGE_ALL=1
      shift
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
    echo "ERROR: No authorized ADB devices connected." >&2
    exit 1
  elif [ "${#SERIALS[@]}" -gt 1 ]; then
    echo "ERROR: Multiple ADB devices connected (${SERIALS[*]}). Pass --serial <SERIAL>." >&2
    exit 1
  fi
  SERIAL="${SERIALS[0]}"
fi

ADB=(adb -s "$SERIAL")
"${ADB[@]}" get-state >/dev/null

ABI="$("${ADB[@]}" shell getprop ro.product.cpu.abi | tr -d '\r')"
case "$ABI" in
  arm64-v8a) TERMUX_ABI="arm64-v8a" ;;
  armeabi-v7a|armeabi) TERMUX_ABI="armeabi-v7a" ;;
  x86_64) TERMUX_ABI="x86_64" ;;
  x86) TERMUX_ABI="x86" ;;
  *) TERMUX_ABI="universal" ;;
esac

CACHE_DIR="$REPO_ROOT/.cache/apks"
mkdir -p "$CACHE_DIR"

TERMUX_APK_NAME="termux-app_v0.118.3+github-debug_${TERMUX_ABI}.apk"
TERMUX_APP_URL="https://github.com/termux/termux-app/releases/download/v0.118.3/termux-app_v0.118.3%2Bgithub-debug_${TERMUX_ABI}.apk"
TERMUX_BOOT_NAME="termux-boot-app_v0.8.1+github.debug.apk"
TERMUX_BOOT_URL="https://github.com/termux/termux-boot/releases/download/v0.8.1/termux-boot-app_v0.8.1%2Bgithub.debug.apk"
TERMUX_BOOT_SHA256="97e6d336f05b59f7cb25e8efa7173e0a6e665f3022b75c6d55a69b6399ecacc8"
TERMUX_API_NAME="termux-api-app_v0.53.0+github.debug.apk"
TERMUX_API_URL="https://github.com/termux/termux-api/releases/download/v0.53.0/termux-api-app_v0.53.0%2Bgithub.debug.apk"
TERMUX_API_SHA256="ecf916ff80ae751e65c092f51c055cce4de417ebeea8e449cd0f294afdbde39a"

download_cached_apk() {
  local filename="$1" url="$2" expected_sha="${3:-}"
  local dest="$CACHE_DIR/$filename"
  if [ -f "$dest" ]; then
    if [ -n "$expected_sha" ]; then
      if printf '%s  %s\n' "$expected_sha" "$dest" | sha256sum -c - >/dev/null 2>&1; then
        return 0
      fi
    elif unzip -tq "$dest" >/dev/null 2>&1; then
      return 0
    fi
    rm -f "$dest"
  fi
  echo "Downloading $filename..."
  curl -fL -o "${dest}.tmp" "$url"
  if [ -n "$expected_sha" ]; then
    printf '%s  %s\n' "$expected_sha" "${dest}.tmp" | sha256sum -c -
  else
    unzip -tq "${dest}.tmp" >/dev/null
  fi
  mv "${dest}.tmp" "$dest"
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

download_cached_apk "$TERMUX_APK_NAME" "$TERMUX_APP_URL"
download_cached_apk "$TERMUX_BOOT_NAME" "$TERMUX_BOOT_URL" "$TERMUX_BOOT_SHA256"
download_cached_apk "$TERMUX_API_NAME" "$TERMUX_API_URL" "$TERMUX_API_SHA256"

BRIDGE_DIR="$REPO_ROOT/android-bridge"
BRIDGE_APK="$BRIDGE_DIR/build/ClusterBridge.apk"
if [ ! -f "$BRIDGE_APK" ] || [ -n "$(find "$BRIDGE_DIR/src" "$BRIDGE_DIR/res" "$BRIDGE_DIR/AndroidManifest.xml" "$BRIDGE_DIR/VERSION" "$BRIDGE_DIR/build.sh" -newer "$BRIDGE_APK" 2>/dev/null)" ]; then
  "$BRIDGE_DIR/build.sh"
fi
BRIDGE_VER="$(tr -d ' \r\n' < "$BRIDGE_DIR/VERSION")"

"${ADB[@]}" shell "mkdir -p '$DEST'"

STAGED=()
SKIPPED=()

stage_one() {
  local pkg="$1" ver="$2" src="$3" name="$4"
  if [ "$STAGE_ALL" -eq 0 ] && is_pkg_ready "$pkg" "$ver"; then
    SKIPPED+=("$pkg ($ver already installed)")
    return 0
  fi
  "${ADB[@]}" push "$src" "$DEST/$name" >/dev/null
  "${ADB[@]}" shell "am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d 'file://${DEST}/${name}'" >/dev/null 2>&1 || true
  STAGED+=("$DEST/$name")
}

echo "=== Staging Cluster APKs onto device ${SERIAL} (abi=${ABI}) ==="
stage_one "com.termux" "0.118.3" "$CACHE_DIR/$TERMUX_APK_NAME" "$TERMUX_APK_NAME"
stage_one "com.termux.boot" "0.8.1" "$CACHE_DIR/$TERMUX_BOOT_NAME" "$TERMUX_BOOT_NAME"
stage_one "com.termux.api" "0.53.0" "$CACHE_DIR/$TERMUX_API_NAME" "$TERMUX_API_NAME"
stage_one "com.cluster.bridge" "$BRIDGE_VER" "$BRIDGE_APK" "ClusterBridge.apk"

if [ "${#SKIPPED[@]}" -gt 0 ]; then
  echo "Skipped already-ready packages:"
  for s in "${SKIPPED[@]}"; do
    echo "  - $s"
  done
fi

if [ "${#STAGED[@]}" -gt 0 ]; then
  echo "Staged APKs (${#STAGED[@]}) in ${DEST}:"
  for f in "${STAGED[@]}"; do
    echo "  - $f"
  done
  echo ""
  echo "Next steps on the phone:"
  echo "  1. Open File Manager -> Downloads -> $(basename "$DEST")"
  echo "  2. Tap each APK to install (allow 'Install unknown apps' for File Manager if prompted)"
  echo "  3. Re-run ./scripts/onboard-node.sh <node-id> --serial ${SERIAL} --role worker,web --enable-accessibility"
else
  echo "All 4 cluster APKs are already installed at the expected debuggable versions (pass --all to force push)."
fi
