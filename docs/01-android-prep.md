# 01 — Android Device Preparation & Hardening

This phase turns a stock unrooted Android 15 phone into a reliable, always-awake appliance that can run background processes indefinitely and auto-start them on boot.

---

## 1. Device Prerequisites (On-Screen, One-Time)

1. **Developer Options**:
   - Enable **USB debugging**.
   - *(Optional, for zero-prompt future APK installs)* Disable **Verify apps over USB** in Developer options. Otherwise Google Play Protect displays a confirmation dialog during `adb install` (`INSTALL_FAILED_VERIFICATION_FAILURE`).
2. **Screen Lock / File-Based Encryption (Critical for Reboot Recovery)**:
   - On Android, `/data/user/0/com.termux` is File-Based Encrypted (FBE) until the first user unlock after boot (**Before First Unlock / BFU**).
   - If a PIN, pattern, or password is set, `ACTION_BOOT_COMPLETED` will **not** launch `Termux:Boot`, and SSH/web servers will stay offline until someone manually unlocks the screen.
   - Set **Settings → Security & privacy → Device unlock → Screen lock → None** (or **Swipe**).
   - Verify via ADB:
     ```bash
     adb shell "locksettings get-disabled"   # must print: true
     ```
   > **Security warning:** Before removing the screen lock on an unattended server phone, sign out of personal Google/banking/password-manager accounts and remove sensitive personal apps (or perform a clean factory reset dedicated to server duty).

---

## 2. Why Play Store Termux Must Be Replaced with GitHub Builds

A pre-existing Play Store install of Termux (`com.termux`, `installerPackageName=com.android.vending`, `targetSdk=35`) breaks unattended server automation in three ways:

1. **Signature mismatch with `Termux:Boot` / `Termux:API`**: Add-on APKs (`Termux:Boot`, `Termux:API`) must be signed with the exact same key as `com.termux` (`sharedUserId=com.termux`). Mixing Play Store Termux with GitHub/F-Droid add-ons fails or refuses IPC.
2. **Android 10+ W^X (`targetSdk >= 29`)**: `targetSdk=35` restricts `execve()` on binaries downloaded or extracted in app data directories. Official GitHub Termux builds intentionally keep `targetSdk=28` to allow standard Linux userland execution (`node`, `git`, `cloudflared`, `sshd`).
3. **Headless ADB Access (`DEBUGGABLE`)**: The `+github-debug` builds set the `DEBUGGABLE` application flag, which enables `adb shell run-as com.termux ...`. This lets a workstation provision the entire Termux environment **100% headlessly over ADB** without typing commands on the phone screen.

### Verified APK Releases & SHA-256 Checksums

| Package | Version | `targetSdk` | SHA-256 |
|---|---|---|---|
| `termux-app_v0.118.3+github-debug_arm64-v8a.apk` | `0.118.3` | `28` | Verify ZIP integrity (`unzip -tq`) |
| `termux-boot-app_v0.8.1+github.debug.apk` | `0.8.1` | `28` | `97e6d336f05b59f7cb25e8efa7173e0a6e665f3022b75c6d55a69b6399ecacc8` |
| `termux-api-app_v0.53.0+github.debug.apk` | `0.53.0` | `28` | `ecf916ff80ae751e65c092f51c055cce4de417ebeea8e449cd0f294afdbde39a` |

*(If an old Play Store `com.termux` is present, uninstall it first with `adb uninstall com.termux` to avoid signature conflicts. On Android 15, add `--bypass-low-target-sdk-block` if `adb install` rejects `targetSdk=28`.)*

---

## 3. Android 15 Background Persistence Flags (ADB)

Run these commands after installing all three APKs:

### Disable Phantom Process Killer
Android 12–15 caps background child processes across apps at 32 (`max_phantom_processes`) and kills sub-processes like `node`, `git`, or `cloudflared` when the screen turns off:

```bash
adb shell "device_config set_sync_disabled_for_tests persistent"
adb shell "device_config put activity_manager max_phantom_processes 2147483647"
adb shell "settings put global settings_enable_monitor_phantom_procs false"
```

### Doze Whitelist, App Standby, Background/Overlay Ops, Hibernation Exemption
On Android 10–15, **`SYSTEM_ALERT_WINDOW allow` on `com.termux` and `com.termux.boot` is mandatory** so `Termux:Boot` can launch `TermuxService` from the background after reboot:

```bash
for pkg in com.termux com.termux.boot com.termux.api; do
  adb shell "dumpsys deviceidle whitelist +$pkg"
  adb shell "am set-standby-bucket $pkg active"
  adb shell "cmd appops set $pkg RUN_ANY_IN_BACKGROUND allow"
  adb shell "cmd appops set $pkg RUN_IN_BACKGROUND allow"
  adb shell "cmd appops set $pkg SYSTEM_ALERT_WINDOW allow"
  adb shell "cmd appops set $pkg WAKE_LOCK allow"
  adb shell "cmd appops set $pkg AUTO_REVOKE_PERMISSIONS_IF_UNUSED ignore"
  adb shell "cmd app_hibernation set-state $pkg false"
  adb shell "pm grant $pkg android.permission.POST_NOTIFICATIONS 2>/dev/null || true"
done
adb shell "cmd appops set com.termux MANAGE_EXTERNAL_STORAGE allow"
```

### Wi-Fi Keep-Alive & Battery Protection
- Prevent Wi-Fi sleep:
  ```bash
  adb shell "settings put global wifi_sleep_policy 2"
  ```
- **24/7 Charger / Battery Longevity**:
  - Check OEM charge limiting (for example, `settings get global limit_maximum_battery` `1` on supported Android builds keeps battery stress low).
  - On devices without built-in 80% charge caps, pair the charger with a smart plug controlled by Home Assistant (cycling power between ~40% and ~80% via `termux-battery-status` or the Home Assistant Companion app) to prevent Li-ion swelling.

### Clear `stopped=true` on `Termux:Boot`
Android never delivers `ACTION_BOOT_COMPLETED` to an app that has never been launched once (`stopped=true`). Launch `Termux:Boot` once via ADB and verify:

```bash
adb shell "input keyevent KEYCODE_WAKEUP"
adb shell "am start -n com.termux.boot/.BootActivity"
sleep 2
adb shell "dumpsys package com.termux.boot | grep -E 'stopped='"
# Must show: stopped=false notLaunched=false
```

All of the steps in this document are automated by [../scripts/01-adb-prep-device.sh](../scripts/01-adb-prep-device.sh).
