# Dual M5Stack ATOM Echo Wired Drone Bridge

Two-ESP32-PICO-D4 wired UART bridge turning two M5Stack ATOM Echo units into a Pocket Cloud Wi-Fi Drone Bridge with **OTA support for both nodes even when wired together**.

## Roles & LED Status
- **Echo A (`pocket-drone-proxy`)**: Stays on home Wi-Fi (`http://pocket-drone-proxy.local`), accepts HTTP/UDP commands, and powers/relays to Echo B over UART2 (`460800` baud).
  - **Solid Blue**: Home Wi-Fi connected, waiting for wired Scout link
  - **Solid Cyan**: Home Wi-Fi + wired UART link to Echo B live
  - **Blinking Magenta**: OTA active
  - **Red**: E-STOP triggered
- **Echo B (`pocket-drone-scout`)**: Boots onto home Wi-Fi (`http://pocket-drone-scout.local`) for direct Wi-Fi OTA, switches to the drone's open Wi-Fi AP on `wifi_join`, or connects to an SJCAM C300 (`sjcam_config` / `bridge_mode="sjcam"`) while maintaining the wired UART link to Echo A.
  - **Solid Orange**: Home Wi-Fi connected
  - **Solid Green**: Drone Wi-Fi AP connected
  - **Blinking Green**: Actively streaming UDP drone packets
  - **Solid / Blinking Teal**: SJCAM C300 mode (connected / searching)
  - **Blinking Magenta**: OTA active
  - **Flashing Red**: E-STOP active

## Wiring (Grove `HY2.0-4P`, Default `uart_mode=grove`)
Use a stock straight-through 4-pin Grove cable between Echo A and Echo B:
- Black `GND` ↔ `GND`
- Red `5V` ↔ `5V` (plug USB-C into **ONLY Echo A**)
- Yellow `G26` ↔ `G26` (Proxy TX → Scout RX)
- White `G32` ↔ `G32` (Proxy RX ← Scout TX)

*(Optional hidden rear-header mode `uart_mode=header` uses the 4-pin back row `G21 / G25 / 5V / GND`. Never touch `G19 / G22 / G23 / G33`.)*

## Build, Flash & OTA
```bash
./firmware/atom-echo-drone-bridge/build.sh
./firmware/atom-echo-drone-bridge/deploy-ota.sh proxy
./firmware/atom-echo-drone-bridge/deploy-ota.sh scout-uart   # wired UART-OTA through Echo A
./firmware/atom-echo-drone-bridge/deploy-ota.sh scout-wifi   # direct Wi-Fi OTA when Scout is on home Wi-Fi
```

## Pocket SJCAM C300 Uploader Mode (5G Hotspot / LAN)
Turns the wired ATOM Echo pair into a portable HTTPS frame uploader (`~0.33 FPS`) for Pocket Call / Polly AI visual context while away from home on an iPhone 5G Personal Hotspot:
- **Echo A (`proxy`)** tries home Wi-Fi (`ssid`) first, then fails over to your iPhone Personal Hotspot (`ssid2` — enable **Maximize Compatibility** for 2.4 GHz), and POSTs raw JPEGs to `https://home.pocket-cloud.dev/even-caster/api/vision/frame?sourceType=sjcam-camera&sourceLabel=sjcam-c300&cacheOnly=1`.
- **Echo B (`scout`)** joins the SJCAM C300's **2.4 GHz** Wi-Fi AP (`192.168.1.254:8192`) and relays snapshots over UART2.

```bash
# Enable SJCAM C300 pocket mode:
./firmware/atom-echo-drone-bridge/sjcam-pocket-setup.sh \
  --hotspot-ssid "Your iPhone Hotspot" \
  --hotspot-pass "HotspotPassword" \
  --cam-ssid "SJCAM_C300_XXXX" \
  --cam-pass "12345678"

# Switch back to Drone Caster mode:
./firmware/atom-echo-drone-bridge/sjcam-pocket-setup.sh --drone-mode
```
