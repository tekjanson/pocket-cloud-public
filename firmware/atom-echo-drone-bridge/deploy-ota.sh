#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="$SCRIPT_DIR/build"
MODE="${1:-all}"
TARGET="${2:-}"

if [ "${SKIP_BUILD:-0}" != "1" ]; then
  "$SCRIPT_DIR/build.sh"
fi

wait_online() {
  local url="$1"
  local label="$2"
  for i in $(seq 1 25); do
    sleep 1
    if OUT=$(curl -fsS --max-time 2 "$url" 2>/dev/null); then
      echo "[deploy-ota] $label online after ${i}s: $OUT"
      return 0
    fi
  done
  echo "[deploy-ota] Timed out waiting for $url" >&2
  return 1
}

flash_proxy() {
  local host="${1:-pocket-drone-proxy.local}"
  local bin="$BUILD_DIR/atom-echo-drone-proxy-app.bin"
  echo "[deploy-ota] Flashing Echo A (Proxy) via http://$host/update ..."
  curl -fsS -H "Expect:" -F "update=@$bin" "http://$host/update"
  echo ""
  wait_online "http://$host/health" "Proxy ($host)"
}

flash_scout_wifi() {
  local host="${1:-pocket-drone-scout.local}"
  local bin="$BUILD_DIR/atom-echo-drone-scout-app.bin"
  echo "[deploy-ota] Flashing Echo B (Scout) via direct Wi-Fi http://$host/update ..."
  curl -fsS -H "Expect:" -F "update=@$bin" "http://$host/update"
  echo ""
  wait_online "http://$host/health" "Scout ($host)"
}

flash_scout_uart() {
  local proxy_host="${1:-pocket-drone-proxy.local}"
  local bin="$BUILD_DIR/atom-echo-drone-scout-app.bin"
  echo "[deploy-ota] Flashing Echo B (Scout) via wired UART relay http://$proxy_host/scout/ota ..."
  curl -fsS --max-time 180 -H "Expect:" -F "update=@$bin" "http://$proxy_host/scout/ota"
  echo ""
  wait_online "http://$proxy_host/scout/status" "Scout via UART ($proxy_host)"
}

case "$MODE" in
  proxy)
    flash_proxy "${TARGET:-pocket-drone-proxy.local}"
    ;;
  scout-wifi)
    flash_scout_wifi "${TARGET:-pocket-drone-scout.local}"
    ;;
  scout-uart)
    flash_scout_uart "${TARGET:-pocket-drone-proxy.local}"
    ;;
  all)
    flash_proxy "${TARGET:-pocket-drone-proxy.local}"
    flash_scout_uart "${TARGET:-pocket-drone-proxy.local}"
    ;;
  *)
    echo "Usage: $0 [proxy|scout-wifi|scout-uart|all] [host]" >&2
    exit 1
    ;;
esac
