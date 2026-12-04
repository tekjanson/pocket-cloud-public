#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <Update.h>
#include <NimBLEDevice.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <esp_camera.h>
#include <esp_ota_ops.h>
#include <mbedtls/base64.h>
#include <MD5Builder.h>
#include <vector>

#ifndef FW_VERSION
#define FW_VERSION "1.3.0"
#endif

// --- AI-Thinker ESP32-CAM Pinout ---
#define PWDN_GPIO_NUM   32
#define RESET_GPIO_NUM  -1
#define XCLK_GPIO_NUM    0
#define SIOD_GPIO_NUM   26
#define SIOC_GPIO_NUM   27
#define Y9_GPIO_NUM     35
#define Y8_GPIO_NUM     34
#define Y7_GPIO_NUM     39
#define Y6_GPIO_NUM     36
#define Y5_GPIO_NUM     21
#define Y4_GPIO_NUM     19
#define Y3_GPIO_NUM     18
#define Y2_GPIO_NUM      5
#define VSYNC_GPIO_NUM  25
#define HREF_GPIO_NUM   23
#define PCLK_GPIO_NUM   22

static const int PIN_FLASH_LED  = 4;
static const int PIN_STATUS_LED = 33; // Active LOW on AI-Thinker ESP32-CAM

static const char *DEFAULT_SSID      = "";
static const char *DEFAULT_HOSTNAME  = "pocket-solar-proxy";
static const char *DEFAULT_MQTT_HOST = "pocket-cloud.local";
static const int   DEFAULT_MQTT_PORT = 1883;
static const char *DEFAULT_SCOUT_MAC = "";
static const char *AP_SSID           = "PocketBLE-Setup";

static const char *SCOUT_SERVICE_UUID  = "a7c45c00-6e8a-4d2c-9f1b-0000c1057e01";
static const char *SCOUT_RX_UUID       = "a7c45c01-6e8a-4d2c-9f1b-0000c1057e01";
static const char *SCOUT_TX_UUID       = "a7c45c02-6e8a-4d2c-9f1b-0000c1057e01";
static const char *SCOUT_STATUS_UUID   = "a7c45c03-6e8a-4d2c-9f1b-0000c1057e01";
static const char *SCOUT_OTA_DATA_UUID = "a7c45c04-6e8a-4d2c-9f1b-0000c1057e01";

static const size_t NOTIFY_RING_SIZE = 64;

struct Config {
  String ssid;
  String pass;
  String hostname;
  String mqttHost;
  int mqttPort;
  int watchSec;
  String scoutMac;
};

struct NotifyEntry {
  uint32_t tsMs;
  String service;
  String characteristic;
  String hex;
  size_t length;
  bool isNotify;
  bool mqttPending;
};

Preferences prefs;
WebServer webServer(80);
DNSServer dnsServer;
WiFiClient wifiMqttClient;
PubSubClient mqttClient(wifiMqttClient);

Config cfg;
bool apMode = false;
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
uint32_t lastWatchScanMs = 0;
int watchScanDurationSec = 4;
bool watchScanActive = false;

NimBLEClient *bleClient = nullptr;
String blePeerAddr = "";
int blePeerAddrType = -1;

// Dedicated BLE Master -> Wi-Fi Scout chain state
NimBLEClient *scoutClient = nullptr;
NimBLERemoteCharacteristic *scoutRxChar = nullptr;
NimBLERemoteCharacteristic *scoutTxChar = nullptr;
NimBLERemoteCharacteristic *scoutStatusChar = nullptr;
NimBLERemoteCharacteristic *scoutOtaDataChar = nullptr;
String scoutConnectedMac = "";
uint32_t scoutReqCounter = 1;
portMUX_TYPE scoutMux = portMUX_INITIALIZER_UNLOCKED;
String scoutRxLineBuf = "";
std::vector<String> scoutPendingLines;
std::vector<String> scoutEvents;

portMUX_TYPE notifyMux = portMUX_INITIALIZER_UNLOCKED;
NotifyEntry notifyRing[NOTIFY_RING_SIZE];
size_t notifyHead = 0;
size_t notifyCount = 0;

// --- Helpers ---

void setStatusLed(bool on) {
  digitalWrite(PIN_STATUS_LED, on ? LOW : HIGH);
}

void setFlashLed(int duty) {
  int clamped = constrain(duty, 0, 255);
  ledcWrite(PIN_FLASH_LED, clamped);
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

bool decodeBase64(const String &b64, std::vector<uint8_t> &out) {
  out.clear();
  if (b64.isEmpty()) return true;
  size_t maxOut = (b64.length() * 3) / 4 + 4;
  out.assign(maxOut, 0);
  size_t actualLen = 0;
  int rc = mbedtls_base64_decode(out.data(), out.size(), &actualLen,
                                 (const unsigned char *)b64.c_str(), b64.length());
  if (rc != 0) {
    out.clear();
    return false;
  }
  out.resize(actualLen);
  return true;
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

String mqttTopic(const char *suffix) {
  return String("pocketcloud/ble-proxy/") + cfg.hostname + "/" + suffix;
}

bool isBleConnected() {
  return bleClient != nullptr && bleClient->isConnected();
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
  prefs.begin("bleproxy", true);
  cfg.ssid     = prefs.getString("ssid", DEFAULT_SSID);
  cfg.pass     = prefs.getString("pass", "");
  cfg.hostname = prefs.getString("hostname", DEFAULT_HOSTNAME);
  cfg.mqttHost = prefs.getString("mqtt_host", DEFAULT_MQTT_HOST);
  cfg.mqttPort = prefs.getInt("mqtt_port", DEFAULT_MQTT_PORT);
  cfg.watchSec = prefs.getInt("watch_sec", 0);
  cfg.scoutMac = prefs.getString("scout_mac", DEFAULT_SCOUT_MAC);
  prefs.end();

  cfg.hostname.trim();
  if (cfg.hostname.isEmpty()) cfg.hostname = DEFAULT_HOSTNAME;
  cfg.mqttHost.trim();
  if (cfg.mqttHost.isEmpty()) cfg.mqttHost = DEFAULT_MQTT_HOST;
  if (cfg.mqttPort <= 0 || cfg.mqttPort > 65535) cfg.mqttPort = DEFAULT_MQTT_PORT;
  if (cfg.watchSec < 0) cfg.watchSec = 0;
  cfg.scoutMac.trim();
}

void saveConfig() {
  prefs.begin("bleproxy", false);
  prefs.putString("ssid", cfg.ssid);
  prefs.putString("pass", cfg.pass);
  prefs.putString("hostname", cfg.hostname);
  prefs.putString("mqtt_host", cfg.mqttHost);
  prefs.putInt("mqtt_port", cfg.mqttPort);
  prefs.putInt("watch_sec", cfg.watchSec);
  prefs.putString("scout_mac", cfg.scoutMac);
  prefs.end();
}

// --- Status Payload ---

bool isScoutConnected() {
  return scoutClient != nullptr && scoutClient->isConnected() && scoutRxChar != nullptr && scoutTxChar != nullptr;
}

void buildStatusJson(JsonDocument &doc) {
  doc["ok"] = true;
  doc["online"] = true;
  doc["device"] = "esp32-cam-ble-proxy";
  doc["version"] = FW_VERSION;
  doc["hostname"] = cfg.hostname;
  doc["mode"] = apMode ? "AP" : "STA";
  doc["wifiConnected"] = (WiFi.status() == WL_CONNECTED);
  doc["ip"] = apMode ? WiFi.softAPIP().toString() : WiFi.localIP().toString();
  doc["mac"] = WiFi.macAddress();
  doc["bleMac"] = String(NimBLEDevice::getAddress().toString().c_str());
  doc["rssi"] = (WiFi.status() == WL_CONNECTED) ? WiFi.RSSI() : 0;
  doc["freeHeap"] = ESP.getFreeHeap();
  doc["minFreeHeap"] = ESP.getMinFreeHeap();
  doc["psramFound"] = psramFound();
  doc["psramSize"] = psramFound() ? ESP.getPsramSize() : 0;
  doc["freePsram"] = psramFound() ? ESP.getFreePsram() : 0;
  doc["runningPartition"] = getRunningPartitionLabel();
  doc["uptimeSec"] = millis() / 1000UL;
  doc["mqttConnected"] = mqttClient.connected();
  doc["mqttHost"] = cfg.mqttHost;
  doc["mqttPort"] = cfg.mqttPort;
  doc["bleConnected"] = isBleConnected();
  doc["blePeer"] = isBleConnected() ? blePeerAddr : "";
  doc["scoutConnected"] = isScoutConnected();
  doc["scoutOtaReady"] = (isScoutConnected() && scoutOtaDataChar != nullptr);
  doc["scoutMac"] = cfg.scoutMac;
  doc["scoutConnectedMac"] = isScoutConnected() ? scoutConnectedMac : "";
  doc["watchIntervalSec"] = cfg.watchSec;
  doc["otaUrl"] = String("http://") + (apMode ? WiFi.softAPIP().toString() : WiFi.localIP().toString()) + "/update";
  doc["status"] = lastStatusMsg;
}

void publishMqttStatus() {
  if (!mqttClient.connected()) return;
  JsonDocument doc;
  buildStatusJson(doc);
  String payload;
  serializeJson(doc, payload);
  mqttClient.publish(mqttTopic("status").c_str(), payload.c_str(), true);
}

// --- BLE Helpers ---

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
  notifyRing[idx].mqttPending = true;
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

void scoutDisconnect() {
  if (scoutClient) {
    if (scoutClient->isConnected()) {
      scoutClient->disconnect();
    }
    NimBLEDevice::deleteClient(scoutClient);
    scoutClient = nullptr;
  }
  scoutRxChar = nullptr;
  scoutTxChar = nullptr;
  scoutStatusChar = nullptr;
  scoutOtaDataChar = nullptr;
  scoutConnectedMac = "";
  portENTER_CRITICAL(&scoutMux);
  scoutRxLineBuf = "";
  scoutPendingLines.clear();
  portEXIT_CRITICAL(&scoutMux);
}

void scoutNotifyCallback(NimBLERemoteCharacteristic *pChr, uint8_t *pData, size_t length, bool isNotify) {
  portENTER_CRITICAL(&scoutMux);
  for (size_t i = 0; i < length; i++) {
    char c = (char)pData[i];
    if (c == '\r') continue;
    if (c == '\n') {
      if (scoutRxLineBuf.length() > 0) {
        if (scoutRxLineBuf.indexOf("\"event\"") >= 0) {
          if (scoutEvents.size() < 16) scoutEvents.push_back(scoutRxLineBuf);
        } else {
          if (scoutPendingLines.size() < 16) scoutPendingLines.push_back(scoutRxLineBuf);
        }
        scoutRxLineBuf = "";
      }
    } else if (scoutRxLineBuf.length() < 16384) {
      scoutRxLineBuf += c;
    }
  }
  portEXIT_CRITICAL(&scoutMux);
}

bool scoutAutoDiscoverAndConnect(const String &addressOverride, String &errOut) {
  String targetAddr = addressOverride;
  targetAddr.trim();

  if (targetAddr.isEmpty()) {
    NimBLEScan *scan = NimBLEDevice::getScan();
    scan->setActiveScan(true);
    scan->setInterval(100);
    scan->setWindow(80);
    scan->clearResults();
    NimBLEScanResults results = scan->getResults(4000, false);
    NimBLEUUID scoutUuid(SCOUT_SERVICE_UUID);
    for (int i = 0; i < results.getCount(); i++) {
      const NimBLEAdvertisedDevice *dev = results.getDevice(i);
      if (!dev) continue;
      String name = String(dev->getName().c_str());
      if (dev->isAdvertisingService(scoutUuid) || name == "pocket-solar-scout") {
        targetAddr = String(dev->getAddress().toString().c_str());
        break;
      }
    }
    scan->clearResults();
    if (targetAddr.isEmpty() && cfg.scoutMac.length() >= 11) {
      targetAddr = cfg.scoutMac;
    }
  }

  if (targetAddr.length() < 11) {
    errOut = "No Scout BLE MAC provided or discovered";
    return false;
  }

  scoutDisconnect();
  scoutClient = NimBLEDevice::createClient();
  if (!scoutClient) {
    errOut = "Failed to allocate Scout NimBLEClient";
    return false;
  }
  scoutClient->setConnectTimeout(10000);
  scoutClient->setConnectionParams(6, 12, 0, 400); // 7.5-15ms conn interval, 0 latency, 4s supervision timeout

  NimBLEAddress pubAddr(targetAddr.c_str(), BLE_ADDR_PUBLIC);
  bool ok = scoutClient->connect(pubAddr);
  if (!ok) {
    NimBLEAddress rndAddr(targetAddr.c_str(), BLE_ADDR_RANDOM);
    ok = scoutClient->connect(rndAddr);
  }
  if (!ok) {
    scoutDisconnect();
    errOut = String("Failed to connect to Scout BLE at ") + targetAddr;
    return false;
  }
  scoutClient->updateConnParams(6, 12, 0, 400);

  NimBLERemoteService *svc = scoutClient->getService(NimBLEUUID(SCOUT_SERVICE_UUID));
  if (!svc) {
    scoutDisconnect();
    errOut = "Scout BLE service a7c45c00 not found on peer";
    return false;
  }

  scoutRxChar = svc->getCharacteristic(NimBLEUUID(SCOUT_RX_UUID));
  scoutTxChar = svc->getCharacteristic(NimBLEUUID(SCOUT_TX_UUID));
  scoutStatusChar = svc->getCharacteristic(NimBLEUUID(SCOUT_STATUS_UUID));
  scoutOtaDataChar = svc->getCharacteristic(NimBLEUUID(SCOUT_OTA_DATA_UUID));
  if (!scoutRxChar || !scoutTxChar) {
    scoutDisconnect();
    errOut = "Scout RX/TX characteristics missing";
    return false;
  }

  if (!scoutTxChar->subscribe(true, scoutNotifyCallback)) {
    scoutDisconnect();
    errOut = "Failed to subscribe to Scout TX notifications";
    return false;
  }

  scoutConnectedMac = targetAddr;
  if (cfg.scoutMac != targetAddr) {
    cfg.scoutMac = targetAddr;
    saveConfig();
  }
  Serial.printf("[scout] Connected to BLE Scout %s\n", scoutConnectedMac.c_str());
  return true;
}

bool sendScoutCommand(JsonDocument &cmdDoc, String &respJsonOut, uint32_t timeoutMs = 20000) {
  if (!isScoutConnected()) {
    String connErr;
    if (!scoutAutoDiscoverAndConnect(cfg.scoutMac, connErr)) {
      JsonDocument errDoc;
      errDoc["ok"] = false;
      errDoc["error"] = connErr;
      serializeJson(errDoc, respJsonOut);
      return false;
    }
  }

  String reqId = String("r") + String(scoutReqCounter++);
  cmdDoc["id"] = reqId;
  String payload;
  serializeJson(cmdDoc, payload);
  payload += "\n";

  // Clear stale responses for clean RPC matching
  portENTER_CRITICAL(&scoutMux);
  scoutPendingLines.clear();
  portEXIT_CRITICAL(&scoutMux);

  size_t total = payload.length();
  size_t offset = 0;
  while (offset < total) {
    size_t len = min((size_t)180, total - offset);
    if (!scoutRxChar->writeValue((const uint8_t *)(payload.c_str() + offset), len, true)) {
      JsonDocument errDoc;
      errDoc["ok"] = false;
      errDoc["error"] = "BLE write to Scout RX failed";
      serializeJson(errDoc, respJsonOut);
      return false;
    }
    offset += len;
    if (offset < total) delay(8);
  }

  uint32_t startMs = millis();
  while (millis() - startMs < timeoutMs) {
    if (mqttClient.connected()) mqttClient.loop();

    String line;
    bool got = false;
    portENTER_CRITICAL(&scoutMux);
    if (!scoutPendingLines.empty()) {
      line = scoutPendingLines.front();
      scoutPendingLines.erase(scoutPendingLines.begin());
      got = true;
    }
    portEXIT_CRITICAL(&scoutMux);

    if (got) {
      JsonDocument checkDoc;
      if (!deserializeJson(checkDoc, line)) {
        const char *gotId = checkDoc["id"] | "";
        if (String(gotId) == reqId || String(gotId).isEmpty()) {
          respJsonOut = line;
          return true;
        }
      }
    }
    if (!isScoutConnected()) {
      JsonDocument errDoc;
      errDoc["ok"] = false;
      errDoc["error"] = "Scout BLE disconnected mid-command";
      serializeJson(errDoc, respJsonOut);
      return false;
    }
    delay(10);
  }

  JsonDocument errDoc;
  errDoc["ok"] = false;
  errDoc["error"] = "Timed out waiting for Scout BLE response";
  serializeJson(errDoc, respJsonOut);
  return false;
}

void flushScoutEventsToMqtt() {
  if (!mqttClient.connected()) return;
  while (true) {
    String ev;
    bool found = false;
    portENTER_CRITICAL(&scoutMux);
    if (!scoutEvents.empty()) {
      ev = scoutEvents.front();
      scoutEvents.erase(scoutEvents.begin());
      found = true;
    }
    portEXIT_CRITICAL(&scoutMux);
    if (!found) break;

    if (ev.indexOf("\"poll_data\"") >= 0) {
      mqttClient.publish("pocketcloud/solar-scout/data", ev.c_str());
    } else {
      mqttClient.publish("pocketcloud/solar-scout/event", ev.c_str());
    }
  }
}

// --- PSRAM-Staged Autonomous Scout BLE-OTA Relay ---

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

static uint8_t *scoutOtaPsramBuf = nullptr;
static size_t scoutOtaPsramCap = 0;
static size_t scoutOtaPsramLen = 0;
static String scoutOtaStagedMd5 = "";
static String scoutOtaUploadErr = "";
static MD5Builder scoutOtaMd5;

void freeScoutOtaPsram() {
  if (scoutOtaPsramBuf) {
    free(scoutOtaPsramBuf);
    scoutOtaPsramBuf = nullptr;
  }
  scoutOtaPsramCap = 0;
  scoutOtaPsramLen = 0;
  scoutOtaStagedMd5 = "";
}

enum ScoutOtaPhase {
  SOTA_IDLE = 0,
  SOTA_CONNECTING,
  SOTA_RUNNING,
  SOTA_FINALIZING,
  SOTA_WAIT_REBOOT,
  SOTA_DONE,
  SOTA_ERROR
};

struct ScoutOtaJob {
  ScoutOtaPhase phase = SOTA_IDLE;
  size_t totalSize = 0;
  size_t offset = 0;
  size_t chunkSize = 4096;
  int window = 5;
  int maxRetries = 6;
  int connectAttempts = 0;
  int chunkRetries = 0;
  int totalRetries = 0;
  uint32_t startedMs = 0;
  uint32_t finishedMs = 0;
  uint32_t rebootWaitStartMs = 0;
  uint32_t lastActionMs = 0;
  String targetMac = "";
  String md5 = "";
  String error = "";
  String postRebootStatusJson = "";
};

ScoutOtaJob scoutOtaJob;

const char *scoutOtaPhaseName(ScoutOtaPhase p) {
  switch (p) {
    case SOTA_IDLE: return "idle";
    case SOTA_CONNECTING: return "connecting";
    case SOTA_RUNNING: return "running";
    case SOTA_FINALIZING: return "finalizing";
    case SOTA_WAIT_REBOOT: return "wait_reboot";
    case SOTA_DONE: return "done";
    case SOTA_ERROR: return "error";
    default: return "unknown";
  }
}

bool isScoutOtaJobBusy() {
  return scoutOtaJob.phase == SOTA_CONNECTING ||
         scoutOtaJob.phase == SOTA_RUNNING ||
         scoutOtaJob.phase == SOTA_FINALIZING ||
         scoutOtaJob.phase == SOTA_WAIT_REBOOT;
}

void stopBleBeforeOta() {
  scoutOtaJob.phase = SOTA_IDLE;
  freeScoutOtaPsram();
  NimBLEScan *scan = NimBLEDevice::getScan();
  if (scan && scan->isScanning()) {
    scan->stop();
  }
  scoutDisconnect();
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

  if (bleClient) {
    if (bleClient->isConnected()) bleClient->disconnect();
    NimBLEDevice::deleteClient(bleClient);
    bleClient = nullptr;
    blePeerAddr = "";
    blePeerAddrType = -1;
  }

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
  if (!isBleConnected()) {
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

// --- MQTT ---

void handleMqttMessage(char *topic, byte *payload, unsigned int length) {
  String topicStr(topic);
  String msg;
  msg.reserve(length + 1);
  for (unsigned int i = 0; i < length; i++) {
    msg += (char)payload[i];
  }
  Serial.printf("[mqtt] cmd on %s: %s\n", topic, msg.c_str());

  if (topicStr == "pocketcloud/solar-scout/cmd") {
    JsonDocument sReq;
    DeserializationError sErr = deserializeJson(sReq, msg);
    if (sErr) {
      String errJson = String("{\"ok\":false,\"error\":\"Invalid JSON: ") + sErr.c_str() + "\"}";
      mqttClient.publish("pocketcloud/solar-scout/resp", errJson.c_str());
      return;
    }
    String sResp;
    sendScoutCommand(sReq, sResp, 20000);
    mqttClient.publish("pocketcloud/solar-scout/resp", sResp.c_str());
    return;
  }

  JsonDocument reqDoc;
  DeserializationError err = deserializeJson(reqDoc, msg);
  JsonDocument respDoc;
  if (err) {
    respDoc["ok"] = false;
    respDoc["error"] = String("Invalid JSON: ") + err.c_str();
    String out;
    serializeJson(respDoc, out);
    mqttClient.publish(mqttTopic("resp").c_str(), out.c_str());
    return;
  }

  String cmd = String((const char *)(reqDoc["cmd"] | ""));
  cmd.toLowerCase();
  String reqId = String((const char *)(reqDoc["id"] | ""));
  if (reqId.length() > 0) respDoc["id"] = reqId;
  respDoc["cmd"] = cmd;

  if (cmd == "scan") {
    int dur = reqDoc["duration"] | 5;
    bool active = reqDoc["active"] | true;
    String filter = String((const char *)(reqDoc["filter"] | ""));
    runBleScanToJson(dur, active, filter, respDoc);
  } else if (cmd == "connect") {
    String addr = String((const char *)(reqDoc["address"] | ""));
    int addrType = reqDoc["addrType"] | -1;
    int timeoutMs = reqDoc["timeoutMs"] | 10000;
    String connErr;
    if (connectBlePeer(addr, addrType, timeoutMs, connErr)) {
      buildGattTree(respDoc);
    } else {
      respDoc["ok"] = false;
      respDoc["error"] = connErr;
    }
  } else if (cmd == "disconnect") {
    stopBleBeforeOta();
    respDoc["ok"] = true;
  } else if (cmd == "read") {
    String svc = String((const char *)(reqDoc["service"] | ""));
    String chr = String((const char *)(reqDoc["characteristic"] | ""));
    String rErr;
    NimBLERemoteCharacteristic *pChr = resolveCharacteristic(svc, chr, rErr);
    if (!pChr) {
      respDoc["ok"] = false;
      respDoc["error"] = rErr;
    } else {
      NimBLEAttValue val = pChr->readValue();
      const uint8_t *buf = val.data();
      size_t vlen = val.size();
      respDoc["ok"] = true;
      respDoc["hex"] = toHex(buf, vlen);
      respDoc["base64"] = toBase64(buf, vlen);
      respDoc["ascii"] = toAsciiPreview(buf, vlen);
      respDoc["length"] = vlen;
    }
  } else if (cmd == "write") {
    String svc = String((const char *)(reqDoc["service"] | ""));
    String chr = String((const char *)(reqDoc["characteristic"] | ""));
    String hexStr = String((const char *)(reqDoc["hex"] | ""));
    bool withResp = reqDoc["response"] | true;
    String rErr;
    NimBLERemoteCharacteristic *pChr = resolveCharacteristic(svc, chr, rErr);
    std::vector<uint8_t> bytes;
    if (!pChr) {
      respDoc["ok"] = false;
      respDoc["error"] = rErr;
    } else if (!parseHexBytes(hexStr, bytes)) {
      respDoc["ok"] = false;
      respDoc["error"] = "Invalid hex payload";
    } else {
      bool ok = pChr->writeValue(bytes.data(), bytes.size(), withResp);
      respDoc["ok"] = ok;
      respDoc["writtenBytes"] = bytes.size();
      if (!ok) respDoc["error"] = "BLE writeValue failed";
    }
  } else if (cmd == "subscribe") {
    String svc = String((const char *)(reqDoc["service"] | ""));
    String chr = String((const char *)(reqDoc["characteristic"] | ""));
    bool indicate = reqDoc["indicate"] | false;
    String rErr;
    NimBLERemoteCharacteristic *pChr = resolveCharacteristic(svc, chr, rErr);
    if (!pChr) {
      respDoc["ok"] = false;
      respDoc["error"] = rErr;
    } else {
      bool ok = pChr->subscribe(!indicate, bleNotifyCallback);
      respDoc["ok"] = ok;
      if (!ok) respDoc["error"] = "BLE subscribe failed";
    }
  } else if (cmd == "led") {
    if (!reqDoc["flash"].isNull()) setFlashLed(reqDoc["flash"] | 0);
    if (!reqDoc["status"].isNull()) setStatusLed((reqDoc["status"] | 0) != 0);
    respDoc["ok"] = true;
  } else if (cmd == "reboot") {
    respDoc["ok"] = true;
    String out;
    serializeJson(respDoc, out);
    mqttClient.publish(mqttTopic("resp").c_str(), out.c_str());
    delay(250);
    ESP.restart();
    return;
  } else {
    respDoc["ok"] = false;
    respDoc["error"] = "Unknown cmd (use scan|connect|disconnect|read|write|subscribe|led|reboot)";
  }

  String out;
  serializeJson(respDoc, out);
  mqttClient.publish(mqttTopic("resp").c_str(), out.c_str());
}

void ensureMqttConnected() {
  if (apMode || WiFi.status() != WL_CONNECTED) return;
  if (mqttClient.connected()) return;
  uint32_t now = millis();
  if (lastMqttAttemptMs != 0 && now - lastMqttAttemptMs < 10000UL) return;
  lastMqttAttemptMs = now;

  mqttClient.setServer(cfg.mqttHost.c_str(), (uint16_t)cfg.mqttPort);
  mqttClient.setCallback(handleMqttMessage);
  mqttClient.setBufferSize(2048);

  String clientId = cfg.hostname + "-" + String((uint32_t)(ESP.getEfuseMac() & 0xFFFFFF), HEX);
  String statusTopic = mqttTopic("status");
  String lwtPayload = "{\"online\":false,\"hostname\":\"" + cfg.hostname + "\"}";

  if (mqttClient.connect(clientId.c_str(), nullptr, nullptr, statusTopic.c_str(), 0, true, lwtPayload.c_str())) {
    Serial.printf("[mqtt] Connected to %s:%d as %s\n", cfg.mqttHost.c_str(), cfg.mqttPort, clientId.c_str());
    mqttClient.subscribe(mqttTopic("cmd").c_str());
    mqttClient.subscribe("pocketcloud/solar-scout/cmd");
    publishMqttStatus();
    lastHeartbeatMs = millis();
  } else {
    Serial.printf("[mqtt] Connect failed (rc=%d) to %s:%d\n", mqttClient.state(), cfg.mqttHost.c_str(), cfg.mqttPort);
  }
}

void flushPendingNotificationsToMqtt() {
  if (!mqttClient.connected()) return;
  while (true) {
    NotifyEntry item;
    bool found = false;
    portENTER_CRITICAL(&notifyMux);
    for (size_t i = 0; i < notifyCount; i++) {
      size_t idx = (notifyHead + i) % NOTIFY_RING_SIZE;
      if (notifyRing[idx].mqttPending) {
        notifyRing[idx].mqttPending = false;
        item = notifyRing[idx];
        found = true;
        break;
      }
    }
    portEXIT_CRITICAL(&notifyMux);
    if (!found) break;

    JsonDocument doc;
    doc["tsMs"] = item.tsMs;
    doc["service"] = item.service;
    doc["characteristic"] = item.characteristic;
    doc["hex"] = item.hex;
    doc["length"] = item.length;
    doc["isNotify"] = item.isNotify;
    String payload;
    serializeJson(doc, payload);
    mqttClient.publish(mqttTopic("notify").c_str(), payload.c_str());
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
  String ipStr = apMode ? WiFi.softAPIP().toString() : WiFi.localIP().toString();
  String modeStr = apMode ? "Setup AP (192.168.4.1)" : ("LAN Connected (" + ipStr + ")");
  String partStr = getRunningPartitionLabel();
  String html =
    "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
    "<title>Pocket Cloud · ESP32-CAM BLE Proxy</title>"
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
    "img{max-width:100%;border-radius:8px;border:1px solid #1d2a42;margin-top:8px;display:none}"
    ".row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}"
    "</style></head><body><div class='wrap'>"
    "<div class='card'><h1>Pocket Cloud ESP32-CAM BLE Proxy v" + String(FW_VERSION) + "</h1>"
    "<div class='meta'>" + htmlEscape(modeStr) + " · Host: <b>" + htmlEscape(cfg.hostname) + ".local</b>"
    " · Partition: <b>" + htmlEscape(partStr) + "</b> · Heap: " + String(ESP.getFreeHeap()) + " B"
    " · RSSI: " + String(WiFi.RSSI()) + " dBm · MQTT: " + (mqttClient.connected() ? "Connected" : "Disconnected") +
    " · BLE Peer: " + (isBleConnected() ? htmlEscape(blePeerAddr) : "None") + "</div>"
    "<div class='row'>"
    "<button type='button' onclick='runScan()'>BLE Scan (5s)</button>"
    "<button type='button' onclick='snapCam()'>Camera Snapshot</button>"
    "<button type='button' onclick='setFlash(40)'>Flash On</button>"
    "<button type='button' onclick='setFlash(0)'>Flash Off</button>"
    "</div><img id='camImg' alt='Snapshot'><pre id='out'>Ready.</pre></div>"
    "<div class='card'><h2>Wi-Fi OTA Firmware Update (.bin)</h2>"
    "<form method='POST' action='/update' enctype='multipart/form-data'>"
    "<input type='file' name='update' accept='.bin' required>"
    "<button class='alt' type='submit'>Upload &amp; Flash OTA</button></form></div>"
    "<div class='card'><h2>Node Configuration</h2>"
    "<form method='POST' action='/save'>"
    "<label>Wi-Fi SSID</label><input name='ssid' value='" + htmlEscape(cfg.ssid) + "' required>"
    "<label>Wi-Fi Password (leave blank to keep current)</label><input type='password' name='pass' value=''>"
    "<label>mDNS / Hostname</label><input name='hostname' value='" + htmlEscape(cfg.hostname) + "' required>"
    "<label>MQTT Broker Host</label><input name='mqtt_host' value='" + htmlEscape(cfg.mqttHost) + "'>"
    "<label>MQTT Broker Port</label><input name='mqtt_port' type='number' value='" + String(cfg.mqttPort) + "'>"
    "<label>Default Scout BLE MAC</label><input name='scout_mac' value='" + htmlEscape(cfg.scoutMac) + "'>"
    "<label>Background BLE Watch Interval (sec, 0=off)</label><input name='watch_sec' type='number' min='0' max='3600' value='" + String(cfg.watchSec) + "'>"
    "<button type='submit'>Save &amp; Reboot</button></form></div>"
    "</div><script>"
    "async function runScan(){const o=document.getElementById('out');o.textContent='Scanning BLE (5s)...';const r=await fetch('/ble/scan?duration=5');o.textContent=JSON.stringify(await r.json(),null,2);}"
    "function snapCam(){const img=document.getElementById('camImg');img.style.display='block';img.src='/capture?t='+Date.now();}"
    "async function setFlash(v){await fetch('/led',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({flash:v})});}"
    "</script></body></html>";
  webServer.send(200, "text/html", html);
}

void handleSaveConfig() {
  if (webServer.hasArg("ssid")) cfg.ssid = webServer.arg("ssid");
  if (webServer.hasArg("pass") && webServer.arg("pass").length() > 0) cfg.pass = webServer.arg("pass");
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
  if (webServer.hasArg("watch_sec")) {
    int ws = webServer.arg("watch_sec").toInt();
    if (ws >= 0 && ws <= 3600) cfg.watchSec = ws;
  }
  if (webServer.hasArg("scout_mac")) {
    String sm = webServer.arg("scout_mac");
    sm.trim();
    if (sm.length() >= 11) cfg.scoutMac = sm;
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
  if (!isBleConnected()) return sendJsonError(409, "No active BLE peer connected");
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
  stopBleBeforeOta();
  JsonDocument doc;
  doc["ok"] = true;
  sendJsonDoc(200, doc);
}

void handleBleWatchHttp() {
  JsonDocument req;
  String err;
  if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
  int intervalSec = req["intervalSec"] | 0;
  int durationSec = req["durationSec"] | 4;
  bool active = req["active"] | false;

  cfg.watchSec = constrain(intervalSec, 0, 3600);
  watchScanDurationSec = constrain(durationSec, 1, 15);
  watchScanActive = active;
  lastWatchScanMs = 0;
  saveConfig();

  JsonDocument doc;
  doc["ok"] = true;
  doc["intervalSec"] = cfg.watchSec;
  doc["durationSec"] = watchScanDurationSec;
  doc["active"] = watchScanActive;
  sendJsonDoc(200, doc);
}

void handleCaptureHttp() {
  int flashDuty = webServer.hasArg("flash") ? constrain(webServer.arg("flash").toInt(), 0, 128) : 0;

  camera_config_t camCfg;
  camCfg.ledc_channel = LEDC_CHANNEL_0;
  camCfg.ledc_timer = LEDC_TIMER_0;
  camCfg.pin_d0 = Y2_GPIO_NUM;
  camCfg.pin_d1 = Y3_GPIO_NUM;
  camCfg.pin_d2 = Y4_GPIO_NUM;
  camCfg.pin_d3 = Y5_GPIO_NUM;
  camCfg.pin_d4 = Y6_GPIO_NUM;
  camCfg.pin_d5 = Y7_GPIO_NUM;
  camCfg.pin_d6 = Y8_GPIO_NUM;
  camCfg.pin_d7 = Y9_GPIO_NUM;
  camCfg.pin_xclk = XCLK_GPIO_NUM;
  camCfg.pin_pclk = PCLK_GPIO_NUM;
  camCfg.pin_vsync = VSYNC_GPIO_NUM;
  camCfg.pin_href = HREF_GPIO_NUM;
  camCfg.pin_sccb_sda = SIOD_GPIO_NUM;
  camCfg.pin_sccb_scl = SIOC_GPIO_NUM;
  camCfg.pin_pwdn = PWDN_GPIO_NUM;
  camCfg.pin_reset = RESET_GPIO_NUM;
  camCfg.xclk_freq_hz = 10000000;
  camCfg.pixel_format = PIXFORMAT_JPEG;
  camCfg.grab_mode = CAMERA_GRAB_LATEST;

  if (psramFound()) {
    camCfg.frame_size = FRAMESIZE_SVGA;
    camCfg.jpeg_quality = 12;
    camCfg.fb_count = 1;
    camCfg.fb_location = CAMERA_FB_IN_PSRAM;
  } else {
    camCfg.frame_size = FRAMESIZE_QVGA;
    camCfg.jpeg_quality = 14;
    camCfg.fb_count = 1;
    camCfg.fb_location = CAMERA_FB_IN_DRAM;
  }

  esp_err_t err = esp_camera_init(&camCfg);
  if (err != ESP_OK) {
    return sendJsonError(503, String("Camera init failed: 0x") + String((unsigned int)err, HEX));
  }

  if (flashDuty > 0) {
    setFlashLed(flashDuty);
    delay(120);
  }

  // Discard first frame for AEC/AWB stabilization
  camera_fb_t *warm = esp_camera_fb_get();
  if (warm) esp_camera_fb_return(warm);

  camera_fb_t *fb = esp_camera_fb_get();
  if (flashDuty > 0) setFlashLed(0);

  if (!fb) {
    esp_camera_deinit();
    return sendJsonError(503, "Camera frame capture failed");
  }

  webServer.sendHeader("Cache-Control", "no-store");
  webServer.send_P(200, "image/jpeg", (const char *)fb->buf, fb->len);
  esp_camera_fb_return(fb);
  esp_camera_deinit();
}

void handleLedHttp() {
  JsonDocument req;
  String err;
  if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
  if (!req["flash"].isNull()) setFlashLed(req["flash"] | 0);
  if (!req["status"].isNull()) setStatusLed((req["status"] | 0) != 0);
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

void sendRawJsonResponse(int code, const String &jsonStr) {
  webServer.sendHeader("Cache-Control", "no-store");
  webServer.send(code, "application/json", jsonStr);
}

void handleScoutConnectHttp() {
  String addrOverride = cfg.scoutMac;
  if (webServer.hasArg("plain") && webServer.arg("plain").length() > 0) {
    JsonDocument req;
    if (!deserializeJson(req, webServer.arg("plain"))) {
      String a = String((const char *)(req["address"] | ""));
      a.trim();
      if (a.length() >= 11) addrOverride = a;
    }
  }
  String err;
  if (!scoutAutoDiscoverAndConnect(addrOverride, err)) {
    return sendJsonError(502, err);
  }
  JsonDocument cmdDoc;
  cmdDoc["cmd"] = "status";
  String resp;
  bool ok = sendScoutCommand(cmdDoc, resp, 10000);
  sendRawJsonResponse(ok ? 200 : 502, resp);
}

void handleScoutSimpleCmd(const char *cmdName, uint32_t timeoutMs = 20000) {
  JsonDocument doc;
  if (webServer.hasArg("plain") && webServer.arg("plain").length() > 0) {
    String err;
    if (!parseHttpBodyJson(doc, err)) return sendJsonError(400, err);
  }
  doc["cmd"] = cmdName;
  String resp;
  bool ok = sendScoutCommand(doc, resp, timeoutMs);
  sendRawJsonResponse(ok ? 200 : 502, resp);
}

void handleScoutOtaChunkHttp() {
  JsonDocument req;
  String err;
  if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);

  if (!isScoutConnected()) {
    if (!scoutAutoDiscoverAndConnect(cfg.scoutMac, err)) {
      return sendJsonError(502, err);
    }
  }
  if (!scoutOtaDataChar) {
    return sendJsonError(502, "Scout BLE-OTA characteristic a7c45c04 not available (Scout needs v1.2.0+)");
  }

  size_t offset = (size_t)(req["offset"] | 0);
  String crc32 = String((const char *)(req["crc32"] | ""));
  String b64 = String((const char *)(req["b64"] | ""));
  bool isRetry = req["retry"] | false;

  std::vector<uint8_t> chunk;
  if (!decodeBase64(b64, chunk) || chunk.empty() || chunk.size() > 4096) {
    return sendJsonError(400, "Invalid or oversized base64 chunk (max 4096 bytes)");
  }

  if (isRetry) {
    JsonDocument resetDoc;
    resetDoc["cmd"] = "ota_reset_stage";
    String resetResp;
    sendScoutCommand(resetDoc, resetResp, 8000);
  }

  int peerMtu = (int)scoutClient->getMTU();
  int pktSize = min(495, max(20, peerMtu - 3));
  int window = isRetry ? 1 : constrain((int)(req["window"] | 5), 1, 8);
  int pktIdx = 0;
  for (size_t pos = 0; pos < chunk.size(); pos += (size_t)pktSize) {
    size_t n = min((size_t)pktSize, chunk.size() - pos);
    bool isLast = (pos + n >= chunk.size());
    bool needResp = isLast || (((pktIdx + 1) % window) == 0);
    bool wrote = scoutOtaDataChar->writeValue(chunk.data() + pos, n, needResp);
    if (!wrote && !needResp) {
      delay(15);
      wrote = scoutOtaDataChar->writeValue(chunk.data() + pos, n, true);
    }
    if (!wrote) {
      return sendJsonError(502, "BLE writeValue to Scout OTA data char failed");
    }
    pktIdx++;
  }

  JsonDocument commitDoc;
  commitDoc["cmd"] = "ota_commit";
  commitDoc["offset"] = (uint32_t)offset;
  commitDoc["len"] = (uint32_t)chunk.size();
  commitDoc["crc32"] = crc32;

  String commitResp;
  bool ok = sendScoutCommand(commitDoc, commitResp, 15000);
  bool commitOk = ok && commitResp.indexOf("\"ok\":true") >= 0;
  sendRawJsonResponse(commitOk ? 200 : 502, commitResp);
}

void handleScoutOtaEndHttp() {
  JsonDocument doc;
  doc["cmd"] = "ota_end";
  String resp;
  bool ok = sendScoutCommand(doc, resp, 20000);
  bool endOk = ok && resp.indexOf("\"ok\":true") >= 0;
  sendRawJsonResponse(endOk ? 200 : 502, resp);
  if (endOk) {
    scoutDisconnect();
  }
}

void handleScoutOtaUpload() {
  HTTPUpload &upload = webServer.upload();
  if (upload.status == UPLOAD_FILE_START) {
    scoutOtaJob.phase = SOTA_IDLE;
    scoutOtaJob.error = "";
    scoutOtaJob.postRebootStatusJson = "";
    scoutDisconnect(); // keep Wi-Fi upload at full speed without BLE coex
    freeScoutOtaPsram();
    scoutOtaUploadErr = "";
    if (!psramFound()) {
      scoutOtaUploadErr = "PSRAM not available";
      return;
    }
    const size_t cap = 1966080;
    scoutOtaPsramBuf = (uint8_t *)ps_malloc(cap);
    if (!scoutOtaPsramBuf) {
      scoutOtaUploadErr = "Failed to allocate 1.9MB PSRAM staging buffer";
      return;
    }
    scoutOtaPsramCap = cap;
    scoutOtaPsramLen = 0;
    scoutOtaMd5.begin();
    Serial.printf("[scout-ota-psram] Start staging upload: %s (freePsram=%u)\n",
                  upload.filename.c_str(), (unsigned int)ESP.getFreePsram());
  } else if (upload.status == UPLOAD_FILE_WRITE) {
    if (scoutOtaUploadErr.isEmpty() && scoutOtaPsramBuf) {
      if (scoutOtaPsramLen + upload.currentSize <= scoutOtaPsramCap) {
        memcpy(scoutOtaPsramBuf + scoutOtaPsramLen, upload.buf, upload.currentSize);
        scoutOtaMd5.add(upload.buf, upload.currentSize);
        scoutOtaPsramLen += upload.currentSize;
      } else {
        scoutOtaUploadErr = "Firmware exceeds 1.9MB PSRAM staging cap";
      }
    }
  } else if (upload.status == UPLOAD_FILE_END) {
    if (scoutOtaUploadErr.isEmpty() && scoutOtaPsramBuf && scoutOtaPsramLen > 0) {
      scoutOtaMd5.calculate();
      scoutOtaStagedMd5 = scoutOtaMd5.toString();
      scoutOtaStagedMd5.toLowerCase();
      Serial.printf("[scout-ota-psram] Staged %u bytes (md5=%s)\n",
                    (unsigned int)scoutOtaPsramLen, scoutOtaStagedMd5.c_str());
    }
  } else if (upload.status == UPLOAD_FILE_ABORTED) {
    scoutOtaUploadErr = "Upload aborted";
    freeScoutOtaPsram();
  }
}

void handleScoutOtaUploadDone() {
  if (!scoutOtaUploadErr.isEmpty() || !scoutOtaPsramBuf || scoutOtaPsramLen == 0) {
    String msg = scoutOtaUploadErr.length() ? scoutOtaUploadErr : String("No firmware bytes staged");
    freeScoutOtaPsram();
    return sendJsonError(500, msg);
  }
  JsonDocument doc;
  doc["ok"] = true;
  doc["stagedBytes"] = (uint32_t)scoutOtaPsramLen;
  doc["md5"] = scoutOtaStagedMd5;
  doc["freePsram"] = (uint32_t)ESP.getFreePsram();
  sendJsonDoc(200, doc);
}

void handleScoutOtaStartHttp() {
  if (!scoutOtaPsramBuf || scoutOtaPsramLen == 0) {
    return sendJsonError(400, "No firmware staged in PSRAM (POST /scout/ota/upload first)");
  }
  if (isScoutOtaJobBusy()) {
    return sendJsonError(409, "Scout BLE-OTA job is already running");
  }

  JsonDocument req;
  if (webServer.hasArg("plain") && webServer.arg("plain").length() > 0) {
    String err;
    if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
  }

  String expectedMd5 = String((const char *)(req["expectedMd5"] | ""));
  expectedMd5.trim();
  expectedMd5.toLowerCase();
  if (expectedMd5.length() > 0 && expectedMd5 != scoutOtaStagedMd5) {
    return sendJsonError(400, String("Staged MD5 mismatch: got ") + scoutOtaStagedMd5);
  }

  String targetMac = String((const char *)(req["mac"] | ""));
  targetMac.trim();
  if (targetMac.length() < 11) targetMac = cfg.scoutMac;

  scoutOtaJob.phase = SOTA_CONNECTING;
  scoutOtaJob.totalSize = scoutOtaPsramLen;
  scoutOtaJob.offset = 0;
  scoutOtaJob.chunkSize = (size_t)constrain((int)(req["chunkSize"] | 4096), 256, 4096);
  scoutOtaJob.window = constrain((int)(req["window"] | 5), 1, 8);
  scoutOtaJob.maxRetries = constrain((int)(req["maxRetries"] | 6), 1, 12);
  scoutOtaJob.connectAttempts = 0;
  scoutOtaJob.chunkRetries = 0;
  scoutOtaJob.totalRetries = 0;
  scoutOtaJob.startedMs = millis();
  scoutOtaJob.finishedMs = 0;
  scoutOtaJob.rebootWaitStartMs = 0;
  scoutOtaJob.lastActionMs = 0;
  scoutOtaJob.targetMac = targetMac;
  scoutOtaJob.md5 = scoutOtaStagedMd5;
  scoutOtaJob.error = "";
  scoutOtaJob.postRebootStatusJson = "";

  JsonDocument doc;
  doc["ok"] = true;
  doc["phase"] = scoutOtaPhaseName(scoutOtaJob.phase);
  doc["totalSize"] = (uint32_t)scoutOtaJob.totalSize;
  doc["md5"] = scoutOtaJob.md5;
  doc["window"] = scoutOtaJob.window;
  doc["chunkSize"] = (uint32_t)scoutOtaJob.chunkSize;
  sendJsonDoc(200, doc);
}

void handleScoutOtaStatusHttp() {
  JsonDocument doc;
  doc["ok"] = (scoutOtaJob.phase != SOTA_ERROR);
  doc["phase"] = scoutOtaPhaseName(scoutOtaJob.phase);
  doc["stagedBytes"] = (uint32_t)scoutOtaPsramLen;
  doc["totalSize"] = (uint32_t)scoutOtaJob.totalSize;
  doc["offset"] = (uint32_t)scoutOtaJob.offset;
  float pct = (scoutOtaJob.totalSize > 0)
                ? ((scoutOtaJob.offset * 100.0f) / (float)scoutOtaJob.totalSize)
                : 0.0f;
  doc["pct"] = roundf(pct * 10.0f) / 10.0f;

  uint32_t elapsedMs = 0;
  if (scoutOtaJob.finishedMs > scoutOtaJob.startedMs) {
    elapsedMs = scoutOtaJob.finishedMs - scoutOtaJob.startedMs;
  } else if (scoutOtaJob.startedMs > 0) {
    elapsedMs = millis() - scoutOtaJob.startedMs;
  }
  float elapsedSec = (float)elapsedMs / 1000.0f;
  float kbps = (elapsedMs > 50 && scoutOtaJob.offset > 0)
                 ? ((scoutOtaJob.offset / 1024.0f) / ((float)elapsedMs / 1000.0f))
                 : 0.0f;
  doc["elapsedSec"] = roundf(elapsedSec * 10.0f) / 10.0f;
  doc["kbps"] = roundf(kbps * 100.0f) / 100.0f;
  doc["totalRetries"] = scoutOtaJob.totalRetries;
  doc["chunkRetries"] = scoutOtaJob.chunkRetries;
  doc["window"] = scoutOtaJob.window;
  doc["mtu"] = isScoutConnected() ? (int)scoutClient->getMTU() : 0;
  doc["md5"] = scoutOtaJob.md5.length() ? scoutOtaJob.md5 : scoutOtaStagedMd5;
  doc["error"] = scoutOtaJob.error;

  if (scoutOtaJob.phase == SOTA_DONE && scoutOtaJob.postRebootStatusJson.length() > 0) {
    JsonDocument stDoc;
    if (!deserializeJson(stDoc, scoutOtaJob.postRebootStatusJson)) {
      doc["scoutStatus"] = stDoc.as<JsonVariantConst>();
    }
  }
  sendJsonDoc(200, doc);
}

void handleScoutOtaAbortHttp() {
  scoutOtaJob.phase = SOTA_IDLE;
  scoutOtaJob.error = "Aborted";
  freeScoutOtaPsram();
  if (isScoutConnected()) {
    JsonDocument doc;
    doc["cmd"] = "ota_abort";
    String resp;
    bool ok = sendScoutCommand(doc, resp, 10000);
    return sendRawJsonResponse(ok ? 200 : 502, resp);
  }
  webServer.send(200, "application/json", "{\"ok\":true,\"aborted\":true}");
}

void stepScoutOtaJob() {
  if (!isScoutOtaJobBusy()) return;
  uint32_t now = millis();

  if (scoutOtaJob.phase == SOTA_CONNECTING) {
    if (scoutOtaJob.lastActionMs != 0 && (now - scoutOtaJob.lastActionMs) < 1200UL) return;
    scoutOtaJob.lastActionMs = now;
    if (!scoutOtaPsramBuf || scoutOtaJob.totalSize == 0) {
      scoutOtaJob.phase = SOTA_ERROR;
      scoutOtaJob.error = "PSRAM firmware buffer missing";
      freeScoutOtaPsram();
      return;
    }

    String connErr;
    if (!isScoutConnected() ||
        (!scoutOtaJob.targetMac.isEmpty() && !scoutConnectedMac.equalsIgnoreCase(scoutOtaJob.targetMac))) {
      if (!scoutAutoDiscoverAndConnect(scoutOtaJob.targetMac, connErr)) {
        scoutOtaJob.connectAttempts++;
        if (scoutOtaJob.connectAttempts >= 6) {
          scoutOtaJob.phase = SOTA_ERROR;
          scoutOtaJob.error = connErr.length() ? connErr : String("Failed to connect Scout BLE");
          freeScoutOtaPsram();
        }
        return;
      }
    }
    if (!scoutOtaDataChar) {
      scoutOtaJob.phase = SOTA_ERROR;
      scoutOtaJob.error = "Scout BLE-OTA characteristic a7c45c04 not available";
      freeScoutOtaPsram();
      return;
    }

    JsonDocument beginDoc;
    beginDoc["cmd"] = "ota_begin";
    beginDoc["size"] = (uint32_t)scoutOtaJob.totalSize;
    beginDoc["md5"] = scoutOtaJob.md5;
    String beginResp;
    bool ok = sendScoutCommand(beginDoc, beginResp, 15000);
    if (ok && beginResp.indexOf("\"ok\":true") >= 0) {
      scoutOtaJob.phase = SOTA_RUNNING;
      scoutOtaJob.startedMs = millis();
      scoutOtaJob.lastActionMs = scoutOtaJob.startedMs;
      Serial.printf("[scout-ota-psram] ota_begin ok (%u bytes), pumping chunks (mtu=%u, window=%d)\n",
                    (unsigned int)scoutOtaJob.totalSize,
                    (unsigned int)scoutClient->getMTU(),
                    scoutOtaJob.window);
    } else {
      scoutOtaJob.connectAttempts++;
      if (scoutOtaJob.connectAttempts >= 6) {
        scoutOtaJob.phase = SOTA_ERROR;
        scoutOtaJob.error = beginResp.length() ? beginResp : String("ota_begin failed");
        freeScoutOtaPsram();
      }
    }
    return;
  }

  if (scoutOtaJob.phase == SOTA_RUNNING) {
    if (!scoutOtaPsramBuf || scoutOtaJob.offset >= scoutOtaJob.totalSize) {
      scoutOtaJob.phase = SOTA_FINALIZING;
      return;
    }
    if (!isScoutConnected() || !scoutOtaDataChar) {
      String connErr;
      if (!scoutAutoDiscoverAndConnect(scoutOtaJob.targetMac, connErr) || !scoutOtaDataChar) {
        scoutOtaJob.chunkRetries++;
        scoutOtaJob.totalRetries++;
        if (scoutOtaJob.chunkRetries >= scoutOtaJob.maxRetries) {
          scoutOtaJob.phase = SOTA_ERROR;
          scoutOtaJob.error = connErr.length() ? connErr : String("Lost Scout BLE connection mid-OTA");
          freeScoutOtaPsram();
        } else {
          delay(250);
        }
        return;
      }
    }

    size_t len = min(scoutOtaJob.chunkSize, scoutOtaJob.totalSize - scoutOtaJob.offset);
    const uint8_t *ptr = scoutOtaPsramBuf + scoutOtaJob.offset;
    String crcHex = formatHex32(computeCrc32(ptr, len));

    bool chunkOk = true;
    String chunkErr = "";
    if (scoutOtaJob.chunkRetries > 0) {
      JsonDocument resetDoc;
      resetDoc["cmd"] = "ota_reset_stage";
      String resetResp;
      sendScoutCommand(resetDoc, resetResp, 8000);
    }

    int peerMtu = (int)scoutClient->getMTU();
    int pktSize = min(495, max(20, peerMtu - 3));
    int effectiveWindow = (scoutOtaJob.chunkRetries > 0) ? 1 : scoutOtaJob.window;
    int pktIdx = 0;
    for (size_t pos = 0; pos < len; pos += (size_t)pktSize) {
      size_t n = min((size_t)pktSize, len - pos);
      bool isLast = (pos + n >= len);
      bool needResp = isLast || (((pktIdx + 1) % effectiveWindow) == 0);
      bool wrote = scoutOtaDataChar->writeValue(ptr + pos, n, needResp);
      if (!wrote && !needResp) {
        delay(15);
        wrote = scoutOtaDataChar->writeValue(ptr + pos, n, true);
      }
      if (!wrote) {
        chunkOk = false;
        chunkErr = "BLE writeValue to Scout OTA data char failed";
        break;
      }
      pktIdx++;
    }

    if (chunkOk) {
      JsonDocument commitDoc;
      commitDoc["cmd"] = "ota_commit";
      commitDoc["offset"] = (uint32_t)scoutOtaJob.offset;
      commitDoc["len"] = (uint32_t)len;
      commitDoc["crc32"] = crcHex;
      String commitResp;
      bool cmdOk = sendScoutCommand(commitDoc, commitResp, 15000);
      if (!cmdOk || commitResp.indexOf("\"ok\":true") < 0) {
        chunkOk = false;
        chunkErr = commitResp.length() ? commitResp : String("ota_commit failed");
      }
    }

    if (chunkOk) {
      scoutOtaJob.offset += len;
      scoutOtaJob.chunkRetries = 0;
      if (scoutOtaJob.offset >= scoutOtaJob.totalSize) {
        scoutOtaJob.phase = SOTA_FINALIZING;
      }
    } else {
      scoutOtaJob.chunkRetries++;
      scoutOtaJob.totalRetries++;
      Serial.printf("[scout-ota-psram] Chunk offset=%u retry %d/%d: %s\n",
                    (unsigned int)scoutOtaJob.offset,
                    scoutOtaJob.chunkRetries,
                    scoutOtaJob.maxRetries,
                    chunkErr.c_str());
      if (scoutOtaJob.chunkRetries >= scoutOtaJob.maxRetries) {
        if (isScoutConnected()) {
          JsonDocument abortDoc;
          abortDoc["cmd"] = "ota_abort";
          String abortResp;
          sendScoutCommand(abortDoc, abortResp, 5000);
        }
        scoutOtaJob.phase = SOTA_ERROR;
        scoutOtaJob.error = chunkErr;
        freeScoutOtaPsram();
      } else {
        delay(100);
      }
    }
    return;
  }

  if (scoutOtaJob.phase == SOTA_FINALIZING) {
    JsonDocument endDoc;
    endDoc["cmd"] = "ota_end";
    String endResp;
    bool ok = sendScoutCommand(endDoc, endResp, 20000);
    if (ok && endResp.indexOf("\"ok\":true") >= 0) {
      scoutDisconnect();
      scoutOtaJob.rebootWaitStartMs = millis();
      scoutOtaJob.lastActionMs = scoutOtaJob.rebootWaitStartMs;
      scoutOtaJob.phase = SOTA_WAIT_REBOOT;
      Serial.println("[scout-ota-psram] ota_end accepted; waiting for Scout reboot over BLE...");
    } else {
      scoutOtaJob.phase = SOTA_ERROR;
      scoutOtaJob.error = endResp.length() ? endResp : String("ota_end failed");
      freeScoutOtaPsram();
    }
    return;
  }

  if (scoutOtaJob.phase == SOTA_WAIT_REBOOT) {
    if ((now - scoutOtaJob.rebootWaitStartMs) < 4000UL) return;
    if ((now - scoutOtaJob.rebootWaitStartMs) > 45000UL) {
      scoutOtaJob.phase = SOTA_ERROR;
      scoutOtaJob.error = "Scout did not reconnect over BLE after ota_end";
      freeScoutOtaPsram();
      return;
    }
    if ((now - scoutOtaJob.lastActionMs) < 2500UL) return;
    scoutOtaJob.lastActionMs = now;

    String connErr;
    if (!scoutAutoDiscoverAndConnect(scoutOtaJob.targetMac, connErr)) return;

    JsonDocument stDoc;
    stDoc["cmd"] = "status";
    String stResp;
    if (sendScoutCommand(stDoc, stResp, 10000) && stResp.indexOf("\"ok\":true") >= 0) {
      scoutOtaJob.postRebootStatusJson = stResp;
      scoutOtaJob.finishedMs = millis();
      scoutOtaJob.phase = SOTA_DONE;
      freeScoutOtaPsram();
      Serial.println("[scout-ota-psram] Post-reboot BLE reconnect & status verified!");
    }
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

    webServer.on("/ble/scan", HTTP_GET, handleBleScanHttp);
    webServer.on("/ble/connect", HTTP_POST, handleBleConnectHttp);
    webServer.on("/ble/gatt", HTTP_GET, handleBleGattHttp);
    webServer.on("/ble/read", HTTP_POST, handleBleReadHttp);
    webServer.on("/ble/write", HTTP_POST, handleBleWriteHttp);
    webServer.on("/ble/subscribe", HTTP_POST, handleBleSubscribeHttp);
    webServer.on("/ble/unsubscribe", HTTP_POST, handleBleUnsubscribeHttp);
    webServer.on("/ble/notifications", HTTP_GET, handleBleNotificationsHttp);
    webServer.on("/ble/disconnect", HTTP_POST, handleBleDisconnectHttp);
    webServer.on("/ble/watch", HTTP_POST, handleBleWatchHttp);

    // Chained BLE Master -> Wi-Fi Scout endpoints
    webServer.on("/scout/status", HTTP_GET, []() { handleScoutSimpleCmd("status", 10000); });
    webServer.on("/scout/connect", HTTP_POST, handleScoutConnectHttp);
    webServer.on("/scout/disconnect", HTTP_POST, []() {
      scoutDisconnect();
      webServer.send(200, "application/json", "{\"ok\":true,\"scoutConnected\":false}");
    });
    webServer.on("/scout/cmd", HTTP_POST, []() {
      JsonDocument doc;
      String err;
      if (!parseHttpBodyJson(doc, err)) return sendJsonError(400, err);
      String resp;
      bool ok = sendScoutCommand(doc, resp, 25000);
      sendRawJsonResponse(ok ? 200 : 502, resp);
    });
    webServer.on("/scout/wifi/scan", HTTP_GET, []() {
      JsonDocument doc;
      doc["cmd"] = "wifi_scan";
      doc["hidden"] = !webServer.hasArg("hidden") || (webServer.arg("hidden") != "0" && webServer.arg("hidden") != "false");
      String resp;
      bool ok = sendScoutCommand(doc, resp, 20000);
      sendRawJsonResponse(ok ? 200 : 502, resp);
    });
    webServer.on("/scout/wifi/join", HTTP_POST, []() { handleScoutSimpleCmd("wifi_join", 25000); });
    webServer.on("/scout/wifi/home", HTTP_POST, []() { handleScoutSimpleCmd("wifi_home", 25000); });
    webServer.on("/scout/http/fetch", HTTP_POST, []() { handleScoutSimpleCmd("http_fetch", 25000); });
    webServer.on("/scout/tcp/probe", HTTP_POST, []() { handleScoutSimpleCmd("tcp_probe", 20000); });
    webServer.on("/scout/tcp/exchange", HTTP_POST, []() { handleScoutSimpleCmd("tcp_exchange", 20000); });
    webServer.on("/scout/poll", HTTP_POST, []() { handleScoutSimpleCmd("poll_set", 10000); });
    webServer.on("/scout/ota/upload", HTTP_POST, handleScoutOtaUploadDone, handleScoutOtaUpload);
    webServer.on("/scout/ota/start", HTTP_POST, handleScoutOtaStartHttp);
    webServer.on("/scout/ota/status", HTTP_GET, handleScoutOtaStatusHttp);
    webServer.on("/scout/ota/begin", HTTP_POST, []() { handleScoutSimpleCmd("ota_begin", 15000); });
    webServer.on("/scout/ota/chunk", HTTP_POST, handleScoutOtaChunkHttp);
    webServer.on("/scout/ota/end", HTTP_POST, handleScoutOtaEndHttp);
    webServer.on("/scout/ota/abort", HTTP_POST, handleScoutOtaAbortHttp);

    webServer.on("/capture", HTTP_GET, handleCaptureHttp);
    webServer.on("/led", HTTP_POST, handleLedHttp);

    webServer.on("/update", HTTP_POST, handleOtaDone, handleOtaUpload);
    webServer.onNotFound([]() {
      if (apMode) {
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

// --- Wi-Fi & mDNS ---

void startMdns() {
  if (mdnsStarted) return;
  if (MDNS.begin(cfg.hostname.c_str())) {
    MDNS.addService("http", "tcp", 80);
    MDNS.addService("pocketcloud-ble", "tcp", 80);
    mdnsStarted = true;
    Serial.printf("[mdns] Advertising http://%s.local/\n", cfg.hostname.c_str());
  } else {
    Serial.println("[mdns] Failed to start mDNS");
  }
}

void startCaptivePortal() {
  apMode = true;
  lastStatusMsg = String("Setup AP: ") + AP_SSID;
  WiFi.mode(WIFI_AP);
  WiFi.softAP(AP_SSID);
  delay(100);
  dnsServer.start(53, "*", WiFi.softAPIP());
  setupWebRoutes();
  setStatusLed(true);
  Serial.printf("[portal] Connect to Wi-Fi '%s' and open http://%s/\n", AP_SSID, WiFi.softAPIP().toString().c_str());
}

bool connectWifi() {
  if (cfg.ssid.isEmpty() || cfg.pass.isEmpty()) {
    Serial.println("[wifi] No Wi-Fi credentials configured yet.");
    return false;
  }
  apMode = false;
  WiFi.setHostname(cfg.hostname.c_str());
  WiFi.mode(WIFI_STA);
  // Required for ESP32 Wi-Fi + BLE coexistence radio time-slicing
  WiFi.setSleep(true);
  WiFi.begin(cfg.ssid.c_str(), cfg.pass.c_str());
  Serial.printf("[wifi] Connecting to '%s'", cfg.ssid.c_str());
  uint32_t startMs = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startMs < 15000UL) {
    setStatusLed(((millis() / 200) % 2) == 0);
    delay(200);
    Serial.print(".");
  }
  Serial.println();

  setupWebRoutes();
  if (WiFi.status() == WL_CONNECTED) {
    lastStatusMsg = String("Online: ") + WiFi.localIP().toString();
    Serial.printf("[wifi] Connected! IP=%s RSSI=%d\n", WiFi.localIP().toString().c_str(), WiFi.RSSI());
    startMdns();
    if (!otaMarkedValid) {
      esp_ota_mark_app_valid_cancel_rollback();
      otaMarkedValid = true;
    }
    setStatusLed(false);
    return true;
  }
  lastStatusMsg = "Wi-Fi reconnecting";
  Serial.println("[wifi] Initial connect timed out; will keep retrying STA reconnect.");
  setStatusLed(true);
  return true; // Stay in STA retry loop instead of trapping node in AP mode
}

// --- Serial CLI ---

void printStatusSerial() {
  Serial.printf("v=%s host=%s.local mode=%s ip=%s rssi=%d part=%s heap=%u psram=%u mqtt=%s ble=%s\n",
                FW_VERSION,
                cfg.hostname.c_str(),
                apMode ? "AP" : "STA",
                (apMode ? WiFi.softAPIP() : WiFi.localIP()).toString().c_str(),
                WiFi.RSSI(),
                getRunningPartitionLabel().c_str(),
                (unsigned int)ESP.getFreeHeap(),
                (unsigned int)(psramFound() ? ESP.getFreePsram() : 0),
                mqttClient.connected() ? "ok" : "down",
                isBleConnected() ? blePeerAddr.c_str() : "idle");
}

void processSerialLine(String line) {
  line.trim();
  if (!line.length()) return;

  if (line.equalsIgnoreCase("HELP")) {
    Serial.println("Commands: HELP | STATUS | SET ssid=... | SET pass=... | SET hostname=... | SET mqtt_host=... | SET mqtt_port=... | SET watch_sec=... | SAVE | PORTAL | SCAN | REBOOT");
    return;
  }
  if (line.equalsIgnoreCase("STATUS")) {
    printStatusSerial();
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
  if (line.equalsIgnoreCase("SCAN")) {
    JsonDocument doc;
    runBleScanToJson(5, true, "", doc);
    serializeJson(doc, Serial);
    Serial.println();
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
    if (k == "ssid") cfg.ssid = v;
    else if (k == "pass") cfg.pass = v;
    else if (k == "hostname") cfg.hostname = v;
    else if (k == "mqtt_host") cfg.mqttHost = v;
    else if (k == "mqtt_port") cfg.mqttPort = constrain(v.toInt(), 1, 65535);
    else if (k == "watch_sec") cfg.watchSec = constrain(v.toInt(), 0, 3600);
    else if (k == "scout_mac") cfg.scoutMac = v;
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
  Serial.printf("\n=== Pocket Cloud ESP32-CAM BLE Proxy v%s (partition=%s) ===\n",
                FW_VERSION, getRunningPartitionLabel().c_str());

  pinMode(PIN_STATUS_LED, OUTPUT);
  setStatusLed(true);
  ledcAttach(PIN_FLASH_LED, 5000, 8);
  setFlashLed(0);

  loadConfig();
  NimBLEDevice::init(cfg.hostname.c_str());
  NimBLEDevice::setMTU(512);

  if (!connectWifi()) {
    startCaptivePortal();
  }
  Serial.println("Type HELP for Serial CLI.");
}

void loop() {
  pollSerialCommands();

  if (apMode) {
    dnsServer.processNextRequest();
    webServer.handleClient();
    delay(10);
    return;
  }

  webServer.handleClient();
  stepScoutOtaJob();

  if (WiFi.status() != WL_CONNECTED) {
    uint32_t now = millis();
    if (now - lastWifiRetryMs >= 15000UL) {
      lastWifiRetryMs = now;
      Serial.println("[wifi] Reconnecting STA...");
      WiFi.disconnect(false);
      WiFi.begin(cfg.ssid.c_str(), cfg.pass.c_str());
    }
    setStatusLed(((now / 400) % 2) == 0);
    delay(10);
    return;
  }

  if (!mdnsStarted) {
    startMdns();
  }
  if (!otaMarkedValid) {
    esp_ota_mark_app_valid_cancel_rollback();
    otaMarkedValid = true;
  }

  if (!isScoutOtaJobBusy()) {
    ensureMqttConnected();
    if (mqttClient.connected()) {
      mqttClient.loop();
      flushPendingNotificationsToMqtt();
      flushScoutEventsToMqtt();

      uint32_t now = millis();
      if (now - lastHeartbeatMs >= 30000UL) {
        lastHeartbeatMs = now;
        publishMqttStatus();
      }

      if (cfg.watchSec > 0 && !isBleConnected() && !otaUploadInProgress &&
          (lastWatchScanMs == 0 || now - lastWatchScanMs >= (uint32_t)cfg.watchSec * 1000UL)) {
        lastWatchScanMs = now;
        JsonDocument advDoc;
        runBleScanToJson(watchScanDurationSec, watchScanActive, "", advDoc);
        String advOut;
        serializeJson(advDoc, advOut);
        if (advOut.length() < 2000) {
          mqttClient.publish(mqttTopic("adv").c_str(), advOut.c_str());
        }
      }
    }
  }

  if (!isScoutOtaJobBusy()) {
    delay(5);
  } else {
    yield();
  }
}
