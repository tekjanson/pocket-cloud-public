#!/usr/bin/env bash
# node-red-ctl.sh
# Manage singleton Active-Standby Node-RED across the primary Docker host and the Android cluster.
# Enforces mutual exclusion so two instances NEVER run simultaneously.
#
# Usage:
#   ./scripts/node-red-ctl.sh status
#   ./scripts/node-red-ctl.sh cutover-to-cluster [--node <node-id>]
#   ./scripts/node-red-ctl.sh rollback-to-host
#   ./scripts/node-red-ctl.sh failover <target-node>
#   ./scripts/node-red-ctl.sh sync-standby [--from <node-id>]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ -f "$REPO_ROOT/.cluster/site-config.env" ]; then
  # shellcheck disable=SC1091
  source "$REPO_ROOT/.cluster/site-config.env"
fi
DOCKER_HOST_TARGET="${NODE_RED_HOST:-${DOCKER_HOST_SSH:-root@127.0.0.1}}"
DOCKER_HOST_NAME="${DOCKER_HOST_NODE:-server-1}"
DEFAULT_CLUSTER_NODE="${NODERED_DEFAULT_NODE:-node-android-1}"

resolve_node_ssh() {
  local node_id="$1"
  node -e '
    const { resolveSshTarget } = require("./controller/lib/cluster");
    (async () => {
      const s = await resolveSshTarget(process.argv[1]);
      process.stdout.write(`${s.port}|${s.target}`);
    })().catch((e) => { console.error(e.message); process.exit(1); });
  ' "$node_id"
}

get_node_ids() {
  cd "$REPO_ROOT" && node -e '
    const { loadInventory } = require("./controller/lib/cluster");
    for (const n of loadInventory().nodes || []) {
      if (!n.platform || n.platform === "android") console.log(n.id);
    }
  '
}

ssh_node() {
  local node_id="$1"
  shift
  local info port target
  info="$(cd "$REPO_ROOT" && resolve_node_ssh "$node_id")"
  port="${info%%|*}"
  target="${info#*|}"
  ssh -n -p "$port" -o BatchMode=yes -o ConnectTimeout=6 -o StrictHostKeyChecking=accept-new "$target" "$@"
}

ssh_docker_host() {
  ssh -n -o BatchMode=yes -o ConnectTimeout=6 "$DOCKER_HOST_TARGET" "$@"
}

ensure_node_red_down_on_phone() {
  local nid="$1"
  ssh_node "$nid" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; if [ -d "$SVDIR/node-red" ]; then touch "$SVDIR/node-red/down"; sv down "$SVDIR/node-red" >/dev/null 2>&1 || true; fi'
}

cmd_status() {
  local active_count=0
  local b_state="unreachable"
  local b_http="000"
  if b_state="$(ssh_docker_host "docker inspect --format '{{.State.Running}}' node-red 2>/dev/null || echo missing" 2>/dev/null)"; then
    if [ "$b_state" = "true" ]; then
      active_count=$((active_count + 1))
      b_http="$(ssh_docker_host "curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:1880/ || echo 000" 2>/dev/null || echo 000)"
    fi
  else
    b_state="unreachable"
  fi
  printf "%-18s %-14s HTTP=%s (Docker backup host)\n" "$DOCKER_HOST_NAME" "running=$b_state" "$b_http"

  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] && continue
    local res="unreachable|0|0|000"
    res="$(ssh_node "$nid" '
      export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"
      state="not_installed"
      downflag=0
      installed=0
      code="000"
      if [ -f "$HOME/apps/node-red/data/projects/smartHome/flows.json" ]; then installed=1; fi
      if [ -d "$SVDIR/node-red" ]; then
        [ -f "$SVDIR/node-red/down" ] && downflag=1
        st_raw="$(sv status "$SVDIR/node-red" 2>/dev/null || true)"
        case "$st_raw" in
          run:*) state="run" ;;
          down:*) state="down" ;;
          *) state="${st_raw%%:*}" ;;
        esac
      fi
      if [ "$state" = "run" ]; then
        code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 2 http://127.0.0.1:1880/ 2>/dev/null || echo 000)"
      fi
      printf "%s|%s|%s|%s" "$state" "$downflag" "$installed" "$code"
    ' 2>/dev/null || echo "unreachable|0|0|000")"
    IFS='|' read -r st df inst code <<< "$res"
    [ "$st" = "run" ] && active_count=$((active_count + 1))
    printf "%-18s state=%-14s standby_down_file=%s staged=%s HTTP=%s\n" "$nid" "$st" "$df" "$inst" "$code"
  done

  echo "Active Node-RED instances: $active_count"
  if [ "$active_count" -gt 1 ]; then
    echo "WARNING: MULTIPLE NODE-RED INSTANCES RUNNING ($active_count)! Stop extras immediately to avoid duplicate actions." >&2
    return 2
  fi
  return 0
}

wait_phone_http() {
  local nid="$1"
  for _ in $(seq 1 25); do
    local code
    code="$(ssh_node "$nid" "curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:1880/ || echo 000" 2>/dev/null || echo 000)"
    if [ "$code" = "200" ]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

refresh_cluster_apps() {
  curl -sf --max-time 4 "http://pocket-cloud.local:8080/api/cluster/apps" >/dev/null 2>&1 || true
}

cmd_cutover_to_cluster() {
  local target_node="$DEFAULT_CLUSTER_NODE"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --node) target_node="${2:-$DEFAULT_CLUSTER_NODE}"; shift 2 ;;
      *) echo "Unknown arg: $1" >&2; exit 1 ;;
    esac
  done

  echo "[1/4] Verifying staged Node-RED project on '$target_node'..."
  if ! ssh_node "$target_node" 'test -f "$HOME/apps/node-red/data/projects/smartHome/flows.json" && test -x "$PREFIX/var/service/node-red/run"'; then
    echo "ERROR: Node-RED is not staged/registered on '$target_node'." >&2
    exit 1
  fi

  echo "[2/4] Stopping Node-RED container on $DOCKER_HOST_NAME ($DOCKER_HOST_TARGET)..."
  ssh_docker_host "docker stop node-red >/dev/null 2>&1 || true"
  local b_running
  b_running="$(ssh_docker_host "docker inspect --format '{{.State.Running}}' node-red 2>/dev/null || echo false")"
  if [ "$b_running" = "true" ]; then
    echo "ERROR: $DOCKER_HOST_NAME node-red container is still running! Aborting cutover." >&2
    exit 1
  fi

  echo "[3/4] Ensuring all non-target phones keep node-red stopped (standby)..."
  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] || [ "$nid" = "$target_node" ] && continue
    ensure_node_red_down_on_phone "$nid" 2>/dev/null || true
  done

  echo "[4/4] Starting Node-RED singleton on '$target_node'..."
  ssh_node "$target_node" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; rm -f "$SVDIR/node-red/down"; sv up "$SVDIR/node-red"'
  if ! wait_phone_http "$target_node"; then
    echo "ERROR: Node-RED on '$target_node' did not respond HTTP 200 within 25s!" >&2
    "$SCRIPT_DIR/clusterctl" logs "$target_node" node-red --lines 40 >&2 || true
    exit 1
  fi
  refresh_cluster_apps
  echo "Cutover complete! Active Node-RED host: $target_node"
  cmd_status
}

cmd_rollback_to_host() {
  echo "[1/3] Stopping Node-RED across all Android cluster phones..."
  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] && continue
    ensure_node_red_down_on_phone "$nid" 2>/dev/null || true
  done

  echo "[2/3] Starting untouched Node-RED container on $DOCKER_HOST_NAME..."
  ssh_docker_host "docker start node-red >/dev/null"
  local ok=0
  for _ in $(seq 1 20); do
    local code
    code="$(ssh_docker_host "curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:1880/ || echo 000" || echo 000)"
    if [ "$code" = "200" ]; then
      ok=1
      break
    fi
    sleep 1
  done
  if [ "$ok" -ne 1 ]; then
    echo "ERROR: $DOCKER_HOST_NAME Node-RED did not become HTTP 200 within 20s!" >&2
    exit 1
  fi
  refresh_cluster_apps
  echo "[3/3] Rollback complete! Active Node-RED restored on $DOCKER_HOST_NAME."
  cmd_status
}

cmd_failover() {
  local target_node="${1:-}"
  if [ -z "$target_node" ]; then
    echo "Usage: $0 failover <target-node>" >&2
    exit 1
  fi
  echo "[1/4] Verifying '$target_node' is staged with Node-RED flows..."
  if ! ssh_node "$target_node" 'test -f "$HOME/apps/node-red/data/projects/smartHome/flows.json" && test -x "$PREFIX/var/service/node-red/run"'; then
    echo "ERROR: '$target_node' does not have Node-RED staged. Run sync-standby first." >&2
    exit 1
  fi

  echo "[2/4] Stopping Node-RED on $DOCKER_HOST_NAME (if running) & all other cluster phones..."
  ssh_docker_host "docker stop node-red >/dev/null 2>&1 || true" || true
  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] || [ "$nid" = "$target_node" ] && continue
    ensure_node_red_down_on_phone "$nid" 2>/dev/null || true
  done

  echo "[3/4] Starting Node-RED singleton on '$target_node'..."
  ssh_node "$target_node" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; rm -f "$SVDIR/node-red/down"; sv up "$SVDIR/node-red"'
  if ! wait_phone_http "$target_node"; then
    echo "ERROR: Node-RED failed to become HTTP 200 on '$target_node'" >&2
    exit 1
  fi
  refresh_cluster_apps
  echo "[4/4] Failover complete!"
  cmd_status
}

cmd_sync_standby() {
  local src_node="$DEFAULT_CLUSTER_NODE"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --from) src_node="${2:-$DEFAULT_CLUSTER_NODE}"; shift 2 ;;
      *) echo "Unknown arg: $1" >&2; exit 1 ;;
    esac
  done

  echo "[1/2] Checking source Node-RED installation on '$src_node'..."
  ssh_node "$src_node" 'test -f "$HOME/apps/node-red/data/projects/smartHome/flows.json"'
  local src_info src_port src_target
  src_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$src_node")"
  src_port="${src_info%%|*}"
  src_target="${src_info#*|}"

  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] || [ "$nid" = "$src_node" ] && continue
    echo "[2/2] Syncing warm standby onto '$nid' (kept DOWN / disabled)..."
    ensure_node_red_down_on_phone "$nid" || true
    local dst_info dst_port dst_target
    dst_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$nid")"
    dst_port="${dst_info%%|*}"
    dst_target="${dst_info#*|}"

    ssh -p "$src_port" -o BatchMode=yes -o ConnectTimeout=6 "$src_target" \
      'tar --exclude="*.log" --exclude=".npm" -czf - -C "$HOME/apps" node-red' \
      | ssh -p "$dst_port" -o BatchMode=yes -o ConnectTimeout=8 "$dst_target" \
        'mkdir -p "$HOME/apps" && tar -xzf - -C "$HOME/apps" && chmod 700 "$HOME/apps/node-red/data/.ssh" "$HOME/apps/node-red/data/projects/.sshkeys" 2>/dev/null || true && chmod 600 "$HOME/apps/node-red/data/.ssh/id_ed25519" "$HOME/apps/node-red/data/projects/.sshkeys/"* "$HOME/apps/node-red/data/projects/smartHome/flows_cred.json" 2>/dev/null || true'

    cd "$REPO_ROOT" && node -e '
      const { nodeRequest } = require("./controller/lib/cluster");
      (async () => {
        const nid = process.argv[1];
        const r = await nodeRequest(nid, "POST", "/api/apps", {
          name: "node-red",
          displayName: "Node-RED",
          description: "Smart Home Automation (Active-Standby Singleton)",
          port: 1880,
          hostname: "node-red.local",
          routePrefix: "/apps/node-red",
          basePath: "",
          stripPrefix: true,
          healthPath: "/",
          icon: "NR",
          color: "#dc2626",
          version: "4.0.9",
          command: "\"$PREFIX/bin/node\" \"$HOME/apps/node-red/node_modules/node-red/red.js\" --userDir \"$HOME/apps/node-red/data\"",
          workdir: "apps/node-red",
          env: {
            PORT: "1880",
            TZ: "America/New_York",
            NODE_RED_ENABLE_PROJECTS: "true",
            FLOWS: "flows.json"
          },
          enable: false
        }, { timeoutMs: 15000 });
        if (!r.ok) throw new Error(JSON.stringify(r.data));
      })().catch((e) => { console.error(e); process.exit(1); });
    ' "$nid"
    ensure_node_red_down_on_phone "$nid"
  done

  refresh_cluster_apps
  echo "Warm standby sync complete!"
  cmd_status
}

CMD="${1:-status}"
shift || true
case "$CMD" in
  status) cmd_status "$@" ;;
  cutover-to-cluster) cmd_cutover_to_cluster "$@" ;;
  rollback-to-host) cmd_rollback_to_host "$@" ;;
  failover) cmd_failover "$@" ;;
  sync-standby) cmd_sync_standby "$@" ;;
  -h|--help|help) sed -n '2,12p' "$0" ;;
  *) echo "Unknown subcommand: $CMD" >&2; exit 1 ;;
esac
