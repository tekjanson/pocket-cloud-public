#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

TARGET_NODE=""
CONFIGURE_ALL=0
DRY_RUN=0
NO_RESTART=0
TARGET_TZ="${CLUSTER_TIMEZONE:-America/New_York}"
TARGET_TZ_COUNTRY="United States"
TARGET_COUNTRY="USA (12h)"

while [ $# -gt 0 ]; do
  case "$1" in
    --node)
      TARGET_NODE="${2:-}"
      shift 2
      ;;
    --timezone)
      TARGET_TZ="${2:-}"
      shift 2
      ;;
    --all)
      CONFIGURE_ALL=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --no-restart)
      NO_RESTART=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--node <nodeId> | --all] [--timezone <IANA_TZ>] [--dry-run] [--no-restart]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [ -z "$TARGET_NODE" ] && [ "$CONFIGURE_ALL" -eq 0 ]; then
  CONFIGURE_ALL=1
fi

TARGETS_JSON="$(node -e '
const fs = require("fs");
const os = require("os");
const path = require("path");

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

const site = readJson(path.join(os.homedir(), ".cluster", "site-config.json")) ||
             readJson(path.join(process.argv[1], ".cluster", "site-config.json")) || {};
const inv = readJson(path.join(os.homedir(), ".cluster", "nodes.json")) ||
            readJson(path.join(process.argv[1], "inventory", "nodes.json")) || { nodes: [] };

const nodes = Array.isArray(inv.nodes) ? inv.nodes : [];
const tvDown = (site.nodes && site.nodes.tvDownstairs) || null;
const tvUp = (site.nodes && site.nodes.tvUpstairs) || null;
const gameHost = (site.nodes && site.nodes.gameHost) || null;

const kodiNodes = nodes.filter((n) => {
  if (!n || !n.id) return false;
  if (tvDown || tvUp) {
    return n.id === tvDown || n.id === tvUp;
  }
  const caps = Array.isArray(n.capabilities) ? n.capabilities : [];
  return caps.includes("kodi") && n.id !== gameHost;
});

const reqNode = process.argv[2] || "";
const list = reqNode
  ? (kodiNodes.some((n) => n.id === reqNode) ? kodiNodes.filter((n) => n.id === reqNode) : [{ id: reqNode }])
  : kodiNodes;

const out = list.map((n) => {
  const isUp = n.id === tvUp || /upstairs/i.test(n.id);
  const other = isUp ? (tvDown || "") : (tvUp || "");
  return {
    nodeId: n.id,
    deviceName: isUp ? "Upstairs TV (Pocket Cloud)" : "Downstairs TV (Pocket Cloud)",
    roomId: isUp ? "bedroom" : "sitting_room",
    otherTvId: other && other !== n.id ? other : "",
  };
});
console.log(JSON.stringify(out));
' "$REPO_ROOT" "$TARGET_NODE")"

COUNT="$(node -e 'console.log(JSON.parse(process.argv[1]).length)' "$TARGETS_JSON")"
if [ "$COUNT" -eq 0 ]; then
  echo "ERROR: No Kodi Pi targets found in cluster inventory." >&2
  exit 1
fi

ADDON_TAR_B64="$(tar -czf - --exclude='__pycache__' --exclude='*.pyc' -C "$REPO_ROOT/kodi" plugin.video.pocketcloud | base64 -w0)"
APPLY_PY_B64="$(base64 -w0 "$REPO_ROOT/scripts/kodi-apply-config.py")"
MOONLIGHT_SH_B64="$(base64 -w0 "$REPO_ROOT/scripts/pocket-moonlight.sh")"

CONFIGURED=0
OFFLINE=0
FAILED=0

for i in $(seq 0 $((COUNT - 1))); do
  NODE_ID="$(node -e 'console.log(JSON.parse(process.argv[1])[Number(process.argv[2])].nodeId)' "$TARGETS_JSON" "$i")"
  DEVICE_NAME="$(node -e 'console.log(JSON.parse(process.argv[1])[Number(process.argv[2])].deviceName)' "$TARGETS_JSON" "$i")"
  ROOM_ID="$(node -e 'console.log(JSON.parse(process.argv[1])[Number(process.argv[2])].roomId)' "$TARGETS_JSON" "$i")"
  OTHER_TV_ID="$(node -e 'console.log(JSON.parse(process.argv[1])[Number(process.argv[2])].otherTvId)' "$TARGETS_JSON" "$i")"

  echo "=== [$NODE_ID] Checking connectivity ==="
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "  [dry-run] Would deploy plugin.video.pocketcloud and configure Kodi (deviceName='$DEVICE_NAME', roomId='$ROOM_ID', otherTvId='$OTHER_TV_ID', webPort=8081, tz='$TARGET_TZ')"
    continue
  fi

  if ! "$REPO_ROOT/scripts/clusterctl" exec "$NODE_ID" 'echo KODI_NODE_OK' 2>/dev/null | grep -q 'KODI_NODE_OK'; then
    echo "  [warn] Node '$NODE_ID' is currently offline/unreachable; skipping."
    OFFLINE=$((OFFLINE + 1))
    continue
  fi

  HDMI_GAME_ACTIVE=0
  if "$REPO_ROOT/scripts/clusterctl" exec "$NODE_ID" 'pgrep -x "(blink-breaker-pi|chrono-spark-pi|arena-forge-pi|arena-forge-3d-pi|moonlight|moonlight-qt)" >/dev/null 2>&1 && echo HDMI_BUSY || echo HDMI_FREE' 2>/dev/null | grep -q 'HDMI_BUSY'; then
    HDMI_GAME_ACTIVE=1
  fi

  echo "  [1/5] Stopping Kodi cleanly so guisettings.xml and Addons DB are unlocked..."
  if [ "$NO_RESTART" -eq 0 ] && [ "$HDMI_GAME_ACTIVE" -eq 0 ]; then
    "$REPO_ROOT/scripts/clusterctl" exec "$NODE_ID" '
      for p in kodi.bin_v7 kodi.bin kodi kodi-standalone; do pkill -TERM -x "$p" 2>/dev/null || true; done
      for s in 1 2 3 4 5 6 7 8; do
        pgrep -x "(kodi\.bin_v7|kodi\.bin|kodi)" >/dev/null || break
        sleep 1
      done
      for p in kodi.bin_v7 kodi.bin kodi; do pkill -KILL -x "$p" 2>/dev/null || true; done
    ' >/dev/null
  elif [ "$HDMI_GAME_ACTIVE" -eq 1 ]; then
    echo "  [1/5] Skipping Kodi stop/restart — bare-metal game/stream active on HDMI"
  else
    echo "  [1/5] --no-restart: leaving display/HDMI untouched (checking Kodi not active)..."
  fi

  echo "  [2/5] Installing Pocket Cloud Kodi addon & Moonlight supervisor (~/.cluster/pocket-moonlight.sh)..."
  "$REPO_ROOT/scripts/clusterctl" exec "$NODE_ID" "
    set -e
    KODI_REAL=\$(readlink -f \"\$HOME/.kodi\")
    mkdir -p \"\$KODI_REAL/addons\" \"\$HOME/.cluster\"
    rm -rf \"\$KODI_REAL/addons/plugin.video.pocketcloud\"
    echo '$ADDON_TAR_B64' | base64 -d | tar -xzf - -C \"\$KODI_REAL/addons\"
    echo '$MOONLIGHT_SH_B64' | base64 -d > \"\$HOME/.cluster/pocket-moonlight.sh\"
    chmod +x \"\$HOME/.cluster/pocket-moonlight.sh\"
    if [ -d /opt/retropie/supplementary/moonlight ] && [ -f \"\$HOME/.cluster/node.env\" ]; then
      if grep -q '^NODE_CAPABILITIES=' \"\$HOME/.cluster/node.env\"; then
        if ! grep -q '^NODE_CAPABILITIES=.*moonlight' \"\$HOME/.cluster/node.env\"; then
          sed -i 's/^NODE_CAPABILITIES=\\(.*\\)$/NODE_CAPABILITIES=\\1,moonlight/' \"\$HOME/.cluster/node.env\"
        fi
      else
        echo 'NODE_CAPABILITIES=kodi,tv,hdmi,moonlight' >> \"\$HOME/.cluster/node.env\"
      fi
    fi
  " >/dev/null

  echo "  [3/5] Enforcing OS timezone ($TARGET_TZ) + NTP and applying Kodi settings, favourites, sources, and Addons DB..."
  "$REPO_ROOT/scripts/clusterctl" exec "$NODE_ID" "
    set -e
    CUR_TZ=\$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo unknown)
    if [ \"\$CUR_TZ\" != '$TARGET_TZ' ]; then
      if command -v timedatectl >/dev/null 2>&1 && sudo -n timedatectl set-timezone '$TARGET_TZ' 2>/dev/null; then
        true
      elif [ -e '/usr/share/zoneinfo/$TARGET_TZ' ]; then
        sudo -n ln -snf '/usr/share/zoneinfo/$TARGET_TZ' /etc/localtime
        printf '%s\n' '$TARGET_TZ' | sudo -n tee /etc/timezone >/dev/null
      else
        echo \"ERROR: Cannot set OS timezone to '$TARGET_TZ'\" >&2
        exit 1
      fi
    fi
    if command -v timedatectl >/dev/null 2>&1; then
      sudo -n timedatectl set-ntp true 2>/dev/null || true
    fi
    if command -v fake-hwclock >/dev/null 2>&1; then
      sudo -n fake-hwclock save 2>/dev/null || true
    fi
    OS_TZ=\$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo unknown)
    echo \"OS_TIMEZONE=\$OS_TZ OS_DATE=\$(date)\"
    echo '$APPLY_PY_B64' | base64 -d > /tmp/kodi-apply-config.py
    python3 /tmp/kodi-apply-config.py \
      --kodi-dir \"\$HOME/.kodi\" \
      --node-id '$NODE_ID' \
      --device-name '$DEVICE_NAME' \
      --room-id '$ROOM_ID' \
      --other-tv-id '$OTHER_TV_ID' \
      --web-port 8081 \
      --cluster-url 'http://127.0.0.1:8080' \
      --fallback-url 'http://pocket-cloud.local:8080' \
      --timezone '$TARGET_TZ' \
      --timezone-country '$TARGET_TZ_COUNTRY' \
      --country '$TARGET_COUNTRY'
    rm -f /tmp/kodi-apply-config.py
  "

  if [ "$NO_RESTART" -eq 0 ] && [ "$HDMI_GAME_ACTIVE" -eq 0 ]; then
    echo "  [4/5] Starting kodi-standalone and waiting for JSON-RPC (:9090 & HTTP :8081)..."
    "$REPO_ROOT/scripts/clusterctl" exec "$NODE_ID" "
      set -e
      if pgrep -x '(blink-breaker-pi|chrono-spark-pi|arena-forge-pi|arena-forge-3d-pi|moonlight|moonlight-qt)' >/dev/null 2>&1; then
        echo 'Skipping Kodi restart — bare-metal game/stream active on HDMI'
        exit 0
      fi
      command -v vcgencmd >/dev/null 2>&1 && vcgencmd display_power 1 >/dev/null 2>&1 || true
      setsid nohup kodi-standalone </dev/null >/tmp/kodi-configure.log 2>&1 &
      for s in \$(seq 1 20); do
        if python3 -c 'import socket; s=socket.create_connection((\"127.0.0.1\",9090),1); s.close()' 2>/dev/null; then
          break
        fi
        sleep 1
      done
      sleep 2
      TARGET_TZ='$TARGET_TZ' TARGET_TZ_COUNTRY='$TARGET_TZ_COUNTRY' python3 -c '
import json, os, socket, sys, urllib.request
s = socket.create_connection((\"127.0.0.1\", 9090), 3)
s.sendall((json.dumps({\"jsonrpc\": \"2.0\", \"id\": 1, \"method\": \"JSONRPC.Ping\"}) + \"\\n\").encode())
print(\"TCP_RPC:\", s.recv(1024).decode().strip())
s.close()

def rpc_http(method, params=None):
    req = urllib.request.Request(
        \"http://127.0.0.1:8081/jsonrpc\",
        data=json.dumps({\"jsonrpc\": \"2.0\", \"id\": 1, \"method\": method, \"params\": params or {}}).encode(),
        headers={\"Content-Type\": \"application/json\"},
    )
    return json.loads(urllib.request.urlopen(req, timeout=4).read().decode())

print(\"HTTP_PING:\", rpc_http(\"JSONRPC.Ping\").get(\"result\"))
print(\"ADDON_POCKETCLOUD:\", rpc_http(\"Addons.GetAddonDetails\", {\"addonid\": \"plugin.video.pocketcloud\", \"properties\": [\"enabled\", \"version\"]}).get(\"result\", {}).get(\"addon\"))
print(\"ADDON_INPUTSTREAM:\", rpc_http(\"Addons.GetAddonDetails\", {\"addonid\": \"inputstream.adaptive\", \"properties\": [\"enabled\", \"version\"]}).get(\"result\", {}).get(\"addon\"))
expected_tz = os.environ[\"TARGET_TZ\"]
expected_country = os.environ[\"TARGET_TZ_COUNTRY\"]
tz_val = (rpc_http(\"Settings.GetSettingValue\", {\"setting\": \"locale.timezone\"}).get(\"result\") or {}).get(\"value\")
tz_country = (rpc_http(\"Settings.GetSettingValue\", {\"setting\": \"locale.timezonecountry\"}).get(\"result\") or {}).get(\"value\")
labels = rpc_http(\"XBMC.GetInfoLabels\", {\"labels\": [\"System.Time\", \"System.Date\"]}).get(\"result\") or {}
print(\"KODI_TZ:\", tz_country, tz_val, \"KODI_CLOCK:\", labels.get(\"System.Date\"), labels.get(\"System.Time\"))
if tz_val != expected_tz or tz_country != expected_country:
    print(\"ERROR: Kodi timezone mismatch: got\", tz_country, tz_val, \"expected\", expected_country, expected_tz, file=sys.stderr)
    sys.exit(1)
'
    "
  elif [ "$HDMI_GAME_ACTIVE" -eq 1 ]; then
    echo "  [4/5] Skipping Kodi restart — bare-metal game/stream active on HDMI"
  fi

  if [ "$NO_RESTART" -eq 0 ] && [ "$HDMI_GAME_ACTIVE" -eq 0 ]; then
    echo "  [5/5] Verifying live Kodi JSON-RPC Files.GetDirectory across all routes on '$NODE_ID'..."
    if "$REPO_ROOT/scripts/clusterctl" exec "$NODE_ID" '
      python3 -c "
import json, sys, urllib.request

routes = [
    (\"root\", \"plugin://plugin.video.pocketcloud/\", \"files\"),
    (\"discs\", \"plugin://plugin.video.pocketcloud/?mode=discs\", \"video\"),
    (\"streaming\", \"plugin://plugin.video.pocketcloud/?mode=streaming\", \"video\"),
    (\"music\", \"plugin://plugin.video.pocketcloud/?mode=music\", \"music\"),
    (\"games\", \"plugin://plugin.video.pocketcloud/?mode=games\", \"files\"),
    (\"home\", \"plugin://plugin.video.pocketcloud/?mode=home\", \"files\"),
    (\"handoff\", \"plugin://plugin.video.pocketcloud/?mode=handoff\", \"files\"),
    (\"content_game\", \"plugin://plugin.video.pocketcloud/?content_type=game\", \"files\"),
    (\"content_audio\", \"plugin://plugin.video.pocketcloud/?content_type=audio\", \"music\"),
]

failures = []
for name, directory, media in routes:
    req = urllib.request.Request(
        \"http://127.0.0.1:8081/jsonrpc\",
        data=json.dumps({
            \"jsonrpc\": \"2.0\",
            \"id\": 1,
            \"method\": \"Files.GetDirectory\",
            \"params\": {\"directory\": directory, \"media\": media},
        }).encode(),
        headers={\"Content-Type\": \"application/json\"},
    )
    resp = json.loads(urllib.request.urlopen(req, timeout=25).read().decode())
    files = (resp.get(\"result\") or {}).get(\"files\")
    if not isinstance(files, list) or len(files) == 0:
        failures.append((name, resp))
    else:
        print(\"KODI_ROUTE_OK\", name, \"items=\" + str(len(files)))

if failures:
    print(\"KODI_ROUTE_FAILURES:\", json.dumps(failures), file=sys.stderr)
    sys.exit(1)
" && python -c "
import sys
sys.path.insert(0, \"/home/pi/.kodi/addons/plugin.video.pocketcloud\")
from lib.api import PocketCloudClient
c = PocketCloudClient()
h = c.get_cluster_health()
d = c.get_disc_state()
m = c.get_media_overview()
s = c.get_sound_presets()
g = c.get_game_systems()
print(\"PY2_SMOKE_OK\", \"node=\" + c.node_id, \"room=\" + c.room_id, \"agent=\" + str(h.get(\"status\")), \"disc=\" + str((d.get(\"disc\") or {}).get(\"label\")), \"services=\" + str(len(m.get(\"services\") or [])), \"presets=\" + str(len(s.get(\"presets\") or [])), \"systems=\" + str(len(g.get(\"systems\") or [])))
"
    '; then
      CONFIGURED=$((CONFIGURED + 1))
    else
      FAILED=$((FAILED + 1))
    fi
  else
    echo "  [5/5] --no-restart: verifying Python 2.7 lib.api & Moonlight probe without waking HDMI..."
    if "$REPO_ROOT/scripts/clusterctl" exec "$NODE_ID" '
      python -c "
import sys
sys.path.insert(0, \"/home/pi/.kodi/addons/plugin.video.pocketcloud\")
from lib.api import PocketCloudClient
c = PocketCloudClient()
h = c.get_cluster_health()
d = c.get_disc_state()
m = c.get_media_overview()
s = c.get_sound_presets()
g = c.get_game_systems()
print(\"PY2_SMOKE_OK\", \"node=\" + c.node_id, \"room=\" + c.room_id, \"agent=\" + str(h.get(\"status\")), \"disc=\" + str((d.get(\"disc\") or {}).get(\"label\")), \"services=\" + str(len(m.get(\"services\") or [])), \"presets=\" + str(len(s.get(\"presets\") or [])), \"systems=\" + str(len(g.get(\"systems\") or [])))
"
    '; then
      CONFIGURED=$((CONFIGURED + 1))
    else
      FAILED=$((FAILED + 1))
    fi
  fi
done

echo ""
echo "Summary: configured=$CONFIGURED offline=$OFFLINE failed=$FAILED"
if [ "$FAILED" -gt 0 ]; then
  exit 1
fi
if [ -n "$TARGET_NODE" ] && [ "$CONFIGURED" -eq 0 ] && [ "$DRY_RUN" -eq 0 ]; then
  echo "ERROR: Requested node '$TARGET_NODE' could not be configured (offline)." >&2
  exit 1
fi
