# PocketCloud Watch (iOS Companion App)

Native SwiftUI + CoreBluetooth companion app for the **Waveshare ESP32-C6 AMOLED 2.06" PocketCloud Watch** (`firmware/waveshare-amoled-206-watch/` v2.2.0+).

No Mac required — GitHub Actions builds `PocketCloudWatch-unsigned.ipa` automatically on `macos-latest`.

## What It Does
- **BLE Internet Relay:** Relays watch Pocket Cloud HTTP requests (`lock-all`, `media-toggle`, status checks) over BLE through the iPhone's cellular/Wi-Fi/Tailscale connection (`https://home.pocket-cloud.dev` with LAN fallback `http://pocket-cloud.local:8080`).
- **Smartwatch Features:** Automatic time sync, live watch telemetry (battery, charging, steps, Wi-Fi, firmware), screen & brightness remote control, custom push notifications, and **Find My iPhone** triggered from the watch.
- **Native ANCS/HID Coexistence:** Runs alongside iOS's built-in ANCS notifications, call controls, and HID media keys without changing watch advertising packets.

## Build & Download (No Mac Needed)
1. Push changes under `ios/PocketCloudWatch/` or manually trigger **Actions → Build iOS Watch Companion** on GitHub.
2. Download the **`PocketCloudWatch-unsigned-ipa`** artifact from the completed workflow run (or run `gh run download <run-id> -n PocketCloudWatch-unsigned-ipa`).
3. Install `PocketCloudWatch-unsigned.ipa` onto a personal iPhone using **SideStore** (recommended, auto-refreshes over Wi-Fi), **AltStore**, or **Sideloadly**.
   > Note: Work/MDM-managed iPhones may block sideloading.

## BLE GATT Bridge UUIDs
| Role | UUID | Properties |
|---|---|---|
| Service | `7A510001-5043-4C44-8A42-506F636B6574` | Primary |
| RX (iPhone → Watch) | `7A510002-5043-4C44-8A42-506F636B6574` | Write / Write NR |
| TX (Watch → iPhone) | `7A510003-5043-4C44-8A42-506F636B6574` | Notify / Read |
