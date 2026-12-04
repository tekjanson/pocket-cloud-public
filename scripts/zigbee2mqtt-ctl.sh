#!/usr/bin/env bash
# zigbee2mqtt-ctl.sh
# Manage singleton Active-Standby Zigbee2MQTT across primary/secondary coordinator hosts and the Android cluster.
# Coordinates exclusive access to the Zigbee USB dongle between the Docker container
# (zigbee2mqtt) and the TCP serial bridge (zigbee2mqtt-ser2net on port 6638), enforcing that at most
# ONE Zigbee2MQTT instance runs cluster-wide.
#
# Usage:
#   ./scripts/zigbee2mqtt-ctl.sh status
#   ./scripts/zigbee2mqtt-ctl.sh cutover-to-cluster [--node <node-id>]
#   ./scripts/zigbee2mqtt-ctl.sh rollback-to-host [--sync-state] [--from <node-id>]
#   ./scripts/zigbee2mqtt-ctl.sh switch-coordinator <primary|secondary> [--node <node-id>]
#   ./scripts/zigbee2mqtt-ctl.sh failover <target-node> [--from <prev-node>]
#   ./scripts/zigbee2mqtt-ctl.sh sync-standby [--from <node-id>]
#   ./scripts/zigbee2mqtt-ctl.sh reset-dongle
#   ./scripts/zigbee2mqtt-ctl.sh heal [--force]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ -f "$REPO_ROOT/.cluster/site-config.env" ]; then
  # shellcheck disable=SC1091
  source "$REPO_ROOT/.cluster/site-config.env"
fi
PRIMARY_COORD="${Z2M_PRIMARY_NODE:-primary}"
SECONDARY_COORD="${Z2M_SECONDARY_NODE:-secondary}"
DEFAULT_Z2M_NODE="${Z2M_DEFAULT_NODE:-node-android-1}"

PRIMARY_TARGET="${Z2M_PRIMARY_SSH:-${DOCKER_HOST_SSH:-root@127.0.0.1}}"
PRIMARY_Z2M_HOST="${Z2M_PRIMARY_HOST:-127.0.0.1}"
PRIMARY_DEV="${Z2M_PRIMARY_DEV:-/dev/serial/by-id/usb-zigbee-primary-if00}"
PRIMARY_ADAPTER="zstack"

SECONDARY_TARGET="${Z2M_SECONDARY_SSH:-${SECONDARY_COORD}}"
SECONDARY_Z2M_HOST="${Z2M_SECONDARY_HOST:-127.0.0.1}"
SECONDARY_DEV="${Z2M_SECONDARY_DEV:-/dev/serial/by-id/usb-zigbee-secondary-if00}"
SECONDARY_ADAPTER="ember"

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

ssh_primary() {
  ssh -n -o BatchMode=yes -o ConnectTimeout=6 "$PRIMARY_TARGET" "$@"
}

ssh_secondary() {
  ssh -n -o BatchMode=yes -o ConnectTimeout=6 "$SECONDARY_TARGET" "$@"
}

coord_target() {
  case "$1" in
    primary|"$PRIMARY_COORD") echo "$PRIMARY_TARGET" ;;
    secondary|"$SECONDARY_COORD") echo "$SECONDARY_TARGET" ;;
    *) echo "Unknown coordinator '$1'" >&2; return 1 ;;
  esac
}

coord_host_ip() {
  case "$1" in
    primary|"$PRIMARY_COORD") echo "$PRIMARY_Z2M_HOST" ;;
    secondary|"$SECONDARY_COORD") echo "$SECONDARY_Z2M_HOST" ;;
    *) return 1 ;;
  esac
}

coord_dev() {
  case "$1" in
    primary|"$PRIMARY_COORD") echo "$PRIMARY_DEV" ;;
    secondary|"$SECONDARY_COORD") echo "$SECONDARY_DEV" ;;
    *) return 1 ;;
  esac
}

coord_adapter() {
  case "$1" in
    primary|"$PRIMARY_COORD") echo "$PRIMARY_ADAPTER" ;;
    secondary|"$SECONDARY_COORD") echo "$SECONDARY_ADAPTER" ;;
    *) return 1 ;;
  esac
}

ssh_coord() {
  local coord="$1"
  shift
  local tgt
  tgt="$(coord_target "$coord")"
  ssh -n -o BatchMode=yes -o ConnectTimeout=6 "$tgt" "$@"
}

ensure_z2m_down_on_phone() {
  local nid="$1"
  ssh_node "$nid" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; if [ -d "$SVDIR/zigbee2mqtt" ]; then touch "$SVDIR/zigbee2mqtt/down"; sv down "$SVDIR/zigbee2mqtt" >/dev/null 2>&1 || true; fi'
}

ensure_z2m_finish_on_phone() {
  local nid="$1"
  ssh_node "$nid" '
    export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"
    if [ -d "$SVDIR/zigbee2mqtt" ]; then
      printf "#!/data/data/com.termux/files/usr/bin/sh\nsleep 5\n" > "$SVDIR/zigbee2mqtt/finish"
      chmod +x "$SVDIR/zigbee2mqtt/finish"
    fi
  '
}

wait_phone_http() {
  local nid="$1"
  local max_sec="${2:-45}"
  for _ in $(seq 1 "$max_sec"); do
    local code
    code="$(ssh_node "$nid" "c=\$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:8081/ 2>/dev/null || true); [ -n \"\$c\" ] || c=000; printf '%s' \"\$c\"" 2>/dev/null || echo 000)"
    if [ "$code" = "200" ]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

ensure_coord_ser2net_running() {
  local coord="${1:-$PRIMARY_COORD}"
  ssh_coord "$coord" "docker update --restart=unless-stopped zigbee2mqtt-ser2net >/dev/null && docker start zigbee2mqtt-ser2net >/dev/null"
  for _ in $(seq 1 15); do
    local st
    st="$(ssh_coord "$coord" '
      r="$(docker inspect --format "{{.State.Running}}" zigbee2mqtt-ser2net 2>/dev/null || echo false)"
      l="0"
      if [ "$r" = "true" ] && docker exec zigbee2mqtt-ser2net grep -q ":19EE " /proc/net/tcp /proc/net/tcp6 2>/dev/null; then
        l="1"
      fi
      printf "%s|%s" "$r" "$l"
    ' 2>/dev/null || echo "false|0")"
    if [ "$st" = "true|1" ]; then
      return 0
    fi
    sleep 1
  done
  echo "ERROR: $coord zigbee2mqtt-ser2net failed to listen on :6638 (:19EE) within 15s!" >&2
  ssh_coord "$coord" "docker logs --tail 25 zigbee2mqtt-ser2net 2>&1 || true" >&2
  return 1
}

ensure_ser2net_running() {
  ensure_coord_ser2net_running "$PRIMARY_COORD"
}

fence_coord_ser2net() {
  local coord="$1"
  local phone_nid="${2:-}"
  if [ "$coord" = "primary" ] || [ "$coord" = "$PRIMARY_COORD" ]; then
    ssh_coord "$coord" "docker update --restart=no zigbee2mqtt zigbee2mqtt-ser2net >/dev/null 2>&1 || true; docker stop zigbee2mqtt zigbee2mqtt-ser2net >/dev/null 2>&1 || true" 2>/dev/null || true
    primary_silence_dongle || true
  else
    secondary_silence_dongle "$phone_nid" || true
    ssh_coord "$coord" "docker update --restart=no zigbee2mqtt-ser2net >/dev/null 2>&1 || true; docker stop zigbee2mqtt-ser2net >/dev/null 2>&1 || true" 2>/dev/null || true
  fi
}

check_coord_status() {
  local coord="$1"
  local dev
  dev="$(coord_dev "$coord")"
  ssh_coord "$coord" "
    lock=0
    if [ -f /tmp/z2m-maintenance.lock ]; then
      now=\$(date +%s)
      mt=\$(stat -c %Y /tmp/z2m-maintenance.lock 2>/dev/null || echo \"\$now\")
      if [ \$((now - mt)) -lt 180 ]; then lock=1; else rm -f /tmp/z2m-maintenance.lock; fi
    fi
    r=\"\$(docker inspect --format '{{.State.Running}}' zigbee2mqtt-ser2net 2>/dev/null || echo missing)\"
    rp=\"\$(docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' zigbee2mqtt-ser2net 2>/dev/null || echo unknown)\"
    hl=\"\$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' zigbee2mqtt-ser2net 2>/dev/null || echo none)\"
    if [ \"\$r\" != \"true\" ] && [ \"\$rp\" = \"no\" ]; then
      hl=\"standby\"
    fi
    lis=\"0\"
    if [ \"\$r\" = \"true\" ] && docker exec zigbee2mqtt-ser2net grep -q ':19EE ' /proc/net/tcp /proc/net/tcp6 2>/dev/null; then
      lis=\"1\"
    fi
    usb=\"0\"
    [ -e \"$dev\" ] && usb=\"1\"
    printf '%s|%s|%s|%s|%s|%s' \"\$r\" \"\$rp\" \"\$hl\" \"\$lis\" \"\$usb\" \"\$lock\"
  " 2>/dev/null || echo "unreachable|unknown|none|0|0|0"
}

get_active_coordinator() {
  local nid="${1:-}"
  if [ -z "$nid" ]; then
    nid="$(find_active_z2m_phone || true)"
  fi
  if [ -n "$nid" ]; then
    local info
    info="$(ssh_node "$nid" 'grep -E "^\s*(port|adapter):" "$HOME/apps/zigbee2mqtt/data/configuration.yaml" 2>/dev/null || true' 2>/dev/null || true)"
    if printf '%s' "$info" | grep -qE "${SECONDARY_Z2M_HOST}|adapter:\s*ember"; then
      echo "$SECONDARY_COORD"
      return 0
    fi
  fi
  echo "$PRIMARY_COORD"
}

refresh_cluster_apps() {
  curl -sf --max-time 6 "http://pocket-cloud.local:8080/api/cluster/apps" >/dev/null 2>&1 || true
}

register_z2m_app_on_phone() {
  local nid="$1"
  cd "$REPO_ROOT" && node -e '
    const { nodeRequest } = require("./controller/lib/cluster");
    (async () => {
      const nid = process.argv[1];
      const r = await nodeRequest(nid, "POST", "/api/apps", {
        name: "zigbee2mqtt",
        displayName: "Zigbee2MQTT",
        description: "Zigbee Mesh Coordinator via ser2net (Active-Standby Singleton)",
        port: 8081,
        hostname: "zigbee2mqtt.local",
        routePrefix: "/apps/zigbee2mqtt",
        basePath: "",
        stripPrefix: true,
        healthPath: "/",
        icon: "Z2",
        color: "#f59e0b",
        version: "2.7.2",
        command: "\"$PREFIX/bin/node\" \"$HOME/apps/zigbee2mqtt/index.js\"",
        workdir: "apps/zigbee2mqtt",
        env: {
          TZ: "America/New_York",
          ZIGBEE2MQTT_DATA: "/data/data/com.termux/files/home/apps/zigbee2mqtt/data",
          NODE_ENV: "production"
        },
        enable: false
      }, { timeoutMs: 15000 });
      if (!r.ok) throw new Error(JSON.stringify(r.data));
    })().catch((e) => { console.error(e); process.exit(1); });
  ' "$nid"
  ensure_z2m_finish_on_phone "$nid" 2>/dev/null || true
}

check_active_z2m_liveness() {
  local nid="$1"
  ssh_node "$nid" '
    export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"
    code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 http://127.0.0.1:8081/ 2>/dev/null || true)"
    [ -n "$code" ] || code="000"
    st_raw="$(sv status "$SVDIR/zigbee2mqtt" 2>/dev/null || true)"
    uptime_s=0
    case "$st_raw" in
      run:*)
        uptime_s="$(printf "%s" "$st_raw" | sed -n "s/.*) \([0-9][0-9]*\)s.*/\1/p")"
        [ -n "$uptime_s" ] || uptime_s=0
        ;;
    esac
    node -e "
      const fs = require(\"fs\");
      const path = require(\"path\");
      const code = process.argv[1];
      const uptimeS = Number(process.argv[2] || 0);
      const logBase = path.join(process.env.HOME, \"apps/zigbee2mqtt/data/log\");
      let newestLog = null;
      let newestMtime = 0;
      try {
        for (const d of fs.readdirSync(logBase)) {
          const p = path.join(logBase, d, \"log.log\");
          try {
            const st = fs.statSync(p);
            if (st.mtimeMs > newestMtime) { newestMtime = st.mtimeMs; newestLog = p; }
          } catch {}
        }
      } catch {}
      const now = Date.now();
      const rfAge = newestMtime ? Math.max(0, Math.round((now - newestMtime) / 1000)) : -1;
      let fatalErrs = 0;
      let macErrs3m = 0;
      if (newestLog) {
        try {
          const lines = fs.readFileSync(newestLog, \"utf8\").trim().split(\"\\n\").slice(-60);
          for (const line of lines) {
            if (/Adapter disconnected|Failed to connect to the adapter|SRSP - .* after/i.test(line)) fatalErrs++;
            if (/MAC_CHANNEL_ACCESS_FAILURE/i.test(line)) {
              const m = line.match(/^\\[(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2})\\]/);
              if (!m || (now - Date.parse(m[1].replace(\" \", \"T\"))) <= 180000) macErrs3m++;
            }
          }
        } catch {}
      }
      const totalErrs = fatalErrs + macErrs3m;
      const reasons = [];
      if (code !== \"200\") reasons.push(\"http_\" + code);
      if (uptimeS > 180 && (rfAge < 0 || rfAge > 300)) reasons.push(\"stale_rf_log\");
      if (fatalErrs > 0 || macErrs3m >= 8) reasons.push(\"adapter_or_mac_storm\");
      if (reasons.length) {
        process.stdout.write(\"unhealthy|reason=\" + reasons.join(\",\") + \"|rf_age=\" + rfAge + \"|errs=\" + totalErrs);
      } else {
        process.stdout.write(\"ok|rf_age=\" + rfAge + \"|errs=\" + totalErrs);
      }
    " "$code" "$uptime_s"
  ' 2>/dev/null || echo "unhealthy|reason=ssh_failed|rf_age=-1|errs=0"
}

cmd_status() {
  local active_count=0
  local b_z2m="unreachable|unknown|000"
  local b_s2n="unreachable|unknown|none|0"

  if b_z2m="$(ssh_primary '
    r="$(docker inspect --format "{{.State.Running}}" zigbee2mqtt 2>/dev/null || echo missing)"
    rp="$(docker inspect --format "{{.HostConfig.RestartPolicy.Name}}" zigbee2mqtt 2>/dev/null || echo unknown)"
    code="000"
    if [ "$r" = "true" ]; then
      code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 2 http://127.0.0.1:8080/ 2>/dev/null || true)"
      [ -n "$code" ] || code="000"
    fi
    printf "%s|%s|%s" "$r" "$rp" "$code"
  ' 2>/dev/null)"; then
    :
  else
    b_z2m="unreachable|unknown|000"
  fi

  IFS='|' read -r bz_run bz_rp bz_code <<< "$b_z2m"
  [ "$bz_run" = "true" ] && active_count=$((active_count + 1))
  printf "%-22s running=%-6s restart=%-15s HTTP=%s (Docker backup host)\n" "$PRIMARY_COORD/zigbee2mqtt" "$bz_run" "$bz_rp" "$bz_code"

  local b_s2n g_s2n
  b_s2n="$(check_coord_status "$PRIMARY_COORD")"
  IFS='|' read -r bs_run bs_rp bs_hl bs_lis bs_usb _ <<< "$b_s2n"
  printf "%-22s running=%-6s restart=%-15s health=%-9s listen_19EE=%s usb=%s (zstack)\n" "$PRIMARY_COORD/ser2net" "$bs_run" "$bs_rp" "$bs_hl" "$bs_lis" "$bs_usb"

  g_s2n="$(check_coord_status "$SECONDARY_COORD")"
  IFS='|' read -r gs_run gs_rp gs_hl gs_lis gs_usb _ <<< "$g_s2n"
  printf "%-22s running=%-6s restart=%-15s health=%-9s listen_19EE=%s usb=%s (ember)\n" "$SECONDARY_COORD/ser2net" "$gs_run" "$gs_rp" "$gs_hl" "$gs_lis" "$gs_usb"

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
      if [ -f "$HOME/apps/zigbee2mqtt/index.js" ] && [ -f "$HOME/apps/zigbee2mqtt/data/configuration.yaml" ]; then
        installed=1
      fi
      if [ -d "$SVDIR/zigbee2mqtt" ]; then
        [ -f "$SVDIR/zigbee2mqtt/down" ] && downflag=1
        st_raw="$(sv status "$SVDIR/zigbee2mqtt" 2>/dev/null || true)"
        case "$st_raw" in
          run:*) state="run" ;;
          down:*) state="down" ;;
          *) state="${st_raw%%:*}" ;;
        esac
      fi
      if [ "$state" = "run" ]; then
        code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 2 http://127.0.0.1:8081/ 2>/dev/null || true)"
        [ -n "$code" ] || code="000"
      fi
      printf "%s|%s|%s|%s" "$state" "$downflag" "$installed" "$code"
    ' 2>/dev/null || echo "unreachable|0|0|000")"
    IFS='|' read -r st df inst code <<< "$res"
    [ "$st" = "run" ] && active_count=$((active_count + 1))
    local extra=""
    if [ "$st" = "run" ]; then
      local live
      live="$(check_active_z2m_liveness "$nid")"
      extra=" ${live#*|}"
      extra="${extra//|/ }"
    fi
    printf "%-22s state=%-14s standby_down_file=%s staged=%s HTTP=%s%s\n" "$nid" "$st" "$df" "$inst" "$code" "$extra"
  done

  echo "Active Coordinator: $(get_active_coordinator) | Active Zigbee2MQTT instances: $active_count"
  if [ "$active_count" -gt 1 ]; then
    echo "WARNING: MULTIPLE ZIGBEE2MQTT INSTANCES RUNNING ($active_count)! Stop extras immediately." >&2
    return 2
  fi
  return 0
}

cmd_cutover_to_cluster() {
  local target_node="$DEFAULT_Z2M_NODE"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --node) target_node="${2:-$DEFAULT_Z2M_NODE}"; shift 2 ;;
      *) echo "Unknown arg: $1" >&2; exit 1 ;;
    esac
  done

  echo "[1/7] Verifying staged Zigbee2MQTT runtime on '$target_node'..."
  if ! ssh_node "$target_node" 'test -f "$HOME/apps/zigbee2mqtt/index.js" && test -f "$HOME/apps/zigbee2mqtt/data/configuration.yaml" && test -x "$PREFIX/var/service/zigbee2mqtt/run"'; then
    echo "ERROR: Zigbee2MQTT is not staged/registered on '$target_node'." >&2
    exit 1
  fi

  echo "[2/7] Stopping $PRIMARY_COORD zigbee2mqtt container (--restart=no)..."
  ssh_primary "docker update --restart=no zigbee2mqtt >/dev/null && docker stop zigbee2mqtt >/dev/null 2>&1 || true"
  local b_running
  b_running="$(ssh_primary "docker inspect --format '{{.State.Running}}' zigbee2mqtt 2>/dev/null || echo false")"
  if [ "$b_running" = "true" ]; then
    echo "ERROR: $PRIMARY_COORD zigbee2mqtt container is still running! Aborting cutover." >&2
    exit 1
  fi

  echo "[3/7] Refreshing latest database.db, state.json & coordinator_backup.json onto '$target_node'..."
  local dst_info dst_port dst_target
  dst_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$target_node")"
  dst_port="${dst_info%%|*}"
  dst_target="${dst_info#*|}"
  ssh_primary '
    cd "$HOME/home-server/z2m_data"
    files=()
    for f in database.db state.json coordinator_backup.json; do
      [ -f "$f" ] && files+=("$f")
    done
    [ "${#files[@]}" -gt 0 ] || exit 1
    tar -cf - "${files[@]}"
  ' | ssh -p "$dst_port" -o BatchMode=yes -o ConnectTimeout=8 "$dst_target" '
    tar -xf - -C "$HOME/apps/zigbee2mqtt/data"
    chmod 600 "$HOME/apps/zigbee2mqtt/data/coordinator_backup.json" "$HOME/apps/zigbee2mqtt/data/configuration.yaml" 2>/dev/null || true
  '

  echo "[4/7] Starting zigbee2mqtt-ser2net on $PRIMARY_COORD (TCP :6638)..."
  ensure_ser2net_running

  echo "[5/7] Ensuring all non-target phones keep zigbee2mqtt stopped (standby)..."
  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] || [ "$nid" = "$target_node" ] && continue
    ensure_z2m_down_on_phone "$nid" 2>/dev/null || true
  done

  echo "[6/7] Starting Zigbee2MQTT singleton on '$target_node'..."
  ensure_z2m_finish_on_phone "$target_node" 2>/dev/null || true
  ssh_node "$target_node" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; rm -f "$SVDIR/zigbee2mqtt/down"; sv up "$SVDIR/zigbee2mqtt"'
  if ! wait_phone_http "$target_node"; then
    echo "ERROR: Zigbee2MQTT on '$target_node' did not respond HTTP 200 within 45s!" >&2
    "$SCRIPT_DIR/clusterctl" logs "$target_node" zigbee2mqtt --lines 60 >&2 || true
    exit 1
  fi

  echo "[7/7] Refreshing cluster app routes & mDNS..."
  refresh_cluster_apps
  echo "Cutover complete! Active Zigbee2MQTT host: $target_node"
  cmd_status
}

cmd_rollback_to_host() {
  local sync_state=0
  local src_node=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --sync-state) sync_state=1; shift ;;
      --from) src_node="${2:-}"; shift 2 ;;
      *) echo "Unknown arg: $1" >&2; exit 1 ;;
    esac
  done

  if [ "$sync_state" -eq 1 ] && [ -z "$src_node" ]; then
    local node_ids=()
    mapfile -t node_ids < <(get_node_ids)
    for nid in "${node_ids[@]}"; do
      [ -z "$nid" ] && continue
      local st
      st="$(ssh_node "$nid" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv status "$SVDIR/zigbee2mqtt" 2>/dev/null || true' 2>/dev/null || true)"
      case "$st" in
        run:*) src_node="$nid"; break ;;
      esac
    done
    if [ -z "$src_node" ]; then
      for nid in "${node_ids[@]}"; do
        [ -z "$nid" ] && continue
        if ssh_node "$nid" 'test -f "$HOME/apps/zigbee2mqtt/data/database.db"' 2>/dev/null; then
          src_node="$nid"
          break
        fi
      done
    fi
  fi

  echo "[1/5] Stopping Zigbee2MQTT across all Android cluster phones..."
  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] && continue
    ensure_z2m_down_on_phone "$nid" 2>/dev/null || true
  done

  if [ "$sync_state" -eq 1 ] && [ -n "$src_node" ]; then
    echo "[2/5] Syncing database.db, state.json & coordinator_backup.json from '$src_node' to $PRIMARY_COORD..."
    local src_info src_port src_target ts
    src_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$src_node")"
    src_port="${src_info%%|*}"
    src_target="${src_info#*|}"
    ts="$(date +%Y%m%d-%H%M%S)"
    ssh_primary "
      mkdir -p \"\$HOME/home-server/z2m_data/.bak-$ts\"
      for f in database.db state.json coordinator_backup.json; do
        [ -f \"\$HOME/home-server/z2m_data/\$f\" ] && mv \"\$HOME/home-server/z2m_data/\$f\" \"\$HOME/home-server/z2m_data/.bak-$ts/\$f\" || true
      done
    "
    ssh -n -p "$src_port" -o BatchMode=yes -o ConnectTimeout=6 "$src_target" '
      cd "$HOME/apps/zigbee2mqtt/data"
      files=()
      for f in database.db state.json coordinator_backup.json; do
        [ -f "$f" ] && files+=("$f")
      done
      [ "${#files[@]}" -gt 0 ] || exit 1
      tar -cf - "${files[@]}"
    ' | ssh -o BatchMode=yes -o ConnectTimeout=8 "$PRIMARY_TARGET" 'tar -xf - -C "$HOME/home-server/z2m_data"'
  else
    echo "[2/5] Keeping $PRIMARY_COORD z2m_data untouched (--sync-state not specified)..."
  fi

  echo "[3/5] Stopping zigbee2mqtt-ser2net on $PRIMARY_COORD (--restart=no)..."
  ssh_primary "docker update --restart=no zigbee2mqtt-ser2net >/dev/null 2>&1 || true; docker stop zigbee2mqtt-ser2net >/dev/null 2>&1 || true"
  local s2n_running
  s2n_running="$(ssh_primary "docker inspect --format '{{.State.Running}}' zigbee2mqtt-ser2net 2>/dev/null || echo false")"
  if [ "$s2n_running" = "true" ]; then
    echo "ERROR: zigbee2mqtt-ser2net is still running! Aborting rollback." >&2
    exit 1
  fi

  echo "[4/5] Starting zigbee2mqtt container on $PRIMARY_COORD (--restart=always)..."
  ssh_primary "docker update --restart=always zigbee2mqtt >/dev/null && docker start zigbee2mqtt >/dev/null"
  local ok=0
  for _ in $(seq 1 45); do
    local code
    code="$(ssh_primary "c=\$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:8080/ 2>/dev/null || true); [ -n \"\$c\" ] || c=000; printf '%s' \"\$c\"" || echo 000)"
    if [ "$code" = "200" ]; then
      ok=1
      break
    fi
    sleep 1
  done
  if [ "$ok" -ne 1 ]; then
    echo "ERROR: $PRIMARY_COORD zigbee2mqtt did not become HTTP 200 within 45s!" >&2
    exit 1
  fi

  echo "[5/5] Refreshing cluster apps..."
  refresh_cluster_apps
  echo "Rollback complete! Active Zigbee2MQTT restored on $PRIMARY_COORD."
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

  echo "[1/5] Verifying '$target_node' is staged with Zigbee2MQTT..."
  if ! ssh_node "$target_node" 'test -f "$HOME/apps/zigbee2mqtt/index.js" && test -f "$HOME/apps/zigbee2mqtt/data/configuration.yaml" && test -x "$PREFIX/var/service/zigbee2mqtt/run"'; then
    echo "ERROR: '$target_node' does not have Zigbee2MQTT staged. Run sync-standby first." >&2
    exit 1
  fi

  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  if [ -z "$from_node" ]; then
    for nid in "${node_ids[@]}"; do
      [ -z "$nid" ] || [ "$nid" = "$target_node" ] && continue
      local st
      st="$(ssh_node "$nid" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv status "$SVDIR/zigbee2mqtt" 2>/dev/null || true' 2>/dev/null || true)"
      case "$st" in
        run:*) from_node="$nid"; break ;;
      esac
    done
  fi

  local active_coord other_coord
  active_coord="$(get_active_coordinator "${from_node:-$target_node}")"
  other_coord="$PRIMARY_COORD"
  [ "$active_coord" = "$PRIMARY_COORD" ] && other_coord="$SECONDARY_COORD"

  echo "[2/5] Fencing standby coordinator '$other_coord' & ensuring '$active_coord' ser2net :6638 is up..."
  if [ "$active_coord" = "$PRIMARY_COORD" ]; then
    ssh_primary "docker update --restart=no zigbee2mqtt >/dev/null 2>&1 || true; docker stop zigbee2mqtt >/dev/null 2>&1 || true"
  fi
  fence_coord_ser2net "$other_coord"
  ensure_coord_ser2net_running "$active_coord"

  echo "[3/5] Stopping Zigbee2MQTT on all non-target cluster phones..."
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] || [ "$nid" = "$target_node" ] && continue
    ensure_z2m_down_on_phone "$nid" 2>/dev/null || true
  done

  if [ -n "$from_node" ] && [ "$from_node" != "$target_node" ]; then
    echo "Syncing latest state files from '$from_node' to '$target_node'..."
    local src_info src_port src_target dst_info dst_port dst_target
    src_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$from_node")"
    src_port="${src_info%%|*}"
    src_target="${src_info#*|}"
    dst_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$target_node")"
    dst_port="${dst_info%%|*}"
    dst_target="${dst_info#*|}"
    ssh -n -p "$src_port" -o BatchMode=yes -o ConnectTimeout=6 "$src_target" '
      cd "$HOME/apps/zigbee2mqtt/data"
      files=()
      for f in configuration.yaml database.db state.json coordinator_backup.json; do
        [ -f "$f" ] && files+=("$f")
      done
      [ "${#files[@]}" -gt 0 ] || exit 0
      tar -cf - "${files[@]}"
    ' | ssh -p "$dst_port" -o BatchMode=yes -o ConnectTimeout=8 "$dst_target" '
      tar -xf - -C "$HOME/apps/zigbee2mqtt/data"
      chmod 600 "$HOME/apps/zigbee2mqtt/data/coordinator_backup.json" "$HOME/apps/zigbee2mqtt/data/configuration.yaml" 2>/dev/null || true
    ' || true
  fi

  echo "[4/5] Starting Zigbee2MQTT singleton on '$target_node'..."
  ensure_z2m_finish_on_phone "$target_node" 2>/dev/null || true
  ssh_node "$target_node" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; rm -f "$SVDIR/zigbee2mqtt/down"; sv up "$SVDIR/zigbee2mqtt"'
  if ! wait_phone_http "$target_node"; then
    echo "ERROR: Zigbee2MQTT failed to become HTTP 200 on '$target_node'" >&2
    "$SCRIPT_DIR/clusterctl" logs "$target_node" zigbee2mqtt --lines 60 >&2 || true
    exit 1
  fi

  echo "[5/5] Refreshing cluster app routes & mDNS..."
  refresh_cluster_apps
  echo "Failover complete! Active Zigbee2MQTT host: $target_node"
  cmd_status
}

cmd_sync_standby() {
  local src_node="$DEFAULT_Z2M_NODE"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --from) src_node="${2:-$DEFAULT_Z2M_NODE}"; shift 2 ;;
      *) echo "Unknown arg: $1" >&2; exit 1 ;;
    esac
  done

  echo "[1/2] Checking source Zigbee2MQTT installation on '$src_node'..."
  ssh_node "$src_node" 'test -f "$HOME/apps/zigbee2mqtt/index.js" && test -f "$HOME/apps/zigbee2mqtt/data/configuration.yaml"'
  local src_info src_port src_target
  src_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$src_node")"
  src_port="${src_info%%|*}"
  src_target="${src_info#*|}"

  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] || [ "$nid" = "$src_node" ] && continue
    echo "[2/2] Syncing warm standby onto '$nid' (kept DOWN / disabled)..."
    ensure_z2m_down_on_phone "$nid" || true
    local dst_info dst_port dst_target
    dst_info="$(cd "$REPO_ROOT" && resolve_node_ssh "$nid")"
    dst_port="${dst_info%%|*}"
    dst_target="${dst_info#*|}"

    ssh -n -p "$src_port" -o BatchMode=yes -o ConnectTimeout=6 "$src_target" \
      'tar --exclude="data/log" --exclude="data/log/*" --exclude="*.log" -czf - -C "$HOME/apps" zigbee2mqtt' \
      | ssh -p "$dst_port" -o BatchMode=yes -o ConnectTimeout=10 "$dst_target" \
        'mkdir -p "$HOME/apps" && tar -xzf - -C "$HOME/apps" && chmod 600 "$HOME/apps/zigbee2mqtt/data/configuration.yaml" "$HOME/apps/zigbee2mqtt/data/coordinator_backup.json" 2>/dev/null || true'

    register_z2m_app_on_phone "$nid"
    ensure_z2m_finish_on_phone "$nid" 2>/dev/null || true
    ensure_z2m_down_on_phone "$nid"
  done

  refresh_cluster_apps
  echo "Warm standby sync complete!"
  cmd_status
}

find_active_z2m_phone() {
  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] && continue
    local st
    st="$(ssh_node "$nid" '
      export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"
      if [ -d "$SVDIR/zigbee2mqtt" ] && [ ! -f "$SVDIR/zigbee2mqtt/down" ]; then
        sv status "$SVDIR/zigbee2mqtt" 2>/dev/null || true
      fi
    ' 2>/dev/null || true)"
    case "$st" in
      run:*|down:*|finish:*)
        echo "$nid"
        return 0
        ;;
    esac
  done
  return 1
}

primary_rts_ping_dongle() {
  ssh_primary "DEV=\"$PRIMARY_DEV\"
    docker run --rm --device=\"\${DEV}:/dev/ttyUSB0\" python:3.11-slim python3 -c \"
import os, termios, fcntl, struct, time, select
TIOCM_DTR, TIOCM_RTS, TIOCMGET, TIOCMSET = 0x002, 0x004, 0x5415, 0x5418
fd = os.open('/dev/ttyUSB0', os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
try:
    attrs = termios.tcgetattr(fd)
    attrs[0] = 0; attrs[1] = 0
    attrs[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
    attrs[3] = 0; attrs[4] = termios.B115200; attrs[5] = termios.B115200
    attrs[6][termios.VMIN] = 0; attrs[6][termios.VTIME] = 0
    termios.tcsetattr(fd, termios.TCSANOW, attrs)
    val = struct.unpack('I', fcntl.ioctl(fd, TIOCMGET, struct.pack('I', 0)))[0]
    fcntl.ioctl(fd, TIOCMSET, struct.pack('I', (val & ~TIOCM_DTR) | TIOCM_RTS))
    time.sleep(0.3)
    fcntl.ioctl(fd, TIOCMSET, struct.pack('I', val & ~(TIOCM_DTR | TIOCM_RTS)))
    time.sleep(2.5)
    termios.tcflush(fd, termios.TCIFLUSH)
    os.write(fd, b'\\xfe\\x00\\x21\\x01\\x20')
    last_ping = time.time()
    saw_reset = False
    resp = bytearray()
    deadline = time.time() + 5.0
    while time.time() < deadline:
        r, _, _ = select.select([fd], [], [], 0.2)
        if r:
            chunk = os.read(fd, 256)
            if chunk:
                resp.extend(chunk)
                if b'\\xfe\\x02\\x61\\x01' in resp:
                    break
                if not saw_reset and b'\\xfe\\x06\\x41\\x80' in resp:
                    saw_reset = True
                    os.write(fd, b'\\xfe\\x00\\x21\\x01\\x20')
                    last_ping = time.time()
                    continue
        if time.time() - last_ping >= 1.0:
            os.write(fd, b'\\xfe\\x00\\x21\\x01\\x20')
            last_ping = time.time()
    print(resp.hex())
    raise SystemExit(0 if b'\\xfe\\x02\\x61\\x01' in resp else 1)
finally:
    os.close(fd)
\"
  "
}

primary_silence_dongle() {
  ssh_primary "DEV=\"$PRIMARY_DEV\"
    [ -e \"\$DEV\" ] || { echo 'WARN: primary CC2652P device missing, skipping silence' >&2; exit 0; }
    docker run --rm --device=\"\${DEV}:/dev/ttyUSB0\" python:3.11-slim python3 -c \"
import os, termios, fcntl, struct, time, select
TIOCM_DTR, TIOCM_RTS, TIOCMGET, TIOCMSET = 0x002, 0x004, 0x5415, 0x5418
fd = os.open('/dev/ttyUSB0', os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
def query_dev_info():
    while select.select([fd], [], [], 0.1)[0]:
        if not os.read(fd, 4096): break
    os.write(fd, b'\\xfe\\x00\\x27\\x00\\x27')
    info = bytearray()
    deadline = time.time() + 2.0
    while time.time() < deadline:
        if select.select([fd], [], [], 0.15)[0]:
            info.extend(os.read(fd, 4096))
            idx = info.find(b'\\xfe\\x0e\\x67\\x00')
            if idx != -1 and len(info) >= idx + 19:
                return info[idx + 16]
    return None
try:
    attrs = termios.tcgetattr(fd)
    attrs[0] = 0; attrs[1] = 0
    attrs[2] = (termios.CS8 | termios.CREAD | termios.CLOCAL)
    attrs[3] = 0; attrs[4] = termios.B115200; attrs[5] = termios.B115200
    attrs[6][termios.VMIN] = 0; attrs[6][termios.VTIME] = 0
    termios.tcsetattr(fd, termios.TCSANOW, attrs)
    st = query_dev_info()
    if st == 0x00:
        print('primary CC2652P already silent (devState=0x00 DEV_HOLD)')
        raise SystemExit(0)
    val = struct.unpack('I', fcntl.ioctl(fd, TIOCMGET, struct.pack('I', 0)))[0]
    fcntl.ioctl(fd, TIOCMSET, struct.pack('I', (val & ~TIOCM_DTR) | TIOCM_RTS))
    time.sleep(0.3)
    fcntl.ioctl(fd, TIOCMSET, struct.pack('I', val & ~(TIOCM_DTR | TIOCM_RTS)))
    time.sleep(2.5)
    termios.tcflush(fd, termios.TCIFLUSH)
    st2 = query_dev_info()
    if st2 != 0x00:
        raise SystemExit(f'primary CC2652P failed to enter DEV_HOLD (devState={st2})')
    print('primary CC2652P silenced (devState=0x00 DEV_HOLD)')
finally:
    os.close(fd)
\"
  "
}

secondary_silence_dongle() {
  local phone_nid="${1:-}"
  if [ -z "$phone_nid" ]; then
    phone_nid="$(find_active_z2m_phone || echo "$DEFAULT_Z2M_NODE")"
  fi
  local running
  running="$(ssh_coord "$SECONDARY_COORD" "docker inspect --format '{{.State.Running}}' zigbee2mqtt-ser2net 2>/dev/null || echo false" 2>/dev/null || echo false)"
  if [ "$running" != "true" ]; then
    return 0
  fi
  ssh_node "$phone_nid" "node -e '
    const fs = require(\"fs\");
    const path = require(\"path\");
    const dataDir = path.join(process.env.HOME, \"apps/zigbee2mqtt/data\");
    const bakPath = path.join(dataDir, \"coordinator_backup.json\");
    const zh = path.dirname(require.resolve(\"zigbee-herdsman/package.json\", { paths: [path.join(process.env.HOME, \"apps/zigbee2mqtt\")] }));
    (async () => {
      if (!fs.existsSync(bakPath)) return;
      const bak = JSON.parse(fs.readFileSync(bakPath, \"utf8\"));
      const { EmberAdapter } = require(path.join(zh, \"dist/adapter/ember/adapter/emberAdapter\"));
      const adapter = new EmberAdapter(
        {
          panID: parseInt(String(bak.pan_id), 16),
          extendedPanID: Array.from(Buffer.from(String(bak.extended_pan_id), \"hex\")),
          channelList: [Number(bak.channel || 11)],
          networkKey: Array.from(Buffer.from(String(bak.network_key.key), \"hex\")),
          networkKeyDistribute: false
        },
        { path: \"tcp://\" + process.argv[1] + \":6638\", baudRate: 115200, rtscts: false },
        bakPath,
        {}
      );
      await adapter.start();
      try {
        const st = await adapter.ezsp.ezspLeaveNetwork();
        console.log(\"secondary EFR32MG21 left network (status=\" + st + \") — radio silenced\");
        await new Promise((r) => setTimeout(r, 1500));
      } finally {
        try { await adapter.stop(); } catch {}
      }
    })().catch((e) => { console.error(\"WARN: secondary silence warning:\", e && e.message ? e.message : e); });
  ' '$SECONDARY_Z2M_HOST'" 2>/dev/null || true
}

primary_usbdevfs_reset_dongle() {
  ssh_primary '
    LINE="$(lsusb | grep -m1 "10c4:ea60" || true)"
    [ -n "$LINE" ] || exit 1
    BUS="$(printf "%s" "$LINE" | awk "{print \$2}")"
    DEV="$(printf "%s" "$LINE" | awk "{gsub(/:/,\"\",\$4); print \$4}")"
    USBPATH="/dev/bus/usb/${BUS}/${DEV}"
    [ -e "$USBPATH" ] || exit 1
    docker run --rm --device="${USBPATH}:/dev/usbdev" python:3.11-slim python3 -c "
import os, fcntl, time
fd = os.open(\"/dev/usbdev\", os.O_WRONLY)
try:
    fcntl.ioctl(fd, 0x5514, 0)
finally:
    os.close(fd)
time.sleep(2.5)
"
  '
}

primary_usbdevfs_reset_hub() {
  ssh_primary '
    LINE="$(lsusb | grep -m1 "1a40:0101" || true)"
    [ -n "$LINE" ] || exit 1
    BUS="$(printf "%s" "$LINE" | awk "{print \$2}")"
    DEV="$(printf "%s" "$LINE" | awk "{gsub(/:/,\"\",\$4); print \$4}")"
    USBPATH="/dev/bus/usb/${BUS}/${DEV}"
    [ -e "$USBPATH" ] || exit 1
    docker run --rm --device="${USBPATH}:/dev/usbdev" python:3.11-slim python3 -c "
import os, fcntl, time
fd = os.open(\"/dev/usbdev\", os.O_WRONLY)
try:
    fcntl.ioctl(fd, 0x5514, 0)
finally:
    os.close(fd)
time.sleep(4.0)
"
  '
}

cmd_reset_dongle() {
  local active_phone=""
  active_phone="$(find_active_z2m_phone || true)"

  cleanup_lock() {
    ssh_primary 'rm -f /tmp/z2m-maintenance.lock' >/dev/null 2>&1 || true
  }
  trap cleanup_lock EXIT

  echo "[1/5] Setting maintenance lock on $PRIMARY_COORD..."
  ssh_primary 'touch /tmp/z2m-maintenance.lock'

  if [ -n "$active_phone" ]; then
    echo "[2/5] Pausing Zigbee2MQTT on '$active_phone' (keeping standby_down_file=0)..."
    ssh_node "$active_phone" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv down "$SVDIR/zigbee2mqtt" >/dev/null 2>&1 || true'
  else
    echo "[2/5] No active phone Zigbee2MQTT found to pause."
  fi

  echo "[3/5] Stopping zigbee2mqtt-ser2net on $PRIMARY_COORD and RTS-resetting CC2652P dongle..."
  ssh_primary 'docker stop zigbee2mqtt-ser2net >/dev/null 2>&1 || true'
  if ! primary_rts_ping_dongle; then
    echo "RTS reset did not return ZNP SYS_PING; trying USBDEVFS_RESET fallback..." >&2
    primary_usbdevfs_reset_dongle || true
    primary_rts_ping_dongle || return 1
  fi

  echo "[4/5] Starting zigbee2mqtt-ser2net on $PRIMARY_COORD and clearing maintenance lock..."
  ensure_ser2net_running || return 1
  ssh_primary 'rm -f /tmp/z2m-maintenance.lock'
  trap - EXIT

  if [ -n "$active_phone" ]; then
    echo "[5/5] Resuming Zigbee2MQTT on '$active_phone'..."
    ensure_z2m_finish_on_phone "$active_phone" 2>/dev/null || true
    ssh_node "$active_phone" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv up "$SVDIR/zigbee2mqtt"'
    if ! wait_phone_http "$active_phone"; then
      echo "ERROR: Zigbee2MQTT on '$active_phone' did not return HTTP 200 within 45s!" >&2
      return 1
    fi
  else
    echo "[5/5] Skipping phone resume (no active phone)."
  fi
  echo "Dongle reset and recovery complete."
}

cmd_switch_coordinator() {
  local target_coord="${1:-}"
  shift || true
  local target_phone=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --node) target_phone="${2:-}"; shift 2 ;;
      *) echo "Unknown arg: $1" >&2; return 1 ;;
    esac
  done
  case "$target_coord" in
    primary|"$PRIMARY_COORD") target_coord="$PRIMARY_COORD" ;;
    secondary|"$SECONDARY_COORD") target_coord="$SECONDARY_COORD" ;;
    *)
      echo "Usage: $0 switch-coordinator <primary|secondary> [--node <node-id>]" >&2
      return 1
      ;;
  esac

  local other_coord="$PRIMARY_COORD"
  [ "$target_coord" = "$PRIMARY_COORD" ] && other_coord="$SECONDARY_COORD"
  local target_ip target_adapter
  target_ip="$(coord_host_ip "$target_coord")"
  target_adapter="$(coord_adapter "$target_coord")"

  echo "[1/6] Checking target coordinator '$target_coord' ($target_ip, $target_adapter)..."
  local t_st t_usb
  t_st="$(check_coord_status "$target_coord")"
  IFS='|' read -r _ _ _ _ t_usb _ <<< "$t_st"
  if [ "$t_usb" != "1" ]; then
    echo "ERROR: Target coordinator '$target_coord' is unreachable or USB dongle is missing ($t_st)." >&2
    return 1
  fi

  if [ -z "$target_phone" ]; then
    target_phone="$(find_active_z2m_phone || echo "$DEFAULT_Z2M_NODE")"
  fi

  echo "[2/6] Stopping Zigbee2MQTT across cluster phones & fencing standby coordinator '$other_coord'..."
  local node_ids=()
  mapfile -t node_ids < <(get_node_ids)
  for nid in "${node_ids[@]}"; do
    [ -z "$nid" ] || [ "$nid" = "$target_phone" ] && continue
    ensure_z2m_down_on_phone "$nid" 2>/dev/null || true
  done
  ssh_node "$target_phone" '
    export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"
    sv down "$SVDIR/zigbee2mqtt" >/dev/null 2>&1 || true
    sleep 2
    DATA="$HOME/apps/zigbee2mqtt/data"
    for f in configuration.yaml coordinator_backup.json database.db; do
      if [ -f "$DATA/$f" ] && [ ! -f "$DATA/$f.pre-dual-coord.bak" ]; then
        cp -p "$DATA/$f" "$DATA/$f.pre-dual-coord.bak"
      fi
    done
    TS="$(date +%Y%m%d-%H%M%S)"
    [ -f "$DATA/configuration.yaml" ] && cp -p "$DATA/configuration.yaml" "$DATA/configuration.yaml.bak-$TS"
    [ -f "$DATA/coordinator_backup.json" ] && cp -p "$DATA/coordinator_backup.json" "$DATA/coordinator_backup.json.bak-$TS"
  '
  fence_coord_ser2net "$other_coord" "$target_phone"

  echo "[3/6] Starting zigbee2mqtt-ser2net on '$target_coord' (TCP :6638)..."
  ensure_coord_ser2net_running "$target_coord"

  echo "[4/6] Converting config & coordinator backup on '$target_phone' for '$target_adapter'..."

  ssh_node "$target_phone" "node -e '
    const fs = require(\"fs\");
    const path = require(\"path\");
    const crypto = require(\"crypto\");
    const targetIp = process.argv[1];
    const targetAdapter = process.argv[2];
    const dataDir = path.join(process.env.HOME, \"apps/zigbee2mqtt/data\");

    // 1. Update serial block (and ensure advanced.transmit_power: 20) in configuration.yaml
    const cfgPath = path.join(dataDir, \"configuration.yaml\");
    const lines = fs.readFileSync(cfgPath, \"utf8\").split(\"\\n\");
    const out = [];
    let inSerial = false;
    let sawSerial = false;
    let inAdv = false;
    let wroteTp = false;
    const newSerial = [
      \"serial:\",
      \"  port: tcp://\" + targetIp + \":6638\",
      \"  adapter: \" + targetAdapter,
      \"  baudrate: 115200\",
      \"  rtscts: false\"
    ];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!inSerial && /^serial:\s*$/.test(line)) {
        if (inAdv && !wroteTp) { out.push(\"  transmit_power: 20\"); wroteTp = true; inAdv = false; }
        inSerial = true;
        sawSerial = true;
        out.push(...newSerial);
        continue;
      }
      if (inSerial) {
        if (/^[a-zA-Z0-9_-]+:/.test(line)) {
          inSerial = false;
        } else {
          continue;
        }
      }
      if (!inAdv && /^advanced:\s*$/.test(line)) {
        inAdv = true;
        out.push(line);
        continue;
      }
      if (inAdv) {
        if (/^\s*transmit_power:/.test(line)) {
          if (!wroteTp) { out.push(\"  transmit_power: 20\"); wroteTp = true; }
          continue;
        }
        if (/^[a-zA-Z0-9_-]+:/.test(line)) {
          if (!wroteTp) { out.push(\"  transmit_power: 20\"); wroteTp = true; }
          inAdv = false;
        }
      }
      out.push(line);
    }
    if (inAdv && !wroteTp) out.push(\"  transmit_power: 20\");
    if (!sawSerial) out.push(...newSerial);
    fs.writeFileSync(cfgPath, out.join(\"\\n\"), { mode: 0o600 });

    // 2. Convert coordinator_backup.json between zstack and ember while preserving seeds, per-adapter IEEE & bumping frame_counter
    const bakPath = path.join(dataDir, \"coordinator_backup.json\");
    if (fs.existsSync(bakPath)) {
      const bak = JSON.parse(fs.readFileSync(bakPath, \"utf8\"));
      const seedFile = path.join(dataDir, \"coordinator_backup.tclk_seed.bak\");
      const ezspFile = path.join(dataDir, \"coordinator_backup.ezsp_tclk.bak\");
      const zstackDevsFile = path.join(dataDir, \"coordinator_backup.zstack_devices.bak\");
      const zstackIeeeFile = path.join(dataDir, \"coordinator_backup.zstack_ieee.bak\");
      const emberIeeeFile = path.join(dataDir, \"coordinator_backup.ember_ieee.bak\");
      if (bak.stack_specific?.zstack?.tclk_seed) {
        fs.writeFileSync(seedFile, bak.stack_specific.zstack.tclk_seed, { mode: 0o600 });
        if (bak.coordinator_ieee) {
          fs.writeFileSync(zstackIeeeFile, String(bak.coordinator_ieee).trim(), { mode: 0o600 });
        }
      }
      if (bak.stack_specific?.ezsp?.hashed_tclk) {
        fs.writeFileSync(ezspFile, bak.stack_specific.ezsp.hashed_tclk, { mode: 0o600 });
        if (bak.coordinator_ieee) {
          fs.writeFileSync(emberIeeeFile, String(bak.coordinator_ieee).trim(), { mode: 0o600 });
        }
      }
      if (bak.coordinator_ieee && /^00124b/i.test(String(bak.coordinator_ieee)) && !fs.existsSync(zstackIeeeFile)) {
        fs.writeFileSync(zstackIeeeFile, String(bak.coordinator_ieee).trim(), { mode: 0o600 });
      }
      if (Array.isArray(bak.devices) && bak.devices.length > 0) {
        fs.writeFileSync(zstackDevsFile, JSON.stringify(bak.devices, null, 2), { mode: 0o600 });
      }
      if (bak.network_key && typeof bak.network_key.frame_counter === \"number\") {
        bak.network_key.frame_counter = bak.network_key.frame_counter + 500000;
      }
      bak.metadata = bak.metadata || { format: \"zigpy/open-coordinator-backup\", version: 1, source: \"zigbee-herdsman@8.0.1\" };
      if (targetAdapter === \"ember\") {
        let hashedTclk = fs.existsSync(ezspFile) ? fs.readFileSync(ezspFile, \"utf8\").trim() : \"\";
        if (!/^[0-9a-f]{32}$/i.test(hashedTclk)) {
          hashedTclk = crypto.randomBytes(16).toString(\"hex\");
          fs.writeFileSync(ezspFile, hashedTclk, { mode: 0o600 });
        }
        if (fs.existsSync(emberIeeeFile)) {
          const emberIeee = fs.readFileSync(emberIeeeFile, \"utf8\").trim();
          if (/^[0-9a-f]{16}$/i.test(emberIeee)) bak.coordinator_ieee = emberIeee;
        }
        bak.metadata.internal = { date: new Date().toISOString(), ezspVersion: 16 };
        bak.stack_specific = { ezsp: { hashed_tclk: hashedTclk } };
        bak.devices = [];
      } else {
        const tclkSeed = fs.existsSync(seedFile)
          ? fs.readFileSync(seedFile, \"utf8\").trim()
          : crypto.randomBytes(16).toString(\"hex\");
        if (fs.existsSync(zstackIeeeFile)) {
          const zstackIeee = fs.readFileSync(zstackIeeeFile, \"utf8\").trim();
          if (/^[0-9a-f]{16}$/i.test(zstackIeee)) bak.coordinator_ieee = zstackIeee;
        } else if (bak.coordinator_ieee && /4b1200$/i.test(String(bak.coordinator_ieee))) {
          const buf = Buffer.from(String(bak.coordinator_ieee), \"hex\");
          if (buf.length === 8) bak.coordinator_ieee = buf.reverse().toString(\"hex\");
        }
        bak.metadata.internal = { date: new Date().toISOString(), znpVersion: 1 };
        bak.stack_specific = { zstack: { tclk_seed: tclkSeed } };
        if ((!Array.isArray(bak.devices) || bak.devices.length === 0) && fs.existsSync(zstackDevsFile)) {
          bak.devices = JSON.parse(fs.readFileSync(zstackDevsFile, \"utf8\"));
        }
      }
      fs.writeFileSync(bakPath, JSON.stringify(bak, null, 2) + \"\\n\", { mode: 0o600 });
    }
  ' '$target_ip' '$target_adapter'"

  echo "[4b/6] Synchronizing '$target_adapter' coordinator NVRAM frame_counter before Z2M startup..."
  ssh_node "$target_phone" "node -e '
    const fs = require(\"fs\");
    const path = require(\"path\");
    const targetIp = process.argv[1];
    const targetAdapter = process.argv[2];
    const dataDir = path.join(process.env.HOME, \"apps/zigbee2mqtt/data\");
    const bakPath = path.join(dataDir, \"coordinator_backup.json\");
    const zh = path.dirname(require.resolve(\"zigbee-herdsman/package.json\", { paths: [path.join(process.env.HOME, \"apps/zigbee2mqtt\")] }));

    (async () => {
      if (!fs.existsSync(bakPath)) return;
      const bak = JSON.parse(fs.readFileSync(bakPath, \"utf8\"));
      const targetFc = bak.network_key && typeof bak.network_key.frame_counter === \"number\" ? bak.network_key.frame_counter : 0;
      const serialPort = \"tcp://\" + targetIp + \":6638\";

      if (targetAdapter === \"zstack\") {
        const { Znp } = require(path.join(zh, \"dist/adapter/z-stack/znp\"));
        const { AdapterNvMemory } = require(path.join(zh, \"dist/adapter/z-stack/adapter/adapter-nv-memory\"));
        const Structs = require(path.join(zh, \"dist/adapter/z-stack/structs\"));
        const { NvItemsIds, NvSystemIds } = require(path.join(zh, \"dist/adapter/z-stack/constants/common\"));
        const { Subsystem } = require(path.join(zh, \"dist/adapter/z-stack/unpi/constants\"));
        const { ZnpVersion } = require(path.join(zh, \"dist/adapter/z-stack/adapter/tstype\"));
        const znp = new Znp(serialPort, 115200, false);
        await znp.open();
        try {
          await znp.request(Subsystem.SYS, \"ping\", { capabilities: 1 });
          const nv = new AdapterNvMemory(znp);
          await nv.init();
          const nib = await nv.readItem(NvItemsIds.NIB, 0, Structs.nib).catch(() => null);
          if (!nib) {
            console.log(\"Z-Stack dongle NIB absent; skipping NVRAM frame_counter bump.\");
            return;
          }
          const verResp = await znp.requestWithReply(Subsystem.SYS, \"version\", {});
          const version = verResp.payload.product;
          const table = version === ZnpVersion.ZStack3x0
            ? await nv.readTable(\"extended\", NvSystemIds.ZSTACK, NvItemsIds.EX_NWK_SEC_MATERIAL_TABLE, undefined, Structs.nwkSecMaterialDescriptorTable)
            : await nv.readTable(\"legacy\", NvItemsIds.LEGACY_NWK_SEC_MATERIAL_TABLE_START, 12, Structs.nwkSecMaterialDescriptorTable);
          if (!table || !Array.isArray(table.used) || table.used.length === 0) {
            console.log(\"Z-Stack NwkSecMaterialTable empty; skipping NVRAM frame_counter bump.\");
            return;
          }
          let maxExistingFc = 0;
          for (const e of table.used) {
            if (typeof e.FrameCounter === \"number\" && e.FrameCounter > maxExistingFc) maxExistingFc = e.FrameCounter;
          }
          const finalFc = Math.max(maxExistingFc, targetFc);
          if (maxExistingFc < finalFc) {
            for (const e of table.used) e.FrameCounter = finalFc;
            if (table.entries[0]) table.entries[0].FrameCounter = finalFc;
            if (table.entries[table.capacity - 1]) table.entries[table.capacity - 1].FrameCounter = finalFc;
            if (version === ZnpVersion.ZStack3x0) {
              await nv.writeTable(\"extended\", NvSystemIds.ZSTACK, NvItemsIds.EX_NWK_SEC_MATERIAL_TABLE, table);
            } else {
              await nv.writeTable(\"legacy\", NvItemsIds.LEGACY_NWK_SEC_MATERIAL_TABLE_START, table);
            }
            await znp.request(Subsystem.SYS, \"resetReq\", { type: 1 });
            await new Promise((r) => setTimeout(r, 2000));
            console.log(\"Z-Stack NVRAM FrameCounter bumped from\", maxExistingFc, \"to\", finalFc);
          } else {
            console.log(\"Z-Stack NVRAM FrameCounter already current:\", maxExistingFc);
          }
          if (bak.network_key && finalFc > targetFc) {
            bak.network_key.frame_counter = finalFc;
            fs.writeFileSync(bakPath, JSON.stringify(bak, null, 2) + \"\\n\", { mode: 0o600 });
          }
        } finally {
          try { await znp.close(); } catch {}
        }
      } else if (targetAdapter === \"ember\") {
        const { EmberAdapter } = require(path.join(zh, \"dist/adapter/ember/adapter/emberAdapter\"));
        const networkOptions = {
          panID: parseInt(String(bak.pan_id), 16),
          extendedPanID: Array.from(Buffer.from(String(bak.extended_pan_id), \"hex\")),
          channelList: [Number(bak.channel || 11)],
          networkKey: Array.from(Buffer.from(String(bak.network_key.key), \"hex\")),
          networkKeyDistribute: false
        };
        const adapter = new EmberAdapter(
          networkOptions,
          { path: serialPort, baudRate: 115200, rtscts: false },
          bakPath,
          {}
        );
        await adapter.start();
        try {
          const leaveStatus = await adapter.ezsp.ezspLeaveNetwork();
          console.log(\"Ember left stale network so Z2M will FORM_BACKUP with bumped frame_counter (status=\" + leaveStatus + \")\");
          await new Promise((r) => setTimeout(r, 1500));
        } finally {
          try { await adapter.stop(); } catch {}
        }
      }
    })().catch((e) => { console.error(\"NVRAM sync warning:\", e && e.message ? e.message : e); });
  ' '$target_ip' '$target_adapter'"

  echo "[5/6] Starting Zigbee2MQTT on '$target_phone'..."
  ensure_z2m_finish_on_phone "$target_phone" 2>/dev/null || true
  ssh_node "$target_phone" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; rm -f "$SVDIR/zigbee2mqtt/down"; sv up "$SVDIR/zigbee2mqtt"'
  if ! wait_phone_http "$target_phone" 60; then
    echo "ERROR: Zigbee2MQTT on '$target_phone' did not return HTTP 200 within 60s after coordinator switch!" >&2
    "$SCRIPT_DIR/clusterctl" logs "$target_phone" zigbee2mqtt --lines 40 >&2 || true
    return 1
  fi

  echo "[6/6] Refreshing cluster app routes & verifying coordinator..."
  refresh_cluster_apps
  ssh_node "$target_phone" '
    LATEST="$(ls -dt "$HOME/apps/zigbee2mqtt/data/log/"*/log.log 2>/dev/null | head -n 1)"
    if [ -n "$LATEST" ]; then
      grep -E "Coordinator firmware version|zigbee-herdsman started|Forming from backup|Adapter" "$LATEST" | head -n 10 || true
    fi
  '
  echo "Coordinator switch complete! Active coordinator: $target_coord ($target_adapter @ $target_ip:6638)"
}

cmd_heal() {
  local force=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --force|-f) force=1; shift ;;
      *) echo "Unknown arg: $1" >&2; return 1 ;;
    esac
  done

  local active_phone="" active_coord="" standby_coord=""
  active_phone="$(find_active_z2m_phone || true)"
  active_coord="$(get_active_coordinator "$active_phone")"
  standby_coord="$SECONDARY_COORD"
  [ "$active_coord" = "$SECONDARY_COORD" ] && standby_coord="$PRIMARY_COORD"

  local c_diag c_run c_rp c_hl c_lis c_usb c_lock
  c_diag="$(check_coord_status "$active_coord")"
  IFS='|' read -r c_run c_rp c_hl c_lis c_usb c_lock <<< "$c_diag"

  if [ "$c_lock" = "1" ]; then
    echo "Zigbee2MQTT maintenance lock active on $active_coord (<180s); skipping heal."
    return 0
  fi

  local bz_diag bz_run bz_rp
  bz_diag="$(ssh_primary 'printf "%s|%s" "$(docker inspect --format "{{.State.Running}}" zigbee2mqtt 2>/dev/null || echo false)" "$(docker inspect --format "{{.HostConfig.RestartPolicy.Name}}" zigbee2mqtt 2>/dev/null || echo no)"' 2>/dev/null || echo "false|no")"
  IFS='|' read -r bz_run bz_rp <<< "$bz_diag"
  if [ "$bz_rp" = "always" ] || [ "$bz_rp" = "unless-stopped" ] || [ "$bz_run" = "true" ]; then
    local b_code
    b_code="$(ssh_primary "c=\$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:8080/ 2>/dev/null || true); [ -n \"\$c\" ] || c=000; printf '%s' \"\$c\"" 2>/dev/null || echo 000)"
    if [ "$bz_run" = "true" ] && [ "$b_code" = "200" ]; then
      echo "Zigbee2MQTT healthy ($PRIMARY_COORD HTTP=200)"
      return 0
    fi
    echo "Zigbee2MQTT is in $PRIMARY_COORD-native mode (restart=$bz_rp, running=$bz_run, HTTP=$b_code); skipping ser2net/phone heal."
    return 1
  fi

  local z2m_live=""
  if [ -n "$active_phone" ]; then
    z2m_live="$(check_active_z2m_liveness "$active_phone")"
  fi

  if [ "$c_run" = "true" ] && [ "$c_lis" = "1" ] && [ "$c_usb" = "1" ] && [ "${z2m_live%%|*}" = "ok" ]; then
    echo "Zigbee2MQTT healthy ($active_phone via $active_coord ${z2m_live#*|}, ser2net listen_19EE=1)"
    return 0
  fi

  local cooldown_file="/tmp/z2m-heal-cooldown"
  if [ "$force" -ne 1 ] && [ -f "$cooldown_file" ]; then
    local now_s mt_s
    now_s="$(date +%s)"
    mt_s="$(stat -c %Y "$cooldown_file" 2>/dev/null || echo 0)"
    if [ $((now_s - mt_s)) -lt 180 ]; then
      echo "Zigbee2MQTT unhealthy (coord=${active_coord}, phone=${active_phone:-none}, ser2net=${c_run}/${c_lis}, usb=${c_usb}, ${z2m_live}); in heal cooldown ($((180 - (now_s - mt_s)))s left)."
      return 1
    fi
  fi
  date +%s > "$cooldown_file" 2>/dev/null || true

  echo "Zigbee2MQTT unhealthy (coord=${active_coord}, phone=${active_phone:-none}, ser2net=${c_run}/${c_lis}, usb=${c_usb}, ${z2m_live}); starting recovery..."

  # If primary USB dropped, try one parent hub reset before failing over
  if [ "$active_coord" = "$PRIMARY_COORD" ] && [ "$c_usb" != "1" ] && [ "$c_run" != "unreachable" ]; then
    local hub_cooldown_file="/tmp/z2m-hub-reset-cooldown"
    local can_hub_reset=1
    if [ "$force" -ne 1 ] && [ -f "$hub_cooldown_file" ]; then
      local now_h mt_h
      now_h="$(date +%s)"
      mt_h="$(stat -c %Y "$hub_cooldown_file" 2>/dev/null || echo 0)"
      [ $((now_h - mt_h)) -lt 180 ] && can_hub_reset=0
    fi
    if [ "$can_hub_reset" -eq 1 ]; then
      date +%s > "$hub_cooldown_file" 2>/dev/null || true
      echo "CC2652P USB dongle missing on $PRIMARY_COORD; attempting USBDEVFS_RESET on parent USB hub (1a40:0101)..." >&2
      ssh_primary 'touch /tmp/z2m-maintenance.lock' >/dev/null 2>&1 || true
      primary_usbdevfs_reset_hub >/dev/null 2>&1 || true
      ssh_primary 'rm -f /tmp/z2m-maintenance.lock' >/dev/null 2>&1 || true
      c_diag="$(check_coord_status "$PRIMARY_COORD")"
      IFS='|' read -r c_run c_rp c_hl c_lis c_usb c_lock <<< "$c_diag"
    fi
  fi

  # Step 1: Ensure ser2net is running and listening if USB is present on active coordinator
  if [ "$c_usb" = "1" ] && { [ "$c_run" != "true" ] || [ "$c_lis" != "1" ]; }; then
    echo "[heal 1/6] Restoring zigbee2mqtt-ser2net on '$active_coord'..."
    if ensure_coord_ser2net_running "$active_coord"; then
      sleep 12
      if [ -n "$active_phone" ]; then
        z2m_live="$(check_active_z2m_liveness "$active_phone")"
        if [ "${z2m_live%%|*}" = "ok" ]; then
          echo "Zigbee2MQTT recovered after ser2net restore ($active_phone via $active_coord ${z2m_live#|*})."
          return 0
        fi
      fi
    fi
  fi

  # Step 2: Fast Z2M service restart on active phone (if active coordinator USB + ser2net are up)
  if [ "$c_usb" = "1" ] && [ -n "$active_phone" ]; then
    echo "[heal 2/6] Restarting zigbee2mqtt service on '$active_phone'..."
    if ssh_node "$active_phone" 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv restart "$SVDIR/zigbee2mqtt"' >/dev/null 2>&1 && wait_phone_http "$active_phone"; then
      sleep 4
      z2m_live="$(check_active_z2m_liveness "$active_phone")"
      if [ "${z2m_live%%|*}" = "ok" ]; then
        echo "Zigbee2MQTT recovered via service restart on '$active_phone' (${z2m_live#|*})."
        return 0
      fi
    fi
  fi

  # Step 3: RTS / USBDEVFS dongle reset (when primary is active and USB is present)
  if [ "$active_coord" = "$PRIMARY_COORD" ] && [ "$c_usb" = "1" ]; then
    echo "[heal 3/6] Attempting CC2652P dongle reset on $PRIMARY_COORD..."
    if cmd_reset_dongle; then
      echo "Zigbee2MQTT recovered via dongle reset."
      return 0
    fi
  fi

  # Step 4: Dual-Coordinator Failover to standby coordinator host (primary <-> secondary)
  local s_diag s_usb
  s_diag="$(check_coord_status "$standby_coord")"
  IFS='|' read -r _ _ _ _ s_usb _ <<< "$s_diag"
  if [ "$s_usb" = "1" ]; then
    echo "[heal 4/6] Failing over Zigbee coordinator from '$active_coord' to '$standby_coord'..." >&2
    if cmd_switch_coordinator "$standby_coord" ${active_phone:+--node "$active_phone"}; then
      echo "Zigbee2MQTT healed via coordinator failover to '$standby_coord'."
      return 0
    fi
  fi

  # Step 5: Failover across standby Android nodes (only if active coordinator has USB/ser2net up)
  if [ "$c_usb" = "1" ]; then
    echo "[heal 5/6] Attempting Zigbee2MQTT process failover across standby Android nodes..." >&2
    local candidates=()
    mapfile -t candidates < <(get_node_ids)
    for cand in "${candidates[@]}"; do
      [ "$cand" = "$active_phone" ] && continue
      if ssh_node "$cand" 'test -f "$HOME/apps/zigbee2mqtt/index.js" && test -f "$HOME/apps/zigbee2mqtt/data/configuration.yaml" && test -x "$PREFIX/var/service/zigbee2mqtt/run"' 2>/dev/null; then
        echo "Trying failover to '$cand'..."
        if (cmd_failover "$cand" ${active_phone:+--from "$active_phone"}); then
          echo "Zigbee2MQTT healed via failover to '$cand'."
          return 0
        fi
      fi
    done
  fi

  # Step 6: Final fallback to primary Docker container (if primary USB is present)
  if [ "$(check_coord_status "$PRIMARY_COORD" | cut -d'|' -f5)" = "1" ]; then
    echo "[heal 6/6] Falling back to $PRIMARY_COORD Docker container..." >&2
    cmd_rollback_to_host ${active_phone:+--sync-state --from "$active_phone"}
    return $?
  fi

  echo "ERROR: Both Zigbee coordinators failed or lack USB dongles (active=$active_coord, standby=$standby_coord)." >&2
  return 1
}

CMD="${1:-status}"
shift || true
LOCK_FILE="/tmp/zigbee2mqtt-ctl.lock"
if [ "${Z2M_CTL_LOCKED:-0}" != "1" ]; then
  case "$CMD" in
    heal)
      exec 9>"$LOCK_FILE"
      if ! flock -n 9; then
        echo "Another zigbee2mqtt-ctl.sh operation is already running; skipping heal."
        exit 0
      fi
      export Z2M_CTL_LOCKED=1
      ;;
    cutover-to-cluster|rollback-to-host|switch-coordinator|failover|sync-standby|reset-dongle)
      exec 9>"$LOCK_FILE"
      if ! flock -w 120 9; then
        echo "ERROR: Timed out waiting for $LOCK_FILE." >&2
        exit 1
      fi
      export Z2M_CTL_LOCKED=1
      ;;
  esac
fi
case "$CMD" in
  status) cmd_status "$@" ;;
  cutover-to-cluster) cmd_cutover_to_cluster "$@" ;;
  rollback-to-host) cmd_rollback_to_host "$@" ;;
  switch-coordinator) cmd_switch_coordinator "$@" ;;
  failover) cmd_failover "$@" ;;
  sync-standby) cmd_sync_standby "$@" ;;
  reset-dongle) cmd_reset_dongle "$@" ;;
  heal) cmd_heal "$@" ;;
  -h|--help|help) sed -n '2,17p' "$0" ;;
  *) echo "Unknown subcommand: $CMD" >&2; exit 1 ;;
esac
