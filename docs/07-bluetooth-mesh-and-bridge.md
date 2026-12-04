# 07 — `ClusterBridge` APK, Bluetooth Mesh & Deep OS Control

Termux runs unrooted without direct access to Linux BlueZ/HCI sockets or Android `DevicePolicyManager` / `AccessibilityService` APIs. **`ClusterBridge`** (`com.cluster.bridge`) bridges that gap cleanly using standard Android APIs and exposes an authenticated HTTP bridge on `127.0.0.1:8765` to `cluster-agent`.

---

## 1. Building `ClusterBridge.apk`

`android-bridge/build.sh` compiles, dexes, zipaligns, and signs the APK directly using JDK 21 and Android SDK build-tools 34 (no Gradle daemon required):

```bash
./android-bridge/build.sh
```

- Output: `android-bridge/build/ClusterBridge.apk` (git-ignored)
- Persistent signing keystore: `.cluster/cluster-keystore.jks` (git-ignored, auto-generated on first build so future updates preserve the exact signing key across all nodes)

---

## 2. Bluetooth Secondary Mesh Network

Because Android restricts only one active `VpnService` (`tun0`, owned by Tailscale) and hides the device's BR/EDR MAC (`02:00:00:00:00:00`) from unprivileged apps, `ClusterBridge` implements a zero-pairing Bluetooth secondary mesh:

1. **BLE Discovery Beacons:**
   - Advertises service UUID `a7c4b001-6e8a-4d2c-9f1b-0000c1057e01` with a compact Manufacturer Data (`0xC105`) scan response carrying protocol version, dynamic BLE L2CAP PSM, Tailscale IPv4, LAN IPv4, connectivity flags, and `nodeId`.
   - Continuously scans in balanced low-power mode to maintain a live `peers` table even when Wi-Fi is off.
2. **Encrypted Data Plane (BLE L2CAP CoC + Classic RFCOMM fallback):**
   - Listens on an insecure BLE L2CAP CoC channel (Android 10+ / API 29+) and RFCOMM service record — zero system pairing dialogs required.
   - All payloads are encrypted end-to-end with **AES-256-GCM** using a key derived from `SHA-256(CLUSTER_TOKEN + ":bt-mesh")`.
3. **Out-of-Band HTTP Relay:**
   - If a phone drops off Wi-Fi and Tailscale, `controller/lib/cluster.js` automatically discovers it through any neighboring phone's `/api/bt/peers` and forwards HTTP API calls (`GET`/`POST`/`PUT`/`DELETE`) through `/api/bt/relay`.

### Bluetooth CLI Checks

```bash
./scripts/clusterctl bt node-android-1 peers
./scripts/clusterctl bt node-android-1 scan
./scripts/clusterctl bt node-android-1 ping '{"target":"node-android-2"}'
./scripts/clusterctl bt node-android-1 send '{"target":"node-android-2","text":"hello over bt"}'
```

---

## 3. Android OS Control Tiers

### Tier A — Standard Permissions (Every Phone)
- Query native battery, thermal status (`PowerManager`), screen state, Tailscale/LAN interfaces, and Bluetooth mesh status.
- List installed packages and launch any app (`POST /api/android/apps/launch`).
- Broadcast Tailscale `CONNECT_VPN` / `DISCONNECT_VPN` intents.

### Tier B — Accessibility UI Automation (`--enable-accessibility`)
Grants `ClusterAccessibilityService` access (enabled via ADB during onboarding or toggled once in **Settings → Accessibility → ClusterBridge UI Control**):
- `ui-tree`: inspect live window hierarchy, text, view IDs, and bounds.
- `ui-click`: click a button by visible text, content description, or view ID.
- `ui-tap` / `ui-swipe`: dispatch touch gestures anywhere on screen.
- `ui-text` / `ui-action`: type text into focused inputs or trigger `HOME`, `BACK`, `RECENTS`, `NOTIFICATIONS`.

### Tier C — Device Owner (`--device-owner`, Dedicated Clean Phones)
On a dedicated phone with **zero signed-in accounts** (check `adb shell dumpsys account`), passing `--device-owner` to `onboard-node.sh` or `01-adb-prep-device.sh` runs `dpm set-device-owner com.cluster.bridge/.ClusterDeviceAdminReceiver` and unlocks without root:
- **Remote Reboot:** `./scripts/clusterctl android <node> reboot`
- **Silent OTA APK Updates:** `clusterctl update --components bridge` installs `ClusterBridge.apk` via `PackageInstaller` with zero on-screen prompts.
- **Zero-Touch Always-On Tailscale VPN:** Programmatically binds `com.tailscale.ipn` as Android Always-On VPN via `DevicePolicyManager.setAlwaysOnVpnPackage()`.
