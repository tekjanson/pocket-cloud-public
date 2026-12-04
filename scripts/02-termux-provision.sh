#!/usr/bin/env bash
# 02-termux-provision.sh
# Headlessly provisions Termux over `adb shell run-as com.termux`:
#   - Installs openssh, nodejs-lts, python, git, tar, gzip, rsync, curl, jq, tmux,
#     htop, procps, iproute2, termux-services, termux-api, and native cloudflared
#   - Configures key-only sshd (port 8022) under runit supervision
#   - Writes ~/.cluster/node.env with cluster credentials & node identity
#   - Installs templates/boot/00-server-boot.sh and templates/bin/server-status
#   - Simulates a cold Termux:Boot launch and verifies foreground service + USB SSH
#
# Usage:
#   ./scripts/02-termux-provision.sh [SSH_PUBKEY_FILE]
#   ADB_SERIAL=XXXX NODE_ID=node-2 ./scripts/02-termux-provision.sh ~/.ssh/id_ed25519.pub

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/lib/cluster-init.sh
source "$SCRIPT_DIR/lib/cluster-init.sh"
init_cluster_env "$REPO_ROOT"

PUBKEY_FILE="${1:-${SSH_PUBKEY_FILE:-}}"
if [ -z "$PUBKEY_FILE" ]; then
  for candidate in "$HOME/.ssh/id_ed25519.pub" "$HOME/.ssh/id_rsa.pub" "$HOME/.ssh/id_ecdsa.pub"; do
    if [ -f "$candidate" ]; then
      PUBKEY_FILE="$candidate"
      break
    fi
  done
fi

SERIAL="${ADB_SERIAL:-}"
ADB=(adb)
if [ -n "$SERIAL" ]; then
  ADB=(adb -s "$SERIAL")
fi

if [ -z "$PUBKEY_FILE" ] || [ ! -f "$PUBKEY_FILE" ]; then
  echo "ERROR: SSH public key not found. Pass path or generate ~/.ssh/id_ed25519.pub." >&2
  exit 1
fi
PUBKEY="$(head -n 1 "$PUBKEY_FILE" | tr -d '\r')"
if [ -z "$PUBKEY" ]; then
  echo "ERROR: SSH public key file is empty: $PUBKEY_FILE" >&2
  exit 1
fi

MODEL="$("${ADB[@]}" shell getprop ro.product.model | tr -d '\r')"
DEFAULT_NODE_ID="$(printf '%s' "$MODEL" | tr -cs 'A-Za-z0-9._-' '-' | sed 's/^-//;s/-$//')"
NODE_ID="${NODE_ID:-$DEFAULT_NODE_ID}"
RAW_HOST="${MDNS_HOSTNAME:-${NODE_ID}.local}"
MDNS_HOSTNAME="${RAW_HOST%.local}.local"
AGENT_PORT="${AGENT_PORT:-8080}"
ROLES="${ROLES:-worker}"

echo "[1/5] Uploading provisioning script, node.env, boot script, and server-status via stdin..."
"${ADB[@]}" shell "run-as com.termux sh -c 'cat > /data/data/com.termux/files/home/provision.sh'" <<EOF
#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

export PREFIX=/data/data/com.termux/files/usr
export HOME=/data/data/com.termux/files/home
export PATH="\$PREFIX/bin:\$PATH"
export TMPDIR="\$PREFIX/tmp"
export SVDIR="\$PREFIX/var/service"
export LANG=en_US.UTF-8
export TERM=xterm-256color
export DEBIAN_FRONTEND=noninteractive
if [ -f "\$PREFIX/lib/libtermux-exec-ld-preload.so" ]; then
  export LD_PRELOAD="\$PREFIX/lib/libtermux-exec-ld-preload.so"
elif [ -f "\$PREFIX/lib/libtermux-exec.so" ]; then
  export LD_PRELOAD="\$PREFIX/lib/libtermux-exec.so"
fi

mkdir -p "\$TMPDIR" "\$HOME/.termux/boot" "\$HOME/.ssh" "\$HOME/.cluster" "\$HOME/apps" "\$HOME/logs" "\$HOME/bin"
chmod 700 "\$HOME/.cluster"

PROPS="\$HOME/.termux/termux.properties"
touch "\$PROPS"
if grep -qE '^[#[:space:]]*allow-external-apps[[:space:]]*=' "\$PROPS"; then
  sed -i 's|^[#[:space:]]*allow-external-apps[[:space:]]*=.*|allow-external-apps = true|' "\$PROPS"
else
  printf '\nallow-external-apps = true\n' >> "\$PROPS"
fi

run_apt_provision() {
  apt-get update -y &&
  apt-get upgrade -y -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confnew" &&
  apt-get install -y -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confnew" \
    openssh nodejs-lts python git tar gzip rsync curl jq tmux htop procps iproute2 termux-services termux-api &&
  apt-get install -y -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confnew" cloudflared
}

if ! run_apt_provision; then
  echo "WARN: apt-get failed (mirror rate-limit/error); switching sources.list to packages-cf.termux.dev and retrying..." >&2
  printf 'deb https://packages-cf.termux.dev/apt/termux-main stable main\n' > "\$PREFIX/etc/apt/sources.list"
  run_apt_provision
fi

chmod 700 "\$HOME/.ssh"
AUTH_KEYS="\$HOME/.ssh/authorized_keys"
touch "\$AUTH_KEYS"
chmod 600 "\$AUTH_KEYS"
PUBKEY_VAL='${PUBKEY}'
if ! grep -qxF "\$PUBKEY_VAL" "\$AUTH_KEYS"; then
  printf '%s\n' "\$PUBKEY_VAL" >> "\$AUTH_KEYS"
fi

SSHD_CFG="\$PREFIX/etc/ssh/sshd_config"
set_sshd_opt() {
  local key="\$1" val="\$2"
  if grep -qE "^[#[:space:]]*\${key}[[:space:]]+" "\$SSHD_CFG"; then
    sed -i "s|^[#[:space:]]*\${key}[[:space:]]\+.*|\${key} \${val}|" "\$SSHD_CFG"
  else
    printf '\n%s %s\n' "\$key" "\$val" >> "\$SSHD_CFG"
  fi
}
set_sshd_opt "PubkeyAuthentication" "yes"
set_sshd_opt "PasswordAuthentication" "no"
set_sshd_opt "ClientAliveInterval" "60"
set_sshd_opt "ClientAliveCountMax" "3"

ssh-keygen -A
test -e "\$PREFIX/var/service/sshd/run"
rm -f "\$PREFIX/var/service/sshd/down"

BASHRC="\$HOME/.bashrc"
touch "\$BASHRC"
if ! grep -qF 'export SVDIR=' "\$BASHRC"; then
  cat >> "\$BASHRC" <<'RC'

export PREFIX=/data/data/com.termux/files/usr
export SVDIR="\$PREFIX/var/service"
export PATH="\$HOME/bin:\$PATH"
RC
fi
EOF

# Stream ~/.cluster/node.env cleanly
"${ADB[@]}" shell "run-as com.termux sh -c 'mkdir -p /data/data/com.termux/files/home/.cluster && chmod 700 /data/data/com.termux/files/home/.cluster && cat > /data/data/com.termux/files/home/.cluster/node.env && chmod 600 /data/data/com.termux/files/home/.cluster/node.env'" <<ENV
NODE_ID="${NODE_ID}"
CLUSTER_NAME="${CLUSTER_NAME}"
CLUSTER_TOKEN="${CLUSTER_TOKEN}"
MDNS_HOSTNAME="${MDNS_HOSTNAME}"
HA_HOSTNAME="pocket-cloud.local"
AGENT_PORT="${AGENT_PORT}"
PORT="${AGENT_PORT}"
BRIDGE_PORT="8765"
ROLES="${ROLES}"
ENV

"${ADB[@]}" shell "run-as com.termux sh -c 'mkdir -p /data/data/com.termux/files/home/.termux/boot && cat > /data/data/com.termux/files/home/.termux/boot/00-server-boot.sh && chmod +x /data/data/com.termux/files/home/.termux/boot/00-server-boot.sh'" < "$REPO_ROOT/templates/boot/00-server-boot.sh"
"${ADB[@]}" shell "run-as com.termux sh -c 'mkdir -p /data/data/com.termux/files/home/bin && cat > /data/data/com.termux/files/home/bin/server-status && chmod +x /data/data/com.termux/files/home/bin/server-status'" < "$REPO_ROOT/templates/bin/server-status"

echo "[2/5] Running Termux provisioning script..."
"${ADB[@]}" shell "run-as com.termux /data/data/com.termux/files/usr/bin/bash /data/data/com.termux/files/home/provision.sh"

echo "[3/5] Running cold-start Termux:Boot simulation..."
"${ADB[@]}" shell "am force-stop com.termux"
sleep 1
"${ADB[@]}" shell "run-as com.termux /data/data/com.termux/files/usr/bin/am startservice --user 0 \
  -n com.termux/.app.TermuxService \
  -a com.termux.service_execute \
  -d file:///data/data/com.termux/files/home/.termux/boot/00-server-boot.sh \
  --ez com.termux.execute.background true" || echo "WARN: termux-am startservice returned $? (verifying TermuxService startup below)..." >&2
for _ in $(seq 1 20); do
  if "${ADB[@]}" shell "ps -A 2>/dev/null" | grep -q 'runsvdir' && "${ADB[@]}" shell "ps -A 2>/dev/null" | grep -q 'sshd'; then
    break
  fi
  sleep 1
done

echo "[4/5] Verifying foreground service, wake-lock, and processes..."
"${ADB[@]}" shell "dumpsys activity services com.termux | grep -E 'ServiceRecord|isForeground'"
"${ADB[@]}" shell "dumpsys power | grep 'termux:service-wakelock'"
"${ADB[@]}" shell "ps -A | grep -E 'runsvdir|sshd'"

echo "[5/5] Testing USB SSH fallback (dynamic port)..."
TERMUX_USER="$("${ADB[@]}" shell "run-as com.termux /data/data/com.termux/files/usr/bin/whoami" | tr -d '\r')"
WLAN_IP="$("${ADB[@]}" shell "ip -4 addr show wlan0 2>/dev/null | awk '/inet /{print \$2}' | cut -d/ -f1" | tr -d '\r')"
TS_IP="$("${ADB[@]}" shell "ip -4 addr show 2>/dev/null | awk '/inet 100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./{print \$2; exit}' | cut -d/ -f1" | tr -d '\r')"

LOCAL_SSH_PORT="$((18022 + RANDOM % 900))"
"${ADB[@]}" forward "tcp:${LOCAL_SSH_PORT}" "tcp:8022"
cleanup_ssh_fwd() {
  "${ADB[@]}" forward --remove "tcp:${LOCAL_SSH_PORT}" >/dev/null 2>&1 || true
}
trap cleanup_ssh_fwd EXIT

ssh -p "$LOCAL_SSH_PORT" -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null "${TERMUX_USER}@127.0.0.1" '~/bin/server-status'

echo ""
echo "Provisioning complete!"
echo "  Node ID:      ${NODE_ID}"
echo "  Termux user:  ${TERMUX_USER}"
echo "  LAN IP:       ${WLAN_IP:-unknown}"
echo "  Tailscale IP: ${TS_IP:-disconnected}"
echo "Next step:"
echo "  ./scripts/03-deploy-cluster-node.sh ${TERMUX_USER}@${WLAN_IP:-<phone-ip>} ${MDNS_HOSTNAME} ${AGENT_PORT} ${NODE_ID}"
