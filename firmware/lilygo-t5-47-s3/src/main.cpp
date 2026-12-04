#ifndef BOARD_HAS_PSRAM
#error "PSRAM must be enabled for LilyGo T5 4.7 S3"
#endif

#include <Arduino.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <WebServer.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <Update.h>
#include <ArduinoOTA.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <esp_ota_ops.h>
#include <time.h>

#include "epd_driver.h"
#include "roboto12.h"
#include "roboto18.h"
#include "roboto32.h"
#include "utilities.h"

#ifndef FW_VERSION
#define FW_VERSION "1.0.0"
#endif

static const char *DEFAULT_SSID      = "";
static const char *DEFAULT_HOSTNAME  = "pocket-epaper";
static const char *DEFAULT_MQTT_HOST = "pocket-cloud.local";
static const int   DEFAULT_MQTT_PORT = 1883;
static const char *DEFAULT_CAD_URL     = "http://pocket-cloud.local:3500/api/printer/status";
static const char *DEFAULT_AGENT_URL   = "http://pocket-cloud.local:8080/api/status";
static const char *DEFAULT_ENERGY_TOPIC = "zigbee2mqtt/cluster-power";
static const char *DEFAULT_TZ          = "UTC0";

static const size_t FB_BYTES = (EPD_WIDTH * EPD_HEIGHT) / 2; // 259,200 bytes (4-bit grayscale)

struct Config {
  String ssid;
  String pass;
  String hostname;
  String mqttHost;
  int mqttPort;
  String cadUrl;
  String agentUrl;
  String energyTopic;
  String tz;
};

struct DashboardState {
  // 3D Printer
  bool printerReachable = false;
  String printerState = "UNKNOWN";
  bool isPrinting = false;
  int progressPct = 0;
  int layerNum = 0;
  int totalLayers = 0;
  String remainingFmt = "--";
  String subtaskName = "Waiting for telemetry...";
  float nozzleTemp = 0.0f;
  int nozzleTarget = 0;
  float bedTemp = 0.0f;
  int bedTarget = 0;

  // Cluster Host
  bool agentReachable = false;
  String hostName = "workstation-1";
  int cpuLoadPct = 0;
  int cpuCores = 0;
  float memUsedGb = 0.0f;
  float memTotalGb = 0.0f;
  uint32_t hostUptimeSec = 0;

  // Smart Home / MQTT
  bool hasClusterPower = false;
  float clusterPowerW = 0.0f;

  // Custom pushed notice
  bool hasNotice = false;
  String noticeTitle = "";
  String noticeBody = "";
};

Preferences prefs;
WebServer webServer(80);
WiFiClient wifiMqttClient;
PubSubClient mqttClient(wifiMqttClient);

Config cfg;
DashboardState dash;
uint8_t *framebuffer = nullptr;
uint8_t *frameUploadBuf = nullptr;
size_t frameUploadOffset = 0;
bool frameUploadInProgress = false;
String frameUploadErr = "";

bool mdnsStarted = false;
bool arduinoOtaStarted = false;
bool otaMarkedValid = false;
bool otaUploadInProgress = false;
bool otaUploadHadData = false;
String otaErrorMsg = "";

bool customFrameActive = false;
bool pendingRefresh = true;
bool lastBtnState = HIGH;
uint32_t btnPressedAtMs = 0;
bool btnLongHandled = false;

uint32_t lastWifiRetryMs = 0;
uint32_t lastMqttAttemptMs = 0;
uint32_t lastMqttHeartbeatMs = 0;
uint32_t lastRefreshMs = 0;
String serialBuf = "";

// --- Helpers ---

String asciiClean(const String &in, size_t maxLen = 64) {
  String out;
  out.reserve(min(in.length(), maxLen));
  for (size_t i = 0; i < in.length() && out.length() < maxLen; i++) {
    uint8_t c = (uint8_t)in[i];
    if (c >= 0x20 && c <= 0x7E) {
      out += (char)c;
    } else if (c == '\t') {
      out += ' ';
    }
  }
  out.trim();
  return out;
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
  return String("pocketcloud/epaper/") + cfg.hostname + "/" + suffix;
}

void drawText(const GFXfont *font, const String &txt, int32_t x, int32_t y, bool whiteOnBlack = false) {
  if (!framebuffer) return;
  String clean = asciiClean(txt, 96);
  if (clean.isEmpty()) return;
  int32_t cx = x;
  int32_t cy = y;
  if (whiteOnBlack) {
    FontProperties props = {
      .fg_color = 15,
      .bg_color = 0,
      .fallback_glyph = 0,
      .flags = 0
    };
    write_mode(font, clean.c_str(), &cx, &cy, framebuffer, WHITE_ON_BLACK, &props);
  } else {
    writeln(font, clean.c_str(), &cx, &cy, framebuffer);
  }
}

void drawThickRect(int32_t x, int32_t y, int32_t w, int32_t h, int32_t thickness, uint8_t color) {
  for (int32_t i = 0; i < thickness; i++) {
    epd_draw_rect(x + i, y + i, w - 2 * i, h - 2 * i, color, framebuffer);
  }
}

String formatUptime(uint32_t sec) {
  uint32_t d = sec / 86400UL;
  uint32_t h = (sec % 86400UL) / 3600UL;
  uint32_t m = (sec % 3600UL) / 60UL;
  if (d > 0) return String(d) + "d " + String(h) + "h";
  if (h > 0) return String(h) + "h " + String(m) + "m";
  return String(m) + "m";
}

String getClockString() {
  struct tm tmNow;
  if (!getLocalTime(&tmNow, 10)) {
    return String("Up ") + formatUptime(millis() / 1000UL);
  }
  char buf[32];
  strftime(buf, sizeof(buf), "%H:%M  %Y-%m-%d", &tmNow);
  return String(buf);
}

// --- NVS Config ---

void loadConfig() {
  prefs.begin("epaper", true);
  cfg.ssid     = prefs.getString("ssid", DEFAULT_SSID);
  cfg.pass     = prefs.getString("pass", "");
  cfg.hostname = prefs.getString("hostname", DEFAULT_HOSTNAME);
  cfg.mqttHost = prefs.getString("mqtt_host", DEFAULT_MQTT_HOST);
  cfg.mqttPort = prefs.getInt("mqtt_port", DEFAULT_MQTT_PORT);
  cfg.cadUrl      = prefs.getString("cad_url", DEFAULT_CAD_URL);
  cfg.agentUrl    = prefs.getString("agent_url", DEFAULT_AGENT_URL);
  cfg.energyTopic = prefs.getString("energy_topic", DEFAULT_ENERGY_TOPIC);
  cfg.tz          = prefs.getString("tz", DEFAULT_TZ);
  prefs.end();

  cfg.hostname.trim();
  if (cfg.hostname.isEmpty()) cfg.hostname = DEFAULT_HOSTNAME;
  cfg.mqttHost.trim();
  if (cfg.mqttHost.isEmpty()) cfg.mqttHost = DEFAULT_MQTT_HOST;
  if (cfg.mqttPort <= 0 || cfg.mqttPort > 65535) cfg.mqttPort = DEFAULT_MQTT_PORT;
  if (cfg.cadUrl.isEmpty()) cfg.cadUrl = DEFAULT_CAD_URL;
  if (cfg.agentUrl.isEmpty()) cfg.agentUrl = DEFAULT_AGENT_URL;
  if (cfg.energyTopic.isEmpty()) cfg.energyTopic = DEFAULT_ENERGY_TOPIC;
  if (cfg.tz.isEmpty()) cfg.tz = DEFAULT_TZ;
}

void saveConfig() {
  prefs.begin("epaper", false);
  prefs.putString("ssid", cfg.ssid);
  prefs.putString("pass", cfg.pass);
  prefs.putString("hostname", cfg.hostname);
  prefs.putString("mqtt_host", cfg.mqttHost);
  prefs.putInt("mqtt_port", cfg.mqttPort);
  prefs.putString("cad_url", cfg.cadUrl);
  prefs.putString("agent_url", cfg.agentUrl);
  prefs.putString("energy_topic", cfg.energyTopic);
  prefs.putString("tz", cfg.tz);
  prefs.end();
}

// --- Telemetry Polling ---

bool fetchJsonUrl(const String &url, JsonDocument &doc) {
  if (WiFi.status() != WL_CONNECTED || url.isEmpty()) return false;
  HTTPClient http;
  WiFiClient client;
  http.setTimeout(3500);
  if (!http.begin(client, url)) return false;
  int code = http.GET();
  if (code != 200) {
    http.end();
    return false;
  }
  String payload = http.getString();
  http.end();
  DeserializationError err = deserializeJson(doc, payload);
  return !err;
}

void pollClusterTelemetry() {
  JsonDocument pDoc;
  if (fetchJsonUrl(cfg.cadUrl, pDoc)) {
    dash.printerReachable = true;
    dash.printerState = String((const char *)(pDoc["gcode_state"] | "IDLE"));
    dash.isPrinting = pDoc["isPrinting"] | false;
    dash.progressPct = constrain(pDoc["mc_percent"] | 0, 0, 100);
    dash.layerNum = pDoc["layer_num"] | 0;
    dash.totalLayers = pDoc["total_layer_num"] | 0;
    dash.remainingFmt = String((const char *)(pDoc["remainingFormatted"] | "--"));
    String sub = String((const char *)(pDoc["subtask_name"] | ""));
    dash.subtaskName = sub.isEmpty() ? String("(no active job)") : sub;
    dash.nozzleTemp = pDoc["nozzle_temper"] | 0.0f;
    dash.nozzleTarget = pDoc["nozzle_target_temper"] | 0;
    dash.bedTemp = pDoc["bed_temper"] | 0.0f;
    dash.bedTarget = pDoc["bed_target_temper"] | 0;
  } else {
    dash.printerReachable = false;
  }

  JsonDocument aDoc;
  if (fetchJsonUrl(cfg.agentUrl, aDoc)) {
    dash.agentReachable = true;
    String nid = String((const char *)(aDoc["nodeId"] | ""));
    if (!nid.isEmpty()) dash.hostName = nid;
    dash.cpuLoadPct = aDoc["cpu"]["loadPct"] | 0;
    dash.cpuCores = aDoc["cpu"]["cores"] | 0;
    dash.hostUptimeSec = aDoc["osUptimeSec"] | 0;
    float totalMb = aDoc["memory"]["totalMB"] | (aDoc["ramMB"] | 0.0f);
    float availMb = aDoc["memory"]["availMB"] | (aDoc["availRamMB"] | 0.0f);
    if (totalMb > 0.0f) {
      dash.memTotalGb = totalMb / 1024.0f;
      dash.memUsedGb = max(0.0f, (totalMb - availMb) / 1024.0f);
    }
  } else {
    dash.agentReachable = false;
  }
}

// --- E-Paper Rendering ---

void renderDashboardToDisplay() {
  if (!framebuffer || otaUploadInProgress) return;
  memset(framebuffer, 0xFF, FB_BYTES);

  // 1. Header Bar
  epd_fill_rect(0, 0, EPD_WIDTH, 66, 0x00, framebuffer);
  drawText(&Roboto18, "POCKET CLOUD  |  T5 4.7\" S3", 22, 44, true);

  String ipStr = (WiFi.status() == WL_CONNECTED) ? WiFi.localIP().toString() : String("No Wi-Fi");
  String hdrRight = getClockString() + "   |   " + ipStr;
  if (WiFi.status() == WL_CONNECTED) {
    hdrRight += " (" + String(WiFi.RSSI()) + "dBm)";
  }
  drawText(&Roboto12, hdrRight, 545, 42, true);

  // 2. Left Card: 3D Printer
  const int lx = 20, ly = 82, lw = 450, lh = 334;
  drawThickRect(lx, ly, lw, lh, 2, 0x00);
  epd_fill_rect(lx, ly, lw, 44, 0xD8, framebuffer);
  epd_draw_hline(lx, ly + 44, lw, 0x00, framebuffer);
  drawText(&Roboto18, "3D PRINTER", lx + 16, ly + 32, false);

  String pStateBadge = dash.printerReachable ? dash.printerState : String("OFFLINE");
  epd_fill_rect(lx + lw - 134, ly + 7, 120, 30, 0x00, framebuffer);
  drawText(&Roboto12, pStateBadge, lx + lw - 122, ly + 29, true);

  if (!dash.printerReachable) {
    drawText(&Roboto18, "Printer Telemetry Offline", lx + 20, ly + 115, false);
    drawText(&Roboto12, cfg.cadUrl, lx + 20, ly + 155, false);
  } else {
    String jobLabel = asciiClean(dash.subtaskName, 31);
    drawText(&Roboto12, "Job: " + jobLabel, lx + 18, ly + 82, false);

    // Big Percentage
    drawText(&Roboto32, String(dash.progressPct) + "%", lx + 18, ly + 156, false);

    // Layer & ETA
    String layerTxt = "Layer: " + String(dash.layerNum) + " / " + String(dash.totalLayers);
    String etaTxt = dash.isPrinting ? ("ETA: " + dash.remainingFmt) : ("Status: " + dash.printerState);
    drawText(&Roboto12, layerTxt, lx + 175, ly + 124, false);
    drawText(&Roboto12, etaTxt, lx + 175, ly + 156, false);

    // Progress Bar
    const int bx = lx + 20, by = ly + 184, bw = lw - 40, bh = 32;
    drawThickRect(bx, by, bw, bh, 2, 0x00);
    int fillW = ((bw - 8) * constrain(dash.progressPct, 0, 100)) / 100;
    if (fillW > 0) {
      epd_fill_rect(bx + 4, by + 4, fillW, bh - 8, 0x20, framebuffer);
    }

    // Temperatures
    char tempBuf[80];
    snprintf(tempBuf, sizeof(tempBuf), "Nozzle: %.1f / %d C     Bed: %.1f / %d C",
             dash.nozzleTemp, dash.nozzleTarget, dash.bedTemp, dash.bedTarget);
    drawText(&Roboto12, String(tempBuf), lx + 20, ly + 256, false);
    drawText(&Roboto12, "Printer: " + asciiClean(dash.printerState, 24), lx + 20, ly + 296, false);
  }

  // 3. Right Card: Cluster & Smart Home
  const int rx = 490, ry = 82, rw = 450, rh = 334;
  drawThickRect(rx, ry, rw, rh, 2, 0x00);
  epd_fill_rect(rx, ry, rw, 44, 0xD8, framebuffer);
  epd_draw_hline(rx, ry + 44, rw, 0x00, framebuffer);
  drawText(&Roboto18, "CLUSTER & HOME", rx + 16, ry + 32, false);

  String cBadge = dash.agentReachable ? String("ONLINE") : String("OFFLINE");
  epd_fill_rect(rx + rw - 116, ry + 7, 102, 30, 0x00, framebuffer);
  drawText(&Roboto12, cBadge, rx + rw - 102, ry + 29, true);

  drawText(&Roboto12, "Node: " + asciiClean(dash.hostName, 28), rx + 18, ry + 84, false);
  if (dash.agentReachable) {
    String cpuStr = "CPU Load: " + String(dash.cpuLoadPct) + "% (" + String(dash.cpuCores) + " cores)";
    drawText(&Roboto12, cpuStr, rx + 18, ry + 124, false);

    if (dash.memTotalGb > 0.0f) {
      char memBuf[64];
      snprintf(memBuf, sizeof(memBuf), "RAM: %.1f / %.1f GB   Up: %s",
               dash.memUsedGb, dash.memTotalGb, formatUptime(dash.hostUptimeSec).c_str());
      drawText(&Roboto12, String(memBuf), rx + 18, ry + 164, false);
    }
  } else {
    drawText(&Roboto12, "Agent unreachable (waiting Wi-Fi)", rx + 18, ry + 124, false);
  }

  String mqttLine = String("MQTT: ") + (mqttClient.connected() ? "Connected (" : "Retry (") + cfg.mqttHost + ")";
  drawText(&Roboto12, mqttLine, rx + 18, ry + 204, false);

  if (dash.hasClusterPower) {
    char pwrBuf[48];
    snprintf(pwrBuf, sizeof(pwrBuf), "Cluster Power: %.1f W", dash.clusterPowerW);
    drawText(&Roboto12, String(pwrBuf), rx + 18, ry + 244, false);
  } else {
    drawText(&Roboto12, "OTA Host: " + cfg.hostname + ".local", rx + 18, ry + 244, false);
  }

  String otaInfo = String("Wi-Fi OTA: http://") + ipStr + "/update";
  drawText(&Roboto12, otaInfo, rx + 18, ry + 296, false);

  // 4. Footer / Custom Message Banner
  const int fx = 20, fy = 432, fw = 920, fh = 88;
  drawThickRect(fx, fy, fw, fh, 2, 0x00);
  if (dash.hasNotice) {
    epd_fill_rect(fx + 2, fy + 2, fw - 4, 34, 0x00, framebuffer);
    String title = dash.noticeTitle.isEmpty() ? String("NOTICE") : asciiClean(dash.noticeTitle, 44);
    drawText(&Roboto12, title, fx + 16, fy + 26, true);
    drawText(&Roboto18, asciiClean(dash.noticeBody, 56), fx + 16, fy + 74, false);
  } else {
    epd_fill_rect(fx + 2, fy + 2, fw - 4, fh - 4, 0xF0, framebuffer);
    drawText(&Roboto12,
             "Wi-Fi OTA Ready (" + cfg.hostname + ".local)  |  Part: " + getRunningPartitionLabel() +
             "  |  v" + String(FW_VERSION),
             fx + 16, fy + 34, false);
    drawText(&Roboto12,
             "BTN IO21: Refresh Screen (Hold 2s: Clear Msg)  |  MQTT: pocketcloud/epaper/message",
             fx + 16, fy + 70, false);
  }

  epd_poweron();
  epd_clear();
  epd_draw_grayscale_image(epd_full_screen(), framebuffer);
  epd_poweroff_all();
}

void pushRawFramebufferToDisplay(bool clearFirst = true) {
  if (!framebuffer || otaUploadInProgress) return;
  epd_poweron();
  if (clearFirst) {
    epd_clear();
  }
  epd_draw_grayscale_image(epd_full_screen(), framebuffer);
  epd_poweroff_all();
}

// --- Wi-Fi, NTP, mDNS, OTA ---

void startMdnsAndArduinoOta() {
  if (!mdnsStarted && WiFi.status() == WL_CONNECTED) {
    if (MDNS.begin(cfg.hostname.c_str())) {
      MDNS.addService("http", "tcp", 80);
      mdnsStarted = true;
      Serial.printf("[mdns] Started: http://%s.local/\n", cfg.hostname.c_str());
    }
  }
  if (!arduinoOtaStarted && WiFi.status() == WL_CONNECTED) {
    ArduinoOTA.setHostname(cfg.hostname.c_str());
    ArduinoOTA.onStart([]() {
      otaUploadInProgress = true;
      Serial.println("[ArduinoOTA] Update started");
    });
    ArduinoOTA.onEnd([]() {
      otaUploadInProgress = false;
      Serial.println("\n[ArduinoOTA] Update finished");
    });
    ArduinoOTA.onError([](ota_error_t error) {
      otaUploadInProgress = false;
      Serial.printf("[ArduinoOTA] Error[%u]\n", (unsigned int)error);
    });
    ArduinoOTA.begin();
    arduinoOtaStarted = true;
    Serial.printf("[ArduinoOTA] Ready on %s.local:3232\n", cfg.hostname.c_str());
  }
}

void connectWifi() {
  if (cfg.ssid.isEmpty()) {
    Serial.println("[wifi] No SSID configured; use Serial CLI: SET ssid=... SET pass=...");
    return;
  }
  WiFi.mode(WIFI_STA);
  WiFi.setHostname(cfg.hostname.c_str());
  Serial.printf("[wifi] Connecting to '%s'...\n", cfg.ssid.c_str());
  if (cfg.pass.isEmpty()) WiFi.begin(cfg.ssid.c_str());
  else WiFi.begin(cfg.ssid.c_str(), cfg.pass.c_str());

  uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 10000UL) {
    delay(200);
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("[wifi] Connected! IP=%s RSSI=%d\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
    configTzTime(cfg.tz.c_str(), "pool.ntp.org", "time.nist.gov");
    startMdnsAndArduinoOta();
  } else {
    Serial.println("[wifi] Not yet connected (will keep retrying in background).");
  }
}

// --- MQTT ---

void publishMqttStatus() {
  if (!mqttClient.connected()) return;
  JsonDocument doc;
  doc["ok"] = true;
  doc["device"] = "lilygo-t5-47-s3";
  doc["version"] = FW_VERSION;
  doc["hostname"] = cfg.hostname;
  doc["ip"] = WiFi.localIP().toString();
  doc["rssi"] = WiFi.RSSI();
  doc["otaReady"] = true;
  doc["uptimeSec"] = millis() / 1000UL;
  String out;
  serializeJson(doc, out);
  mqttClient.publish(mqttTopic("status").c_str(), out.c_str(), true);
}

void handleMqttMessage(char *topic, byte *payload, unsigned int length) {
  String t = String(topic);
  String msg;
  msg.reserve(length + 1);
  for (unsigned int i = 0; i < length; i++) msg += (char)payload[i];
  msg.trim();

  if (t == cfg.energyTopic) {
    JsonDocument zDoc;
    if (!deserializeJson(zDoc, msg)) {
      if (!zDoc["power"].isNull()) {
        dash.hasClusterPower = true;
        dash.clusterPowerW = zDoc["power"].as<float>();
      }
    }
    return;
  }

  if (t == "pocketcloud/epaper/message" || t == mqttTopic("message")) {
    if (msg.equalsIgnoreCase("clear") || msg.isEmpty()) {
      dash.hasNotice = false;
      dash.noticeTitle = "";
      dash.noticeBody = "";
      customFrameActive = false;
      pendingRefresh = true;
      return;
    }
    JsonDocument mDoc;
    if (!deserializeJson(mDoc, msg) && mDoc.is<JsonObject>()) {
      if (mDoc["clear"] | false) {
        dash.hasNotice = false;
      } else {
        dash.hasNotice = true;
        dash.noticeTitle = String((const char *)(mDoc["title"] | "MQTT NOTICE"));
        dash.noticeBody = String((const char *)(mDoc["body"] | (const char *)(mDoc["message"] | "")));
      }
    } else {
      dash.hasNotice = true;
      dash.noticeTitle = "MQTT NOTICE";
      dash.noticeBody = msg;
    }
    customFrameActive = false;
    pendingRefresh = true;
    return;
  }

  if (t == mqttTopic("cmd")) {
    JsonDocument cDoc;
    if (!deserializeJson(cDoc, msg)) {
      String cmd = String((const char *)(cDoc["cmd"] | ""));
      if (cmd == "refresh") {
        customFrameActive = false;
        pendingRefresh = true;
      } else if (cmd == "reboot") {
        delay(200);
        ESP.restart();
      }
    }
  }
}

void ensureMqttConnected() {
  if (WiFi.status() != WL_CONNECTED || cfg.mqttHost.isEmpty()) return;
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
    Serial.printf("[mqtt] Connected to %s:%d\n", cfg.mqttHost.c_str(), cfg.mqttPort);
    mqttClient.subscribe("pocketcloud/epaper/message");
    mqttClient.subscribe(mqttTopic("message").c_str());
    mqttClient.subscribe(mqttTopic("cmd").c_str());
    mqttClient.subscribe(cfg.energyTopic.c_str());
    publishMqttStatus();
    lastMqttHeartbeatMs = millis();
  }
}

// --- Web Server & HTTP OTA ---

void sendJsonDoc(int code, JsonDocument &doc) {
  String payload;
  serializeJson(doc, payload);
  webServer.sendHeader("Cache-Control", "no-store");
  webServer.send(code, "application/json", payload);
}

void buildHealthJson(JsonDocument &doc) {
  bool wifiOk = (WiFi.status() == WL_CONNECTED);
  doc["ok"] = true;
  doc["device"] = "lilygo-t5-47-s3";
  doc["version"] = FW_VERSION;
  doc["hostname"] = cfg.hostname;
  doc["wifiConnected"] = wifiOk;
  doc["ssid"] = wifiOk ? WiFi.SSID() : String("");
  doc["ip"] = wifiOk ? WiFi.localIP().toString() : String("0.0.0.0");
  doc["rssi"] = wifiOk ? WiFi.RSSI() : 0;
  doc["mac"] = WiFi.macAddress();
  doc["runningPartition"] = getRunningPartitionLabel();
  doc["freeHeap"] = ESP.getFreeHeap();
  doc["psramSize"] = psramFound() ? ESP.getPsramSize() : 0;
  doc["freePsram"] = psramFound() ? ESP.getFreePsram() : 0;
  doc["mqttConnected"] = mqttClient.connected();
  doc["otaReady"] = true;
  doc["otaUrl"] = String("http://") + (wifiOk ? WiFi.localIP().toString() : cfg.hostname + ".local") + "/update";
  doc["uptimeSec"] = millis() / 1000UL;
  doc["printerReachable"] = dash.printerReachable;
  doc["printerState"] = dash.printerState;
  doc["printerPct"] = dash.progressPct;
  doc["mode"] = customFrameActive ? "custom" : "dashboard";
  doc["customFrameActive"] = customFrameActive;
  doc["hasNotice"] = dash.hasNotice;
}

void handleHealth() {
  JsonDocument doc;
  buildHealthJson(doc);
  sendJsonDoc(200, doc);
}

void handleRootPage() {
  String ipStr = (WiFi.status() == WL_CONNECTED) ? WiFi.localIP().toString() : String("0.0.0.0");
  String html =
    "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
    "<title>Pocket Cloud · T5 4.7\" S3 E-Paper</title>"
    "<style>"
    "body{font-family:system-ui,sans-serif;background:#070b14;color:#e6eefc;margin:0;padding:18px}"
    ".wrap{max-width:740px;margin:0 auto;display:grid;gap:14px}"
    ".card{background:#0f172a;border:1px solid #22304b;border-radius:14px;padding:16px}"
    "h1{margin:0 0 8px;font-size:20px}h2{margin:0 0 10px;font-size:15px;color:#93c5fd}"
    ".meta{font-size:12px;color:#7dd3fc;line-height:1.6}"
    "label{display:block;font-size:12px;color:#94a3b8;margin:10px 0 4px}"
    "input{width:100%;box-sizing:border-box;padding:9px 10px;border-radius:8px;border:1px solid #2c3e5e;background:#080e1c;color:#fff;font-size:13px}"
    "button{margin-top:10px;padding:9px 14px;border:0;border-radius:8px;background:#38bdf8;color:#06131f;font-weight:700;cursor:pointer}"
    "button.alt{background:#f59e0b;color:#1a1002}"
    ".row{display:flex;gap:8px;flex-wrap:wrap}"
    "pre{background:#060a14;border:1px solid #1d2a42;border-radius:8px;padding:10px;overflow:auto;font-size:12px;max-height:240px}"
    "</style></head><body><div class='wrap'>"
    "<div class='card'><h1>Pocket Cloud · LILYGO T5 4.7\" S3 v" + String(FW_VERSION) + "</h1>"
    "<div class='meta'>Host: <b>" + htmlEscape(cfg.hostname) + ".local</b> · IP: <b>" + htmlEscape(ipStr) + "</b>"
    " · Partition: <b>" + htmlEscape(getRunningPartitionLabel()) + "</b>"
    " · PSRAM Free: <b>" + String(ESP.getFreePsram() / 1024) + " KB</b>"
    " · MQTT: <b>" + (mqttClient.connected() ? "Connected" : "Down") + "</b></div>"
    "<div class='row'>"
    "<button type='button' onclick='postRefresh()'>Refresh E-Paper</button>"
    "<button type='button' onclick='clearMsg()'>Clear Notice</button>"
    "<button type='button' onclick='loadHealth()'>Inspect /health</button>"
    "</div><pre id='out'>Ready.</pre></div>"
    "<div class='card'><h2>Push Custom Banner Notice</h2>"
    "<label>Title</label><input id='ntitle' placeholder='Status / Alert'>"
    "<label>Message</label><input id='nbody' placeholder='Hello from Pocket Cloud'>"
    "<button type='button' onclick='sendMsg()'>Display Notice</button></div>"
    "<div class='card'><h2>Wi-Fi OTA Firmware Update (.bin)</h2>"
    "<form method='POST' action='/update' enctype='multipart/form-data'>"
    "<input type='file' name='update' accept='.bin' required>"
    "<button class='alt' type='submit'>Upload &amp; Flash OTA</button></form></div>"
    "<div class='card'><h2>Network &amp; Endpoint Settings</h2>"
    "<form method='POST' action='/save'>"
    "<label>Wi-Fi SSID</label><input name='ssid' value='" + htmlEscape(cfg.ssid) + "' required>"
    "<label>Wi-Fi Password (blank keeps current)</label><input type='password' name='pass' value=''>"
    "<label>mDNS Hostname</label><input name='hostname' value='" + htmlEscape(cfg.hostname) + "' required>"
    "<label>MQTT Broker Host</label><input name='mqtt_host' value='" + htmlEscape(cfg.mqttHost) + "'>"
    "<label>CAD Studio Printer URL</label><input name='cad_url' value='" + htmlEscape(cfg.cadUrl) + "'>"
    "<label>Cluster Agent Status URL</label><input name='agent_url' value='" + htmlEscape(cfg.agentUrl) + "'>"
    "<button type='submit'>Save &amp; Reboot</button></form></div>"
    "</div><script>"
    "const out=document.getElementById('out');"
    "async function loadHealth(){const r=await fetch('/health');out.textContent=JSON.stringify(await r.json(),null,2);}"
    "async function postRefresh(){out.textContent='Refreshing...';const r=await fetch('/api/refresh',{method:'POST'});out.textContent=JSON.stringify(await r.json(),null,2);}"
    "async function sendMsg(){const r=await fetch('/api/message',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:document.getElementById('ntitle').value,body:document.getElementById('nbody').value})});out.textContent=JSON.stringify(await r.json(),null,2);}"
    "async function clearMsg(){const r=await fetch('/api/message',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({clear:true})});out.textContent=JSON.stringify(await r.json(),null,2);}"
    "</script></body></html>";
  webServer.send(200, "text/html", html);
}

void handleSaveConfig() {
  if (webServer.hasArg("ssid")) cfg.ssid = webServer.arg("ssid");
  if (webServer.hasArg("pass") && webServer.arg("pass").length() > 0) cfg.pass = webServer.arg("pass");
  if (webServer.hasArg("hostname")) {
    String h = webServer.arg("hostname");
    h.trim();
    if (!h.isEmpty()) cfg.hostname = h;
  }
  if (webServer.hasArg("mqtt_host")) {
    String mh = webServer.arg("mqtt_host");
    mh.trim();
    if (!mh.isEmpty()) cfg.mqttHost = mh;
  }
  if (webServer.hasArg("cad_url")) {
    String cu = webServer.arg("cad_url");
    cu.trim();
    if (!cu.isEmpty()) cfg.cadUrl = cu;
  }
  if (webServer.hasArg("agent_url")) {
    String au = webServer.arg("agent_url");
    au.trim();
    if (!au.isEmpty()) cfg.agentUrl = au;
  }
  saveConfig();
  webServer.send(200, "text/html", "<html><body style='background:#070b14;color:#fff;font-family:sans-serif;padding:24px'><h3>Saved! Rebooting...</h3></body></html>");
  delay(400);
  ESP.restart();
}

void handleOtaDone() {
  if (!otaUploadHadData && webServer.hasArg("plain")) {
    String raw = webServer.arg("plain");
    if (raw.length() > 0) {
      otaUploadInProgress = true;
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
    webServer.send(200, "application/json", "{\"ok\":true,\"rebooting\":true}");
    Serial.println("[OTA] HTTP update succeeded, rebooting...");
    delay(450);
    ESP.restart();
  } else {
    String msg = otaErrorMsg.length() ? otaErrorMsg : String(Update.errorString());
    if (msg.isEmpty()) msg = "No firmware data received";
    webServer.send(500, "application/json", String("{\"ok\":false,\"error\":\"") + msg + "\"}");
  }
}

void handleOtaUpload() {
  HTTPUpload &upload = webServer.upload();
  if (upload.status == UPLOAD_FILE_START) {
    otaUploadInProgress = true;
    otaUploadHadData = false;
    otaErrorMsg = "";
    Serial.printf("[OTA] Start HTTP upload: %s\n", upload.filename.c_str());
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

void handleFrameUpload() {
  HTTPUpload &upload = webServer.upload();
  if (upload.status == UPLOAD_FILE_START) {
    frameUploadInProgress = true;
    frameUploadOffset = 0;
    frameUploadErr = "";
    if (!frameUploadBuf) {
      frameUploadErr = "PSRAM staging buffer unavailable";
    }
  } else if (upload.status == UPLOAD_FILE_WRITE) {
    if (frameUploadErr.isEmpty()) {
      if (frameUploadOffset + upload.currentSize > FB_BYTES) {
        frameUploadErr = "Frame exceeds 259200 bytes";
      } else {
        memcpy(frameUploadBuf + frameUploadOffset, upload.buf, upload.currentSize);
        frameUploadOffset += upload.currentSize;
      }
    }
  } else if (upload.status == UPLOAD_FILE_END) {
    frameUploadInProgress = false;
  } else if (upload.status == UPLOAD_FILE_ABORTED) {
    frameUploadInProgress = false;
    frameUploadErr = "Frame upload aborted";
  }
}

void handleFrameDone() {
  frameUploadInProgress = false;
  if (!framebuffer || !frameUploadBuf) {
    webServer.send(500, "application/json", "{\"ok\":false,\"error\":\"No PSRAM framebuffer\"}");
    return;
  }
  if (!frameUploadErr.isEmpty()) {
    webServer.send(400, "application/json", String("{\"ok\":false,\"error\":\"") + frameUploadErr + "\"}");
    return;
  }
  if (frameUploadOffset != FB_BYTES) {
    webServer.send(400, "application/json",
                   String("{\"ok\":false,\"error\":\"Expected 259200 bytes, got ") + String((unsigned int)frameUploadOffset) + "\"}");
    return;
  }
  bool clearFirst = !webServer.hasArg("clear") || (webServer.arg("clear") != "0" && webServer.arg("clear") != "false");
  memcpy(framebuffer, frameUploadBuf, FB_BYTES);
  customFrameActive = true;
  pushRawFramebufferToDisplay(clearFirst);
  webServer.send(200, "application/json",
                 String("{\"ok\":true,\"bytes\":259200,\"mode\":\"custom\",\"cleared\":") + (clearFirst ? "true" : "false") + "}");
}

void handleFrameRawGet() {
  if (!framebuffer) {
    webServer.send(500, "application/json", "{\"ok\":false,\"error\":\"No framebuffer\"}");
    return;
  }
  webServer.sendHeader("Cache-Control", "no-store");
  webServer.setContentLength(FB_BYTES);
  webServer.send(200, "application/octet-stream", "");
  WiFiClient client = webServer.client();
  size_t off = 0;
  while (off < FB_BYTES && client.connected()) {
    size_t chunk = min((size_t)4096, FB_BYTES - off);
    size_t written = client.write(framebuffer + off, chunk);
    if (written == 0) break;
    off += written;
    yield();
  }
}

void setupWebRoutes() {
  webServer.on("/", HTTP_GET, handleRootPage);
  webServer.on("/health", HTTP_GET, handleHealth);
  webServer.on("/info", HTTP_GET, handleHealth);
  webServer.on("/save", HTTP_POST, handleSaveConfig);
  webServer.on("/update", HTTP_POST, handleOtaDone, handleOtaUpload);
  webServer.on("/api/refresh", HTTP_POST, []() {
    customFrameActive = false;
    pendingRefresh = true;
    webServer.send(200, "application/json", "{\"ok\":true,\"refreshQueued\":true}");
  });
  webServer.on("/api/mode", HTTP_POST, []() {
    String body = webServer.arg("plain");
    JsonDocument doc;
    if (deserializeJson(doc, body) || !doc.is<JsonObject>()) {
      webServer.send(400, "application/json", "{\"ok\":false,\"error\":\"Expected JSON {mode}\"}");
      return;
    }
    String m = String((const char *)(doc["mode"] | ""));
    m.toLowerCase();
    if (m == "dashboard") {
      customFrameActive = false;
      pendingRefresh = true;
    } else if (m == "custom") {
      customFrameActive = true;
      pendingRefresh = false;
    } else {
      webServer.send(400, "application/json", "{\"ok\":false,\"error\":\"mode must be dashboard or custom\"}");
      return;
    }
    webServer.send(200, "application/json", String("{\"ok\":true,\"mode\":\"") + (customFrameActive ? "custom" : "dashboard") + "\"}");
  });
  webServer.on("/api/message", HTTP_POST, []() {
    String body = webServer.arg("plain");
    body.trim();
    JsonDocument doc;
    if (!deserializeJson(doc, body) && doc.is<JsonObject>()) {
      if (doc["clear"] | false) {
        dash.hasNotice = false;
        dash.noticeTitle = "";
        dash.noticeBody = "";
      } else {
        dash.hasNotice = true;
        dash.noticeTitle = String((const char *)(doc["title"] | "NOTICE"));
        dash.noticeBody = String((const char *)(doc["body"] | (const char *)(doc["message"] | "")));
      }
    } else if (body.isEmpty() || body.equalsIgnoreCase("clear")) {
      dash.hasNotice = false;
    } else {
      dash.hasNotice = true;
      dash.noticeTitle = "NOTICE";
      dash.noticeBody = body;
    }
    customFrameActive = false;
    pendingRefresh = true;
    webServer.send(200, "application/json", "{\"ok\":true}");
  });
  webServer.on("/api/frame", HTTP_POST, handleFrameDone, handleFrameUpload);
  webServer.on("/api/frame.raw", HTTP_GET, handleFrameRawGet);
  webServer.on("/reboot", HTTP_POST, []() {
    webServer.send(200, "application/json", "{\"ok\":true,\"rebooting\":true}");
    delay(250);
    ESP.restart();
  });
  webServer.onNotFound([]() {
    webServer.send(404, "application/json", "{\"ok\":false,\"error\":\"Not found\"}");
  });
  webServer.begin();
}

// --- Serial CLI ---

void printStatusSerial() {
  Serial.printf("v=%s host=%s.local wifi=%s ssid=%s ip=%s rssi=%d part=%s psramFree=%u mqtt=%s ota=ready\n",
                FW_VERSION,
                cfg.hostname.c_str(),
                (WiFi.status() == WL_CONNECTED) ? "up" : "down",
                WiFi.SSID().c_str(),
                WiFi.localIP().toString().c_str(),
                WiFi.RSSI(),
                getRunningPartitionLabel().c_str(),
                (unsigned int)ESP.getFreePsram(),
                mqttClient.connected() ? "ok" : "down");
}

void processSerialLine(String line) {
  line.trim();
  if (line.isEmpty()) return;
  if (line.equalsIgnoreCase("HELP")) {
    Serial.println("Commands: HELP | STATUS | SET ssid=... | SET pass=... | SET hostname=... | SET mqtt_host=... | SET mqtt_port=... | SET cad_url=... | SET agent_url=... | REFRESH | REBOOT");
    return;
  }
  if (line.equalsIgnoreCase("STATUS")) {
    printStatusSerial();
    return;
  }
  if (line.equalsIgnoreCase("REFRESH")) {
    customFrameActive = false;
    pendingRefresh = true;
    Serial.println("OK: Refresh queued.");
    return;
  }
  if (line.equalsIgnoreCase("REBOOT")) {
    Serial.println("Rebooting...");
    delay(150);
    ESP.restart();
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
    else if (k == "cad_url") cfg.cadUrl = v;
    else if (k == "agent_url") cfg.agentUrl = v;
    else if (k == "tz") cfg.tz = v;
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

void pollButton() {
  bool cur = digitalRead(BUTTON_1);
  uint32_t now = millis();
  if (lastBtnState == HIGH && cur == LOW) {
    btnPressedAtMs = now;
    btnLongHandled = false;
  } else if (cur == LOW && !btnLongHandled && (now - btnPressedAtMs >= 1800UL)) {
    btnLongHandled = true;
    dash.hasNotice = false;
    dash.noticeTitle = "";
    dash.noticeBody = "";
    customFrameActive = false;
    pendingRefresh = true;
    Serial.println("[btn] Long press: cleared notice & queued refresh");
  } else if (lastBtnState == LOW && cur == HIGH && !btnLongHandled && (now - btnPressedAtMs >= 40UL)) {
    if (mqttClient.connected()) {
      mqttClient.publish(mqttTopic("event").c_str(), "{\"event\":\"button_short\"}");
    }
    if (!customFrameActive) {
      pendingRefresh = true;
    }
    Serial.println("[btn] Short press");
  }
  lastBtnState = cur;
}

// --- Arduino Entry Points ---

void setup() {
  Serial.begin(115200);
  delay(400);
  Serial.printf("\n=== Pocket Cloud LILYGO T5 4.7 S3 v%s (part=%s) ===\n",
                FW_VERSION, getRunningPartitionLabel().c_str());

  pinMode(BUTTON_1, INPUT_PULLUP);
  framebuffer = (uint8_t *)ps_calloc(sizeof(uint8_t), FB_BYTES);
  frameUploadBuf = (uint8_t *)ps_calloc(sizeof(uint8_t), FB_BYTES);
  if (!framebuffer || !frameUploadBuf) {
    Serial.println("[epd] FATAL: PSRAM framebuffer allocation failed!");
  } else {
    memset(framebuffer, 0xFF, FB_BYTES);
    memset(frameUploadBuf, 0xFF, FB_BYTES);
  }

  epd_init();
  loadConfig();
  connectWifi();
  setupWebRoutes();
  Serial.println("Type HELP for Serial CLI.");
}

void loop() {
  pollSerialCommands();
  pollButton();
  webServer.handleClient();
  if (arduinoOtaStarted) ArduinoOTA.handle();

  uint32_t now = millis();
  if (!otaMarkedValid && now > 10000UL) {
    esp_ota_mark_app_valid_cancel_rollback();
    otaMarkedValid = true;
    Serial.println("[ota] App marked valid (rollback cancelled)");
  }

  if (otaUploadInProgress || frameUploadInProgress) {
    delay(2);
    return;
  }

  if (WiFi.status() != WL_CONNECTED && !cfg.ssid.isEmpty()) {
    if (now - lastWifiRetryMs >= 15000UL) {
      lastWifiRetryMs = now;
      Serial.println("[wifi] Retrying STA connection...");
      WiFi.disconnect(false);
      if (cfg.pass.isEmpty()) WiFi.begin(cfg.ssid.c_str());
      else WiFi.begin(cfg.ssid.c_str(), cfg.pass.c_str());
    }
  } else if (WiFi.status() == WL_CONNECTED) {
    startMdnsAndArduinoOta();
    ensureMqttConnected();
    if (mqttClient.connected()) {
      mqttClient.loop();
      if (now - lastMqttHeartbeatMs >= 30000UL) {
        lastMqttHeartbeatMs = now;
        publishMqttStatus();
      }
    }
  }

  uint32_t refreshPeriod = dash.isPrinting ? 30000UL : 60000UL;
  if (!customFrameActive && (pendingRefresh || lastRefreshMs == 0 || (now - lastRefreshMs >= refreshPeriod))) {
    pendingRefresh = false;
    lastRefreshMs = now;
    pollClusterTelemetry();
    renderDashboardToDisplay();
  }

  delay(10);
}
