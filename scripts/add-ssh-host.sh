#!/usr/bin/env bash
# add-ssh-host.sh
# Safely adds a node alias + .local SSH config block (plus optional USB and Tailscale aliases)
# to ~/.ssh/config without duplicating existing Host entries.
#
# Usage:
#   ./scripts/add-ssh-host.sh <alias> <mdns-hostname> <termux-user> [--with-usb] [--tailscale-ip <ip>]
# Example:
#   ./scripts/add-ssh-host.sh node-android-1 node-android-1.local u0_a100 --with-usb --tailscale-ip 100.64.0.11

set -euo pipefail

if [ "$#" -lt 3 ]; then
  echo "Usage: $0 <alias> <mdns-hostname> <termux-user> [--with-usb] [--tailscale-ip <ip>]" >&2
  exit 1
fi

ALIAS="$1"
RAW_HOST="$2"
MDNS_HOST="${RAW_HOST%.local}.local"
TERMUX_USER="$3"
shift 3

WITH_USB=0
TAILSCALE_IP=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --with-usb)
      WITH_USB=1
      shift
      ;;
    --tailscale-ip)
      TAILSCALE_IP="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

SSH_DIR="$HOME/.ssh"
SSH_CFG="$SSH_DIR/config"
mkdir -p "$SSH_DIR"
chmod 700 "$SSH_DIR"
touch "$SSH_CFG"
chmod 600 "$SSH_CFG"

if grep -qE "^Host[[:space:]].*\b${ALIAS}\b" "$SSH_CFG"; then
  echo "SSH config already contains an entry for '${ALIAS}' in $SSH_CFG — leaving untouched."
else
  cat >> "$SSH_CFG" <<EOF

Host ${ALIAS} ${MDNS_HOST}
  HostName ${MDNS_HOST}
  Port 8022
  User ${TERMUX_USER}
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
  ServerAliveInterval 30
  ServerAliveCountMax 3
EOF
  echo "Added Host '${ALIAS} ${MDNS_HOST}' to $SSH_CFG."
fi

if [ "$WITH_USB" -eq 1 ]; then
  USB_ALIAS="${ALIAS}-usb"
  if grep -qE "^Host[[:space:]].*\b${USB_ALIAS}\b" "$SSH_CFG"; then
    echo "SSH config already contains '${USB_ALIAS}' — leaving untouched."
  else
    cat >> "$SSH_CFG" <<EOF

Host ${USB_ALIAS}
  HostName 127.0.0.1
  Port 8022
  User ${TERMUX_USER}
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
  StrictHostKeyChecking accept-new
  UserKnownHostsFile /dev/null
EOF
    echo "Added Host '${USB_ALIAS}' to $SSH_CFG (use with: adb forward tcp:8022 tcp:8022)."
  fi
fi

if [ -n "$TAILSCALE_IP" ]; then
  TS_ALIAS="${ALIAS}-ts"
  if grep -qE "^Host[[:space:]].*\b${TS_ALIAS}\b" "$SSH_CFG"; then
    echo "SSH config already contains '${TS_ALIAS}' — leaving untouched."
  else
    cat >> "$SSH_CFG" <<EOF

Host ${TS_ALIAS}
  HostName ${TAILSCALE_IP}
  Port 8022
  User ${TERMUX_USER}
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
  ServerAliveInterval 30
  ServerAliveCountMax 3
EOF
    echo "Added Host '${TS_ALIAS}' (${TAILSCALE_IP}) to $SSH_CFG."
  fi
fi

chmod 600 "$SSH_CFG"
