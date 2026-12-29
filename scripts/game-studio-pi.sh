#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PI_NODE="${PI_NODE:-game-host-1}"
PI_USER="${PI_USER:-pi}"
PI_ADDR="${PI_ADDR:-192.0.2.78}"
PI_HOST="${PI_HOST:-${PI_USER}@${PI_ADDR}}"
STUDIO_PI_DIR="~/apps/game-studio-pi"
ACTION="${1:-status}"
shift || true

deploy_blink_breaker() {
  local dir="$STUDIO_PI_DIR/blink-breaker"
  echo "[game-studio-pi] Syncing Blink Breaker (2D) to $PI_NODE..."
  ssh -o BatchMode=yes -o ConnectTimeout=8 "$PI_HOST" "mkdir -p $dir/assets ~/.cluster"
  scp -q "$REPO_ROOT/apps/blink-breaker/pi-native/"{blink-breaker-pi.c,ui-font-metrics.h,build-pi.sh,blink-breaker-tv.sh} "$PI_HOST:$dir/"
  scp -rq "$REPO_ROOT/apps/blink-breaker/public/assets/"* "$PI_HOST:$dir/assets/"
  echo "[game-studio-pi] Compiling blink-breaker-pi on $PI_NODE..."
  ssh -o BatchMode=yes "$PI_HOST" "chmod +x $dir/build-pi.sh $dir/blink-breaker-tv.sh && $dir/build-pi.sh"
  echo "[game-studio-pi] Self-testing blink-breaker-pi..."
  ssh -o BatchMode=yes "$PI_HOST" "cd $dir && SDL_VIDEODRIVER=dummy SDL_AUDIODRIVER=dummy ./blink-breaker-pi --self-test"
}

deploy_chrono_spark() {
  local dir="$STUDIO_PI_DIR/chrono-spark"
  echo "[game-studio-pi] Syncing Chrono-Spark 3D to $PI_NODE..."
  ssh -o BatchMode=yes -o ConnectTimeout=8 "$PI_HOST" "mkdir -p $dir/assets/meshes ~/.cluster"
  scp -q "$REPO_ROOT/apps/chrono-spark/pi-native/"{chrono-spark-pi.c,ui-font-metrics.h,build-pi.sh,chrono-spark-tv.sh} "$PI_HOST:$dir/"
  scp -q "$REPO_ROOT/apps/chrono-spark/public/engine3d/balance-config.json" "$PI_HOST:$dir/"
  scp -rq "$REPO_ROOT/apps/chrono-spark/public/assets/"* "$PI_HOST:$dir/assets/"
  echo "[game-studio-pi] Compiling chrono-spark-pi on $PI_NODE..."
  ssh -o BatchMode=yes "$PI_HOST" "chmod +x $dir/build-pi.sh $dir/chrono-spark-tv.sh && $dir/build-pi.sh"
  echo "[game-studio-pi] Self-testing & sim-auditing chrono-spark-pi..."
  ssh -o BatchMode=yes "$PI_HOST" "cd $dir && SDL_VIDEODRIVER=offscreen ./chrono-spark-pi --self-test && ./chrono-spark-pi --sim-audit"
}

case "$ACTION" in
  deploy)
    TARGET="${1:-all}"
    case "$TARGET" in
      all)
        deploy_blink_breaker
        deploy_chrono_spark
        ;;
      blink-breaker|2d)
        deploy_blink_breaker
        ;;
      chrono-spark|3d)
        deploy_chrono_spark
        ;;
      *)
        echo "Usage: $0 deploy [all|blink-breaker|chrono-spark]" >&2
        exit 1
        ;;
    esac
    ;;
  play)
    GAME="${1:-chrono-spark}"
    shift || true
    case "$GAME" in
      blink-breaker|2d)
        ssh -o BatchMode=yes "$PI_HOST" "$STUDIO_PI_DIR/blink-breaker/blink-breaker-tv.sh $*"
        ;;
      chrono-spark|3d)
        ssh -o BatchMode=yes "$PI_HOST" "$STUDIO_PI_DIR/chrono-spark/chrono-spark-tv.sh $*"
        ;;
      *)
        echo "Usage: $0 play {blink-breaker|chrono-spark} [--demo|--boss]" >&2
        exit 1
        ;;
    esac
    ;;
  stop)
    ssh -o BatchMode=yes "$PI_HOST" 'touch /tmp/game-studio-pi.no-restore /tmp/arena-forge-pi.no-restore && pkill -TERM -f "^\./(arena-forge(-3d)?|blink-breaker|chrono-spark)-pi([[:space:]]|$)" 2>/dev/null || true; sleep 0.5; echo "stopped"'
    ;;
  status)
    echo "=== Pocket Cloud Game Studio — Pi HDMI ($PI_NODE) ==="
    ssh -o BatchMode=yes -o ConnectTimeout=6 "$PI_HOST" '
      if pgrep -f "^\./chrono-spark-pi([[:space:]]|$)" >/dev/null 2>&1; then OWNER="chrono-spark-pi"
      elif pgrep -f "^\./blink-breaker-pi([[:space:]]|$)" >/dev/null 2>&1; then OWNER="blink-breaker-pi"
      elif pgrep -x "(moonlight|moonlight-qt)" >/dev/null 2>&1; then OWNER="moonlight"
      elif pgrep -x "(kodi\.bin_v7|kodi\.bin|kodi)" >/dev/null 2>&1; then OWNER="kodi"
      else OWNER="idle"; fi
      echo "HDMI owner: $OWNER"
      echo "Blink Breaker (2D): $(du -sh ~/apps/game-studio-pi/blink-breaker 2>/dev/null || echo not-installed)"
      echo "Chrono-Spark  (3D): $(du -sh ~/apps/game-studio-pi/chrono-spark 2>/dev/null || echo not-installed)"
      echo "Memory: $(free -h | awk "/Mem:/ {print \$3 \" used / \" \$2 \" total (\" \$7 \" avail)\"}")"
      echo "Gamepads: $(ls /dev/input/js* 2>/dev/null | tr "\n" " " || echo none)"
    '
    ;;
  *)
    echo "Usage: $0 {deploy [all|blink-breaker|chrono-spark]|play <blink-breaker|chrono-spark> [--demo|--boss]|stop|status}" >&2
    exit 1
    ;;
esac
