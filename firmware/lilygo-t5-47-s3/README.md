# Pocket Cloud · LILYGO T5 4.7" E-Paper S3 V2.3 Firmware

Custom ESP32-S3 firmware for the **LILYGO T5 4.7" E-Paper S3 V2.3** (`ED047TC1` 960×540 16-level grayscale display, 16MB Flash, 8MB OPI PSRAM) with live Pocket Cloud telemetry, MQTT notices, and dual Wi-Fi OTA (`POST /update` for Pocket Cloud `esp-flasher` + `ArduinoOTA` on port `3232`).

## Build & Initial USB Flash

```bash
./firmware/lilygo-t5-47-s3/build.sh
$HOME/.cluster/esp-flasher/venv/bin/python -m esptool \
  --chip esp32s3 --port /dev/ttyACM1 --baud 460800 \
  write-flash 0x0 firmware/lilygo-t5-47-s3/build/lilygo-t5-47-s3-factory.bin
$HOME/.cluster/esp-flasher/venv/bin/python \
  firmware/lilygo-t5-47-s3/provision-serial.py --port /dev/ttyACM1
```

## Wi-Fi OTA Updates (Zero USB)

```bash
./firmware/lilygo-t5-47-s3/deploy-ota.sh pocket-epaper.local
# or via Pocket Cloud ESP Flasher UI: http://pocket-cloud.local:8080/esp-flasher/
# Protocol: esphome (/update)
```

## HTTP & MQTT Endpoints

- `GET /` — Web dashboard, custom banner message form, network settings, and web `.bin` OTA uploader
- `GET /health` — JSON health, IP, partition, PSRAM, and printer summary
- `POST /update` — Multipart or raw binary HTTP OTA update
- `POST /api/refresh` — Trigger immediate e-paper redraw
- `POST /api/message` — JSON `{"title":"...","body":"..."}` or `{"clear":true}`
- `POST /api/frame` — Raw `259200`-byte 4-bit grayscale framebuffer (`960×540`)
- MQTT topics: `pocketcloud/epaper/message`, `pocketcloud/epaper/<hostname>/message`, `pocketcloud/epaper/<hostname>/cmd`, `pocketcloud/epaper/<hostname>/status`
