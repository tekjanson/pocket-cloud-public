#!/usr/bin/env bash
# 03-deploy-cluster-node.sh
# Deploys mdns-responder (<node>.local) and cluster-agent (:${AGENT_PORT}) over SSH,
# retires legacy demo-web if present, registers runit services, and upserts inventory/nodes.json.
#
# Usage:
#   ./scripts/03-deploy-cluster-node.sh <ssh-target> [mdns-hostname] [agent-port] [node-id] [roles] [ssh-port] [adb-serial]
# Example:
#   ./scripts/03-deploy-cluster-node.sh node-android-1 node-android-1.local 8080 node-android-1 worker,web

set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <ssh-target> [mdns-hostname] [agent-port] [node-id] [roles] [ssh-port] [adb-serial]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/lib/cluster-init.sh
source "$SCRIPT_DIR/lib/cluster-init.sh"
init_cluster_env "$REPO_ROOT"

SSH_TARGET="$1"
RAW_HOST="${2:-${SSH_TARGET%.local}.local}"
MDNS_HOSTNAME="${RAW_HOST%.local}.local"
AGENT_PORT="${3:-8080}"
NODE_ID="${4:-${MDNS_HOSTNAME%.local}}"
ROLES="${5:-worker}"
SSH_PORT_OVERRIDE="${6:-}"
SERIAL="${7:-${ADB_SERIAL:-}}"
LAN_IP_OVERRIDE="${LAN_IP_OVERRIDE:-}"
HA_ELIGIBLE="${HA_ELIGIBLE:-}"
HA_PRIORITY="${HA_PRIORITY:-}"
NO_MDNS="${NO_MDNS:-0}"

SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=8)
if [ -n "$SSH_PORT_OVERRIDE" ]; then
  SSH_OPTS+=(-p "$SSH_PORT_OVERRIDE" -o UserKnownHostsFile=/dev/null)
elif [[ "$SSH_TARGET" == *@* ]]; then
  SSH_OPTS+=(-p 8022)
fi

echo "[1/5] Preparing node credentials, app directories, and retiring legacy demo-web..."
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "
set -euo pipefail
export PREFIX=/data/data/com.termux/files/usr
export SVDIR=\"\$PREFIX/var/service\"

mkdir -p ~/.cluster ~/apps/mdns-responder ~/apps/cluster-agent
chmod 700 ~/.cluster

cat > ~/.cluster/node.env <<'ENV'
NODE_ID=${NODE_ID}
CLUSTER_NAME=${CLUSTER_NAME}
CLUSTER_TOKEN=${CLUSTER_TOKEN}
MDNS_HOSTNAME=${MDNS_HOSTNAME}
HA_HOSTNAME=pocket-cloud.local
AGENT_PORT=${AGENT_PORT}
PORT=${AGENT_PORT}
BRIDGE_PORT=8765
ROLES=${ROLES}
ENV
${LAN_IP_OVERRIDE:+printf 'LAN_IP_OVERRIDE=%s\n' '${LAN_IP_OVERRIDE}' >> ~/.cluster/node.env}
${HA_ELIGIBLE:+printf 'HA_ELIGIBLE=%s\n' '${HA_ELIGIBLE}' >> ~/.cluster/node.env}
${HA_PRIORITY:+printf 'HA_PRIORITY=%s\n' '${HA_PRIORITY}' >> ~/.cluster/node.env}
chmod 600 ~/.cluster/node.env

cat > ~/apps/mdns-responder/.env <<'ENV'
MDNS_HOSTNAME=${MDNS_HOSTNAME}
HA_HOSTNAME=pocket-cloud.local
HTTP_PORT=${AGENT_PORT}
SSH_PORT=8022
ENV

cat > ~/apps/cluster-agent/.env <<'ENV'
NODE_ID=${NODE_ID}
MDNS_HOSTNAME=${MDNS_HOSTNAME}
PORT=${AGENT_PORT}
BRIDGE_PORT=8765
ROLES=${ROLES}
ENV
chmod 600 ~/apps/cluster-agent/.env

if [ -d \"\$SVDIR/demo-web\" ]; then
  echo 'Retiring legacy demo-web service on port ${AGENT_PORT}...'
  sv down \"\$SVDIR/demo-web\" >/dev/null 2>&1 || true
  sleep 1
  rm -rf \"\$SVDIR/demo-web\"
fi
"

echo "[2/5] Uploading mdns-responder, cluster-agent, boot script, and server-status..."
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'cat > ~/apps/mdns-responder/package.json' < "$REPO_ROOT/templates/mdns-responder/package.json"
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'cat > ~/apps/mdns-responder/index.js' < "$REPO_ROOT/templates/mdns-responder/index.js"

TAR_ARGS=(-C "$REPO_ROOT/agent" .)
if [ -f "$REPO_ROOT/README.md" ]; then
  TAR_ARGS+=(-C "$REPO_ROOT" README.md)
fi
tar -czf - "${TAR_ARGS[@]}" | ssh "${SSH_OPTS[@]}" "$SSH_TARGET" '
  set -euo pipefail
  rm -rf ~/apps/cluster-agent.staging
  mkdir -p ~/apps/cluster-agent.staging
  tar -xzf - -C ~/apps/cluster-agent.staging
  node --check ~/apps/cluster-agent.staging/index.js
  if [ -f ~/apps/cluster-agent/.env ]; then
    cp ~/apps/cluster-agent/.env ~/apps/cluster-agent.staging/.env
    chmod 600 ~/apps/cluster-agent.staging/.env
  fi
  rm -rf ~/apps/cluster-agent.prev
  if [ -d ~/apps/cluster-agent ]; then
    mv ~/apps/cluster-agent ~/apps/cluster-agent.prev
  fi
  mv ~/apps/cluster-agent.staging ~/apps/cluster-agent
'

ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'mkdir -p ~/.termux/boot ~/bin && cat > ~/.termux/boot/00-server-boot.sh && chmod +x ~/.termux/boot/00-server-boot.sh' < "$REPO_ROOT/templates/boot/00-server-boot.sh"
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'cat > ~/bin/server-status && chmod +x ~/bin/server-status' < "$REPO_ROOT/templates/bin/server-status"

echo "[3/5] Installing mdns dependency & registering runit services..."
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" '
set -euo pipefail
export PREFIX=/data/data/com.termux/files/usr
export SVDIR="$PREFIX/var/service"
cd ~/apps/mdns-responder
if [ ! -d node_modules/multicast-dns ]; then
  npm install --omit=dev
fi
mkdir -p "$SVDIR/mdns-responder/log" "$SVDIR/cluster-agent/log" "$SVDIR/cluster-watchdog/log"
'

ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'cat > /data/data/com.termux/files/usr/var/service/mdns-responder/run && chmod +x /data/data/com.termux/files/usr/var/service/mdns-responder/run' < "$REPO_ROOT/templates/runit/mdns-responder.run"
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'cat > /data/data/com.termux/files/usr/var/service/mdns-responder/log/run && chmod +x /data/data/com.termux/files/usr/var/service/mdns-responder/log/run' < "$REPO_ROOT/templates/runit/mdns-responder.log.run"
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'cat > /data/data/com.termux/files/usr/var/service/cluster-agent/run && chmod +x /data/data/com.termux/files/usr/var/service/cluster-agent/run' < "$REPO_ROOT/templates/runit/cluster-agent.run"
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'cat > /data/data/com.termux/files/usr/var/service/cluster-agent/log/run && chmod +x /data/data/com.termux/files/usr/var/service/cluster-agent/log/run' < "$REPO_ROOT/templates/runit/cluster-agent.log.run"
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'cat > /data/data/com.termux/files/usr/var/service/cluster-watchdog/run && chmod +x /data/data/com.termux/files/usr/var/service/cluster-watchdog/run' < "$REPO_ROOT/templates/runit/cluster-watchdog.run"
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'cat > /data/data/com.termux/files/usr/var/service/cluster-watchdog/log/run && chmod +x /data/data/com.termux/files/usr/var/service/cluster-watchdog/log/run' < "$REPO_ROOT/templates/runit/cluster-watchdog.log.run"

echo "[4/5] Restarting services and verifying local /health & /api/status..."
STATUS_JSON="$(ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "
set -euo pipefail
export PREFIX=/data/data/com.termux/files/usr
export SVDIR=\"\$PREFIX/var/service\"
sleep 4
sv restart \"\$SVDIR/mdns-responder\" >/dev/null 2>&1 || sv up \"\$SVDIR/mdns-responder\" >/dev/null 2>&1 || true
sv restart \"\$SVDIR/cluster-agent\" >/dev/null 2>&1 || sv up \"\$SVDIR/cluster-agent\" >/dev/null 2>&1 || true
sv restart \"\$SVDIR/cluster-watchdog\" >/dev/null 2>&1 || sv up \"\$SVDIR/cluster-watchdog\" >/dev/null 2>&1 || true
for i in \$(seq 1 15); do
  if curl -sf --max-time 2 \"http://127.0.0.1:${AGENT_PORT}/health\" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -sf --max-time 5 \"http://127.0.0.1:${AGENT_PORT}/api/status?refresh=1\"
")"

TERMUX_USER="$(ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'whoami' | tr -d '\r')"

echo "[5/5] Recording node metadata in inventory/nodes.json..."
MODEL="Unknown Android"
ANDROID_VER=""
SDK_INT=0
ABI="arm64-v8a"
if [ -n "$SERIAL" ]; then
  MODEL="$(adb -s "$SERIAL" shell getprop ro.product.model | tr -d '\r')"
  ANDROID_VER="$(adb -s "$SERIAL" shell getprop ro.build.version.release | tr -d '\r')"
  SDK_INT="$(adb -s "$SERIAL" shell getprop ro.build.version.sdk | tr -d '\r' || echo 0)"
  ABI="$(adb -s "$SERIAL" shell getprop ro.product.cpu.abi | tr -d '\r')"
fi

NODE_RECORD="$(NO_MDNS="${NO_MDNS}" LAN_IP_OVERRIDE="${LAN_IP_OVERRIDE}" node -e '
  const st = JSON.parse(process.argv[1]);
  const [nodeId, mdnsHost, termuxUser, agentPort, rolesStr, model, serial, androidVer, sdkStr, abi] = process.argv.slice(2);
  const bridge = st.bridge || {};
  const roles = rolesStr.split(",").map(s => s.trim()).filter(Boolean);
  const rec = {
    id: nodeId,
    alias: nodeId,
    mdnsHost: process.env.NO_MDNS === "1" ? null : mdnsHost,
    tailscaleIp: st.tailscaleIp || bridge.tailscaleIp || null,
    lanIp: (st.lanIp && st.lanIp !== "unknown") ? st.lanIp : (process.env.LAN_IP_OVERRIDE || bridge.lanIp || null),
    termuxUser,
    sshPort: 8022,
    agentPort: parseInt(agentPort, 10) || 8080,
    bridgePort: st.bridgePort || 8765,
    agentVersion: st.version || "1.0.0",
    model: bridge.model || model,
    serial: serial || null,
    androidVersion: bridge.androidRelease || androidVer || null,
    sdk: bridge.sdk || parseInt(sdkStr, 10) || null,
    abi: bridge.abi || abi || st.arch,
    roles,
    deviceOwner: Boolean(bridge.isDeviceOwner)
  };
  console.log(JSON.stringify(rec));
' "$STATUS_JSON" "$NODE_ID" "$MDNS_HOSTNAME" "$TERMUX_USER" "$AGENT_PORT" "$ROLES" "$MODEL" "$SERIAL" "$ANDROID_VER" "$SDK_INT" "$ABI")"

upsert_node_inventory "$NODE_RECORD"

# Sync non-secret cluster peer directory to this node & all other online peers
PEERS_JSON="$(node -e '
  const fs = require("fs");
  const inv = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const list = (inv.nodes || []).map((n) => ({
    id: n.id,
    mdnsHost: n.mdnsHost,
    lanIp: n.lanIp || null,
    tailscaleIp: n.tailscaleIp || null,
    agentPort: n.agentPort || 8080,
    roles: Array.isArray(n.roles) ? n.roles : [],
    model: n.model || null,
    androidVersion: n.androidVersion || null
  }));
  process.stdout.write(JSON.stringify(list, null, 2) + "\n");
' "$REPO_ROOT/inventory/nodes.json")"

printf '%s' "$PEERS_JSON" | ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'mkdir -p ~/.cluster && chmod 700 ~/.cluster && cat > ~/.cluster/peers.json && chmod 600 ~/.cluster/peers.json'

node -e '
  const { loadInventory, nodeRequest } = require(process.argv[1]);
  const currentId = process.argv[2];
  const peersJson = process.argv[3];
  const inv = loadInventory();
  Promise.allSettled(
    (inv.nodes || [])
      .filter((n) => n.id !== currentId)
      .map((n) => nodeRequest(n, "PUT", "/api/files?path=.cluster/peers.json", { content: peersJson, mode: "600" }, { timeoutMs: 4000 }))
  ).then(() => process.exit(0));
' "$REPO_ROOT/controller/lib/cluster.js" "$NODE_ID" "$PEERS_JSON" || true

echo "Deployed & inventoried node '$NODE_ID':"
echo "$NODE_RECORD" | jq .
