#!/usr/bin/env bash
# mqtt-ctl.sh
# Manage singleton Active-Standby Mosquitto MQTT broker across the primary Docker host
# and the Android cluster, including atomic repointing of Zigbee2MQTT, Node-RED,
# cluster-agent energy telemetry, and Home Assistant.
#
# Usage:
#   ./scripts/mqtt-ctl.sh status
#   ./scripts/mqtt-ctl.sh cutover-to-cluster [--node <node-id>]
#   ./scripts/mqtt-ctl.sh failover <target-node> [--from <prev-node>]
#   ./scripts/mqtt-ctl.sh sync-standby [--from <node-id>]
#   ./scripts/mqtt-ctl.sh repoint-clients <broker-ip> [--ha-ip <ip>]
#   ./scripts/mqtt-ctl.sh rollback-to-host

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ -f "$REPO_ROOT/.cluster/site-config.env" ]; then
  # shellcheck disable=SC1091
  source "$REPO_ROOT/.cluster/site-config.env"
fi
DOCKER_HOST_TARGET="${MQTT_HOST_SSH:-${DOCKER_HOST_SSH:-root@127.0.0.1}}"
DOCKER_HOST_NAME="${DOCKER_HOST_NODE:-server-1}"
DOCKER_HOST_LAN_IP="${Z2M_PRIMARY_HOST:-${SERVER_HOST_IP:-127.0.0.1}}"
HA_HOST_LAN_IP="${SERVER_HOST_IP:-127.0.0.1}"
DEFAULT_CLUSTER_NODE="${MQTT_DEFAULT_NODE:-node-android-1}"
DEFAULT_NR_NODE="${NODERED_DEFAULT_NODE:-node-android-2}"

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

get_node_ts_ip() {
  local node_id="$1"
  cd "$REPO_ROOT" && node -e '
    const { getNode } = require("./controller/lib/cluster");
    const n = getNode(process.argv[1]);
    if (!n || !n.tailscaleIp) throw new Error("Missing tailscaleIp in inventory for " + process.argv[1]);
    process.stdout.write(String(n.tailscaleIp));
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

ensure_mosquitto_down_on_phone() {
  local nid="$1"
  ssh_node "$nid" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; if [ -d "$SVDIR/mosquitto" ]; then touch "$SVDIR/mosquitto/down"; sv down "$SVDIR/mosquitto" >/dev/null 2>&1 || true; fi'
}

wait_phone_mqtt() {
  local nid="$1"
  for _ in $(seq 1 15); do
    local ok
    ok="$(ssh_node "$nid" '
      node -e "
        const net = require(\"net\");
        const s = net.connect(1883, \"127.0.0.1\", () => { console.log(\"TCP_OK\"); s.destroy(); });
        s.on(\"error\", () => process.exit(1));
      " >/dev/null 2>&1 && mosquitto_sub -h 127.0.0.1 -p 1883 -t "\$SYS/broker/version" -C 1 -W 3 >/dev/null 2>&1 && echo 1 || echo 0
    ' 2>/dev/null || echo 0)"
    if [ "$ok" = "1" ]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

refresh_cluster_apps() {
  curl -sf --max-time 6 "http://pocket-cloud.local:8080/api/cluster/apps" >/dev/null 2>&1 || true
}

register_mosquitto_app_on_phone() {
  local nid="$1"
  cd "$REPO_ROOT" && node -e '
    const { nodeRequest } = require("./controller/lib/cluster");
    (async () => {
      const nid = process.argv[1];
      const r = await nodeRequest(nid, "POST", "/api/apps", {
        name: "mosquitto",
        displayName: "Mosquitto MQTT",
        description: "Smart Home MQTT Broker :1883 / WS :9001 (Active-Standby Singleton)",
        port: 1883,
        hostname: "mqtt.local",
        routePrefix: "/apps/mosquitto",
        basePath: "",
        stripPrefix: true,
        healthPath: "/",
        icon: "MQ",
        color: "#8b5cf6",
        version: "2.1.4",
        command: "\"$PREFIX/bin/mosquitto\" -c \"$HOME/apps/mosquitto/mosquitto.conf\"",
        workdir: "apps/mosquitto",
        env: { TZ: "America/New_York" },
        enable: false
      }, { timeoutMs: 15000 });
      if (!r.ok) throw new Error(JSON.stringify(r.data));
    })().catch((e) => { console.error(e); process.exit(1); });
  ' "$nid"
}

cmd_status() {
  local active_count=0
  local b_raw="unreachable|unknown|0|-"
  if b_raw="$(ssh_docker_host '
    r="$(docker inspect --format "{{.State.Running}}" mqtt 2>/dev/null || echo missing)"
    rp="$(docker inspect --format "{{.HostConfig.RestartPolicy.Name}}" mqtt 2>/dev/null || echo unknown)"
    p1883="0"
    clients="-"
    if [ "$r" = "true" ]; then
      ss -tln 2>/dev/null | grep -q ":1883 " && p1883="1" || true
      clients="$(docker exec mqtt mosquitto_sub -h 127.0.0.1 -t "\$SYS/broker/clients/connected" -C 1 -W 2 2>/dev/null || echo "-")"
    fi
    printf "%s|%s|%s|%s" "$r" "$rp" "$p1883" "$clients"
  ' 2>/dev/null)"; then
    :
  else
    b_raw="unreachable|unknown|0|-"
  fi
  IFS='|' read -r b_run b_rp b_1883 b_clients <<< "$b_raw"
  [ "$b_run" = "true" ] && active_count=$((active_count + 1))
  printf "%-18s running=%-6s restart=%-15s port1883=%s clients=%s (Docker backup host)\n" \
    "$DOCKER_HOST_NAME/mqtt" "$b_run" "$b_rp" "$b_1883" "$b_clients"

  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] && continue
    local res="unreachable|0|0|0|0|-"
    res="$(ssh_node "$nid" '
      export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"
      state="not_installed"
      downflag=0
      staged=0
      p1883=0
      p9001=0
      clients="-"
      if command -v mosquitto >/dev/null 2>&1 && [ -f "$HOME/apps/mosquitto/mosquitto.conf" ]; then
        staged=1
      fi
      if [ -d "$SVDIR/mosquitto" ]; then
        [ -f "$SVDIR/mosquitto/down" ] && downflag=1
        st_raw="$(sv status "$SVDIR/mosquitto" 2>/dev/null || true)"
        case "$st_raw" in
          run:*) state="run" ;;
          down:*) state="down" ;;
          *) state="${st_raw%%:*}" ;;
        esac
      fi
      if [ "$state" = "run" ]; then
        node -e "const n=require(\"net\"); const a=n.connect(1883,\"127.0.0.1\",()=>{a.destroy();}); a.on(\"error\",()=>process.exit(1));" 2>/dev/null && p1883=1 || true
        node -e "const n=require(\"net\"); const a=n.connect(9001,\"127.0.0.1\",()=>{a.destroy();}); a.on(\"error\",()=>process.exit(1));" 2>/dev/null && p9001=1 || true
        clients="$(mosquitto_sub -h 127.0.0.1 -p 1883 -t "\$SYS/broker/clients/connected" -C 1 -W 2 2>/dev/null || echo "-")"
      fi
      printf "%s|%s|%s|%s|%s|%s" "$state" "$downflag" "$staged" "$p1883" "$p9001" "$clients"
    ' 2>/dev/null || echo "unreachable|0|0|0|0|-")"
    IFS='|' read -r st df staged p1883 p9001 clients <<< "$res"
    [ "$st" = "run" ] && active_count=$((active_count + 1))
    printf "%-18s state=%-14s standby_down_file=%s staged=%s ports=1883:%s,9001:%s clients=%s\n" \
      "$nid" "$st" "$df" "$staged" "$p1883" "$p9001" "$clients"
  done

  echo "Active MQTT brokers: $active_count"
  if [ "$active_count" -gt 1 ]; then
    echo "WARNING: MULTIPLE MQTT BROKERS RUNNING ($active_count)! Stop extras immediately." >&2
    return 2
  fi
  return 0
}

cmd_repoint_clients() {
  local broker_ip="${1:-}"
  shift || true
  local ha_ip=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --ha-ip) ha_ip="${2:-}"; shift 2 ;;
      *) echo "Unknown arg: $1" >&2; exit 1 ;;
    esac
  done
  if [ -z "$broker_ip" ]; then
    echo "Usage: $0 repoint-clients <broker-ip> [--ha-ip <ip>]" >&2
    exit 1
  fi
  if [ -z "$ha_ip" ]; then
    ha_ip="$broker_ip"
  fi

  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)

  echo "[repoint 1/4] Updating Zigbee2MQTT mqtt.server -> mqtt://$broker_ip:1883..."
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] && continue
    ssh_node "$nid" "
      set -e
      export PREFIX=/data/data/com.termux/files/usr SVDIR=\"\$PREFIX/var/service\"
      CFG=\"\$HOME/apps/zigbee2mqtt/data/configuration.yaml\"
      if [ -f \"\$CFG\" ]; then
        cd \"\$HOME/apps/zigbee2mqtt\"
        node - \"$broker_ip\" << 'EOF'
const fs = require(\"fs\");
const path = require(\"path\");
const yaml = require(require.resolve(\"js-yaml\", { paths: [process.cwd()] }));
const brokerIp = process.argv[2];
const cfgPath = path.join(process.env.HOME, \"apps/zigbee2mqtt/data/configuration.yaml\");
const cfg = yaml.load(fs.readFileSync(cfgPath, \"utf8\")) || {};
cfg.mqtt = cfg.mqtt || {};
cfg.mqtt.server = \"mqtt://\" + brokerIp + \":1883\";
const tmp = cfgPath + \".tmp\";
fs.writeFileSync(tmp, yaml.dump(cfg, { lineWidth: -1 }), { mode: 0o600 });
fs.renameSync(tmp, cfgPath);
fs.chmodSync(cfgPath, 0o600);
console.log(\"Z2M mqtt.server=\" + cfg.mqtt.server);
EOF
        st=\"\$(sv status \"\$SVDIR/zigbee2mqtt\" 2>/dev/null || true)\"
        case \"\$st\" in
          run:*)
            echo \"  Restarting active zigbee2mqtt on $nid...\"
            sv -w 30 restart \"\$SVDIR/zigbee2mqtt\" || sv -w 30 force-restart \"\$SVDIR/zigbee2mqtt\"
            for _ in \$(seq 1 30); do
              code=\"\$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:8081/ || echo 000)\"
              if [ \"\$code\" = \"200\" ]; then echo \"  $nid zigbee2mqtt HTTP=200\"; break; fi
              sleep 1
            done
            ;;
        esac
      fi
    "
  done

  echo "[repoint 2/4] Updating Node-RED mqtt-broker -> $broker_ip..."
  local nr_node=""
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] && continue
    local nst
    nst="$(ssh_node "$nid" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv status "$SVDIR/node-red" 2>/dev/null || true' 2>/dev/null || true)"
    case "$nst" in
      run:*) nr_node="$nid"; break ;;
    esac
  done
  if [ -z "$nr_node" ]; then
    nr_node="$DEFAULT_NR_NODE"
  fi
  ssh_node "$nr_node" "
    set -e
    export PREFIX=/data/data/com.termux/files/usr SVDIR=\"\$PREFIX/var/service\"
    node - \"$broker_ip\" << 'EOF'
const fs = require(\"fs\");
const path = require(\"path\");
const brokerIp = process.argv[2];
const base = path.join(process.env.HOME, \"apps/node-red/data/projects/smartHome\");
for (const rel of [\"flows.json\", \"config-nodes.json\"]) {
  const fp = path.join(base, rel);
  if (!fs.existsSync(fp)) continue;
  const arr = JSON.parse(fs.readFileSync(fp, \"utf8\"));
  let changed = 0;
  for (const n of arr) {
    if (n && (n.id === \"5be6e8f4c5d6c918\" || n.type === \"mqtt-broker\")) {
      n.broker = brokerIp;
      changed++;
    }
  }
  if (changed > 0) {
    fs.writeFileSync(fp + \".tmp\", JSON.stringify(arr, null, 4) + \"\n\");
    fs.renameSync(fp + \".tmp\", fp);
  }
  console.log(rel + \" updated=\" + changed + \" broker=\" + brokerIp);
}
EOF
    st=\"\$(sv status \"\$SVDIR/node-red\" 2>/dev/null || true)\"
    case \"\$st\" in
      run:*)
        sv -w 20 restart \"\$SVDIR/node-red\" || sv -w 20 force-restart \"\$SVDIR/node-red\"
        for _ in \$(seq 1 25); do
          code=\"\$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:1880/ || echo 000)\"
          if [ \"\$code\" = \"200\" ]; then echo \"  $nr_node node-red HTTP=200\"; break; fi
          sleep 1
        done
        ;;
    esac
  "
  "$SCRIPT_DIR/node-red-ctl.sh" sync-standby --from "$nr_node" >/dev/null

  echo "[repoint 3/4] Updating cluster-agent energy telemetry -> $broker_ip:1883..."
  "$SCRIPT_DIR/clusterctl" energy config --host "$broker_ip" --port 1883 >/dev/null

  echo "[repoint 4/4] Updating Home Assistant on $DOCKER_HOST_NAME -> $ha_ip:1883..."
  ssh_docker_host '
    set -e
    docker run --rm --entrypoint sh -v "$HOME/home-server/HA_CONFIG:/config" ghcr.io/home-assistant/home-assistant:stable -c "
      set -e
      p=/config/.storage/core.config_entries
      [ -f \"\$p.bak-pre-cluster-mqtt\" ] || cp -p \"\$p\" \"\$p.bak-pre-cluster-mqtt\"
      cp -p \"\$p\" \"\$p.bak-last\"
    "
    docker stop homeassistant >/dev/null
  '
  ssh_docker_host "
    set -e
    docker run --rm --entrypoint python3 -v \"\$HOME/home-server/HA_CONFIG:/config\" ghcr.io/home-assistant/home-assistant:stable -c '
import json, os
p = \"/config/.storage/core.config_entries\"
with open(p, \"r\") as f:
    doc = json.load(f)
patched = 0
for entry in doc.get(\"data\", {}).get(\"entries\", []):
    if entry.get(\"domain\") == \"mqtt\":
        entry[\"title\"] = \"$ha_ip\"
        entry.setdefault(\"data\", {})[\"broker\"] = \"$ha_ip\"
        patched += 1
assert patched >= 1, \"No HA MQTT config entry found\"
tmp = p + \".tmp\"
with open(tmp, \"w\") as f:
    json.dump(doc, f, indent=2)
os.chmod(tmp, 0o600)
os.replace(tmp, p)
print(\"HA_MQTT_PATCHED=\", patched, \"broker=$ha_ip\")
'
    docker start homeassistant >/dev/null
    ok=0
    for _ in \$(seq 1 45); do
      code=\"\$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:8123/ || echo 000)\"
      if [ \"\$code\" = \"200\" ] || [ \"\$code\" = \"302\" ]; then
        ok=1
        echo \"HA_HTTP=\$code\"
        break
      fi
      sleep 1
    done
    [ \"\$ok\" -eq 1 ] || { echo \"ERROR: Home Assistant did not answer HTTP 200/302 within 45s\" >&2; exit 1; }
  "
}

cmd_cutover_to_cluster() {
  local target_node="$DEFAULT_CLUSTER_NODE"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --node) target_node="${2:-$DEFAULT_CLUSTER_NODE}"; shift 2 ;;
      *) echo "Unknown arg: $1" >&2; exit 1 ;;
    esac
  done

  local target_ts_ip
  target_ts_ip="$(get_node_ts_ip "$target_node")"

  echo "[1/7] Verifying staged Mosquitto on '$target_node' ($target_ts_ip)..."
  if ! ssh_node "$target_node" 'command -v mosquitto >/dev/null && test -f "$HOME/apps/mosquitto/mosquitto.conf" && test -x "$PREFIX/var/service/mosquitto/run"'; then
    echo "ERROR: Mosquitto is not staged/registered on '$target_node'." >&2
    exit 1
  fi

  echo "[2/7] Stopping $DOCKER_HOST_NAME mqtt container (--restart=no)..."
  ssh_docker_host "docker update --restart=no mqtt >/dev/null && docker stop mqtt >/dev/null 2>&1 || true"
  local b_running
  b_running="$(ssh_docker_host "docker inspect --format '{{.State.Running}}' mqtt 2>/dev/null || echo false")"
  if [ "$b_running" = "true" ]; then
    echo "ERROR: $DOCKER_HOST_NAME mqtt container is still running! Aborting." >&2
    exit 1
  fi

  echo "[3/7] Migrating mosquitto.db onto '$target_node'..."
  local dst_info dst_port dst_target
  dst_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$target_node")"
  dst_port="${dst_info%%|*}"
  dst_target="${dst_info#*|}"
  ssh_docker_host 'docker run --rm -v "$HOME/home-server/data:/data:ro" eclipse-mosquitto:2.0 sh -c "test -f /data/mosquitto.db && cat /data/mosquitto.db"' \
    | ssh -p "$dst_port" -o BatchMode=yes -o ConnectTimeout=8 "$dst_target" 'mkdir -p "$HOME/apps/mosquitto/data" && cat > "$HOME/apps/mosquitto/data/mosquitto.db"' || true

  echo "[4/7] Ensuring all non-target phones keep mosquitto stopped (standby)..."
  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] || [ "$nid" = "$target_node" ] && continue
    ensure_mosquitto_down_on_phone "$nid" 2>/dev/null || true
  done

  echo "[5/7] Starting Mosquitto singleton on '$target_node'..."
  ssh_node "$target_node" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; rm -f "$SVDIR/mosquitto/down"; sv up "$SVDIR/mosquitto"'
  if ! wait_phone_mqtt "$target_node"; then
    echo "WARN: mosquitto did not come up cleanly with migrated DB — retrying fresh DB..." >&2
    ssh_node "$target_node" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv down "$SVDIR/mosquitto" >/dev/null 2>&1 || true; mv -f "$HOME/apps/mosquitto/data/mosquitto.db" "$HOME/apps/mosquitto/data/mosquitto.db.incompatible" 2>/dev/null || true; sv up "$SVDIR/mosquitto"'
    if ! wait_phone_mqtt "$target_node"; then
      echo "ERROR: Mosquitto failed to start on '$target_node'!" >&2
      "$SCRIPT_DIR/clusterctl" logs "$target_node" mosquitto --lines 40 >&2 || true
      exit 1
    fi
  fi

  echo "[6/7] Repointing all smart-home clients -> $target_ts_ip:1883..."
  cmd_repoint_clients "$target_ts_ip" --ha-ip "$target_ts_ip"

  echo "[7/7] Refreshing cluster apps & status..."
  refresh_cluster_apps
  echo "MQTT cutover complete! Active broker: $target_node ($target_ts_ip:1883)"
  cmd_status
}

cmd_failover() {
  local target_node="${1:-}"
  shift || true
  local from_node=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --from) from_node="${2:-}"; shift 2 ;;
      *) echo "Unknown arg: $1" >&2; exit 1 ;;
    esac
  done
  if [ -z "$target_node" ]; then
    echo "Usage: $0 failover <target-node> [--from <prev-node>]" >&2
    exit 1
  fi

  local target_ts_ip
  target_ts_ip="$(get_node_ts_ip "$target_node")"

  echo "[1/6] Verifying '$target_node' ($target_ts_ip) has Mosquitto staged..."
  ssh_node "$target_node" 'command -v mosquitto >/dev/null && test -f "$HOME/apps/mosquitto/mosquitto.conf" && test -x "$PREFIX/var/service/mosquitto/run"'

  echo "[2/6] Ensuring $DOCKER_HOST_NAME mqtt is stopped (--restart=no)..."
  ssh_docker_host "docker update --restart=no mqtt >/dev/null 2>&1 || true; docker stop mqtt >/dev/null 2>&1 || true"

  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  if [ -z "$from_node" ]; then
    for nid in "${node_ids[@]}"; do
      [ -z "$nid" ] || [ "$nid" = "$target_node" ] && continue
      local st
      st="$(ssh_node "$nid" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv status "$SVDIR/mosquitto" 2>/dev/null || true' 2>/dev/null || true)"
      case "$st" in
        run:*) from_node="$nid"; break ;;
      esac
    done
  fi

  echo "[3/6] Stopping Mosquitto on all non-target cluster phones..."
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] || [ "$nid" = "$target_node" ] && continue
    ensure_mosquitto_down_on_phone "$nid" 2>/dev/null || true
  done

  if [ -n "$from_node" ] && [ "$from_node" != "$target_node" ]; then
    echo "Copying mosquitto.db from '$from_node' to '$target_node'..."
    local src_info src_port src_target dst_info dst_port dst_target
    src_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$from_node")"
    src_port="${src_info%%|*}"
    src_target="${src_info#*|}"
    dst_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$target_node")"
    dst_port="${dst_info%%|*}"
    dst_target="${dst_info#*|}"
    ssh -n -p "$src_port" -o BatchMode=yes -o ConnectTimeout=6 "$src_target" 'test -f "$HOME/apps/mosquitto/data/mosquitto.db" && cat "$HOME/apps/mosquitto/data/mosquitto.db"' \
      | ssh -p "$dst_port" -o BatchMode=yes -o ConnectTimeout=8 "$dst_target" 'mkdir -p "$HOME/apps/mosquitto/data" && cat > "$HOME/apps/mosquitto/data/mosquitto.db"' || true
  fi

  echo "[4/6] Starting Mosquitto singleton on '$target_node'..."
  ssh_node "$target_node" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; rm -f "$SVDIR/mosquitto/down"; sv up "$SVDIR/mosquitto"'
  if ! wait_phone_mqtt "$target_node"; then
    echo "ERROR: Mosquitto failed to become ready on '$target_node'!" >&2
    exit 1
  fi

  echo "[5/6] Repointing all clients -> $target_ts_ip:1883..."
  cmd_repoint_clients "$target_ts_ip" --ha-ip "$target_ts_ip"

  echo "[6/6] Refreshing cluster apps..."
  refresh_cluster_apps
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

  echo "[1/2] Checking source Mosquitto installation on '$src_node'..."
  ssh_node "$src_node" 'test -f "$HOME/apps/mosquitto/mosquitto.conf"'
  local src_info src_port src_target
  src_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$src_node")"
  src_port="${src_info%%|*}"
  src_target="${src_info#*|}"

  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] || [ "$nid" = "$src_node" ] && continue
    echo "[2/2] Syncing Mosquitto warm standby onto '$nid' (kept DOWN / disabled)..."
    ensure_mosquitto_down_on_phone "$nid" || true
    ssh_node "$nid" '
      export PREFIX=/data/data/com.termux/files/usr PATH="$PREFIX/bin:$PATH" DEBIAN_FRONTEND=noninteractive
      if ! command -v mosquitto >/dev/null 2>&1; then
        apt-get update -y && apt-get install -y mosquitto || {
          printf "deb https://packages-cf.termux.dev/apt/termux-main stable main\n" > "$PREFIX/etc/apt/sources.list"
          apt-get update -y && apt-get install -y mosquitto
        }
      fi
    '
    local dst_info dst_port dst_target
    dst_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$nid")"
    dst_port="${dst_info%%|*}"
    dst_target="${dst_info#*|}"

    ssh -n -p "$src_port" -o BatchMode=yes -o ConnectTimeout=6 "$src_target" \
      'tar -czf - -C "$HOME/apps" mosquitto' \
      | ssh -p "$dst_port" -o BatchMode=yes -o ConnectTimeout=8 "$dst_target" \
        'mkdir -p "$HOME/apps" && tar -xzf - -C "$HOME/apps"'

    register_mosquitto_app_on_phone "$nid"
    ensure_mosquitto_down_on_phone "$nid"
  done

  refresh_cluster_apps
  echo "Mosquitto warm standby sync complete!"
  cmd_status
}

cmd_rollback_to_host() {
  echo "[1/5] Stopping Mosquitto across all Android cluster phones..."
  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] && continue
    ensure_mosquitto_down_on_phone "$nid" 2>/dev/null || true
  done

  echo "[2/5] Starting $DOCKER_HOST_NAME mqtt container (--restart=always)..."
  ssh_docker_host "docker update --restart=always mqtt >/dev/null && docker start mqtt >/dev/null"
  local ok=0
  for _ in $(seq 1 20); do
    if ssh_docker_host "docker exec mqtt mosquitto_sub -h 127.0.0.1 -t '\$SYS/broker/version' -C 1 -W 2 >/dev/null 2>&1"; then
      ok=1
      break
    fi
    sleep 1
  done
  if [ "$ok" -ne 1 ]; then
    echo "ERROR: $DOCKER_HOST_NAME mqtt did not become ready within 20s!" >&2
    exit 1
  fi

  echo "[3/5] Repointing clients back to $DOCKER_HOST_NAME ($DOCKER_HOST_LAN_IP / HA $HA_HOST_LAN_IP)..."
  cmd_repoint_clients "$DOCKER_HOST_LAN_IP" --ha-ip "$HA_HOST_LAN_IP"

  echo "[4/5] Refreshing cluster apps..."
  refresh_cluster_apps

  echo "[5/5] Rollback complete!"
  cmd_status
}

CMD="${1:-status}"
shift || true
case "$CMD" in
  status) cmd_status "$@" ;;
  cutover-to-cluster) cmd_cutover_to_cluster "$@" ;;
  failover) cmd_failover "$@" ;;
  sync-standby) cmd_sync_standby "$@" ;;
  repoint-clients) cmd_repoint_clients "$@" ;;
  rollback-to-host) cmd_rollback_to_host "$@" ;;
  -h|--help|help) sed -n '2,14p' "$0" ;;
  *) echo "Unknown subcommand: $CMD" >&2; exit 1 ;;
esac
