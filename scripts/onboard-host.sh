#!/usr/bin/env bash
# onboard-host.sh
# Non-Android workstation/server onboarding orchestrator for Pocket Cloud (Linux systemd --user).
# Zero-sudo: if Node.js is absent on a remote Linux host, bootstraps Node LTS into ~/.local/node.
#
# Usage:
#   ./scripts/onboard-host.sh --local [--id NAME] [--roles workstation,agy,worker] [--port 8080] [--mdns HOST.local] [--no-mdns]
#   ./scripts/onboard-host.sh --ssh user@host [--id NAME] [--roles server,docker,worker] [--port 8088] [--mdns HOST.local] [--no-mdns]

set -euo pipefail

LOCAL_MODE=0
SSH_TARGET=""
SSH_PORT="22"
NODE_ID=""
ROLES="workstation,worker"
ROLES_EXPLICIT=0
NODE_CLASS=""
POWER_MODE=""
HA_ELIGIBLE_OVERRIDE=""
CAPABILITIES=""
AGENT_PORT="8080"
MDNS_HOST=""
NO_MDNS=0
LAN_IP_OVERRIDE=""
TAILSCALE_IP_OVERRIDE=""
NODE_VERSION="${NODE_VERSION:-22.14.0}"
NODE_VERSION_LEGACY="${NODE_VERSION_LEGACY:-18.20.8}"
AGENT_NODE_OPTIONS="${AGENT_NODE_OPTIONS:-}"
TARGET_PLATFORM="linux"
TARGET_SERVICE_MANAGER="systemd-user"

usage() {
  cat <<EOF
Usage:
  $0 --local [--id NAME] [--roles workstation,agy,worker] [--capabilities cap1,cap2] [--port 8080] [--mdns HOST.local] [--no-mdns] [--node-version VER] [--node-options OPTS]
  $0 --ssh user@host [--ssh-port 22] [--id NAME] [--roles server,docker,worker] [--capabilities cap1,cap2] [--port 8088] [--mdns HOST.local] [--no-mdns] [--lan-ip IP] [--tailscale-ip IP] [--node-version VER] [--node-options OPTS]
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
    --id)
      NODE_ID="${2:-}"
      shift 2
      ;;
    --role|--roles)
      ROLES="${2:-workstation,worker}"
      ROLES_EXPLICIT=1
      shift 2
      ;;
    --endpoint)
      NODE_CLASS="endpoint"
      POWER_MODE="battery-mobile"
      HA_ELIGIBLE_OVERRIDE="0"
      shift
      ;;
    --capabilities)
      CAPABILITIES="${2:-}"
      shift 2
      ;;
    --port)
      AGENT_PORT="${2:-8080}"
      shift 2
      ;;
    --mdns)
      MDNS_HOST="${2:-}"
      shift 2
      ;;
    --no-mdns)
      NO_MDNS=1
      shift
      ;;
    --ssh-port)
      SSH_PORT="${2:-22}"
      shift 2
      ;;
    --lan-ip)
      LAN_IP_OVERRIDE="${2:-}"
      shift 2
      ;;
    --tailscale-ip)
      TAILSCALE_IP_OVERRIDE="${2:-}"
      shift 2
      ;;
    --node-version)
      NODE_VERSION="${2:-}"
      NODE_VERSION="${NODE_VERSION#v}"
      shift 2
      ;;
    --node-options)
      AGENT_NODE_OPTIONS="${2:-}"
      shift 2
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

if [ "$NODE_CLASS" = "endpoint" ] && [ "$ROLES_EXPLICIT" -eq 0 ]; then
  ROLES="endpoint,workstation"
fi

if [ "$LOCAL_MODE" -eq 1 ] && [ -n "$SSH_TARGET" ]; then
  echo "ERROR: Pass either --local or --ssh user@host, not both." >&2
  exit 1
fi
if [ "$LOCAL_MODE" -ne 1 ] && [ -z "$SSH_TARGET" ]; then
  echo "ERROR: Pass --local or --ssh user@host to enroll a Linux host." >&2
  exit 1
fi
if ! [[ "$AGENT_PORT" =~ ^[0-9]+$ ]] || [ "$AGENT_PORT" -lt 1 ] || [ "$AGENT_PORT" -gt 65535 ]; then
  echo "ERROR: Invalid --port '$AGENT_PORT'." >&2
  exit 1
fi
if ! [[ "$SSH_PORT" =~ ^[0-9]+$ ]] || [ "$SSH_PORT" -lt 1 ] || [ "$SSH_PORT" -gt 65535 ]; then
  echo "ERROR: Invalid --ssh-port '$SSH_PORT'." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/lib/cluster-init.sh
source "$SCRIPT_DIR/lib/cluster-init.sh"
init_cluster_env "$REPO_ROOT"

LOCAL_NODE_BIN="$(command -v node || true)"
if [ -z "$LOCAL_NODE_BIN" ]; then
  echo "ERROR: Local controller requires node in PATH." >&2
  exit 1
fi

build_peers_json() {
  REPO_ROOT="$REPO_ROOT" "$LOCAL_NODE_BIN" -e '
    const path = require("path");
    const { loadInventory, buildPeersPayload } = require(path.join(process.env.REPO_ROOT, "controller", "lib", "cluster"));
    const inv = loadInventory();
    process.stdout.write(buildPeersPayload(inv.nodes));
  '
}

bundle_agent_shared_libs() {
  local dest_agent_dir="$1"
  REPO_ROOT="$REPO_ROOT" DEST_AGENT_DIR="$dest_agent_dir" "$LOCAL_NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const AGENT_SHARED_LIBS = ["agent-harness", "app-kit", "command-bus", "context-router", "event-bus", "ui-kit"];
    const skipNames = new Set(["node_modules", ".git", "test", "tmp", ".cache"]);
    function copyDirFiltered(srcDir, destDir) {
      if (!fs.existsSync(srcDir)) return;
      fs.mkdirSync(destDir, { recursive: true });
      for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
        if (skipNames.has(ent.name)) continue;
        const src = path.join(srcDir, ent.name);
        const dst = path.join(destDir, ent.name);
        if (ent.isDirectory()) copyDirFiltered(src, dst);
        else if (ent.isFile()) fs.copyFileSync(src, dst);
      }
    }
    const sharedRoot = path.join(process.env.REPO_ROOT, "shared");
    const destSharedRoot = path.join(process.env.DEST_AGENT_DIR, "_shared");
    fs.mkdirSync(destSharedRoot, { recursive: true });
    for (const pkg of AGENT_SHARED_LIBS) {
      const srcPkg = path.join(sharedRoot, pkg);
      if (!fs.existsSync(srcPkg)) continue;
      const dstPkg = path.join(destSharedRoot, pkg);
      fs.rmSync(dstPkg, { recursive: true, force: true });
      copyDirFiltered(srcPkg, dstPkg);
    }
  '
}

render_unit_file() {
  local target_node_id="$1"
  local target_node_bin="$2"
  REPO_ROOT="$REPO_ROOT" NODE_ID="$target_node_id" NODE_BIN="$target_node_bin" "$LOCAL_NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const tpl = fs.readFileSync(path.join(process.env.REPO_ROOT, "templates", "systemd", "pocket-cloud-agent.service"), "utf8");
    const rendered = tpl
      .replace(/__NODE_ID__/g, process.env.NODE_ID)
      .replace(/__NODE_BIN__/g, process.env.NODE_BIN);
    process.stdout.write(rendered);
  '
}

render_watchdog_unit_file() {
  local target_node_id="$1"
  REPO_ROOT="$REPO_ROOT" NODE_ID="$target_node_id" "$LOCAL_NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const tpl = fs.readFileSync(path.join(process.env.REPO_ROOT, "templates", "systemd", "pocket-cloud-watchdog.service"), "utf8");
    const rendered = tpl.replace(/__NODE_ID__/g, process.env.NODE_ID);
    process.stdout.write(rendered);
  '
}

render_launchd_plist() {
  local target_home="$1"
  REPO_ROOT="$REPO_ROOT" TARGET_HOME="$target_home" "$LOCAL_NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const tpl = fs.readFileSync(path.join(process.env.REPO_ROOT, "templates", "launchd", "com.pocketcloud.agent.plist"), "utf8");
    const rendered = tpl.replace(/__HOME__/g, process.env.TARGET_HOME);
    process.stdout.write(rendered);
  '
}

render_clamshell_plist() {
  local target_home="$1"
  REPO_ROOT="$REPO_ROOT" TARGET_HOME="$target_home" "$LOCAL_NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const tpl = fs.readFileSync(path.join(process.env.REPO_ROOT, "templates", "launchd", "com.pocketcloud.clamshell.plist"), "utf8");
    const rendered = tpl.replace(/__HOME__/g, process.env.TARGET_HOME);
    process.stdout.write(rendered);
  '
}

render_launchd_runner() {
  local target_node_bin="$1"
  REPO_ROOT="$REPO_ROOT" NODE_BIN="$target_node_bin" "$LOCAL_NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const tpl = fs.readFileSync(path.join(process.env.REPO_ROOT, "templates", "launchd", "run-agent-macos.sh"), "utf8");
    const rendered = tpl.replace(/__NODE_BIN__/g, process.env.NODE_BIN);
    process.stdout.write(rendered);
  '
}

render_node_env() {
  local target_node_id="$1"
  local mdns_val="$2"
  cat <<EOF
NODE_ID=${target_node_id}
CLUSTER_NAME=${CLUSTER_NAME}
CLUSTER_TOKEN=${CLUSTER_TOKEN}
MDNS_HOSTNAME=${mdns_val}
HA_HOSTNAME=pocket-cloud.local
AGENT_PORT=${AGENT_PORT}
PORT=${AGENT_PORT}
ROLES=${ROLES}
NODE_PLATFORM=${TARGET_PLATFORM}
SERVICE_MANAGER=${TARGET_SERVICE_MANAGER}
BRIDGE_ENABLED=0
EOF
  if [ -n "$NODE_CLASS" ]; then
    printf 'NODE_CLASS=%s\n' "$NODE_CLASS"
  fi
  if [ -n "$POWER_MODE" ]; then
    printf 'POWER_MODE=%s\n' "$POWER_MODE"
  fi
  if [ -n "$HA_ELIGIBLE_OVERRIDE" ]; then
    printf 'HA_ELIGIBLE=%s\n' "$HA_ELIGIBLE_OVERRIDE"
  fi
  if [ -n "$CAPABILITIES" ]; then
    printf 'NODE_CAPABILITIES=%s\n' "$CAPABILITIES"
  fi
  if [ -n "$LAN_IP_OVERRIDE" ]; then
    printf 'LAN_IP_OVERRIDE=%s\n' "$LAN_IP_OVERRIDE"
  fi
  if [ -n "$TAILSCALE_IP_OVERRIDE" ]; then
    printf 'TAILSCALE_IP_OVERRIDE=%s\n' "$TAILSCALE_IP_OVERRIDE"
  fi
  if [ -n "$AGENT_NODE_OPTIONS" ]; then
    printf 'NODE_OPTIONS="%s"\n' "$AGENT_NODE_OPTIONS"
  fi
}

record_enrolled_node() {
  local status_json="$1"
  local target_node_id="$2"
  local mdns_val="$3"
  local transport_val="$4"
  local ssh_user_val="$5"
  local ssh_host_val="$6"

  REPO_ROOT="$REPO_ROOT" \
  STATUS_JSON="$status_json" \
  NODE_ID="$target_node_id" \
  MDNS_HOST="$mdns_val" \
  AGENT_PORT="$AGENT_PORT" \
  ROLES="$ROLES" \
  NODE_CLASS="$NODE_CLASS" \
  POWER_MODE="$POWER_MODE" \
  HA_ELIGIBLE_OVERRIDE="$HA_ELIGIBLE_OVERRIDE" \
  TRANSPORT_VAL="$transport_val" \
  SSH_USER_VAL="$ssh_user_val" \
  SSH_HOST_VAL="$ssh_host_val" \
  SSH_PORT="$SSH_PORT" \
  TARGET_PLATFORM="$TARGET_PLATFORM" \
  TARGET_SERVICE_MANAGER="$TARGET_SERVICE_MANAGER" \
  LAN_IP_OVERRIDE="$LAN_IP_OVERRIDE" \
  TAILSCALE_IP_OVERRIDE="$TAILSCALE_IP_OVERRIDE" \
  "$LOCAL_NODE_BIN" -e '
    const path = require("path");
    const { upsertNode } = require(path.join(process.env.REPO_ROOT, "controller", "lib", "cluster"));
    const st = JSON.parse(process.env.STATUS_JSON);
    const roles = process.env.ROLES.split(",").map((s) => s.trim()).filter(Boolean);
    const mdnsHost = process.env.MDNS_HOST ? process.env.MDNS_HOST : null;
    const lanIp = process.env.LAN_IP_OVERRIDE || (st.lanIp && st.lanIp !== "unknown" ? st.lanIp : (process.env.SSH_HOST_VAL || null));
    const rec = {
      id: process.env.NODE_ID,
      alias: process.env.NODE_ID,
      platform: st.platform || process.env.TARGET_PLATFORM || "linux",
      osName: st.osModel || "Workstation",
      serviceManager: st.serviceManager || process.env.TARGET_SERVICE_MANAGER || "systemd-user",
      transport: process.env.TRANSPORT_VAL,
      sshUser: process.env.SSH_USER_VAL,
      sshPort: Number(process.env.SSH_PORT) || 22,
      mdnsHost,
      lanIp,
      tailscaleIp: st.tailscaleIp || process.env.TAILSCALE_IP_OVERRIDE || null,
      agentPort: Number(process.env.AGENT_PORT) || 8080,
      roles,
      capabilities: Array.isArray(st.capabilities) ? st.capabilities : [],
      agyVersion: st.agyVersion || null,
      model: st.osModel || "Workstation",
      agentVersion: st.version || null,
      deviceOwner: false,
    };
    if (process.env.NODE_CLASS) rec.nodeClass = process.env.NODE_CLASS;
    if (process.env.POWER_MODE) rec.powerMode = process.env.POWER_MODE;
    if (process.env.HA_ELIGIBLE_OVERRIDE === "0") rec.haEligible = false;
    else if (process.env.HA_ELIGIBLE_OVERRIDE === "1") rec.haEligible = true;
    upsertNode(rec);
  '
}

if [ "$LOCAL_MODE" -eq 1 ]; then
  if [ -z "$NODE_ID" ]; then
    NODE_ID="$(hostname -s 2>/dev/null || hostname 2>/dev/null || cut -d. -f1 /proc/sys/kernel/hostname 2>/dev/null || uname -n)"
  fi
  if [[ ! "$NODE_ID" =~ ^[a-zA-Z0-9._-]+$ ]]; then
    echo "ERROR: Invalid node id '$NODE_ID'. Use alphanumeric, '.', '_', or '-'." >&2
    exit 1
  fi
  if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then
    echo "ERROR: systemd user session is unavailable (systemctl --user failed)." >&2
    exit 1
  fi
  if [ "$NO_MDNS" -eq 1 ]; then
    MDNS_HOST=""
  elif [ -z "$MDNS_HOST" ]; then
    SHORT_HOST="$(hostname -s 2>/dev/null || hostname 2>/dev/null || cut -d. -f1 /proc/sys/kernel/hostname 2>/dev/null || uname -n)"
    MDNS_HOST="${SHORT_HOST}.local"
  fi

  echo "=== Onboarding Local Linux Host Node: ${NODE_ID} (mdns=${MDNS_HOST:-disabled}, port=${AGENT_PORT}) ==="

  AGENT_DST="$HOME/apps/cluster-agent"
  CLUSTER_HOME="$HOME/.cluster"
  UNIT_DIR="$HOME/.config/systemd/user"
  UNIT_PATH="$UNIT_DIR/pocket-cloud-agent.service"

  mkdir -p "$AGENT_DST" "$CLUSTER_HOME/bin" "$CLUSTER_HOME/logs" "$CLUSTER_HOME/tmp" "$UNIT_DIR"
  chmod 700 "$CLUSTER_HOME"

  for src in "$REPO_ROOT/agent"/VERSION "$REPO_ROOT/agent"/ui.html "$REPO_ROOT/agent"/*.js; do
    [ -f "$src" ] || continue
    rel="$(basename "$src")"
    cp "$src" "$AGENT_DST/$rel"
    if [[ "$rel" == *.js ]]; then
      "$LOCAL_NODE_BIN" --check "$AGENT_DST/$rel"
    fi
  done
  if [ -d "$REPO_ROOT/agent/public" ]; then
    mkdir -p "$AGENT_DST/public"
    cp -r "$REPO_ROOT/agent/public/." "$AGENT_DST/public/"
  fi
  if [ -f "$REPO_ROOT/README.md" ]; then
    cp "$REPO_ROOT/README.md" "$AGENT_DST/README.md"
  fi
  bundle_agent_shared_libs "$AGENT_DST"

  render_node_env "$NODE_ID" "$MDNS_HOST" > "$CLUSTER_HOME/node.env"
  chmod 600 "$CLUSTER_HOME/node.env"

  build_peers_json > "$CLUSTER_HOME/peers.json"
  chmod 600 "$CLUSTER_HOME/peers.json"

  render_unit_file "$NODE_ID" "$LOCAL_NODE_BIN" > "$UNIT_PATH"
  cp "$REPO_ROOT/templates/linux/linux-watchdog.sh" "$CLUSTER_HOME/bin/linux-watchdog.sh"
  chmod 700 "$CLUSTER_HOME/bin/linux-watchdog.sh"
  bash -n "$CLUSTER_HOME/bin/linux-watchdog.sh"
  render_watchdog_unit_file "$NODE_ID" > "$UNIT_DIR/pocket-cloud-watchdog.service"

  systemctl --user daemon-reload
  systemctl --user enable pocket-cloud-agent.service pocket-cloud-watchdog.service >/dev/null
  systemctl --user restart pocket-cloud-agent.service
  systemctl --user restart pocket-cloud-watchdog.service

  if command -v loginctl >/dev/null 2>&1; then
    LINGER_VAL="$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo "")"
    if [ "$LINGER_VAL" != "yes" ]; then
      (loginctl enable-linger || loginctl enable-linger "$USER") >/dev/null 2>&1 || echo "WARN: Linger is '$LINGER_VAL'. Run: sudo loginctl enable-linger $USER"
    fi
  fi

  STATUS_JSON=""
  for _ in $(seq 1 30); do
    if STATUS_JSON="$(curl -fsS --max-time 2 "http://127.0.0.1:${AGENT_PORT}/api/status" 2>/dev/null)"; then
      break
    fi
    sleep 0.5
  done

  if [ -z "$STATUS_JSON" ]; then
    echo "ERROR: pocket-cloud-agent failed to answer on http://127.0.0.1:${AGENT_PORT}/api/status" >&2
    systemctl --user status pocket-cloud-agent.service --no-pager >&2 || true
    exit 1
  fi

  record_enrolled_node "$STATUS_JSON" "$NODE_ID" "$MDNS_HOST" "local" "${USER:-$(id -un)}" ""
  TS_OUT="$(tailscale ip -4 2>/dev/null || true)"
else
  # Remote SSH Linux onboarding (zero-sudo)
  ssh_run() {
    ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new "$SSH_TARGET" "$@"
  }
  ssh_run_n() {
    ssh -n -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new "$SSH_TARGET" "$@"
  }

  echo "=== Probing Remote Host via SSH (${SSH_TARGET}) ==="
  REMOTE_INFO="$(ssh_run_n 'printf "%s|%s|%s|%s\n" "$(id -un)" "$(uname -s)" "$(scutil --get LocalHostName 2>/dev/null || hostname -s 2>/dev/null || hostname 2>/dev/null || cut -d. -f1 /proc/sys/kernel/hostname 2>/dev/null || uname -n)" "$HOME"')"
  IFS='|' read -r REMOTE_USER REMOTE_OS REMOTE_HOST_SHORT REMOTE_HOME <<< "$REMOTE_INFO"
  if [[ "$SSH_TARGET" == *"@"* ]]; then
    SSH_HOST_PART="${SSH_TARGET#*@}"
  else
    SSH_HOST_PART="$SSH_TARGET"
  fi

  if [ "$REMOTE_OS" = "Darwin" ]; then
    TARGET_PLATFORM="macos"
    TARGET_SERVICE_MANAGER="launchd-user"
  else
    TARGET_PLATFORM="linux"
    TARGET_SERVICE_MANAGER="systemd-user"
  fi

  if [ -z "$NODE_ID" ]; then
    NODE_ID="$REMOTE_HOST_SHORT"
  fi
  if [[ ! "$NODE_ID" =~ ^[a-zA-Z0-9._-]+$ ]]; then
    echo "ERROR: Invalid node id '$NODE_ID'. Use alphanumeric, '.', '_', or '-'." >&2
    exit 1
  fi
  if [ "$NO_MDNS" -eq 1 ]; then
    MDNS_HOST=""
  elif [ -z "$MDNS_HOST" ]; then
    MDNS_HOST="${REMOTE_HOST_SHORT}.local"
  fi

  if [ "$REMOTE_OS" != "Darwin" ]; then
    if ! ssh_run_n 'systemctl --user show-environment >/dev/null 2>&1'; then
      echo "ERROR: Remote systemd user session is unavailable on ${SSH_TARGET}." >&2
      exit 1
    fi
  fi

  if [ -z "$TAILSCALE_IP_OVERRIDE" ]; then
    if [ "$REMOTE_OS" = "Darwin" ]; then
      REMOTE_TS_IP="$(ssh_run_n 'TS_BIN="$(command -v tailscale || true)"; [ -z "$TS_BIN" ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && TS_BIN=/Applications/Tailscale.app/Contents/MacOS/Tailscale; [ -n "$TS_BIN" ] && "$TS_BIN" ip -4 2>/dev/null | head -n 1 || true' | tr -d '\r\n')"
      if [ -n "$REMOTE_TS_IP" ]; then
        HAS_TS_IFACE="$(ssh_run_n "ifconfig 2>/dev/null | grep -Fq '${REMOTE_TS_IP}' && echo 1 || echo 0" | tr -d '\r\n')"
        if [ "$HAS_TS_IFACE" != "1" ]; then
          TAILSCALE_IP_OVERRIDE="$REMOTE_TS_IP"
        fi
      fi
    else
      REMOTE_TS_IP="$(ssh_run_n 'tailscale ip -4 2>/dev/null | head -n 1 || true' | tr -d '\r\n')"
      if [ -n "$REMOTE_TS_IP" ]; then
        HAS_TS_IFACE="$(ssh_run_n "ip -4 addr show 2>/dev/null | grep -Fq '${REMOTE_TS_IP}' && echo 1 || echo 0" | tr -d '\r\n')"
        if [ "$HAS_TS_IFACE" != "1" ]; then
          TAILSCALE_IP_OVERRIDE="$REMOTE_TS_IP"
        fi
      fi
    fi
  fi

  if [ "$REMOTE_OS" = "Darwin" ]; then
    REMOTE_NODE_BIN="$(ssh_run_n '
      set -euo pipefail
      export PATH="$HOME/.local/bin:/opt/local/bin:/usr/local/bin:$PATH"
      if command -v node >/dev/null 2>&1; then
        command -v node
        exit 0
      fi
      for cand in "$HOME/.local/bin/node" /opt/local/bin/node /usr/local/bin/node; do
        if [ -x "$cand" ]; then
          echo "$cand"
          exit 0
        fi
      done
      echo "ERROR: Node.js not found on macOS host (checked ~/.local/bin/node, /opt/local/bin/node, /usr/local/bin/node)." >&2
      exit 1
    ')"
  else
  # Resolve or install user-space Node.js v22 LTS cleanly (no sudo)
  REMOTE_NODE_BIN="$(ssh_run_n "
    set -euo pipefail
    export PATH=\"\$HOME/.local/bin:/usr/local/bin:\$PATH\"
    if command -v node >/dev/null 2>&1; then
      command -v node
      exit 0
    fi
    if [ -x \"\$HOME/.local/node/bin/node\" ]; then
      mkdir -p \"\$HOME/.local/bin\"
      ln -sf \"\$HOME/.local/node/bin/node\" \"\$HOME/.local/bin/node\"
      ln -sf \"\$HOME/.local/node/bin/npm\" \"\$HOME/.local/bin/npm\" 2>/dev/null || true
      ln -sf \"\$HOME/.local/node/bin/npx\" \"\$HOME/.local/bin/npx\" 2>/dev/null || true
      echo \"\$HOME/.local/bin/node\"
      exit 0
    fi
    UNAME_M=\$(uname -m)
    case \"\$UNAME_M\" in
      x86_64|amd64) ARCH=x64 ;;
      aarch64|arm64) ARCH=arm64 ;;
      armv7l|armv7*) ARCH=armv7l ;;
      *) echo \"Unsupported arch: \$UNAME_M\" >&2; exit 1 ;;
    esac
    EFFECTIVE_NODE_VERSION=\"${NODE_VERSION}\"
    NODE_MAJOR=\"\${EFFECTIVE_NODE_VERSION%%.*}\"
    if [ \"\$NODE_MAJOR\" -ge 20 ] 2>/dev/null; then
      HAS_GLIBCXX_26=0
      for lib in /usr/lib/*/libstdc++.so.6 /usr/lib/libstdc++.so.6 /usr/lib64/libstdc++.so.6; do
        if [ -r \"\$lib\" ] && grep -aq \"GLIBCXX_3.4.26\" \"\$lib\"; then
          HAS_GLIBCXX_26=1
          break
        fi
      done
      if [ \"\$HAS_GLIBCXX_26\" -eq 0 ]; then
        echo \"WARN: GLIBCXX_3.4.26 missing on host; using Node v${NODE_VERSION_LEGACY} instead of v${NODE_VERSION}\" >&2
        EFFECTIVE_NODE_VERSION=\"${NODE_VERSION_LEGACY}\"
      fi
    fi
    TARBALL=\"node-v\${EFFECTIVE_NODE_VERSION}-linux-\${ARCH}.tar.xz\"
    URL=\"https://nodejs.org/dist/v\${EFFECTIVE_NODE_VERSION}/\${TARBALL}\"
    mkdir -p \"\$HOME/.local/node\" \"\$HOME/.local/bin\"
    TMP_TGZ=\$(mktemp /tmp/node-install.XXXXXX.tar.xz)
    trap 'rm -f \"\$TMP_TGZ\"' EXIT
    curl -fsSL \"\$URL\" -o \"\$TMP_TGZ\"
    tar -xJf \"\$TMP_TGZ\" -C \"\$HOME/.local/node\" --strip-components=1
    ln -sf \"\$HOME/.local/node/bin/node\" \"\$HOME/.local/bin/node\"
    ln -sf \"\$HOME/.local/node/bin/npm\" \"\$HOME/.local/bin/npm\"
    ln -sf \"\$HOME/.local/node/bin/npx\" \"\$HOME/.local/bin/npx\"
    \"\$HOME/.local/node/bin/node\" -v >/dev/null
    echo \"\$HOME/.local/bin/node\"
  ")"
  fi

  echo "=== Onboarding Remote Host Node (${TARGET_PLATFORM}): ${NODE_ID} (node=${REMOTE_NODE_BIN}, mdns=${MDNS_HOST:-disabled}, port=${AGENT_PORT}) ==="

  AGENT_FILES=()
  for src in "$REPO_ROOT/agent"/VERSION "$REPO_ROOT/agent"/ui.html "$REPO_ROOT/agent"/*.js; do
    [ -f "$src" ] || continue
    AGENT_FILES+=("$(basename "$src")")
  done
  if [ -d "$REPO_ROOT/agent/public" ]; then
    AGENT_FILES+=("public")
  fi

  TAR_ARGS=(-C "$REPO_ROOT/agent" "${AGENT_FILES[@]}")
  if [ -f "$REPO_ROOT/README.md" ]; then
    TAR_ARGS+=(-C "$REPO_ROOT" README.md)
  fi
  SHARED_STAGE_DIR="$(mktemp -d)"
  trap 'rm -rf "$SHARED_STAGE_DIR"' EXIT
  bundle_agent_shared_libs "$SHARED_STAGE_DIR"
  TAR_ARGS+=(-C "$SHARED_STAGE_DIR" _shared)
  if [ "$REMOTE_OS" = "Darwin" ]; then
    tar -czf - "${TAR_ARGS[@]}" | ssh_run "
      set -euo pipefail
      export PATH=\"\$HOME/.local/bin:/opt/local/bin:/usr/local/bin:\$PATH\"
      mkdir -p ~/apps/cluster-agent ~/.cluster/logs ~/.cluster/tmp ~/Library/LaunchAgents
      chmod 700 ~/.cluster
      rm -rf ~/apps/cluster-agent/_shared
      tar -xzf - -C ~/apps/cluster-agent
      for f in ~/apps/cluster-agent/*.js; do
        \"$REMOTE_NODE_BIN\" --check \"\$f\"
      done
    "
  else
    tar -czf - "${TAR_ARGS[@]}" | ssh_run "
      set -euo pipefail
      export PATH=\"\$HOME/.local/bin:/usr/local/bin:\$PATH\"
      mkdir -p ~/apps/cluster-agent ~/.cluster/logs ~/.cluster/tmp ~/.config/systemd/user
      chmod 700 ~/.cluster
      rm -rf ~/apps/cluster-agent/_shared
      tar -xzf - -C ~/apps/cluster-agent
      for f in ~/apps/cluster-agent/*.js; do
        \"$REMOTE_NODE_BIN\" --check \"\$f\"
      done
    "
  fi
  rm -rf "$SHARED_STAGE_DIR"
  trap - EXIT

  render_node_env "$NODE_ID" "$MDNS_HOST" | ssh_run 'cat > ~/.cluster/node.env && chmod 600 ~/.cluster/node.env'
  build_peers_json | ssh_run 'cat > ~/.cluster/peers.json && chmod 600 ~/.cluster/peers.json'

  if [ "$REMOTE_OS" = "Darwin" ]; then
    render_launchd_runner "$REMOTE_NODE_BIN" | ssh_run 'cat > ~/.cluster/run-agent-macos.sh && chmod 700 ~/.cluster/run-agent-macos.sh'
    render_launchd_plist "$REMOTE_HOME" | ssh_run 'cat > ~/Library/LaunchAgents/com.pocketcloud.agent.plist'
    render_clamshell_plist "$REMOTE_HOME" | ssh_run 'cat > ~/Library/LaunchAgents/com.pocketcloud.clamshell.plist'
    cat "$REPO_ROOT/templates/launchd/clamshell-keepawake.c" | ssh_run '
      mkdir -p ~/.cluster/bin
      cat > ~/.cluster/bin/clamshell-keepawake.c
      if command -v clang >/dev/null 2>&1; then
        clang ~/.cluster/bin/clamshell-keepawake.c -framework IOKit -framework CoreFoundation -O2 -o ~/.cluster/bin/clamshell-keepawake
        chmod 755 ~/.cluster/bin/clamshell-keepawake
        rm -f ~/.cluster/bin/clamshell-keepawake.c
      fi
    '
    ssh_run_n '
      set -euo pipefail
      launchctl unload ~/Library/LaunchAgents/com.pocketcloud.agent.plist >/dev/null 2>&1 || true
      launchctl load -w ~/Library/LaunchAgents/com.pocketcloud.agent.plist
      if [ -x ~/.cluster/bin/clamshell-keepawake ] && [ -f ~/Library/LaunchAgents/com.pocketcloud.clamshell.plist ]; then
        launchctl unload ~/Library/LaunchAgents/com.pocketcloud.clamshell.plist >/dev/null 2>&1 || true
        launchctl load -w ~/Library/LaunchAgents/com.pocketcloud.clamshell.plist
      fi
    '
  else
  render_unit_file "$NODE_ID" "$REMOTE_NODE_BIN" | ssh_run 'cat > ~/.config/systemd/user/pocket-cloud-agent.service'
  ssh_run 'mkdir -p ~/.cluster/bin && cat > ~/.cluster/bin/linux-watchdog.sh && chmod 700 ~/.cluster/bin/linux-watchdog.sh && bash -n ~/.cluster/bin/linux-watchdog.sh' < "$REPO_ROOT/templates/linux/linux-watchdog.sh"
  render_watchdog_unit_file "$NODE_ID" | ssh_run 'cat > ~/.config/systemd/user/pocket-cloud-watchdog.service'

  ssh_run_n '
    set -euo pipefail
    systemctl --user daemon-reload
    systemctl --user enable pocket-cloud-agent.service pocket-cloud-watchdog.service >/dev/null
    systemctl --user restart pocket-cloud-agent.service
    systemctl --user restart pocket-cloud-watchdog.service
    if command -v loginctl >/dev/null 2>&1; then
      LINGER_VAL="$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo "")"
      if [ "$LINGER_VAL" != "yes" ]; then
        (loginctl enable-linger || loginctl enable-linger "$USER" || sudo -n loginctl enable-linger "$USER") >/dev/null 2>&1 || echo "WARN: Linger remained '\''$LINGER_VAL'\''. Run manually on host if reboot persistence is needed: sudo loginctl enable-linger $USER" >&2
      fi
    fi
    LINGER_AFTER="$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo "")"
    echo "LINGER=${LINGER_AFTER}"
  '
  fi

  STATUS_JSON="$(ssh_run_n "
    set -euo pipefail
    for _ in \$(seq 1 30); do
      if out=\$(curl -fsS --max-time 2 \"http://127.0.0.1:${AGENT_PORT}/api/status\" 2>/dev/null); then
        printf '%s' \"\$out\"
        exit 0
      fi
      sleep 0.5
    done
    if [ \"${REMOTE_OS}\" = \"Darwin\" ]; then
      launchctl list com.pocketcloud.agent >&2 || true
      tail -n 30 ~/.cluster/logs/agent.log >&2 || true
    else
      systemctl --user status pocket-cloud-agent.service --no-pager >&2 || true
    fi
    exit 1
  ")"

  if [ -z "$STATUS_JSON" ]; then
    echo "ERROR: Remote pocket-cloud-agent failed to answer on http://127.0.0.1:${AGENT_PORT}/api/status" >&2
    exit 1
  fi

  record_enrolled_node "$STATUS_JSON" "$NODE_ID" "$MDNS_HOST" "ssh" "$REMOTE_USER" "$SSH_HOST_PART"
  if [ "$REMOTE_OS" = "Darwin" ]; then
    TS_OUT="$(ssh_run_n 'TS_BIN="$(command -v tailscale || true)"; [ -z "$TS_BIN" ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && TS_BIN=/Applications/Tailscale.app/Contents/MacOS/Tailscale; [ -n "$TS_BIN" ] && "$TS_BIN" ip -4 2>/dev/null || true')"
  else
    TS_OUT="$(ssh_run_n 'tailscale ip -4 2>/dev/null || true')"
  fi
fi

echo "=== Syncing Cluster Inventory & Peer Maps ==="
"$SCRIPT_DIR/clusterctl" sync
"$SCRIPT_DIR/clusterctl" status || true

if [ "$TARGET_PLATFORM" = "linux" ]; then
  echo ""
  echo "Optional Tier 2 root network watchdog (NIC, gateway & Tailscale auto-heal):"
  if [ "$LOCAL_MODE" -eq 1 ]; then
    echo "  ./scripts/install-linux-watchdog-root.sh --local"
  else
    echo "  ./scripts/install-linux-watchdog-root.sh --ssh ${SSH_TARGET} --ssh-port ${SSH_PORT}"
  fi
fi

if [ -z "$TS_OUT" ] && [ "$TARGET_PLATFORM" != "macos" ]; then
  echo ""
  echo "Note: Tailscale is not active on '${NODE_ID}'. LAN access works now; to join the tailnet run:"
  echo "  curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up"
fi
