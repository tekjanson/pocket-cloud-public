#!/usr/bin/env bash
# deploy-ble-lights.sh
# Idempotent SSH deploy for the zero-dependency Surplife BLE-to-MQTT bridge.
#
# Usage:
#   ./scripts/deploy-ble-lights.sh [--host <node>] [--mac <MAC>] [--mqtt-host <host>] [--mqtt-fallback <host>]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

TARGET_HOST="${TARGET_HOST:-}"
STAR_MAC=""
MQTT_HOST="${MQTT_HOST:-127.0.0.1}"
MQTT_FALLBACK="${MQTT_FALLBACK:-127.0.0.1}"

while [ $# -gt 0 ]; do
  case "$1" in
    --host) TARGET_HOST="$2"; shift 2 ;;
    --mac) STAR_MAC="$2"; shift 2 ;;
    --mqtt-host) MQTT_HOST="$2"; shift 2 ;;
    --mqtt-fallback) MQTT_FALLBACK="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [--host <node>] [--mac <MAC>] [--mqtt-host <host>] [--mqtt-fallback <host>]"
      exit 0
      ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

SSH_INFO="$(cd "$REPO_ROOT" && node -e '
  const { resolveSshTarget } = require("./controller/lib/cluster");
  (async () => {
    const s = await resolveSshTarget(process.argv[1]);
    process.stdout.write(`${s.port}|${s.target}|${s.host}`);
  })().catch((e) => { console.error(e.message); process.exit(1); });
' "$TARGET_HOST")"

SSH_PORT="${SSH_INFO%%|*}"
REST="${SSH_INFO#*|}"
SSH_TARGET="${REST%%|*}"
TARGET_IP="${REST#*|}"

echo "Deploying pocket-ble-lights to $TARGET_HOST ($SSH_TARGET:$SSH_PORT)..."

ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" \
  'mkdir -p "$HOME/apps/pocket-ble-lights" "$HOME/.cluster/logs" "$HOME/.config/systemd/user"'

tar -C "$REPO_ROOT/ble-lights" -cf - surplife_protocol.py pocket-ble-lights.py | \
  ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" \
  'tar -C "$HOME/apps/pocket-ble-lights" -xf - && chmod +x "$HOME/apps/pocket-ble-lights/pocket-ble-lights.py"'

EFFECTIVE_MAC="${STAR_MAC:-}"
FORCE_CFG="0"
if [ -n "$STAR_MAC" ]; then FORCE_CFG="1"; fi

ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" \
  "FORCE_CFG='$FORCE_CFG' STAR_MAC='$EFFECTIVE_MAC' python3 - <<'PY'
import json, os
cfg_path = os.path.expanduser('~/.cluster/ble-lights.json')
if os.environ.get('FORCE_CFG') == '1' or not os.path.exists(cfg_path):
    data = {
        'devices': [
            {
                'id': 'christmas-star',
                'name': 'Christmas Star',
                'mac': os.environ['STAR_MAC'].upper(),
                'roomId': 'sitting_room',
                'segmentCount': 20,
            }
        ]
    }
    with open(cfg_path, 'w') as f:
        json.dump(data, f, indent=2)
    print('Wrote', cfg_path)
else:
    print('Preserved existing', cfg_path)
PY"

sed \
  -e "s/__NODE_ID__/$TARGET_HOST/g" \
  -e "s/__MQTT_HOST__/$MQTT_HOST/g" \
  -e "s/__MQTT_FALLBACK_HOST__/$MQTT_FALLBACK/g" \
  "$REPO_ROOT/templates/systemd/pocket-ble-lights.service" | \
  ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" \
  'cat > "$HOME/.config/systemd/user/pocket-ble-lights.service"'

echo "Ensuring BlueZ D-Bus permissions & rotating oversized log on $TARGET_HOST..."
ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" '
  RUN_USER="$(id -un)"
  if sudo -n true 2>/dev/null; then
    sudo -n usermod -aG bluetooth "$RUN_USER" 2>/dev/null || true
    sudo -n tee /etc/dbus-1/system.d/pocket-ble-lights.conf >/dev/null <<EOF
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-BUS Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <policy user="${RUN_USER}">
    <allow send_destination="org.bluez"/>
  </policy>
</busconfig>
EOF
    sudo -n systemctl reload dbus 2>/dev/null || true
  else
    echo "Warning: passwordless sudo unavailable; skipping BlueZ D-Bus policy install" >&2
  fi
  LOG_FILE="$HOME/.cluster/logs/ble-lights.log"
  if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)" -gt 5242880 ]; then
    tail -n 500 "$LOG_FILE" > "${LOG_FILE}.tmp" && mv "${LOG_FILE}.tmp" "$LOG_FILE"
  fi
'

ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" '
  systemctl --user daemon-reload
  systemctl --user enable pocket-ble-lights.service
  systemctl --user restart pocket-ble-lights.service
  sleep 2
  systemctl --user is-active pocket-ble-lights.service
'

echo "Waiting for http://$TARGET_IP:47825/status ..."
for _ in $(seq 1 15); do
  if curl -fsS --max-time 2 "http://$TARGET_IP:47825/status" 2>/dev/null; then
    echo ""
    echo "Deployed pocket-ble-lights successfully on $TARGET_HOST."
    exit 0
  fi
  sleep 1
done

echo "Service started, checking logs..." >&2
ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" \
  'journalctl --user -u pocket-ble-lights.service -n 30 --no-pager || true'
exit 1
