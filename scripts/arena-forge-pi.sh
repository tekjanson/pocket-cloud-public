#!/usr/bin/env bash
# Backwards-compatible shim delegating to scripts/game-studio-pi.sh
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ACTION="${1:-status}"
shift || true
case "$ACTION" in
  deploy) exec "$SCRIPT_DIR/game-studio-pi.sh" deploy all ;;
  play)
    if [ "${1:-}" = "--classic" ]; then
      shift
      exec "$SCRIPT_DIR/game-studio-pi.sh" play blink-breaker "$@"
    fi
    exec "$SCRIPT_DIR/game-studio-pi.sh" play chrono-spark "$@"
    ;;
  status|stop) exec "$SCRIPT_DIR/game-studio-pi.sh" "$ACTION" ;;
  *) echo "Use ./scripts/game-studio-pi.sh {deploy|play|stop|status}" >&2; exit 1 ;;
esac
