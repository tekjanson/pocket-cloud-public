#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <Update.h>
#include <BluetoothSerial.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <esp_ota_ops.h>
#include <map>
#include <vector>

#ifndef FW_VERSION
#define FW_VERSION "1.1.0"
#endif

static const int PIN_FLASH_LED  = 4;
static const int PIN_STATUS_LED = 33; // Active LOW on AI-Thinker ESP32-CAM

static const char *DEFAULT_HOME_SSID = "";
static const char *DEFAULT_HOSTNAME  = "pocket-solar-scout";
static const char *DEFAULT_MQTT_HOST = "pocket-cloud.local";
static const int   DEFAULT_MQTT_PORT = 1883;
static const char *AP_PORTAL_SSID    = "PocketOBD-Setup";

struct NetConfig {
  String homeSsid;
  String homePass;
  String hostname;
  String mqttHost;
  int mqttPort;
};

struct ObdConfig {
  bool enabled;
  String mac;
  String name;
  String pin;
  bool ssp;
  int channel;
  String sec; // "auth" | "none"
  int pollSec;
  int awayPollSec;
  int bmsPollSec;
  int missThreshold;
};

struct TelemetryState {
  bool carPresent;
  int missCount;
  uint32_t lastPollMs;
  uint32_t lastFullBmsMs;
  uint32_t awaySinceMs;
  bool has12v;
  float aux12vV;
  bool hasSoc;
  float bmsSocPct;
  bool hasSoh;
  float bmsSohPct;
  bool hasHvV;
  float hvVoltageV;
  bool hasHvKw;
  float hvPowerKw;
  String bmsRaw;
  String lastObdErr;
};

Preferences prefs;
WebServer webServer(80);
DNSServer dnsServer;
WiFiClient wifiMqttClient;
PubSubClient mqttClient(wifiMqttClient);
BluetoothSerial SerialBT;

NetConfig cfg;
ObdConfig obdCfg;
TelemetryState telem = {};

String wifiMode = "home"; // "home" | "ap_portal"
bool mdnsStarted = false;
bool otaMarkedValid = false;
bool otaUploadInProgress = false;
bool otaUploadHadData = false;
String otaErrorMsg = "";
String lastStatusMsg = "Booting";

bool btReady = false;
bool btCurrentSsp = false;
String btCurrentPin = "1234";
String btPeerAddr = "";
bool haDiscoveryPublished = false;

uint32_t lastWifiRetryMs = 0;
uint32_t lastMqttAttemptMs = 0;
uint32_t lastHeartbeatMs = 0;
uint32_t lastObdPollTickMs = 0;

// --- Helpers ---

void setStatusLed(bool on) {
  digitalWrite(PIN_STATUS_LED, on ? LOW : HIGH);
}

void setFlashLed(int duty) {
  ledcWrite(PIN_FLASH_LED, constrain(duty, 0, 255));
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
  return String("pocketcloud/wifi-scout/") + cfg.hostname + "/" + suffix;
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

bool parseMacBytes(const String &macStr, uint8_t out[6]) {
  String cleaned;
  cleaned.reserve(12);
  for (size_t i = 0; i < macStr.length(); i++) {
    char c = macStr[i];
    if (isxdigit((unsigned char)c)) cleaned += c;
  }
  if (cleaned.length() != 12) return false;
  for (int i = 0; i < 6; i++) {
    char pair[3] = { cleaned[i * 2], cleaned[i * 2 + 1], 0 };
    out[i] = (uint8_t)strtoul(pair, nullptr, 16);
  }
  return true;
}

// --- NVS Config (Preserves "wifiscout" namespace!) ---

void loadConfig() {
  prefs.begin("wifiscout", true);
  cfg.homeSsid = prefs.getString("home_ssid", DEFAULT_HOME_SSID);
  cfg.homePass = prefs.getString("home_pass", "");
  cfg.hostname = prefs.getString("hostname", DEFAULT_HOSTNAME);
  cfg.mqttHost = prefs.getString("mqtt_host", DEFAULT_MQTT_HOST);
  cfg.mqttPort = prefs.getInt("mqtt_port", DEFAULT_MQTT_PORT);
  prefs.end();

  cfg.hostname.trim();
  if (cfg.hostname.isEmpty()) cfg.hostname = DEFAULT_HOSTNAME;
  cfg.mqttHost.trim();
  if (cfg.mqttHost.isEmpty()) cfg.mqttHost = DEFAULT_MQTT_HOST;
  if (cfg.mqttPort <= 0 || cfg.mqttPort > 65535) cfg.mqttPort = DEFAULT_MQTT_PORT;

  prefs.begin("obdbridge", true);
  obdCfg.enabled = prefs.getBool("enabled", false);
  obdCfg.mac     = prefs.getString("obd_mac", "");
  obdCfg.name    = prefs.getString("obd_name", "");
  obdCfg.pin     = prefs.getString("obd_pin", "1234");
  obdCfg.ssp     = prefs.getBool("obd_ssp", false);
  obdCfg.channel = prefs.getInt("obd_channel", 0);
  obdCfg.sec        = prefs.getString("obd_sec", "auth");
  obdCfg.pollSec    = prefs.getInt("poll_sec", 30);
  obdCfg.awayPollSec = prefs.getInt("away_poll_sec", 15);
  obdCfg.bmsPollSec = prefs.getInt("bms_poll_sec", 300);
  obdCfg.missThreshold = prefs.getInt("miss_thresh", 4);
  prefs.end();

  obdCfg.mac.trim();
  obdCfg.name.trim();
  obdCfg.pin.trim();
  if (obdCfg.pin.isEmpty()) obdCfg.pin = "1234";
  if (obdCfg.sec != "none") obdCfg.sec = "auth";
  obdCfg.pollSec = constrain(obdCfg.pollSec, 10, 3600);
  obdCfg.awayPollSec = constrain(obdCfg.awayPollSec, 5, 600);
  obdCfg.bmsPollSec = constrain(obdCfg.bmsPollSec, 60, 7200);
  obdCfg.missThreshold = constrain(obdCfg.missThreshold, 1, 20);
}

void saveNetConfig() {
  prefs.begin("wifiscout", false);
  prefs.putString("home_ssid", cfg.homeSsid);
  prefs.putString("home_pass", cfg.homePass);
  prefs.putString("hostname", cfg.hostname);
  prefs.putString("mqtt_host", cfg.mqttHost);
  prefs.putInt("mqtt_port", cfg.mqttPort);
  prefs.end();
}

void saveObdConfig() {
  prefs.begin("obdbridge", false);
  prefs.putBool("enabled", obdCfg.enabled);
  prefs.putString("obd_mac", obdCfg.mac);
  prefs.putString("obd_name", obdCfg.name);
  prefs.putString("obd_pin", obdCfg.pin);
  prefs.putBool("obd_ssp", obdCfg.ssp);
  prefs.putInt("obd_channel", obdCfg.channel);
  prefs.putString("obd_sec", obdCfg.sec);
  prefs.putInt("poll_sec", obdCfg.pollSec);
  prefs.putInt("away_poll_sec", obdCfg.awayPollSec);
  prefs.putInt("bms_poll_sec", obdCfg.bmsPollSec);
  prefs.putInt("miss_thresh", obdCfg.missThreshold);
  prefs.end();
}

// --- Classic Bluetooth Master ---

void reinitBtClassic(bool useSsp, const String &pin) {
  if (btReady) {
    SerialBT.disconnect();
    SerialBT.end();
    btReady = false;
    btPeerAddr = "";
    delay(150);
  }
  if (useSsp) {
    SerialBT.enableSSP(false, false);
    SerialBT.onConfirmRequest([](uint32_t) { SerialBT.confirmReply(true); });
  } else {
    SerialBT.disableSSP();
  }
  btReady = SerialBT.begin(cfg.hostname, true, true);
  btCurrentSsp = useSsp;
  btCurrentPin = pin;
  if (btReady && !useSsp && pin.length() > 0 && pin.length() <= 16) {
    SerialBT.setPin(pin.c_str(), (uint8_t)pin.length());
  }
  Serial.printf("[bt] Classic BT master ready=%d ssp=%d mac=%s\n",
                btReady ? 1 : 0, useSsp ? 1 : 0,
                btReady ? SerialBT.getBtAddressString().c_str() : "");
}

void stopBtBeforeOta() {
  if (btReady) {
    SerialBT.disconnect();
    SerialBT.end();
    btReady = false;
    btPeerAddr = "";
  }
  WiFi.setSleep(false);
}

bool connectClassicBt(const String &macStr, const String &pin, bool useSsp, int channel, const String &sec, String &errOut) {
  uint8_t mac[6];
  if (!parseMacBytes(macStr, mac)) {
    errOut = "Invalid Bluetooth MAC address";
    return false;
  }

  if (!btReady || btCurrentSsp != useSsp || (!useSsp && btCurrentPin != pin)) {
    reinitBtClassic(useSsp, pin);
  }
  if (!btReady) {
    errOut = "BluetoothSerial failed to initialize";
    return false;
  }

  if (SerialBT.connected()) {
    SerialBT.disconnect();
    btPeerAddr = "";
    delay(100);
  }

  esp_spp_sec_t secMask = (sec == "none")
    ? ESP_SPP_SEC_NONE
    : (esp_spp_sec_t)(ESP_SPP_SEC_ENCRYPT | ESP_SPP_SEC_AUTHENTICATE);

  bool ok = SerialBT.connect(mac, channel, secMask, ESP_SPP_ROLE_MASTER);
  if (!ok) {
    errOut = String("Classic BT SPP connect failed to ") + macStr +
             " (ch=" + String(channel) + ", ssp=" + String(useSsp ? 1 : 0) + ", sec=" + sec + ")";
    btPeerAddr = "";
    return false;
  }

  btPeerAddr = macStr;
  return true;
}

String sendElmCmd(const String &cmd, uint32_t timeoutMs = 3000) {
  if (!SerialBT.connected()) return "";
  while (SerialBT.available()) SerialBT.read();

  SerialBT.print(cmd);
  SerialBT.print("\r");
  SerialBT.flush();

  String out;
  out.reserve(256);
  uint32_t startMs = millis();
  while (millis() - startMs < timeoutMs) {
    while (SerialBT.available()) {
      char c = (char)SerialBT.read();
      if (c == '>') {
        return out;
      }
      out += c;
      if (out.length() > 2048) return out;
    }
    if (!SerialBT.connected()) break;
    delay(10);
  }
  return out;
}

String cleanElmResponse(const String &raw, const String &sentCmd) {
  String s = raw;
  s.replace("\r", "\n");
  // Trim whitespace and echo of command if present
  s.trim();
  if (sentCmd.length() > 0 && s.startsWith(sentCmd)) {
    s = s.substring(sentCmd.length());
    s.trim();
  }
  return s;
}

bool parseVoltageFloat(const String &s, float &valOut) {
  String num;
  bool seenDigit = false;
  bool seenDot = false;
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (isdigit((unsigned char)c)) {
      num += c;
      seenDigit = true;
    } else if (c == '.' && seenDigit && !seenDot) {
      num += c;
      seenDot = true;
    } else if (seenDigit) {
      break;
    }
  }
  if (!seenDigit) return false;
  valOut = num.toFloat();
  return valOut > 3.0f && valOut < 25.0f;
}

bool decodeIsoTp7EC(const String &raw, std::vector<uint8_t> &bytesOut) {
  bytesOut.clear();
  String s = raw;
  s.replace("\r", "\n");
  int pos = 0;
  while (pos < (int)s.length()) {
    int nl = s.indexOf('\n', pos);
    String line = (nl >= 0) ? s.substring(pos, nl) : s.substring(pos);
    pos = (nl >= 0) ? (nl + 1) : s.length();
    line.trim();
    line.toUpperCase();
    if (!line.startsWith("7EC") || line.length() < 8) continue;
    String body = line.substring(3);
    char frameType = body[0];
    int dataStart = -1;
    if (frameType == '1' && body.length() >= 6) {
      dataStart = 4; // skip 10 LL
    } else if (frameType == '2' && body.length() >= 4) {
      dataStart = 2; // skip 2N
    } else if (frameType == '0' && body.length() >= 4) {
      dataStart = 2; // single frame 0L
    }
    if (dataStart < 0) continue;
    for (int i = dataStart; i + 1 < (int)body.length(); i += 2) {
      char h1 = body[i], h2 = body[i + 1];
      if (!isxdigit((unsigned char)h1) || !isxdigit((unsigned char)h2)) break;
      char pair[3] = { h1, h2, 0 };
      bytesOut.push_back((uint8_t)strtoul(pair, nullptr, 16));
    }
  }
  return !bytesOut.empty();
}

uint32_t getAwaySec() {
  if (telem.carPresent || telem.awaySinceMs == 0) return 0UL;
  return (millis() - telem.awaySinceMs) / 1000UL;
}

// --- Status & MQTT Discovery ---

void buildStatusJson(JsonDocument &doc) {
  bool apPortal = (wifiMode == "ap_portal");
  bool staConn = (!apPortal && WiFi.status() == WL_CONNECTED);

  doc["ok"] = true;
  doc["online"] = true;
  doc["device"] = "esp32-cam-obd-bridge";
  doc["version"] = FW_VERSION;
  doc["hostname"] = cfg.hostname;
  doc["wifiMode"] = wifiMode;
  doc["wifiConnected"] = staConn;
  doc["ssid"] = apPortal ? String(AP_PORTAL_SSID) : (staConn ? WiFi.SSID() : String(""));
  doc["ip"] = apPortal ? WiFi.softAPIP().toString() : WiFi.localIP().toString();
  doc["rssi"] = staConn ? WiFi.RSSI() : 0;
  doc["mac"] = WiFi.macAddress();
  doc["btMac"] = btReady ? SerialBT.getBtAddressString() : String("");
  doc["btClassicSupported"] = true;
  doc["btConnected"] = btReady && SerialBT.connected();
  doc["btPeerAddr"] = (btReady && SerialBT.connected()) ? btPeerAddr : String("");
  doc["btSsp"] = btCurrentSsp;
  doc["runningPartition"] = getRunningPartitionLabel();
  doc["freeHeap"] = ESP.getFreeHeap();
  doc["minFreeHeap"] = ESP.getMinFreeHeap();
  doc["mqttConnected"] = mqttClient.connected();
  doc["mqttHost"] = cfg.mqttHost;
  doc["mqttPort"] = cfg.mqttPort;
  doc["uptimeSec"] = millis() / 1000UL;
  doc["obdEnabled"] = obdCfg.enabled;
  doc["obdMac"] = obdCfg.mac;
  doc["obdName"] = obdCfg.name;
  doc["pollSec"] = obdCfg.pollSec;
  doc["awayPollSec"] = obdCfg.awayPollSec;
  doc["bmsPollSec"] = obdCfg.bmsPollSec;
  doc["missThreshold"] = obdCfg.missThreshold;
  doc["carPresent"] = telem.carPresent;
  doc["missCount"] = telem.missCount;
  doc["awaySec"] = getAwaySec();
  doc["lastPollAgoSec"] = telem.lastPollMs ? (long)((millis() - telem.lastPollMs) / 1000UL) : -1L;
  doc["lastFullBmsAgoSec"] = telem.lastFullBmsMs ? (long)((millis() - telem.lastFullBmsMs) / 1000UL) : -1L;
  doc["otaUrl"] = String("http://") + (apPortal ? WiFi.softAPIP().toString() : WiFi.localIP().toString()) + "/update";
  doc["lastStatus"] = lastStatusMsg;

  JsonObject t = doc["telemetry"].to<JsonObject>();
  t["present"] = telem.carPresent;
  if (telem.has12v) t["aux_12v_v"] = roundf(telem.aux12vV * 100.0f) / 100.0f;
  else t["aux_12v_v"] = nullptr;
  if (telem.hasSoc) t["bms_soc_pct"] = roundf(telem.bmsSocPct * 10.0f) / 10.0f;
  else t["bms_soc_pct"] = nullptr;
  if (telem.hasSoh) t["bms_soh_pct"] = roundf(telem.bmsSohPct * 10.0f) / 10.0f;
  else t["bms_soh_pct"] = nullptr;
  if (telem.hasHvV) t["hv_voltage_v"] = roundf(telem.hvVoltageV * 10.0f) / 10.0f;
  else t["hv_voltage_v"] = nullptr;
  if (telem.hasHvKw) t["hv_power_kw"] = roundf(telem.hvPowerKw * 100.0f) / 100.0f;
  else t["hv_power_kw"] = nullptr;
  t["bmsRaw"] = telem.bmsRaw;
  t["error"] = telem.lastObdErr;
}

void publishMqttStatus() {
  if (!mqttClient.connected()) return;
  JsonDocument doc;
  buildStatusJson(doc);
  String payload;
  serializeJson(doc, payload);
  mqttClient.publish(mqttTopic("status").c_str(), payload.c_str(), true);
}

void publishHaDiscoveryEntity(const char *component, const char *objectId, const char *name,
                              const char *valTpl, const char *devClass, const char *unit,
                              const char *stateClass) {
  if (!mqttClient.connected()) return;
  JsonDocument doc;
  doc["name"] = name;
  doc["unique_id"] = objectId;
  doc["state_topic"] = "pocketcloud/obd/vehicle/state";
  doc["availability_topic"] = "pocketcloud/obd/vehicle/availability";
  doc["value_template"] = valTpl;
  if (devClass && strlen(devClass)) doc["device_class"] = devClass;
  if (unit && strlen(unit)) doc["unit_of_measurement"] = unit;
  if (stateClass && strlen(stateClass)) doc["state_class"] = stateClass;

  JsonObject dev = doc["device"].to<JsonObject>();
  JsonArray ids = dev["identifiers"].to<JsonArray>();
  ids.add("pocket_cloud_kia_niro_obd");
  dev["name"] = "Vehicle OBD-II";
  dev["manufacturer"] = "Pocket Cloud";
  dev["model"] = "ESP32 Classic BT OBD-II Bridge";
  dev["suggested_area"] = "Garage";

  String topic = String("homeassistant/") + component + "/" + objectId + "/config";
  String payload;
  serializeJson(doc, payload);
  mqttClient.publish(topic.c_str(), payload.c_str(), true);
}

void publishHaDiscovery() {
  if (!mqttClient.connected() || !obdCfg.enabled || obdCfg.mac.length() < 11) return;
  mqttClient.publish("pocketcloud/obd/vehicle/availability", "online", true);
  publishHaDiscoveryEntity("binary_sensor", "vehicle_obd_present", "Vehicle Present",
                           "{{ 'ON' if value_json.present else 'OFF' }}", "presence", "", "");
  publishHaDiscoveryEntity("sensor", "vehicle_obd_12v_voltage", "Vehicle 12V Battery",
                           "{{ value_json.aux_12v_v }}", "voltage", "V", "measurement");
  publishHaDiscoveryEntity("sensor", "vehicle_obd_status", "Vehicle OBD Status",
                           "{{ value_json.status }}", "", "", "");
  publishHaDiscoveryEntity("sensor", "vehicle_obd_bms_soc", "Vehicle BMS SOC",
                           "{{ value_json.bms_soc_pct }}", "battery", "%", "measurement");
  publishHaDiscoveryEntity("sensor", "vehicle_obd_bms_soh", "Vehicle Battery Health (SOH)",
                           "{{ value_json.bms_soh_pct }}", "", "%", "measurement");
  publishHaDiscoveryEntity("sensor", "vehicle_obd_hv_voltage", "Vehicle HV Pack Voltage",
                           "{{ value_json.hv_voltage_v }}", "voltage", "V", "measurement");
  publishHaDiscoveryEntity("sensor", "vehicle_obd_hv_power", "Vehicle HV Pack Power",
                           "{{ value_json.hv_power_kw }}", "power", "kW", "measurement");
  haDiscoveryPublished = true;
}

void publishObdStateMqtt() {
  if (!mqttClient.connected() || !obdCfg.enabled || obdCfg.mac.length() < 11) return;
  if (!haDiscoveryPublished) publishHaDiscovery();
  JsonDocument doc;
  doc["present"] = telem.carPresent;
  doc["status"] = telem.carPresent ? (telem.has12v ? "connected" : "present_no_elm") : "away";
  doc["mac"] = obdCfg.mac;
  doc["name"] = obdCfg.name;
  doc["missCount"] = telem.missCount;
  doc["away_sec"] = getAwaySec();
  if (telem.has12v) doc["aux_12v_v"] = roundf(telem.aux12vV * 100.0f) / 100.0f;
  if (telem.hasSoc) doc["bms_soc_pct"] = roundf(telem.bmsSocPct * 10.0f) / 10.0f;
  if (telem.hasSoh) doc["bms_soh_pct"] = roundf(telem.bmsSohPct * 10.0f) / 10.0f;
  if (telem.hasHvV) doc["hv_voltage_v"] = roundf(telem.hvVoltageV * 10.0f) / 10.0f;
  if (telem.hasHvKw) doc["hv_power_kw"] = roundf(telem.hvPowerKw * 100.0f) / 100.0f;
  String payload;
  serializeJson(doc, payload);
  mqttClient.publish("pocketcloud/obd/vehicle/state", payload.c_str(), true);
}

void runObdPollCycle(JsonDocument *outDoc = nullptr, bool forceFullBms = false) {
  telem.lastPollMs = millis();
  if (!obdCfg.enabled || obdCfg.mac.length() < 11) {
    telem.lastObdErr = "OBD bridge not configured";
    if (outDoc) {
      (*outDoc)["ok"] = false;
      (*outDoc)["error"] = telem.lastObdErr;
    }
    return;
  }

  String err;
  bool connected = connectClassicBt(obdCfg.mac, obdCfg.pin, obdCfg.ssp, obdCfg.channel, obdCfg.sec, err);
  if (!connected) {
    telem.missCount++;
    if (telem.carPresent && telem.missCount >= obdCfg.missThreshold) {
      telem.carPresent = false;
      telem.awaySinceMs = millis();
    } else if (!telem.carPresent && telem.awaySinceMs == 0) {
      telem.awaySinceMs = millis();
    }
    telem.lastObdErr = err;
    lastStatusMsg = String("OBD away/unreachable (miss=") + String(telem.missCount) + ", away=" + String(getAwaySec()) + "s)";
    publishObdStateMqtt();
    if (outDoc) {
      (*outDoc)["ok"] = false;
      (*outDoc)["present"] = telem.carPresent;
      (*outDoc)["missCount"] = telem.missCount;
      (*outDoc)["away_sec"] = getAwaySec();
      (*outDoc)["error"] = err;
    }
    return;
  }

  bool justArrived = !telem.carPresent;
  telem.carPresent = true;
  telem.missCount = 0;
  telem.awaySinceMs = 0;
  telem.lastObdErr = "";

  uint32_t nowMs = millis();
  bool doFullBms = forceFullBms || justArrived || telem.lastFullBmsMs == 0 ||
                   (nowMs - telem.lastFullBmsMs >= (uint32_t)obdCfg.bmsPollSec * 1000UL);

  String rAtz = "";
  String rRv = "";
  String bmsResp = telem.bmsRaw;

  if (doFullBms) {
    telem.lastFullBmsMs = nowMs;
    rAtz = cleanElmResponse(sendElmCmd("ATZ", 2500), "ATZ");
    sendElmCmd("ATE0", 1200);
    sendElmCmd("ATL0", 1200);
    sendElmCmd("ATS0", 1200);
    sendElmCmd("ATH0", 1200);
    rRv = cleanElmResponse(sendElmCmd("ATRV", 1500), "ATRV");
    float v12 = 0.0f;
    if (parseVoltageFloat(rRv, v12)) {
      telem.has12v = true;
      telem.aux12vV = v12;
    }

    // Try Vehicle EV BMS UDS query (7E4 -> 220101 + 220105, fallback 2101)
    sendElmCmd("ATH1", 1200);
    sendElmCmd("ATSP6", 1200);
    sendElmCmd("ATSH7E4", 1200);
    delay(120);
    bmsResp = cleanElmResponse(sendElmCmd("220101", 3500), "220101");
    if (bmsResp.isEmpty() || bmsResp.indexOf("CAN ERROR") >= 0 || bmsResp.indexOf("NO DATA") >= 0) {
      delay(150);
      bmsResp = cleanElmResponse(sendElmCmd("220101", 3500), "220101");
    }

    std::vector<uint8_t> b220101;
    if (decodeIsoTp7EC(bmsResp, b220101) && b220101.size() >= 33 &&
        b220101[0] == 0x62 && b220101[1] == 0x01 && b220101[2] == 0x01) {
      if (b220101[7] <= 200) {
        telem.bmsSocPct = b220101[7] / 2.0f;
        telem.hasSoc = true;
      }
      int16_t curRaw = (int16_t)(((uint16_t)b220101[13] << 8) | b220101[14]);
      uint16_t voltRaw = (uint16_t)(((uint16_t)b220101[15] << 8) | b220101[16]);
      if (voltRaw > 500 && voltRaw < 10000) {
        telem.hvVoltageV = voltRaw * 0.1f;
        telem.hasHvV = true;
        telem.hvPowerKw = (telem.hvVoltageV * (curRaw * 0.1f)) / 1000.0f;
        telem.hasHvKw = true;
      }
    } else {
      String bmsLegacy = cleanElmResponse(sendElmCmd("2101", 3000), "2101");
      if (bmsLegacy.length() > 0 && bmsLegacy.indexOf("NO DATA") < 0) bmsResp = bmsLegacy;
    }

    delay(120);
    String bmsResp5 = cleanElmResponse(sendElmCmd("220105", 3500), "220105");
    std::vector<uint8_t> b220105;
    if (decodeIsoTp7EC(bmsResp5, b220105) && b220105.size() >= 36 &&
        b220105[0] == 0x62 && b220105[1] == 0x01 && b220105[2] == 0x05) {
      uint16_t sohRaw = (uint16_t)(((uint16_t)b220105[28] << 8) | b220105[29]);
      if (sohRaw > 0 && sohRaw <= 1100) {
        telem.bmsSohPct = sohRaw * 0.1f;
        telem.hasSoh = true;
      }
    }
    telem.bmsRaw = bmsResp;
  }

  SerialBT.disconnect();
  btPeerAddr = "";
  lastStatusMsg = String(doFullBms ? "OBD poll OK (12V=" : "OBD presence OK (12V=") +
                  (telem.has12v ? String(telem.aux12vV, 2) + "V" : "?") +
                  (telem.hasSoc ? String(", SOC=") + String(telem.bmsSocPct, 1) + "%" : String("")) + ")";
  publishObdStateMqtt();

  if (outDoc) {
    (*outDoc)["ok"] = true;
    (*outDoc)["present"] = telem.carPresent;
    (*outDoc)["away_sec"] = 0;
    (*outDoc)["fullBms"] = doFullBms;
    (*outDoc)["atz"] = rAtz;
    (*outDoc)["atrv"] = rRv;
    if (telem.has12v) (*outDoc)["aux_12v_v"] = roundf(telem.aux12vV * 100.0f) / 100.0f;
    if (telem.hasSoc) (*outDoc)["bms_soc_pct"] = roundf(telem.bmsSocPct * 10.0f) / 10.0f;
    if (telem.hasSoh) (*outDoc)["bms_soh_pct"] = roundf(telem.bmsSohPct * 10.0f) / 10.0f;
    if (telem.hasHvV) (*outDoc)["hv_voltage_v"] = roundf(telem.hvVoltageV * 10.0f) / 10.0f;
    if (telem.hasHvKw) (*outDoc)["hv_power_kw"] = roundf(telem.hvPowerKw * 100.0f) / 100.0f;
    (*outDoc)["bmsRaw"] = bmsResp;
  }
}

// --- Wi-Fi, Portal & MQTT ---

void startMdns() {
  if (mdnsStarted || wifiMode != "home" || WiFi.status() != WL_CONNECTED) return;
  if (MDNS.begin(cfg.hostname.c_str())) {
    MDNS.addService("http", "tcp", 80);
    mdnsStarted = true;
    Serial.printf("[mdns] http://%s.local/\n", cfg.hostname.c_str());
  }
}

void setupWebRoutes();

void startCaptivePortal() {
  wifiMode = "ap_portal";
  WiFi.disconnect(true);
  delay(100);
  WiFi.mode(WIFI_AP);
  WiFi.softAP(AP_PORTAL_SSID);
  dnsServer.start(53, "*", WiFi.softAPIP());
  setupWebRoutes();
  setStatusLed(true);
}

bool connectHomeWifi(int timeoutMs = 15000) {
  if (cfg.homeSsid.isEmpty() || cfg.homePass.isEmpty()) return false;
  wifiMode = "home";
  WiFi.setHostname(cfg.hostname.c_str());
  WiFi.mode(WIFI_STA);
  WiFi.setScanMethod(WIFI_ALL_CHANNEL_SCAN);
  WiFi.setSortMethod(WIFI_CONNECT_AP_BY_SIGNAL);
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
    return true;
  }
  lastStatusMsg = "Home Wi-Fi reconnecting";
  setStatusLed(true);
  return true;
}

void handleMqttMessage(char *topic, byte *payload, unsigned int length) {
  // Reserved for future remote commands
  (void)topic;
  (void)payload;
  (void)length;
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

  String clientId = cfg.hostname + "-obd-" + String((uint32_t)(ESP.getEfuseMac() & 0xFFFFFF), HEX);
  String statusTopic = mqttTopic("status");
  String lwt = "{\"online\":false,\"hostname\":\"" + cfg.hostname + "\"}";

  if (mqttClient.connect(clientId.c_str(), nullptr, nullptr, statusTopic.c_str(), 0, true, lwt.c_str())) {
    Serial.printf("[mqtt] Connected to %s:%d\n", cfg.mqttHost.c_str(), cfg.mqttPort);
    publishMqttStatus();
    if (obdCfg.enabled && obdCfg.mac.length() >= 11) {
      publishHaDiscovery();
      publishObdStateMqtt();
    }
    lastHeartbeatMs = millis();
  }
}

// --- Web UI & HTTP Handlers ---

void handleRootPage() {
  String ipStr = (wifiMode == "ap_portal") ? WiFi.softAPIP().toString() : WiFi.localIP().toString();
  String html =
    "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
    "<title>Pocket Cloud · ESP32 Classic BT OBD-II Bridge</title>"
    "<style>body{font-family:system-ui,sans-serif;background:#070b14;color:#e6eefc;margin:0;padding:18px}"
    ".wrap{max-width:760px;margin:0 auto;display:grid;gap:14px}.card{background:#0f172a;border:1px solid #22304b;border-radius:14px;padding:16px}"
    "h1{margin:0 0 8px;font-size:20px}h2{margin:0 0 10px;font-size:15px;color:#93c5fd}.meta{font-size:12px;color:#7dd3fc;line-height:1.5}"
    "button{margin-top:10px;padding:9px 14px;border:0;border-radius:8px;background:#38bdf8;color:#06131f;font-weight:700;cursor:pointer}"
    "button.alt{background:#f59e0b;color:#1a1002}pre{background:#060a14;border:1px solid #1d2a42;border-radius:8px;padding:10px;overflow:auto;font-size:12px;max-height:280px}</style>"
    "</head><body><div class='wrap'><div class='card'><h1>Pocket Cloud ESP32 Classic BT OBD-II Bridge v" + String(FW_VERSION) + "</h1>"
    "<div class='meta'>IP: <b>" + htmlEscape(ipStr) + "</b> · Host: <b>" + htmlEscape(cfg.hostname) + ".local</b>"
    " · BT MAC: <b>" + htmlEscape(btReady ? SerialBT.getBtAddressString() : String("down")) + "</b>"
    " · Partition: <b>" + htmlEscape(getRunningPartitionLabel()) + "</b> · MQTT: " + (mqttClient.connected() ? "Connected" : "Down") + "</div>"
    "<button type='button' onclick='scanBt()'>Scan Classic BT (12.8s)</button> "
    "<button type='button' onclick='loadHealth()'>Refresh Status</button>"
    "<pre id='out'>Ready.</pre></div>"
    "<div class='card'><h2>Wi-Fi OTA Firmware Update (.bin)</h2>"
    "<form method='POST' action='/update' enctype='multipart/form-data'><input type='file' name='update' accept='.bin' required>"
    "<button class='alt' type='submit'>Upload &amp; Flash OTA</button></form></div></div>"
    "<script>async function scanBt(){const o=document.getElementById('out');o.textContent='Scanning Classic BT...';const r=await fetch('/bt/scan?duration=10');o.textContent=JSON.stringify(await r.json(),null,2);}"
    "async function loadHealth(){const o=document.getElementById('out');const r=await fetch('/health');o.textContent=JSON.stringify(await r.json(),null,2);}</script>"
    "</body></html>";
  webServer.send(200, "text/html", html);
}

void handleHealth() {
  JsonDocument doc;
  buildStatusJson(doc);
  sendJsonDoc(200, doc);
}

void handleBtScan() {
  if (!btReady) reinitBtClassic(btCurrentSsp, btCurrentPin);
  if (!btReady) return sendJsonError(500, "Classic BT not ready");

  int durUnits = webServer.hasArg("duration") ? webServer.arg("duration").toInt() : 10;
  durUnits = constrain(durUnits, 2, 30);
  int durMs = durUnits * SerialBT.INQ_TIME;
  if (durMs > SerialBT.MAX_INQ_TIME) durMs = SerialBT.MAX_INQ_TIME;

  Serial.printf("[bt] Starting Classic BT inquiry for %d ms...\n", durMs);
  BTScanResults *res = SerialBT.discover(durMs);

  JsonDocument doc;
  doc["ok"] = (res != nullptr);
  doc["durationMs"] = durMs;
  JsonArray arr = doc["devices"].to<JsonArray>();
  int count = res ? res->getCount() : 0;
  for (int i = 0; i < count; i++) {
    BTAdvertisedDevice *dev = res->getDevice(i);
    if (!dev) continue;
    JsonObject o = arr.add<JsonObject>();
    o["address"] = dev->getAddress().toString().c_str();
    o["name"] = dev->haveName() ? dev->getName().c_str() : "";
    o["haveName"] = dev->haveName();
    o["cod"] = (uint32_t)dev->getCOD();
    char codBuf[16];
    snprintf(codBuf, sizeof(codBuf), "0x%06lx", (unsigned long)dev->getCOD());
    o["codHex"] = codBuf;
    o["haveRSSI"] = dev->haveRSSI();
    o["rssi"] = dev->haveRSSI() ? (int)dev->getRSSI() : 0;
  }
  doc["count"] = arr.size();
  SerialBT.discoverClear();
  sendJsonDoc(200, doc);
}

void handleBtChannels() {
  JsonDocument req;
  String err;
  if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
  String addrStr = String((const char *)(req["address"] | ""));
  uint8_t mac[6];
  if (!parseMacBytes(addrStr, mac)) return sendJsonError(400, "Invalid address");
  if (!btReady) reinitBtClassic(btCurrentSsp, btCurrentPin);

  std::map<int, std::string> chans = SerialBT.getChannels(BTAddress(mac));
  JsonDocument doc;
  doc["ok"] = true;
  doc["address"] = addrStr;
  JsonArray arr = doc["channels"].to<JsonArray>();
  for (auto const &kv : chans) {
    JsonObject c = arr.add<JsonObject>();
    c["channel"] = kv.first;
    c["name"] = kv.second.c_str();
  }
  doc["count"] = arr.size();
  sendJsonDoc(200, doc);
}

void handleBtConnect() {
  JsonDocument req;
  String err;
  if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
  String addrStr = String((const char *)(req["address"] | ""));
  String pin = req["pin"].isNull() ? obdCfg.pin : String((const char *)(req["pin"] | ""));
  bool ssp = req["ssp"].isNull() ? false : (bool)req["ssp"];
  int channel = req["channel"] | 0;
  String sec = req["sec"].isNull() ? String("auth") : String((const char *)(req["sec"] | "auth"));

  if (!connectClassicBt(addrStr, pin, ssp, channel, sec, err)) {
    return sendJsonError(502, err);
  }
  JsonDocument doc;
  doc["ok"] = true;
  doc["connected"] = true;
  doc["address"] = addrStr;
  doc["channel"] = channel;
  doc["ssp"] = ssp;
  doc["sec"] = sec;
  sendJsonDoc(200, doc);
}

void handleBtDisconnect() {
  if (btReady) {
    SerialBT.disconnect();
  }
  btPeerAddr = "";
  JsonDocument doc;
  doc["ok"] = true;
  sendJsonDoc(200, doc);
}

void handleBtCmd() {
  JsonDocument req;
  String err;
  if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);
  if (!btReady || !SerialBT.connected()) return sendJsonError(409, "No active Classic BT SPP connection");

  String cmd = String((const char *)(req["cmd"] | ""));
  cmd.trim();
  if (cmd.isEmpty()) return sendJsonError(400, "Missing cmd");
  uint32_t timeoutMs = (uint32_t)constrain((int)(req["timeoutMs"] | 3000), 200, 15000);

  String raw = sendElmCmd(cmd, timeoutMs);
  JsonDocument doc;
  doc["ok"] = true;
  doc["cmd"] = cmd;
  doc["raw"] = raw;
  doc["clean"] = cleanElmResponse(raw, cmd);
  sendJsonDoc(200, doc);
}

void handleObdConfig() {
  JsonDocument req;
  String err;
  if (!parseHttpBodyJson(req, err)) return sendJsonError(400, err);

  if (!req["mac"].isNull()) obdCfg.mac = String((const char *)(req["mac"] | ""));
  if (!req["name"].isNull()) obdCfg.name = String((const char *)(req["name"] | ""));
  if (!req["pin"].isNull()) obdCfg.pin = String((const char *)(req["pin"] | "1234"));
  if (!req["ssp"].isNull()) obdCfg.ssp = (bool)req["ssp"];
  if (!req["channel"].isNull()) obdCfg.channel = req["channel"] | 0;
  if (!req["sec"].isNull()) obdCfg.sec = String((const char *)(req["sec"] | "auth"));
  if (!req["pollSec"].isNull()) obdCfg.pollSec = constrain((int)(req["pollSec"] | 30), 10, 3600);
  if (!req["awayPollSec"].isNull()) obdCfg.awayPollSec = constrain((int)(req["awayPollSec"] | 15), 5, 600);
  if (!req["bmsPollSec"].isNull()) obdCfg.bmsPollSec = constrain((int)(req["bmsPollSec"] | 300), 60, 7200);
  if (!req["missThreshold"].isNull()) obdCfg.missThreshold = constrain((int)(req["missThreshold"] | 4), 1, 20);
  if (!req["enabled"].isNull()) obdCfg.enabled = (bool)req["enabled"];

  obdCfg.mac.trim();
  obdCfg.name.trim();
  obdCfg.pin.trim();
  if (obdCfg.pin.isEmpty()) obdCfg.pin = "1234";
  if (obdCfg.sec != "none") obdCfg.sec = "auth";
  saveObdConfig();
  haDiscoveryPublished = false;

  JsonDocument doc;
  doc["ok"] = true;
  doc["enabled"] = obdCfg.enabled;
  doc["mac"] = obdCfg.mac;
  doc["name"] = obdCfg.name;
  doc["pollSec"] = obdCfg.pollSec;
  doc["awayPollSec"] = obdCfg.awayPollSec;
  doc["bmsPollSec"] = obdCfg.bmsPollSec;
  doc["missThreshold"] = obdCfg.missThreshold;
  if (obdCfg.enabled && obdCfg.mac.length() >= 11) {
    publishHaDiscovery();
  }
  sendJsonDoc(200, doc);
}

void handleObdPoll() {
  JsonDocument doc;
  runObdPollCycle(&doc, true);
  sendJsonDoc(doc["ok"] ? 200 : 502, doc);
}

void handleOtaDone() {
  if (!otaUploadHadData && webServer.hasArg("plain")) {
    String raw = webServer.arg("plain");
    if (raw.length() > 0) {
      stopBtBeforeOta();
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
    stopBtBeforeOta();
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
    webServer.on("/health", HTTP_GET, handleHealth);
    webServer.on("/info", HTTP_GET, handleHealth);
    webServer.on("/reboot", HTTP_POST, []() {
      webServer.send(200, "application/json", "{\"ok\":true,\"rebooting\":true}");
      delay(300);
      ESP.restart();
    });

    webServer.on("/bt/scan", HTTP_GET, handleBtScan);
    webServer.on("/bt/channels", HTTP_POST, handleBtChannels);
    webServer.on("/bt/connect", HTTP_POST, handleBtConnect);
    webServer.on("/bt/disconnect", HTTP_POST, handleBtDisconnect);
    webServer.on("/bt/cmd", HTTP_POST, handleBtCmd);
    webServer.on("/obd/config", HTTP_POST, handleObdConfig);
    webServer.on("/obd/poll", HTTP_POST, handleObdPoll);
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

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.printf("\n=== Pocket Cloud ESP32 Classic BT OBD-II Bridge v%s (partition=%s) ===\n",
                FW_VERSION, getRunningPartitionLabel().c_str());

  pinMode(PIN_STATUS_LED, OUTPUT);
  setStatusLed(true);
  ledcAttach(PIN_FLASH_LED, 5000, 8);
  setFlashLed(0);

  loadConfig();
  reinitBtClassic(obdCfg.ssp, obdCfg.pin);
  WiFi.setAutoReconnect(false);

  if (!connectHomeWifi()) {
    startCaptivePortal();
  }
}

void loop() {
  if (wifiMode == "ap_portal") {
    dnsServer.processNextRequest();
    webServer.handleClient();
    delay(10);
    return;
  }

  webServer.handleClient();
  uint32_t now = millis();

  if (!otaMarkedValid && now > 15000UL) {
    esp_ota_mark_app_valid_cancel_rollback();
    otaMarkedValid = true;
  }

  if (WiFi.status() != WL_CONNECTED) {
    if (now - lastWifiRetryMs >= 15000UL) {
      lastWifiRetryMs = now;
      WiFi.disconnect(false);
      WiFi.begin(cfg.homeSsid.c_str(), cfg.homePass.c_str());
    }
    setStatusLed(((now / 400) % 2) == 0);
    delay(10);
    return;
  }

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

  uint32_t obdIntervalMs = (uint32_t)(telem.carPresent ? obdCfg.pollSec : obdCfg.awayPollSec) * 1000UL;
  if (obdCfg.enabled && obdCfg.mac.length() >= 11 && !otaUploadInProgress &&
      (lastObdPollTickMs == 0 || now - lastObdPollTickMs >= obdIntervalMs)) {
    lastObdPollTickMs = now;
    runObdPollCycle(nullptr, false);
  }

  delay(5);
}
