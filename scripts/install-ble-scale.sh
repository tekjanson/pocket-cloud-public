#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLUSTER_DIR="$HOME/.cluster"
CONFIG_FILE="$CLUSTER_DIR/ble-scale.json"
LOG_DIR="$CLUSTER_DIR/logs"
SYSTEMD_USER_DIR="$HOME/.config/systemd/user"
SERVICE_NAME="pocket-cloud-scale.service"
SERVICE_PATH="$SYSTEMD_USER_DIR/$SERVICE_NAME"

mkdir -p "$CLUSTER_DIR" "$LOG_DIR" "$SYSTEMD_USER_DIR"

python3 - "$CONFIG_FILE" <<'PY'
import json
import sys
from pathlib import Path

cfg_path = Path(sys.argv[1])
defaults = {
    "mac": "${BLE_SCALE_MAC:-}",
    "name": "SWAN",
    "deviceId": "istar_swan_scale",
    "friendlyName": "iStar Smart Scale",
    "mqttHosts": ["${MQTT_HOST:-127.0.0.1}"],
    "mqttPort": 1883,
    "userProfile": {
        "sex": "male",
        "age": 35,
        "heightCm": 178,
        "unit": "lb",
    },
    "waymarkSheetId": None,
    "waymarkCalorieSheetId": None,
    "waymarkOAuthTokenPath": str(Path.home() / ".config/gcloud/waymark-oauth-token.json"),
    "calorieSync": {
        "enabled": True,
        "baselineLb": 180.0,
        "maxDeltaLb": 25.0,
        "minLb": 140.0,
        "maxLb": 230.0,
        "dedupeMinutes": 5,
        "lastSyncedAt": None,
        "lastSyncedLb": None,
    },
}
if cfg_path.exists():
    try:
        existing = json.loads(cfg_path.read_text(encoding="utf-8"))
        if isinstance(existing, dict):
            for k, v in existing.items():
                if k in ("userProfile", "calorieSync") and isinstance(v, dict):
                    defaults[k].update(v)
                elif v is not None:
                    defaults[k] = v
    except Exception:
        pass
cfg_path.write_text(json.dumps(defaults, indent=2) + "\n", encoding="utf-8")
print(f"Wrote {cfg_path}")
PY

cat > "$SERVICE_PATH" <<EOF
[Unit]
Description=Pocket Cloud BLE Scale Bridge (iStar SWAN)
After=network-online.target bluetooth.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$ROOT_DIR
ExecStart=/usr/bin/env python3 -u $ROOT_DIR/scripts/ble-scale-bridge.py --config $CONFIG_FILE
Restart=always
RestartSec=5
StandardOutput=append:$LOG_DIR/ble-scale.log
StandardError=append:$LOG_DIR/ble-scale.log

[Install]
WantedBy=default.target
EOF

chmod +x "$ROOT_DIR/scripts/ble-scale-bridge.py"
systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME"
systemctl --user restart "$SERVICE_NAME"
systemctl --user status "$SERVICE_NAME" --no-pager -n 15
