#pragma once

#ifdef ENABLE_BLE_SHUTTER
#include "bridge_common.h"
#include <NimBLEDevice.h>

static bool bleInitialized = false;
static bool bleDeinitializedForOta = false;
static String blePairedMac = "";
static String blePairedName = "";
static uint8_t blePairedAddrType = 1; // Default random static (AB Shutter3 uses random/public; saved from scan)
static bool bleConnected = false;
static bool bleScanning = false;
static uint32_t blePressCount = 0;
static volatile bool bleShutterPending = false;
static volatile bool bleReconnectPending = false;
static uint8_t bleReconnectAddrType = 1;
static uint32_t bleLastPressMs = 0;
static uint32_t bleLastScanTryMs = 0;
static uint32_t bleLastConnTryMs = 0;
static uint32_t blePressLedUntilMs = 0;
static String bleLastBtn = "none";
static String bleLastReportHex = "";
static String bleLastError = "";
static String blePendingTrigger = "ble-shutter";
static NimBLEClient *bleClient = nullptr;

static String normalizeBleMac(const String &raw) {
  String s = raw;
  s.trim();
  s.toLowerCase();
  return s;
}

static void loadBleShutterConfig() {
  blePairedMac = normalizeBleMac(loadBridgeValue("ble_mac", ""));
  blePairedName = loadBridgeValue("ble_name", "");
  blePairedAddrType = (uint8_t)loadBridgeUInt("ble_atype", 1);
  if (blePairedAddrType > 1) blePairedAddrType = 1;
}

static void saveBleShutterConfig(const String &mac, uint8_t addrType, const String &name) {
  blePairedMac = normalizeBleMac(mac);
  blePairedAddrType = addrType > 1 ? 1 : addrType;
  blePairedName = name;
  saveBridgeValue("ble_mac", blePairedMac);
  saveBridgeUInt("ble_atype", blePairedAddrType);
  saveBridgeValue("ble_name", blePairedName);
}

static void clearBleShutterConfig() {
  blePairedMac = "";
  blePairedName = "";
  blePairedAddrType = 1;
  saveBridgeValue("ble_mac", "");
  saveBridgeValue("ble_name", "");
}

static void onBleHidNotifyCb(NimBLERemoteCharacteristic *pChr, uint8_t *pData, size_t length, bool isNotify) {
  (void)pChr;
  (void)isNotify;
  if (!pData || length == 0) return;

  bool nonZero = false;
  for (size_t i = 0; i < length; i++) {
    if (pData[i] != 0x00) {
      nonZero = true;
      break;
    }
  }
  if (!nonZero) return;

  uint32_t now = millis();
  if (bleLastPressMs > 0 && (now - bleLastPressMs) < 1200) return;
  bleLastPressMs = now;
  blePressCount++;
  bleLastReportHex = bytesToHex(pData, min(length, (size_t)8));
  // AB Shutter3: consumer report (length 1-2) vs keyboard report (>= 3 bytes)
  if (length <= 2) {
    bleLastBtn = "ios-vol";
    blePendingTrigger = "ble-shutter-ios";
  } else {
    bleLastBtn = "android-enter";
    blePendingTrigger = "ble-shutter-android";
  }
  blePressLedUntilMs = now + 700;
  bleShutterPending = true;
}

class BleShutterClientCallbacks : public NimBLEClientCallbacks {
  void onConnect(NimBLEClient *pClient) override {
    (void)pClient;
    bleConnected = true;
    bleLastError = "";
  }
  void onDisconnect(NimBLEClient *pClient, int reason) override {
    (void)pClient;
    bleConnected = false;
    bleLastError = String("disconnected:") + String(reason);
  }
};

class BleShutterScanCallbacks : public NimBLEScanCallbacks {
  void onResult(const NimBLEAdvertisedDevice *adv) override {
    if (!adv || blePairedMac.isEmpty()) return;
    String foundMac = normalizeBleMac(String(adv->getAddress().toString().c_str()));
    if (foundMac == blePairedMac) {
      bleReconnectAddrType = adv->getAddressType();
      bleReconnectPending = true;
      NimBLEScan *scan = NimBLEDevice::getScan();
      if (scan) scan->stop();
    }
  }
  void onScanEnd(const NimBLEScanResults &results, int reason) override {
    (void)results;
    (void)reason;
    bleScanning = false;
  }
};

static BleShutterClientCallbacks bleClientCb;
static BleShutterScanCallbacks bleScanCb;

static bool initBleShutter() {
  if (bleInitialized || bleDeinitializedForOta) return bleInitialized;
  loadBleShutterConfig();
  NimBLEDevice::init("pocket-drone-proxy");
  NimBLEDevice::setSecurityAuth(true, false, true);
  NimBLEDevice::setSecurityIOCap(BLE_HS_IO_NO_INPUT_OUTPUT);
  NimBLEScan *scan = NimBLEDevice::getScan();
  if (scan) {
    scan->setScanCallbacks(&bleScanCb, false);
    scan->setActiveScan(true);
    scan->setInterval(97);
    scan->setWindow(37);
    scan->setMaxResults(0);
  }
  bleInitialized = true;
  Serial.printf("[ble] NimBLE initialized; paired=%s (%s)\n",
                blePairedMac.isEmpty() ? "none" : blePairedMac.c_str(),
                blePairedName.c_str());
  return true;
}

static void bleShutdownForOta() {
  if (!bleInitialized || bleDeinitializedForOta) return;
  bleDeinitializedForOta = true;
  bleScanning = false;
  bleConnected = false;
  NimBLEScan *scan = NimBLEDevice::getScan();
  if (scan && scan->isScanning()) scan->stop();
  if (bleClient && bleClient->isConnected()) bleClient->disconnect();
  NimBLEDevice::deinit(true);
  bleClient = nullptr;
  bleInitialized = false;
  Serial.println("[ble] Deinitialized NimBLE for OTA");
}

static bool bleConnectAndSubscribe(const String &mac, uint8_t addrType, const String &nameHint) {
  if (!initBleShutter()) {
    bleLastError = "ble_init_failed";
    return false;
  }
  String normMac = normalizeBleMac(mac);
  if (normMac.isEmpty()) {
    bleLastError = "missing_mac";
    return false;
  }

  NimBLEScan *scan = NimBLEDevice::getScan();
  if (scan && scan->isScanning()) {
    scan->stop();
    bleScanning = false;
  }

  if (bleClient && bleClient->isConnected()) {
    bleClient->disconnect();
    delay(40);
  }

  NimBLEAddress addr(normMac.c_str(), addrType > 1 ? 1 : addrType);
  if (!bleClient) {
    bleClient = NimBLEDevice::getClientByPeerAddress(addr);
    if (!bleClient) {
      bleClient = NimBLEDevice::createClient(addr);
    }
    if (!bleClient) {
      bleLastError = "ble_client_oom";
      return false;
    }
    bleClient->setClientCallbacks(&bleClientCb, false);
    bleClient->setConnectionParams(12, 24, 0, 200);
    bleClient->setConnectTimeout(4500);
  } else {
    bleClient->setPeerAddress(addr);
  }

  feedBridgeWatchdog();
  if (!bleClient->connect(addr, true)) {
    bleConnected = false;
    bleLastError = "ble_connect_failed";
    return false;
  }
  feedBridgeWatchdog();

  // AB Shutter3 typically requires encrypted bonded HID link
  if (!bleClient->secureConnection()) {
    bleLastError = "ble_security_warn";
  }

  NimBLERemoteService *hidSvc = bleClient->getService(NimBLEUUID((uint16_t)0x1812));
  if (!hidSvc) {
    bleLastError = "no_hid_service";
    bleClient->disconnect();
    bleConnected = false;
    return false;
  }

  int subCount = 0;
  const std::vector<NimBLERemoteCharacteristic *> &chars = hidSvc->getCharacteristics(true);
  for (size_t i = 0; i < chars.size(); i++) {
    NimBLERemoteCharacteristic *c = chars[i];
    if (!c) continue;
    if (c->getUUID().equals(NimBLEUUID((uint16_t)0x2A4D)) && c->canNotify()) {
      if (c->subscribe(true, onBleHidNotifyCb, true)) {
        subCount++;
      }
    }
  }
  if (subCount == 0) {
    bleLastError = "no_hid_reports";
    bleClient->disconnect();
    bleConnected = false;
    return false;
  }

  bleConnected = true;
  bleLastError = "";
  saveBleShutterConfig(normMac, addrType, nameHint.isEmpty() ? blePairedName : nameHint);
  Serial.printf("[ble] Connected & subscribed to %s (%d HID report chars)\n", normMac.c_str(), subCount);
  return true;
}

static bool bleIsShutterMatch(const String &name, bool hasHid) {
  String low = name;
  low.toLowerCase();
  return low.indexOf("shutter") >= 0 || low.indexOf("ab ") >= 0 || low.indexOf("selfie") >= 0 || hasHid;
}

struct BleScanEntry {
  String mac;
  uint8_t addrType;
  int rssi;
  String name;
  bool isShutter;
};

static bool bleScanDevicesJson(uint32_t durationMs, String &outJson, BleScanEntry *autoPickOut = nullptr) {
  if (!initBleShutter()) {
    outJson = "{\"ok\":false,\"error\":\"ble_init_failed\"}";
    return false;
  }
  NimBLEScan *scan = NimBLEDevice::getScan();
  if (!scan) {
    outJson = "{\"ok\":false,\"error\":\"ble_scan_unavailable\"}";
    return false;
  }
  if (scan->isScanning()) {
    scan->stop();
    bleScanning = false;
    delay(20);
  }
  scan->setScanCallbacks(nullptr, false);
  scan->setActiveScan(true);
  scan->setMaxResults(20);
  bleScanning = true;
  feedBridgeWatchdog();
  NimBLEScanResults results = scan->getResults(durationMs, false);
  feedBridgeWatchdog();
  bleScanning = false;
  scan->setScanCallbacks(&bleScanCb, false);
  scan->setMaxResults(0);

  int count = results.getCount();
  String arr = "[";
  int kept = 0;
  int bestScore = -9999;
  for (int i = 0; i < count && kept < 16; i++) {
    const NimBLEAdvertisedDevice *dev = results.getDevice(i);
    if (!dev) continue;
    String name = dev->haveName() ? String(dev->getName().c_str()) : String("");
    bool hasHid = dev->isAdvertisingService(NimBLEUUID((uint16_t)0x1812));
    if (name.isEmpty() && !hasHid) continue;

    String mac = normalizeBleMac(String(dev->getAddress().toString().c_str()));
    uint8_t addrType = dev->getAddressType();
    int rssi = dev->getRSSI();
    bool isShutter = bleIsShutterMatch(name, hasHid);

    if (autoPickOut && isShutter) {
      int score = rssi + (name.indexOf("Shutter") >= 0 || name.indexOf("SHUTTER") >= 0 ? 100 : 0) + (hasHid ? 40 : 0);
      if (score > bestScore) {
        bestScore = score;
        autoPickOut->mac = mac;
        autoPickOut->addrType = addrType;
        autoPickOut->rssi = rssi;
        autoPickOut->name = name;
        autoPickOut->isShutter = true;
      }
    }

    if (kept > 0) arr += ",";
    arr += "{\"mac\":\"" + jsonEscape(mac) + "\"" +
           ",\"addrType\":" + String(addrType) +
           ",\"rssi\":" + String(rssi) +
           ",\"name\":\"" + jsonEscape(name) + "\"" +
           ",\"hasHid\":" + String(hasHid ? "true" : "false") +
           ",\"isShutter\":" + String(isShutter ? "true" : "false") + "}";
    kept++;
  }
  arr += "]";
  scan->clearResults();
  outJson = "{\"ok\":true,\"count\":" + String(kept) + ",\"devices\":" + arr + "}";
  return true;
}

static void pollBleShutter(bool blockScanAndConnect) {
  if (!bleInitialized || bleDeinitializedForOta) return;
  if (bleClient && bleConnected && !bleClient->isConnected()) {
    bleConnected = false;
  }
  if (blockScanAndConnect) return;

  uint32_t now = millis();
  if (bleReconnectPending && !blePairedMac.isEmpty() && !bleConnected) {
    bleReconnectPending = false;
    if ((now - bleLastConnTryMs) >= 1500) {
      bleLastConnTryMs = now;
      bleConnectAndSubscribe(blePairedMac, bleReconnectAddrType, blePairedName);
    }
    return;
  }

  if (!blePairedMac.isEmpty() && !bleConnected && !bleScanning && (now - bleLastScanTryMs) >= 4500) {
    bleLastScanTryMs = now;
    NimBLEScan *scan = NimBLEDevice::getScan();
    if (scan) {
      scan->setScanCallbacks(&bleScanCb, false);
      scan->setActiveScan(false);
      scan->setMaxResults(0);
      if (scan->start(2000, false)) {
        bleScanning = true;
      }
    }
  }
}

static String buildBleStatusJson() {
  return String("{\"enabled\":true") +
         ",\"pairedMac\":\"" + jsonEscape(blePairedMac) + "\"" +
         ",\"pairedName\":\"" + jsonEscape(blePairedName) + "\"" +
         ",\"addrType\":" + String(blePairedAddrType) +
         ",\"connected\":" + String(bleConnected ? "true" : "false") +
         ",\"scanning\":" + String(bleScanning ? "true" : "false") +
         ",\"pressCount\":" + String(blePressCount) +
         ",\"lastBtn\":\"" + jsonEscape(bleLastBtn) + "\"" +
         ",\"lastReportHex\":\"" + jsonEscape(bleLastReportHex) + "\"" +
         ",\"lastError\":\"" + jsonEscape(bleLastError) + "\"}";
}
#endif
