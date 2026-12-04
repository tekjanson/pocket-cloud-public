#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClient.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <Update.h>
#include <driver/i2s_pdm.h>
#include <driver/i2s_std.h>
#include <Adafruit_NeoPixel.h>
#include <math.h>

// --- M5Stack ATOM Echo Hardware Pins ---
static const int PIN_BUTTON       = 39;
static const int PIN_LED          = 27;
static const int I2S_MIC_CLK      = 33;
static const int I2S_MIC_DATA     = 23;
static const int I2S_SPK_BCK      = 19;
static const int I2S_SPK_WS       = 33;
static const int I2S_SPK_DATA     = 22;

static const int SAMPLE_RATE      = 16000;
static const uint32_t MIN_REC_MS  = 350;
static const uint32_t MAX_REC_MS  = 45000;
static const char *FW_VERSION     = "1.1";

static const char *DEFAULT_SSID   = "";
static const char *DEFAULT_URL    = "http://pocket-cloud.local:8080";
static const char *AP_SSID        = "AtomEcho-Setup";

Adafruit_NeoPixel led(1, PIN_LED, NEO_GRB + NEO_KHZ800);
Preferences prefs;
WebServer webServer(80);
DNSServer dnsServer;

struct Config {
  String ssid;
  String pass;
  String url;
  String token;
  int gain;
};

Config cfg;
bool apMode = false;
String lastStatusMsg = "Ready";
String lastTranscript = "";
String serialBuf = "";
double lastMicRms = 0.0;
int32_t lastMicPeak = 0;
String lastMicSlot = "auto";

void setLed(uint8_t r, uint8_t g, uint8_t b, uint8_t brightness = 48) {
  led.setBrightness(brightness);
  led.setPixelColor(0, led.Color(r, g, b));
  led.show();
}

void playTone(int freqHz, int durationMs, float amp = 0.25f) {
  i2s_chan_handle_t txHandle = nullptr;
  i2s_chan_config_t chanCfg = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
  chanCfg.auto_clear = true;
  if (i2s_new_channel(&chanCfg, &txHandle, nullptr) != ESP_OK || !txHandle) return;

  i2s_std_config_t stdCfg = {
    .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG((uint32_t)SAMPLE_RATE),
    .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO),
    .gpio_cfg = {
      .mclk = I2S_GPIO_UNUSED,
      .bclk = (gpio_num_t)I2S_SPK_BCK,
      .ws = (gpio_num_t)I2S_SPK_WS,
      .dout = (gpio_num_t)I2S_SPK_DATA,
      .din = I2S_GPIO_UNUSED,
      .invert_flags = { .mclk_inv = false, .bclk_inv = false, .ws_inv = false }
    }
  };
  stdCfg.slot_cfg.slot_mask = I2S_STD_SLOT_BOTH;

  if (i2s_channel_init_std_mode(txHandle, &stdCfg) != ESP_OK ||
      i2s_channel_enable(txHandle) != ESP_OK) {
    i2s_del_channel(txHandle);
    return;
  }

  const int totalSamples = (SAMPLE_RATE * durationMs) / 1000;
  int16_t buf[256];
  int idx = 0;
  while (idx < totalSamples) {
    int count = min(256, totalSamples - idx);
    for (int i = 0; i < count; i++) {
      float t = (float)(idx + i) / (float)SAMPLE_RATE;
      float env = 1.0f;
      if (idx + i < 160) env = (float)(idx + i) / 160.0f;
      else if (totalSamples - (idx + i) < 160) env = (float)(totalSamples - (idx + i)) / 160.0f;
      float s = sinf(2.0f * 3.1415926f * (float)freqHz * t) * 32767.0f * amp * env;
      buf[i] = (int16_t)s;
    }
    size_t written = 0;
    i2s_channel_write(txHandle, buf, count * sizeof(int16_t), &written, portMAX_DELAY);
    idx += count;
  }
  delay(25);
  i2s_channel_disable(txHandle);
  i2s_del_channel(txHandle);
}

void playChimeReady() {
  playTone(660, 70, 0.22f);
  playTone(880, 90, 0.22f);
}

void playChimeStart() {
  playTone(740, 55, 0.20f);
}

void playChimeSuccess() {
  playTone(880, 65, 0.22f);
  playTone(1175, 110, 0.24f);
}

void playChimeError() {
  playTone(300, 140, 0.28f);
  playTone(220, 180, 0.28f);
}

void loadConfig() {
  prefs.begin("whisperflow", true);
  cfg.ssid  = prefs.getString("ssid", DEFAULT_SSID);
  cfg.pass  = prefs.getString("pass", "");
  cfg.url   = prefs.getString("url", DEFAULT_URL);
  cfg.token = prefs.getString("token", "");
  cfg.gain  = prefs.getInt("gain", 6);
  prefs.end();
  if (cfg.gain < 1 || cfg.gain > 12) cfg.gain = 6;
}

void saveConfig() {
  prefs.begin("whisperflow", false);
  prefs.putString("ssid", cfg.ssid);
  prefs.putString("pass", cfg.pass);
  prefs.putString("url", cfg.url);
  prefs.putString("token", cfg.token);
  prefs.putInt("gain", cfg.gain);
  prefs.end();
}

String htmlEscape(const String &in) {
  String out = in;
  out.replace("&", "&amp;");
  out.replace("<", "&lt;");
  out.replace(">", "&gt;");
  out.replace("\"", "&quot;");
  return out;
}

i2s_chan_handle_t initPdmMicStereo() {
  i2s_chan_handle_t rxHandle = nullptr;
  i2s_chan_config_t chanCfg = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
  chanCfg.dma_desc_num = 6;
  chanCfg.dma_frame_num = 256;
  if (i2s_new_channel(&chanCfg, nullptr, &rxHandle) != ESP_OK || !rxHandle) {
    return nullptr;
  }

  i2s_pdm_rx_config_t pdmCfg = {
    .clk_cfg = I2S_PDM_RX_CLK_DEFAULT_CONFIG((uint32_t)SAMPLE_RATE),
    .slot_cfg = I2S_PDM_RX_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
    .gpio_cfg = {
      .clk = (gpio_num_t)I2S_MIC_CLK,
      .din = (gpio_num_t)I2S_MIC_DATA,
      .invert_flags = { .clk_inv = false }
    }
  };
  pdmCfg.slot_cfg.slot_mask = I2S_PDM_SLOT_BOTH;

  if (i2s_channel_init_pdm_rx_mode(rxHandle, &pdmCfg) != ESP_OK ||
      i2s_channel_enable(rxHandle) != ESP_OK) {
    i2s_del_channel(rxHandle);
    return nullptr;
  }
  return rxHandle;
}

void closePdmMic(i2s_chan_handle_t rxHandle) {
  if (!rxHandle) return;
  i2s_channel_disable(rxHandle);
  i2s_del_channel(rxHandle);
}

void measureStereoSlotEnergy(const int16_t *stereo, int frames, double &rmsL, int32_t &peakL, double &rmsR, int32_t &peakR) {
  double sumL = 0.0, sumR = 0.0;
  for (int i = 0; i < frames; i++) {
    sumL += stereo[i * 2];
    sumR += stereo[i * 2 + 1];
  }
  double meanL = frames > 0 ? sumL / frames : 0.0;
  double meanR = frames > 0 ? sumR / frames : 0.0;
  double sqL = 0.0, sqR = 0.0;
  peakL = 0;
  peakR = 0;
  for (int i = 0; i < frames; i++) {
    int32_t l = (int32_t)llround(stereo[i * 2] - meanL);
    int32_t r = (int32_t)llround(stereo[i * 2 + 1] - meanR);
    int32_t al = l < 0 ? -l : l;
    int32_t ar = r < 0 ? -r : r;
    if (al > peakL) peakL = al;
    if (ar > peakR) peakR = ar;
    sqL += (double)l * (double)l;
    sqR += (double)r * (double)r;
  }
  rmsL = frames > 0 ? sqrt(sqL / frames) : 0.0;
  rmsR = frames > 0 ? sqrt(sqR / frames) : 0.0;
}

void handleDiagMic() {
  i2s_chan_handle_t rx = initPdmMicStereo();
  if (!rx) {
    webServer.send(500, "application/json", "{\"ok\":false,\"error\":\"i2s_pdm_init_failed\"}");
    return;
  }
  const int settleReads = 4;
  int16_t buf[512];
  size_t bytesRead = 0;
  for (int i = 0; i < settleReads; i++) {
    i2s_channel_read(rx, buf, sizeof(buf), &bytesRead, 200);
  }

  static int16_t stereoCap[256 * 2];
  double accSqL = 0.0, accSqR = 0.0;
  int32_t maxPeakL = 0, maxPeakR = 0;
  int totalFrames = 0;
  for (int c = 0; c < 32; c++) {
    bytesRead = 0;
    if (i2s_channel_read(rx, stereoCap, sizeof(stereoCap), &bytesRead, 250) == ESP_OK && bytesRead >= 4) {
      int frames = (int)(bytesRead / (2 * sizeof(int16_t)));
      double rL = 0, rR = 0;
      int32_t pL = 0, pR = 0;
      measureStereoSlotEnergy(stereoCap, frames, rL, pL, rR, pR);
      accSqL += rL * rL * frames;
      accSqR += rR * rR * frames;
      if (pL > maxPeakL) maxPeakL = pL;
      if (pR > maxPeakR) maxPeakR = pR;
      totalFrames += frames;
    }
  }
  closePdmMic(rx);

  double leftRms = totalFrames > 0 ? sqrt(accSqL / totalFrames) : 0.0;
  double rightRms = totalFrames > 0 ? sqrt(accSqR / totalFrames) : 0.0;
  const char *slot = (rightRms > leftRms) ? "right" : "left";

  String json = "{";
  json += "\"ok\":true,";
  json += "\"version\":\"" + String(FW_VERSION) + "\",";
  json += "\"frames\":" + String(totalFrames) + ",";
  json += "\"leftRms\":" + String(leftRms, 1) + ",";
  json += "\"leftPeak\":" + String(maxPeakL) + ",";
  json += "\"rightRms\":" + String(rightRms, 1) + ",";
  json += "\"rightPeak\":" + String(maxPeakR) + ",";
  json += "\"activeSlot\":\"" + String(slot) + "\",";
  json += "\"gain\":" + String(cfg.gain);
  json += "}";
  webServer.send(200, "application/json", json);
}

void handlePortalPage() {
  String modeLabel = apMode ? "Setup AP (192.168.4.1)" : ("LAN Connected (" + WiFi.localIP().toString() + ")");
  String html =
    "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
    "<title>Atom Echo · Whisper Flow</title>"
    "<style>body{font-family:system-ui,sans-serif;background:#050811;color:#eef3ff;margin:0;padding:18px}"
    ".card{max-width:460px;margin:0 auto;background:#0e1526;border:1px solid #24324d;border-radius:16px;padding:18px}"
    "h2{margin:0 0 6px;font-size:18px}label{display:block;font-size:12px;color:#93a7cb;margin:12px 0 4px}"
    "input{width:100%;box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid #2a3a59;background:#070c17;color:#fff;font-size:14px}"
    "button{margin-top:16px;width:100%;padding:12px;border:0;border-radius:10px;background:#f59e0b;color:#1a1002;font-weight:700;font-size:15px;cursor:pointer}"
    ".meta{font-size:12px;color:#7dd3fc;margin-bottom:10px}</style></head><body><div class='card'>"
    "<h2>🎙️ ATOM Echo Whisper Flow v" + String(FW_VERSION) + "</h2>"
    "<div class='meta'>" + modeLabel + " · " + htmlEscape(lastStatusMsg) + " (RMS " + String(lastMicRms, 0) + ", slot=" + htmlEscape(lastMicSlot) + ")</div>"
    "<form method='POST' action='/save'>"
    "<label>Wi-Fi SSID</label><input name='ssid' value='" + htmlEscape(cfg.ssid) + "' required>"
    "<label>Wi-Fi Password</label><input type='password' name='pass' placeholder='" + String(cfg.pass.length() ? "•••• (saved, leave blank to keep)" : "Wi-Fi password") + "' value=''>"
    "<label>Pocket Cloud URL</label><input name='url' value='" + htmlEscape(cfg.url) + "' placeholder='http://pocket-cloud.local:8080' required>"
    "<label>Cluster Bearer Token (optional)</label><input type='password' name='token' value='' placeholder='" + String(cfg.token.length() ? "•••• (saved, leave blank to keep)" : "CLUSTER_TOKEN") + "'>"
    "<label>Mic Gain (1-12)</label><input name='gain' type='number' min='1' max='12' value='" + String(cfg.gain) + "'>"
    "<button type='submit'>Save &amp; Reboot</button></form>"
    "</div></body></html>";
  webServer.send(200, "text/html", html);
}

void handlePortalSave() {
  if (webServer.hasArg("ssid")) cfg.ssid = webServer.arg("ssid");
  if (webServer.hasArg("pass") && webServer.arg("pass").length() > 0) cfg.pass = webServer.arg("pass");
  if (webServer.hasArg("url")) cfg.url = webServer.arg("url");
  if (webServer.hasArg("token") && webServer.arg("token").length() > 0) cfg.token = webServer.arg("token");
  if (webServer.hasArg("gain")) {
    int g = webServer.arg("gain").toInt();
    if (g >= 1 && g <= 12) cfg.gain = g;
  }
  cfg.url.trim();
  while (cfg.url.endsWith("/")) cfg.url.remove(cfg.url.length() - 1);
  saveConfig();
  webServer.send(200, "text/html", "<html><body style='background:#050811;color:#fff;font-family:sans-serif;padding:24px'><h3>Saved! Rebooting ATOM Echo...</h3></body></html>");
  delay(600);
  ESP.restart();
}

void setupWebRoutes() {
  const char *headerKeys[] = { "X-Cluster-Token", "Authorization" };
  webServer.collectHeaders(headerKeys, 2);
  auto isOtaAuthorized = []() -> bool {
    if (cfg.token.isEmpty()) return true;
    String tok = webServer.header("X-Cluster-Token");
    if (tok == cfg.token) return true;
    String auth = webServer.header("Authorization");
    if (auth.startsWith("Bearer ") && auth.substring(7) == cfg.token) return true;
    return false;
  };
  webServer.on("/", HTTP_GET, handlePortalPage);
  webServer.on("/save", HTTP_POST, handlePortalSave);
  webServer.on("/diag/mic", HTTP_GET, handleDiagMic);
  webServer.on("/health", HTTP_GET, []() {
    String j = "{\"ok\":true,\"device\":\"atom-echo-whisper\",\"version\":\"" + String(FW_VERSION) +
               "\",\"ip\":\"" + WiFi.localIP().toString() +
               "\",\"status\":\"" + lastStatusMsg +
               "\",\"lastMicRms\":" + String(lastMicRms, 1) +
               ",\"lastMicPeak\":" + String(lastMicPeak) +
               ",\"lastMicSlot\":\"" + lastMicSlot + "\"}";
    webServer.send(200, "application/json", j);
  });
  webServer.on("/update", HTTP_POST, [isOtaAuthorized]() {
    if (!isOtaAuthorized()) {
      webServer.send(401, "text/plain", "Unauthorized OTA");
      return;
    }
    bool ok = !Update.hasError();
    webServer.sendHeader("Connection", "close");
    webServer.send(ok ? 200 : 500, "text/plain", ok ? "OK" : "FAIL");
    if (ok) {
      delay(400);
      ESP.restart();
    }
  }, [isOtaAuthorized]() {
    if (!isOtaAuthorized()) return;
    HTTPUpload &upload = webServer.upload();
    if (upload.status == UPLOAD_FILE_START) {
      Serial.printf("[OTA] Start: %s\n", upload.filename.c_str());
      setLed(0, 180, 255, 60);
      Update.begin(UPDATE_SIZE_UNKNOWN);
    } else if (upload.status == UPLOAD_FILE_WRITE) {
      Update.write(upload.buf, upload.currentSize);
    } else if (upload.status == UPLOAD_FILE_END) {
      if (Update.end(true)) {
        Serial.printf("[OTA] Success: %u bytes\n", upload.totalSize);
      } else {
        Update.printError(Serial);
      }
    }
  });
  webServer.onNotFound([]() {
    if (apMode) {
      webServer.sendHeader("Location", "http://192.168.4.1/", true);
      webServer.send(302, "text/plain", "");
    } else {
      webServer.send(404, "text/plain", "Not found");
    }
  });
  webServer.begin();
}

void startCaptivePortal() {
  apMode = true;
  lastStatusMsg = "Setup AP: " + String(AP_SSID);
  WiFi.mode(WIFI_AP);
  WiFi.softAP(AP_SSID);
  delay(100);
  dnsServer.start(53, "*", WiFi.softAPIP());
  setupWebRoutes();
  setLed(255, 160, 0, 50);
  Serial.printf("[portal] Connect to Wi-Fi '%s' and open http://%s/\n", AP_SSID, WiFi.softAPIP().toString().c_str());
}

bool connectWifi() {
  if (cfg.ssid.isEmpty() || cfg.pass.isEmpty()) {
    Serial.println("[wifi] No Wi-Fi password configured yet.");
    return false;
  }
  apMode = false;
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(cfg.ssid.c_str(), cfg.pass.c_str());
  Serial.printf("[wifi] Connecting to '%s'", cfg.ssid.c_str());
  uint32_t startMs = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startMs < 15000) {
    setLed(0, 120, 255, ((millis() / 200) % 2) ? 55 : 15);
    delay(200);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("[wifi] Connected! IP=%s\n", WiFi.localIP().toString().c_str());
    lastStatusMsg = "Online: " + WiFi.localIP().toString();
    setupWebRoutes();
    playChimeReady();
    setLed(0, 80, 180, 24);
    return true;
  }
  Serial.println("[wifi] Connection failed.");
  return false;
}

bool parseEndpoint(const String &rawUrl, String &host, uint16_t &port, String &basePath) {
  String u = rawUrl;
  u.trim();
  if (u.startsWith("http://")) u.remove(0, 7);
  else if (u.startsWith("https://")) return false;
  int slash = u.indexOf('/');
  String hostPort = slash >= 0 ? u.substring(0, slash) : u;
  basePath = slash >= 0 ? u.substring(slash) : "";
  while (basePath.endsWith("/")) basePath.remove(basePath.length() - 1);
  int colon = hostPort.indexOf(':');
  if (colon >= 0) {
    host = hostPort.substring(0, colon);
    port = (uint16_t)hostPort.substring(colon + 1).toInt();
    if (port == 0) port = 80;
  } else {
    host = hostPort;
    port = 80;
  }
  return host.length() > 0;
}

void writeHttpChunk(WiFiClient &client, const uint8_t *data, size_t len) {
  if (!len) return;
  char hdr[16];
  int hlen = snprintf(hdr, sizeof(hdr), "%x\r\n", (unsigned int)len);
  client.write((const uint8_t *)hdr, hlen);
  client.write(data, len);
  client.write((const uint8_t *)"\r\n", 2);
}

void handlePushToTalk() {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("[whisper] Cannot stream: Wi-Fi not connected");
    setLed(255, 40, 0, 55);
    playChimeError();
    setLed(255, 160, 0, 50);
    return;
  }

  String host, basePath;
  uint16_t port = 8080;
  if (!parseEndpoint(cfg.url, host, port, basePath)) {
    Serial.printf("[whisper] Invalid URL (use http://host:port): %s\n", cfg.url.c_str());
    setLed(255, 0, 0, 60);
    playChimeError();
    setLed(0, 80, 180, 24);
    return;
  }

  playChimeStart();
  setLed(255, 50, 0, 70);

  WiFiClient client;
  client.setNoDelay(true);
  if (!client.connect(host.c_str(), port, 5000)) {
    Serial.printf("[whisper] TCP connect failed to %s:%u\n", host.c_str(), port);
    setLed(255, 0, 0, 60);
    playChimeError();
    setLed(0, 80, 180, 24);
    return;
  }

  String reqPath = basePath + "/api/agy/whisper?device=atom-echo&rate=" + String(SAMPLE_RATE);
  client.printf("POST %s HTTP/1.1\r\n", reqPath.c_str());
  client.printf("Host: %s:%u\r\n", host.c_str(), port);
  client.print("Content-Type: audio/pcm\r\n");
  client.print("Transfer-Encoding: chunked\r\n");
  client.print("Connection: close\r\n");
  if (cfg.token.length() > 0) {
    client.printf("Authorization: Bearer %s\r\n", cfg.token.c_str());
  }
  client.print("\r\n");

  i2s_chan_handle_t rx = initPdmMicStereo();
  if (!rx) {
    Serial.println("[whisper] Failed to initialize ESP-IDF5 PDM microphone");
    client.stop();
    setLed(255, 0, 0, 60);
    playChimeError();
    setLed(0, 80, 180, 24);
    return;
  }

  static int16_t stereo[512];
  static int16_t mono[256];
  size_t bytesRead = 0;

  for (int k = 0; k < 4; k++) {
    i2s_channel_read(rx, stereo, sizeof(stereo), &bytesRead, 200);
  }

  bool useRight = false;
  bytesRead = 0;
  if (i2s_channel_read(rx, stereo, sizeof(stereo), &bytesRead, 200) == ESP_OK && bytesRead >= 4) {
    int frames = (int)(bytesRead / (2 * sizeof(int16_t)));
    double rmsL = 0, rmsR = 0;
    int32_t peakL = 0, peakR = 0;
    measureStereoSlotEnergy(stereo, frames, rmsL, peakL, rmsR, peakR);
    useRight = (rmsR > rmsL);
    lastMicSlot = useRight ? "right" : "left";
    Serial.printf("[mic] slot probe: L(rms=%.1f peak=%ld) R(rms=%.1f peak=%ld) -> %s\n",
                  rmsL, (long)peakL, rmsR, (long)peakR, lastMicSlot.c_str());
  }

  uint32_t recStart = millis();
  size_t totalBytes = 0;
  double hpPrevX = 0.0;
  double hpPrevY = 0.0;
  double accSq = 0.0;
  int32_t maxPeak = 0;
  size_t totalSamples = 0;

  while ((digitalRead(PIN_BUTTON) == LOW || (millis() - recStart < MIN_REC_MS)) &&
         (millis() - recStart < MAX_REC_MS) &&
         client.connected()) {
    bytesRead = 0;
    if (i2s_channel_read(rx, stereo, sizeof(stereo), &bytesRead, 200) == ESP_OK && bytesRead >= 4) {
      int frames = (int)(bytesRead / (2 * sizeof(int16_t)));
      for (int i = 0; i < frames; i++) {
        double x = (double)stereo[i * 2 + (useRight ? 1 : 0)];
        double y = x - hpPrevX + 0.995 * hpPrevY;
        hpPrevX = x;
        hpPrevY = y;
        long scaled = lround(y * (double)cfg.gain);
        if (scaled > 32767) scaled = 32767;
        else if (scaled < -32768) scaled = -32768;
        int16_t s = (int16_t)scaled;
        mono[i] = s;
        int32_t absS = s < 0 ? -s : s;
        if (absS > maxPeak) maxPeak = absS;
        accSq += (double)s * (double)s;
      }
      size_t outBytes = (size_t)frames * sizeof(int16_t);
      writeHttpChunk(client, (const uint8_t *)mono, outBytes);
      totalBytes += outBytes;
      totalSamples += (size_t)frames;
    }
  }

  closePdmMic(rx);
  lastMicRms = totalSamples > 0 ? sqrt(accSq / (double)totalSamples) : 0.0;
  lastMicPeak = maxPeak;

  client.print("0\r\n\r\n");
  setLed(160, 40, 255, 60);

  Serial.printf("[whisper] Streamed %u bytes (%lu ms, slot=%s, rms=%.1f, peak=%ld), waiting for AGY...\n",
                (unsigned int)totalBytes, (unsigned long)(millis() - recStart),
                lastMicSlot.c_str(), lastMicRms, (long)lastMicPeak);

  uint32_t respStart = millis();
  while (!client.available() && client.connected() && millis() - respStart < 30000) {
    delay(15);
  }

  String statusLine = client.readStringUntil('\n');
  statusLine.trim();
  int httpCode = 0;
  int sp1 = statusLine.indexOf(' ');
  if (sp1 > 0) httpCode = statusLine.substring(sp1 + 1).toInt();

  while (client.connected() || client.available()) {
    String h = client.readStringUntil('\n');
    h.trim();
    if (h.length() == 0) break;
  }

  String respBody = "";
  while (client.connected() || client.available()) {
    if (client.available()) {
      respBody += (char)client.read();
    } else {
      delay(5);
    }
  }
  client.stop();

  Serial.printf("[whisper] HTTP %d -> %s\n", httpCode, respBody.c_str());
  if (httpCode >= 200 && httpCode < 300) {
    lastStatusMsg = "Sent to AGY";
    lastTranscript = respBody;
    setLed(0, 255, 90, 75);
    playChimeSuccess();
    delay(450);
  } else {
    lastStatusMsg = "HTTP " + String(httpCode);
    setLed(255, 0, 0, 75);
    playChimeError();
    delay(350);
  }
  setLed(0, 80, 180, 24);
}

void processSerialLine(String line) {
  line.trim();
  if (!line.length()) return;
  if (line.equalsIgnoreCase("HELP")) {
    Serial.println("Commands: STATUS | SET ssid=... | SET pass=... | SET url=... | SET token=... | SET gain=... | SAVE | PORTAL | REBOOT");
    return;
  }
  if (line.equalsIgnoreCase("STATUS")) {
    Serial.printf("v=%s ssid=%s url=%s token=%s gain=%d ip=%s mode=%s lastRms=%.1f slot=%s\n",
                  FW_VERSION, cfg.ssid.c_str(), cfg.url.c_str(),
                  cfg.token.length() ? "(set)" : "(empty)", cfg.gain,
                  WiFi.localIP().toString().c_str(), apMode ? "AP" : "STA",
                  lastMicRms, lastMicSlot.c_str());
    return;
  }
  if (line.equalsIgnoreCase("SAVE")) {
    saveConfig();
    Serial.println("Saved to NVS.");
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
    if (eq <= 0) { Serial.println("ERR: expected SET key=value"); return; }
    String k = kv.substring(0, eq); k.trim(); k.toLowerCase();
    String v = kv.substring(eq + 1); v.trim();
    if (k == "ssid") cfg.ssid = v;
    else if (k == "pass") cfg.pass = v;
    else if (k == "url") cfg.url = v;
    else if (k == "token") cfg.token = v;
    else if (k == "gain") cfg.gain = constrain(v.toInt(), 1, 12);
    else { Serial.println("ERR: unknown key"); return; }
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

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.printf("\n=== M5Stack ATOM Echo · Pocket Cloud Whisper Flow v%s ===\n", FW_VERSION);

  pinMode(PIN_BUTTON, INPUT);
  led.begin();
  setLed(0, 60, 180, 32);

  loadConfig();

  if (digitalRead(PIN_BUTTON) == LOW) {
    uint32_t t0 = millis();
    while (digitalRead(PIN_BUTTON) == LOW && millis() - t0 < 3000) {
      delay(50);
    }
    if (millis() - t0 >= 3000) {
      startCaptivePortal();
      return;
    }
  }

  if (!connectWifi()) {
    startCaptivePortal();
  }
}

void loop() {
  pollSerialCommands();
  if (apMode) {
    dnsServer.processNextRequest();
  }
  webServer.handleClient();

  if (!apMode && digitalRead(PIN_BUTTON) == LOW) {
    delay(40);
    if (digitalRead(PIN_BUTTON) == LOW) {
      handlePushToTalk();
      while (digitalRead(PIN_BUTTON) == LOW) {
        delay(20);
      }
    }
  }
  delay(10);
}
