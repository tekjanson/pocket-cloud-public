#pragma once

#include "bridge_common.h"
#include "ble_shutter.h"
#include <DNSServer.h>
#include <WiFiClientSecure.h>
#include <WiFiUdp.h>

static BridgeConfig cfg;
static WebServer webServer(80);
static WiFiUDP udpRelay;
static DNSServer dnsServer;
static LocalOtaState selfOta;

static bool setupApActive = false;
static uint32_t setupApLastRetryMs = 0;
static constexpr const char *SETUP_AP_SSID = "PocketCloud-Echo-Setup";

static bool mdnsStarted = false;
static bool scoutLinked = false;
static uint32_t scoutLastSeenMs = 0;
static String scoutLastSummary = "{}";
static uint32_t lastPingMs = 0;
static uint32_t estopLedUntilMs = 0;
static bool uartBusy = false;
static uint8_t uartFailStreak = 0;
static uint32_t lastBaudNegotiateMs = 0;
static constexpr size_t PROXY_JPEG_CAP = 81920;

struct PushConfig {
  bool enabled = false;
  String url = "";
  String token = "";
  uint32_t intervalMs = 3000;
  String sourceType = "sjcam-camera";
  String sourceLabel = "sjcam-c300";
};
static PushConfig pushCfg;
static uint32_t pushOkCount = 0;
static uint32_t pushFailCount = 0;
static uint32_t pushConsecFail = 0;
static int pushLastStatus = 0;
static uint32_t pushLastBytes = 0;
static uint32_t pushLastMs = 0;
static uint32_t pushLastOkMs = 0;
static uint32_t pushLastAttemptMs = 0;
static String pushLastError = "";
static uint32_t pushLedUntilMs = 0;
static bool pushLedOk = false;

static WiFiClientSecure *persistTls = nullptr;
static WiFiClient *persistHttp = nullptr;
static String persistHost = "";
static uint16_t persistPort = 0;
static bool persistHttps = false;
static uint32_t persistLastOkMs = 0;
static uint32_t lastHandledBtnSeq = 0;
static bool btnSeqInitialized = false;
static bool localBtnCapturePending = false;
static uint32_t captureCount = 0;

static void closePersistUploadClient() {
  if (persistTls) {
    persistTls->stop();
    delete persistTls;
    persistTls = nullptr;
  }
  if (persistHttp) {
    persistHttp->stop();
    delete persistHttp;
    persistHttp = nullptr;
  }
  persistHost = "";
  persistPort = 0;
  persistLastOkMs = 0;
}

static void loadPushConfig() {
  pushCfg.enabled = loadBridgeBool("push_en", false);
  pushCfg.url = loadBridgeValue("push_url", "");
  pushCfg.token = loadBridgeValue("push_tok", "");
  pushCfg.intervalMs = loadBridgeUInt("push_ms", 250);
  if (pushCfg.intervalMs < 150) pushCfg.intervalMs = 150;
  if (pushCfg.intervalMs > 30000) pushCfg.intervalMs = 30000;
  pushCfg.sourceType = loadBridgeValue("push_src", "sjcam-camera");
  if (pushCfg.sourceType.isEmpty()) pushCfg.sourceType = "sjcam-camera";
  pushCfg.sourceLabel = loadBridgeValue("push_lbl", "sjcam-c300");
  if (pushCfg.sourceLabel.isEmpty()) pushCfg.sourceLabel = "sjcam-c300";
}
static const uint32_t BAUD_LADDER[] = { 1000000, 460800 };
static uint8_t baudLadderIdx = 0;
static uint8_t fastFrameFailCount = 0;
static bool manualBaudPinned = false;

struct ScoutUartOtaState {
  bool active = false;
  bool hadData = false;
  uint32_t totalBytes = 0;
  uint32_t nextReportBytes = 65536;
  String error;
};
static ScoutUartOtaState scoutOta;

static bool scoutRpc(const String &cmdLine, String &outResp, uint32_t timeoutMs = 4000) {
  uartBusy = true;
  while (Serial2.available()) Serial2.read();
  Serial2.print(cmdLine);
  if (!cmdLine.endsWith("\n")) Serial2.print('\n');
  Serial2.flush();

  outResp = "";
  uint32_t t0 = millis();
  while ((millis() - t0) < timeoutMs) {
    feedBridgeWatchdog();
    while (Serial2.available()) {
      char c = (char)Serial2.read();
      if (c == '\r') continue;
      if (c == '\n') {
        outResp.trim();
        if (!outResp.isEmpty()) {
          if (outResp[0] != '{') {
            uartBusy = false;
            return false;
          }
          scoutLinked = true;
          scoutLastSeenMs = millis();
          uartBusy = false;
          return true;
        }
      } else if (outResp.length() < 4096) {
        outResp += c;
      }
    }
    yield();
    delay(1);
  }
  uartBusy = false;
  return false;
}

static bool negotiateScoutBaud(uint32_t targetBaud) {
  if (!scoutLinked || selfOta.active || scoutOta.active || uartBusy) return false;
  String resp;
  String cmd = "{\"c\":\"set_baud\",\"baud\":" + String(targetBaud) + "}";
  if (!scoutRpc(cmd, resp, 600) || resp.indexOf("\"ok\":true") < 0) return false;
  delay(15);
  setBridgeUartBaud(targetBaud);
  while (Serial2.available()) Serial2.read();
  if (scoutRpc("{\"c\":\"ping\"}", resp, 350)) {
    scoutLastSummary = resp;
    uartFailStreak = 0;
    return true;
  }
  setBridgeUartBaud(UART_BAUD);
  return false;
}

static void dropToSafeBootBaud() {
  if (currentUartBaud == UART_BAUD) return;
  String resp;
  scoutRpc("{\"c\":\"set_baud\",\"baud\":460800}", resp, 600);
  delay(15);
  setBridgeUartBaud(UART_BAUD);
  delay(20);
  while (Serial2.available()) Serial2.read();
  uartFailStreak = 0;
}

static String htmlEscape(const String &s) {
  String out;
  out.reserve(s.length() + 8);
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '&') out += "&amp;";
    else if (c == '<') out += "&lt;";
    else if (c == '>') out += "&gt;";
    else if (c == '"') out += "&quot;";
    else if (c == '\'') out += "&#39;";
    else out += c;
  }
  return out;
}

static void startSetupAp() {
  if (setupApActive) return;
  closePersistUploadClient();
  WiFi.disconnect(false, false);
  WiFi.mode(WIFI_AP_STA);
  IPAddress apIp(192, 168, 4, 1);
  IPAddress apMask(255, 255, 255, 0);
  WiFi.softAPConfig(apIp, apIp, apMask);
  WiFi.softAP(SETUP_AP_SSID);
  dnsServer.setErrorReplyCode(DNSReplyCode::NoError);
  dnsServer.start(53, "*", apIp);
  setupApActive = true;
  setupApLastRetryMs = millis();
  markAppValidOnce();
  Serial.printf("[ap] Setup AP active: SSID=%s IP=192.168.4.1\n", SETUP_AP_SSID);
}

static void stopSetupAp() {
  if (!setupApActive) return;
  dnsServer.stop();
  WiFi.softAPdisconnect(true);
  WiFi.mode(WIFI_STA);
  setupApActive = false;
  Serial.println("[ap] Setup AP stopped; STA active");
}

static String buildProxyHealthJson() {
  String j = "{";
  j += "\"ok\":true";
  j += ",\"role\":\"proxy\"";
  j += ",\"fw\":\"" + String(FW_VERSION) + "\"";
  j += ",\"hostname\":\"" + jsonEscape(cfg.hostname) + "\"";
  j += ",\"ip\":\"" + WiFi.localIP().toString() + "\"";
  j += ",\"activeSsid\":\"" + jsonEscape(WiFi.status() == WL_CONNECTED ? WiFi.SSID() : String("")) + "\"";
  j += ",\"ssid2Configured\":" + String(cfg.ssid2.isEmpty() ? "false" : "true");
  j += ",\"setupAp\":" + String(setupApActive ? "true" : "false");
  j += ",\"setupApSsid\":\"" + String(SETUP_AP_SSID) + "\"";
  j += ",\"setupApIp\":\"192.168.4.1\"";
  j += ",\"primarySsid\":\"" + jsonEscape(cfg.ssid) + "\"";
  j += ",\"secondarySsid\":\"" + jsonEscape(cfg.ssid2) + "\"";
  j += ",\"wifiPref\":\"" + jsonEscape(cfg.wifiPref) + "\"";
  j += ",\"jpegCap\":" + String(PROXY_JPEG_CAP);
  j += ",\"mac\":\"" + WiFi.macAddress() + "\"";
  j += ",\"rssi\":" + String(WiFi.status() == WL_CONNECTED ? WiFi.RSSI() : 0);
  j += ",\"runningPartition\":\"" + getRunningPartitionLabel() + "\"";
  j += ",\"uartMode\":\"" + cfg.uartMode + "\"";
  j += ",\"uartBaud\":" + String(currentUartBaud);
  j += ",\"scoutLinked\":" + String(scoutLinked ? "true" : "false");
  j += ",\"scoutLastSeenMs\":" + String(scoutLinked ? (millis() - scoutLastSeenMs) : 0);
  j += ",\"scoutSummary\":" + scoutLastSummary;
  j += ",\"freeHeap\":" + String(ESP.getFreeHeap());
  j += ",\"maxAllocHeap\":" + String(ESP.getMaxAllocHeap());
  j += ",\"uptimeSec\":" + String(millis() / 1000UL);
  j += ",\"push\":{\"enabled\":" + String(pushCfg.enabled ? "true" : "false") +
       ",\"url\":\"" + jsonEscape(pushCfg.url) + "\"" +
       ",\"intervalMs\":" + String(pushCfg.intervalMs) +
       ",\"sourceType\":\"" + jsonEscape(pushCfg.sourceType) + "\"" +
       ",\"sourceLabel\":\"" + jsonEscape(pushCfg.sourceLabel) + "\"" +
       ",\"tokenSet\":" + String(pushCfg.token.isEmpty() ? "false" : "true") +
       ",\"okCount\":" + String(pushOkCount) +
       ",\"failCount\":" + String(pushFailCount) +
       ",\"lastStatus\":" + String(pushLastStatus) +
       ",\"lastBytes\":" + String(pushLastBytes) +
       ",\"lastMs\":" + String(pushLastMs) +
       ",\"captureCount\":" + String(captureCount) +
       ",\"lastHandledBtnSeq\":" + String(lastHandledBtnSeq) +
       ",\"tlsKeepAlive\":" + String((persistTls && persistTls->connected()) ? "true" : "false") +
       ",\"lastError\":\"" + jsonEscape(pushLastError) + "\"}";
#ifdef ENABLE_BLE_SHUTTER
  j += ",\"ble\":" + buildBleStatusJson();
#endif
  j += ",\"otaUrl\":\"http://" + WiFi.localIP().toString() + "/update\"";
  j += ",\"scoutOtaUrl\":\"http://" + WiFi.localIP().toString() + "/scout/ota\"";
  j += "}";
  return j;
}

static void printProxyStatus() {
  Serial.println(buildProxyHealthJson());
}

static void updateProxyLed() {
  if (selfOta.active || scoutOta.active) {
    bool blink = ((millis() / 160) % 2) == 0;
    setLedRgb(blink ? 220 : 20, 0, blink ? 220 : 20);
    return;
  }
  if (millis() < estopLedUntilMs) {
    setLedRgb(255, 0, 0);
    return;
  }
#ifdef ENABLE_BLE_SHUTTER
  if (millis() < blePressLedUntilMs) {
    setLedRgb(180, 0, 255);
    return;
  }
#endif
  if (millis() < pushLedUntilMs) {
    if (pushLedOk) setLedRgb(0, 255, 60);
    else setLedRgb(255, 140, 0);
    return;
  }
  if (setupApActive) {
    bool bright = ((millis() / 500) % 2) == 0;
    setLedRgb(bright ? 255 : 60, bright ? 140 : 25, 0);
    return;
  }
  if (WiFi.status() != WL_CONNECTED) {
    bool blink = ((millis() / 250) % 2) == 0;
    setLedRgb(blink ? 220 : 0, blink ? 160 : 0, 0);
    return;
  }
  if (scoutLinked && (millis() - scoutLastSeenMs) < 7000) {
    // Solid CYAN: home Wi-Fi + wired UART link alive
    setLedRgb(0, 220, 220);
  } else {
    // Solid BLUE: home Wi-Fi connected, waiting for wired Scout link
    setLedRgb(0, 80, 255);
  }
}

static void handleSetupPage() {
  bool connected = (WiFi.status() == WL_CONNECTED);
  bool defaultSec = !cfg.ssid.isEmpty();
  String statusLine = setupApActive
    ? String("Setup AP active (<b>") + SETUP_AP_SSID + "</b> @ 192.168.4.1)"
    : (connected
        ? String("Connected to <b>") + htmlEscape(WiFi.SSID()) + "</b> (" + WiFi.localIP().toString() + ")"
        : String("STA connecting..."));
  String cloudLine = pushCfg.url.isEmpty()
    ? String("Not configured")
    : (pushCfg.enabled ? String("Enabled") : String("Paused"));

  String html = "<!doctype html><html><head><meta charset='utf-8'>"
                "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                "<title>Pocket Cloud Echo Setup</title>"
                "<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:16px auto;background:#0f172a;color:#e2e8f0;padding:0 14px}"
                "h2{margin:8px 0 12px;font-size:1.25rem}"
                ".card{background:#1e293b;padding:14px;border-radius:10px;margin:12px 0;font-size:14px}"
                "label{display:block;font-size:13px;color:#94a3b8;margin:10px 0 4px}"
                "input,select{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#f8fafc;font-size:15px}"
                "button{width:100%;padding:11px;border-radius:8px;border:0;background:#10b981;color:#052e16;font-weight:700;font-size:15px;margin-top:12px;cursor:pointer}"
                ".scan-btn{background:#38bdf8;color:#082f49;margin-top:0}"
                ".net{display:flex;justify-content:space-between;align-items:center;width:100%;text-align:left;background:#0f172a;color:#e2e8f0;border:1px solid #334155;margin-top:6px;padding:9px 10px;font-weight:500;font-size:14px}"
                ".muted{color:#94a3b8;font-size:12px}a{color:#38bdf8}</style></head><body>"
                "<h2>Pocket Cloud Echo Bridge Setup</h2>"
                "<div class='card'><div><b>Wi-Fi:</b> " + statusLine + "</div>"
                "<div class='muted' style='margin-top:6px'>Primary: " + htmlEscape(cfg.ssid.isEmpty() ? String("(none)") : cfg.ssid) +
                " | Travel/Hotspot: " + htmlEscape(cfg.ssid2.isEmpty() ? String("(none)") : cfg.ssid2) +
                " (pref: " + htmlEscape(cfg.wifiPref) + ")</div>"
                "<div class='muted' style='margin-top:4px'>Pocket Cloud Push: " + cloudLine +
                " | Scout UART: " + String(scoutLinked ? "Linked" : "Waiting") + "</div></div>"
                "<div class='card'><button type='button' class='scan-btn' onclick='scanNets()'>Scan Nearby Wi-Fi</button>"
                "<div id='nets' class='muted' style='margin-top:8px'>Tap Scan to pick your phone hotspot or router.</div></div>"
                "<form class='card' method='POST' action='/wifi/save'>"
                "<label for='slot'>Save Network Slot</label>"
                "<select id='slot' name='slot'>"
                "<option value='secondary'" + String(defaultSec ? " selected" : "") + ">Travel / Phone Hotspot (keeps Home Wi-Fi)</option>"
                "<option value='primary'" + String(defaultSec ? "" : " selected") + ">Primary / Home Wi-Fi</option>"
                "</select>"
                "<label for='ssid'>Wi-Fi / Hotspot SSID</label>"
                "<input id='ssid' name='ssid' required placeholder='Network name' autocomplete='off'>"
                "<label for='pass'>Password (blank if open)</label>"
                "<input id='pass' name='pass' type='password' placeholder='Wi-Fi password' autocomplete='off'>"
                "<label for='cam_ssid'>Camera Wi-Fi SSID (default: auto for SJCAM C300)</label>"
                "<input id='cam_ssid' name='cam_ssid' value='auto' placeholder='auto'>"
                "<button type='submit'>Save &amp; Connect to Pocket Cloud</button></form>"
                "<p class='muted' style='text-align:center'><a href='/'>Bridge Status &amp; OTA</a></p>"
                "<script>function esc(s){return String(s).replace(/[&<>\"']/g,function(c){return({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'})[c];});}"
                "async function scanNets(){var el=document.getElementById('nets');el.textContent='Scanning nearby Wi-Fi...';"
                "try{var r=await fetch('/wifi/scan');var d=await r.json();if(!d.ok||!d.networks||!d.networks.length){el.textContent='No networks found.';return;}"
                "el.innerHTML=d.networks.map(function(n){return '<button type=\"button\" class=\"net\" onclick=\"pickNet('+JSON.stringify(n.ssid)+','+(n.open?'1':'0')+')\"><span>'+esc(n.ssid)+'</span><span>'+n.rssi+' dBm '+(n.open?'Open':'Lock')+'</span></button>';}).join('');}"
                "catch(e){el.textContent='Scan failed: '+e;}}"
                "function pickNet(s,o){document.getElementById('ssid').value=s;var p=document.getElementById('pass');if(o==='1'||o===1){p.value='';}else{p.focus();}}</script>"
                "</body></html>";
  webServer.send(200, "text/html", html);
}

static void handleWifiScan() {
  feedBridgeWatchdog();
  int n = WiFi.scanNetworks(false, false, false, 180);
  struct ScanRec { String ssid; int32_t rssi; bool open; };
  ScanRec best[15];
  int count = 0;
  for (int i = 0; i < n; i++) {
    String s = WiFi.SSID(i);
    if (s.isEmpty() || s == SETUP_AP_SSID) continue;
    int32_t r = WiFi.RSSI(i);
    bool isOpen = (WiFi.encryptionType(i) == WIFI_AUTH_OPEN);
    int found = -1;
    for (int j = 0; j < count; j++) {
      if (best[j].ssid == s) { found = j; break; }
    }
    if (found >= 0) {
      if (r > best[found].rssi) { best[found].rssi = r; best[found].open = isOpen; }
    } else if (count < 15) {
      best[count++] = { s, r, isOpen };
    } else {
      int minIdx = 0;
      for (int j = 1; j < count; j++) {
        if (best[j].rssi < best[minIdx].rssi) minIdx = j;
      }
      if (r > best[minIdx].rssi) best[minIdx] = { s, r, isOpen };
    }
  }
  WiFi.scanDelete();
  for (int i = 0; i < count; i++) {
    for (int j = i + 1; j < count; j++) {
      if (best[j].rssi > best[i].rssi) {
        ScanRec tmp = best[i]; best[i] = best[j]; best[j] = tmp;
      }
    }
  }
  String json = "{\"ok\":true,\"networks\":[";
  for (int i = 0; i < count; i++) {
    if (i > 0) json += ",";
    json += "{\"ssid\":\"" + jsonEscape(best[i].ssid) + "\",\"rssi\":" + String(best[i].rssi) +
            ",\"open\":" + String(best[i].open ? "true" : "false") + "}";
  }
  json += "]}";
  webServer.send(200, "application/json", json);
}

static void handleWifiSave() {
  String body = webServer.arg("plain");
  bool isJson = webServer.header("Content-Type").indexOf("application/json") >= 0 || body.startsWith("{");
  String slot = webServer.arg("slot");
  String ssid = webServer.arg("ssid");
  String pass = webServer.arg("pass");
  String camSsid = webServer.arg("cam_ssid");
  if (ssid.isEmpty() && !body.isEmpty()) {
    jsonGetString(body, "slot", slot);
    jsonGetString(body, "ssid", ssid);
    jsonGetString(body, "pass", pass);
    jsonGetString(body, "cam_ssid", camSsid);
  }
  ssid.trim();
  slot.trim();
  camSsid.trim();
  if (slot != "primary") slot = "secondary";

  if (ssid.isEmpty()) {
    if (isJson) webServer.send(400, "application/json", "{\"ok\":false,\"error\":\"SSID required\"}");
    else webServer.send(400, "text/html", "<html><body><h3>Missing SSID</h3><a href='/setup'>Back</a></body></html>");
    return;
  }

  if (slot == "primary") {
    cfg.ssid = ssid;
    cfg.pass = pass;
    cfg.wifiPref = "primary";
    saveBridgeValue("ssid", ssid);
    saveBridgeValue("pass", pass);
    saveBridgeValue("wifi_pref", "primary");
  } else {
    cfg.ssid2 = ssid;
    cfg.pass2 = pass;
    cfg.wifiPref = "secondary";
    saveBridgeValue("ssid2", ssid);
    saveBridgeValue("pass2", pass);
    saveBridgeValue("wifi_pref", "secondary");
  }

  if (!camSsid.isEmpty() && scoutLinked) {
    String scResp;
    scoutRpc("{\"c\":\"sjcam_config\",\"bridge_mode\":\"sjcam\",\"cam_ssid\":\"" + jsonEscape(camSsid) + "\"}", scResp, 2500);
  }

  webServer.sendHeader("Connection", "close");
  if (isJson) {
    webServer.send(200, "application/json",
                   "{\"ok\":true,\"slot\":\"" + slot + "\",\"ssid\":\"" + jsonEscape(ssid) + "\",\"rebooting\":true}");
  } else {
    String respHtml = "<!doctype html><html><head><meta charset='utf-8'>"
                      "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                      "<style>body{font-family:sans-serif;max-width:480px;margin:28px auto;background:#0f172a;color:#e2e8f0;padding:0 16px}</style></head>"
                      "<body><h2>Saved! Connecting...</h2>"
                      "<p>Saved <b>" + htmlEscape(ssid) + "</b> to <b>" + htmlEscape(slot) + "</b> slot.</p>"
                      "<p>Make sure your Wi-Fi or 5G Personal Hotspot is turned on. Echo A is rebooting now and will stream directly to Pocket Cloud (cyan LED when linked).</p>"
                      "<p>If it cannot reach that network within ~20s, <b>" + String(SETUP_AP_SSID) + "</b> will reappear automatically.</p></body></html>";
    webServer.send(200, "text/html", respHtml);
  }
  uint32_t w = millis();
  while ((millis() - w) < 450) {
    feedBridgeWatchdog();
    delay(25);
  }
  ESP.restart();
}

static void handleCaptivePortal() {
  if (setupApActive) {
    webServer.sendHeader("Location", "http://192.168.4.1/setup", true);
    webServer.send(302, "text/plain", "");
    return;
  }
  String uri = webServer.uri();
  if (uri == "/generate_204" || uri == "/gen_204") {
    webServer.send(204, "text/plain", "");
  } else {
    webServer.sendHeader("Location", "/", true);
    webServer.send(302, "text/plain", "");
  }
}

static void handleRoot() {
  if (setupApActive) {
    handleSetupPage();
    return;
  }
  String html = "<!doctype html><html><head><meta charset='utf-8'><title>Pocket Drone Proxy</title>"
                "<style>body{font-family:sans-serif;max-width:680px;margin:24px auto;background:#0f172a;color:#e2e8f0;padding:0 16px}"
                "pre{background:#1e293b;padding:12px;border-radius:8px;overflow:auto}"
                "form{background:#1e293b;padding:12px;border-radius:8px;margin:12px 0}</style></head><body>"
                "<h2>Pocket Cloud Drone Proxy (Echo A)</h2>"
                "<p>LED: Blue = Wi-Fi ready, Cyan = Wired Scout link active, Amber blink = Setup AP, Magenta = OTA "
                "<a href='/setup' style='color:#38bdf8;margin-left:10px'>Wi-Fi &amp; Hotspot Setup</a></p>"
                "<pre>" + buildProxyHealthJson() + "</pre>"
                "<form method='POST' action='/update' enctype='multipart/form-data'>"
                "<strong>Echo A (Proxy) Wi-Fi OTA:</strong> <input type='file' name='update' accept='.bin'> "
                "<button type='submit'>Flash Proxy</button></form>"
                "<form method='POST' action='/scout/ota' enctype='multipart/form-data'>"
                "<strong>Echo B (Scout) Wired UART OTA:</strong> <input type='file' name='update' accept='.bin'> "
                "<button type='submit'>Flash Scout via UART</button></form>"
                "<form method='POST' action='/push/once'>"
                "<strong>Pocket SJCAM Uploader:</strong> "
                "<button type='submit'>Push SJCAM Frame Now</button> "
                "<a href='/scout/sjcam.jpg' style='color:#38bdf8;margin-left:8px'>Preview /scout/sjcam.jpg</a></form>"
#ifdef ENABLE_BLE_SHUTTER
                "<div style='background:#1e293b;padding:12px;border-radius:8px;margin:12px 0'>"
                "<strong>AB Shutter3 Bluetooth Trigger:</strong> "
                "<button type='button' id='bleAutoBtn'>Auto-Pair AB Shutter3</button> "
                "<button type='button' id='bleScanBtn'>Scan BLE</button> "
                "<button type='button' id='bleForgetBtn'>Forget BLE</button>"
                "<pre id='bleOut' style='margin-top:8px;font-size:12px'></pre>"
                "<script>"
                "async function bleCall(p,b){const o=document.getElementById('bleOut');o.textContent='Working...';const r=await fetch(p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})});o.textContent=await r.text();}"
                "document.getElementById('bleAutoBtn').onclick=()=>bleCall('/ble/pair',{auto:true});"
                "document.getElementById('bleScanBtn').onclick=()=>bleCall('/ble/scan',{});"
                "document.getElementById('bleForgetBtn').onclick=()=>bleCall('/ble/forget',{});"
                "</script></div>"
#endif
                "</body></html>";
  webServer.send(200, "text/html", html);
}

static void handleScoutOtaDone() {
  if (!scoutOta.hadData || !scoutOta.error.isEmpty()) {
    scoutOta.active = false;
    String msg = scoutOta.error.isEmpty() ? String("No firmware data") : scoutOta.error;
    webServer.send(500, "text/plain", String("FAIL: ") + msg);
    return;
  }
  String resp;
  String endCmd = String("{\"c\":\"ota_end\",\"size\":") + String(scoutOta.totalBytes) + "}";
  bool ok = scoutRpc(endCmd, resp, 12000) && resp.indexOf("\"ok\":true") >= 0;
  scoutOta.active = false;
  webServer.sendHeader("Connection", "close");
  if (ok) {
    scoutLinked = false; // Scout is rebooting
    setBridgeUartBaud(UART_BAUD);
    uartFailStreak = 0;
    webServer.send(200, "application/json", resp);
    Serial.printf("[scout-ota] Completed %lu bytes; Scout rebooting\n", (unsigned long)scoutOta.totalBytes);
  } else {
    webServer.send(500, "text/plain", String("FAIL ota_end: ") + resp);
  }
}

static void handleScoutOtaUpload() {
  HTTPUpload &up = webServer.upload();
  if (up.status == UPLOAD_FILE_START) {
    closePersistUploadClient();
    scoutOta.active = true;
    scoutOta.hadData = false;
    scoutOta.totalBytes = 0;
    scoutOta.nextReportBytes = 65536;
    scoutOta.error = "";
    updateProxyLed();
    dropToSafeBootBaud();
    Serial.printf("[scout-ota] Begin UART relay: %s\n", up.filename.c_str());
    String resp;
    if (!scoutRpc("{\"c\":\"ota_begin\"}", resp, 6000) || resp.indexOf("\"ok\":true") < 0) {
      scoutOta.error = String("ota_begin failed: ") + resp;
      Serial.println(scoutOta.error);
    }
  } else if (up.status == UPLOAD_FILE_WRITE) {
    scoutOta.hadData = true;
    if (!scoutOta.error.isEmpty()) return;

    size_t pos = 0;
    while (pos < up.currentSize) {
      feedBridgeWatchdog();
      size_t chunkLen = min((size_t)512, up.currentSize - pos);
      const uint8_t *ptr = up.buf + pos;
      uint32_t crc = calcCrc32(ptr, chunkLen);
      String b64 = base64Encode(ptr, chunkLen);

      String cmd = "{\"c\":\"ota_chunk\",\"off\":" + String(scoutOta.totalBytes) +
                   ",\"len\":" + String(chunkLen) +
                   ",\"crc\":" + String(crc) +
                   ",\"b64\":\"" + b64 + "\"}";
      String resp;
      if (!scoutRpc(cmd, resp, 5000) || resp.indexOf("\"ok\":true") < 0) {
        scoutOta.error = "chunk off=" + String(scoutOta.totalBytes) + " failed: " + resp;
        Serial.println(scoutOta.error);
        return;
      }
      scoutOta.totalBytes += chunkLen;
      pos += chunkLen;
      if (scoutOta.totalBytes >= scoutOta.nextReportBytes) {
        Serial.printf("[scout-ota] Relayed %lu bytes\n", (unsigned long)scoutOta.totalBytes);
        scoutOta.nextReportBytes += 65536;
      }
    }
  } else if (up.status == UPLOAD_FILE_ABORTED) {
    scoutOta.active = false;
    String resp;
    scoutRpc("{\"c\":\"ota_abort\"}", resp, 2000);
    scoutOta.error = "Upload aborted";
  }
}

static bool fetchScoutJpegOverUart(const String &cmdLine, uint8_t *&outBuf, size_t &outLen, String &errJson, uint32_t hdrTimeoutMs = 3000, int *outHttpCode = nullptr) {
  outBuf = nullptr;
  outLen = 0;
  errJson = "";
  if (outHttpCode) *outHttpCode = 503;

  uartBusy = true;
  while (Serial2.available()) Serial2.read();
  Serial2.println(cmdLine);
  Serial2.flush();

  String hdrLine;
  uint32_t t0 = millis();
  bool gotHdr = false;
  while ((millis() - t0) < hdrTimeoutMs) {
    feedBridgeWatchdog();
    while (Serial2.available()) {
      char c = (char)Serial2.read();
      if (c == '\r') continue;
      if (c == '\n') {
        hdrLine.trim();
        if (!hdrLine.isEmpty()) { gotHdr = true; break; }
      } else if (hdrLine.length() < 1024) {
        hdrLine += c;
      }
    }
    if (gotHdr) break;
    yield();
    delay(1);
  }

  if (!gotHdr) {
    uartBusy = false;
    if (outHttpCode) *outHttpCode = 504;
    errJson = "{\"ok\":false,\"error\":\"Scout snap header timeout\"}";
    return false;
  }

  uint32_t jpegLen = 0;
  if (!jsonGetUInt(hdrLine, "jpeg_len", jpegLen) || jpegLen < 100 || jpegLen > PROXY_JPEG_CAP) {
    uartBusy = false;
    if (outHttpCode) *outHttpCode = 503;
    errJson = hdrLine;
    return false;
  }

  scoutLinked = true;
  scoutLastSeenMs = millis();

  uint8_t *buf = (uint8_t *)malloc((size_t)jpegLen);
  if (!buf) {
    uartBusy = false;
    if (outHttpCode) *outHttpCode = 500;
    errJson = "{\"ok\":false,\"error\":\"Proxy JPEG alloc failed\"}";
    return false;
  }

  size_t gotTotal = 0;
  uint32_t lastRx = millis();
  while (gotTotal < jpegLen && (millis() - lastRx) < 1200) {
    feedBridgeWatchdog();
    int avail = Serial2.available();
    if (avail > 0) {
      size_t want = min((size_t)avail, (size_t)jpegLen - gotTotal);
      int got = Serial2.read(buf + gotTotal, want);
      if (got > 0) {
        gotTotal += (size_t)got;
        lastRx = millis();
      }
    } else {
      yield();
      delayMicroseconds(100);
    }
  }
  uint32_t tEnd = millis();
  while ((millis() - tEnd) < 3) {
    if (Serial2.available()) {
      if (Serial2.read() == '\n') break;
    } else {
      delayMicroseconds(100);
    }
  }
  uartBusy = false;

  if (gotTotal != jpegLen || buf[0] != 0xFF || buf[1] != 0xD8) {
    free(buf);
    fastFrameFailCount++;
    uint32_t prevBaud = currentUartBaud;
    if (!manualBaudPinned && currentUartBaud > UART_BAUD && fastFrameFailCount >= 2) {
      if (baudLadderIdx < 1) baudLadderIdx++;
      fastFrameFailCount = 0;
      dropToSafeBootBaud();
      if (BAUD_LADDER[baudLadderIdx] > UART_BAUD) {
        negotiateScoutBaud(BAUD_LADDER[baudLadderIdx]);
      }
    }
    if (outHttpCode) *outHttpCode = 503;
    errJson = "{\"ok\":false,\"error\":\"Incomplete UART JPEG\",\"got\":" + String(gotTotal) +
              ",\"expected\":" + String(jpegLen) +
              ",\"prevBaud\":" + String(prevBaud) +
              ",\"uartBaud\":" + String(currentUartBaud) + "}";
    return false;
  }

  fastFrameFailCount = 0;
  outBuf = buf;
  outLen = (size_t)jpegLen;
  return true;
}

static void streamJpegResponse(const uint8_t *buf, size_t jpegLen) {
  WiFiClient cli = webServer.client();
  cli.setNoDelay(true);
  cli.print("HTTP/1.1 200 OK\r\n");
  cli.print("Content-Type: image/jpeg\r\n");
  cli.printf("Content-Length: %lu\r\n", (unsigned long)jpegLen);
  cli.print("Cache-Control: no-store\r\n");
  cli.print("Connection: close\r\n\r\n");

  size_t sentOff = 0;
  uint32_t txStart = millis();
  uint8_t zeroWrites = 0;
  cli.setTimeout(2000);
  while (sentOff < jpegLen && cli.connected() && (millis() - txStart) < 1200) {
    feedBridgeWatchdog();
    size_t chunk = min((size_t)4096, (size_t)jpegLen - sentOff);
    size_t written = cli.write(buf + sentOff, chunk);
    if (written == 0) {
      zeroWrites++;
      if (zeroWrites >= 25) break;
      yield();
      delay(2);
      continue;
    }
    zeroWrites = 0;
    sentOff += written;
  }
  cli.flush();
  cli.stop();
}

static bool fetchScoutChunkOverUart(size_t off, size_t want, uint8_t *dest, size_t &gotLen, String &errOut) {
  gotLen = 0;
  uartBusy = true;
  while (Serial2.available()) Serial2.read();
  Serial2.println("{\"c\":\"sjcam_chunk\",\"off\":" + String(off) + ",\"len\":" + String(want) + "}");
  Serial2.flush();

  String hdrLine;
  uint32_t t0 = millis();
  bool gotHdr = false;
  while ((millis() - t0) < 1000) {
    feedBridgeWatchdog();
    while (Serial2.available()) {
      char c = (char)Serial2.read();
      if (c == '\r') continue;
      if (c == '\n') {
        hdrLine.trim();
        if (!hdrLine.isEmpty()) { gotHdr = true; break; }
      } else if (hdrLine.length() < 256) {
        hdrLine += c;
      }
    }
    if (gotHdr) break;
    yield();
    delay(1);
  }
  if (!gotHdr) {
    uartBusy = false;
    errOut = "uart_chunk_hdr_timeout";
    return false;
  }
  uint32_t chunkLen = 0;
  if (!jsonGetUInt(hdrLine, "len", chunkLen) || chunkLen == 0 || chunkLen > want) {
    uartBusy = false;
    errOut = "uart_chunk_bad_hdr";
    return false;
  }
  size_t gotTotal = 0;
  uint32_t lastRx = millis();
  while (gotTotal < chunkLen && (millis() - lastRx) < 800) {
    feedBridgeWatchdog();
    int avail = Serial2.available();
    if (avail > 0) {
      size_t n = min((size_t)avail, (size_t)chunkLen - gotTotal);
      int r = Serial2.read(dest + gotTotal, n);
      if (r > 0) {
        gotTotal += (size_t)r;
        lastRx = millis();
      }
    } else {
      yield();
      delayMicroseconds(50);
    }
  }
  uint32_t tEnd = millis();
  while ((millis() - tEnd) < 3) {
    if (Serial2.available()) {
      if (Serial2.read() == '\n') break;
    } else {
      delayMicroseconds(50);
    }
  }
  uartBusy = false;
  if (gotTotal != chunkLen) {
    errOut = "uart_chunk_incomplete";
    return false;
  }
  scoutLinked = true;
  scoutLastSeenMs = millis();
  gotLen = gotTotal;
  return true;
}

static bool parseHttpUrl(const String &url, bool &isHttps, String &host, uint16_t &port, String &path) {
  String u = url;
  u.trim();
  if (u.startsWith("https://")) {
    isHttps = true;
    u = u.substring(8);
    port = 443;
  } else if (u.startsWith("http://")) {
    isHttps = false;
    u = u.substring(7);
    port = 80;
  } else {
    return false;
  }
  int slash = u.indexOf('/');
  String hostPort = (slash >= 0) ? u.substring(0, slash) : u;
  path = (slash >= 0) ? u.substring(slash) : String("/");
  int colon = hostPort.indexOf(':');
  if (colon > 0) {
    host = hostPort.substring(0, colon);
    uint32_t p = (uint32_t)hostPort.substring(colon + 1).toInt();
    if (p > 0 && p <= 65535) port = (uint16_t)p;
  } else {
    host = hostPort;
  }
  host.trim();
  return !host.isEmpty();
}

static bool performJpegPostOnClient(Client &cli, const String &host, uint16_t port, const String &path,
                                    const uint8_t *buf, size_t len, int &httpStatus, String &errOut) {
  String hdr = "POST " + path + " HTTP/1.1\r\n" +
               "Host: " + host + ((port != 80 && port != 443) ? (":" + String(port)) : String("")) + "\r\n" +
               "User-Agent: pocket-cloud-echo-bridge/" + String(FW_VERSION) + "\r\n" +
               "Content-Type: image/jpeg\r\n" +
               "Content-Length: " + String(len) + "\r\n" +
               "X-Source-Type: " + pushCfg.sourceType + "\r\n" +
               "X-Source-Label: " + pushCfg.sourceLabel + "\r\n";
  if (!pushCfg.token.isEmpty()) {
    hdr += "Authorization: Bearer " + pushCfg.token + "\r\n";
  }
  hdr += "Connection: close\r\n\r\n";

  cli.print(hdr);
  size_t off = 0;
  uint32_t txStart = millis();
  uint8_t zeroWrites = 0;
  while (off < len && cli.connected() && (millis() - txStart) < 5000) {
    feedBridgeWatchdog();
    size_t chunk = min((size_t)2048, len - off);
    size_t w = cli.write(buf + off, chunk);
    if (w == 0) {
      zeroWrites++;
      if (zeroWrites >= 30) {
        errOut = "socket_write_stall";
        cli.stop();
        return false;
      }
      yield();
      delay(4);
      continue;
    }
    zeroWrites = 0;
    off += w;
    yield();
  }
  if (off != len) {
    errOut = "incomplete_upload";
    cli.stop();
    return false;
  }
  cli.flush();

  String statusLine;
  uint32_t rxStart = millis();
  while ((millis() - rxStart) < 5000) {
    feedBridgeWatchdog();
    if (cli.available()) {
      char c = (char)cli.read();
      if (c == '\r') continue;
      if (c == '\n') break;
      if (statusLine.length() < 160) statusLine += c;
    } else {
      if (!cli.connected() && !cli.available()) break;
      yield();
      delay(4);
    }
  }
  // Drain brief response headers/body (up to 250ms)
  uint32_t drainStart = millis();
  while ((millis() - drainStart) < 250 && (cli.connected() || cli.available())) {
    feedBridgeWatchdog();
    while (cli.available()) cli.read();
    delay(2);
  }
  cli.stop();

  int sp = statusLine.indexOf(' ');
  if (sp > 0) {
    httpStatus = statusLine.substring(sp + 1).toInt();
  }
  if (httpStatus >= 200 && httpStatus < 300) {
    return true;
  }
  errOut = statusLine.isEmpty() ? String("http_no_status") : statusLine;
  return false;
}

static bool uploadJpegToPocketCloud(const uint8_t *buf, size_t len, int &httpStatus, String &errOut) {
  httpStatus = 0;
  errOut = "";
  bool isHttps = false;
  String host, path;
  uint16_t port = 0;
  if (!parseHttpUrl(pushCfg.url, isHttps, host, port, path)) {
    errOut = "invalid_push_url";
    return false;
  }
  if (isHttps) {
    WiFiClientSecure cli;
    cli.setInsecure();
    cli.setTimeout(5000);
    cli.setHandshakeTimeout(8);
    feedBridgeWatchdog();
    if (!cli.connect(host.c_str(), port, 5000)) {
      char ebuf[96] = {0};
      int rc = cli.lastError(ebuf, sizeof(ebuf));
      errOut = String("tls_connect_failed(") + String(rc) + "):" + String(ebuf);
      return false;
    }
    return performJpegPostOnClient(cli, host, port, path, buf, len, httpStatus, errOut);
  }
  WiFiClient cli;
  cli.setTimeout(5000);
  feedBridgeWatchdog();
  if (!cli.connect(host.c_str(), port, 4000)) {
    errOut = "http_connect_failed";
    return false;
  }
  return performJpegPostOnClient(cli, host, port, path, buf, len, httpStatus, errOut);
}

static bool readHttpResponseOnKeepAlive(Client &cli, uint32_t timeoutMs, int &httpStatus, bool &serverClosed, String &statusLineOut) {
  httpStatus = 0;
  serverClosed = false;
  statusLineOut = "";
  String hdrBlock;
  uint32_t t0 = millis();
  while ((millis() - t0) < timeoutMs) {
    feedBridgeWatchdog();
    if (cli.available()) {
      char c = (char)cli.read();
      if (hdrBlock.length() < 2048) hdrBlock += c;
      if (hdrBlock.endsWith("\r\n\r\n")) break;
    } else {
      if (!cli.connected() && !cli.available()) {
        serverClosed = true;
        break;
      }
      yield();
      delay(2);
    }
  }
  int lineEnd = hdrBlock.indexOf('\n');
  statusLineOut = (lineEnd > 0) ? hdrBlock.substring(0, lineEnd) : hdrBlock;
  statusLineOut.trim();
  int sp = statusLineOut.indexOf(' ');
  if (sp > 0) httpStatus = statusLineOut.substring(sp + 1).toInt();

  if (!hdrBlock.endsWith("\r\n\r\n")) {
    serverClosed = true;
    return false;
  }

  String lowHdr = hdrBlock;
  lowHdr.toLowerCase();
  if (lowHdr.indexOf("connection: close") >= 0) {
    serverClosed = true;
  }
  bool isChunked = lowHdr.indexOf("transfer-encoding: chunked") >= 0;
  int clIdx = lowHdr.indexOf("content-length:");
  int32_t contentLen = -1;
  if (clIdx >= 0) {
    int le = lowHdr.indexOf('\n', clIdx);
    String val = (le > clIdx) ? lowHdr.substring(clIdx + 15, le) : lowHdr.substring(clIdx + 15);
    val.trim();
    contentLen = val.toInt();
  }

  if (contentLen > 0) {
    int32_t rem = contentLen;
    uint32_t b0 = millis();
    while (rem > 0 && (millis() - b0) < 2500) {
      feedBridgeWatchdog();
      if (cli.available()) {
        cli.read();
        rem--;
      } else {
        if (!cli.connected() && !cli.available()) { serverClosed = true; break; }
        delay(2);
      }
    }
    if (rem > 0) serverClosed = true;
  } else if (isChunked) {
    uint32_t b0 = millis();
    while ((millis() - b0) < 2500) {
      String szLine;
      while ((millis() - b0) < 2500) {
        feedBridgeWatchdog();
        if (cli.available()) {
          char c = (char)cli.read();
          if (c == '\r') continue;
          if (c == '\n') break;
          if (szLine.length() < 32) szLine += c;
        } else {
          if (!cli.connected() && !cli.available()) { serverClosed = true; return false; }
          delay(2);
        }
      }
      int semi = szLine.indexOf(';');
      if (semi >= 0) szLine = szLine.substring(0, semi);
      szLine.trim();
      long cLen = strtol(szLine.c_str(), nullptr, 16);
      if (cLen <= 0) {
        // Consume trailing CRLF after 0-chunk
        uint32_t e0 = millis();
        while ((millis() - e0) < 120) {
          if (cli.available()) {
            if (cli.read() == '\n') break;
          } else {
            delay(1);
          }
        }
        break;
      }
      long rem = cLen;
      while (rem > 0 && (millis() - b0) < 2500) {
        feedBridgeWatchdog();
        if (cli.available()) { cli.read(); rem--; }
        else { if (!cli.connected() && !cli.available()) { serverClosed = true; return false; } delay(1); }
      }
      // Consume chunk CRLF
      uint32_t c0 = millis();
      while ((millis() - c0) < 120) {
        if (cli.available()) { if (cli.read() == '\n') break; }
        else delay(1);
      }
    }
  } else if (contentLen < 0) {
    serverClosed = true;
    uint32_t d0 = millis();
    while ((millis() - d0) < 150 && (cli.connected() || cli.available())) {
      while (cli.available()) cli.read();
      delay(2);
    }
  }
  return httpStatus >= 200 && httpStatus < 300;
}

static bool streamSjcamChunkedPostOnClient(Client &cli, const String &host, uint16_t port, const String &path,
                                            size_t totalLen, const String &contentType, bool keepAlive,
                                            int &httpStatus, String &errOut, bool &serverClosed) {
  String ct = contentType.isEmpty() ? String("image/jpeg") : contentType;
  String hdr = "POST " + path + " HTTP/1.1\r\n" +
               "Host: " + host + ((port != 80 && port != 443) ? (":" + String(port)) : String("")) + "\r\n" +
               "User-Agent: pocket-cloud-echo-bridge/" + String(FW_VERSION) + "\r\n" +
               "Content-Type: " + ct + "\r\n" +
               "Content-Length: " + String(totalLen) + "\r\n" +
               "X-Source-Type: " + pushCfg.sourceType + "\r\n" +
               "X-Source-Label: " + pushCfg.sourceLabel + "\r\n";
  if (!pushCfg.token.isEmpty()) {
    hdr += "Authorization: Bearer " + pushCfg.token + "\r\n";
  }
  hdr += String("Connection: ") + (keepAlive ? "keep-alive" : "close") + "\r\n\r\n";

  if (cli.write((const uint8_t *)hdr.c_str(), hdr.length()) != hdr.length()) {
    errOut = "hdr_write_failed";
    serverClosed = true;
    return false;
  }

  uint8_t chunk[2048];
  size_t off = 0;
  while (off < totalLen && cli.connected()) {
    feedBridgeWatchdog();
    size_t want = min(sizeof(chunk), totalLen - off);
    size_t got = 0;
    if (!fetchScoutChunkOverUart(off, want, chunk, got, errOut) || got == 0) {
      delay(20);
      got = 0;
      if (!fetchScoutChunkOverUart(off, want, chunk, got, errOut) || got == 0) {
        serverClosed = true;
        return false;
      }
    }
    size_t sent = 0;
    uint32_t txStart = millis();
    uint8_t zeroWrites = 0;
    while (sent < got && cli.connected() && (millis() - txStart) < 3000) {
      feedBridgeWatchdog();
      size_t w = cli.write(chunk + sent, got - sent);
      if (w == 0) {
        zeroWrites++;
        if (zeroWrites >= 25) {
          errOut = "socket_write_stall";
          serverClosed = true;
          return false;
        }
        yield();
        delay(4);
        continue;
      }
      zeroWrites = 0;
      sent += w;
    }
    if (sent != got) {
      errOut = "incomplete_upload";
      serverClosed = true;
      return false;
    }
    off += got;
    yield();
  }
  if (off != totalLen) {
    errOut = "incomplete_upload";
    serverClosed = true;
    return false;
  }
  cli.flush();

  String statusLine;
  bool ok = readHttpResponseOnKeepAlive(cli, 5000, httpStatus, serverClosed, statusLine);
  if (!keepAlive) serverClosed = true;
  if (ok) return true;
  errOut = statusLine.isEmpty() ? String("http_no_status") : statusLine;
  serverClosed = true;
  return false;
}

static bool uploadSjcamChunkedToPocketCloud(size_t totalLen, const String &contentType, const String &urlOverride, int &httpStatus, String &errOut) {
  httpStatus = 0;
  errOut = "";
  bool isHttps = false;
  String host, path;
  uint16_t port = 0;
  const String &targetUrl = urlOverride.isEmpty() ? pushCfg.url : urlOverride;
  if (!parseHttpUrl(targetUrl, isHttps, host, port, path)) {
    errOut = "invalid_push_url";
    return false;
  }

  if (persistHost != host || persistPort != port || persistHttps != isHttps ||
      (persistLastOkMs > 0 && (millis() - persistLastOkMs) > 45000)) {
    closePersistUploadClient();
  }

  if (isHttps) {
    if (persistTls && persistTls->connected()) {
      while (persistTls->available()) persistTls->read();
    }
    if (!persistTls || !persistTls->connected()) {
      closePersistUploadClient();
      persistTls = new WiFiClientSecure();
      if (!persistTls) { errOut = "oom_tls"; return false; }
      persistTls->setInsecure();
      persistTls->setTimeout(5000);
      persistTls->setHandshakeTimeout(8);
      feedBridgeWatchdog();
      if (!persistTls->connect(host.c_str(), port, 5000)) {
        char ebuf[96] = {0};
        int rc = persistTls->lastError(ebuf, sizeof(ebuf));
        errOut = String("tls_connect_failed(") + String(rc) + "):" + String(ebuf);
        closePersistUploadClient();
        return false;
      }
      persistHost = host;
      persistPort = port;
      persistHttps = true;
    }
    bool serverClosed = false;
    bool ok = streamSjcamChunkedPostOnClient(*persistTls, host, port, path, totalLen, contentType, true, httpStatus, errOut, serverClosed);
    if (ok && !serverClosed) {
      persistLastOkMs = millis();
    } else if (serverClosed || !ok) {
      closePersistUploadClient();
    }
    return ok;
  }

  if (persistHttp && persistHttp->connected()) {
    while (persistHttp->available()) persistHttp->read();
  }
  if (!persistHttp || !persistHttp->connected()) {
    closePersistUploadClient();
    persistHttp = new WiFiClient();
    if (!persistHttp) { errOut = "oom_http"; return false; }
    persistHttp->setTimeout(5000);
    feedBridgeWatchdog();
    if (!persistHttp->connect(host.c_str(), port, 4000)) {
      errOut = "http_connect_failed";
      closePersistUploadClient();
      return false;
    }
    persistHost = host;
    persistPort = port;
    persistHttps = false;
  }
  bool serverClosed = false;
  bool ok = streamSjcamChunkedPostOnClient(*persistHttp, host, port, path, totalLen, contentType, true, httpStatus, errOut, serverClosed);
  if (ok && !serverClosed) {
    persistLastOkMs = millis();
  } else if (serverClosed || !ok) {
    closePersistUploadClient();
  }
  return ok;
}

static String buildCaptureUrl(const String &baseUrl, const char *trigger) {
  String u = baseUrl;
  u.replace("&stream=1", "");
  u.replace("?stream=1&", "?");
  u.replace("?stream=1", "");
  u.replace("&save=1", "");
  u.replace("?save=1&", "?");
  u.replace("?save=1", "");
  if (u.indexOf('?') >= 0) u += "&";
  else u += "?";
  u += "save=1&trigger=" + String(trigger ? trigger : "api");
  return u;
}

static void noteScoutBtnSeqFromJson(const String &json) {
  uint32_t seq = 0;
  if (jsonGetUInt(json, "btnSeq", seq)) {
    if (!btnSeqInitialized) {
      btnSeqInitialized = true;
      lastHandledBtnSeq = seq;
    } else if (seq > lastHandledBtnSeq) {
      lastHandledBtnSeq = seq;
      localBtnCapturePending = true;
    }
  }
}

static bool runSjcamCaptureSave(const char *trigger, String &outJson) {
  uint32_t tStart = millis();
  String grabResp;
  if (!scoutRpc("{\"c\":\"sjcam_grab\",\"idr\":true}", grabResp, 6000)) {
    outJson = "{\"ok\":false,\"stage\":\"snap\",\"error\":\"scout_grab_timeout\"}";
    return false;
  }
  uint32_t jpgLen = 0;
  if (!jsonGetUInt(grabResp, "jpeg_len", jpgLen) || jpgLen < 32 || jpgLen > 98304) {
    String snapErr;
    if (!jsonGetString(grabResp, "error", snapErr) || snapErr.isEmpty()) snapErr = "sjcam_idr_failed";
    outJson = "{\"ok\":false,\"stage\":\"snap\",\"error\":\"" + jsonEscape(snapErr) + "\"}";
    return false;
  }
  String fmtStr;
  jsonGetString(grabResp, "fmt", fmtStr);
  String ct = (fmtStr == "h264") ? String("video/h264") : String("image/jpeg");

  String capUrl = buildCaptureUrl(pushCfg.url, trigger);
  int httpStatus = 0;
  String upErr;
  bool upOk = uploadSjcamChunkedToPocketCloud((size_t)jpgLen, ct, capUrl, httpStatus, upErr);
  uint32_t elapsed = millis() - tStart;
  if (upOk) {
    captureCount++;
    pushOkCount++;
    pushLastStatus = httpStatus;
    pushLastBytes = jpgLen;
    pushLastMs = elapsed;
    pushLastOkMs = millis();
    pushLedOk = true;
    pushLedUntilMs = millis() + 600;
    outJson = "{\"ok\":true,\"saved\":true,\"trigger\":\"" + jsonEscape(String(trigger)) +
              "\",\"bytes\":" + String(jpgLen) + ",\"httpStatus\":" + String(httpStatus) +
              ",\"elapsedMs\":" + String(elapsed) + "}";
    return true;
  }
  outJson = "{\"ok\":false,\"stage\":\"upload\",\"trigger\":\"" + jsonEscape(String(trigger)) +
            "\",\"httpStatus\":" + String(httpStatus) + ",\"error\":\"" + jsonEscape(upErr) + "\"}";
  return false;
}

static bool runSjcamPushOnce(String &outJson) {
  uint32_t tStart = millis();
  pushLastAttemptMs = tStart;
  String grabResp;
  if (!scoutRpc("{\"c\":\"sjcam_grab\"}", grabResp, 6000)) {
    pushFailCount++;
    pushConsecFail++;
    pushLastStatus = 504;
    pushLastBytes = 0;
    pushLastMs = millis() - tStart;
    pushLastError = "scout_grab_timeout";
    pushLedOk = false;
    pushLedUntilMs = millis() + 350;
    outJson = "{\"ok\":false,\"stage\":\"snap\",\"error\":\"scout_grab_timeout\",\"elapsedMs\":" +
              String(pushLastMs) + ",\"freeHeap\":" + String(ESP.getFreeHeap()) + "}";
    return false;
  }
  noteScoutBtnSeqFromJson(grabResp);
  uint32_t jpgLen = 0;
  if (!jsonGetUInt(grabResp, "jpeg_len", jpgLen) || jpgLen < 32 || jpgLen > 98304) {
    pushFailCount++;
    pushConsecFail++;
    pushLastStatus = 503;
    pushLastBytes = 0;
    pushLastMs = millis() - tStart;
    String snapErr;
    if (!jsonGetString(grabResp, "error", snapErr) || snapErr.isEmpty()) snapErr = "sjcam_grab_failed";
    pushLastError = snapErr;
    pushLedOk = false;
    pushLedUntilMs = millis() + 350;
    outJson = "{\"ok\":false,\"stage\":\"snap\",\"error\":\"" + jsonEscape(snapErr) +
              "\",\"elapsedMs\":" + String(pushLastMs) +
              ",\"freeHeap\":" + String(ESP.getFreeHeap()) + "}";
    return false;
  }

  String fmtStr;
  jsonGetString(grabResp, "fmt", fmtStr);
  String ct = (fmtStr == "h264") ? String("video/h264") : String("image/jpeg");

  int httpStatus = 0;
  String upErr;
  bool upOk = uploadSjcamChunkedToPocketCloud((size_t)jpgLen, ct, "", httpStatus, upErr);
  pushLastMs = millis() - tStart;
  pushLastStatus = httpStatus;
  pushLastBytes = jpgLen;
  if (upOk) {
    pushOkCount++;
    pushConsecFail = 0;
    pushLastOkMs = millis();
    pushLastError = "";
    pushLedOk = true;
    pushLedUntilMs = millis() + 350;
    outJson = "{\"ok\":true,\"jpegBytes\":" + String(jpgLen) +
              ",\"httpStatus\":" + String(httpStatus) +
              ",\"elapsedMs\":" + String(pushLastMs) +
              ",\"freeHeap\":" + String(ESP.getFreeHeap()) + "}";
    return true;
  }
  pushFailCount++;
  pushConsecFail++;
  pushLastError = upErr;
  pushLedOk = false;
  pushLedUntilMs = millis() + 350;
  outJson = "{\"ok\":false,\"stage\":\"upload\",\"jpegBytes\":" + String(jpgLen) +
            ",\"httpStatus\":" + String(httpStatus) +
            ",\"elapsedMs\":" + String(pushLastMs) +
            ",\"freeHeap\":" + String(ESP.getFreeHeap()) +
            ",\"error\":\"" + jsonEscape(upErr) + "\"}";
  return false;
}

void setup() {
  Serial.begin(115200);
  delay(150);
  Serial.println("\n[pocket-drone-proxy] Booting...");
  pinMode(BTN_PIN, INPUT);
  initLed();
  loadBridgeConfig(cfg, "pocket-drone-proxy");
  loadPushConfig();
  initBridgeWatchdog(15000);
#ifdef ENABLE_BLE_SHUTTER
  initBleShutter();
#endif
  WiFi.mode(WIFI_STA);
  initBridgeUart(true, cfg.uartMode);

  if (connectWifiWithFallback(cfg, 8000, true, false)) {
    markAppValidOnce();
    Serial.printf("[wifi] Connected SSID=%s IP=%s RSSI=%d\n", WiFi.SSID().c_str(), WiFi.localIP().toString().c_str(), WiFi.RSSI());
    if (MDNS.begin(cfg.hostname.c_str())) {
      mdnsStarted = true;
      MDNS.addService("http", "tcp", 80);
      MDNS.addService("udp", "udp", 4210);
      Serial.printf("[mdns] http://%s.local\n", cfg.hostname.c_str());
    }
  } else {
    Serial.println("[wifi] Offline at boot; starting Fallback Setup AP...");
    startSetupAp();
  }

  udpRelay.begin(4210);

  webServer.on("/", HTTP_GET, handleRoot);
  webServer.on("/setup", HTTP_GET, handleSetupPage);
  webServer.on("/wifi/scan", HTTP_GET, handleWifiScan);
  webServer.on("/wifi/save", HTTP_POST, handleWifiSave);
  webServer.on("/hotspot-detect.html", HTTP_GET, handleCaptivePortal);
  webServer.on("/generate_204", HTTP_GET, handleCaptivePortal);
  webServer.on("/gen_204", HTTP_GET, handleCaptivePortal);
  webServer.on("/connecttest.txt", HTTP_GET, handleCaptivePortal);
  webServer.on("/ncsi.txt", HTTP_GET, handleCaptivePortal);
  webServer.onNotFound([]() {
    if (setupApActive) {
      webServer.sendHeader("Location", "http://192.168.4.1/setup", true);
      webServer.send(302, "text/plain", "");
    } else {
      webServer.send(404, "application/json", "{\"ok\":false,\"error\":\"Not found\"}");
    }
  });
  webServer.on("/health", HTTP_GET, []() {
    webServer.send(200, "application/json", buildProxyHealthJson());
  });
  registerSelfOtaRoutes(webServer, selfOta);

  webServer.on("/scout/ota", HTTP_POST, handleScoutOtaDone, handleScoutOtaUpload);
  webServer.on("/scout/frame.jpg", HTTP_GET, []() {
    uint8_t *buf = nullptr;
    size_t jpegLen = 0;
    String errJson;
    int errCode = 503;
    if (!fetchScoutJpegOverUart("{\"c\":\"jieli_snap\",\"timeout_ms\":450}", buf, jpegLen, errJson, 900, &errCode)) {
      webServer.send(errCode, "application/json", errJson);
      return;
    }
    streamJpegResponse(buf, jpegLen);
    free(buf);
  });
  webServer.on("/scout/sjcam.jpg", HTTP_GET, []() {
    uint8_t *buf = nullptr;
    size_t jpegLen = 0;
    String errJson;
    int errCode = 503;
    if (!fetchScoutJpegOverUart("{\"c\":\"sjcam_snap\"}", buf, jpegLen, errJson, 5000, &errCode)) {
      webServer.send(errCode, "application/json", errJson);
      return;
    }
    streamJpegResponse(buf, jpegLen);
    free(buf);
  });
  webServer.on("/push/once", HTTP_POST, []() {
    if (pushCfg.url.isEmpty()) {
      webServer.send(400, "application/json", "{\"ok\":false,\"error\":\"push_url not configured\"}");
      return;
    }
    String respJson;
    bool ok = runSjcamPushOnce(respJson);
    webServer.send(ok ? 200 : 502, "application/json", respJson);
  });
  webServer.on("/push/capture", HTTP_POST, []() {
    if (pushCfg.url.isEmpty()) {
      webServer.send(400, "application/json", "{\"ok\":false,\"error\":\"push_url not configured\"}");
      return;
    }
    String trigger = webServer.arg("trigger");
    trigger.trim();
    if (trigger.isEmpty()) trigger = "api";
    String respJson;
    bool ok = runSjcamCaptureSave(trigger.c_str(), respJson);
    webServer.send(ok ? 200 : 502, "application/json", respJson);
  });
#ifdef ENABLE_BLE_SHUTTER
  webServer.on("/ble/scan", HTTP_POST, []() {
    String outJson;
    bool ok = bleScanDevicesJson(4500, outJson);
    webServer.send(ok ? 200 : 500, "application/json", outJson);
  });
  webServer.on("/ble/pair", HTTP_POST, []() {
    String body = webServer.arg("plain");
    String mac, name;
    bool autoPick = false;
    uint32_t addrType = 1;
    jsonGetString(body, "mac", mac);
    jsonGetString(body, "name", name);
    jsonGetUInt(body, "addr_type", addrType);
    jsonGetBool(body, "auto", autoPick);
    mac.trim();
    if (autoPick || mac.isEmpty()) {
      String scanJson;
      BleScanEntry pick;
      pick.isShutter = false;
      bleScanDevicesJson(4500, scanJson, &pick);
      if (!pick.isShutter || pick.mac.isEmpty()) {
        webServer.send(404, "application/json", "{\"ok\":false,\"error\":\"No AB Shutter3 or BLE HID button found. Switch it ON and retry.\",\"scan\":" + scanJson + "}");
        return;
      }
      mac = pick.mac;
      addrType = pick.addrType;
      if (name.isEmpty()) name = pick.name;
    }
    bool ok = bleConnectAndSubscribe(mac, (uint8_t)addrType, name);
    String resp = String("{\"ok\":") + (ok ? "true" : "false") + ",\"ble\":" + buildBleStatusJson() + "}";
    webServer.send(ok ? 200 : 502, "application/json", resp);
  });
  webServer.on("/ble/forget", HTTP_POST, []() {
    if (bleClient && bleClient->isConnected()) bleClient->disconnect();
    bleConnected = false;
    clearBleShutterConfig();
    webServer.send(200, "application/json", "{\"ok\":true,\"ble\":" + buildBleStatusJson() + "}");
  });
#endif
  webServer.on("/push/test", HTTP_POST, []() {
    if (pushCfg.url.isEmpty()) {
      webServer.send(400, "application/json", "{\"ok\":false,\"error\":\"push_url not configured\"}");
      return;
    }
    if (WiFi.status() != WL_CONNECTED) {
      webServer.send(503, "application/json", "{\"ok\":false,\"error\":\"Wi-Fi not connected\"}");
      return;
    }
    uint8_t testJpg[168];
    testJpg[0] = 0xFF; testJpg[1] = 0xD8; testJpg[2] = 0xFF; testJpg[3] = 0xE0;
    for (size_t i = 4; i < sizeof(testJpg) - 2; i++) testJpg[i] = 0x42;
    testJpg[sizeof(testJpg) - 2] = 0xFF; testJpg[sizeof(testJpg) - 1] = 0xD9;

    uint32_t t0 = millis();
    int httpStatus = 0;
    String upErr;
    bool ok = uploadJpegToPocketCloud(testJpg, sizeof(testJpg), httpStatus, upErr);
    uint32_t elapsed = millis() - t0;
    String resp = String("{\"ok\":") + (ok ? "true" : "false") +
                  ",\"httpStatus\":" + String(httpStatus) +
                  ",\"elapsedMs\":" + String(elapsed) +
                  ",\"freeHeap\":" + String(ESP.getFreeHeap()) +
                  ",\"maxAllocHeap\":" + String(ESP.getMaxAllocHeap()) +
                  ",\"error\":\"" + jsonEscape(upErr) + "\"}";
    webServer.send(ok ? 200 : 502, "application/json", resp);
  });
  webServer.on("/scout/baud", HTTP_POST, []() {
    String body = webServer.arg("plain");
    bool autoMode = false;
    if (jsonGetBool(body, "auto", autoMode) && autoMode) {
      manualBaudPinned = false;
      baudLadderIdx = 0;
      fastFrameFailCount = 0;
      if (currentUartBaud != UART_BAUD) dropToSafeBootBaud();
      negotiateScoutBaud(BAUD_LADDER[baudLadderIdx]);
      webServer.send(200, "application/json",
                     "{\"ok\":true,\"auto\":true,\"uartBaud\":" + String(currentUartBaud) + "}");
      return;
    }
    uint32_t baud = 0;
    if (!jsonGetUInt(body, "baud", baud) ||
        (baud != 460800 && baud != 1000000 && baud != 1500000 && baud != 2000000)) {
      webServer.send(400, "application/json", "{\"ok\":false,\"error\":\"baud must be 460800, 1000000, 1500000, or 2000000\"}");
      return;
    }
    manualBaudPinned = true;
    if (baud == 460800) {
      dropToSafeBootBaud();
      webServer.send(200, "application/json", "{\"ok\":true,\"uartBaud\":460800,\"pinned\":true}");
      return;
    }
    if (currentUartBaud != UART_BAUD) dropToSafeBootBaud();
    bool ok = negotiateScoutBaud(baud);
    webServer.send(ok ? 200 : 502, "application/json",
                   String("{\"ok\":") + (ok ? "true" : "false") + ",\"uartBaud\":" + String(currentUartBaud) + ",\"pinned\":true}");
  });
  webServer.on("/scout/status", HTTP_GET, []() {
    String resp;
    if (scoutRpc("{\"c\":\"status\"}", resp, 3000)) webServer.send(200, "application/json", resp);
    else webServer.send(504, "application/json", "{\"ok\":false,\"error\":\"Scout UART timeout\"}");
  });
  webServer.on("/scout/cmd", HTTP_POST, []() {
    String body = webServer.arg("plain");
    body.trim();
    if (body.isEmpty()) {
      webServer.send(400, "application/json", "{\"ok\":false,\"error\":\"Empty JSON body\"}");
      return;
    }
    uint32_t timeoutMs = 20000;
    if (webServer.hasArg("timeout_ms")) {
      uint32_t t = (uint32_t)webServer.arg("timeout_ms").toInt();
      if (t >= 200 && t <= 60000) timeoutMs = t;
    }
    String resp;
    if (scoutRpc(body, resp, timeoutMs)) webServer.send(200, "application/json", resp);
    else webServer.send(504, "application/json", "{\"ok\":false,\"error\":\"Scout UART timeout\"}");
  });
  webServer.on("/scout/frame", HTTP_POST, []() {
    String body = webServer.arg("plain");
    body.trim();
    if (body.isEmpty()) {
      webServer.send(400, "application/json", "{\"ok\":false,\"error\":\"Empty body\"}");
      return;
    }
    if (webServer.arg("ack") == "1") {
      String resp;
      if (scoutRpc(body, resp, 400)) webServer.send(200, "application/json", resp);
      else webServer.send(504, "application/json", "{\"ok\":false,\"error\":\"timeout\"}");
    } else {
      Serial2.println(body);
      webServer.send(200, "application/json", "{\"ok\":true,\"queued\":true}");
    }
  });
  webServer.on("/scout/estop", HTTP_POST, []() {
    estopLedUntilMs = millis() + 2000;
    String resp;
    if (scoutRpc("{\"c\":\"drone_estop\"}", resp, 1500)) webServer.send(200, "application/json", resp);
    else webServer.send(504, "application/json", "{\"ok\":false,\"error\":\"Scout UART timeout\"}");
  });
  webServer.on("/config", HTTP_POST, []() {
    String body = webServer.arg("plain");
    String sVal;
    if (jsonGetString(body, "ssid", sVal) && !sVal.isEmpty()) {
      cfg.ssid = sVal;
      saveBridgeValue("ssid", sVal);
    }
    if (jsonGetString(body, "pass", sVal)) {
      cfg.pass = sVal;
      saveBridgeValue("pass", sVal);
    }
    if (jsonGetString(body, "ssid2", sVal)) {
      cfg.ssid2 = sVal;
      saveBridgeValue("ssid2", sVal);
    }
    if (jsonGetString(body, "pass2", sVal)) {
      cfg.pass2 = sVal;
      saveBridgeValue("pass2", sVal);
    }
    String mode;
    if (jsonGetString(body, "uart_mode", mode) && (mode == "grove" || mode == "header")) {
      cfg.uartMode = mode;
      saveBridgeValue("uart_mode", mode);
      initBridgeUart(true, cfg.uartMode);
    }
    bool pushEn = pushCfg.enabled;
    if (jsonGetBool(body, "push_enabled", pushEn)) {
      pushCfg.enabled = pushEn;
      saveBridgeBool("push_en", pushEn);
      pushConsecFail = 0;
      pushLastAttemptMs = 0;
      if (!pushEn) closePersistUploadClient();
    }
    if (jsonGetString(body, "push_url", sVal)) {
      pushCfg.url = sVal;
      saveBridgeValue("push_url", sVal);
      closePersistUploadClient();
    }
    if (jsonGetString(body, "push_token", sVal)) {
      pushCfg.token = sVal;
      saveBridgeValue("push_tok", sVal);
    }
    uint32_t pushMs = pushCfg.intervalMs;
    if (jsonGetUInt(body, "push_interval_ms", pushMs)) {
      if (pushMs < 150) pushMs = 150;
      if (pushMs > 30000) pushMs = 30000;
      pushCfg.intervalMs = pushMs;
      saveBridgeUInt("push_ms", pushMs);
    }
    if (jsonGetString(body, "push_source_type", sVal) && !sVal.isEmpty()) {
      pushCfg.sourceType = sVal;
      saveBridgeValue("push_src", sVal);
    }
    if (jsonGetString(body, "push_source_label", sVal) && !sVal.isEmpty()) {
      pushCfg.sourceLabel = sVal;
      saveBridgeValue("push_lbl", sVal);
    }
    bool reboot = false;
    jsonGetBool(body, "reboot", reboot);
    webServer.send(200, "application/json", "{\"ok\":true}");
    if (reboot) { delay(200); ESP.restart(); }
  });

  webServer.begin();
  updateProxyLed();
  Serial.println("Type HELP for serial CLI.");
}

void loop() {
  feedBridgeWatchdog();
  pollSerialCli(cfg, true, printProxyStatus);
  webServer.handleClient();
  if (setupApActive) dnsServer.processNextRequest();

  // Fast-path UDP -> UART frame relay on :4210
  if (!selfOta.active && !scoutOta.active && !uartBusy) {
    int pktLen = udpRelay.parsePacket();
    if (pktLen > 0 && pktLen < 512) {
      char buf[514];
      int n = udpRelay.read(buf, sizeof(buf) - 2);
      if (n > 0) {
        buf[n] = '\n';
        buf[n + 1] = '\0';
        Serial2.write((const uint8_t *)buf, n + 1);
      }
    }
  }

  // Background keepalive ping every 2.5s to verify wired Scout link & alternate bauds to rescue mismatches
  if (!selfOta.active && !scoutOta.active && !uartBusy && (millis() - lastPingMs) > 2500) {
    lastPingMs = millis();
    String resp;
    if (scoutRpc("{\"c\":\"ping\"}", resp, 1200)) {
      scoutLastSummary = resp;
      uartFailStreak = 0;
      noteScoutBtnSeqFromJson(resp);
    } else {
      uartFailStreak++;
      if ((millis() - scoutLastSeenMs) > 7000) {
        scoutLinked = false;
      }
      if (uartFailStreak >= 2) {
        uint32_t nextBaud = (currentUartBaud == UART_BAUD) ? UART_FAST_BAUD : UART_BAUD;
        setBridgeUartBaud(nextBaud);
        uartFailStreak = 0;
      }
    }
  }

  if (!manualBaudPinned && scoutLinked && currentUartBaud == UART_BAUD &&
      !selfOta.active && !scoutOta.active && !uartBusy &&
      (lastBaudNegotiateMs == 0 ? millis() > 4000 : (millis() - lastBaudNegotiateMs) > 15000)) {
    lastBaudNegotiateMs = millis();
    negotiateScoutBaud(UART_FAST_BAUD);
  }

  if (selfOta.active) {
    if (persistTls || persistHttp) closePersistUploadClient();
#ifdef ENABLE_BLE_SHUTTER
    bleShutdownForOta();
#endif
  }

#ifdef ENABLE_BLE_SHUTTER
  pollBleShutter(setupApActive || selfOta.active || scoutOta.active || uartBusy);
  if (bleShutterPending && !setupApActive && !pushCfg.url.isEmpty() && WiFi.status() == WL_CONNECTED && scoutLinked &&
      !selfOta.active && !scoutOta.active && !uartBusy) {
    bleShutterPending = false;
    String dummy;
    runSjcamCaptureSave(blePendingTrigger.c_str(), dummy);
  }
#endif

  // Pending physical button snapshot capture (C300 port 3333 event)
  if (!setupApActive && localBtnCapturePending && !pushCfg.url.isEmpty() && WiFi.status() == WL_CONNECTED && scoutLinked &&
      !selfOta.active && !scoutOta.active && !uartBusy) {
    localBtnCapturePending = false;
    String dummy;
    runSjcamCaptureSave("c300-button", dummy);
  }

  // Periodic Pocket SJCAM HTTPS Uploader
  if (!setupApActive && pushCfg.enabled && !pushCfg.url.isEmpty() && WiFi.status() == WL_CONNECTED && scoutLinked &&
      !selfOta.active && !scoutOta.active && !uartBusy) {
    uint32_t cadence = (pushConsecFail >= 3) ? max(pushCfg.intervalMs, (uint32_t)5000) : pushCfg.intervalMs;
    if (pushLastAttemptMs == 0 || (millis() - pushLastAttemptMs) >= cadence) {
      String dummy;
      runSjcamPushOnce(dummy);
    }
  }

  // Front U-Button: short press = Save SJCAM capture (when push URL set) or Drone E-STOP, 3s hold = reboot Proxy
  static bool btnDown = false;
  static uint32_t btnDownMs = 0;
  bool pressed = (digitalRead(BTN_PIN) == LOW);
  if (pressed && !btnDown) {
    btnDown = true;
    btnDownMs = millis();
  } else if (!pressed && btnDown) {
    uint32_t held = millis() - btnDownMs;
    btnDown = false;
    if (held >= 3000) {
      ESP.restart();
    } else if (held >= 40) {
      if (!pushCfg.url.isEmpty()) {
        String dummy;
        runSjcamCaptureSave("echo-button", dummy);
      } else {
        estopLedUntilMs = millis() + 2000;
        String resp;
        scoutRpc("{\"c\":\"drone_estop\"}", resp, 1000);
      }
    }
  }

  // Reconnect Wi-Fi or run non-disruptive Setup AP when away from saved networks
  static uint32_t lastWifiCheckMs = 0;
  static uint32_t wifiLostSinceMs = 0;
  if (WiFi.status() == WL_CONNECTED) {
    wifiLostSinceMs = 0;
    if (setupApActive) {
      stopSetupAp();
      markAppValidOnce();
      if (!mdnsStarted && MDNS.begin(cfg.hostname.c_str())) {
        mdnsStarted = true;
        MDNS.addService("http", "tcp", 80);
        MDNS.addService("udp", "udp", 4210);
      }
    }
  } else if (wifiLostSinceMs == 0) {
    wifiLostSinceMs = millis();
  }

  if (setupApActive) {
    if (!selfOta.active && !scoutOta.active && WiFi.softAPgetStationNum() == 0 &&
        (!cfg.ssid.isEmpty() || !cfg.ssid2.isEmpty()) && (millis() - setupApLastRetryMs) > 30000) {
      setupApLastRetryMs = millis();
      if (connectWifiWithFallback(cfg, 4500, false, true)) {
        stopSetupAp();
        wifiLostSinceMs = 0;
        markAppValidOnce();
        if (!mdnsStarted && MDNS.begin(cfg.hostname.c_str())) {
          mdnsStarted = true;
          MDNS.addService("http", "tcp", 80);
          MDNS.addService("udp", "udp", 4210);
        }
      }
    }
  } else if (!selfOta.active && !scoutOta.active && (!cfg.ssid.isEmpty() || !cfg.ssid2.isEmpty()) &&
             (millis() - lastWifiCheckMs) > 5000) {
    lastWifiCheckMs = millis();
    if (WiFi.status() != WL_CONNECTED) {
      connectWifiWithFallback(cfg, 6000, false, false);
      if (WiFi.status() == WL_CONNECTED) {
        wifiLostSinceMs = 0;
        markAppValidOnce();
        if (!mdnsStarted && MDNS.begin(cfg.hostname.c_str())) {
          mdnsStarted = true;
          MDNS.addService("http", "tcp", 80);
          MDNS.addService("udp", "udp", 4210);
        }
      } else if (wifiLostSinceMs > 0 && (millis() - wifiLostSinceMs) > 20000) {
        Serial.println("[wifi] Offline >20s; spinning up Setup AP...");
        startSetupAp();
      }
    }
  }

  updateProxyLed();
  delay(2);
}
