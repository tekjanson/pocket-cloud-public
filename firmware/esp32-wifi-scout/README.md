# ESP32-CAM Wi-Fi Scout (`pocket-solar-scout`)

Bluetooth-slaved Wi-Fi AP scanner, HTTP/HTTPS & TCP data puller, and Wi-Fi OTA node for the Pocket Cloud two-ESP Bluetooth/Wi-Fi chain.

## Architecture
- **Node 1 (`pocket-solar-proxy`):** Stays on home Wi-Fi + Pocket Cloud MQTT (`pocket-cloud.local:1883`) + HTTP REST (`:80`). Acts as BLE Central/Master.
- **Node 2 (`pocket-solar-scout`):** Acts as BLE GATT Peripheral ("Bluetooth slave") while using its Wi-Fi radio to scan for nearby APs, join standalone solar/meter APs, pull HTTP/HTTPS or TCP/Modbus data, and stream results back over BLE to Node 1 -> Pocket Cloud.
- **Fail-safe Home Return:** If joined to a foreign AP and the BLE master disconnects for longer than `failback_sec` (default `600`s), Scout automatically returns to home Wi-Fi so Wi-Fi OTA is always reachable.

## BLE GATT Service (`a7c45c00-6e8a-4d2c-9f1b-0000c1057e01`)
- **RX (`a7c45c01-...`, `WRITE | WRITE_NR`):** Master -> Scout newline-terminated JSON command (`status`, `wifi_scan`, `wifi_join`, `wifi_home`, `http_fetch`, `tcp_probe`, `tcp_exchange`, `poll_set`, `led`, `reboot`).
- **TX (`a7c45c02-...`, `NOTIFY`):** Scout -> Master chunked newline-terminated JSON response/event stream.
- **Status (`a7c45c03-...`, `READ | NOTIFY`):** Compact JSON node status snapshot.

## Wi-Fi OTA & HIL Commands
```bash
# Build & push Wi-Fi OTA when Scout is on home Wi-Fi
./firmware/esp32-wifi-scout/deploy-ota.sh pocket-solar-scout.local

# Control Scout chained through Node 1 (pocket-solar-proxy) over BLE:
./firmware/esp32-ble-proxy/ble-probe.py --host pocket-solar-proxy.local scout connect
./firmware/esp32-ble-proxy/ble-probe.py --host pocket-solar-proxy.local scout wifi-scan
./firmware/esp32-ble-proxy/ble-probe.py --host pocket-solar-proxy.local scout wifi-join "SolarAP-SSID" --pass "password"
./firmware/esp32-ble-proxy/ble-probe.py --host pocket-solar-proxy.local scout fetch "http://192.168.4.1/status"
./firmware/esp32-ble-proxy/ble-probe.py --host pocket-solar-proxy.local scout wifi-home
```
