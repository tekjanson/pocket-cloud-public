#!/usr/bin/env bash
# deploy-riddles-diary.sh
# Builds, installs, unfreezes, grants Overlay + Accessibility + Mic permissions,
# streams cluster & *.pocket-cloud.dev config, and starts Riddle's Diary on an Android/Boox node.
#
# Usage:
#   ./scripts/deploy-riddles-diary.sh [--serial SERIAL] [--public-url URL] [--lan-url URL] [--server-url URL]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/lib/cluster-init.sh
source "$SCRIPT_DIR/lib/cluster-init.sh"
init_cluster_env "$REPO_ROOT"

SERIAL="${ADB_SERIAL:-}"
PUBLIC_URL="${RIDDLES_DIARY_PUBLIC_URL:-}"
LAN_URL="${RIDDLES_DIARY_URL:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --serial)
      SERIAL="${2:-}"
      shift 2
      ;;
    --public-url)
      PUBLIC_URL="${2:-}"
      shift 2
      ;;
    --lan-url|--server-url)
      LAN_URL="${2:-}"
      shift 2
      ;;
    -h|--help)
      sed -n '2,9p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

export PATH="$HOME/Android/Sdk/platform-tools:$PATH"

if [ -z "$SERIAL" ]; then
  USB_BOOX="$(adb devices -l 2>/dev/null | awk '/NoteAir|BOOX|Onyx/i && $2=="device" {print $1; exit}' || true)"
  if [ -n "$USB_BOOX" ]; then
    SERIAL="$USB_BOOX"
  fi
fi

if [ -z "$SERIAL" ]; then
  SERIAL="$(node -e '
    const fs = require("fs"), path = require("path"), os = require("os");
    const files = [
      path.join(process.argv[1], "inventory", "nodes.json"),
      path.join(os.homedir(), ".cluster", "inventory.json"),
    ];
    for (const f of files) {
      try {
        const inv = JSON.parse(fs.readFileSync(f, "utf8"));
        const nodes = Array.isArray(inv) ? inv : (inv.nodes || []);
        const target = nodes.find((n) => n && /boox|eink|NoteAir/i.test(`${n.id || ""} ${n.name || ""} ${n.model || ""} ${(n.roles || []).join(" ")}`));
        if (target) {
          if (target.adbSerial) { process.stdout.write(String(target.adbSerial)); break; }
          if (target.serial) { process.stdout.write(String(target.serial)); break; }
          const ip = target.lanIp || target.ip;
          if (ip) { process.stdout.write(`${ip}:5555`); break; }
        }
      } catch {}
    }
  ' "$REPO_ROOT" 2>/dev/null || true)"
fi

if [ -z "$SERIAL" ]; then
  echo "ERROR: No target ADB serial found. Pass --serial <ip:port> or set ADB_SERIAL." >&2
  exit 1
fi

# Dynamically resolve https://<handle>.pocket-cloud.dev/riddles-diary from ~/.cluster/remote-config.json
if [ -z "$PUBLIC_URL" ]; then
  PUBLIC_URL="$(node -e '
    const fs = require("fs"), path = require("path"), os = require("os");
    const cdir = path.join(os.homedir(), ".cluster");
    let handle = "", domain = "pocket-cloud.dev", rawUrl = "";
    try {
      const envRaw = fs.readFileSync(path.join(cdir, "cloudflare.env"), "utf8");
      const m = envRaw.match(/^CLOUDFLARE_DOMAIN\s*=\s*(.+)$/m);
      if (m) domain = m[1].replace(/^[\x27"]|[\x27"]$/g, "").trim() || domain;
    } catch {}
    try {
      const rc = JSON.parse(fs.readFileSync(path.join(cdir, "remote-config.json"), "utf8"));
      if (rc.url) rawUrl = String(rc.url).trim().replace(/\/+$/, "");
      if (rc.handle) handle = String(rc.handle).trim();
      if (rc.domain) domain = String(rc.domain).trim() || domain;
    } catch {}
    if (/^https?:\/\//i.test(rawUrl)) process.stdout.write(rawUrl + "/riddles-diary");
    else if (handle) process.stdout.write("https://" + handle + "." + domain + "/riddles-diary");
  ' 2>/dev/null || true)"
fi

if [ -z "$LAN_URL" ]; then
  LAN_URL="$(node -e '
    const fs = require("fs"), path = require("path"), os = require("os");
    let hostIp = "";
    try {
      const inv = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".cluster", "inventory.json"), "utf8"));
      const nodes = Array.isArray(inv) ? inv : (inv.nodes || []);
      const leader = nodes.find((n) => n && n.haLeader) || nodes.find((n) => n && n.roles && n.roles.includes("workstation"));
      if (leader && leader.ip) hostIp = leader.ip;
    } catch {}
    if (!hostIp) {
      const ifs = os.networkInterfaces();
      for (const list of Object.values(ifs)) {
        for (const a of list || []) {
          if (a.family === "IPv4" && !a.internal && /^192\.168\./.test(a.address)) {
            hostIp = a.address;
            break;
          }
        }
        if (hostIp) break;
      }
    }
    if (hostIp) process.stdout.write("http://" + hostIp + ":4300/riddles-diary");
  ' 2>/dev/null || true)"
fi

REMOTE_TOKEN="${RIDDLES_DIARY_REMOTE_TOKEN:-}"
if [ -z "$REMOTE_TOKEN" ] && [ -n "$PUBLIC_URL" ]; then
  REMOTE_TOKEN="$(node -e '
    const { execFileSync } = require("child_process");
    try {
      const out = execFileSync("./scripts/clusterctl", ["remote", "token", "--scope", "riddles-diary", "--days", "180", "--json"], { encoding: "utf8" });
      const data = JSON.parse(out);
      if (data && data.token) process.stdout.write(data.token);
    } catch {}
  ' 2>/dev/null || true)"
fi

"$REPO_ROOT/android-riddles-diary/build.sh"
APK="$REPO_ROOT/android-riddles-diary/build/RiddlesDiary.apk"

if [[ "$SERIAL" == *:* ]]; then
  adb connect "$SERIAL" >/dev/null 2>&1 || true
fi
ADB=(adb -s "$SERIAL")
"${ADB[@]}" get-state >/dev/null

echo "[deploy-riddles-diary] Installing RiddlesDiary.apk onto $SERIAL..."
"${ADB[@]}" install -r -g "$APK"

PKG="com.pocketcloud.riddlesdiary"
echo "[deploy-riddles-diary] Unfreezing & granting permissions (Onyx Boox safe)..."
"${ADB[@]}" shell "pm enable --user 0 $PKG" >/dev/null 2>&1 || true
"${ADB[@]}" shell "dumpsys deviceidle whitelist +$PKG" >/dev/null 2>&1 || true
"${ADB[@]}" shell "am set-standby-bucket $PKG active" >/dev/null 2>&1 || true
"${ADB[@]}" shell "cmd appops set $PKG SYSTEM_ALERT_WINDOW allow" >/dev/null 2>&1 || true
"${ADB[@]}" shell "cmd appops set $PKG MANAGE_EXTERNAL_STORAGE allow" >/dev/null 2>&1 || true
"${ADB[@]}" shell "cmd appops set $PKG RUN_ANY_IN_BACKGROUND allow" >/dev/null 2>&1 || true
"${ADB[@]}" shell "cmd appops set $PKG RUN_IN_BACKGROUND allow" >/dev/null 2>&1 || true
"${ADB[@]}" shell "cmd appops set $PKG WAKE_LOCK allow" >/dev/null 2>&1 || true
"${ADB[@]}" shell "cmd appops set $PKG ACCESS_RESTRICTED_SETTINGS allow" >/dev/null 2>&1 || true
"${ADB[@]}" shell "cmd appops set $PKG RECORD_AUDIO allow" >/dev/null 2>&1 || true
"${ADB[@]}" shell "pm grant $PKG android.permission.POST_NOTIFICATIONS" >/dev/null 2>&1 || true
"${ADB[@]}" shell "pm grant $PKG android.permission.READ_EXTERNAL_STORAGE" >/dev/null 2>&1 || true
"${ADB[@]}" shell "pm grant $PKG android.permission.RECORD_AUDIO" >/dev/null 2>&1 || true

echo "[deploy-riddles-diary] Enabling DiaryAccessibilityService (preserving existing services)..."
SVC_COMP="${PKG}/.DiaryAccessibilityService"
CUR_ACC="$("${ADB[@]}" shell "settings get secure enabled_accessibility_services" 2>/dev/null | tr -d '\r' || true)"
if [[ "$CUR_ACC" == *"$SVC_COMP"* ]]; then
  WITHOUT="$(printf '%s' "$CUR_ACC" | tr ':' '\n' | grep -vxF "$SVC_COMP" | paste -sd: - || true)"
  "${ADB[@]}" shell "settings put secure enabled_accessibility_services '${WITHOUT}'" >/dev/null 2>&1 || true
  sleep 1
  "${ADB[@]}" shell "settings put secure enabled_accessibility_services '${CUR_ACC}'" >/dev/null 2>&1 || true
else
  if [ -z "$CUR_ACC" ] || [ "$CUR_ACC" = "null" ]; then
    NEW_ACC="$SVC_COMP"
  else
    NEW_ACC="${CUR_ACC}:${SVC_COMP}"
  fi
  "${ADB[@]}" shell "settings put secure enabled_accessibility_services '$NEW_ACC'" >/dev/null 2>&1 || true
fi
"${ADB[@]}" shell "settings put secure accessibility_enabled 1" >/dev/null 2>&1 || true

echo "[deploy-riddles-diary] Streaming config.json via stdin (public=${PUBLIC_URL:-none}, lan=${LAN_URL:-none})..."
EXISTING_CFG="$("${ADB[@]}" shell "run-as $PKG cat files/config.json 2>/dev/null || true" | tr -d '\r' || true)"
node -e '
  const raw = [process.argv[1], process.argv[2], "http://pocket-cloud.local:8080/riddles-diary"]
    .map((s) => String(s || "").trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const serverUrls = [...new Set(raw)];
  let prev = {};
  try {
    if (process.argv[5]) prev = JSON.parse(process.argv[5]);
  } catch {}
  const merged = {
    serverUrls,
    clusterToken: process.argv[3] || "",
    remoteToken: process.argv[4] || "",
    autoTrigger: typeof prev.autoTrigger === "boolean" ? prev.autoTrigger : true,
    idleDelayMs: Number.isFinite(Number(prev.idleDelayMs)) ? Number(prev.idleDelayMs) : 850,
    revealWordDelayMs: Number.isFinite(Number(prev.revealWordDelayMs)) ? Number(prev.revealWordDelayMs) : 110,
    persona: typeof prev.persona === "string" && prev.persona.trim() ? prev.persona.trim() : "diary",
    paperTheme: typeof prev.paperTheme === "string" && prev.paperTheme.trim() ? prev.paperTheme.trim() : "parchment",
    allowFingerDraw: typeof prev.allowFingerDraw === "boolean" ? prev.allowFingerDraw : false,
    booxFastRefresh: typeof prev.booxFastRefresh === "boolean" ? prev.booxFastRefresh : true,
    booxRawDrawing: typeof prev.booxRawDrawing === "boolean" ? prev.booxRawDrawing : true
  };
  process.stdout.write(JSON.stringify(merged, null, 2) + "\n");
' "$PUBLIC_URL" "$LAN_URL" "$CLUSTER_TOKEN" "$REMOTE_TOKEN" "$EXISTING_CFG" \
  | "${ADB[@]}" shell "run-as $PKG sh -c 'mkdir -p files && cat > files/config.json && chmod 600 files/config.json'"

echo "[deploy-riddles-diary] Restarting OverlayService..."
"${ADB[@]}" shell "am stopservice -n $PKG/.OverlayService" >/dev/null 2>&1 || true
"${ADB[@]}" shell "am start-foreground-service -n $PKG/.OverlayService" >/dev/null 2>&1 \
  || "${ADB[@]}" shell "am startservice -n $PKG/.OverlayService" >/dev/null 2>&1 || true
sleep 2
"${ADB[@]}" shell "dumpsys activity services $PKG | grep -E 'ServiceRecord|isForeground'" || true
echo "[deploy-riddles-diary] Done!"
