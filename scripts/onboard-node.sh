#!/usr/bin/env bash
# onboard-node.sh
# Single-command onboarding orchestrator for any unrooted Android device into the cluster.
#
# Usage:
#   ./scripts/onboard-node.sh <node-name> [--serial SERIAL] [--role worker,web] [--port 8080] [--device-owner] [--enable-accessibility] [--skip-tailscale-wait] [--no-scrub] [--keep pkg1,pkg2] [--lan-ip IP] [--no-mdns]

set -euo pipefail

if [ "$#" -lt 1 ] || [[ "$1" == -* ]]; then
  echo "Usage: $0 <node-name> [--serial SERIAL] [--role worker,web] [--port 8080] [--device-owner] [--enable-accessibility] [--skip-tailscale-wait] [--no-scrub] [--keep pkg1,pkg2] [--lan-ip IP] [--no-mdns]" >&2
  exit 1
fi

NODE_ID="$1"
shift
if [[ ! "$NODE_ID" =~ ^[a-zA-Z0-9._-]+$ ]]; then
  echo "ERROR: Invalid node-name '$NODE_ID'. Use alphanumeric, '.', '_', or '-'." >&2
  exit 1
fi

SERIAL="${ADB_SERIAL:-}"
ROLES="worker"
ROLES_EXPLICIT=0
NODE_CLASS=""
POWER_MODE=""
AGENT_PORT="8080"
EXTRA_PREP_FLAGS=()
SKIP_TS_WAIT=0
SKIP_SCRUB=0
SCRUB_KEEP=""
LAN_IP_OVERRIDE=""
NO_MDNS=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --serial)
      SERIAL="${2:-}"
      shift 2
      ;;
    --role|--roles)
      ROLES="${2:-worker}"
      ROLES_EXPLICIT=1
      shift 2
      ;;
    --endpoint)
      NODE_CLASS="endpoint"
      POWER_MODE="battery-mobile"
      shift
      ;;
    --port)
      AGENT_PORT="${2:-8080}"
      shift 2
      ;;
    --device-owner)
      EXTRA_PREP_FLAGS+=(--device-owner)
      shift
      ;;
    --enable-accessibility)
      EXTRA_PREP_FLAGS+=(--enable-accessibility)
      shift
      ;;
    --skip-tailscale-wait)
      SKIP_TS_WAIT=1
      shift
      ;;
    --no-scrub)
      SKIP_SCRUB=1
      shift
      ;;
    --keep)
      SCRUB_KEEP="${2:-}"
      shift 2
      ;;
    --lan-ip)
      LAN_IP_OVERRIDE="${2:-}"
      shift 2
      ;;
    --no-mdns)
      NO_MDNS=1
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/lib/cluster-init.sh
source "$SCRIPT_DIR/lib/cluster-init.sh"
init_cluster_env "$REPO_ROOT"

if [ -z "$SERIAL" ]; then
  mapfile -t SERIALS < <(adb devices | awk 'NR>1 && $2=="device" {print $1}')
  if [ "${#SERIALS[@]}" -eq 0 ]; then
    echo "ERROR: No ADB devices attached." >&2
    exit 1
  elif [ "${#SERIALS[@]}" -gt 1 ]; then
    echo "ERROR: Multiple ADB devices attached (${SERIALS[*]}). Specify --serial <SERIAL>." >&2
    exit 1
  fi
  SERIAL="${SERIALS[0]}"
fi

if [ "$NODE_CLASS" = "endpoint" ] && [ "$ROLES_EXPLICIT" -eq 0 ]; then
  ROLES="endpoint"
fi

MDNS_HOSTNAME="${NODE_ID}.local"
echo "=== Onboarding Android Cluster Node: ${NODE_ID} (serial=${SERIAL}) ==="
"$SCRIPT_DIR/preflight-device.sh" --serial "$SERIAL" || true

if [ "$SKIP_SCRUB" -eq 0 ]; then
  echo "=== [Bootstrap Security Scrub] Removing personal apps, storage & history ==="
  SCRUB_KEEP_ARGS=()
  if [ -n "$SCRUB_KEEP" ]; then
    SCRUB_KEEP_ARGS+=(--keep "$SCRUB_KEEP")
  fi
  "$SCRIPT_DIR/scrub-device.sh" --serial "$SERIAL" --node-id "$NODE_ID" --apply --wipe-storage --wipe-personal "${SCRUB_KEEP_ARGS[@]}" || true
else
  echo "=== [Bootstrap Security Scrub] Skipped (--no-scrub) ==="
fi

"$SCRIPT_DIR/01-adb-prep-device.sh" --serial "$SERIAL" --node-id "$NODE_ID" "${EXTRA_PREP_FLAGS[@]}"

TS_IP="$(adb -s "$SERIAL" shell "ip -4 addr show 2>/dev/null | awk '/inet 100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./ && \$2 !~ /^100\.115\.92\./{print \$2; exit}' | cut -d/ -f1" | tr -d '\r')"
if [ -z "$TS_IP" ] && [ "$SKIP_TS_WAIT" -eq 0 ]; then
  echo ""
  echo ">>> Tailscale is not connected yet on ${NODE_ID}."
  echo ">>> Launching Tailscale on phone screen — sign in, connect, and toggle Android Always-On VPN if desired."
  adb -s "$SERIAL" shell "input keyevent KEYCODE_WAKEUP && am start -n com.tailscale.ipn/.MainActivity" >/dev/null 2>&1 || true
  if [ -t 0 ]; then
    echo ">>> Waiting up to 120s for Tailscale VPN interface (or press Ctrl+C / rerun with --skip-tailscale-wait)..."
  fi
  for _ in $(seq 1 60); do
    TS_IP="$(adb -s "$SERIAL" shell "ip -4 addr show 2>/dev/null | awk '/inet 100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./ && \$2 !~ /^100\.115\.92\./{print \$2; exit}' | cut -d/ -f1" | tr -d '\r')"
    if [ -n "$TS_IP" ]; then
      echo ">>> Tailscale connected: ${TS_IP}"
      break
    fi
    sleep 2
  done
fi

HA_ELIGIBLE_VAL=""
HA_PRIORITY_VAL=""
if [ -n "$LAN_IP_OVERRIDE" ] || [ "$NODE_CLASS" = "endpoint" ]; then
  HA_ELIGIBLE_VAL="0"
  HA_PRIORITY_VAL="10"
fi

ADB_SERIAL="$SERIAL" NODE_ID="$NODE_ID" MDNS_HOSTNAME="$MDNS_HOSTNAME" AGENT_PORT="$AGENT_PORT" ROLES="$ROLES" \
  LAN_IP_OVERRIDE="$LAN_IP_OVERRIDE" NO_MDNS="$NO_MDNS" HA_ELIGIBLE="$HA_ELIGIBLE_VAL" HA_PRIORITY="$HA_PRIORITY_VAL" \
  "$SCRIPT_DIR/02-termux-provision.sh"

TERMUX_USER="$(adb -s "$SERIAL" shell "run-as com.termux /data/data/com.termux/files/usr/bin/whoami" | tr -d '\r')"
WLAN_IP="$(adb -s "$SERIAL" shell "ip -4 addr show wlan0 2>/dev/null | awk '/inet /{print \$2}' | cut -d/ -f1" | tr -d '\r')"
if [ -z "$WLAN_IP" ] && [ -n "$LAN_IP_OVERRIDE" ]; then
  WLAN_IP="$LAN_IP_OVERRIDE"
fi
TS_IP="$(adb -s "$SERIAL" shell "ip -4 addr show 2>/dev/null | awk '/inet 100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./ && \$2 !~ /^100\.115\.92\./{print \$2; exit}' | cut -d/ -f1" | tr -d '\r')"

# Deploy over LAN SSH if reachable from workstation, otherwise tunnel transparently over temporary USB forward
DEPLOY_TARGET=""
DEPLOY_PORT=""
FWD_PORT=""
cleanup_deploy_fwd() {
  if [ -n "${FWD_PORT:-}" ]; then
    adb -s "$SERIAL" forward --remove "tcp:${FWD_PORT}" >/dev/null 2>&1 || true
  fi
}
trap cleanup_deploy_fwd EXIT

if [ -n "$WLAN_IP" ] && ssh -p 8022 -o BatchMode=yes -o ConnectTimeout=4 -o StrictHostKeyChecking=accept-new "${TERMUX_USER}@${WLAN_IP}" true >/dev/null 2>&1; then
  DEPLOY_TARGET="${TERMUX_USER}@${WLAN_IP}"
else
  FWD_PORT="$((18122 + RANDOM % 800))"
  adb -s "$SERIAL" forward "tcp:${FWD_PORT}" "tcp:8022"
  DEPLOY_TARGET="${TERMUX_USER}@127.0.0.1"
  DEPLOY_PORT="$FWD_PORT"
fi

LAN_IP_OVERRIDE="$LAN_IP_OVERRIDE" NO_MDNS="$NO_MDNS" HA_ELIGIBLE="$HA_ELIGIBLE_VAL" HA_PRIORITY="$HA_PRIORITY_VAL" \
  "$SCRIPT_DIR/03-deploy-cluster-node.sh" "$DEPLOY_TARGET" "$MDNS_HOSTNAME" "$AGENT_PORT" "$NODE_ID" "$ROLES" "$DEPLOY_PORT" "$SERIAL"

SSH_HOST_TARGET="$MDNS_HOSTNAME"
if [ "$NO_MDNS" -eq 1 ]; then
  SSH_HOST_TARGET="${LAN_IP_OVERRIDE:-$MDNS_HOSTNAME}"
fi
ADD_SSH_ARGS=("$NODE_ID" "$SSH_HOST_TARGET" "$TERMUX_USER" --with-usb)
if [ -n "$TS_IP" ]; then
  ADD_SSH_ARGS+=(--tailscale-ip "$TS_IP")
fi
"$SCRIPT_DIR/add-ssh-host.sh" "${ADD_SSH_ARGS[@]}"

if [ "$NODE_CLASS" = "endpoint" ]; then
  "$LOCAL_NODE_BIN" -e '
    const path = require("path");
    const { upsertNode } = require(path.join(process.argv[1], "controller", "lib", "cluster"));
    upsertNode({ id: process.argv[2], nodeClass: "endpoint", powerMode: "battery-mobile", haEligible: false });
  ' "$REPO_ROOT" "$NODE_ID" 2>/dev/null || node -e '
    const path = require("path");
    const { upsertNode } = require(path.join(process.argv[1], "controller", "lib", "cluster"));
    upsertNode({ id: process.argv[2], nodeClass: "endpoint", powerMode: "battery-mobile", haEligible: false });
  ' "$REPO_ROOT" "$NODE_ID" 2>/dev/null || true
fi

echo ""
echo "=== Syncing Cluster Peers & Verifying Node '${NODE_ID}' ==="
"$SCRIPT_DIR/clusterctl" sync || true
"$SCRIPT_DIR/clusterctl" verify --no-git
"$SCRIPT_DIR/clusterctl" status || true
