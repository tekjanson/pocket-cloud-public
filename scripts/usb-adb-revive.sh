#!/usr/bin/env bash
# usb-adb-revive.sh
# Detect USB-attached Android cluster phones whose Termux runsvdir/cluster-agent
# was killed (e.g. by Android LMKD) and revive them automatically over USB ADB.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
INVENTORY_PATH="$REPO_ROOT/inventory/nodes.json"

TARGET_NODE=""
DRY_RUN=0
JSON_OUT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --node)
      TARGET_NODE="${2:-}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --json)
      JSON_OUT=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--node <id>] [--dry-run] [--json]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

ADB_BIN="$(command -v adb || true)"
if [ -z "$ADB_BIN" ] && [ -x "$HOME/Android/Sdk/platform-tools/adb" ]; then
  ADB_BIN="$HOME/Android/Sdk/platform-tools/adb"
fi
if [ -z "$ADB_BIN" ] || [ ! -x "$ADB_BIN" ]; then
  if [ "$JSON_OUT" -eq 1 ]; then
    echo '{"ok":true,"skipped":true,"reason":"adb binary not found","results":[]}'
  else
    echo "[usb-adb-revive] adb binary not found; skipping."
  fi
  exit 0
fi

if [ ! -f "$INVENTORY_PATH" ]; then
  if [ "$JSON_OUT" -eq 1 ]; then
    echo '{"ok":true,"skipped":true,"reason":"inventory/nodes.json missing","results":[]}'
  else
    echo "[usb-adb-revive] inventory/nodes.json not found; skipping."
  fi
  exit 0
fi

mapfile -t USB_SERIALS < <("$ADB_BIN" devices 2>/dev/null | awk 'NR>1 && $2=="device" && $1 !~ /:/ {print $1}')

if [ "${#USB_SERIALS[@]}" -eq 0 ]; then
  if [ "$JSON_OUT" -eq 1 ]; then
    echo '{"ok":true,"attachedCount":0,"results":[]}'
  else
    echo "[usb-adb-revive] No USB ADB devices attached."
  fi
  exit 0
fi

SERIAL_NODE_PAIRS=()
for s in "${USB_SERIALS[@]}"; do
  [ -n "$s" ] || continue
  nid="$("$ADB_BIN" -s "$s" shell 'run-as com.termux /data/data/com.termux/files/usr/bin/sh -c "sed -n \"s/^NODE_ID=//p\" /data/data/com.termux/files/home/.cluster/node.env 2>/dev/null | head -n1"' 2>/dev/null | tr -d '\r\n' || true)"
  SERIAL_NODE_PAIRS+=("${s}=${nid}")
done

MATCHED_JSON="$(INV="$INVENTORY_PATH" TARGET="$TARGET_NODE" PAIRS="$(printf '%s\n' "${SERIAL_NODE_PAIRS[@]}")" node -e '
const fs = require("fs");
const inv = JSON.parse(fs.readFileSync(process.env.INV, "utf8"));
const target = process.env.TARGET || "";
const attached = new Map();
for (const line of String(process.env.PAIRS || "").split(/\r?\n/)) {
  const eq = line.indexOf("=");
  if (eq <= 0) continue;
  attached.set(line.slice(0, eq), line.slice(eq + 1).trim());
}
const out = [];
for (const [serial, detectedId] of attached.entries()) {
  const n = (inv.nodes || []).find((x) => {
    if (!x || (x.platform && x.platform !== "android")) return false;
    return (x.serial && x.serial === serial) || (detectedId && x.id === detectedId);
  });
  if (!n) continue;
  if (target && n.id !== target) continue;
  out.push({
    id: n.id,
    serial,
    lanIp: n.lanIp || "",
    tailscaleIp: n.tailscaleIp || "",
    agentPort: Number(n.agentPort || 8080),
  });
}
console.log(JSON.stringify(out));
')"

probe_health() {
  local ip="$1"
  local port="$2"
  [ -n "$ip" ] || return 1
  curl -sf --max-time 2 "http://${ip}:${port}/health" >/dev/null 2>&1 && return 0
  curl -sf --max-time 2 "http://${ip}:${port}/health" >/dev/null 2>&1 && return 0
  return 1
}

RESULTS_TMP="$(mktemp)"
trap 'rm -f "$RESULTS_TMP"' EXIT

while IFS= read -r row; do
  [ -n "$row" ] || continue
  NODE_ID="$(printf '%s' "$row" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(d.id)')"
  SERIAL="$(printf '%s' "$row" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(d.serial)')"
  LAN_IP="$(printf '%s' "$row" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(d.lanIp)')"
  TS_IP="$(printf '%s' "$row" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(d.tailscaleIp)')"
  PORT="$(printf '%s' "$row" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(d.agentPort)')"

  if probe_health "$LAN_IP" "$PORT" || probe_health "$TS_IP" "$PORT"; then
    if [ "$JSON_OUT" -eq 0 ]; then
      echo "[usb-adb-revive] ${NODE_ID} (${SERIAL}): online"
    fi
    printf '{"nodeId":"%s","serial":"%s","status":"online","recovered":false}\n' "$NODE_ID" "$SERIAL" >> "$RESULTS_TMP"
    continue
  fi

  RUNSVDIR_UP=0
  if "$ADB_BIN" -s "$SERIAL" shell 'ps -A | grep -q "runsvdir.*var/service"' >/dev/null 2>&1; then
    RUNSVDIR_UP=1
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    ACTION_MODE="boot_script"
    [ "$RUNSVDIR_UP" -eq 1 ] && ACTION_MODE="sv_up"
    if [ "$JSON_OUT" -eq 0 ]; then
      echo "[usb-adb-revive] ${NODE_ID} (${SERIAL}): unreachable (dry-run would run ${ACTION_MODE})"
    fi
    printf '{"nodeId":"%s","serial":"%s","status":"unreachable","dryRun":true,"action":"%s","recovered":false}\n' "$NODE_ID" "$SERIAL" "$ACTION_MODE" >> "$RESULTS_TMP"
    continue
  fi

  if [ "$JSON_OUT" -eq 0 ]; then
    echo "[usb-adb-revive] ${NODE_ID} (${SERIAL}): unreachable (runsvdir=${RUNSVDIR_UP}); reviving via USB ADB..."
  fi

  "$ADB_BIN" -s "$SERIAL" shell 'am start -n com.termux/.app.TermuxActivity >/dev/null 2>&1 || true' >/dev/null 2>&1 || true
  sleep 1

  if [ "$RUNSVDIR_UP" -eq 1 ]; then
    "$ADB_BIN" -s "$SERIAL" shell 'run-as com.termux /data/data/com.termux/files/usr/bin/sh -c "export PREFIX=/data/data/com.termux/files/usr PATH=/data/data/com.termux/files/usr/bin:\$PATH SVDIR=/data/data/com.termux/files/usr/var/service; sv up \$SVDIR/sshd \$SVDIR/mdns-responder \$SVDIR/cluster-agent \$SVDIR/cluster-watchdog >/dev/null 2>&1 || true"' >/dev/null 2>&1 || true
    ACTION_MODE="sv_up"
  else
    "$ADB_BIN" -s "$SERIAL" shell 'run-as com.termux /data/data/com.termux/files/usr/bin/sh -c "nohup /data/data/com.termux/files/home/.termux/boot/00-server-boot.sh >/dev/null 2>&1 </dev/null &"' >/dev/null 2>&1 || true
    ACTION_MODE="boot_script"
  fi

  RECOVERED=false
  for _ in 1 2 3 4 5; do
    sleep 2
    if probe_health "$LAN_IP" "$PORT" || probe_health "$TS_IP" "$PORT"; then
      RECOVERED=true
      break
    fi
  done

  if [ "$JSON_OUT" -eq 0 ]; then
    echo "[usb-adb-revive] ${NODE_ID} (${SERIAL}): action=${ACTION_MODE} recovered=${RECOVERED}"
  fi
  printf '{"nodeId":"%s","serial":"%s","status":"%s","action":"%s","recovered":%s}\n' \
    "$NODE_ID" "$SERIAL" "$( [ "$RECOVERED" = "true" ] && echo "recovered" || echo "unreachable" )" "$ACTION_MODE" "$RECOVERED" >> "$RESULTS_TMP"
done < <(printf '%s' "$MATCHED_JSON" | node -e 'const arr=JSON.parse(require("fs").readFileSync(0,"utf8"));for(const x of arr)console.log(JSON.stringify(x));')

if [ "$JSON_OUT" -eq 1 ]; then
  RESULTS_FILE="$RESULTS_TMP" node -e '
  const fs = require("fs");
  const lines = fs.readFileSync(process.env.RESULTS_FILE, "utf8").split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
  console.log(JSON.stringify({ ok: true, results: lines }, null, 2));
  '
fi
