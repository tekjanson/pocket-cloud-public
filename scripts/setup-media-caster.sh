#!/usr/bin/env bash
# Idempotent setup for Media Caster on the target Docker host:
# Ensures Google Chrome Stable (with Widevine CDM) and persistent profile dir
# exist inside the steam-headless container.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ -f "$REPO_ROOT/.cluster/site-config.env" ]; then
  # shellcheck disable=SC1091
  source "$REPO_ROOT/.cluster/site-config.env"
fi

CONTAINER="${CHROME_CONTAINER:-steam-headless}"
PROFILE_DIR="${CHROME_PROFILE_DIR:-/home/steamheadless/.config/media-caster-chrome}"
TARGET_NODE="${MEDIA_CASTER_NODE:-${DOCKER_HOST_NODE:-server-1}}"
LOCAL_MODE=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --local)
      LOCAL_MODE=1
      shift
      ;;
    --node)
      TARGET_NODE="$2"
      shift 2
      ;;
    --container)
      CONTAINER="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--local] [--node server-1] [--container steam-headless]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

read -r -d '' REMOTE_SCRIPT <<'EOF' || true
set -euo pipefail
CONTAINER="${CHROME_CONTAINER:-steam-headless}"
PROFILE_DIR="${CHROME_PROFILE_DIR:-/home/steamheadless/.config/media-caster-chrome}"

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker CLI not found on $(hostname)" >&2
  exit 1
fi

if ! docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  echo "ERROR: Docker container '$CONTAINER' is not running on $(hostname)" >&2
  exit 1
fi

echo "[setup-media-caster] Checking google-chrome-stable inside '$CONTAINER'..."
if ! docker exec "$CONTAINER" bash -lc 'command -v google-chrome-stable >/dev/null 2>&1'; then
  echo "[setup-media-caster] Installing google-chrome-stable..."
  docker exec "$CONTAINER" bash -lc 'dnf install -y https://dl.google.com/linux/direct/google-chrome-stable_current_x86_64.rpm'
else
  echo "[setup-media-caster] google-chrome-stable already installed."
fi

echo "[setup-media-caster] Ensuring persistent profile dir '$PROFILE_DIR'..."
docker exec "$CONTAINER" bash -lc "mkdir -p '$PROFILE_DIR' && chown -R steamheadless:steamheadless '$PROFILE_DIR'"

CHROME_VER="$(docker exec "$CONTAINER" bash -lc 'google-chrome-stable --version')"
echo "[setup-media-caster] Version: $CHROME_VER"

if docker exec "$CONTAINER" bash -lc 'test -d /opt/google/chrome/WidevineCdm'; then
  echo "[setup-media-caster] Widevine CDM present at /opt/google/chrome/WidevineCdm"
else
  echo "WARNING: /opt/google/chrome/WidevineCdm not found" >&2
fi
EOF

if [ "$LOCAL_MODE" -eq 1 ] || [ "$(hostname -s)" = "$TARGET_NODE" ]; then
  CHROME_CONTAINER="$CONTAINER" CHROME_PROFILE_DIR="$PROFILE_DIR" bash -lc "$REMOTE_SCRIPT"
else
  B64="$(printf '%s' "$REMOTE_SCRIPT" | base64 -w0)"
  "$REPO_ROOT/scripts/clusterctl" exec "$TARGET_NODE" "CHROME_CONTAINER='$CONTAINER' CHROME_PROFILE_DIR='$PROFILE_DIR' bash -lc \"\$(echo '$B64' | base64 -d)\""
fi
