# ESP32-CAM Wi-Fi OTA & BLE Proxy (`pocket-solar-proxy`)

Pocket Cloud firmware turning an AI-Thinker ESP32-CAM into a headless Wi-Fi-to-BLE proxy, OTA-updatable hardware-in-the-loop probe, and on-demand visual/meter node for solar and utility electrical infrastructure.

## Features
- **OTA Partition Layout (`min_spiffs.csv`):** Dual 1.9 MB OTA slots (`app0` / `app1`) with automatic rollback cancellation once Wi-Fi connects cleanly.
- **Zero-USB Wi-Fi OTA (`POST /update`):** Compatible with Pocket Cloud `esp-flasher` (`protocol: "esphome"`) and `curl -F "update=@..."`, plus built-in browser uploader at `http://<ip>/`.
- **Full BLE GATT Proxy (`NimBLE-Arduino`):** Scan advertisements, connect (public/random MAC), enumerate GATT services/characteristics, read/write hex payloads, and subscribe to notifications/indications.
- **MQTT Telemetry & Command Bus (`pocket-cloud.local:1883`):**
  - `pocketcloud/ble-proxy/<hostname>/status` (retained heartbeat + LWT)
  - `pocketcloud/ble-proxy/<hostname>/cmd` (JSON `scan|connect|disconnect|read|write|subscribe|led|reboot`)
  - `pocketcloud/ble-proxy/<hostname>/resp` (command replies)
  - `pocketcloud/ble-proxy/<hostname>/notify` (live GATT notifications)
  - `pocketcloud/ble-proxy/<hostname>/adv` (optional periodic background scan via `POST /ble/watch`)
- **On-Demand Camera Snapshot (`GET /capture?flash=0..128`):** Lazily initializes OV2640, captures 1 JPEG, and immediately calls `esp_camera_deinit()` to free RAM and clocks.

## Hardware-in-the-Loop (HIL) Workflow

```bash
# 1. Build & push over Wi-Fi OTA (zero USB needed once provisioned)
./firmware/esp32-ble-proxy/deploy-ota.sh pocket-solar-proxy.local

# 2. Probe nearby solar/meter BLE devices
./firmware/esp32-ble-proxy/ble-probe.py --host pocket-solar-proxy.local scan --duration 8
./firmware/esp32-ble-proxy/ble-probe.py --host pocket-solar-proxy.local connect <MAC>
./firmware/esp32-ble-proxy/ble-probe.py --host pocket-solar-proxy.local gatt
./firmware/esp32-ble-proxy/ble-probe.py --host pocket-solar-proxy.local read <svc_uuid> <chr_uuid>
./firmware/esp32-ble-proxy/ble-probe.py --host pocket-solar-proxy.local write <svc_uuid> <chr_uuid> 010300000001
./firmware/esp32-ble-proxy/ble-probe.py --host pocket-solar-proxy.local subscribe <svc_uuid> <chr_uuid>
./firmware/esp32-ble-proxy/ble-probe.py --host pocket-solar-proxy.local notifications --clear
```

## Notes for Solar & Utility Smart Meter Probing
- Many utility smart meters use **900 MHz Zigbee SEP** (Smart Energy Profile) or **915 MHz ISM/ERT** rather than Bluetooth, while solar inverters/BMS/charge controllers commonly expose BLE GATT or RS-485/UART.
- On the AI-Thinker ESP32-CAM, when the SD card (`SD_MMC`) is unused, **GPIO 12, 13, 14, 15** (and **GPIO 2** if SD isn't mounted, **GPIO 1/3** if Serial0 is freed) are available for future RS-485/Modbus/IR-optical-port expansion via Wi-Fi OTA. Note GPIO 12 is a boot strapping pin (keep floating/LOW during reset).
