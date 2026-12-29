#!/usr/bin/env bash
# deploy-tuya-lights.sh
# Idempotent SSH deploy for the zero-dependency Tuya Local v3.3-to-MQTT bridge
# (default target: Termux runit on TARGET_HOST).
#
# Usage:
#   ./scripts/deploy-tuya-lights.sh [--host <node>] [--local-key <16-char-key>] [--ip <ip>] [--gw-id <id>] [--mqtt-host <host>] [--mqtt-fallback <host>]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

TARGET_HOST="${TARGET_HOST:-}"
LOCAL_KEY=""
DEVICE_IP="${DEVICE_IP:-127.0.0.1}"
GW_ID="${GW_ID:-}"
PRODUCT_KEY="${PRODUCT_KEY:-}"
MQTT_HOST="${MQTT_HOST:-127.0.0.1}"
MQTT_FALLBACK="${MQTT_FALLBACK:-127.0.0.1}"
HTTP_PORT="47826"

while [ $# -gt 0 ]; do
  case "$1" in
    --host) TARGET_HOST="$2"; shift 2 ;;
    --local-key|--set-key) LOCAL_KEY="$2"; shift 2 ;;
    --ip) DEVICE_IP="$2"; shift 2 ;;
    --gw-id) GW_ID="$2"; shift 2 ;;
    --product-key) PRODUCT_KEY="$2"; shift 2 ;;
    --mqtt-host) MQTT_HOST="$2"; shift 2 ;;
    --mqtt-fallback) MQTT_FALLBACK="$2"; shift 2 ;;
    --port) HTTP_PORT="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [--host <node>] [--local-key <16-char-key>] [--ip <ip>] [--gw-id <id>] [--mqtt-host <host>] [--mqtt-fallback <host>]"
      exit 0
      ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [ -n "$LOCAL_KEY" ] && [ "${#LOCAL_KEY}" -ne 16 ]; then
  echo "ERROR: --local-key must be exactly 16 characters (got ${#LOCAL_KEY})." >&2
  exit 1
fi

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

echo "Deploying pocket-tuya-lights to $TARGET_HOST ($SSH_TARGET:$SSH_PORT)..."

ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" \
  'mkdir -p "$HOME/apps/pocket-tuya-lights" "$HOME/.cluster/logs"'

tar -C "$REPO_ROOT/tuya-lights" -cf - tuya-protocol.js mqtt-lite.js pocket-tuya-lights.js | \
  ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" \
  'tar -C "$HOME/apps/pocket-tuya-lights" -xf - && chmod +x "$HOME/apps/pocket-tuya-lights/pocket-tuya-lights.js"'

LOCAL_KEY_B64="$(printf '%s' "$LOCAL_KEY" | base64 | tr -d '\n')"
ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" \
  "LOCAL_KEY_B64='$LOCAL_KEY_B64' DEVICE_IP='$DEVICE_IP' GW_ID='$GW_ID' PRODUCT_KEY='$PRODUCT_KEY' node -e '
const fs = require(\"fs\");
const path = require(\"path\");
const cfgPath = path.join(process.env.HOME, \".cluster\", \"tuya-lights.json\");
let cfg = { devices: [] };
if (fs.existsSync(cfgPath)) {
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, \"utf8\")); } catch {}
}
if (!Array.isArray(cfg.devices) || cfg.devices.length === 0) {
  cfg.devices = [{
    id: \"star-projector\",
    name: \"The Universe (Star Projector)\",
    roomId: \"sitting_room\",
    gwId: process.env.GW_ID || \"ebc6abc47d69e8bdebblhk\",
    productKey: process.env.PRODUCT_KEY || \"\",
    modelId: \"SK20 Smart Star Projector\",
    ip: process.env.DEVICE_IP || \"127.0.0.1\",
    version: \"3.3\",
    localKey: \"\",
    dpSchema: \"modern\"
  }];
}
const decodedKey = Buffer.from(process.env.LOCAL_KEY_B64 || \"\", \"base64\").toString(\"utf8\");
if (decodedKey) {
  cfg.devices[0].localKey = decodedKey;
}
if (process.env.DEVICE_IP) {
  cfg.devices[0].ip = process.env.DEVICE_IP;
}
fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + \"\\n\", { mode: 0o600 });
fs.chmodSync(cfgPath, 0o600);
console.log(\"Configured\", cfgPath, \"localKeySet=\" + Boolean(cfg.devices[0].localKey));
'"

IS_TERMUX="$(ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" \
  'if [ -d "/data/data/com.termux/files/usr/var/service" ]; then echo "termux"; else echo "linux"; fi')"

if [ "$IS_TERMUX" = "termux" ]; then
  ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" \
    "TARGET_HOST='$TARGET_HOST' MQTT_HOST='$MQTT_HOST' MQTT_FALLBACK='$MQTT_FALLBACK' HTTP_PORT='$HTTP_PORT' bash -s" <<'REMOTE'
set -euo pipefail
export PREFIX="/data/data/com.termux/files/usr"
export SVDIR="$PREFIX/var/service"
SV_NAME="pocket-tuya-lights"
SV_DIR="$SVDIR/$SV_NAME"
mkdir -p "$SV_DIR/log" "$PREFIX/var/log/sv/$SV_NAME"

cat > "$SV_DIR/run" <<EOF
#!/data/data/com.termux/files/usr/bin/sh
export PREFIX="/data/data/com.termux/files/usr"
export HOME="/data/data/com.termux/files/home"
export PATH="\$PREFIX/bin:\$HOME/bin:\$PATH"
export TMPDIR="/data/data/com.termux/files/usr/tmp"
export SVDIR="/data/data/com.termux/files/usr/var/service"
if [ -z "\$NODE_OPTIONS" ]; then
  export NODE_OPTIONS="--max-old-space-size=192"
fi
if [ -f "\$HOME/.cluster/node.env" ]; then
  set -a
  . "\$HOME/.cluster/node.env"
  set +a
fi
export NODE_ID="$TARGET_HOST"
export MQTT_HOST="$MQTT_HOST"
export MQTT_FALLBACK_HOST="$MQTT_FALLBACK"
export TUYA_LIGHTS_HTTP_PORT="$HTTP_PORT"
exec 2>&1
cd "\$HOME/apps/pocket-tuya-lights" || exit 1
exec "\$PREFIX/bin/node" "\$HOME/apps/pocket-tuya-lights/pocket-tuya-lights.js"
EOF

cat > "$SV_DIR/log/run" <<'EOF'
#!/data/data/com.termux/files/usr/bin/sh
export PREFIX=/data/data/com.termux/files/usr
mkdir -p "$PREFIX/var/log/sv/pocket-tuya-lights"
exec "$PREFIX/bin/svlogd" -tt "$PREFIX/var/log/sv/pocket-tuya-lights"
EOF

chmod +x "$SV_DIR/run" "$SV_DIR/log/run"
rm -f "$SV_DIR/down"
"$PREFIX/bin/sv" up "$SV_DIR" >/dev/null 2>&1 || true
sleep 1
"$PREFIX/bin/sv" restart "$SV_DIR"
REMOTE
else
  ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" \
    "TARGET_HOST='$TARGET_HOST' MQTT_HOST='$MQTT_HOST' MQTT_FALLBACK='$MQTT_FALLBACK' HTTP_PORT='$HTTP_PORT' bash -s" <<'REMOTE'
set -euo pipefail
mkdir -p "$HOME/.config/systemd/user"
cat > "$HOME/.config/systemd/user/pocket-tuya-lights.service" <<EOF
[Unit]
Description=Pocket Cloud Tuya Local v3.3 Lights Bridge
After=network-online.target

[Service]
Type=simple
Environment=NODE_ID=$TARGET_HOST
Environment=MQTT_HOST=$MQTT_HOST
Environment=MQTT_FALLBACK_HOST=$MQTT_FALLBACK
Environment=TUYA_LIGHTS_HTTP_PORT=$HTTP_PORT
WorkingDirectory=%h/apps/pocket-tuya-lights
ExecStart=/usr/bin/env node %h/apps/pocket-tuya-lights/pocket-tuya-lights.js
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable pocket-tuya-lights.service
systemctl --user restart pocket-tuya-lights.service
REMOTE
fi

echo "Waiting for http://$TARGET_IP:$HTTP_PORT/status ..."
for _ in $(seq 1 15); do
  if curl -fsS --max-time 2 "http://$TARGET_IP:$HTTP_PORT/status" 2>/dev/null; then
    echo ""
    echo "Deployed pocket-tuya-lights successfully on $TARGET_HOST."
    exit 0
  fi
  sleep 1
done

echo "Service did not respond on http://$TARGET_IP:$HTTP_PORT/status in time." >&2
exit 1
