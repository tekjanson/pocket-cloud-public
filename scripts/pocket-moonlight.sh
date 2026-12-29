#!/usr/bin/env bash
set -euo pipefail

PROBE_ONLY=0
NO_CEC=0
NO_RESTORE=0
CONF_PATH="/opt/retropie/configs/all/moonlight/global.conf"
ML_BIN_OVERRIDE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --probe-only)
      PROBE_ONLY=1
      shift
      ;;
    --no-cec)
      NO_CEC=1
      shift
      ;;
    --no-restore)
      NO_RESTORE=1
      shift
      ;;
    --conf)
      CONF_PATH="${2:-}"
      shift 2
      ;;
    --bin)
      ML_BIN_OVERRIDE="${2:-}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--probe-only] [--no-cec] [--no-restore] [--conf <path>] [--bin <path>] <appName> <hostIp1> [hostIp2 ...]"
      exit 0
      ;;
    --)
      shift
      break
      ;;
    -*)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
    *)
      break
      ;;
  esac
done

APP_NAME="${1:-Desktop}"
if [ $# -lt 2 ]; then
  echo "Usage: $0 [options] <appName> <hostIp1> [hostIp2 ...]" >&2
  exit 1
fi
shift

SUNSHINE_PORT="${POCKET_MOONLIGHT_PORT:-47989}"
KODI_BIN="${POCKET_MOONLIGHT_KODI_BIN:-kodi-standalone}"
SESSION_FILE="${POCKET_MOONLIGHT_SESSION_FILE:-/tmp/pocket-moonlight.session}"
NO_RESTORE_FILE="${POCKET_MOONLIGHT_NO_RESTORE_FILE:-/tmp/pocket-moonlight.no-restore}"
LOG_FILE="${POCKET_MOONLIGHT_LOG_FILE:-/tmp/pocket-moonlight.log}"

# 1. Pre-flight probe BEFORE touching Kodi or HDMI
BEST_IP="$(python3 -c '
import socket, sys
port = int(sys.argv[1])
seen = set()
cands = []
for a in sys.argv[2:]:
    ip = a.strip()
    if ip and ip not in seen:
        seen.add(ip)
        cands.append(ip)
for ip in cands:
    try:
        s = socket.create_connection((ip, port), 2.5)
        s.close()
        print(ip)
        sys.exit(0)
    except Exception:
        pass
sys.exit(1)
' "$SUNSHINE_PORT" "$@" 2>/dev/null || true)"

if [ -z "$BEST_IP" ]; then
  echo "Sunshine streaming host is unreachable on port $SUNSHINE_PORT (tried: $*). Kodi was left running." >&2
  exit 1
fi

if [ "$PROBE_ONLY" -eq 1 ]; then
  echo "SUNSHINE_OK $BEST_IP"
  exit 0
fi

# 2. Resolve Moonlight binary BEFORE touching Kodi
ML_BIN=""
for cand in "$ML_BIN_OVERRIDE" /opt/retropie/supplementary/moonlight/moonlight.sh /opt/retropie/supplementary/moonlight/bin/moonlight "$(command -v moonlight-qt 2>/dev/null || true)" "$(command -v moonlight 2>/dev/null || true)"; do
  if [ -n "$cand" ] && [ -x "$cand" ]; then
    ML_BIN="$cand"
    break
  fi
done

if [ -z "$ML_BIN" ]; then
  echo "moonlight binary not found. Kodi was left running." >&2
  exit 1
fi

# 3. Stop Kodi cleanly and prepare session token
SESSION_TOKEN="$$_$(date +%s)"
printf '%s\n' "$SESSION_TOKEN" > "$SESSION_FILE"
if [ "$NO_RESTORE" -eq 1 ]; then
  touch "$NO_RESTORE_FILE"
else
  rm -f "$NO_RESTORE_FILE"
fi

touch /tmp/arena-forge-pi.no-restore /tmp/game-studio-pi.no-restore
pkill -TERM -f '[a]utostart\.sh' 2>/dev/null || true
for p in blink-breaker-pi chrono-spark-pi arena-forge-pi arena-forge-3d-pi kodi-standalone kodi kodi.bin kodi.bin_v7 emulationstatio moonlight moonlight-qt; do
  pkill -TERM -x "$p" 2>/dev/null || true
done
for _ in 1 2 3 4 5; do
  pgrep -x '(blink-breaker-pi|chrono-spark-pi|arena-forge-pi|arena-forge-3d-pi|kodi\.bin_v7|kodi\.bin|kodi|moonlight|moonlight-qt)' >/dev/null 2>&1 || break
  sleep 1
done
for p in blink-breaker-pi chrono-spark-pi arena-forge-pi arena-forge-3d-pi kodi.bin_v7 kodi.bin moonlight moonlight-qt; do
  pkill -KILL -x "$p" 2>/dev/null || true
done

if [ "$NO_CEC" -eq 0 ] && command -v cec-client >/dev/null 2>&1; then
  timeout 6 bash -lc 'printf "on 0\nas\n" | cec-client -s -d 1' >/dev/null 2>&1 || true
fi

# 4. Launch Moonlight under a supervisor that restores Kodi whenever Moonlight exits
ML_BASE="$(basename "$ML_BIN")"
CONF_ARG=""
if [ -n "$CONF_PATH" ] && [ -f "$CONF_PATH" ]; then
  CONF_ARG="$CONF_PATH"
fi

setsid bash -c '
  set +e
  ml_bin="$1"
  ml_base="$2"
  conf_arg="$3"
  app_name="$4"
  host_ip="$5"
  session_file="$6"
  session_tok="$7"
  no_restore_file="$8"
  no_restore_flag="$9"
  kodi_bin="${10}"

  if [ "$ml_base" = "moonlight-qt" ]; then
    "$ml_bin" stream "$host_ip" "$app_name"
  else
    if [ -n "$conf_arg" ]; then
      "$ml_bin" stream -config "$conf_arg" -app "$app_name" "$host_ip"
    else
      "$ml_bin" stream -app "$app_name" "$host_ip"
    fi
  fi
  rc=$?

  sleep 0.5
  cur_tok=""
  if [ -f "$session_file" ]; then
    cur_tok="$(cat "$session_file" 2>/dev/null || true)"
  fi
  if [ "$no_restore_flag" -eq 0 ] && [ ! -f "$no_restore_file" ] && [ "$cur_tok" = "$session_tok" ]; then
    if ! pgrep -x "(kodi\.bin_v7|kodi\.bin|kodi)" >/dev/null 2>&1; then
      nohup "$kodi_bin" >/tmp/kodi-restore.log 2>&1 </dev/null &
    fi
  fi
  exit $rc
' _ "$ML_BIN" "$ML_BASE" "$CONF_ARG" "$APP_NAME" "$BEST_IP" "$SESSION_FILE" "$SESSION_TOKEN" "$NO_RESTORE_FILE" "$NO_RESTORE" "$KODI_BIN" \
  </dev/null >"$LOG_FILE" 2>&1 &

sleep 2.5
if ! pgrep -x '(moonlight|moonlight-qt)' >/dev/null 2>&1 && ! pgrep -f "$ML_BIN" >/dev/null 2>&1; then
  cat "$LOG_FILE" >&2 2>/dev/null || true
  exit 1
fi

echo "MOONLIGHT_STARTED host=$BEST_IP app=$APP_NAME"
