# 04 — Reboot Behavior, Android 15 Quirks & Day-2 Operations

## 1. Expected Cold-Reboot Timeline (Android 15)

Observed on a dedicated Android 15 node during an unplugged cold reboot:

| Time from Reboot | What Happens |
|---|---|
| `0s – 60s` | Android kernel/OS boots, decrypts FBE (because screen lock is None/Swipe), connects to Wi-Fi |
| `~1m – 3m` | Android 15's broadcast queue delivers `ACTION_BOOT_COMPLETED` to `com.termux.boot/.BootReceiver` *(Android 15 intentionally throttles/batches boot broadcasts behind system startup jobs; do not panic if SSH refuses connections during minute 1–2)* |
| `+3s` after trigger | `00-server-boot.sh` acquires `termux:service-wakelock` and `exec`s `runsvdir` |
| `+5s` after trigger | `sshd` (`:8022`), `mdns-responder` (`<node>.local`), `demo-web` (`:8080`), and enabled app services are all live |

Also note: after a reboot, USB debugging on some phones may not re-enumerate over the USB cable until replugged or switched out of charge-only mode — which is why **Wi-Fi SSH + mDNS** (`ssh node-android-1`) is the primary management plane.

---

## 2. Android 15 Quirk: Netlink Restrictions Inside Termux

On Android 15 (SDK 35), `SELinux` restricts untrusted app contexts (`u0_a100`) from reading netlink route/interface tables via `ip -4 addr show wlan0` or `ip route`:
- `ip addr` from inside a Termux SSH shell can return empty output.
- **Workarounds that work cleanly**:
  1. **Node.js `os.networkInterfaces()`** works and returns `wlan0`'s IPv4 address (e.g. `192.0.2.11`), which is how `mdns-responder` and `demo-web` detect the IP.
  2. **`termux-wifi-connectioninfo`** (via `Termux:API`) returns full JSON including `"ip"`, `"ssid"`, `"rssi"`, and `"link_speed_mbps"` — used by `~/bin/server-status`.

---

## 3. Day-2 Operations & Service Management

### Check Node Health
```bash
ssh node-android-1 '~/bin/server-status'
curl -s http://node-android-1.local:8080/api/status | jq .
```

### Manage `runit` Services (`sv`)
Remember to set `SVDIR` (already exported in `~/.bashrc` for interactive SSH, or specify explicitly in one-liners):

```bash
ssh node-android-1 'export SVDIR=$PREFIX/var/service; sv status $SVDIR/*'
ssh node-android-1 'export SVDIR=$PREFIX/var/service; sv restart $SVDIR/demo-web'
ssh node-android-1 'export SVDIR=$PREFIX/var/service; sv down $SVDIR/demo-web'
ssh node-android-1 'export SVDIR=$PREFIX/var/service; sv up $SVDIR/demo-web'
```

### Enable / Disable a Service Across Reboots
`runsvdir` auto-starts every directory under `$PREFIX/var/service/` unless a `down` file exists inside it:
```bash
# Disable auto-start on boot
ssh node-android-1 'touch $PREFIX/var/service/demo-web/down'

# Re-enable auto-start on boot
ssh node-android-1 'rm -f $PREFIX/var/service/demo-web/down'
```

### Inspect Logs
- Boot log: `ssh node-android-1 'cat ~/logs/boot.log'`
- Per-service `svlogd` logs:
  ```bash
  ssh node-android-1 'tail -n 50 $PREFIX/var/log/sv/mdns-responder/current'
  ssh node-android-1 'tail -n 50 $PREFIX/var/log/sv/demo-web/current'
  ```

---

## 4. Troubleshooting Checklist

| Symptom | Cause | Fix |
|---|---|---|
| `Connection refused` right after reboot | Android 15 hasn't finished delivering `BOOT_COMPLETED` yet (can take 2–3 min) | Wait up to 3–4 minutes and retry |
| Services never start after >5 min post-reboot | Screen lock PIN enabled, OR `Termux:Boot` still `stopped=true`, OR missing `SYSTEM_ALERT_WINDOW` | Verify `locksettings get-disabled` = `true`, launch `com.termux.boot/.BootActivity` once, grant `SYSTEM_ALERT_WINDOW allow` |
| Child processes killed after screen turns off | Phantom Process Killer active, or `00-server-boot.sh` exited instead of `exec runsvdir` | Re-run [../scripts/01-adb-prep-device.sh](../scripts/01-adb-prep-device.sh) hardening and confirm `TermuxService` is `isForeground=true` |
| `<node>.local` fails to resolve | AP client isolation enabled on router, or `mdns-responder` stopped | Check `sv status mdns-responder`; verify laptop has `avahi-daemon` running and AP allows multicast between clients |
