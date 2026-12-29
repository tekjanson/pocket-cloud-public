#pragma once

#if __has_include("local_secrets.h")
#include "local_secrets.h"
#endif

#ifndef FW_VERSION
#define FW_VERSION "2.3.1"
#endif

// Wi-Fi & Pocket Cloud Configuration (credentials hydrated from Waymark Vault into git-ignored local_secrets.h)
#ifndef WIFI_SSID
#define WIFI_SSID ""
#endif
#ifndef WIFI_PASS
#define WIFI_PASS ""
#endif

// Mosquitto MQTT broker (override locally in git-ignored local_secrets.h)
#ifndef MQTT_HOST
#define MQTT_HOST "pocket-cloud.local"
#endif
#ifndef MQTT_PORT
#define MQTT_PORT 1883
#endif

// Pocket Cloud HTTP API (override locally in git-ignored local_secrets.h)
#ifndef POCKET_CLOUD_URL
#define POCKET_CLOUD_URL "http://pocket-cloud.local:8080"
#endif

#define WATCH_ID "amoled-206"

// Short BLE name keeps primary advertising packet <= 31 bytes (24 bytes total)
#define BLE_DEVICE_NAME "PocketCloud"
// Distinct BLE name + static random MAC used ONLY during automated iPhone Hotspot OTA
#define BLE_OTA_DEVICE_NAME "PocketCloud-OTA"

// Custom BLE GATT Bridge service (iOS companion app internet/Pocket Cloud relay)
#define BLE_BRIDGE_SVC_UUID "7A510001-5043-4C44-8A42-506F636B6574"
#define BLE_BRIDGE_RX_UUID  "7A510002-5043-4C44-8A42-506F636B6574"
#define BLE_BRIDGE_TX_UUID  "7A510003-5043-4C44-8A42-506F636B6574"

// Defaults for NVS-backed config (override anytime at http://pocketcloud-watch.local/, MQTT, or Serial)
#define DEFAULT_HOTSPOT_SSID ""
#define DEFAULT_HOTSPOT_PASS ""
#ifndef DEFAULT_LAN_OTA_URL
#define DEFAULT_LAN_OTA_URL "http://pocket-cloud.local:8080/esp-flasher/api/ota/channel/amoled-206/manifest"
#endif
#define DEFAULT_REMOTE_OTA_URL ""

#define NTP_SERVER "pool.ntp.org"
#define GMT_OFFSET_SEC (-5 * 3600)
#define DAYLIGHT_OFFSET_SEC 3600
