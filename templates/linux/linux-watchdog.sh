#!/usr/bin/env bash
# linux-watchdog.sh
# Tier 1: Zero-sudo user-space local self-healing watchdog for Linux Pocket Cloud hosts.
# Managed by systemd --user (pocket-cloud-watchdog.service).

set -u

export PATH="${PATH:-}:${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

CLUSTER_DIR="${WATCHDOG_CLUSTER_DIR:-${HOME}/.cluster}"
NODE_ENV_FILE="${WATCHDOG_NODE_ENV_FILE:-${CLUSTER_DIR}/node.env}"
if [ -f "$NODE_ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$NODE_ENV_FILE"
  set +a
fi

NODE_ID="${NODE_ID:-$(hostname -s 2>/dev/null || hostname || echo unknown)}"
AGENT_PORT="${AGENT_PORT:-8080}"
WATCHDOG_ONCE="${WATCHDOG_ONCE:-0}"
WATCHDOG_INTERVAL="${WATCHDOG_INTERVAL:-60}"
if [ -z "${WATCHDOG_INITIAL_SLEEP:-}" ]; then
  if [ "$WATCHDOG_ONCE" = "1" ]; then
    WATCHDOG_INITIAL_SLEEP=0
  else
    WATCHDOG_INITIAL_SLEEP=15
  fi
fi

WATCHDOG_LOG_FILE="${WATCHDOG_LOG_FILE:-${CLUSTER_DIR}/logs/watchdog.log}"
WATCHDOG_STATE_FILE="${WATCHDOG_STATE_FILE:-${CLUSTER_DIR}/watchdog-state.json}"
WATCHDOG_PAUSE_FILE="${WATCHDOG_PAUSE_FILE:-${CLUSTER_DIR}/watchdog.pause}"
WATCHDOG_COUNTERS_FILE="${WATCHDOG_COUNTERS_FILE:-${CLUSTER_DIR}/watchdog-counters.env}"
WATCHDOG_UNIT_HIST_DIR="${WATCHDOG_UNIT_HIST_DIR:-${CLUSTER_DIR}/watchdog-unit-history}"
WATCHDOG_TIER2_STATUS_FILE="${WATCHDOG_TIER2_STATUS_FILE:-/run/pocket-cloud-watchdog/status.json}"
WATCHDOG_USER_UNIT_DIR="${WATCHDOG_USER_UNIT_DIR:-${HOME}/.config/systemd/user}"

WATCHDOG_LOG_MAX_BYTES="${WATCHDOG_LOG_MAX_BYTES:-2097152}"
WATCHDOG_AGENT_FAIL_THRESHOLD="${WATCHDOG_AGENT_FAIL_THRESHOLD:-2}"
WATCHDOG_TS_FAIL_THRESHOLD="${WATCHDOG_TS_FAIL_THRESHOLD:-2}"
WATCHDOG_TS_COOLDOWN_SEC="${WATCHDOG_TS_COOLDOWN_SEC:-300}"
WATCHDOG_UNIT_COOLDOWN_SEC="${WATCHDOG_UNIT_COOLDOWN_SEC:-300}"
WATCHDOG_UNIT_MAX_PER_HOUR="${WATCHDOG_UNIT_MAX_PER_HOUR:-4}"

mkdir -p "$CLUSTER_DIR" "$(dirname "$WATCHDOG_LOG_FILE")" "$(dirname "$WATCHDOG_STATE_FILE")" "$WATCHDOG_UNIT_HIST_DIR"

log_msg() {
  local ts
  ts="$(date -Iseconds 2>/dev/null || date '+%Y-%m-%dT%H:%M:%S%z')"
  printf '%s [linux-watchdog] %s\n' "$ts" "$*" >> "$WATCHDOG_LOG_FILE" 2>/dev/null || true
}

atomic_replace() {
  local tmp="$1"
  local dst="$2"
  mv -f "$tmp" "$dst" 2>/dev/null || { cat "$tmp" > "$dst" && rm -f "$tmp"; }
}

rotate_log_if_needed() {
  if [ ! -f "$WATCHDOG_LOG_FILE" ]; then
    return 0
  fi
  local sz=0
  sz="$(wc -c < "$WATCHDOG_LOG_FILE" 2>/dev/null | tr -dc '0-9')"
  [ -n "$sz" ] || sz=0
  if [ "$sz" -ge "$WATCHDOG_LOG_MAX_BYTES" ]; then
    cat "$WATCHDOG_LOG_FILE" > "${WATCHDOG_LOG_FILE}.1" 2>/dev/null || true
    : > "$WATCHDOG_LOG_FILE" 2>/dev/null || true
    log_msg "rotated watchdog.log (previous=${sz} bytes)"
  fi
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

load_counters() {
  AGENT_FAILS=0
  TS_FAILS=0
  LAST_TS_KICK=0
  LAST_ACTION=""
  LAST_ACTION_AT=""
  if [ -f "$WATCHDOG_COUNTERS_FILE" ]; then
    # shellcheck disable=SC1090
    . "$WATCHDOG_COUNTERS_FILE" 2>/dev/null || true
  fi
  AGENT_FAILS="${AGENT_FAILS:-0}"
  TS_FAILS="${TS_FAILS:-0}"
  LAST_TS_KICK="${LAST_TS_KICK:-0}"
  LAST_ACTION="${LAST_ACTION:-}"
  LAST_ACTION_AT="${LAST_ACTION_AT:-}"
}

save_counters() {
  local tmp="${WATCHDOG_COUNTERS_FILE}.tmp.$$"
  {
    printf 'AGENT_FAILS=%s\n' "${AGENT_FAILS:-0}"
    printf 'TS_FAILS=%s\n' "${TS_FAILS:-0}"
    printf 'LAST_TS_KICK=%s\n' "${LAST_TS_KICK:-0}"
    printf 'LAST_ACTION=%q\n' "${LAST_ACTION:-}"
    printf 'LAST_ACTION_AT=%q\n' "${LAST_ACTION_AT:-}"
  } > "$tmp" && chmod 600 "$tmp" && atomic_replace "$tmp" "$WATCHDOG_COUNTERS_FILE"
}

record_action() {
  LAST_ACTION="$1"
  LAST_ACTION_AT="$(date -Iseconds 2>/dev/null || date '+%Y-%m-%dT%H:%M:%S%z')"
  log_msg "$1"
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

probe_agent_health() {
  if command -v curl >/dev/null 2>&1; then
    local rc=0
    curl -sf --max-time 3 "http://127.0.0.1:${AGENT_PORT}/health" >/dev/null 2>&1 || rc=$?
    if [ "$rc" -eq 0 ]; then
      return 0
    fi
    if [ "$rc" -ne 126 ] && [ "$rc" -ne 127 ]; then
      return 1
    fi
  fi
  if command -v node >/dev/null 2>&1; then
    AGENT_PORT="$AGENT_PORT" node -e 'const http=require("http");const req=http.get("http://127.0.0.1:"+(process.env.AGENT_PORT||8080)+"/health",r=>process.exit(r.statusCode>=200&&r.statusCode<300?0:1));req.setTimeout(3000,()=>{req.destroy();process.exit(1);});req.on("error",()=>process.exit(1));' >/dev/null 2>&1
    return $?
  fi
  return 1
}

lan_gateway_healthy() {
  if ! command -v ip >/dev/null 2>&1; then
    return 1
  fi
  local line gw dev has_route=0 rc
  while read -r line; do
    [ -n "$line" ] || continue
    gw="$(printf '%s\n' "$line" | awk '{for(i=1;i<=NF;i++) if($i=="via"){print $(i+1); exit}}')"
    dev="$(printf '%s\n' "$line" | awk '{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}')"
    [ -n "$gw" ] || continue
    has_route=1
    if ! command -v ping >/dev/null 2>&1; then
      return 0
    fi
    rc=0
    if [ -n "$dev" ]; then
      ping -c 1 -W 2 -I "$dev" "$gw" >/dev/null 2>&1 || rc=$?
    else
      ping -c 1 -W 2 "$gw" >/dev/null 2>&1 || rc=$?
    fi
    if [ "$rc" -eq 0 ] || [ "$rc" -eq 126 ] || [ "$rc" -eq 127 ]; then
      return 0
    fi
  done < <(ip -4 route show default 2>/dev/null)
  [ "$has_route" -eq 1 ] && ! command -v ping >/dev/null 2>&1 && return 0
  return 1
}

unit_restart_allowed() {
  local unit="$1"
  local now_epoch="$2"
  local hist_file="${WATCHDOG_UNIT_HIST_DIR}/${unit}.hist"
  if [ ! -f "$hist_file" ]; then
    return 0
  fi
  local last_ts=0
  local count_hour=0
  local cutoff=$((now_epoch - 3600))
  local tmp="${hist_file}.tmp.$$"
  : > "$tmp"
  while read -r ts; do
    [[ "$ts" =~ ^[0-9]+$ ]] || continue
    if [ "$ts" -ge "$cutoff" ]; then
      printf '%s\n' "$ts" >> "$tmp"
      count_hour=$((count_hour + 1))
      if [ "$ts" -gt "$last_ts" ]; then
        last_ts="$ts"
      fi
    fi
  done < "$hist_file"
  atomic_replace "$tmp" "$hist_file"

  if [ "$last_ts" -gt 0 ] && [ $((now_epoch - last_ts)) -lt "$WATCHDOG_UNIT_COOLDOWN_SEC" ]; then
    return 1
  fi
  if [ "$count_hour" -ge "$WATCHDOG_UNIT_MAX_PER_HOUR" ]; then
    return 1
  fi
  return 0
}

record_unit_restart() {
  local unit="$1"
  local now_epoch="$2"
  local hist_file="${WATCHDOG_UNIT_HIST_DIR}/${unit}.hist"
  printf '%s\n' "$now_epoch" >> "$hist_file"
}

write_state_json() {
  local paused="$1"
  local agent_state="$2"
  local agent_healthy="$3"
  local ts_ip="$4"
  local ts_seen="$5"
  local ts_state="$6"
  local restarted_units_json="$7"
  local updated_at
  updated_at="$(date -Iseconds 2>/dev/null || date '+%Y-%m-%dT%H:%M:%S%z')"
  local tmp="${WATCHDOG_STATE_FILE}.tmp.$$"
  cat > "$tmp" <<EOF
{
  "tier": 1,
  "updatedAt": "$(json_escape "$updated_at")",
  "nodeId": "$(json_escape "$NODE_ID")",
  "paused": ${paused},
  "agentPort": ${AGENT_PORT},
  "agentState": "$(json_escape "$agent_state")",
  "agentHealthy": ${agent_healthy},
  "agentFails": ${AGENT_FAILS:-0},
  "tailscaleIp": $([ -n "$ts_ip" ] && printf '"%s"' "$(json_escape "$ts_ip")" || printf 'null'),
  "tailscaleSeen": ${ts_seen},
  "tailscaleState": "$(json_escape "$ts_state")",
  "restartedUnits": ${restarted_units_json},
  "lastAction": $([ -n "$LAST_ACTION" ] && printf '"%s"' "$(json_escape "$LAST_ACTION")" || printf 'null'),
  "lastActionAt": $([ -n "$LAST_ACTION_AT" ] && printf '"%s"' "$(json_escape "$LAST_ACTION_AT")" || printf 'null')
}
EOF
  chmod 600 "$tmp" 2>/dev/null || true
  atomic_replace "$tmp" "$WATCHDOG_STATE_FILE"
}

run_tick() {
  rotate_log_if_needed
  load_counters

  local now_epoch
  now_epoch="$(date +%s 2>/dev/null || echo 0)"
  local ts_seen_file="${CLUSTER_DIR}/tailscale-seen"

  if [ -f "$WATCHDOG_PAUSE_FILE" ]; then
    local ts_ip=""
    ts_ip="$(detect_tailscale_ip 2>/dev/null || true)"
    local ts_seen="false"
    [ -f "$ts_seen_file" ] && ts_seen="true"
    write_state_json "true" "paused" "true" "$ts_ip" "$ts_seen" "paused" "[]"
    save_counters
    return 0
  fi

  # 1. Probe pocket-cloud-agent.service
  local agent_props="" agent_state="unknown" agent_sub="unknown" agent_healthy="false"
  if command -v systemctl >/dev/null 2>&1; then
    agent_props="$(systemctl --user show pocket-cloud-agent.service --property=ActiveState,SubState --no-pager 2>/dev/null || true)"
    agent_state="$(printf '%s\n' "$agent_props" | awk -F= '$1=="ActiveState"{print $2; exit}')"
    agent_sub="$(printf '%s\n' "$agent_props" | awk -F= '$1=="SubState"{print $2; exit}')"
    agent_state="${agent_state:-unknown}"
    agent_sub="${agent_sub:-unknown}"
  fi

  if [ "$agent_state" = "active" ] || [ "$agent_state" = "activating" ] || [ "$agent_state" = "failed" ]; then
    if probe_agent_health; then
      AGENT_FAILS=0
      agent_healthy="true"
    else
      AGENT_FAILS=$((AGENT_FAILS + 1))
      log_msg "pocket-cloud-agent /health failed (${AGENT_FAILS}/${WATCHDOG_AGENT_FAIL_THRESHOLD}, state=${agent_state}/${agent_sub})"
      if [ "$AGENT_FAILS" -ge "$WATCHDOG_AGENT_FAIL_THRESHOLD" ]; then
        record_action "restarting hung pocket-cloud-agent.service"
        systemctl --user restart pocket-cloud-agent.service >/dev/null 2>&1 || true
        AGENT_FAILS=0
      fi
    fi
  else
    # Respect intentional inactive/dead stops
    AGENT_FAILS=0
  fi

  # 2. Recover failed enabled non-oneshot pocket-cloud-* user services
  local restarted_list=()
  if command -v systemctl >/dev/null 2>&1 && [ -d "$WATCHDOG_USER_UNIT_DIR" ]; then
    local unit_path unit_name unit_props u_type u_file_state u_active
    for unit_path in "$WATCHDOG_USER_UNIT_DIR"/pocket-cloud-*.service; do
      [ -e "$unit_path" ] || continue
      unit_name="$(basename "$unit_path")"
      if [ "$unit_name" = "pocket-cloud-agent.service" ] || [ "$unit_name" = "pocket-cloud-watchdog.service" ]; then
        continue
      fi
      unit_props="$(systemctl --user show "$unit_name" --property=Type,UnitFileState,ActiveState --no-pager 2>/dev/null || true)"
      u_type="$(printf '%s\n' "$unit_props" | awk -F= '$1=="Type"{print $2; exit}')"
      u_file_state="$(printf '%s\n' "$unit_props" | awk -F= '$1=="UnitFileState"{print $2; exit}')"
      u_active="$(printf '%s\n' "$unit_props" | awk -F= '$1=="ActiveState"{print $2; exit}')"

      [ "$u_type" = "oneshot" ] && continue
      [ "$u_file_state" = "enabled" ] || continue
      if [ "$u_active" = "failed" ]; then
        if unit_restart_allowed "$unit_name" "$now_epoch"; then
          record_action "restarting failed user service ${unit_name}"
          if systemctl --user restart "$unit_name" >/dev/null 2>&1; then
            record_unit_restart "$unit_name" "$now_epoch"
            restarted_list+=("$unit_name")
          fi
        else
          log_msg "skipping restart of ${unit_name} (cooldown or hourly limit reached)"
        fi
      fi
    done
  fi

  local restarted_json="["
  local idx=0
  for u in "${restarted_list[@]+"${restarted_list[@]}"}"; do
    [ "$idx" -gt 0 ] && restarted_json="${restarted_json},"
    restarted_json="${restarted_json}\"$(json_escape "$u")\""
    idx=$((idx + 1))
  done
  restarted_json="${restarted_json}]"

  # 3. User-space Tailscale health check
  local ts_ip="" ts_seen="false" ts_state="not-seen"
  ts_ip="$(detect_tailscale_ip 2>/dev/null || true)"
  if [ -n "$ts_ip" ]; then
    : >> "$ts_seen_file" 2>/dev/null || true
    ts_seen="true"
    ts_state="running"
    TS_FAILS=0
  elif [ -f "$ts_seen_file" ]; then
    ts_seen="true"
    ts_state="missing"
    if command -v tailscale >/dev/null 2>&1; then
      local backend_state=""
      backend_state="$(tailscale status --json 2>/dev/null | grep -o '"BackendState"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n1 | cut -d'"' -f4 || true)"
      if [ "$backend_state" = "NeedsLogin" ]; then
        ts_state="NeedsLogin"
        TS_FAILS=0
      elif lan_gateway_healthy; then
        TS_FAILS=$((TS_FAILS + 1))
        ts_state="${backend_state:-missing}"
        if [ "$TS_FAILS" -ge "$WATCHDOG_TS_FAIL_THRESHOLD" ] && [ $((now_epoch - LAST_TS_KICK)) -ge "$WATCHDOG_TS_COOLDOWN_SEC" ]; then
          LAST_TS_KICK="$now_epoch"
          record_action "attempting tailscale up (user-space recovery)"
          if tailscale up --timeout=15s >/dev/null 2>&1; then
            ts_ip="$(detect_tailscale_ip 2>/dev/null || true)"
            [ -n "$ts_ip" ] && ts_state="running"
            TS_FAILS=0
          elif [ ! -f "$WATCHDOG_TIER2_STATUS_FILE" ] && command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
            record_action "escalating tailscaled restart via passwordless sudo"
            sudo -n systemctl restart tailscaled >/dev/null 2>&1 || true
          fi
        fi
      else
        ts_state="lan-down"
      fi
    fi
  fi

  write_state_json "false" "$agent_state" "$agent_healthy" "$ts_ip" "$ts_seen" "$ts_state" "$restarted_json"
  save_counters
}

log_msg "started (node=${NODE_ID}, agent=:${AGENT_PORT}, once=${WATCHDOG_ONCE})"
if [ "${WATCHDOG_INITIAL_SLEEP:-0}" -gt 0 ] 2>/dev/null; then
  sleep "$WATCHDOG_INITIAL_SLEEP"
fi

while true; do
  run_tick
  if [ "$WATCHDOG_ONCE" = "1" ]; then
    break
  fi
  sleep "$WATCHDOG_INTERVAL"
done
