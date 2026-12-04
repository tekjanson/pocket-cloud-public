# 02 — Termux Bootstrap, Provisioning & `runit` Boot Architecture

Once `com.termux` (`+github-debug`, `targetSdk=28`) is installed, everything inside Termux can be provisioned headlessly over ADB without touching the device screen.

---

## 1. Extracting the Termux Bootstrap Headlessly

Termux extracts its internal Linux rootfs (`$PREFIX=/data/data/com.termux/files/usr`) on the first launch of its main launcher activity.

> **Gotcha:** The launcher activity class is `com.termux/.app.TermuxActivity` (NOT `.HomeActivity`). You can verify on any APK with `cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER com.termux`.

```bash
adb shell "input keyevent KEYCODE_WAKEUP"
adb shell "am start -n com.termux/.app.TermuxActivity"
```

Poll until `/data/data/com.termux/files/usr/bin/bash` and `apt-get` are executable (typically ~6 seconds).

---

## 2. Headless Execution Pitfalls via `adb shell run-as com.termux`

### SELinux Blocks `/data/local/tmp`
With `SELinux: Enforcing`, `run-as com.termux` runs in `u:r:runas_app` and cannot read files staged in `/data/local/tmp`. Always **stream scripts via stdin** directly into Termux's home directory:

```bash
adb shell "run-as com.termux sh -c 'cat > /data/data/com.termux/files/home/provision.sh'" < local-script.sh
```

### Explicit Environment Variables Are Mandatory
`run-as com.termux` does not run Termux's login shell or set `PREFIX`/`PATH`. Every command or script executed via `run-as` must explicitly export:

```bash
export PREFIX=/data/data/com.termux/files/usr
export HOME=/data/data/com.termux/files/home
export PATH="$PREFIX/bin:$PATH"
export TMPDIR="$PREFIX/tmp"
export SVDIR="$PREFIX/var/service"
export LANG=en_US.UTF-8
export TERM=xterm-256color
export DEBIAN_FRONTEND=noninteractive
if [ -f "$PREFIX/lib/libtermux-exec-ld-preload.so" ]; then
  export LD_PRELOAD="$PREFIX/lib/libtermux-exec-ld-preload.so"
elif [ -f "$PREFIX/lib/libtermux-exec.so" ]; then
  export LD_PRELOAD="$PREFIX/lib/libtermux-exec.so"
fi
```

### Non-Interactive `apt-get` / `dpkg`
Upgrading Termux base packages in a fresh bootstrap hits conffile replacement prompts (e.g. `bash.bashrc`, `motd`) which hang headless scripts unless forced non-interactive:

```bash
apt-get update -y
apt-get upgrade -y -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confnew"
```

---

## 3. Core Server Toolchain

Installed via native Termux Bionic ARM64 packages:
- `openssh` — SSH server (`sshd`, port `8022` default)
- `nodejs-lts` — Node.js LTS + `npm`
- `git`, `tar`, `gzip`, `rsync`, `curl`, `jq` — deployment & runtime utilities
- `tmux`, `htop`, `procps`, `iproute2` — interactive ops & inspection
- `termux-services` — `runit` (`runsvdir`, `runsv`, `sv`, `sv-enable`, `svlogd`)
- `termux-api` — CLI hardware telemetry (`termux-battery-status`, `termux-wifi-connectioninfo`, `termux-wake-lock`)
- `cloudflared` — Termux's native Bionic build (see [05-cloudflare-tunnel-apps.md](05-cloudflare-tunnel-apps.md))

### SSH Hardening (`$PREFIX/etc/ssh/sshd_config`)
- Add workstation public key (`~/.ssh/id_ed25519.pub`) to `~/.ssh/authorized_keys` (`chmod 700 ~/.ssh`, `chmod 600 ~/.ssh/authorized_keys`).
- Set:
  ```
  PubkeyAuthentication yes
  PasswordAuthentication no
  ClientAliveInterval 60
  ClientAliveCountMax 3
  ```
- Generate host keys (`ssh-keygen -A`) and enable `sshd` in `runit` by removing `$PREFIX/var/service/sshd/down`.

---

## 4. The Critical `Termux:Boot` Foreground-Service Pattern

On a real headless reboot, `Termux:Boot` runs scripts in `~/.termux/boot/` as background `AppShell` tasks inside `TermuxService` — **with no `TermuxActivity` window open**.

If `~/.termux/boot/00-server-boot.sh` backgrounds `runsvdir` and **exits**, `TermuxService` sees zero active `AppShell` sessions, calls `stopSelf()`, drops `isForeground=true`, and releases `termux:service-wakelock` — exposing `sshd` and Node apps to Android process freezing/killing.

**Solution ([../templates/boot/00-server-boot.sh](../templates/boot/00-server-boot.sh)):**
1. Acquire `termux-wake-lock || true`.
2. Check `pgrep -f "runsvdir.*var/service"` to avoid spawning a duplicate supervisor if already running.
3. Clear any stale `$PREFIX/var/run/service-daemon.pid` left on `/data` across a reboot.
4. Write `$$` to `$PREFIX/var/run/service-daemon.pid` (preserved across `exec` so opening a Termux terminal later sees the running `service-daemon.pid`).
5. Replace the shell with `exec "$PREFIX/bin/runsvdir" -P "$SVDIR"`.

Because `runsvdir` stays in the foreground of that `AppShell`, `TermuxService` stays `isForeground=true` (`foregroundId=1337`) and holds `PARTIAL_WAKE_LOCK 'termux:service-wakelock'` indefinitely.

---

## 5. Cold-Start Dry-Run Verification (Before Rebooting)

Notice that calling `am startservice ... com.termux/.app.RunCommandService` from `adb shell` (UID `2000`) fails with `Requires permission com.termux.permission.RUN_COMMAND`, because `com.android.shell` does not declare that permission. Instead, running `am` inside `run-as com.termux` executes as UID `u0_a100` (`com.termux` itself) and triggers the **exact Intent** that `Termux:Boot` dispatches on `BOOT_COMPLETED`:

```bash
adb shell "am force-stop com.termux"
adb shell "run-as com.termux /data/data/com.termux/files/usr/bin/am startservice --user 0 \
  -n com.termux/.app.TermuxService \
  -a com.termux.service_execute \
  -d file:///data/data/com.termux/files/home/.termux/boot/00-server-boot.sh \
  --ez com.termux.execute.background true"
```

After 4 seconds, verify:
- `adb shell "dumpsys activity services com.termux | grep -E 'ServiceRecord|isForeground'"` → `isForeground=true` (zero UI windows open)
- `adb shell "dumpsys power | grep 'termux:service-wakelock'"` → active `PARTIAL_WAKE_LOCK`
- `ssh -p 8022 <user>@<ip> '~/bin/server-status'` → `run: sshd`

Automated by [../scripts/02-termux-provision.sh](../scripts/02-termux-provision.sh).
