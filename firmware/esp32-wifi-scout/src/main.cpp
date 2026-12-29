#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <Update.h>
#include <NimBLEDevice.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <esp_ota_ops.h>
#include <mbedtls/base64.h>
#include <algorithm>
#include <vector>

#ifndef FW_VERSION
#define FW_VERSION "1.3.0"
#endif

static const int PIN_FLASH_LED  = 4;
static const int PIN_STATUS_LED = 33; // Active LOW on AI-Thinker ESP32-CAM

static const char *DEFAULT_HOME_SSID = "";
static const char *DEFAULT_HOSTNAME  = "pocket-solar-scout";
static const char *DEFAULT_MQTT_HOST = "pocket-cloud.local";
static const int   DEFAULT_MQTT_PORT = 1883;
static const int   DEFAULT_FAILBACK  = 600;
static const char *AP_PORTAL_SSID    = "PocketScout-Setup";

static const char *SCOUT_SERVICE_UUID  = "a7c45c00-6e8a-4d2c-9f1b-0000c1057e01";
static const char *SCOUT_RX_UUID       = "a7c45c01-6e8a-4d2c-9f1b-0000c1057e01";
static const char *SCOUT_TX_UUID       = "a7c45c02-6e8a-4d2c-9f1b-0000c1057e01";
static const char *SCOUT_STATUS_UUID   = "a7c45c03-6e8a-4d2c-9f1b-0000c1057e01";
static const char *SCOUT_OTA_DATA_UUID = "a7c45c04-6e8a-4d2c-9f1b-0000c1057e01";

struct Config {
  String homeSsid;
  String homePass;
  String hostname;
  String mqttHost;
  int mqttPort;
  String targetSsid;
  String targetPass;
  int failbackSec;
};

Preferences prefs;
WebServer webServer(80);
DNSServer dnsServer;
WiFiClient wifiMqttClient;
PubSubClient mqttClient(wifiMqttClient);

Config cfg;
String wifiMode = "home"; // "home" | "ap_client" | "ap_portal" | "idle"
volatile int lastStaDisconnectReason = 0;
bool mdnsStarted = false;
bool otaMarkedValid = false;
bool otaUploadInProgress = false;
bool otaUploadHadData = false;
String otaErrorMsg = "";
String serialBuf = "";
String lastStatusMsg = "Booting";

uint32_t lastWifiRetryMs = 0;
uint32_t lastMqttAttemptMs = 0;
uint32_t lastHeartbeatMs = 0;
uint32_t lastStatusCharMs = 0;
uint32_t lastBleDisconnectMs = 0;

// Autonomous AP polling state
int pollIntervalSec = 0;
String pollUrl = "";
String pollMethod = "GET";
String pollTopic = "solar";
uint32_t lastPollMs = 0;

// BLE Server state
NimBLEServer *pBleServer = nullptr;
NimBLECharacteristic *pRxChar = nullptr;
NimBLECharacteristic *pTxChar = nullptr;
NimBLECharacteristic *pStatusChar = nullptr;
NimBLECharacteristic *pOtaDataChar = nullptr;

// BLE-OTA 4 KB staging buffer
static uint8_t otaStageBuf[4096];
volatile size_t otaStageLen = 0;
bool bleOtaActive = false;
size_t bleOtaExpectedOffset = 0;
size_t bleOtaTotalSize = 0;

volatile bool bleMasterConnected = false;
String bleMasterAddr = "";
volatile uint16_t negotiatedMtu = 23;
volatile uint16_t activeConnHandle = BLE_HS_CONN_HANDLE_NONE;

portMUX_TYPE bleMux = portMUX_INITIALIZER_UNLOCKED;
String rxAccum = "";
std::vector<String> pendingBleCmds;

// BLE Central / GATT Client state
static const size_t NOTIFY_RING_SIZE = 64;
struct NotifyEntry {
  uint32_t tsMs;
  String service;
  String characteristic;
  String hex;
  size_t length;
  bool isNotify;
};
portMUX_TYPE notifyMux = portMUX_INITIALIZER_UNLOCKED;
NotifyEntry notifyRing[NOTIFY_RING_SIZE];
size_t notifyHead = 0;
size_t notifyCount = 0;

NimBLEClient *bleClient = nullptr;
String blePeerAddr = "";
int blePeerAddrType = -1;

// --- Helpers ---

void setStatusLed(bool on) {
  digitalWrite(PIN_STATUS_LED, on ? LOW : HIGH);
}

void setFlashLed(int duty) {
  ledcWrite(PIN_FLASH_LED, constrain(duty, 0, 255));
}

String toHex(const uint8_t *data, size_t len) {
  static const char hexChars[] = "0123456789abcdef";
  String out;
  out.reserve(len * 2);
  for (size_t i = 0; i < len; i++) {
    out += hexChars[(data[i] >> 4) & 0x0F];
    out += hexChars[data[i] & 0x0F];
  }
  return out;
}

String toAsciiPreview(const uint8_t *data, size_t len) {
  String out;
  out.reserve(len);
  for (size_t i = 0; i < len; i++) {
    uint8_t c = data[i];
    out += (c >= 32 && c <= 126) ? (char)c : '.';
  }
  return out;
}

String toBase64(const uint8_t *data, size_t len) {
  if (!len) return "";
  size_t outLen = ((len + 2) / 3) * 4 + 4;
  std::vector<unsigned char> buf(outLen, 0);
  size_t actualLen = 0;
  if (mbedtls_base64_encode(buf.data(), buf.size(), &actualLen, data, len) != 0) {
    return "";
  }
  return String((const char *)buf.data(), actualLen);
}

bool isBlePeerConnected() {
  return bleClient != nullptr && bleClient->isConnected();
}

bool parseHexBytes(const String &hexIn, std::vector<uint8_t> &out) {
  out.clear();
  String cleaned;
  cleaned.reserve(hexIn.length());
  for (size_t i = 0; i < hexIn.length(); i++) {
    char c = hexIn[i];
    if (c == ' ' || c == ':' || c == '-' || c == '\t' || c == '\r' || c == '\n') continue;
    if (c == '0' && i + 1 < hexIn.length() && (hexIn[i + 1] == 'x' || hexIn[i + 1] == 'X')) {
      i++;
      continue;
    }
    if (!isxdigit((unsigned char)c)) return false;
    cleaned += c;
  }
  if (cleaned.length() == 0 || (cleaned.length() % 2) != 0) return false;
  out.reserve(cleaned.length() / 2);
  for (size_t i = 0; i < cleaned.length(); i += 2) {
    char pair[3] = { cleaned[i], cleaned[i + 1], 0 };
    out.push_back((uint8_t)strtoul(pair, nullptr, 16));
  }
  return true;
}

String htmlEscape(const String &in) {
  String out = in;
  out.replace("&", "&amp;");
  out.replace("<", "&lt;");
  out.replace(">", "&gt;");
  out.replace("\"", "&quot;");
  return out;
}

String getRunningPartitionLabel() {
  const esp_partition_t *part = esp_ota_get_running_partition();
  return part ? String(part->label) : String("unknown");
}

String getBleMacString() {
  return String(NimBLEDevice::getAddress().toString().c_str());
}

String mqttTopic(const char *suffix) {
  return String("pocketcloud/wifi-scout/") + cfg.hostname + "/" + suffix;
}

String encTypeName(wifi_auth_mode_t m) {
  switch (m) {
    case WIFI_AUTH_OPEN: return "OPEN";
    case WIFI_AUTH_WEP: return "WEP";
    case WIFI_AUTH_WPA_PSK: return "WPA_PSK";
    case WIFI_AUTH_WPA2_PSK: return "WPA2_PSK";
    case WIFI_AUTH_WPA_WPA2_PSK: return "WPA_WPA2_PSK";
    case WIFI_AUTH_WPA2_ENTERPRISE: return "WPA2_ENT";
    case WIFI_AUTH_WPA3_PSK: return "WPA3_PSK";
    case WIFI_AUTH_WPA2_WPA3_PSK: return "WPA2_WPA3_PSK";
    default: return "OTHER";
  }
}

void sendJsonDoc(int code, JsonDocument &doc) {
  String payload;
  serializeJson(doc, payload);
  webServer.sendHeader("Cache-Control", "no-store");
  webServer.send(code, "application/json", payload);
}

void sendJsonError(int code, const String &msg) {
  JsonDocument doc;
  doc["ok"] = false;
  doc["error"] = msg;
  sendJsonDoc(code, doc);
}

// --- NVS Config ---

void loadConfig() {
  prefs.begin("wifiscout", true);
  cfg.homeSsid    = prefs.getString("home_ssid", DEFAULT_HOME_SSID);
  cfg.homePass    = prefs.getString("home_pass", "");
  cfg.hostname    = prefs.getString("hostname", DEFAULT_HOSTNAME);
  cfg.mqttHost    = prefs.getString("mqtt_host", DEFAULT_MQTT_HOST);
  cfg.mqttPort    = prefs.getInt("mqtt_port", DEFAULT_MQTT_PORT);
  cfg.targetSsid  = prefs.getString("target_ssid", "");
  cfg.targetPass  = prefs.getString("target_pass", "");
  cfg.failbackSec = prefs.getInt("failback_sec", DEFAULT_FAILBACK);
  prefs.end();

  cfg.hostname.trim();
  if (cfg.hostname.isEmpty()) cfg.hostname = DEFAULT_HOSTNAME;
  cfg.mqttHost.trim();
  if (cfg.mqttHost.isEmpty()) cfg.mqttHost = DEFAULT_MQTT_HOST;
  if (cfg.mqttPort <= 0 || cfg.mqttPort > 65535) cfg.mqttPort = DEFAULT_MQTT_PORT;
  if (cfg.failbackSec < 30) cfg.failbackSec = DEFAULT_FAILBACK;
}

void saveConfig() {
  prefs.begin("wifiscout", false);
  prefs.putString("home_ssid", cfg.homeSsid);
  prefs.putString("home_pass", cfg.homePass);
  prefs.putString("hostname", cfg.hostname);
  prefs.putString("mqtt_host", cfg.mqttHost);
  prefs.putInt("mqtt_port", cfg.mqttPort);
  prefs.putString("target_ssid", cfg.targetSsid);
  prefs.putString("target_pass", cfg.targetPass);
  prefs.putInt("failback_sec", cfg.failbackSec);
  prefs.end();
}

// --- Status & BLE TX ---

void buildStatusJson(JsonDocument &doc) {
  bool apPortal = (wifiMode == "ap_portal");
  bool staConn = (!apPortal && WiFi.status() == WL_CONNECTED);

  doc["ok"] = true;
  doc["online"] = true;
  doc["device"] = "esp32-cam-wifi-scout";
  doc["version"] = FW_VERSION;
  doc["hostname"] = cfg.hostname;
  doc["wifiMode"] = wifiMode;
  doc["wifiConnected"] = staConn;
  doc["ssid"] = apPortal ? String(AP_PORTAL_SSID) : (staConn ? WiFi.SSID() : String(""));
  doc["bssid"] = staConn ? WiFi.BSSIDstr() : String("");
  doc["ip"] = apPortal ? WiFi.softAPIP().toString() : WiFi.localIP().toString();
  doc["gateway"] = staConn ? WiFi.gatewayIP().toString() : String("");
  doc["subnet"] = staConn ? WiFi.subnetMask().toString() : String("");
  doc["channel"] = staConn ? WiFi.channel() : 0;
  doc["rssi"] = staConn ? WiFi.RSSI() : 0;
  doc["mac"] = WiFi.macAddress();
  doc["bleMac"] = getBleMacString();
  doc["bleMasterConnected"] = (bool)bleMasterConnected;
  doc["bleMasterAddr"] = bleMasterConnected ? bleMasterAddr : String("");
  doc["mtu"] = (int)negotiatedMtu;
  doc["runningPartition"] = getRunningPartitionLabel();
  doc["freeHeap"] = ESP.getFreeHeap();
  doc["minFreeHeap"] = ESP.getMinFreeHeap();
  doc["psramFound"] = psramFound();
  doc["psramSize"] = psramFound() ? ESP.getPsramSize() : 0;
  doc["freePsram"] = psramFound() ? ESP.getFreePsram() : 0;
  doc["mqttConnected"] = mqttClient.connected();
  doc["mqttHost"] = cfg.mqttHost;
  doc["mqttPort"] = cfg.mqttPort;
  doc["pollActive"] = (pollIntervalSec > 0 && pollUrl.length() > 0);
  doc["pollUrl"] = pollUrl;
  doc["pollIntervalSec"] = pollIntervalSec;
  doc["failbackSec"] = cfg.failbackSec;
  doc["uptimeSec"] = millis() / 1000UL;
  doc["bleOtaSupported"] = true;
  doc["bleOtaActive"] = bleOtaActive;
  doc["bleCentralSupported"] = true;
  doc["blePeerConnected"] = isBlePeerConnected();
  doc["blePeerAddr"] = isBlePeerConnected() ? blePeerAddr : String("");
  doc["otaUrl"] = String("http://") + (apPortal ? WiFi.softAPIP().toString() : WiFi.localIP().toString()) + "/update";
  doc["status"] = lastStatusMsg;
}

void updateBleStatusChar(bool notifyMaster) {
  if (!pStatusChar) return;
  JsonDocument doc;
  doc["wifiMode"] = wifiMode;
  doc["ssid"] = (wifiMode == "ap_portal") ? String(AP_PORTAL_SSID) : WiFi.SSID();
  doc["ip"] = (wifiMode == "ap_portal") ? WiFi.softAPIP().toString() : WiFi.localIP().toString();
  doc["gateway"] = WiFi.gatewayIP().toString();
  doc["rssi"] = (WiFi.status() == WL_CONNECTED) ? WiFi.RSSI() : 0;
  doc["partition"] = getRunningPartitionLabel();
  doc["uptimeSec"] = millis() / 1000UL;
  String compact;
  serializeJson(doc, compact);
  pStatusChar->setValue((const uint8_t *)compact.c_str(), compact.length());
  if (notifyMaster && bleMasterConnected) {
    pStatusChar->notify();
  }
}

void sendBleJson(JsonDocument &doc) {
  if (!pTxChar || !bleMasterConnected) return;
  String out;
  serializeJson(doc, out);
  out += "\n";

  int chunkMax = min(180, max(20, (int)negotiatedMtu - 3));
  size_t total = out.length();
  size_t offset = 0;
  while (offset < total && bleMasterConnected) {
    size_t len = min((size_t)chunkMax, total - offset);
    pTxChar->notify((const uint8_t *)(out.c_str() + offset), len);
    offset += len;
    if (offset < total) delay(12);
  }
}

// --- NimBLE Server Callbacks ---

class ScoutServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer *pServer, NimBLEConnInfo &connInfo) override {
    bleMasterConnected = true;
    activeConnHandle = connInfo.getConnHandle();
    negotiatedMtu = connInfo.getMTU();
    portENTER_CRITICAL(&bleMux);
    bleMasterAddr = String(connInfo.getAddress().toString().c_str());
    rxAccum = "";
    portEXIT_CRITICAL(&bleMux);
    Serial.printf("[ble] Master connected: %s (MTU=%u)\n", bleMasterAddr.c_str(), (unsigned int)negotiatedMtu);
  }

  void onDisconnect(NimBLEServer *pServer, NimBLEConnInfo &connInfo, int reason) override {
    bleMasterConnected = false;
    activeConnHandle = BLE_HS_CONN_HANDLE_NONE;
    lastBleDisconnectMs = millis();
    Serial.printf("[ble] Master disconnected (reason=%d), restarting advertising\n", reason);
    NimBLEDevice::startAdvertising();
  }

  void onMTUChange(uint16_t MTU, NimBLEConnInfo &connInfo) override {
    negotiatedMtu = MTU;
    Serial.printf("[ble] MTU updated: %u\n", (unsigned int)MTU);
  }
};

class ScoutRxCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *pCharacteristic, NimBLEConnInfo &connInfo) override {
    NimBLEAttValue val = pCharacteristic->getValue();
    if (!val.size()) return;

    portENTER_CRITICAL(&bleMux);
    for (size_t i = 0; i < val.size(); i++) {
      char c = (char)val[i];
      if (c == '\r') continue;
      if (c == '\n') {
        if (rxAccum.length() > 0 && pendingBleCmds.size() < 8) {
          pendingBleCmds.push_back(rxAccum);
        }
        rxAccum = "";
      } else if (rxAccum.length() < 4096) {
        rxAccum += c;
      }
    }
    portEXIT_CRITICAL(&bleMux);
  }
};

uint32_t computeCrc32(const uint8_t *data, size_t len) {
  uint32_t crc = 0xFFFFFFFFUL;
  for (size_t i = 0; i < len; i++) {
    crc ^= data[i];
    for (int b = 0; b < 8; b++) {
      if (crc & 1) crc = (crc >> 1) ^ 0xEDB88320UL;
      else crc >>= 1;
    }
  }
  return ~crc;
}

String formatHex32(uint32_t v) {
  char buf[9];
  snprintf(buf, sizeof(buf), "%08lx", (unsigned long)v);
  return String(buf);
}

class ScoutOtaDataCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *pCharacteristic, NimBLEConnInfo &connInfo) override {
    NimBLEAttValue val = pCharacteristic->getValue();
    if (!val.size()) return;

    portENTER_CRITICAL(&bleMux);
    if (otaStageLen + val.size() <= sizeof(otaStageBuf)) {
      memcpy(otaStageBuf + otaStageLen, val.data(), val.size());
      otaStageLen += val.size();
    } else {
      otaStageLen = sizeof(otaStageBuf) + 1; // overflow sentinel caught by ota_commit
    }
    portEXIT_CRITICAL(&bleMux);
  }
};

void initBleSlave() {
  NimBLEDevice::init(cfg.hostname.c_str());
  NimBLEDevice::setMTU(512);

  pBleServer = NimBLEDevice::createServer();
  pBleServer->setCallbacks(new ScoutServerCallbacks());

  NimBLEService *pSvc = pBleServer->createService(SCOUT_SERVICE_UUID);
  pRxChar = pSvc->createCharacteristic(SCOUT_RX_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR);
  pRxChar->setCallbacks(new ScoutRxCallbacks());
  pTxChar = pSvc->createCharacteristic(SCOUT_TX_UUID, NIMBLE_PROPERTY::NOTIFY);
  pStatusChar = pSvc->createCharacteristic(SCOUT_STATUS_UUID, NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::NOTIFY);
  pOtaDataChar = pSvc->createCharacteristic(SCOUT_OTA_DATA_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR);
  pOtaDataChar->setCallbacks(new ScoutOtaDataCallbacks());
  pSvc->start();

  updateBleStatusChar(false);

  NimBLEAdvertising *pAdv = NimBLEDevice::getAdvertising();
  NimBLEAdvertisementData advData;
  advData.setFlags(BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP);
  advData.setCompleteServices(NimBLEUUID(SCOUT_SERVICE_UUID));
  pAdv->setAdvertisementData(advData);

  NimBLEAdvertisementData scanResp;
  scanResp.setName(cfg.hostname.c_str());
  pAdv->setScanResponseData(scanResp);

  pAdv->start();
  Serial.printf("[ble] Slave advertising '%s' (%s) svc=%s\n",
                cfg.hostname.c_str(), getBleMacString().c_str(), SCOUT_SERVICE_UUID);
}

void disconnectBlePeer() {
  if (bleClient) {
    if (bleClient->isConnected()) {
      bleClient->disconnect();
    }
    NimBLEDevice::deleteClient(bleClient);
    bleClient = nullptr;
    blePeerAddr = "";
    blePeerAddrType = -1;
  }
}

void pushNotification(const String &svcUuid, const String &chrUuid, const uint8_t *data, size_t len, bool isNotify) {
  String hexStr = toHex(data, len);
  uint32_t nowMs = millis();

  portENTER_CRITICAL(&notifyMux);
  size_t idx = (notifyHead + notifyCount) % NOTIFY_RING_SIZE;
  if (notifyCount == NOTIFY_RING_SIZE) {
    notifyHead = (notifyHead + 1) % NOTIFY_RING_SIZE;
  } else {
    notifyCount++;
  }
  notifyRing[idx].tsMs = nowMs;
  notifyRing[idx].service = svcUuid;
  notifyRing[idx].characteristic = chrUuid;
  notifyRing[idx].hex = hexStr;
  notifyRing[idx].length = len;
  notifyRing[idx].isNotify = isNotify;
  portEXIT_CRITICAL(&notifyMux);
}

void bleNotifyCallback(NimBLERemoteCharacteristic *pChr, uint8_t *pData, size_t length, bool isNotify) {
  String chrUuid = pChr ? String(pChr->getUUID().toString().c_str()) : String("");
  String svcUuid = "";
  if (pChr && pChr->getRemoteService()) {
    svcUuid = String(pChr->getRemoteService()->getUUID().toString().c_str());
  }
  pushNotification(svcUuid, chrUuid, pData, length, isNotify);
}

void runBleScanToJson(int durationSec, bool activeScan, const String &filterText, JsonDocument &doc) {
  durationSec = constrain(durationSec, 1, 30);
  NimBLEScan *scan = NimBLEDevice::getScan();
  scan->setActiveScan(activeScan);
  scan->setInterval(100);
  scan->setWindow(80);
  scan->clearResults();

  NimBLEScanResults results = scan->getResults((uint32_t)durationSec * 1000U, false);
  String filterLower = filterText;
  filterLower.toLowerCase();

  doc["ok"] = true;
  doc["durationSec"] = durationSec;
  doc["active"] = activeScan;
  doc["totalSeen"] = results.getCount();
  JsonArray devices = doc["devices"].to<JsonArray>();

  int matched = 0;
  for (int i = 0; i < results.getCount(); i++) {
    const NimBLEAdvertisedDevice *dev = results.getDevice(i);
    if (!dev) continue;

    String addr = String(dev->getAddress().toString().c_str());
    String name = String(dev->getName().c_str());

    if (filterLower.length() > 0) {
      String addrLower = addr;
      String nameLower = name;
      addrLower.toLowerCase();
      nameLower.toLowerCase();
      if (addrLower.indexOf(filterLower) < 0 && nameLower.indexOf(filterLower) < 0) {
        continue;
      }
    }

    JsonObject item = devices.add<JsonObject>();
    item["address"] = addr;
    item["addrType"] = dev->getAddress().getType();
    item["name"] = name;
    item["rssi"] = dev->getRSSI();
    item["connectable"] = dev->isConnectable();
    if (dev->haveTXPower()) {
      item["txPower"] = dev->getTXPower();
    } else {
      item["txPower"] = nullptr;
    }

    if (dev->haveManufacturerData()) {
      std::string mfg = dev->getManufacturerData();
      item["manufacturerDataHex"] = toHex((const uint8_t *)mfg.data(), mfg.size());
    } else {
      item["manufacturerDataHex"] = "";
    }

    JsonArray svcUuids = item["serviceUUIDs"].to<JsonArray>();
    uint8_t svcCount = dev->getServiceUUIDCount();
    for (uint8_t j = 0; j < svcCount; j++) {
      svcUuids.add(dev->getServiceUUID(j).toString().c_str());
    }

    JsonObject svcData = item["serviceData"].to<JsonObject>();
    uint8_t sdCount = dev->getServiceDataCount();
    for (uint8_t j = 0; j < sdCount; j++) {
      std::string sd = dev->getServiceData(j);
      String sdUuid = String(dev->getServiceDataUUID(j).toString().c_str());
      svcData[sdUuid] = toHex((const uint8_t *)sd.data(), sd.size());
    }

    const std::vector<uint8_t> &raw = dev->getPayload();
    item["rawPayloadHex"] = toHex(raw.data(), raw.size());
    matched++;
  }
  doc["count"] = matched;
  scan->clearResults();
}

void buildGattTree(JsonDocument &doc) {
  doc["ok"] = true;
  doc["address"] = blePeerAddr;
  doc["addrType"] = blePeerAddrType;
  JsonArray servicesArr = doc["services"].to<JsonArray>();

  const std::vector<NimBLERemoteService *> &svcs = bleClient->getServices(true);
  for (size_t i = 0; i < svcs.size(); i++) {
    NimBLERemoteService *svc = svcs[i];
    if (!svc) continue;
    JsonObject svcObj = servicesArr.add<JsonObject>();
    svcObj["uuid"] = svc->getUUID().toString().c_str();
    JsonArray charsArr = svcObj["characteristics"].to<JsonArray>();

    const std::vector<NimBLERemoteCharacteristic *> &chrs = svc->getCharacteristics(true);
    for (size_t j = 0; j < chrs.size(); j++) {
      NimBLERemoteCharacteristic *chr = chrs[j];
      if (!chr) continue;
      JsonObject cObj = charsArr.add<JsonObject>();
      cObj["uuid"] = chr->getUUID().toString().c_str();
      cObj["handle"] = chr->getHandle();
      cObj["canRead"] = chr->canRead();
      cObj["canWrite"] = chr->canWrite();
      cObj["canWriteNoResponse"] = chr->canWriteNoResponse();
      cObj["canNotify"] = chr->canNotify();
      cObj["canIndicate"] = chr->canIndicate();
    }
  }
}

bool connectBlePeer(const String &address, int addrType, int timeoutMs, String &errOut) {
  String addrTrim = address;
  addrTrim.trim();
  if (addrTrim.length() < 11) {
    errOut = "Invalid BLE MAC address";
    return false;
  }

  disconnectBlePeer();

  bleClient = NimBLEDevice::createClient();
  if (!bleClient) {
    errOut = "Failed to allocate NimBLEClient";
    return false;
  }
  bleClient->setConnectTimeout((uint32_t)constrain(timeoutMs, 2000, 30000));

  bool connected = false;
  int usedType = addrType;
  if (addrType == 0 || addrType == 1) {
    NimBLEAddress target(addrTrim.c_str(), (uint8_t)addrType);
    connected = bleClient->connect(target);
  } else {
    NimBLEAddress pubAddr(addrTrim.c_str(), BLE_ADDR_PUBLIC);
    connected = bleClient->connect(pubAddr);
    usedType = BLE_ADDR_PUBLIC;
    if (!connected) {
      NimBLEAddress rndAddr(addrTrim.c_str(), BLE_ADDR_RANDOM);
      connected = bleClient->connect(rndAddr);
      usedType = BLE_ADDR_RANDOM;
    }
  }

  if (!connected) {
    NimBLEDevice::deleteClient(bleClient);
    bleClient = nullptr;
    errOut = String("BLE connect failed to ") + addrTrim;
    return false;
  }

  blePeerAddr = addrTrim;
  blePeerAddrType = usedType;
  return true;
}

NimBLERemoteCharacteristic *resolveCharacteristic(const String &svcStr, const String &chrStr, String &errOut) {
  if (!isBlePeerConnected()) {
    errOut = "No active BLE peer connected";
    return nullptr;
  }
  NimBLERemoteService *svc = bleClient->getService(NimBLEUUID(svcStr.c_str()));
  if (!svc) {
    errOut = String("Service not found: ") + svcStr;
    return nullptr;
  }
  NimBLERemoteCharacteristic *chr = svc->getCharacteristic(NimBLEUUID(chrStr.c_str()));
  if (!chr) {
    errOut = String("Characteristic not found: ") + chrStr;
    return nullptr;
  }
  return chr;
}

void stopBleBeforeOta() {
  NimBLEScan *scan = NimBLEDevice::getScan();
  if (scan && scan->isScanning()) {
    scan->stop();
  }
  disconnectBlePeer();
  NimBLEAdvertising *pAdv = NimBLEDevice::getAdvertising();
  if (pAdv) pAdv->stop();
  if (pBleServer && bleMasterConnected && activeConnHandle != BLE_HS_CONN_HANDLE_NONE) {
    pBleServer->disconnect(activeConnHandle);
    delay(80);
  }
}

// --- Wi-Fi & mDNS Helpers ---

void startMdns() {
  if (mdnsStarted || wifiMode != "home" || WiFi.status() != WL_CONNECTED) return;
  if (MDNS.begin(cfg.hostname.c_str())) {
    MDNS.addService("http", "tcp", 80);
    MDNS.addService("pocketcloud-scout", "tcp", 80);
    mdnsStarted = true;
    Serial.printf("[mdns] Advertising http://%s.local/\n", cfg.hostname.c_str());
  }
}

void stopMdns() {
  if (mdnsStarted) {
    MDNS.end();
    mdnsStarted = false;
  }
}

void setupWebRoutes();

void startCaptivePortal() {
  wifiMode = "ap_portal";
  stopMdns();
  if (mqttClient.connected()) mqttClient.disconnect();
  lastStatusMsg = String("Setup AP: ") + AP_PORTAL_SSID;
  WiFi.mode(WIFI_AP);
  WiFi.softAP(AP_PORTAL_SSID);
  delay(100);
  dnsServer.start(53, "*", WiFi.softAPIP());
  setupWebRoutes();
  setStatusLed(true);
  Serial.printf("[portal] Connect to Wi-Fi '%s' and open http://%s/\n",
                AP_PORTAL_SSID, WiFi.softAPIP().toString().c_str());
}

bool connectHomeWifi(int timeoutMs = 15000) {
  if (cfg.homeSsid.isEmpty() || cfg.homePass.isEmpty()) {
    Serial.println("[wifi] No home Wi-Fi credentials configured yet.");
    return false;
  }
  wifiMode = "home";
  WiFi.setHostname(cfg.hostname.c_str());
  WiFi.mode(WIFI_STA);
  // Required for ESP32 Wi-Fi + BLE coexistence radio time-slicing
  WiFi.setSleep(true);
  WiFi.disconnect(false);
  delay(50);
  WiFi.begin(cfg.homeSsid.c_str(), cfg.homePass.c_str());

  Serial.printf("[wifi] Connecting home '%s'", cfg.homeSsid.c_str());
  uint32_t startMs = millis();
  while (WiFi.status() != WL_CONNECTED && (int)(millis() - startMs) < timeoutMs) {
    setStatusLed(((millis() / 200) % 2) == 0);
    delay(200);
    Serial.print(".");
  }
  Serial.println();

  setupWebRoutes();
  if (WiFi.status() == WL_CONNECTED) {
    lastStatusMsg = String("Home Online: ") + WiFi.localIP().toString();
    Serial.printf("[wifi] Connected home! IP=%s RSSI=%d\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
    startMdns();
    if (!otaMarkedValid) {
      esp_ota_mark_app_valid_cancel_rollback();
      otaMarkedValid = true;
    }
    setStatusLed(false);
    updateBleStatusChar(true);
    return true;
  }
  lastStatusMsg = "Home Wi-Fi reconnecting";
  setStatusLed(true);
  return true; // Stay in STA retry loop
}

bool joinForeignAp(const String &ssid, const String &pass, int timeoutMs, String &errOut) {
  String target = ssid;
  target.trim();
  if (target.isEmpty()) {
    errOut = "Missing target Wi-Fi SSID";
    return false;
  }

  if (mqttClient.connected()) mqttClient.disconnect();
  stopMdns();

  cfg.targetSsid = target;
  cfg.targetPass = pass;
  saveConfig();

  wifiMode = "ap_client";
  lastStaDisconnectReason = 0;
  WiFi.disconnect(true);
  delay(200);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(true);
  lastWifiRetryMs = millis();

  if (pass.isEmpty()) {
    WiFi.begin(target.c_str());
  } else {
    WiFi.begin(target.c_str(), pass.c_str());
  }

  uint32_t startMs = millis();
  int maxWait = constrain(timeoutMs, 3000, 30000);
  Serial.printf("[scout] Joining AP '%s'...", target.c_str());
  while (WiFi.status() != WL_CONNECTED && (int)(millis() - startMs) < maxWait) {
    delay(200);
    Serial.print(".");
  }
  Serial.println();

  if (WiFi.status() != WL_CONNECTED) {
    errOut = String("Failed to join AP '") + target + "' (status=" + String((int)WiFi.status()) +
             ", reason=" + String((int)lastStaDisconnectReason) + ")";
    lastStatusMsg = errOut;
    updateBleStatusChar(true);
    return false;
  }

  lastStatusMsg = String("Joined AP: ") + target + " (" + WiFi.localIP().toString() + ")";
  Serial.printf("[scout] Joined AP '%s' IP=%s GW=%s RSSI=%d\n",
                target.c_str(), WiFi.localIP().toString().c_str(),
                WiFi.gatewayIP().toString().c_str(), WiFi.RSSI());
  setStatusLed(false);
  updateBleStatusChar(true);
  return true;
}

// --- Core Scout Capabilities ---

void runWifiScanToJson(bool showHidden, JsonDocument &doc) {
  WiFi.scanDelete();
  if (wifiMode == "ap_portal") {
    WiFi.mode(WIFI_AP_STA);
  } else {
    if (WiFi.status() != WL_CONNECTED) {
      WiFi.disconnect(false);
      delay(150);
      lastWifiRetryMs = millis();
    }
    WiFi.mode(WIFI_STA);
    WiFi.setSleep(true);
  }

  int res = WiFi.scanNetworks(true, showHidden);
  if (res == -2) {
    WiFi.mode(WIFI_OFF);
    delay(150);
    WiFi.mode(WIFI_STA);
    WiFi.setSleep(true);
    delay(100);
    res = WiFi.scanNetworks(true, showHidden);
  }
  uint32_t startMs = millis();
  while (res == WIFI_SCAN_RUNNING && millis() - startMs < 15000UL) {
    delay(100);
    res = WiFi.scanComplete();
  }

  if (res < 0) {
    doc["ok"] = false;
    doc["error"] = String("Wi-Fi scan failed: ") + String(res);
    WiFi.scanDelete();
    return;
  }

  std::vector<int> idx(res);
  for (int i = 0; i < res; i++) idx[i] = i;
  std::sort(idx.begin(), idx.end(), [](int a, int b) {
    return WiFi.RSSI(a) > WiFi.RSSI(b);
  });

  int limit = min((int)idx.size(), 32);
  doc["ok"] = true;
  doc["totalSeen"] = res;
  doc["count"] = limit;
  JsonArray aps = doc["networks"].to<JsonArray>();
  for (int k = 0; k < limit; k++) {
    int i = idx[k];
    JsonObject o = aps.add<JsonObject>();
    String ssid = WiFi.SSID(i);
    o["ssid"] = ssid;
    o["bssid"] = WiFi.BSSIDstr(i);
    o["rssi"] = WiFi.RSSI(i);
    o["channel"] = WiFi.channel(i);
    o["enc"] = encTypeName(WiFi.encryptionType(i));
    o["hidden"] = ssid.isEmpty();
  }
  WiFi.scanDelete();
}

void runHttpFetchToJson(JsonVariantConst req, JsonDocument &doc) {
  String url = String((const char *)(req["url"] | ""));
  url.trim();
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    doc["ok"] = false;
    doc["error"] = "URL must start with http:// or https://";
    return;
  }

  String method = String((const char *)(req["method"] | "GET"));
  method.toUpperCase();
  String body = String((const char *)(req["body"] | ""));
  int maxBytes = constrain(req["maxBytes"] | 8192, 256, 32768);
  int timeoutMs = constrain(req["timeoutMs"] | 8000, 1000, 25000);

  HTTPClient http;
  http.setTimeout((uint16_t)timeoutMs);
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);

  WiFiClient plainClient;
  WiFiClientSecure tlsClient;
  bool started = false;
  if (url.startsWith("https://")) {
    tlsClient.setInsecure();
    started = http.begin(tlsClient, url);
  } else {
    started = http.begin(plainClient, url);
  }

  if (!started) {
    doc["ok"] = false;
    doc["error"] = "HTTPClient begin() failed";
    return;
  }

  if (req["headers"].is<JsonObjectConst>()) {
    for (JsonPairConst kv : req["headers"].as<JsonObjectConst>()) {
      http.addHeader(kv.key().c_str(), kv.value().as<const char *>());
    }
  }

  int status = -1;
  if (method == "POST") status = http.POST(body);
  else if (method == "PUT") status = http.PUT(body);
  else if (method == "DELETE") status = http.sendRequest("DELETE", body);
  else status = http.GET();

  if (status <= 0) {
    doc["ok"] = false;
    doc["statusCode"] = status;
    doc["error"] = http.errorToString(status);
    http.end();
    return;
  }

  String respBody = http.getString();
  bool truncated = false;
  if ((int)respBody.length() > maxBytes) {
    respBody = respBody.substring(0, maxBytes);
    truncated = true;
  }

  doc["ok"] = true;
  doc["url"] = url;
  doc["statusCode"] = status;
  doc["contentType"] = http.header("Content-Type");
  doc["length"] = respBody.length();
  doc["truncated"] = truncated;
  doc["body"] = respBody;
  http.end();
}

void runTcpProbeToJson(JsonVariantConst req, JsonDocument &doc) {
  String host = String((const char *)(req["host"] | ""));
  host.trim();
  if (host.isEmpty()) host = WiFi.gatewayIP().toString();
  if (host.isEmpty() || host == "0.0.0.0") {
    doc["ok"] = false;
    doc["error"] = "Missing target host/IP";
    return;
  }

  int timeoutMs = constrain(req["timeoutMs"] | 700, 100, 5000);
  std::vector<int> ports;
  if (req["ports"].is<JsonArrayConst>()) {
    for (JsonVariantConst p : req["ports"].as<JsonArrayConst>()) {
      int port = p.as<int>();
      if (port > 0 && port <= 65535) ports.push_back(port);
    }
  }
  if (ports.empty()) {
    ports = { 80, 443, 502, 1502, 8080, 8899, 6668, 20000 };
  }

  doc["ok"] = true;
  doc["host"] = host;
  JsonArray openArr = doc["openPorts"].to<JsonArray>();
  JsonObject resObj = doc["results"].to<JsonObject>();

  WiFiClient client;
  for (int port : ports) {
    bool open = client.connect(host.c_str(), (uint16_t)port, timeoutMs);
    if (open) {
      client.stop();
      openArr.add(port);
    }
    resObj[String(port)] = open;
  }
}

void runTcpExchangeToJson(JsonVariantConst req, JsonDocument &doc) {
  String host = String((const char *)(req["host"] | ""));
  host.trim();
  if (host.isEmpty()) host = WiFi.gatewayIP().toString();
  int port = req["port"] | 0;
  String hexStr = String((const char *)(req["hex"] | ""));
  int readMs = constrain(req["readMs"] | 1500, 100, 10000);
  int maxBytes = constrain(req["maxBytes"] | 1024, 32, 4096);

  if (host.isEmpty() || port <= 0 || port > 65535) {
    doc["ok"] = false;
    doc["error"] = "Invalid host or port";
    return;
  }

  std::vector<uint8_t> txBytes;
  if (hexStr.length() > 0 && !parseHexBytes(hexStr, txBytes)) {
    doc["ok"] = false;
    doc["error"] = "Invalid hex payload";
    return;
  }

  WiFiClient client;
  if (!client.connect(host.c_str(), (uint16_t)port, 3000)) {
    doc["ok"] = false;
    doc["error"] = String("TCP connect failed to ") + host + ":" + String(port);
    return;
  }

  if (!txBytes.empty()) {
    client.write(txBytes.data(), txBytes.size());
  }

  std::vector<uint8_t> rx;
  uint32_t startMs = millis();
  while ((int)(millis() - startMs) < readMs && (int)rx.size() < maxBytes) {
    while (client.available() && (int)rx.size() < maxBytes) {
      int b = client.read();
      if (b >= 0) rx.push_back((uint8_t)b);
    }
    if (!client.connected() && !client.available()) break;
    delay(15);
  }
  client.stop();

  doc["ok"] = true;
  doc["host"] = host;
  doc["port"] = port;
  doc["length"] = rx.size();
  doc["hex"] = toHex(rx.data(), rx.size());
  doc["ascii"] = toAsciiPreview(rx.data(), rx.size());
}

// --- Command Dispatcher (BLE & MQTT) ---

void executeJsonCommand(JsonVariantConst req, JsonDocument &resp) {
  String cmd = String((const char *)(req["cmd"] | ""));
  cmd.toLowerCase();
  String reqId = String((const char *)(req["id"] | ""));
  if (reqId.length() > 0) resp["id"] = reqId;
  resp["cmd"] = cmd;

  if (cmd == "status") {
    buildStatusJson(resp);
  } else if (cmd == "wifi_scan") {
    bool hidden = req["hidden"].isNull() ? true : (bool)req["hidden"];
    runWifiScanToJson(hidden, resp);
  } else if (cmd == "wifi_join") {
    String ssid = String((const char *)(req["ssid"] | ""));
    String pass = String((const char *)(req["pass"] | ""));
    int timeoutMs = req["timeoutMs"] | 15000;
    String err;
    if (joinForeignAp(ssid, pass, timeoutMs, err)) {
      resp["ok"] = true;
      resp["wifiMode"] = wifiMode;
      resp["ssid"] = WiFi.SSID();
      resp["bssid"] = WiFi.BSSIDstr();
      resp["ip"] = WiFi.localIP().toString();
      resp["gateway"] = WiFi.gatewayIP().toString();
      resp["subnet"] = WiFi.subnetMask().toString();
      resp["dns"] = WiFi.dnsIP().toString();
      resp["channel"] = WiFi.channel();
      resp["rssi"] = WiFi.RSSI();
    } else {
      resp["ok"] = false;
      resp["error"] = err;
      resp["disconnectReason"] = (int)lastStaDisconnectReason;
    }
  } else if (cmd == "wifi_home") {
    connectHomeWifi();
    buildStatusJson(resp);
  } else if (cmd == "wifi_idle") {
    wifiMode = "idle";
    if (mqttClient.connected()) mqttClient.disconnect();
    stopMdns();
    WiFi.disconnect(true);
    lastStatusMsg = "Wi-Fi idle";
    resp["ok"] = true;
    resp["wifiMode"] = wifiMode;
  } else if (cmd == "http_fetch") {
    runHttpFetchToJson(req, resp);
  } else if (cmd == "tcp_probe") {
    runTcpProbeToJson(req, resp);
  } else if (cmd == "tcp_exchange") {
    runTcpExchangeToJson(req, resp);
  } else if (cmd == "poll_set") {
    pollIntervalSec = constrain(req["intervalSec"] | 0, 0, 3600);
    pollUrl = String((const char *)(req["url"] | ""));
    pollMethod = String((const char *)(req["method"] | "GET"));
    pollTopic = String((const char *)(req["topic"] | "solar"));
    lastPollMs = 0;
    resp["ok"] = true;
    resp["intervalSec"] = pollIntervalSec;
    resp["url"] = pollUrl;
    resp["method"] = pollMethod;
    resp["topic"] = pollTopic;
  } else if (cmd == "led") {
    if (!req["flash"].isNull()) setFlashLed(req["flash"] | 0);
    if (!req["status"].isNull()) setStatusLed((req["status"] | 0) != 0);
    resp["ok"] = true;
  } else if (cmd == "ota_begin") {
    size_t fwSize = (size_t)(req["size"] | 0);
    String md5Str = String((const char *)(req["md5"] | ""));
    md5Str.trim();
    md5Str.toLowerCase();
    if (fwSize == 0) {
      resp["ok"] = false;
      resp["error"] = "Missing OTA size";
    } else {
      if (bleOtaActive) Update.abort();
      portENTER_CRITICAL(&bleMux);
      otaStageLen = 0;
      portEXIT_CRITICAL(&bleMux);
      bleOtaExpectedOffset = 0;
      bleOtaTotalSize = fwSize;
      if (!Update.begin(fwSize, U_FLASH)) {
        bleOtaActive = false;
        resp["ok"] = false;
        resp["error"] = String("Update.begin failed: ") + Update.errorString();
      } else {
        if (md5Str.length() == 32) {
          Update.setMD5(md5Str.c_str());
        }
        bleOtaActive = true;
        lastStatusMsg = "BLE-OTA in progress";
        setStatusLed(true);
        resp["ok"] = true;
        resp["chunkMax"] = (int)sizeof(otaStageBuf);
        Serial.printf("[ble-ota] Started size=%u md5=%s\n", (unsigned int)fwSize, md5Str.c_str());
      }
    }
  } else if (cmd == "ota_reset_stage") {
    portENTER_CRITICAL(&bleMux);
    otaStageLen = 0;
    portEXIT_CRITICAL(&bleMux);
    resp["ok"] = true;
  } else if (cmd == "ota_commit") {
    size_t offset = (size_t)(req["offset"] | 0);
    size_t expectedLen = (size_t)(req["len"] | 0);
    String expectedCrc = String((const char *)(req["crc32"] | ""));
    expectedCrc.trim();
    expectedCrc.toLowerCase();

    if (!bleOtaActive) {
      resp["ok"] = false;
      resp["error"] = "BLE-OTA not active";
    } else if (offset + expectedLen <= bleOtaExpectedOffset) {
      portENTER_CRITICAL(&bleMux);
      otaStageLen = 0;
      portEXIT_CRITICAL(&bleMux);
      resp["ok"] = true;
      resp["received"] = (uint32_t)bleOtaExpectedOffset;
      resp["duplicate"] = true;
    } else {
      size_t gotLen = 0;
      portENTER_CRITICAL(&bleMux);
      gotLen = otaStageLen;
      otaStageLen = 0;
      portEXIT_CRITICAL(&bleMux);

      if (offset != bleOtaExpectedOffset || gotLen != expectedLen || gotLen > sizeof(otaStageBuf)) {
        resp["ok"] = false;
        resp["retry"] = true;
        resp["error"] = "stage_mismatch";
        resp["gotLen"] = (uint32_t)gotLen;
        resp["expectedLen"] = (uint32_t)expectedLen;
        resp["expectedOffset"] = (uint32_t)bleOtaExpectedOffset;
      } else {
        String actualCrc = formatHex32(computeCrc32(otaStageBuf, gotLen));
        if (expectedCrc.length() > 0 && actualCrc != expectedCrc) {
          resp["ok"] = false;
          resp["retry"] = true;
          resp["error"] = "crc32_mismatch";
          resp["gotCrc"] = actualCrc;
          resp["expectedCrc"] = expectedCrc;
          resp["expectedOffset"] = (uint32_t)bleOtaExpectedOffset;
        } else {
          size_t written = Update.write(otaStageBuf, gotLen);
          if (written != gotLen) {
            resp["ok"] = false;
            resp["error"] = String("Update.write failed: ") + Update.errorString();
          } else {
            bleOtaExpectedOffset += gotLen;
            resp["ok"] = true;
            resp["received"] = (uint32_t)bleOtaExpectedOffset;
            resp["total"] = (uint32_t)bleOtaTotalSize;
          }
        }
      }
    }
  } else if (cmd == "ota_end") {
    if (!bleOtaActive) {
      resp["ok"] = false;
      resp["error"] = "BLE-OTA not active";
    } else if (bleOtaExpectedOffset != bleOtaTotalSize) {
      resp["ok"] = false;
      resp["error"] = String("Incomplete size: ") + String((uint32_t)bleOtaExpectedOffset) + "/" + String((uint32_t)bleOtaTotalSize);
    } else if (!Update.end(true)) {
      bleOtaActive = false;
      resp["ok"] = false;
      resp["error"] = String("Update.end failed: ") + Update.errorString();
    } else {
      bleOtaActive = false;
      resp["ok"] = true;
      resp["received"] = (uint32_t)bleOtaExpectedOffset;
      resp["rebooting"] = true;
      Serial.printf("[ble-ota] Success (%u bytes), rebooting...\n", (unsigned int)bleOtaExpectedOffset);
    }
  } else if (cmd == "ota_abort") {
    if (bleOtaActive) Update.abort();
    bleOtaActive = false;
    portENTER_CRITICAL(&bleMux);
    otaStageLen = 0;
    portEXIT_CRITICAL(&bleMux);
    resp["ok"] = true;
  } else if (cmd == "reboot") {
    resp["ok"] = true;
    resp["rebooting"] = true;
  } else {
    resp["ok"] = false;
    resp["error"] = "Unknown cmd (use status|wifi_scan|wifi_join|wifi_home|http_fetch|tcp_probe|tcp_exchange|poll_set|led|reboot)";
  }
}

void processPendingBleCommands() {
  std::vector<String> batch;
  portENTER_CRITICAL(&bleMux);
  if (!pendingBleCmds.empty()) {
    batch.swap(pendingBleCmds);
  }
  portEXIT_CRITICAL(&bleMux);

  for (const String &line : batch) {
    Serial.printf("[ble] rx cmd: %s\n", line.c_str());
    JsonDocument req;
    JsonDocument resp;
    DeserializationError err = deserializeJson(req, line);
    if (err) {
      resp["ok"] = false;
      resp["error"] = String("Invalid JSON: ") + err.c_str();
      sendBleJson(resp);
      continue;
    }
    String cmdName = String((const char *)(req["cmd"] | ""));
    executeJsonCommand(req.as<JsonVariantConst>(), resp);
    sendBleJson(resp);
    if (cmdName.equalsIgnoreCase("reboot") || (cmdName.equalsIgnoreCase("ota_end") && (resp["ok"] | false))) {
      delay(500);
      ESP.restart();
    }
  }
}

// --- MQTT (only active when wifiMode == "home") ---

void publishMqttStatus() {
  if (!mqttClient.connected()) return;
  JsonDocument doc;
  buildStatusJson(doc);
  String payload;
  serializeJson(doc, payload);
  mqttClient.publish(mqttTopic("status").c_str(), payload.c_str(), true);
}

void handleMqttMessage(char *topic, byte *payload, unsigned int length) {
  String msg;
  msg.reserve(length + 1);
  for (unsigned int i = 0; i < length; i++) msg += (char)payload[i];

  JsonDocument req;
  JsonDocument resp;
  DeserializationError err = deserializeJson(req, msg);
  if (err) {
    resp["ok"] = false;
    resp["error"] = String("Invalid JSON: ") + err.c_str();
  } else {
    executeJsonCommand(req.as<JsonVariantConst>(), resp);
  }
  String out;
  serializeJson(resp, out);
  mqttClient.publish(mqttTopic("resp").c_str(), out.c_str());
  if (String((const char *)(req["cmd"] | "")).equalsIgnoreCase("reboot")) {
    delay(250);
    ESP.restart();
  }
}

void ensureMqttConnected() {
  if (wifiMode != "home" || WiFi.status() != WL_CONNECTED) return;
  if (mqttClient.connected()) return;
  uint32_t now = millis();
  if (lastMqttAttemptMs != 0 && now - lastMqttAttemptMs < 10000UL) return;
  lastMqttAttemptMs = now;

  mqttClient.setServer(cfg.mqttHost.c_str(), (uint16_t)cfg.mqttPort);
  mqttClient.setCallback(handleMqttMessage);
  mqttClient.setBufferSize(2048);

  String clientId = cfg.hostname + "-" + String((uint32_t)(ESP.getEfuseMac() & 0xFFFFFF), HEX);
  String statusTopic = mqttTopic("status");
  String lwt = "{\"online\":false,\"hostname\":\"" + cfg.hostname + "\"}";

  if (mqttClient.connect(clientId.c_str(), nullptr, nullptr, statusTopic.c_str(), 0, true, lwt.c_str())) {
    Serial.printf("[mqtt] Connected to %s:%d as %s\n", cfg.mqttHost.c_str(), cfg.mqttPort, clientId.c_str());
    mqttClient.subscribe(mqttTopic("cmd").c_str());
    publishMqttStatus();
    lastHeartbeatMs = millis();
  }
}

// --- Web UI & HTTP Handlers ---

bool parseHttpBodyJson(JsonDocument &doc, String &errOut) {
  if (!webServer.hasArg("plain")) {
    errOut = "Missing JSON request body";
    return false;
  }
  DeserializationError err = deserializeJson(doc, webServer.arg("plain"));
  if (err) {
    errOut = String("Invalid JSON: ") + err.c_str();
    return false;
  }
  return true;
}

void handleRootPage() {
  String ipStr = (wifiMode == "ap_portal") ? WiFi.softAPIP().toString() : WiFi.localIP().toString();
  String partStr = getRunningPartitionLabel();
  String html =
    "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
    "<title>Pocket Cloud · ESP32-CAM Wi-Fi Scout</title>"
    "<style>"
    "body{font-family:system-ui,sans-serif;background:#070b14;color:#e6eefc;margin:0;padding:18px}"
    ".wrap{max-width:760px;margin:0 auto;display:grid;gap:14px}"
    ".card{background:#0f172a;border:1px solid #22304b;border-radius:14px;padding:16px}"
    "h1{margin:0 0 8px;font-size:20px}h2{margin:0 0 10px;font-size:15px;color:#93c5fd}"
    ".meta{font-size:12px;color:#7dd3fc;line-height:1.5}"
    "label{display:block;font-size:12px;color:#94a3b8;margin:10px 0 4px}"
    "input{width:100%;box-sizing:border-box;padding:9px 10px;border-radius:8px;border:1px solid #2c3e5e;background:#080e1c;color:#fff;font-size:13px}"
    "button{margin-top:12px;padding:9px 14px;border:0;border-radius:8px;background:#38bdf8;color:#06131f;font-weight:700;cursor:pointer}"
    "button.alt{background:#f59e0b;color:#1a1002}"
    "pre{background:#060a14;border:1px solid #1d2a42;border-radius:8px;padding:10px;overflow:auto;font-size:12px;max-height:260px}"
    ".row{display:flex;gap:8px;flex-wrap:wrap}"
    "</style></head><body><div class='wrap'>"
    "<div class='card'><h1>Pocket Cloud ESP32-CAM Wi-Fi Scout v" + String(FW_VERSION) + "</h1>"
    "<div class='meta'>Mode: <b>" + htmlEscape(wifiMode) + "</b> · IP: <b>" + htmlEscape(ipStr) + "</b>"
    " · Host: <b>" + htmlEscape(cfg.hostname) + ".local</b> · BLE MAC: <b>" + htmlEscape(getBleMacString()) + "</b>"
    " · Partition: <b>" + htmlEscape(partStr) + "</b> · BLE Master: " + (bleMasterConnected ? htmlEscape(bleMasterAddr) : "Waiting") +
    " · MQTT: " + (mqttClient.connected() ? "Connected" : "Disconnected") + "</div>"
    "<div class='row'><button type='button' onclick='scanWifi()'>Scan Wi-Fi APs</button>"
    "<button type='button' onclick='loadHealth()'>Refresh Status</button></div>"
    "<pre id='out'>Ready.</pre></div>"
    "<div class='card'><h2>Wi-Fi OTA Firmware Update (.bin)</h2>"
    "<form method='POST' action='/update' enctype='multipart/form-data'>"
    "<input type='file' name='update' accept='.bin' required>"
    "<button class='alt' type='submit'>Upload &amp; Flash OTA</button></form></div>"
    "<div class='card'><h2>Home Network &amp; Failback Config</h2>"
    "<form method='POST' action='/save'>"
    "<label>Home Wi-Fi SSID</label><input name='ssid' value='" + htmlEscape(cfg.homeSsid) + "' required>"
    "<label>Home Wi-Fi Password (blank keeps current)</label><input type='password' name='pass' value=''>"
    "<label>Hostname / BLE Name</label><input name='hostname' value='" + htmlEscape(cfg.hostname) + "' required>"
    "<label>MQTT Broker Host</label><input name='mqtt_host' value='" + htmlEscape(cfg.mqttHost) + "'>"
    "<label>MQTT Broker Port</label><input name='mqtt_port' type='number' value='" + String(cfg.mqttPort) + "'>"
    "<label>BLE Disconnect Failback to Home (sec)</label><input name='failback_sec' type='number' min='30' max='86400' value='" + String(cfg.failbackSec) + "'>"
    "<button type='submit'>Save &amp; Reboot</button></form></div>"
    "</div><script>"
    "async function scanWifi(){const o=document.getElementById('out');o.textContent='Scanning Wi-Fi...';const r=await fetch('/wifi/scan');o.textContent=JSON.stringify(await r.json(),null,2);}"
    "async function loadHealth(){const o=document.getElementById('out');const r=await fetch('/health');o.textContent=JSON.stringify(await r.json(),null,2);}"
    "</script></body></html>";
  webServer.send(200, "text/html", html);
}

void handleSaveConfig() {
  if (webServer.hasArg("ssid")) cfg.homeSsid = webServer.arg("ssid");
  if (webServer.hasArg("pass") && webServer.arg("pass").length() > 0) cfg.homePass = webServer.arg("pass");
  if (webServer.hasArg("hostname")) {
    String h = webServer.arg("hostname");
    h.trim();
    if (h.length() > 0) cfg.hostname = h;
  }
  if (webServer.hasArg("mqtt_host")) {
    String mh = webServer.arg("mqtt_host");
    mh.trim();
    if (mh.length() > 0) cfg.mqttHost = mh;
  }
  if (webServer.hasArg("mqtt_port")) {
    int mp = webServer.arg("mqtt_port").toInt();
    if (mp > 0 && mp <= 65535) cfg.mqttPort = mp;
  }
  if (webServer.hasArg("failback_sec")) {
    int fb = webServer.arg("failback_sec").toInt();
    if (fb >= 30 && fb <= 86400) cfg.failbackSec = fb;
  }
  saveConfig();
  webServer.send(200, "text/html", "<html><body style='background:#070b14;color:#fff;font-family:sans-serif;padding:24px'><h3>Saved! Rebooting...</h3></body></html>");
  delay(500);
  ESP.restart();
}

void handleHealth() {
  JsonDocument doc;
  buildStatusJson(doc);
  sendJsonDoc(200, doc);
}

void handleBleScanHttp() {
  int dur = webServer.hasArg("duration") ? webServer.arg("duration").toInt() : 6;
  bool active = webServer.hasArg("active") ? (webServer.arg("active") != "0" && webServer.arg("active") != "false") : true;
  String filter = webServer.hasArg("filter") ? webServer.arg("filter") : "";
  JsonDocument doc;
  runBleScanToJson(dur, active, filter, doc);
  sendJsonDoc(200, doc);
}

void handleBleConnectHttp() {
  JsonDocument req;
  String err;
  if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
  String addr = String((const char *)(req["address"] | ""));
  int addrType = req["addrType"] | -1;
  int timeoutMs = req["timeoutMs"] | 10000;
  if (!connectBlePeer(addr, addrType, timeoutMs, err)) {
    return sendJsonError(502, err);
  }
  JsonDocument doc;
  buildGattTree(doc);
  sendJsonDoc(200, doc);
}

void handleBleGattHttp() {
  if (!isBlePeerConnected()) return sendJsonError(409, "No active BLE peer connected");
  JsonDocument doc;
  buildGattTree(doc);
  sendJsonDoc(200, doc);
}

void handleBleReadHttp() {
  JsonDocument req;
  String err;
  if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
  String svc = String((const char *)(req["service"] | ""));
  String chr = String((const char *)(req["characteristic"] | ""));
  NimBLERemoteCharacteristic *pChr = resolveCharacteristic(svc, chr, err);
  if (!pChr) return sendJsonError(404, err);
  if (!pChr->canRead()) return sendJsonError(400, "Characteristic is not readable");

  NimBLEAttValue val = pChr->readValue();
  const uint8_t *buf = val.data();
  size_t len = val.size();

  JsonDocument doc;
  doc["ok"] = true;
  doc["service"] = svc;
  doc["characteristic"] = chr;
  doc["hex"] = toHex(buf, len);
  doc["base64"] = toBase64(buf, len);
  doc["ascii"] = toAsciiPreview(buf, len);
  doc["length"] = len;
  sendJsonDoc(200, doc);
}

void handleBleWriteHttp() {
  JsonDocument req;
  String err;
  if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
  String svc = String((const char *)(req["service"] | ""));
  String chr = String((const char *)(req["characteristic"] | ""));
  String hexStr = String((const char *)(req["hex"] | ""));
  bool withResp = req["response"].isNull() ? true : (bool)req["response"];

  NimBLERemoteCharacteristic *pChr = resolveCharacteristic(svc, chr, err);
  if (!pChr) return sendJsonError(404, err);
  std::vector<uint8_t> bytes;
  if (!parseHexBytes(hexStr, bytes)) return sendJsonError(400, "Invalid hex payload");

  bool ok = pChr->writeValue(bytes.data(), bytes.size(), withResp);
  if (!ok) return sendJsonError(502, "BLE writeValue failed");

  JsonDocument doc;
  doc["ok"] = true;
  doc["service"] = svc;
  doc["characteristic"] = chr;
  doc["writtenBytes"] = bytes.size();
  doc["response"] = withResp;
  sendJsonDoc(200, doc);
}

void handleBleSubscribeHttp() {
  JsonDocument req;
  String err;
  if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
  String svc = String((const char *)(req["service"] | ""));
  String chr = String((const char *)(req["characteristic"] | ""));
  bool indicate = req["indicate"] | false;

  NimBLERemoteCharacteristic *pChr = resolveCharacteristic(svc, chr, err);
  if (!pChr) return sendJsonError(404, err);

  bool ok = pChr->subscribe(!indicate, bleNotifyCallback);
  if (!ok) return sendJsonError(502, "BLE subscribe failed");

  JsonDocument doc;
  doc["ok"] = true;
  doc["service"] = svc;
  doc["characteristic"] = chr;
  doc["mode"] = indicate ? "indicate" : "notify";
  sendJsonDoc(200, doc);
}

void handleBleUnsubscribeHttp() {
  JsonDocument req;
  String err;
  if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
  String svc = String((const char *)(req["service"] | ""));
  String chr = String((const char *)(req["characteristic"] | ""));

  NimBLERemoteCharacteristic *pChr = resolveCharacteristic(svc, chr, err);
  if (!pChr) return sendJsonError(404, err);

  bool ok = pChr->unsubscribe();
  if (!ok) return sendJsonError(502, "BLE unsubscribe failed");

  JsonDocument doc;
  doc["ok"] = true;
  doc["service"] = svc;
  doc["characteristic"] = chr;
  sendJsonDoc(200, doc);
}

void handleBleNotificationsHttp() {
  bool clearAfter = webServer.hasArg("clear") && (webServer.arg("clear") == "1" || webServer.arg("clear") == "true");
  JsonDocument doc;
  doc["ok"] = true;
  JsonArray arr = doc["notifications"].to<JsonArray>();

  portENTER_CRITICAL(&notifyMux);
  for (size_t i = 0; i < notifyCount; i++) {
    size_t idx = (notifyHead + i) % NOTIFY_RING_SIZE;
    JsonObject o = arr.add<JsonObject>();
    o["tsMs"] = notifyRing[idx].tsMs;
    o["service"] = notifyRing[idx].service;
    o["characteristic"] = notifyRing[idx].characteristic;
    o["hex"] = notifyRing[idx].hex;
    o["length"] = notifyRing[idx].length;
    o["isNotify"] = notifyRing[idx].isNotify;
  }
  if (clearAfter) {
    notifyHead = 0;
    notifyCount = 0;
  }
  portEXIT_CRITICAL(&notifyMux);

  doc["count"] = arr.size();
  sendJsonDoc(200, doc);
}

void handleBleDisconnectHttp() {
  disconnectBlePeer();
  JsonDocument doc;
  doc["ok"] = true;
  sendJsonDoc(200, doc);
}

void handleOtaDone() {
  if (!otaUploadHadData && webServer.hasArg("plain")) {
    String raw = webServer.arg("plain");
    if (raw.length() > 0) {
      stopBleBeforeOta();
      if (Update.begin(raw.length())) {
        size_t w = Update.write((uint8_t *)raw.c_str(), raw.length());
        if (w != raw.length() || !Update.end(true)) {
          otaErrorMsg = Update.errorString();
        }
      } else {
        otaErrorMsg = Update.errorString();
      }
      otaUploadHadData = true;
    }
  }

  bool ok = otaUploadHadData && !Update.hasError() && otaErrorMsg.isEmpty();
  otaUploadInProgress = false;
  webServer.sendHeader("Connection", "close");
  if (ok) {
    webServer.send(200, "text/plain", "OK");
    Serial.println("[OTA] Update succeeded, rebooting...");
    delay(400);
    ESP.restart();
  } else {
    String msg = otaErrorMsg.length() ? otaErrorMsg : String(Update.errorString());
    if (msg.isEmpty()) msg = "No firmware data received";
    webServer.send(500, "text/plain", String("FAIL: ") + msg);
  }
}

void handleOtaUpload() {
  HTTPUpload &upload = webServer.upload();
  if (upload.status == UPLOAD_FILE_START) {
    otaUploadInProgress = true;
    otaUploadHadData = false;
    otaErrorMsg = "";
    Serial.printf("[OTA] Start upload: %s\n", upload.filename.c_str());
    stopBleBeforeOta();
    setStatusLed(true);
    if (!Update.begin(UPDATE_SIZE_UNKNOWN)) {
      otaErrorMsg = Update.errorString();
      Update.printError(Serial);
    }
  } else if (upload.status == UPLOAD_FILE_WRITE) {
    otaUploadHadData = true;
    if (otaErrorMsg.isEmpty()) {
      if (Update.write(upload.buf, upload.currentSize) != upload.currentSize) {
        otaErrorMsg = Update.errorString();
        Update.printError(Serial);
      }
    }
  } else if (upload.status == UPLOAD_FILE_END) {
    if (otaErrorMsg.isEmpty()) {
      if (Update.end(true)) {
        Serial.printf("[OTA] Complete: %u bytes\n", (unsigned int)upload.totalSize);
      } else {
        otaErrorMsg = Update.errorString();
        Update.printError(Serial);
      }
    }
  } else if (upload.status == UPLOAD_FILE_ABORTED) {
    otaErrorMsg = "Upload aborted";
    Update.abort();
    otaUploadInProgress = false;
  }
}

void setupWebRoutes() {
  static bool routesRegistered = false;
  if (!routesRegistered) {
    webServer.on("/", HTTP_GET, handleRootPage);
    webServer.on("/save", HTTP_POST, handleSaveConfig);
    webServer.on("/health", HTTP_GET, handleHealth);
    webServer.on("/info", HTTP_GET, handleHealth);
    webServer.on("/reboot", HTTP_POST, []() {
      webServer.send(200, "application/json", "{\"ok\":true,\"rebooting\":true}");
      delay(300);
      ESP.restart();
    });

    webServer.on("/wifi/scan", HTTP_GET, []() {
      bool hidden = !webServer.hasArg("hidden") || (webServer.arg("hidden") != "0" && webServer.arg("hidden") != "false");
      JsonDocument doc;
      runWifiScanToJson(hidden, doc);
      sendJsonDoc(doc["ok"] ? 200 : 500, doc);
    });
    webServer.on("/wifi/join", HTTP_POST, []() {
      JsonDocument req;
      String err;
      if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
      req["cmd"] = "wifi_join";
      JsonDocument resp;
      executeJsonCommand(req.as<JsonVariantConst>(), resp);
      sendJsonDoc(resp["ok"] ? 200 : 502, resp);
    });
    webServer.on("/wifi/home", HTTP_POST, []() {
      connectHomeWifi();
      handleHealth();
    });
    webServer.on("/http/fetch", HTTP_POST, []() {
      JsonDocument req;
      String err;
      if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
      JsonDocument resp;
      runHttpFetchToJson(req.as<JsonVariantConst>(), resp);
      sendJsonDoc(resp["ok"] ? 200 : 502, resp);
    });
    webServer.on("/tcp/probe", HTTP_POST, []() {
      JsonDocument req;
      String err;
      if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
      JsonDocument resp;
      runTcpProbeToJson(req.as<JsonVariantConst>(), resp);
      sendJsonDoc(resp["ok"] ? 200 : 400, resp);
    });
    webServer.on("/tcp/exchange", HTTP_POST, []() {
      JsonDocument req;
      String err;
      if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
      JsonDocument resp;
      runTcpExchangeToJson(req.as<JsonVariantConst>(), resp);
      sendJsonDoc(resp["ok"] ? 200 : 502, resp);
    });
    webServer.on("/poll", HTTP_POST, []() {
      JsonDocument req;
      String err;
      if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
      req["cmd"] = "poll_set";
      JsonDocument resp;
      executeJsonCommand(req.as<JsonVariantConst>(), resp);
      sendJsonDoc(200, resp);
    });

    webServer.on("/led", HTTP_POST, []() {
      JsonDocument req;
      String err;
      if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
      if (!req["flash"].isNull()) setFlashLed(req["flash"] | 0);
      if (!req["status"].isNull()) setStatusLed((req["status"] | 0) != 0);
      webServer.send(200, "application/json", "{\"ok\":true}");
    });

    webServer.on("/ble/scan", HTTP_GET, handleBleScanHttp);
    webServer.on("/ble/connect", HTTP_POST, handleBleConnectHttp);
    webServer.on("/ble/gatt", HTTP_GET, handleBleGattHttp);
    webServer.on("/ble/read", HTTP_POST, handleBleReadHttp);
    webServer.on("/ble/write", HTTP_POST, handleBleWriteHttp);
    webServer.on("/ble/subscribe", HTTP_POST, handleBleSubscribeHttp);
    webServer.on("/ble/unsubscribe", HTTP_POST, handleBleUnsubscribeHttp);
    webServer.on("/ble/notifications", HTTP_GET, handleBleNotificationsHttp);
    webServer.on("/ble/disconnect", HTTP_POST, handleBleDisconnectHttp);

    webServer.on("/update", HTTP_POST, handleOtaDone, handleOtaUpload);
    webServer.onNotFound([]() {
      if (wifiMode == "ap_portal") {
        webServer.sendHeader("Location", "http://192.168.4.1/", true);
        webServer.send(302, "text/plain", "");
      } else {
        sendJsonError(404, "Not found");
      }
    });
    routesRegistered = true;
  }
  webServer.begin();
}

// --- Serial CLI ---

void printStatusSerial() {
  Serial.printf("v=%s host=%s.local mode=%s ssid=%s ip=%s rssi=%d part=%s ble=%s bleMaster=%s mqtt=%s\n",
                FW_VERSION,
                cfg.hostname.c_str(),
                wifiMode.c_str(),
                WiFi.SSID().c_str(),
                (wifiMode == "ap_portal" ? WiFi.softAPIP() : WiFi.localIP()).toString().c_str(),
                WiFi.RSSI(),
                getRunningPartitionLabel().c_str(),
                getBleMacString().c_str(),
                bleMasterConnected ? bleMasterAddr.c_str() : "waiting",
                mqttClient.connected() ? "ok" : "down");
}

void processSerialLine(String line) {
  line.trim();
  if (!line.length()) return;

  if (line.equalsIgnoreCase("HELP")) {
    Serial.println("Commands: HELP | STATUS | SET ssid=... | SET pass=... | SET hostname=... | SET mqtt_host=... | SET mqtt_port=... | SET failback_sec=... | WIFI_SCAN | WIFI_HOME | SAVE | PORTAL | REBOOT");
    return;
  }
  if (line.equalsIgnoreCase("STATUS")) {
    printStatusSerial();
    return;
  }
  if (line.equalsIgnoreCase("WIFI_SCAN")) {
    JsonDocument doc;
    runWifiScanToJson(true, doc);
    serializeJson(doc, Serial);
    Serial.println();
    return;
  }
  if (line.equalsIgnoreCase("WIFI_HOME")) {
    connectHomeWifi();
    return;
  }
  if (line.equalsIgnoreCase("SAVE")) {
    saveConfig();
    Serial.println("OK: Saved to NVS.");
    return;
  }
  if (line.equalsIgnoreCase("REBOOT")) {
    Serial.println("Rebooting...");
    delay(150);
    ESP.restart();
    return;
  }
  if (line.equalsIgnoreCase("PORTAL")) {
    startCaptivePortal();
    return;
  }
  if (line.startsWith("SET ") || line.startsWith("set ")) {
    String kv = line.substring(4);
    int eq = kv.indexOf('=');
    if (eq <= 0) {
      Serial.println("ERR: expected SET key=value");
      return;
    }
    String k = kv.substring(0, eq);
    k.trim();
    k.toLowerCase();
    String v = kv.substring(eq + 1);
    v.trim();
    if (k == "ssid") cfg.homeSsid = v;
    else if (k == "pass") cfg.homePass = v;
    else if (k == "hostname") cfg.hostname = v;
    else if (k == "mqtt_host") cfg.mqttHost = v;
    else if (k == "mqtt_port") cfg.mqttPort = constrain(v.toInt(), 1, 65535);
    else if (k == "failback_sec") cfg.failbackSec = constrain(v.toInt(), 30, 86400);
    else {
      Serial.println("ERR: unknown key");
      return;
    }
    saveConfig();
    Serial.printf("OK: %s updated & saved.\n", k.c_str());
    return;
  }
  Serial.println("Unknown command. Type HELP.");
}

void pollSerialCommands() {
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\r' || c == '\n') {
      if (serialBuf.length()) {
        processSerialLine(serialBuf);
        serialBuf = "";
      }
    } else if (serialBuf.length() < 512) {
      serialBuf += c;
    }
  }
}

// --- Arduino Entry Points ---

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.printf("\n=== Pocket Cloud ESP32-CAM Wi-Fi Scout v%s (partition=%s) ===\n",
                FW_VERSION, getRunningPartitionLabel().c_str());

  pinMode(PIN_STATUS_LED, OUTPUT);
  setStatusLed(true);
  ledcAttach(PIN_FLASH_LED, 5000, 8);
  setFlashLed(0);

  loadConfig();
  WiFi.setAutoReconnect(false);
  WiFi.onEvent([](WiFiEvent_t event, WiFiEventInfo_t info) {
    lastStaDisconnectReason = (int)info.wifi_sta_disconnected.reason;
  }, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  initBleSlave();

  if (!connectHomeWifi()) {
    startCaptivePortal();
  }
  Serial.println("Type HELP for Serial CLI.");
}

void loop() {
  pollSerialCommands();
  processPendingBleCommands();

  if (wifiMode == "ap_portal") {
    dnsServer.processNextRequest();
    webServer.handleClient();
    delay(10);
    return;
  }

  webServer.handleClient();
  uint32_t now = millis();

  // Confirm OTA image valid after 15s uptime even when out at the shed without home Wi-Fi
  if (!otaMarkedValid && now > 15000UL) {
    esp_ota_mark_app_valid_cancel_rollback();
    otaMarkedValid = true;
    Serial.println("[ota] App marked valid (rollback cancelled)");
  }

  // Failback to home Wi-Fi if on a foreign AP and BLE master has been gone for failbackSec
  if (!bleOtaActive && wifiMode == "ap_client" && !bleMasterConnected && lastBleDisconnectMs != 0 &&
      (now - lastBleDisconnectMs >= (uint32_t)cfg.failbackSec * 1000UL)) {
    Serial.println("[scout] BLE master absent beyond failbackSec; returning to home Wi-Fi...");
    lastBleDisconnectMs = 0;
    connectHomeWifi();
  }

  // Reconnect STA if disconnected (paused during BLE-OTA so Wi-Fi scans/connects don't stall BLE writes)
  if (!bleOtaActive && wifiMode != "idle" && WiFi.status() != WL_CONNECTED) {
    if (now - lastWifiRetryMs >= 15000UL) {
      lastWifiRetryMs = now;
      if (wifiMode == "home") {
        Serial.println("[wifi] Reconnecting home STA...");
        WiFi.disconnect(false);
        WiFi.begin(cfg.homeSsid.c_str(), cfg.homePass.c_str());
      } else if (wifiMode == "ap_client" && cfg.targetSsid.length() > 0) {
        Serial.printf("[scout] Reconnecting target AP '%s'...\n", cfg.targetSsid.c_str());
        WiFi.disconnect(false);
        if (cfg.targetPass.isEmpty()) WiFi.begin(cfg.targetSsid.c_str());
        else WiFi.begin(cfg.targetSsid.c_str(), cfg.targetPass.c_str());
      }
    }
    setStatusLed(((now / 400) % 2) == 0);
    delay(10);
    return;
  }

  if (wifiMode == "home") {
    if (!mdnsStarted) startMdns();
    if (!otaMarkedValid) {
      esp_ota_mark_app_valid_cancel_rollback();
      otaMarkedValid = true;
    }
    ensureMqttConnected();
    if (mqttClient.connected()) {
      mqttClient.loop();
      if (now - lastHeartbeatMs >= 30000UL) {
        lastHeartbeatMs = now;
        publishMqttStatus();
      }
    }
  }

  if (now - lastStatusCharMs >= 15000UL) {
    lastStatusCharMs = now;
    updateBleStatusChar(false);
  }

  // Autonomous periodic HTTP poll -> stream over BLE TX (and MQTT if home)
  if (!bleOtaActive && pollIntervalSec > 0 && pollUrl.length() > 0 && !otaUploadInProgress &&
      (lastPollMs == 0 || now - lastPollMs >= (uint32_t)pollIntervalSec * 1000UL)) {
    lastPollMs = now;
    JsonDocument fakeReq;
    fakeReq["url"] = pollUrl;
    fakeReq["method"] = pollMethod;
    fakeReq["maxBytes"] = 4096;
    JsonDocument fetchDoc;
    runHttpFetchToJson(fakeReq.as<JsonVariantConst>(), fetchDoc);

    JsonDocument evt;
    evt["event"] = "poll_data";
    evt["topic"] = pollTopic;
    evt["ssid"] = WiFi.SSID();
    evt["url"] = pollUrl;
    evt["ok"] = fetchDoc["ok"] | false;
    evt["statusCode"] = fetchDoc["statusCode"] | 0;
    evt["length"] = fetchDoc["length"] | 0;
    if (!fetchDoc["body"].isNull()) evt["body"] = fetchDoc["body"];
    if (!fetchDoc["error"].isNull()) evt["error"] = fetchDoc["error"];

    sendBleJson(evt);
    if (wifiMode == "home" && mqttClient.connected()) {
      String out;
      serializeJson(evt, out);
      if (out.length() < 2000) {
        mqttClient.publish(mqttTopic("poll").c_str(), out.c_str());
      }
    }
  }

  delay(5);
}
