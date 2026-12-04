#!/usr/bin/env bash
# preflight-device.sh
# Read-only pre-onboarding inspection of a USB-connected Android device via ADB.
# Reports hardware/OS readiness, installed packages, warnings, suggested node ID,
# and exact onboarding command.
#
# Usage:
#   ./scripts/preflight-device.sh [--serial SERIAL] [--json]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

SERIAL="${ADB_SERIAL:-}"
JSON_OUT=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --serial)
      SERIAL="${2:-}"
      shift 2
      ;;
    --json)
      JSON_OUT=1
      shift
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

if [ -z "$SERIAL" ]; then
  mapfile -t SERIALS < <(adb devices | awk 'NR>1 && $2=="device" {print $1}')
  if [ "${#SERIALS[@]}" -eq 0 ]; then
    if [ "$JSON_OUT" -eq 1 ]; then
      echo '{"ok":false,"error":"No authorized ADB devices connected"}'
    else
      echo "ERROR: No authorized ADB devices connected." >&2
    fi
    exit 1
  elif [ "${#SERIALS[@]}" -gt 1 ]; then
    if [ "$JSON_OUT" -eq 1 ]; then
      node -e 'console.log(JSON.stringify({ok:false,error:"Multiple ADB devices connected",serials:process.argv.slice(1)}))' "${SERIALS[@]}"
    else
      echo "ERROR: Multiple ADB devices connected (${SERIALS[*]}). Pass --serial <SERIAL>." >&2
    fi
    exit 1
  fi
  SERIAL="${SERIALS[0]}"
fi

ADB=(adb -s "$SERIAL")
"${ADB[@]}" get-state >/dev/null

RAW_INFO="$("${ADB[@]}" shell '
echo "MODEL=$(getprop ro.product.model)"
echo "MARKETNAME=$(getprop ro.product.marketname 2>/dev/null || true)"
echo "MANUFACTURER=$(getprop ro.product.manufacturer)"
echo "PRODUCT=$(getprop ro.product.name)"
echo "ANDROID_REL=$(getprop ro.build.version.release)"
echo "SDK=$(getprop ro.build.version.sdk)"
echo "ABI=$(getprop ro.product.cpu.abi)"
echo "MIUI_VER=$(getprop ro.miui.ui.version.name 2>/dev/null || true)"
echo "LOCK_RAW=$(locksettings get-disabled 2>/dev/null | head -n 1 || echo error)"
echo "LOCK_CRED=$(dumpsys lock_settings 2>/dev/null | awk "/CredentialType:/{print \$2; exit}" || echo unknown)"
echo "ACCOUNTS=$(dumpsys account 2>/dev/null | grep -E "^[[:space:]]*Account \{" | wc -l | tr -d " \r\n")"
echo "LAN_IP=$(ip -4 addr show wlan0 2>/dev/null | awk "/inet /{print \$2; exit}" | cut -d/ -f1 || true)"
echo "TS_IP=$(ip -4 addr show 2>/dev/null | awk "/inet 100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./ && \$2 !~ /^100\.115\.92\./{print \$2; exit}" | cut -d/ -f1 || true)"
echo "BT_ENABLED=$(dumpsys bluetooth_manager 2>/dev/null | awk "/enabled:/{print \$2; exit}" || echo unknown)"
echo "DISK_AVAIL_KB=$(df -k /data 2>/dev/null | tail -n 1 | awk "{print \$4}" || echo 0)"
echo "MEM_TOTAL_KB=$(awk "/MemTotal:/{print \$2}" /proc/meminfo 2>/dev/null || echo 0)"
echo "VERIFY_ADB=$(settings get global verifier_verify_adb_installs 2>/dev/null || echo null)"
echo "PLAY_PROTECT=$(settings get global package_verifier_user_consent 2>/dev/null || echo null)"
for pkg in com.termux com.termux.boot com.termux.api com.tailscale.ipn com.cluster.bridge; do
  if pm list packages "$pkg" 2>/dev/null | grep -q "^package:${pkg}$"; then
    VER="$(dumpsys package "$pkg" 2>/dev/null | awk -F= "/versionName=/{print \$2; exit}")"
    INST="$(dumpsys package "$pkg" 2>/dev/null | awk -F= "/installerPackageName=/{print \$2; exit}")"
    DBG="$(dumpsys package "$pkg" 2>/dev/null | grep -c "DEBUGGABLE" || true)"
    echo "PKG_${pkg}=installed|${VER}|${INST}|${DBG}"
  else
    echo "PKG_${pkg}=missing|||"
  fi
done
' | tr -d '\r')"

REPORT_JSON="$(node -e '
  const fs = require("fs");
  const path = require("path");
  const serial = process.argv[1];
  const raw = process.argv[2];
  const invPath = process.argv[3];

  const kv = {};
  for (const line of raw.split(/\n/)) {
    const idx = line.indexOf("=");
    if (idx > 0) kv[line.slice(0, idx)] = line.slice(idx + 1).trim();
  }

  const existingIds = new Set();
  if (fs.existsSync(invPath)) {
    try {
      const inv = JSON.parse(fs.readFileSync(invPath, "utf8"));
      for (const n of inv.nodes || []) existingIds.add(String(n.id).toLowerCase());
    } catch {}
  }

  const model = kv.MODEL || "Android";
  const baseName = /^[0-9]/.test(model) && kv.MARKETNAME ? kv.MARKETNAME : model;
  const slug = baseName.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 7) || "node";
  let suggestedNodeId = `android-${slug}`;
  if (existingIds.has(suggestedNodeId.toLowerCase())) {
    let idx = 2;
    while (existingIds.has(`${suggestedNodeId}-${idx}`.toLowerCase())) idx += 1;
    suggestedNodeId = `${suggestedNodeId}-${idx}`;
  }

  const parsePkg = (key) => {
    const parts = (kv[`PKG_${key}`] || "missing|||").split("|");
    return {
      installed: parts[0] === "installed",
      version: parts[1] || null,
      installer: parts[2] || null,
      debuggable: Number(parts[3] || 0) > 0
    };
  };

  const pkgs = {
    "com.termux": parsePkg("com.termux"),
    "com.termux.boot": parsePkg("com.termux.boot"),
    "com.termux.api": parsePkg("com.termux.api"),
    "com.tailscale.ipn": parsePkg("com.tailscale.ipn"),
    "com.cluster.bridge": parsePkg("com.cluster.bridge")
  };

  const screenLockDisabled = kv.LOCK_RAW === "true" || kv.LOCK_CRED === "NONE";
  const accountCount = parseInt(kv.ACCOUNTS || "0", 10) || 0;
  const freeStorageMB = Math.round((parseInt(kv.DISK_AVAIL_KB || "0", 10) || 0) / 1024);
  const totalRamMB = Math.round((parseInt(kv.MEM_TOTAL_KB || "0", 10) || 0) / 1024);
  const btEnabled = kv.BT_ENABLED === "true";

  const warnings = [];
  if (!screenLockDisabled) {
    warnings.push("Screen lock appears enabled; set Settings -> Security -> Screen lock to None/Swipe for unattended reboot recovery.");
  }
  if (!btEnabled) {
    warnings.push("Bluetooth is OFF; enable Bluetooth for secondary mesh networking.");
  }
  if (!kv.LAN_IP) {
    warnings.push("No Wi-Fi IPv4 detected on wlan0; connect the phone to cluster Wi-Fi.");
  }
  if (freeStorageMB > 0 && freeStorageMB < 2048) {
    warnings.push(`Low free storage (${freeStorageMB} MB). At least 2048 MB recommended.`);
  }
  if (pkgs["com.termux"].installed && (!pkgs["com.termux"].debuggable || pkgs["com.termux"].installer === "com.android.vending")) {
    warnings.push("Play Store / non-debuggable Termux detected; 01-adb-prep-device.sh will replace it with GitHub debug build.");
  }
  if (kv.VERIFY_ADB !== "0") {
    warnings.push("Ensure Developer options -> Verify apps over USB is OFF so Play Protect does not block APK installs.");
  }
  if (accountCount > 0) {
    warnings.push(`Device has ${accountCount} signed-in account(s); sign out of personal Google/Xiaomi accounts in Settings -> Passwords & accounts so personal data cannot re-sync and --device-owner is eligible.`);
  }
  if (kv.PLAY_PROTECT === "1") {
    warnings.push("Google Play Protect scanning is ON; disable Play Store -> Play Protect -> Settings -> '\''Scan apps with Play Protect'\'' on dedicated cluster phones so silent self-signed OTA updates are not blocked.");
  }
  if (kv.MIUI_VER) {
    warnings.push(`Xiaomi MIUI/HyperOS (${kv.MIUI_VER}) detected: enable Developer options -> '\''Install via USB'\'' and '\''USB debugging (Security settings)'\'' while Xiaomi account is signed in (before removing accounts for --device-owner).`);
  }

  const doFlag = accountCount === 0 ? " --device-owner" : "";
  const recommendedCommand = `./scripts/onboard-node.sh ${suggestedNodeId} --serial ${serial} --role worker,web --enable-accessibility${doFlag}`;

  console.log(JSON.stringify({
    ok: true,
    serial,
    model,
    marketName: kv.MARKETNAME || null,
    manufacturer: kv.MANUFACTURER || "",
    product: kv.PRODUCT || "",
    androidRelease: kv.ANDROID_REL || "",
    sdk: parseInt(kv.SDK || "0", 10) || 0,
    abi: kv.ABI || "",
    miuiVersion: kv.MIUI_VER || null,
    totalRamMB,
    freeStorageMB,
    lanIp: kv.LAN_IP || null,
    tailscaleIp: kv.TS_IP || null,
    bluetoothEnabled: btEnabled,
    screenLockDisabled,
    lockCredentialType: kv.LOCK_CRED || null,
    playProtectEnabled: kv.PLAY_PROTECT === "1",
    accountCount,
    deviceOwnerEligible: accountCount === 0,
    packages: pkgs,
    suggestedNodeId,
    warnings,
    recommendedCommand
  }, null, 2));
' "$SERIAL" "$RAW_INFO" "$REPO_ROOT/inventory/nodes.json")"

if [ "$JSON_OUT" -eq 1 ]; then
  printf '%s\n' "$REPORT_JSON"
  exit 0
fi

node -e '
  const r = JSON.parse(process.argv[1]);
  console.log("=== Device Preflight ===");
  console.log(`Serial:        ${r.serial}`);
  console.log(`Model / OS:    ${r.manufacturer} ${r.model} (Android ${r.androidRelease}, SDK ${r.sdk}, ${r.abi})`);
  console.log(`RAM / Free:    ${r.totalRamMB} MB RAM | ${r.freeStorageMB} MB free`);
  console.log(`Network / BT:  LAN=${r.lanIp || "none"} | Tailscale=${r.tailscaleIp || "none"} | BT=${r.bluetoothEnabled ? "ON" : "OFF"}`);
  console.log(`Lock / Accts:  ScreenLockDisabled=${r.screenLockDisabled} | Accounts=${r.accountCount} | DeviceOwnerEligible=${r.deviceOwnerEligible}`);
  console.log(`Suggested ID:  ${r.suggestedNodeId}`);
  if (r.warnings.length) {
    console.log("Warnings:");
    for (const w of r.warnings) console.log(`  - ${w}`);
  }
  console.log(`Recommended:   ${r.recommendedCommand}`);
  console.log(`Note:          onboard-node.sh runs a full personal-data security scrub by default (pass --no-scrub to skip).`);
' "$REPORT_JSON"
