#!/usr/bin/env bash
# linux-net-watchdog.sh
# Tier 2: Root systemd oneshot watchdog for NIC, gateway, Tailscale, and SSH recovery.
# Installed to /usr/local/sbin/pocket-cloud-net-watchdog and triggered every 60s by timer.

set -u

export PATH="${PATH:-}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

CLI_DRY_RUN="${WATCHDOG_DRY_RUN:-}"
CLI_ALLOW_REBOOT="${WATCHDOG_ALLOW_REBOOT:-}"
WATCHDOG_CONFIG_FILE="${WATCHDOG_CONFIG_FILE:-/etc/default/pocket-cloud-net-watchdog}"
if [ -r "$WATCHDOG_CONFIG_FILE" ]; then
  # shellcheck disable=SC1090
  . "$WATCHDOG_CONFIG_FILE"
fi
[ -n "$CLI_DRY_RUN" ] && WATCHDOG_DRY_RUN="$CLI_DRY_RUN"
[ -n "$CLI_ALLOW_REBOOT" ] && WATCHDOG_ALLOW_REBOOT="$CLI_ALLOW_REBOOT"

WATCHDOG_RUN_DIR="${WATCHDOG_RUN_DIR:-/run/pocket-cloud-watchdog}"
WATCHDOG_STATE_DIR="${WATCHDOG_STATE_DIR:-/var/lib/pocket-cloud-watchdog}"
WATCHDOG_STATUS_FILE="${WATCHDOG_STATUS_FILE:-${WATCHDOG_RUN_DIR}/status.json}"
WATCHDOG_LOCK_FILE="${WATCHDOG_LOCK_FILE:-${WATCHDOG_RUN_DIR}/lock}"
WATCHDOG_STATE_FILE="${WATCHDOG_STATE_FILE:-${WATCHDOG_STATE_DIR}/state.env}"
WATCHDOG_HIST_FILE="${WATCHDOG_HIST_FILE:-${WATCHDOG_STATE_DIR}/recoveries.hist}"
WATCHDOG_LOG_FILE="${WATCHDOG_LOG_FILE:-/var/log/pocket-cloud-net-watchdog.log}"

WATCHDOG_DRY_RUN="${WATCHDOG_DRY_RUN:-0}"
WATCHDOG_ALLOW_REBOOT="${WATCHDOG_ALLOW_REBOOT:-0}"
WATCHDOG_MAX_RECOVERIES_HOUR="${WATCHDOG_MAX_RECOVERIES_HOUR:-6}"
WATCHDOG_PARTIAL_FAIL_THRESHOLD="${WATCHDOG_PARTIAL_FAIL_THRESHOLD:-2}"
WATCHDOG_PARTIAL_COOLDOWN_SEC="${WATCHDOG_PARTIAL_COOLDOWN_SEC:-180}"
WATCHDOG_L1_FAILS="${WATCHDOG_L1_FAILS:-2}"
WATCHDOG_L1_COOLDOWN_SEC="${WATCHDOG_L1_COOLDOWN_SEC:-120}"
WATCHDOG_L2_FAILS="${WATCHDOG_L2_FAILS:-4}"
WATCHDOG_L2_COOLDOWN_SEC="${WATCHDOG_L2_COOLDOWN_SEC:-300}"
WATCHDOG_L3_FAILS="${WATCHDOG_L3_FAILS:-6}"
WATCHDOG_L3_COOLDOWN_SEC="${WATCHDOG_L3_COOLDOWN_SEC:-600}"
WATCHDOG_REBOOT_OUTAGE_SEC="${WATCHDOG_REBOOT_OUTAGE_SEC:-1800}"
WATCHDOG_REBOOT_MIN_UPTIME_SEC="${WATCHDOG_REBOOT_MIN_UPTIME_SEC:-21600}"
WATCHDOG_TS_FAIL_THRESHOLD="${WATCHDOG_TS_FAIL_THRESHOLD:-2}"
WATCHDOG_TS_COOLDOWN_SEC="${WATCHDOG_TS_COOLDOWN_SEC:-300}"

mkdir -p "$WATCHDOG_RUN_DIR" "$WATCHDOG_STATE_DIR" "$(dirname "$WATCHDOG_LOG_FILE")" 2>/dev/null || true

# Non-blocking concurrency lock
exec 9>"$WATCHDOG_LOCK_FILE"
if command -v flock >/dev/null 2>&1; then
  flock -n 9 || exit 0
fi

log_msg() {
  local ts
  ts="$(date -Iseconds 2>/dev/null || date '+%Y-%m-%dT%H:%M:%S%z')"
  printf '%s [net-watchdog] %s\n' "$ts" "$*" >> "$WATCHDOG_LOG_FILE" 2>/dev/null || true
}

json_escape() {
  local s="${1:-}"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/ }"
  s="${s//$'\r'/ }"
  s="${s//$'\t'/ }"
  printf '%s' "$s"
}

run_action() {
  local desc="$1"
  shift
  if [ "$WATCHDOG_DRY_RUN" = "1" ]; then
    log_msg "[dry-run] ${desc}: $*"
    return 0
  fi
  log_msg "${desc}: $*"
  "$@" >> "$WATCHDOG_LOG_FILE" 2>&1
}

read_uptime_sec() {
  if [ -n "${WATCHDOG_UPTIME_SEC:-}" ]; then
    printf '%s' "${WATCHDOG_UPTIME_SEC%%.*}"
    return 0
  fi
  if [ -r /proc/uptime ]; then
    local raw
    raw="$(awk '{print $1}' /proc/uptime 2>/dev/null || echo 0)"
    printf '%s' "${raw%%.*}"
    return 0
  fi
  printf '0'
}

load_state() {
  TOTAL_LAN_FAILS=0
  LAN_FIRST_FAIL_EPOCH=0
  LAST_L1_EPOCH=0
  LAST_L2_EPOCH=0
  LAST_L3_EPOCH=0
  TS_FAILS=0
  LAST_TS_EPOCH=0
  LAST_ACTION=""
  LAST_ACTION_AT=""
  if [ -f "$WATCHDOG_STATE_FILE" ]; then
    # shellcheck disable=SC1090
    . "$WATCHDOG_STATE_FILE" 2>/dev/null || true
  fi
}

save_state() {
  local tmp="${WATCHDOG_STATE_FILE}.tmp.$$"
  {
    printf 'TOTAL_LAN_FAILS=%s\n' "${TOTAL_LAN_FAILS:-0}"
    printf 'LAN_FIRST_FAIL_EPOCH=%s\n' "${LAN_FIRST_FAIL_EPOCH:-0}"
    printf 'LAST_L1_EPOCH=%s\n' "${LAST_L1_EPOCH:-0}"
    printf 'LAST_L2_EPOCH=%s\n' "${LAST_L2_EPOCH:-0}"
    printf 'LAST_L3_EPOCH=%s\n' "${LAST_L3_EPOCH:-0}"
    printf 'TS_FAILS=%s\n' "${TS_FAILS:-0}"
    printf 'LAST_TS_EPOCH=%s\n' "${LAST_TS_EPOCH:-0}"
    printf 'LAST_ACTION=%q\n' "${LAST_ACTION:-}"
    printf 'LAST_ACTION_AT=%q\n' "${LAST_ACTION_AT:-}"
  } > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$WATCHDOG_STATE_FILE"
}

get_iface_var() {
  local kind="$1"
  local dev="$2"
  local safe="${dev//[^a-zA-Z0-9_]/_}"
  local f="${WATCHDOG_STATE_DIR}/iface_${safe}.${kind}"
  if [ -f "$f" ]; then
    cat "$f" 2>/dev/null || echo 0
  else
    echo 0
  fi
}

set_iface_var() {
  local kind="$1"
  local dev="$2"
  local val="$3"
  local safe="${dev//[^a-zA-Z0-9_]/_}"
  local f="${WATCHDOG_STATE_DIR}/iface_${safe}.${kind}"
  printf '%s\n' "$val" > "$f"
}

prune_and_count_recoveries() {
  local now_epoch="$1"
  local cutoff=$((now_epoch - 3600))
  local count=0
  if [ -f "$WATCHDOG_HIST_FILE" ]; then
    local tmp="${WATCHDOG_HIST_FILE}.tmp.$$"
    : > "$tmp"
    while read -r ts; do
      [[ "$ts" =~ ^[0-9]+$ ]] || continue
      if [ "$ts" -ge "$cutoff" ]; then
        printf '%s\n' "$ts" >> "$tmp"
        count=$((count + 1))
      fi
    done < "$WATCHDOG_HIST_FILE"
    mv -f "$tmp" "$WATCHDOG_HIST_FILE"
  fi
  printf '%s' "$count"
}

record_recovery_event() {
  local now_epoch="$1"
  local action_label="$2"
  printf '%s\n' "$now_epoch" >> "$WATCHDOG_HIST_FILE"
  LAST_ACTION="$action_label"
  LAST_ACTION_AT="$(date -Iseconds 2>/dev/null || date '+%Y-%m-%dT%H:%M:%S%z')"
}

is_valid_tailscale_ip() {
  local ip="${1:-}"
  if [[ "$ip" =~ ^100\.([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
    local o2="${BASH_REMATCH[1]}"
    local o3="${BASH_REMATCH[2]}"
    if [ "$o2" -ge 64 ] && [ "$o2" -le 127 ]; then
      if [ "$o2" -eq 115 ] && [ "$o3" -eq 92 ]; then
        return 1
      fi
      return 0
    fi
  fi
  return 1
}

detect_tailscale_ip() {
  local candidate=""
  if command -v ip >/dev/null 2>&1; then
    while read -r candidate; do
      if is_valid_tailscale_ip "$candidate"; then
        printf '%s' "$candidate"
        return 0
      fi
    done < <(ip -4 -o addr show 2>/dev/null | awk '{print $4}' | cut -d/ -f1)
  fi
  if command -v tailscale >/dev/null 2>&1; then
    while read -r candidate; do
      if is_valid_tailscale_ip "$candidate"; then
        printf '%s' "$candidate"
        return 0
      fi
    done < <(tailscale ip -4 2>/dev/null || true)
  fi
  return 1
}

detect_network_manager() {
  if ! command -v systemctl >/dev/null 2>&1; then
    printf 'unknown'
    return 0
  fi
  for mgr in NetworkManager systemd-networkd dhcpcd; do
    if [ "$(systemctl is-active "$mgr" 2>/dev/null || true)" = "active" ]; then
      printf '%s' "$mgr"
      return 0
    fi
  done
  for mgr in NetworkManager systemd-networkd dhcpcd; do
    if [ "$(systemctl is-enabled "$mgr" 2>/dev/null || true)" = "enabled" ]; then
      printf '%s' "$mgr"
      return 0
    fi
  done
  printf 'unknown'
}

renew_interface() {
  local mgr="$1"
  local dev="$2"
  case "$mgr" in
    systemd-networkd)
      if command -v networkctl >/dev/null 2>&1; then
        run_action "renewing ${dev} via networkctl" networkctl renew "$dev" || run_action "reconfiguring ${dev} via networkctl" networkctl reconfigure "$dev"
        return $?
      fi
      ;;
    NetworkManager)
      if command -v nmcli >/dev/null 2>&1; then
        run_action "reapplying ${dev} via nmcli" nmcli device reapply "$dev"
        return $?
      fi
      ;;
    dhcpcd)
      if command -v dhcpcd >/dev/null 2>&1; then
        run_action "renewing ${dev} via dhcpcd" dhcpcd -n "$dev"
        return $?
      fi
      ;;
  esac
  if command -v dhclient >/dev/null 2>&1; then
    run_action "renewing ${dev} via dhclient" dhclient -1 "$dev"
    return $?
  fi
  return 1
}

bounce_interface() {
  local mgr="$1"
  local dev="$2"
  case "$mgr" in
    NetworkManager)
      if command -v nmcli >/dev/null 2>&1; then
        run_action "bouncing ${dev} via nmcli" nmcli device connect "$dev"
        return $?
      fi
      ;;
    systemd-networkd)
      if command -v networkctl >/dev/null 2>&1; then
        run_action "reconfiguring ${dev} via networkctl" networkctl reconfigure "$dev"
        return $?
      fi
      ;;
  esac
  if command -v ip >/dev/null 2>&1; then
    run_action "bouncing ${dev} link down" ip link set "$dev" down || true
    [ "$WATCHDOG_DRY_RUN" = "1" ] || sleep 2
    run_action "bouncing ${dev} link up" ip link set "$dev" up
    return $?
  fi
  return 1
}

write_status_json() {
  local is_container="$1"
  local net_skipped="$2"
  local mgr="$3"
  local routes_total="$4"
  local routes_healthy="$5"
  local routes_failing="$6"
  local ts_state="$7"
  local ts_ip="$8"
  local ssh_state="$9"
  local rec_hour="${10}"
  local cb_open="${11}"
  local updated_at
  updated_at="$(date -Iseconds 2>/dev/null || date '+%Y-%m-%dT%H:%M:%S%z')"
  local dry_bool="false"
  [ "$WATCHDOG_DRY_RUN" = "1" ] && dry_bool="true"
  local tmp="${WATCHDOG_STATUS_FILE}.tmp.$$"
  cat > "$tmp" <<EOF
{
  "tier": 2,
  "installed": true,
  "updatedAt": "$(json_escape "$updated_at")",
  "dryRun": ${dry_bool},
  "container": ${is_container},
  "networkSkipped": ${net_skipped},
  "networkManager": "$(json_escape "$mgr")",
  "routesTotal": ${routes_total},
  "routesHealthy": ${routes_healthy},
  "routesFailing": ${routes_failing},
  "totalLanFails": ${TOTAL_LAN_FAILS:-0},
  "tailscaleState": "$(json_escape "$ts_state")",
  "tailscaleIp": $([ -n "$ts_ip" ] && printf '"%s"' "$(json_escape "$ts_ip")" || printf 'null'),
  "sshState": "$(json_escape "$ssh_state")",
  "recoveriesLastHour": ${rec_hour},
  "circuitBreakerOpen": ${cb_open},
  "lastAction": $([ -n "$LAST_ACTION" ] && printf '"%s"' "$(json_escape "$LAST_ACTION")" || printf 'null'),
  "lastActionAt": $([ -n "$LAST_ACTION_AT" ] && printf '"%s"' "$(json_escape "$LAST_ACTION_AT")" || printf 'null')
}
EOF
  chmod 644 "$tmp"
  mv -f "$tmp" "$WATCHDOG_STATUS_FILE"
}

load_state
NOW_EPOCH="$(date +%s 2>/dev/null || echo 0)"
RECOVERIES_HOUR="$(prune_and_count_recoveries "$NOW_EPOCH")"
CB_OPEN="false"
[ "$RECOVERIES_HOUR" -ge "$WATCHDOG_MAX_RECOVERIES_HOUR" ] && CB_OPEN="true"

# Container guard (Crostini / LXC / Docker)
if command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container >/dev/null 2>&1; then
  log_msg "container environment detected; skipping physical NIC and network-manager operations"
  write_status_json "true" "true" "container" 0 0 0 "skipped" "" "skipped" "$RECOVERIES_HOUR" "$CB_OPEN"
  save_state
  exit 0
fi

NET_MGR="$(detect_network_manager)"

# 1. Dual-homed safe default route discovery & gateway probing (sorted by metric asc)
declare -a ROUTE_KEYS=()
declare -a ROUTE_DEVS=()
declare -a ROUTE_GWS=()
declare -a HEALTHY_DEVS=()
declare -a FAILING_DEVS=()

while read -r _metric dev gw; do
  [ -n "$dev" ] && [ -n "$gw" ] || continue
  key="${dev}|${gw}"
  seen=0
  for existing in "${ROUTE_KEYS[@]+"${ROUTE_KEYS[@]}"}"; do
    if [ "$existing" = "$key" ]; then
      seen=1
      break
    fi
  done
  [ "$seen" -eq 1 ] && continue
  ROUTE_KEYS+=("$key")
  ROUTE_DEVS+=("$dev")
  ROUTE_GWS+=("$gw")
done < <(
  ip -4 route show default 2>/dev/null | awk '{
    gw=""; dev=""; metric=0;
    for(i=1;i<=NF;i++){
      if($i=="via") gw=$(i+1);
      else if($i=="dev") dev=$(i+1);
      else if($i=="metric") metric=$(i+1);
    }
    if(dev!="" && gw!="") printf "%09d %s %s\n", metric, dev, gw;
  }' | sort -n
)

ROUTES_TOTAL=${#ROUTE_KEYS[@]}
for i in "${!ROUTE_KEYS[@]}"; do
  dev="${ROUTE_DEVS[$i]}"
  gw="${ROUTE_GWS[$i]}"
  if ping -c 1 -W 2 -I "$dev" "$gw" >/dev/null 2>&1; then
    HEALTHY_DEVS+=("$dev")
    set_iface_var "fails" "$dev" 0
  else
    FAILING_DEVS+=("$dev")
  fi
done

ROUTES_HEALTHY=${#HEALTHY_DEVS[@]}
ROUTES_FAILING=${#FAILING_DEVS[@]}

if [ "$ROUTES_TOTAL" -gt 0 ] && [ "$ROUTES_FAILING" -eq 0 ]; then
  TOTAL_LAN_FAILS=0
  LAN_FIRST_FAIL_EPOCH=0
elif [ "$ROUTES_HEALTHY" -gt 0 ] && [ "$ROUTES_FAILING" -gt 0 ]; then
  # Partial failure on multi-homed host: NEVER touch healthy routes/managers
  TOTAL_LAN_FAILS=0
  LAN_FIRST_FAIL_EPOCH=0
  for dev in "${FAILING_DEVS[@]}"; do
    fcount=$(( $(get_iface_var "fails" "$dev") + 1 ))
    set_iface_var "fails" "$dev" "$fcount"
    last_dev_rec="$(get_iface_var "last_rec" "$dev")"
    log_msg "partial route failure on ${dev} (healthy=${HEALTHY_DEVS[*]}, fails=${fcount})"
    if [ "$fcount" -ge "$WATCHDOG_PARTIAL_FAIL_THRESHOLD" ] && [ $((NOW_EPOCH - last_dev_rec)) -ge "$WATCHDOG_PARTIAL_COOLDOWN_SEC" ]; then
      if [ "$RECOVERIES_HOUR" -lt "$WATCHDOG_MAX_RECOVERIES_HOUR" ]; then
        if renew_interface "$NET_MGR" "$dev"; then
          set_iface_var "last_rec" "$dev" "$NOW_EPOCH"
          record_recovery_event "$NOW_EPOCH" "partial renew ${dev} (${NET_MGR})"
          RECOVERIES_HOUR=$((RECOVERIES_HOUR + 1))
        fi
      else
        CB_OPEN="true"
        log_msg "circuit breaker open (${RECOVERIES_HOUR}/hr); skipping partial renew on ${dev}"
      fi
    fi
  done
else
  # Total LAN loss (all default routes failed or zero default routes exist)
  TOTAL_LAN_FAILS=$((TOTAL_LAN_FAILS + 1))
  [ "${LAN_FIRST_FAIL_EPOCH:-0}" -eq 0 ] && LAN_FIRST_FAIL_EPOCH="$NOW_EPOCH"
  log_msg "total LAN loss detected (routesTotal=${ROUTES_TOTAL}, totalFails=${TOTAL_LAN_FAILS})"

  if [ "$RECOVERIES_HOUR" -ge "$WATCHDOG_MAX_RECOVERIES_HOUR" ]; then
    CB_OPEN="true"
    log_msg "circuit breaker open (${RECOVERIES_HOUR}/hr); skipping total-loss escalation"
  else
    # Pick target interfaces (failing default-route devs, or active non-virtual UP interfaces if 0 default routes)
    declare -a TARGET_DEVS=("${FAILING_DEVS[@]+"${FAILING_DEVS[@]}"}")
    if [ ${#TARGET_DEVS[@]} -eq 0 ] && command -v ip >/dev/null 2>&1; then
      while read -r cand_dev; do
        [ -n "$cand_dev" ] || continue
        TARGET_DEVS+=("$cand_dev")
      done < <(ip -o link show up 2>/dev/null | awk -F': ' '{print $2}' | cut -d@ -f1 | grep -Ev '^(lo|tailscale|tun|tap|docker|br-|veth|virbr)' || true)
    fi

    if [ "$TOTAL_LAN_FAILS" -ge "$WATCHDOG_L3_FAILS" ] && [ $((NOW_EPOCH - LAST_L3_EPOCH)) -ge "$WATCHDOG_L3_COOLDOWN_SEC" ]; then
      if [ "$NET_MGR" != "unknown" ] && command -v systemctl >/dev/null 2>&1; then
        run_action "L3 restarting network manager ${NET_MGR}" systemctl restart "$NET_MGR" || true
        if [ "$(systemctl is-active systemd-resolved 2>/dev/null || true)" = "active" ]; then
          run_action "L3 restarting systemd-resolved" systemctl restart systemd-resolved || true
        fi
        LAST_L3_EPOCH="$NOW_EPOCH"
        record_recovery_event "$NOW_EPOCH" "L3 restart ${NET_MGR}"
        RECOVERIES_HOUR=$((RECOVERIES_HOUR + 1))
      fi
    elif [ "$TOTAL_LAN_FAILS" -ge "$WATCHDOG_L2_FAILS" ] && [ $((NOW_EPOCH - LAST_L2_EPOCH)) -ge "$WATCHDOG_L2_COOLDOWN_SEC" ]; then
      did_l2=0
      for dev in "${TARGET_DEVS[@]+"${TARGET_DEVS[@]}"}"; do
        bounce_interface "$NET_MGR" "$dev" && did_l2=1 || true
      done
      if [ "$did_l2" -eq 1 ]; then
        LAST_L2_EPOCH="$NOW_EPOCH"
        record_recovery_event "$NOW_EPOCH" "L2 bounce (${TARGET_DEVS[*]:-none})"
        RECOVERIES_HOUR=$((RECOVERIES_HOUR + 1))
      fi
    elif [ "$TOTAL_LAN_FAILS" -ge "$WATCHDOG_L1_FAILS" ] && [ $((NOW_EPOCH - LAST_L1_EPOCH)) -ge "$WATCHDOG_L1_COOLDOWN_SEC" ]; then
      did_l1=0
      for dev in "${TARGET_DEVS[@]+"${TARGET_DEVS[@]}"}"; do
        renew_interface "$NET_MGR" "$dev" && did_l1=1 || true
      done
      if [ "$did_l1" -eq 1 ]; then
        LAST_L1_EPOCH="$NOW_EPOCH"
        record_recovery_event "$NOW_EPOCH" "L1 renew (${TARGET_DEVS[*]:-none})"
        RECOVERIES_HOUR=$((RECOVERIES_HOUR + 1))
      fi
    fi

    if [ "$WATCHDOG_ALLOW_REBOOT" = "1" ] && [ "$WATCHDOG_DRY_RUN" != "1" ]; then
      outage_sec=$((NOW_EPOCH - LAN_FIRST_FAIL_EPOCH))
      uptime_sec="$(read_uptime_sec)"
      if [ "$outage_sec" -ge "$WATCHDOG_REBOOT_OUTAGE_SEC" ] && [ "$uptime_sec" -ge "$WATCHDOG_REBOOT_MIN_UPTIME_SEC" ]; then
        record_recovery_event "$NOW_EPOCH" "last-resort reboot after ${outage_sec}s outage"
        save_state
        write_status_json "false" "false" "$NET_MGR" "$ROUTES_TOTAL" "$ROUTES_HEALTHY" "$ROUTES_FAILING" "skipped" "" "unknown" "$RECOVERIES_HOUR" "$CB_OPEN"
        systemctl reboot || reboot || true
        exit 0
      fi
    fi
  fi
fi

# 2. Tailscale recovery (only when LAN is healthy and tailscaled is enabled)
TS_IP="$(detect_tailscale_ip 2>/dev/null || true)"
TS_STATE="disabled"
if command -v systemctl >/dev/null 2>&1 && [ "$(systemctl is-enabled tailscaled 2>/dev/null || true)" = "enabled" ]; then
  if [ -n "$TS_IP" ]; then
    TS_STATE="running"
    TS_FAILS=0
  elif [ "$ROUTES_HEALTHY" -gt 0 ]; then
    backend_state=""
    if command -v tailscale >/dev/null 2>&1; then
      backend_state="$(tailscale status --json 2>/dev/null | grep -o '"BackendState"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n1 | cut -d'"' -f4 || true)"
    fi
    if [ "$backend_state" = "NeedsLogin" ]; then
      TS_STATE="NeedsLogin"
      TS_FAILS=0
    else
      TS_FAILS=$((TS_FAILS + 1))
      TS_STATE="${backend_state:-missing}"
      if [ "$TS_FAILS" -ge "$WATCHDOG_TS_FAIL_THRESHOLD" ] && [ $((NOW_EPOCH - LAST_TS_EPOCH)) -ge "$WATCHDOG_TS_COOLDOWN_SEC" ]; then
        if [ "$RECOVERIES_HOUR" -lt "$WATCHDOG_MAX_RECOVERIES_HOUR" ]; then
          if [ "$TS_FAILS" -ge 4 ] || ! command -v tailscale >/dev/null 2>&1; then
            run_action "restarting tailscaled" systemctl restart tailscaled || true
            record_recovery_event "$NOW_EPOCH" "restart tailscaled"
            RECOVERIES_HOUR=$((RECOVERIES_HOUR + 1))
          else
            if run_action "bringing up tailscale" tailscale up --timeout=15s; then
              record_recovery_event "$NOW_EPOCH" "tailscale up"
              RECOVERIES_HOUR=$((RECOVERIES_HOUR + 1))
              TS_IP="$(detect_tailscale_ip 2>/dev/null || true)"
              [ -n "$TS_IP" ] && TS_STATE="running" && TS_FAILS=0
            else
              run_action "tailscale up failed; restarting tailscaled" systemctl restart tailscaled || true
              record_recovery_event "$NOW_EPOCH" "restart tailscaled after tailscale up failure"
              RECOVERIES_HOUR=$((RECOVERIES_HOUR + 1))
            fi
          fi
          LAST_TS_EPOCH="$NOW_EPOCH"
        else
          CB_OPEN="true"
          log_msg "circuit breaker open (${RECOVERIES_HOUR}/hr); skipping Tailscale recovery"
        fi
      fi
    fi
  else
    TS_STATE="lan-down"
  fi
fi

# 3. SSH daemon guard
SSH_STATE="not-enabled"
if command -v systemctl >/dev/null 2>&1; then
  for ssh_unit in ssh sshd; do
    if [ "$(systemctl is-enabled "$ssh_unit" 2>/dev/null || true)" = "enabled" ]; then
      if [ "$(systemctl is-active "$ssh_unit" 2>/dev/null || true)" = "active" ]; then
        SSH_STATE="active"
      else
        SSH_STATE="inactive"
        run_action "restarting ${ssh_unit}.service" systemctl restart "${ssh_unit}.service" || true
        LAST_ACTION="restart ${ssh_unit}.service"
        LAST_ACTION_AT="$(date -Iseconds 2>/dev/null || date '+%Y-%m-%dT%H:%M:%S%z')"
      fi
      break
    fi
  done
fi

[ "$RECOVERIES_HOUR" -ge "$WATCHDOG_MAX_RECOVERIES_HOUR" ] && CB_OPEN="true"
write_status_json "false" "false" "$NET_MGR" "$ROUTES_TOTAL" "$ROUTES_HEALTHY" "$ROUTES_FAILING" "$TS_STATE" "$TS_IP" "$SSH_STATE" "$RECOVERIES_HOUR" "$CB_OPEN"
save_state
