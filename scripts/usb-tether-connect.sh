#!/usr/bin/env bash
# usb-tether-connect.sh
# Discover an Android cluster phone tethered over USB (RNDIS/NCM) and print live Pocket Cloud URLs.
# Optional: --adb-forward forwards localhost:18080 -> device:8080 via ADB when USB tethering is off.

set -euo pipefail

ADB_FALLBACK=0
LOCAL_PORT=18080
for arg in "$@"; do
  case "$arg" in
    --adb-forward)
      ADB_FALLBACK=1
      ;;
    -h|--help)
      echo "Usage: $0 [--adb-forward]"
      exit 0
      ;;
  esac
done

echo "=== Pocket Cloud USB Tether Discovery ==="

FOUND=0
OS_NAME="$(uname -s)"

if [ "$OS_NAME" = "Linux" ] && command -v ip >/dev/null 2>&1; then
  UP_LINKS="$(ip -o link show up 2>/dev/null | awk -F': ' '{print $2}' | cut -d@ -f1 || true)"
  for dev in $UP_LINKS; do
    [ -n "$dev" ] || continue
    case "$dev" in
      usb*|rndis*|enx*|enp*u*) ;;
      *) continue ;;
    esac
    LOCAL_IP="$(ip -4 -o addr show dev "$dev" 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n1 || true)"
    [ -n "$LOCAL_IP" ] || continue
    GW_IP="$(ip route show dev "$dev" 2>/dev/null | awk '/default via / {print $3; exit}' || true)"
    if [ -z "$GW_IP" ]; then
      PREFIX="$(printf '%s' "$LOCAL_IP" | awk -F. '{print $1"."$2"."$3}')"
      for cand in "${PREFIX}.129" "${PREFIX}.1" "${PREFIX}.42" "${PREFIX}.2"; do
        if curl -sf --max-time 1 "http://${cand}:8080/health" >/dev/null 2>&1; then
          GW_IP="$cand"
          break
        fi
      done
    fi
    [ -n "$GW_IP" ] || continue
    FOUND=1
    echo "USB interface : ${dev} (local ${LOCAL_IP}) -> phone ${GW_IP}"
    if ST_JSON="$(curl -sf --max-time 2 "http://${GW_IP}:8080/api/status" 2>/dev/null)"; then
      NODE_INFO="$(ST="$ST_JSON" node -e 'const s=JSON.parse(process.env.ST); console.log(`${s.nodeId} | v${s.version} | ts=${s.tailscaleIp||"none"} | agy=${(s.capabilities||[]).includes("agy")}`);' 2>/dev/null || echo "online")"
      echo "Node status   : ${NODE_INFO}"
    fi
    if AGY_JSON="$(curl -sf --max-time 3 "http://${GW_IP}:8080/api/agy/info" 2>/dev/null)"; then
      AGY_INFO="$(AG="$AGY_JSON" node -e 'const a=JSON.parse(process.env.AG); console.log(`available=${Boolean(a.available)} host=${a.activeHost||"-"} version=${a.agyVersion||"-"}`);' 2>/dev/null || echo "unknown")"
      echo "AGY Core      : ${AGY_INFO}"
    fi
    echo "Direct UI     : http://${GW_IP}:8080/"
  done
elif [ "$OS_NAME" = "Darwin" ]; then
  for dev in en3 en4 en5 en6 en7 en8; do
    LOCAL_IP="$(ifconfig "$dev" 2>/dev/null | awk '/inet / {print $2; exit}' || true)"
    [ -n "$LOCAL_IP" ] || continue
    GW_IP="$(netstat -rn -f inet 2>/dev/null | awk -v d="$dev" '$NF==d && $1=="default" {print $2; exit}' || true)"
    [ -n "$GW_IP" ] || continue
    if curl -sf --max-time 2 "http://${GW_IP}:8080/health" >/dev/null 2>&1; then
      FOUND=1
      echo "USB interface : ${dev} (local ${LOCAL_IP}) -> phone ${GW_IP}"
      echo "Direct UI     : http://${GW_IP}:8080/"
    fi
  done
fi

MDNS_IP=""
if command -v getent >/dev/null 2>&1; then
  MDNS_IP="$(getent hosts pocket-cloud.local 2>/dev/null | awk '{print $1; exit}' || true)"
fi
if [ -n "$MDNS_IP" ]; then
  echo "mDNS VIP      : http://pocket-cloud.local:8080/ (resolved ${MDNS_IP})"
fi

if [ "$FOUND" -eq 0 ]; then
  echo "No active Pocket Cloud USB tethering interface detected."
  echo "On the pocket phone: Settings -> Network & internet -> Hotspot & tethering -> USB tethering."
  if [ "$ADB_FALLBACK" -eq 1 ] && command -v adb >/dev/null 2>&1; then
    SERIAL="$(adb devices 2>/dev/null | awk 'NR>1 && $2=="device" {print $1; exit}')"
    if [ -n "$SERIAL" ]; then
      adb -s "$SERIAL" forward "tcp:${LOCAL_PORT}" "tcp:8080"
      echo "ADB Forward   : http://127.0.0.1:${LOCAL_PORT}/ (device=${SERIAL})"
    fi
  fi
fi
