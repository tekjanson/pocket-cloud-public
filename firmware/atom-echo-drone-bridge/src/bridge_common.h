#pragma once

#include <Arduino.h>
#include <Preferences.h>
#include <Update.h>
#include <WebServer.h>
#include <WiFi.h>
#include <ESPmDNS.h>
#include <Adafruit_NeoPixel.h>
#include <esp_ota_ops.h>
#include <esp_partition.h>
#include <esp_task_wdt.h>

static constexpr const char *FW_VERSION = "1.5.1";
static constexpr uint8_t LED_PIN = 27;   // ATOM Echo SK6812 RGB LED
static constexpr uint8_t BTN_PIN = 39;   // ATOM Echo front U-button (input-only, active LOW)
static constexpr uint32_t UART_BAUD = 460800; // Immutable boot/OTA baud
static constexpr uint32_t UART_FAST_BAUD = 1000000;
static constexpr uint32_t UART_MED_BAUD = 1000000;
static uint32_t currentUartBaud = UART_BAUD;
static bool bridgeWdtStarted = false;

inline void initBridgeWatchdog(uint32_t timeoutMs = 15000) {
  esp_task_wdt_config_t wcfg = {};
  wcfg.timeout_ms = timeoutMs;
  wcfg.idle_core_mask = 0;
  wcfg.trigger_panic = true;
  if (esp_task_wdt_reconfigure(&wcfg) == ESP_ERR_INVALID_STATE) {
    esp_task_wdt_init(&wcfg);
  }
  esp_task_wdt_add(nullptr);
  bridgeWdtStarted = true;
}

inline void feedBridgeWatchdog() {
  if (bridgeWdtStarted) esp_task_wdt_reset();
}

// NOTE: Never touch GPIO 19, 22, 23, 33 on ATOM Echo (internal I2S amp & PDM mic).

struct BridgeConfig {
  String ssid;
  String pass;
  String ssid2;
  String pass2;
  String wifiPref;      // "primary" or "secondary"
  String hostname;
  String uartMode;      // "grove" (G26/G32) or "header" (G21/G25)
  uint32_t failbackSec; // Scout auto-return to home Wi-Fi when idle
};

inline Adafruit_NeoPixel &getNeoPixel() {
  static Adafruit_NeoPixel strip(1, LED_PIN, NEO_GRB + NEO_KHZ800);
  return strip;
}

inline void initLed() {
  Adafruit_NeoPixel &strip = getNeoPixel();
  strip.begin();
  strip.setBrightness(42);
  strip.setPixelColor(0, strip.Color(0, 0, 0));
  strip.show();
}

inline void setLedRgb(uint8_t r, uint8_t g, uint8_t b) {
  static uint32_t lastPacked = 0xFFFFFFFFUL;
  uint32_t packed = ((uint32_t)r << 16) | ((uint32_t)g << 8) | (uint32_t)b;
  if (packed == lastPacked) return;
  lastPacked = packed;
  Adafruit_NeoPixel &strip = getNeoPixel();
  strip.setPixelColor(0, strip.Color(r, g, b));
  strip.show();
}

inline String getRunningPartitionLabel() {
  const esp_partition_t *part = esp_ota_get_running_partition();
  return part ? String(part->label) : String("unknown");
}

inline void markAppValidOnce() {
  static bool marked = false;
  if (marked) return;
  marked = true;
  esp_ota_mark_app_valid_cancel_rollback();
}

inline void loadBridgeConfig(BridgeConfig &cfg, const char *defaultHost) {
  Preferences prefs;
  prefs.begin("dronebridge", true);
  cfg.ssid = prefs.getString("ssid", "");
  cfg.pass = prefs.getString("pass", "");
  cfg.ssid2 = prefs.getString("ssid2", "");
  cfg.pass2 = prefs.getString("pass2", "");
  cfg.wifiPref = prefs.getString("wifi_pref", "primary");
  cfg.hostname = prefs.getString("hostname", defaultHost);
  cfg.uartMode = prefs.getString("uart_mode", "grove");
  cfg.failbackSec = prefs.getUInt("failback_sec", 600);
  prefs.end();
  if (cfg.wifiPref != "secondary") cfg.wifiPref = "primary";
  if (cfg.hostname.isEmpty()) cfg.hostname = defaultHost;
  if (cfg.uartMode != "grove" && cfg.uartMode != "header") cfg.uartMode = "grove";
  if (cfg.failbackSec < 30) cfg.failbackSec = 600;
}

inline String loadBridgeValue(const char *key, const char *defVal = "") {
  Preferences prefs;
  prefs.begin("dronebridge", true);
  String val = prefs.getString(key, defVal);
  prefs.end();
  return val;
}

inline void saveBridgeValue(const char *key, const String &val) {
  Preferences prefs;
  prefs.begin("dronebridge", false);
  prefs.putString(key, val);
  prefs.end();
}

inline uint32_t loadBridgeUInt(const char *key, uint32_t defVal = 0) {
  Preferences prefs;
  prefs.begin("dronebridge", true);
  uint32_t val = prefs.getUInt(key, defVal);
  prefs.end();
  return val;
}

inline void saveBridgeUInt(const char *key, uint32_t val) {
  Preferences prefs;
  prefs.begin("dronebridge", false);
  prefs.putUInt(key, val);
  prefs.end();
}

inline bool loadBridgeBool(const char *key, bool defVal = false) {
  Preferences prefs;
  prefs.begin("dronebridge", true);
  bool val = prefs.getBool(key, defVal);
  prefs.end();
  return val;
}

inline void saveBridgeBool(const char *key, bool val) {
  Preferences prefs;
  prefs.begin("dronebridge", false);
  prefs.putBool(key, val);
  prefs.end();
}

inline void getUartPins(bool isProxy, const String &uartMode, int &txPin, int &rxPin) {
  if (uartMode == "header") {
    // Rear 4-pin row: G21 | G25 | 5V | GND
    if (isProxy) {
      txPin = 21;
      rxPin = 25;
    } else {
      txPin = 25;
      rxPin = 21;
    }
  } else {
    // Stock straight-through 4-pin Grove cable: G26 (Yellow), G32 (White)
    if (isProxy) {
      txPin = 26;
      rxPin = 32;
    } else {
      txPin = 32;
      rxPin = 26;
    }
  }
}

inline void setBridgeUartBaud(uint32_t baud) {
  Serial2.flush();
  Serial2.updateBaudRate(baud);
  currentUartBaud = baud;
  Serial.printf("[uart] baud -> %lu\n", (unsigned long)baud);
}

inline void initBridgeUart(bool isProxy, const String &uartMode) {
  int txPin = 26, rxPin = 32;
  getUartPins(isProxy, uartMode, txPin, rxPin);
  Serial2.end();
  Serial2.setRxBufferSize(isProxy ? 8192 : 4096);
  Serial2.begin(UART_BAUD, SERIAL_8N1, rxPin, txPin);
  currentUartBaud = UART_BAUD;
  Serial.printf("[uart] role=%s mode=%s baud=%lu TX=G%d RX=G%d\n",
                isProxy ? "proxy" : "scout",
                uartMode.c_str(),
                (unsigned long)UART_BAUD,
                txPin,
                rxPin);
}

inline uint32_t calcCrc32(const uint8_t *data, size_t len) {
  uint32_t crc = 0xFFFFFFFFUL;
  for (size_t i = 0; i < len; i++) {
    crc ^= data[i];
    for (int b = 0; b < 8; b++) {
      crc = (crc & 1) ? ((crc >> 1) ^ 0xEDB88320UL) : (crc >> 1);
    }
  }
  return ~crc;
}

inline String base64Encode(const uint8_t *data, size_t len) {
  static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  String out;
  out.reserve(((len + 2) / 3) * 4);
  for (size_t i = 0; i < len; i += 3) {
    uint32_t a = data[i];
    uint32_t b = (i + 1 < len) ? data[i + 1] : 0;
    uint32_t c = (i + 2 < len) ? data[i + 2] : 0;
    uint32_t triple = (a << 16) | (b << 8) | c;
    out += tbl[(triple >> 18) & 0x3F];
    out += tbl[(triple >> 12) & 0x3F];
    out += (i + 1 < len) ? tbl[(triple >> 6) & 0x3F] : '=';
    out += (i + 2 < len) ? tbl[triple & 0x3F] : '=';
  }
  return out;
}

inline int b64Val(char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

inline size_t base64Decode(const String &in, uint8_t *out, size_t maxOut) {
  size_t outLen = 0;
  uint32_t val = 0;
  int valb = -8;
  for (size_t i = 0; i < in.length(); i++) {
    char c = in[i];
    if (c == '=') break;
    int d = b64Val(c);
    if (d < 0) continue;
    val = (val << 6) + (uint32_t)d;
    valb += 6;
    if (valb >= 0) {
      if (outLen >= maxOut) return 0;
      out[outLen++] = (uint8_t)((val >> valb) & 0xFF);
      valb -= 8;
    }
  }
  return outLen;
}

inline String bytesToHex(const uint8_t *data, size_t len) {
  static const char hex[] = "0123456789abcdef";
  String out;
  out.reserve(len * 2);
  for (size_t i = 0; i < len; i++) {
    out += hex[(data[i] >> 4) & 0x0F];
    out += hex[data[i] & 0x0F];
  }
  return out;
}

inline int hexNib(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

inline size_t hexToBytes(const String &hex, uint8_t *out, size_t maxOut) {
  size_t n = 0;
  int hi = -1;
  for (size_t i = 0; i < hex.length(); i++) {
    char c = hex[i];
    if (c == ' ' || c == ':' || c == '-') continue;
    int v = hexNib(c);
    if (v < 0) return 0;
    if (hi < 0) {
      hi = v;
    } else {
      if (n >= maxOut) return n;
      out[n++] = (uint8_t)((hi << 4) | v);
      hi = -1;
    }
  }
  return n;
}

inline String jsonEscape(const String &s) {
  String out;
  out.reserve(s.length() + 8);
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '"') out += "\\\"";
    else if (c == '\\') out += "\\\\";
    else if (c == '\n') out += "\\n";
    else if (c == '\r') out += "\\r";
    else if (c == '\t') out += "\\t";
    else if ((uint8_t)c >= 0x20) out += c;
  }
  return out;
}

inline int findJsonKeyPos(const String &json, const char *key) {
  String pat = String("\"") + key + "\"";
  int p = 0;
  while (true) {
    int idx = json.indexOf(pat, p);
    if (idx < 0) return -1;
    int k = idx + pat.length();
    while (k < (int)json.length() && (json[k] == ' ' || json[k] == '\t' || json[k] == '\r' || json[k] == '\n')) k++;
    if (k < (int)json.length() && json[k] == ':') {
      k++;
      while (k < (int)json.length() && (json[k] == ' ' || json[k] == '\t' || json[k] == '\r' || json[k] == '\n')) k++;
      return k;
    }
    p = idx + 1;
  }
}

inline bool jsonGetString(const String &json, const char *key, String &out) {
  int k = findJsonKeyPos(json, key);
  if (k < 0 || k >= (int)json.length() || json[k] != '"') return false;
  k++;
  out = "";
  while (k < (int)json.length()) {
    char c = json[k++];
    if (c == '\\' && k < (int)json.length()) {
      char e = json[k++];
      if (e == 'n') out += '\n';
      else if (e == 'r') out += '\r';
      else if (e == 't') out += '\t';
      else out += e;
    } else if (c == '"') {
      return true;
    } else {
      out += c;
    }
  }
  return false;
}

inline bool jsonGetUInt(const String &json, const char *key, uint32_t &out) {
  int k = findJsonKeyPos(json, key);
  if (k < 0 || k >= (int)json.length()) return false;
  if (!isdigit((unsigned char)json[k])) return false;
  int end = k;
  while (end < (int)json.length() && isdigit((unsigned char)json[end])) end++;
  out = (uint32_t)strtoul(json.substring(k, end).c_str(), nullptr, 10);
  return true;
}

inline bool jsonGetInt(const String &json, const char *key, int32_t &out) {
  int k = findJsonKeyPos(json, key);
  if (k < 0 || k >= (int)json.length()) return false;
  int end = k;
  if (json[end] == '-') end++;
  if (end >= (int)json.length() || !isdigit((unsigned char)json[end])) return false;
  while (end < (int)json.length() && isdigit((unsigned char)json[end])) end++;
  out = (int32_t)strtol(json.substring(k, end).c_str(), nullptr, 10);
  return true;
}

inline bool jsonGetBool(const String &json, const char *key, bool &out) {
  int k = findJsonKeyPos(json, key);
  if (k < 0 || k >= (int)json.length()) return false;
  if (json.startsWith("true", k)) { out = true; return true; }
  if (json.startsWith("false", k)) { out = false; return true; }
  return false;
}

inline bool connectWifiCredentials(const String &ssid, const String &pass, const String &hostname, uint32_t timeoutMs, bool ledBlink, bool keepAp = false) {
  WiFi.mode(keepAp ? WIFI_AP_STA : WIFI_STA);
  WiFi.setSleep(false);
  if (ssid.isEmpty()) return false;
  WiFi.setHostname(hostname.c_str());
  WiFi.disconnect(false, !keepAp);
  delay(80);
  if (pass.isEmpty()) WiFi.begin(ssid.c_str());
  else WiFi.begin(ssid.c_str(), pass.c_str());

  uint32_t t0 = millis();
  bool blink = false;
  while (WiFi.status() != WL_CONNECTED && (millis() - t0) < timeoutMs) {
    feedBridgeWatchdog();
    if (ledBlink) {
      blink = !blink;
      setLedRgb(blink ? 220 : 0, blink ? 160 : 0, 0);
    }
    delay(150);
  }
  return WiFi.status() == WL_CONNECTED;
}

inline bool connectWifiSta(const BridgeConfig &cfg, uint32_t timeoutMs, bool ledBlink) {
  return connectWifiCredentials(cfg.ssid, cfg.pass, cfg.hostname, timeoutMs, ledBlink, false);
}

inline bool connectWifiWithFallback(const BridgeConfig &cfg, uint32_t perNetTimeoutMs, bool ledBlink, bool keepAp = false) {
  bool trySecondaryFirst = (cfg.wifiPref == "secondary" && !cfg.ssid2.isEmpty());
  if (trySecondaryFirst) {
    if (connectWifiCredentials(cfg.ssid2, cfg.pass2, cfg.hostname, perNetTimeoutMs, ledBlink, keepAp)) {
      return true;
    }
    if (connectWifiCredentials(cfg.ssid, cfg.pass, cfg.hostname, perNetTimeoutMs, ledBlink, keepAp)) {
      return true;
    }
    return false;
  }
  if (connectWifiCredentials(cfg.ssid, cfg.pass, cfg.hostname, perNetTimeoutMs, ledBlink, keepAp)) {
    return true;
  }
  if (!cfg.ssid2.isEmpty()) {
    if (connectWifiCredentials(cfg.ssid2, cfg.pass2, cfg.hostname, perNetTimeoutMs, ledBlink, keepAp)) {
      return true;
    }
  }
  return false;
}

inline void handleSerialCliLine(String line, BridgeConfig &cfg, bool isProxy, void (*onPrintStatus)()) {
  line.trim();
  if (line.isEmpty()) return;

  if (line.equalsIgnoreCase("HELP")) {
    Serial.println("Commands: HELP | STATUS | SET ssid=... | SET pass=... | SET ssid2=... | SET pass2=... | SET hostname=... | SET uart_mode=grove|header | SET failback_sec=... | REBOOT");
    return;
  }
  if (line.equalsIgnoreCase("STATUS")) {
    onPrintStatus();
    return;
  }
  if (line.equalsIgnoreCase("REBOOT")) {
    Serial.println("[cli] Rebooting...");
    Serial.flush();
    delay(120);
    ESP.restart();
  }
  if (line.startsWith("SET ") || line.startsWith("set ")) {
    String kv = line.substring(4);
    int eq = kv.indexOf('=');
    if (eq <= 0) {
      Serial.println("ERR: use SET key=value");
      return;
    }
    String key = kv.substring(0, eq);
    String val = kv.substring(eq + 1);
    key.trim();
    if (key == "ssid") {
      cfg.ssid = val;
      saveBridgeValue("ssid", val);
      Serial.printf("OK ssid=%s\n", val.c_str());
    } else if (key == "pass") {
      cfg.pass = val;
      saveBridgeValue("pass", val);
      Serial.println("OK pass=(saved)");
    } else if (key == "ssid2") {
      cfg.ssid2 = val;
      saveBridgeValue("ssid2", val);
      Serial.printf("OK ssid2=%s\n", val.c_str());
    } else if (key == "pass2") {
      cfg.pass2 = val;
      saveBridgeValue("pass2", val);
      Serial.println("OK pass2=(saved)");
    } else if (key == "hostname") {
      cfg.hostname = val;
      saveBridgeValue("hostname", val);
      Serial.printf("OK hostname=%s\n", val.c_str());
    } else if (key == "uart_mode") {
      if (val != "grove" && val != "header") {
        Serial.println("ERR: uart_mode must be grove or header");
        return;
      }
      cfg.uartMode = val;
      saveBridgeValue("uart_mode", val);
      initBridgeUart(isProxy, cfg.uartMode);
      Serial.printf("OK uart_mode=%s\n", val.c_str());
    } else if (key == "failback_sec") {
      uint32_t s = (uint32_t)val.toInt();
      if (s < 30) s = 30;
      cfg.failbackSec = s;
      saveBridgeUInt("failback_sec", s);
      Serial.printf("OK failback_sec=%lu\n", (unsigned long)s);
    } else {
      Serial.printf("ERR: unknown key '%s'\n", key.c_str());
    }
    return;
  }
  Serial.println("Type HELP for commands.");
}

inline void pollSerialCli(BridgeConfig &cfg, bool isProxy, void (*onPrintStatus)()) {
  static String buf;
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\r') continue;
    if (c == '\n') {
      handleSerialCliLine(buf, cfg, isProxy, onPrintStatus);
      buf = "";
    } else if (buf.length() < 256) {
      buf += c;
    }
  }
}

struct LocalOtaState {
  bool active = false;
  bool hadData = false;
  String error;
};

inline void registerSelfOtaRoutes(WebServer &server, LocalOtaState &ota) {
  server.on(
      "/update",
      HTTP_POST,
      [&server, &ota]() {
        bool ok = ota.hadData && ota.error.isEmpty() && Update.end(true);
        if (!ok && ota.error.isEmpty()) ota.error = Update.errorString();
        ota.active = false;
        server.sendHeader("Connection", "close");
        if (ok) {
          server.send(200, "text/plain", "OK");
          Serial.println("[OTA] Self update succeeded, rebooting...");
          delay(350);
          ESP.restart();
        } else {
          String msg = ota.error.isEmpty() ? String("No firmware data") : ota.error;
          server.send(500, "text/plain", String("FAIL: ") + msg);
        }
      },
      [&server, &ota]() {
        HTTPUpload &up = server.upload();
        if (up.status == UPLOAD_FILE_START) {
          feedBridgeWatchdog();
          ota.active = true;
          ota.hadData = false;
          ota.error = "";
          setLedRgb(200, 0, 200);
          Serial.printf("[OTA] Start self upload: %s\n", up.filename.c_str());
          if (!Update.begin(UPDATE_SIZE_UNKNOWN, U_FLASH)) {
            ota.error = Update.errorString();
          }
        } else if (up.status == UPLOAD_FILE_WRITE) {
          feedBridgeWatchdog();
          ota.hadData = true;
          if (ota.error.isEmpty()) {
            if (Update.write(up.buf, up.currentSize) != up.currentSize) {
              ota.error = Update.errorString();
            }
          }
        } else if (up.status == UPLOAD_FILE_ABORTED) {
          feedBridgeWatchdog();
          ota.active = false;
          Update.abort();
          ota.error = "Upload aborted";
        }
      });
}
