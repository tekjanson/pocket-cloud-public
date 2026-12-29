#!/usr/bin/env bash
# install-linux-watchdog-root.sh
# Installs, inspects, or removes the Tier 2 root network & Tailscale watchdog systemd timer.
#
# Usage:
#   ./scripts/install-linux-watchdog-root.sh --local [--allow-reboot] [--status] [--uninstall]
#   ./scripts/install-linux-watchdog-root.sh --ssh user@host [--ssh-port 22] [--allow-reboot] [--status] [--uninstall]

set -euo pipefail

LOCAL_MODE=0
SSH_TARGET=""
SSH_PORT="22"
ACTION="install"
ALLOW_REBOOT=0

usage() {
  cat <<EOF
Usage:
  $0 --local [--allow-reboot] [--status] [--uninstall]
  $0 --ssh user@host [--ssh-port 22] [--allow-reboot] [--status] [--uninstall]
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --local)
      LOCAL_MODE=1
      shift
      ;;
    --ssh)
      SSH_TARGET="${2:-}"
      shift 2
      ;;
    --ssh-port)
      SSH_PORT="${2:-22}"
      shift 2
      ;;
    --status)
      ACTION="status"
      shift
      ;;
    --uninstall)
      ACTION="uninstall"
      shift
      ;;
    --allow-reboot)
      ALLOW_REBOOT=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ "$LOCAL_MODE" -eq 1 ] && [ -n "$SSH_TARGET" ]; then
  echo "ERROR: Pass either --local or --ssh user@host, not both." >&2
  exit 1
fi
if [ "$LOCAL_MODE" -ne 1 ] && [ -z "$SSH_TARGET" ]; then
  echo "ERROR: Pass --local or --ssh user@host." >&2
  exit 1
fi
if ! [[ "$SSH_PORT" =~ ^[0-9]+$ ]] || [ "$SSH_PORT" -lt 1 ] || [ "$SSH_PORT" -gt 65535 ]; then
  echo "ERROR: Invalid --ssh-port '$SSH_PORT'." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
NET_SCRIPT="${REPO_ROOT}/templates/linux/linux-net-watchdog.sh"
NET_SERVICE="${REPO_ROOT}/templates/systemd/pocket-cloud-net-watchdog.service"
NET_TIMER="${REPO_ROOT}/templates/systemd/pocket-cloud-net-watchdog.timer"

for req in "$NET_SCRIPT" "$NET_SERVICE" "$NET_TIMER"; do
  if [ ! -f "$req" ]; then
    echo "ERROR: Missing template file: $req" >&2
    exit 1
  fi
done

bash -n "$NET_SCRIPT"

remote_install_cmds() {
  local target_user="$1"
  local allow_rb="$2"
  cat <<EOF
set -euo pipefail
install -d -m 755 /usr/local/sbin /etc/systemd/system /etc/default /run/pocket-cloud-watchdog /var/lib/pocket-cloud-watchdog
install -m 755 /tmp/pc-net-watchdog.sh /usr/local/sbin/pocket-cloud-net-watchdog
install -m 644 /tmp/pc-net-watchdog.service /etc/systemd/system/pocket-cloud-net-watchdog.service
install -m 644 /tmp/pc-net-watchdog.timer /etc/systemd/system/pocket-cloud-net-watchdog.timer
rm -f /tmp/pc-net-watchdog.sh /tmp/pc-net-watchdog.service /tmp/pc-net-watchdog.timer
if [ ! -f /etc/default/pocket-cloud-net-watchdog ]; then
  printf 'WATCHDOG_ALLOW_REBOOT=%s\nWATCHDOG_DRY_RUN=0\n' "${allow_rb}" > /etc/default/pocket-cloud-net-watchdog
  chmod 644 /etc/default/pocket-cloud-net-watchdog
elif [ "${allow_rb}" = "1" ]; then
  if grep -q '^WATCHDOG_ALLOW_REBOOT=' /etc/default/pocket-cloud-net-watchdog; then
    sed -i 's/^WATCHDOG_ALLOW_REBOOT=.*/WATCHDOG_ALLOW_REBOOT=1/' /etc/default/pocket-cloud-net-watchdog
  else
    echo 'WATCHDOG_ALLOW_REBOOT=1' >> /etc/default/pocket-cloud-net-watchdog
  fi
fi
systemctl daemon-reload
systemctl enable --now pocket-cloud-net-watchdog.timer
/usr/local/sbin/pocket-cloud-net-watchdog || true
loginctl enable-linger "${target_user}" >/dev/null 2>&1 || true
if command -v tailscale >/dev/null 2>&1 && [ "\$(systemctl is-active tailscaled 2>/dev/null || true)" = "active" ]; then
  tailscale set --operator="${target_user}" >/dev/null 2>&1 || true
fi
systemctl status pocket-cloud-net-watchdog.timer --no-pager || true
EOF
}

remote_status_cmds() {
  cat <<'EOF'
set -u
systemctl is-enabled pocket-cloud-net-watchdog.timer 2>/dev/null || echo "timer: not-enabled"
systemctl is-active pocket-cloud-net-watchdog.timer 2>/dev/null || echo "timer: inactive"
if [ -f /run/pocket-cloud-watchdog/status.json ]; then
  cat /run/pocket-cloud-watchdog/status.json
else
  echo "status.json: missing"
fi
EOF
}

remote_uninstall_cmds() {
  cat <<'EOF'
set -euo pipefail
systemctl disable --now pocket-cloud-net-watchdog.timer >/dev/null 2>&1 || true
systemctl stop pocket-cloud-net-watchdog.service >/dev/null 2>&1 || true
rm -f /etc/systemd/system/pocket-cloud-net-watchdog.timer \
      /etc/systemd/system/pocket-cloud-net-watchdog.service \
      /usr/local/sbin/pocket-cloud-net-watchdog
systemctl daemon-reload
echo "Uninstalled Tier 2 root network watchdog."
EOF
}

if [ "$LOCAL_MODE" -eq 1 ]; then
  TARGET_USER="${USER:-$(id -un)}"
  if [ "$ACTION" = "status" ]; then
    bash -c "$(remote_status_cmds)"
    exit 0
  fi
  if [ "$ACTION" = "uninstall" ]; then
    sudo bash -c "$(remote_uninstall_cmds)"
    exit 0
  fi
  cp "$NET_SCRIPT" /tmp/pc-net-watchdog.sh
  cp "$NET_SERVICE" /tmp/pc-net-watchdog.service
  cp "$NET_TIMER" /tmp/pc-net-watchdog.timer
  sudo bash -c "$(remote_install_cmds "$TARGET_USER" "$ALLOW_REBOOT")"
  exit 0
fi

# Remote SSH mode
ssh_run() {
  ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new "$SSH_TARGET" "$@"
}

if [ "$ACTION" = "status" ]; then
  ssh_run "bash -s" <<< "$(remote_status_cmds)"
  exit 0
fi

REMOTE_USER="$(ssh_run 'id -un' | tr -d '\r\n')"
HAS_NOPASS="$(ssh_run 'sudo -n true >/dev/null 2>&1 && echo 1 || echo 0' | tr -d '\r\n')"

if [ "$ACTION" = "uninstall" ]; then
  UNINSTALL_SCRIPT="$(remote_uninstall_cmds)"
  if [ "$HAS_NOPASS" = "1" ]; then
    ssh_run "sudo -n bash -s" <<< "$UNINSTALL_SCRIPT"
  elif [ -t 0 ]; then
    ssh -t -p "$SSH_PORT" -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new "$SSH_TARGET" "sudo bash -c $(printf '%q' "$UNINSTALL_SCRIPT")"
  else
    echo "ERROR: Remote host ${SSH_TARGET} requires interactive sudo password." >&2
    exit 1
  fi
  exit 0
fi

ssh_run 'cat > /tmp/pc-net-watchdog.sh' < "$NET_SCRIPT"
ssh_run 'cat > /tmp/pc-net-watchdog.service' < "$NET_SERVICE"
ssh_run 'cat > /tmp/pc-net-watchdog.timer' < "$NET_TIMER"

INSTALL_SCRIPT="$(remote_install_cmds "$REMOTE_USER" "$ALLOW_REBOOT")"
if [ "$HAS_NOPASS" = "1" ]; then
  ssh_run "sudo -n bash -s" <<< "$INSTALL_SCRIPT"
elif [ -t 0 ]; then
  ssh -t -p "$SSH_PORT" -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new "$SSH_TARGET" "sudo bash -c $(printf '%q' "$INSTALL_SCRIPT")"
else
  echo "ERROR: Remote host ${SSH_TARGET} requires interactive sudo password. Run from an interactive terminal." >&2
  exit 1
fi
