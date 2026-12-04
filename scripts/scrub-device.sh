#!/usr/bin/env bash
# scrub-device.sh
# Deterministically inspects and scrubs non-cluster 3rd-party bloat apps, user storage,
# and personal data/accounts/Wi-Fi history from a USB-connected Android device before
# or after onboarding.
# Dry-run by default; pass --apply to execute changes.
#
# Usage:
#   ./scripts/scrub-device.sh [--serial SERIAL] [--apply] [--wipe-storage] [--wipe-personal] [--node-id ID] [--open-accounts] [--keep pkg1,pkg2] [--json]

set -euo pipefail

SERIAL="${ADB_SERIAL:-}"
APPLY=0
WIPE_STORAGE=0
WIPE_PERSONAL=0
OPEN_ACCOUNTS=0
NODE_ID=""
JSON_OUT=0
EXTRA_KEEP=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    --serial)
      SERIAL="${2:-}"
      shift 2
      ;;
    --apply)
      APPLY=1
      shift
      ;;
    --wipe-storage)
      WIPE_STORAGE=1
      shift
      ;;
    --wipe-personal)
      WIPE_PERSONAL=1
      shift
      ;;
    --node-id)
      NODE_ID="${2:-}"
      shift 2
      ;;
    --open-accounts)
      OPEN_ACCOUNTS=1
      shift
      ;;
    --keep)
      IFS=',' read -r -a _keep_parts <<< "${2:-}"
      for _k in "${_keep_parts[@]}"; do
        _k="$(printf '%s' "$_k" | tr -d ' \t\r\n')"
        [ -n "$_k" ] && EXTRA_KEEP+=("$_k")
      done
      shift 2
      ;;
    --json)
      JSON_OUT=1
      shift
      ;;
    -h|--help)
      sed -n '2,10p' "$0"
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

# Protected cluster packages are NEVER uninstalled or pm-cleared.
PROTECTED_PKGS=(
  "com.tailscale.ipn"
  "com.termux"
  "com.termux.boot"
  "com.termux.api"
  "com.cluster.bridge"
)
if [ "${#EXTRA_KEEP[@]}" -gt 0 ]; then
  PROTECTED_PKGS+=("${EXTRA_KEEP[@]}")
fi

# OS system components that sometimes appear in `pm list packages -3` due to Play updates.
KEEP_SYSTEM_UPDATES=(
  "com.google.android.inputmethod.latin"
  "com.google.android.as.oss"
  "com.google.android.settings.intelligence"
  "com.google.android.apps.turbo"
  "com.google.android.marvin.talkback"
  "com.google.android.verifier"
)

STORAGE_ALLOWLIST=(
  DCIM
  Download
  Pictures
  Movies
  Music
  Documents
  Recordings
  Podcasts
  Audiobooks
  Ringtones
  Notifications
  Alarms
  MIUI
  SGCAM
  panoramas
  NikGapps
  WhatsApp
  Telegram
  Signal
)

# Personal/browser/cloud system packages safe to `pm clear` (local app data only).
# NEVER add com.google.android.gms or com.android.vending here.
PERSONAL_CLEAR_APPS=(
  "com.android.chrome"
  "com.mi.globalbrowser"
  "com.google.android.googlequicksearchbox"
  "com.google.android.inputmethod.latin"
  "com.google.android.gm"
  "com.google.android.apps.photos"
  "com.google.android.apps.docs"
  "com.google.android.apps.docs.editors.docs"
  "com.google.android.apps.docs.editors.sheets"
  "com.google.android.apps.maps"
  "com.google.android.apps.messaging"
  "com.android.mms"
  "com.google.android.dialer"
  "com.android.dialer"
  "com.google.android.contacts"
  "com.android.contacts"
  "com.google.android.calendar"
  "com.android.calendar"
  "com.google.android.keep"
  "com.google.android.youtube"
  "com.google.android.apps.youtube.music"
  "com.google.android.apps.tachyon"
  "com.miui.notes"
  "com.samsung.android.messaging"
  "com.samsung.android.app.contacts"
  "com.samsung.android.providers.contacts"
  "com.samsung.android.calendar"
  "com.samsung.android.dialer"
  "com.sec.android.app.sbrowser"
  "com.samsung.android.app.notes"
  "com.sec.android.gallery3d"
  "com.sec.android.app.myfiles"
  "com.samsung.android.email.provider"
  "com.android.providers.contacts"
  "com.android.providers.calendar"
  "com.android.providers.downloads"
  "com.android.providers.media"
  "com.android.providers.userdictionary"
  "com.android.providers.telephony"
)

MODEL="$("${ADB[@]}" shell getprop ro.product.model 2>/dev/null | tr -d '\r' || true)"
MARKETNAME="$("${ADB[@]}" shell getprop ro.product.marketname 2>/dev/null | tr -d '\r' || true)"
LOCK_CRED="$("${ADB[@]}" shell "dumpsys lock_settings 2>/dev/null | awk '/CredentialType:/{print \$2; exit}'" 2>/dev/null | tr -d '\r' || true)"
ACCOUNTS_RAW="$("${ADB[@]}" shell 'dumpsys account 2>/dev/null | grep -E "^[[:space:]]*Account \{" || true' | tr -d '\r')"
ACCT_COUNT="$(printf '%s\n' "$ACCOUNTS_RAW" | awk 'NF{c++} END{print c+0}')"

PKG_RAW="$("${ADB[@]}" shell "pm list packages -3 2>/dev/null" | tr -d '\r')"
mapfile -t ALL_THIRD_PARTY < <(printf '%s\n' "$PKG_RAW" | sed -n 's/^package://p' | awk 'NF' | sort -u)

ALL_PKG_RAW="$("${ADB[@]}" shell "pm list packages 2>/dev/null" | tr -d '\r')"
mapfile -t ALL_INSTALLED < <(printf '%s\n' "$ALL_PKG_RAW" | sed -n 's/^package://p' | awk 'NF' | sort -u)

in_array() {
  local needle="$1"
  shift
  local item
  for item in "$@"; do
    if [ "$item" = "$needle" ]; then
      return 0
    fi
  done
  return 1
}

is_protected_pkg() {
  local pkg="$1"
  if in_array "$pkg" "${PROTECTED_PKGS[@]}"; then
    return 0
  fi
  if in_array "$pkg" "${KEEP_SYSTEM_UPDATES[@]}"; then
    return 0
  fi
  return 1
}

KEEP_PKGS=()
KEEP_SYS_PKGS=()
REMOVE_PKGS=()
for pkg in "${ALL_THIRD_PARTY[@]}"; do
  if in_array "$pkg" "${PROTECTED_PKGS[@]}"; then
    KEEP_PKGS+=("$pkg")
  elif in_array "$pkg" "${KEEP_SYSTEM_UPDATES[@]}"; then
    KEEP_SYS_PKGS+=("$pkg")
  else
    REMOVE_PKGS+=("$pkg")
  fi
done

PERSONAL_TARGETS=()
for pkg in "${PERSONAL_CLEAR_APPS[@]}"; do
  if in_array "$pkg" "${ALL_INSTALLED[@]}"; then
    PERSONAL_TARGETS+=("$pkg")
  fi
done

measure_storage_folders() {
  "${ADB[@]}" shell "
    for d in ${STORAGE_ALLOWLIST[*]}; do
      p=\"/storage/self/primary/\$d\"
      if [ -e \"\$p\" ]; then
        kb=\$(du -sk \"\$p\" 2>/dev/null | awk 'NR==1{print \$1}')
        printf '%s|%s\n' \"\$d\" \"\${kb:-0}\"
      fi
    done
    for entry in /storage/self/primary/*; do
      [ -e \"\$entry\" ] || continue
      base=\$(basename \"\$entry\")
      case \"\$base\" in
        Android|Tailscale|com.xiaomi.bluetooth|com.milink.service) continue ;;
      esac
      skip=0
      for d in ${STORAGE_ALLOWLIST[*]}; do
        [ \"\$base\" = \"\$d\" ] && skip=1 && break
      done
      [ \"\$skip\" -eq 1 ] && continue
      kb=\$(du -sk \"\$entry\" 2>/dev/null | awk 'NR==1{print \$1}')
      printf '%s|%s\n' \"\$base\" \"\${kb:-0}\"
    done
    if [ -d /storage/self/primary/Android/media ]; then
      for m in /storage/self/primary/Android/media/*; do
        [ -e \"\$m\" ] || continue
        mbase=\$(basename \"\$m\")
        case \"\$mbase\" in
          com.termux|com.termux.*|com.cluster.bridge|com.tailscale.ipn|com.xiaomi.bluetooth|com.google.android.gms|com.android.vending|.nomedia) continue ;;
        esac
        kb=\$(du -sk \"\$m\" 2>/dev/null | awk 'NR==1{print \$1}')
        printf 'Android/media/%s|%s\n' \"\$mbase\" \"\${kb:-0}\"
      done
    fi
  " 2>/dev/null | tr -d '\r'
}

measure_personal_state() {
  "${ADB[@]}" shell '
    c_contacts="$(content query --uri content://com.android.contacts/raw_contacts --projection _id 2>/dev/null | grep -c "^Row:" || true)"
    c_calls="$(content query --uri content://call_log/calls --projection _id 2>/dev/null | grep -c "^Row:" || true)"
    c_sms="$(content query --uri content://sms --projection _id 2>/dev/null | grep -c "^Row:" || true)"
    c_mms="$(content query --uri content://mms --projection _id 2>/dev/null | grep -c "^Row:" || true)"
    c_cal="$(content query --uri content://com.android.calendar/events --projection _id 2>/dev/null | grep -c "^Row:" || true)"
    echo "contacts=${c_contacts:-0}"
    echo "calls=${c_calls:-0}"
    echo "sms=${c_sms:-0}"
    echo "mms=${c_mms:-0}"
    echo "calendar=${c_cal:-0}"
    wstatus="$(cmd wifi status 2>/dev/null || true)"
    wconn=0
    active_id=""
    if printf "%s\n" "$wstatus" | grep -q "Wifi is connected"; then
      wconn=1
      active_id="$(printf "%s\n" "$wstatus" | sed -n "s/.*Net ID: \([0-9][0-9]*\).*/\1/p" | head -n 1)"
    fi
    wnets="$(cmd wifi list-networks 2>/dev/null | tail -n +2 | awk "\$1 ~ /^[0-9]+$/ {print \$1}" | sort -nu)"
    wtotal="$(printf "%s\n" "$wnets" | awk "NF{c++} END{print c+0}")"
    wprune=0
    if [ "$wconn" -eq 1 ] && [ -n "$active_id" ]; then
      for id in $wnets; do
        [ "$id" != "$active_id" ] && wprune=$((wprune + 1))
      done
    fi
    bmgr_state="false"
    if bmgr enabled 2>/dev/null | grep -qi "currently enabled"; then
      bmgr_state="true"
    fi
    dname="$(settings get global device_name 2>/dev/null || true)"
    btname="$(settings get secure bluetooth_name 2>/dev/null || true)"
    owner="$(settings get secure lock_screen_owner_info 2>/dev/null || true)"
    echo "wifi_connected=$wconn"
    echo "wifi_active_id=${active_id}"
    echo "wifi_saved_total=${wtotal:-0}"
    echo "wifi_prunable=${wprune:-0}"
    echo "bmgr_enabled=$bmgr_state"
    echo "device_name=$dname"
    echo "bluetooth_name=$btname"
    echo "owner_info=$owner"
  ' 2>/dev/null | tr -d '\r'
}

STORAGE_BEFORE_RAW=""
STORAGE_AFTER_RAW=""
if [ "$WIPE_STORAGE" -eq 1 ]; then
  STORAGE_BEFORE_RAW="$(measure_storage_folders || true)"
fi

PERSONAL_BEFORE_RAW=""
PERSONAL_AFTER_RAW=""
if [ "$WIPE_PERSONAL" -eq 1 ]; then
  PERSONAL_BEFORE_RAW="$(measure_personal_state || true)"
fi

REMOVED_LOG_FILE="$(mktemp)"
REMOVED_USER0_LOG_FILE="$(mktemp)"
FAILED_LOG_FILE="$(mktemp)"
PERSONAL_CLEARED_FILE="$(mktemp)"
PERSONAL_FAILED_FILE="$(mktemp)"
WIFI_PRUNED_LOG_FILE="$(mktemp)"
cleanup_tmp() {
  rm -f "$REMOVED_LOG_FILE" "$REMOVED_USER0_LOG_FILE" "$FAILED_LOG_FILE" \
        "$PERSONAL_CLEARED_FILE" "$PERSONAL_FAILED_FILE" "$WIFI_PRUNED_LOG_FILE"
}
trap cleanup_tmp EXIT

if [ "$APPLY" -eq 1 ]; then
  # 1. Uninstall non-protected 3rd-party packages
  for pkg in "${REMOVE_PKGS[@]}"; do
    if ! [[ "$pkg" =~ ^[a-zA-Z0-9._-]+$ ]]; then
      printf '%s\t%s\n' "$pkg" "Skipped unsafe package name" >> "$FAILED_LOG_FILE"
      continue
    fi
    if out="$("${ADB[@]}" uninstall "$pkg" 2>&1 | tr -d '\r')"; then
      printf '%s\n' "$pkg" >> "$REMOVED_LOG_FILE"
    else
      if out2="$("${ADB[@]}" shell "pm uninstall --user 0 '$pkg'" 2>&1 | tr -d '\r')" && printf '%s' "$out2" | grep -qi '^Success'; then
        printf '%s\n' "$pkg" >> "$REMOVED_USER0_LOG_FILE"
      else
        err_msg="${out2:-$out}"
        err_msg="$(printf '%s' "$err_msg" | tr '\n' ' ' | sed 's/  */ /g;s/^ //;s/ $//')"
        printf '%s\t%s\n' "$pkg" "${err_msg:-uninstall failed}" >> "$FAILED_LOG_FILE"
      fi
    fi
  done

  # 2. Wipe user storage folders & personal Android/media + Android/data remnants
  if [ "$WIPE_STORAGE" -eq 1 ]; then
    if [ -n "$STORAGE_BEFORE_RAW" ]; then
      mapfile -t _wipe_lines <<< "$STORAGE_BEFORE_RAW"
      for _wl in "${_wipe_lines[@]}"; do
        dir="${_wl%%|*}"
        [ -n "$dir" ] || continue
        dir_sq="${dir//\'/\'\\\'\'}"
        case "$dir" in
          Android/media/*)
            "${ADB[@]}" shell "rm -rf '/storage/self/primary/${dir_sq}'" </dev/null >/dev/null 2>&1 || true
            ;;
          *)
            "${ADB[@]}" shell "if [ -d '/storage/self/primary/${dir_sq}' ]; then find '/storage/self/primary/${dir_sq}' -mindepth 1 -delete 2>/dev/null || rm -rf '/storage/self/primary/${dir_sq}'/* '/storage/self/primary/${dir_sq}'/.[!.]* '/storage/self/primary/${dir_sq}'/..?* 2>/dev/null || true; else rm -f '/storage/self/primary/${dir_sq}' 2>/dev/null || true; fi" </dev/null >/dev/null 2>&1 || true
            ;;
        esac
      done
    fi

    # Clean package-specific /sdcard/Android/data folders for removed/personal apps (NEVER protected cluster pkgs)
    _data_cleanup_pkgs=("${REMOVE_PKGS[@]}" "${PERSONAL_TARGETS[@]}")
    _data_pkg_args=""
    for _dp in "${_data_cleanup_pkgs[@]}"; do
      [[ "$_dp" =~ ^[a-zA-Z0-9._-]+$ ]] || continue
      case "$_dp" in
        com.termux|com.termux.*|com.cluster.bridge|com.tailscale.ipn|com.google.android.gms|com.android.vending) continue ;;
      esac
      _data_pkg_args="$_data_pkg_args '$_dp'"
    done
    if [ -n "$_data_pkg_args" ]; then
      "${ADB[@]}" shell "for p in $_data_pkg_args; do rm -rf \"/storage/self/primary/Android/data/\$p\" 2>/dev/null || true; done" </dev/null >/dev/null 2>&1 || true
    fi

    STORAGE_AFTER_RAW="$(measure_storage_folders || true)"
  fi

  # 3. Deep personal-data scrub
  if [ "$WIPE_PERSONAL" -eq 1 ]; then
    "${ADB[@]}" shell "bmgr enable false >/dev/null 2>&1 || true; settings put secure backup_enabled 0 >/dev/null 2>&1 || true" </dev/null >/dev/null 2>&1 || true

    # Strictly-local telephony stores (zero cloud sync risk)
    for _local_uri in "content://sms" "content://mms" "content://call_log/calls"; do
      if _cd_out="$("${ADB[@]}" shell "content delete --uri '$_local_uri'" 2>&1 | tr -d '\r')"; then
        printf '%s\n' "uri:${_local_uri}" >> "$PERSONAL_CLEARED_FILE"
      else
        _cd_err="$(printf '%s' "$_cd_out" | tr '\n' ' ' | sed 's/  */ /g;s/^ //;s/ $//')"
        printf '%s\t%s\n' "uri:${_local_uri}" "${_cd_err:-content delete failed}" >> "$PERSONAL_FAILED_FILE"
      fi
    done

    # Clear local app data for personal system apps via `pm clear` (NEVER pushes cloud tombstones)
    for _pp in "${PERSONAL_TARGETS[@]}"; do
      if _pm_out="$("${ADB[@]}" shell "pm clear '$_pp'" 2>&1 | tr -d '\r')" && printf '%s' "$_pm_out" | grep -qi '^Success'; then
        printf '%s\n' "$_pp" >> "$PERSONAL_CLEARED_FILE"
      else
        _pm_err="$(printf '%s\n' "$_pm_out" | tr '\r' '\n' | awk 'NF{print; exit}' | sed 's/  */ /g;s/^ //;s/ $//')"
        printf '%s\t%s\n' "$_pp" "${_pm_err:-pm clear failed}" >> "$PERSONAL_FAILED_FILE"
      fi
    done

    # ONLY if zero accounts are signed in (safe: no Google sync), remove any leftover contacts/calendar rows
    if [ "$ACCT_COUNT" -eq 0 ]; then
      for _sync_uri in "content://com.android.contacts/raw_contacts" "content://com.android.calendar/events"; do
        _rem_rows="$("${ADB[@]}" shell "content query --uri '$_sync_uri' --projection _id 2>/dev/null | grep -c '^Row:' || true" | tr -d '\r' || echo 0)"
        if [ "${_rem_rows:-0}" -gt 0 ]; then
          if _sc_out="$("${ADB[@]}" shell "content delete --uri '$_sync_uri'" 2>&1 | tr -d '\r')"; then
            printf '%s\n' "uri:${_sync_uri}" >> "$PERSONAL_CLEARED_FILE"
          else
            _sc_err="$(printf '%s' "$_sc_out" | tr '\n' ' ' | sed 's/  */ /g;s/^ //;s/ $//')"
            printf '%s\t%s\n' "uri:${_sync_uri}" "${_sc_err:-content delete failed}" >> "$PERSONAL_FAILED_FILE"
          fi
        fi
      done
    fi

    # Prune all saved Wi-Fi networks EXCEPT the currently active connected Net ID
    _wifi_status="$("${ADB[@]}" shell "cmd wifi status 2>/dev/null" | tr -d '\r' || true)"
    _active_net_id=""
    if printf '%s\n' "$_wifi_status" | grep -q "Wifi is connected"; then
      _active_net_id="$(printf '%s\n' "$_wifi_status" | sed -n 's/.*Net ID: \([0-9][0-9]*\).*/\1/p' | head -n 1)"
    fi
    if [ -n "$_active_net_id" ] && [[ "$_active_net_id" =~ ^[0-9]+$ ]]; then
      mapfile -t _wifi_ids < <("${ADB[@]}" shell "cmd wifi list-networks 2>/dev/null" | tr -d '\r' | tail -n +2 | awk '$1 ~ /^[0-9]+$/ {print $1}' | sort -nu)
      for _wid in "${_wifi_ids[@]}"; do
        [ -n "$_wid" ] || continue
        [ "$_wid" = "$_active_net_id" ] && continue
        if "${ADB[@]}" shell "cmd wifi forget-network '$_wid'" >/dev/null 2>&1; then
          printf '%s\n' "$_wid" >> "$WIFI_PRUNED_LOG_FILE"
        fi
      done
    fi

    # Clear lockscreen owner info, rename device/BT to node-id if requested, and clear clipboard
    "${ADB[@]}" shell "settings delete secure lock_screen_owner_info >/dev/null 2>&1 || settings put secure lock_screen_owner_info '' >/dev/null 2>&1 || true" </dev/null >/dev/null 2>&1 || true
    if [ -n "$NODE_ID" ] && [[ "$NODE_ID" =~ ^[a-zA-Z0-9._-]+$ ]]; then
      "${ADB[@]}" shell "settings put global device_name '$NODE_ID' >/dev/null 2>&1 || true; settings put secure bluetooth_name '$NODE_ID' >/dev/null 2>&1 || true" </dev/null >/dev/null 2>&1 || true
    fi
    if command -v timeout >/dev/null 2>&1; then
      timeout 3 "${ADB[@]}" shell 'run-as com.termux /data/data/com.termux/files/usr/bin/termux-clipboard-set ""' </dev/null >/dev/null 2>&1 || true
    else
      "${ADB[@]}" shell 'run-as com.termux /data/data/com.termux/files/usr/bin/termux-clipboard-set ""' </dev/null >/dev/null 2>&1 || true
    fi

    # Re-read personal state & account count after scrubbing
    ACCOUNTS_RAW="$("${ADB[@]}" shell 'dumpsys account 2>/dev/null | grep -E "^[[:space:]]*Account \{" || true' | tr -d '\r')"
    ACCT_COUNT="$(printf '%s\n' "$ACCOUNTS_RAW" | awk 'NF{c++} END{print c+0}')"
    PERSONAL_AFTER_RAW="$(measure_personal_state || true)"
  fi

  if [ "$OPEN_ACCOUNTS" -eq 1 ] && [ "$ACCT_COUNT" -gt 0 ]; then
    "${ADB[@]}" shell "input keyevent KEYCODE_WAKEUP >/dev/null 2>&1 || true; am start -a android.settings.SYNC_SETTINGS >/dev/null 2>&1 || true" </dev/null >/dev/null 2>&1 || true
  fi
fi

KEEP_RAW="$(if [ "${#KEEP_PKGS[@]}" -gt 0 ]; then printf '%s\n' "${KEEP_PKGS[@]}"; fi)"
KEEP_SYS_RAW="$(if [ "${#KEEP_SYS_PKGS[@]}" -gt 0 ]; then printf '%s\n' "${KEEP_SYS_PKGS[@]}"; fi)"
REMOVE_RAW="$(if [ "${#REMOVE_PKGS[@]}" -gt 0 ]; then printf '%s\n' "${REMOVE_PKGS[@]}"; fi)"
PERSONAL_TARGETS_RAW="$(if [ "${#PERSONAL_TARGETS[@]}" -gt 0 ]; then printf '%s\n' "${PERSONAL_TARGETS[@]}"; fi)"

REPORT_JSON="$(node -e '
  const fs = require("fs");
  const serial = process.argv[1];
  const model = process.argv[2];
  const marketName = process.argv[3] || null;
  const lockCredentialType = process.argv[4] || null;
  const apply = process.argv[5] === "1";
  const wipeStorage = process.argv[6] === "1";
  const wipePersonal = process.argv[7] === "1";
  const accountCount = parseInt(process.argv[8] || "0", 10) || 0;
  const accountsRaw = process.argv[9] || "";
  const keepRaw = process.argv[10] || "";
  const keepSysRaw = process.argv[11] || "";
  const removeRaw = process.argv[12] || "";
  const storageBeforeRaw = process.argv[13] || "";
  const storageAfterRaw = process.argv[14] || "";
  const removedRaw = fs.readFileSync(process.argv[15], "utf8");
  const removedUser0Raw = fs.readFileSync(process.argv[16], "utf8");
  const failedRaw = fs.readFileSync(process.argv[17], "utf8");
  const personalBeforeRaw = process.argv[18] || "";
  const personalAfterRaw = process.argv[19] || "";
  const personalTargetsRaw = process.argv[20] || "";
  const personalClearedRaw = fs.readFileSync(process.argv[21], "utf8");
  const personalFailedRaw = fs.readFileSync(process.argv[22], "utf8");
  const wifiPrunedRaw = fs.readFileSync(process.argv[23], "utf8");

  const splitLines = (s) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const parseStorage = (s) => {
    const map = {};
    for (const line of splitLines(s)) {
      const [dir, kbStr] = line.split("|");
      if (dir) map[dir] = parseInt(kbStr || "0", 10) || 0;
    }
    return map;
  };
  const parsePersonal = (s) => {
    const out = {};
    for (const line of splitLines(s)) {
      const idx = line.indexOf("=");
      if (idx < 0) continue;
      const k = line.slice(0, idx);
      const v = line.slice(idx + 1);
      if (["contacts", "calls", "sms", "mms", "calendar", "wifi_saved_total", "wifi_prunable"].includes(k)) {
        out[k] = parseInt(v || "0", 10) || 0;
      } else if (["wifi_connected", "bmgr_enabled"].includes(k)) {
        out[k] = v === "1" || v === "true";
      } else {
        out[k] = v === "null" ? null : v;
      }
    }
    return Object.keys(out).length ? out : null;
  };
  const parseErrList = (raw) => splitLines(raw).map((line) => {
    const idx = line.indexOf("\t");
    if (idx < 0) return { target: line, error: "failed" };
    return { target: line.slice(0, idx), error: line.slice(idx + 1) };
  });

  const beforeMap = parseStorage(storageBeforeRaw);
  const afterMap = parseStorage(storageAfterRaw);
  const storageFolders = Object.keys(beforeMap).map((dir) => {
    const beforeKB = beforeMap[dir];
    const afterKB = apply ? (Object.prototype.hasOwnProperty.call(afterMap, dir) ? afterMap[dir] : 0) : null;
    return {
      path: `/storage/self/primary/${dir}`,
      folder: dir,
      beforeKB,
      afterKB,
      freedKB: afterKB === null ? null : Math.max(0, beforeKB - afterKB),
    };
  });

  const failed = splitLines(failedRaw).map((line) => {
    const idx = line.indexOf("\t");
    if (idx < 0) return { package: line, error: "uninstall failed" };
    return { package: line.slice(0, idx), error: line.slice(idx + 1) };
  });

  const keepPackages = splitLines(keepRaw);
  const keepSystemUpdates = splitLines(keepSysRaw);
  const removePackages = splitLines(removeRaw);
  const removed = splitLines(removedRaw);
  const removedUser0 = splitLines(removedUser0Raw);
  const accounts = splitLines(accountsRaw);
  const personalTargets = splitLines(personalTargetsRaw);
  const personalCleared = splitLines(personalClearedRaw);
  const personalClearFailed = parseErrList(personalFailedRaw);
  const wifiPrunedIds = splitLines(wifiPrunedRaw);
  const personalBefore = parsePersonal(personalBeforeRaw);
  const personalAfter = parsePersonal(personalAfterRaw);

  const totalStorageBeforeKB = storageFolders.reduce((acc, f) => acc + f.beforeKB, 0);
  const totalStorageAfterKB = apply ? storageFolders.reduce((acc, f) => acc + (f.afterKB || 0), 0) : null;

  const manualWarnings = [];
  if (accountCount > 0) {
    manualWarnings.push(
      `Device still has ${accountCount} signed-in account(s). Remove Google/Xiaomi accounts in Settings -> Passwords & accounts so Google Sync cannot re-populate contacts/calendar and Device Owner can enroll.`
    );
  }

  console.log(JSON.stringify({
    ok: failed.length === 0,
    serial,
    model,
    marketName,
    applied: apply,
    wipeStorage,
    wipePersonal,
    lockCredentialType,
    accountCount,
    deviceOwnerEligible: accountCount === 0,
    accounts,
    keepPackages,
    keepSystemUpdates,
    removePackages,
    removed,
    removedUser0,
    failed,
    storageFolders,
    totalStorageBeforeKB,
    totalStorageAfterKB,
    personalTargets,
    personalBefore,
    personalAfter,
    personalCleared,
    personalClearFailed,
    wifiPrunedIds,
    manualWarnings,
  }, null, 2));
' \
  "$SERIAL" \
  "$MODEL" \
  "$MARKETNAME" \
  "$LOCK_CRED" \
  "$APPLY" \
  "$WIPE_STORAGE" \
  "$WIPE_PERSONAL" \
  "$ACCT_COUNT" \
  "$ACCOUNTS_RAW" \
  "$KEEP_RAW" \
  "$KEEP_SYS_RAW" \
  "$REMOVE_RAW" \
  "$STORAGE_BEFORE_RAW" \
  "$STORAGE_AFTER_RAW" \
  "$REMOVED_LOG_FILE" \
  "$REMOVED_USER0_LOG_FILE" \
  "$FAILED_LOG_FILE" \
  "$PERSONAL_BEFORE_RAW" \
  "$PERSONAL_AFTER_RAW" \
  "$PERSONAL_TARGETS_RAW" \
  "$PERSONAL_CLEARED_FILE" \
  "$PERSONAL_FAILED_FILE" \
  "$WIFI_PRUNED_LOG_FILE")"

if [ "$JSON_OUT" -eq 1 ]; then
  printf '%s\n' "$REPORT_JSON"
  if [ "$APPLY" -eq 1 ] && [ -s "$FAILED_LOG_FILE" ]; then
    exit 1
  fi
  exit 0
fi

node -e '
  const r = JSON.parse(process.argv[1]);
  const mode = r.applied ? "APPLIED" : "DRY-RUN (pass --apply to modify device)";
  console.log(`=== Device Scrub [${mode}] ===`);
  console.log(`Serial / Device: ${r.serial} | ${r.marketName || r.model} (${r.model})`);
  console.log(`Lock / Accounts: CredentialType=${r.lockCredentialType || "unknown"} | Accounts=${r.accountCount} | DeviceOwnerEligible=${r.deviceOwnerEligible}`);
  if (r.accounts.length) {
    console.log("Signed-in accounts (manual 2-tap removal needed for full cloud disconnect):");
    for (const a of r.accounts) console.log(`  - ${a}`);
  }
  console.log(`Protected pkgs (${r.keepPackages.length}): ${r.keepPackages.join(", ") || "(none installed)"}`);
  if (r.keepSystemUpdates.length) {
    console.log(`Protected OS updates (${r.keepSystemUpdates.length}): ${r.keepSystemUpdates.join(", ")}`);
  }
  if (!r.applied) {
    console.log(`3rd-party packages to uninstall (${r.removePackages.length}):`);
    for (const p of r.removePackages) console.log(`  - ${p}`);
  } else {
    console.log(`Uninstalled: adb=${r.removed.length}, pm_user0=${r.removedUser0.length}, failed=${r.failed.length}`);
    if (r.failed.length) {
      console.log("Failed uninstalls:");
      for (const f of r.failed) console.log(`  - ${f.package}: ${f.error}`);
    }
  }
  if (r.wipeStorage) {
    console.log(`User storage targets (${r.storageFolders.length}, total=${r.totalStorageBeforeKB} KB before${r.applied ? `, ${r.totalStorageAfterKB} KB after` : ""}; /sdcard/Android/data cluster data & Tailscale preserved):`);
    for (const s of r.storageFolders) {
      const after = s.afterKB === null ? "" : ` -> ${s.afterKB} KB (freed ${s.freedKB} KB)`;
      console.log(`  - ${s.path}: ${s.beforeKB} KB${after}`);
    }
  } else {
    console.log("Storage wipe: disabled (pass --wipe-storage to clear personal folders under /storage/self/primary)");
  }
  if (r.wipePersonal && r.personalBefore) {
    const b = r.personalBefore;
    const a = r.personalAfter;
    const fmt = (k, label) => a ? `${label}=${b[k]}->${a[k]}` : `${label}=${b[k]}`;
    console.log(`Personal data (${r.applied ? "before->after" : "current"}): ${fmt("sms","SMS")}, ${fmt("mms","MMS")}, ${fmt("calls","Calls")}, ${fmt("contacts","Contacts")}, ${fmt("calendar","Calendar")}, ${fmt("wifi_saved_total","SavedWiFi")} (prunable=${b.wifi_prunable}), Backup=${b.bmgr_enabled}${a ? `->${a.bmgr_enabled}` : ""}`);
    console.log(`Device identity: device_name=${a ? a.device_name : b.device_name} | bluetooth_name=${a ? a.bluetooth_name : b.bluetooth_name}`);
    if (r.applied) {
      console.log(`Cleared stores/apps (${r.personalCleared.length}), Wi-Fi networks pruned (${r.wifiPrunedIds.length}), best-effort skips (${r.personalClearFailed.length})`);
      if (r.personalClearFailed.length) {
        for (const f of r.personalClearFailed) console.log(`  [note] ${f.target}: ${f.error}`);
      }
    } else {
      console.log(`Personal apps/stores queued for pm clear (${r.personalTargets.length}): ${r.personalTargets.join(", ")}`);
    }
  } else if (!r.wipePersonal) {
    console.log("Personal data wipe: disabled (pass --wipe-personal to clear SMS/calls/contacts/calendar/Wi-Fi history/browser data)");
  }
  for (const w of r.manualWarnings || []) {
    console.log(`WARNING: ${w}`);
  }
' "$REPORT_JSON"

if [ "$APPLY" -eq 1 ] && [ -s "$FAILED_LOG_FILE" ]; then
  exit 1
fi
