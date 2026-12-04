# 08 — Mystery-Device Onboarding & Zero-USB Remote Updates

---

## 1. Onboarding Any New Android Device (One Command)

### On the New Phone (One-Time, ~60 seconds)
1. Enable **Developer options → USB debugging** (and optionally disable **Verify apps over USB** so APK installs don't prompt).
2. *(Recommended for headless unattended recovery)* Sign out personal accounts if dedicated, and set **Settings → Security & privacy → Device unlock → Screen lock → None** (or **Swipe**) so Android File-Based Encryption auto-decrypts on boot.
   - If **zero accounts** are on the phone, you can pass `--device-owner` to unlock remote reboot, silent APK installs, and programmatic Always-On VPN.
3. Connect the phone to the workstation via USB and accept **Allow USB debugging?**.
4. Make sure Bluetooth and Wi-Fi are turned on.

### On the Workstation (One Command)

```bash
./scripts/onboard-node.sh node-2 --role worker,web --enable-accessibility
# Add --device-owner if the phone has 0 accounts signed in
```

What `onboard-node.sh` automates:
1. Initializes `.cluster/cluster.env` and `inventory/nodes.json` if not yet present.
2. Auto-detects CPU ABI (`arm64-v8a`, `armeabi-v7a`, `x86_64`), caches official GitHub Termux APKs in `.cache/apks/`, installs Tailscale APK **only if missing**, builds/installs `ClusterBridge.apk`, and injects private credentials over `run-as` stdin.
3. Applies Android 12–15 persistence flags (Phantom Process Killer off, Doze whitelist, `active` standby bucket, `SYSTEM_ALERT_WINDOW`, `WAKE_LOCK`, hibernation off) to Termux + Tailscale + `ClusterBridge`.
4. Launches Tailscale so you can sign in once (and toggle **Always-on VPN** in **Android Settings → Network & internet → VPN → Tailscale** if not Device Owner).
5. Headlessly provisions Termux (`openssh`, `nodejs-lts`, `python`, `termux-services`, `termux-api`, `cloudflared`, key-only `sshd`, `00-server-boot.sh`, `server-status`).
6. Deploys `mdns-responder` (`node-2.local`) and `cluster-agent` (`:8080`) over LAN SSH — or automatically tunnels over a temporary USB port forward if Wi-Fi client isolation blocks direct LAN SSH.
7. Registers `node-2`, `node-2-usb`, and `node-2-ts` in `~/.ssh/config` and upserts `inventory/nodes.json`.

---

## 2. Long-Term Maintenance: Zero-USB Remote Updates

Once a phone is onboarded, **you never need to plug its USB cable in again** for software updates.

### Update a Single Node
```bash
./scripts/cluster-update.sh --node node-android-1 --components agent,mdns,boot
```

### Rolling Update Across the Entire Cluster
Updates one node at a time over Tailscale/LAN SSH (or HTTP fallback) and **automatically halts and rolls back** if a node fails its post-restart `/health` check:

```bash
./scripts/cluster-update.sh --all --components agent,mdns,boot
```

### Supported Update Components
| Component | What It Updates | Rollback / Safety |
|---|---|---|
| `agent` | Packs `agent/`, stages to `~/apps/cluster-agent.staging`, runs `node --check`, swaps atomically preserving `.env`, restarts `cluster-agent`, polls `/health` for 15s | Automatically restores `~/apps/cluster-agent.prev` and restarts if `/health` fails |
| `mdns` | Updates `mdns-responder`, validates syntax, restarts `mdns-responder` | Syntax check before swap |
| `boot` | Updates `~/.termux/boot/00-server-boot.sh` and `~/bin/server-status` | Direct atomic script replacement |
| `bridge` | Builds/uploads `ClusterBridge.apk`; installs silently OTA if Device Owner | Falls back cleanly to staged `~/apps/ClusterBridge.apk` if not Device Owner |
| `apt` | Runs non-interactive `apt-get update && apt-get upgrade` inside Termux | Keeps existing config files via `dpkg` flags |
