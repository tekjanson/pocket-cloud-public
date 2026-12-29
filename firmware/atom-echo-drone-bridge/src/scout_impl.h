#pragma once

#include "bridge_common.h"
#include <WiFiUdp.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <lwip/netif.h>
#include <lwip/pbuf.h>
#include <lwip/tcpip.h>

static BridgeConfig cfg;
static WebServer webServer(80);
static WiFiUDP droneUdp;
static WiFiUDP probeUdp;
static WiFiUDP keepAwakeUdp;
static WiFiClient ctpClient;
static LocalOtaState selfOta;

static bool mdnsStarted = false;
static String wifiMode = "offline"; // "home", "drone", "sjcam", "offline"
static String bridgeMode = "drone"; // "drone" or "sjcam"
static String camSsid = "";
static String camPass = "12345678";
static String camIp = "192.168.1.254";
static uint16_t camPort = 554;
static String sjcamLastFmt = "jpeg";
static bool sjcamScanRunning = false;
static uint32_t lastSjcamScanMs = 0;
static String detectedCamSsid = "";
static constexpr size_t SJCAM_JPEG_CAP = 98304;
static constexpr size_t SJCAM_STREAM_CAP = 65536;
static constexpr size_t SJCAM_IDR_CAP = 57344;
static uint8_t *sjcamJpegBuf = nullptr;
static size_t sjcamLastLen = 0;

static WiFiClient rtspCli;
static bool rtspActive = false;
static String rtspContentBase = "";
static String rtspSessionId = "";
static uint8_t *rtspRtpBuf = nullptr;
static uint8_t rtspSpsPpsBuf[256] = {0};
static size_t rtspSpsPpsLen = 0;
static uint8_t *sjcamStreamBuf = nullptr;
static size_t sjcamStreamLen = 0;
static String rtspLastErr = "";
static uint8_t *sjcamTxPtr = nullptr;
static size_t sjcamTxLen = 0;
static bool sjcamChunkBusy = false;
static uint32_t sjcamChunkBusyMs = 0;
static bool rtspNeedIdr = true;
static bool rtspInIdrSlice = false;
static size_t rtspCurIdrStart = 0;
static bool rtspInPFu = false;
static bool sjcamStreamHasIdr = false;
static size_t sjcamCompleteLen = 0;
static uint32_t rtspLastDataMs = 0;
static uint32_t rtspLastOpenTryMs = 0;
static uint32_t rtspFrames = 0;
static uint32_t rtspIdrSeq = 0;
static uint32_t rtspLastSentIdrSeq = 0;
static uint8_t rtspConnFailStreak = 0;
enum RtspParseState : uint8_t { RTSP_ST_IDLE = 0, RTSP_ST_HDR3, RTSP_ST_PKT, RTSP_ST_SKIP, RTSP_ST_TEXT };
static RtspParseState rtspParseState = RTSP_ST_IDLE;
static uint8_t rtspHdr3[3] = {0};
static uint8_t rtspHdrGot = 0;
static size_t rtspPktNeed = 0;
static size_t rtspPktGot = 0;
static uint32_t rtspTextWin = 0;
static size_t rtspTextSkipped = 0;
static bool rtspTextFirstLineDone = false;
static String rtspTextStatus = "";

static WiFiClient nvtEventCli;
static uint32_t nvtLastConnTryMs = 0;
static uint32_t nvtConnectedAtMs = 0;
static String nvtRxBuf = "";
static String lastNvtXml = "";
static uint32_t btnSeq = 0;
static uint32_t lastBtnMs = 0;
static uint32_t btnLedUntilMs = 0;
static String btnEvent = "";
static String lastDroneSsid = "";
static String lastDronePass = "";
static bool droneKeepAwake = true;
static uint32_t lastKeepAwakeMs = 0;
static uint32_t lastKeepAwakeUdpMs = 0;
static uint32_t lastKeepAwakeHbMs = 0;
static uint32_t lastKeepAliveAckMs = 0;
static uint32_t lastReconnectTryMs = 0;
static bool keepAwakeUdpBound = false;
static bool keepAwakeInitSent = false;
static uint32_t keepAwakeUdpTx = 0;
static uint32_t keepAwakeCtpTx = 0;
static uint32_t lastCtpRxMs = 0;
static uint32_t lastStreamReopenMs = 0;
static bool ctpFlightMirror = true;
static uint32_t lastCtpFlightMs = 0;
static String ctpFlightAck = "";
static uint32_t lastUartRxMs = 0;
static bool pendingRestart = false;
static bool skipUartReply = false;
static bool uartOtaActive = false;
static uint32_t uartOtaWritten = 0;
static uint32_t estopFlashUntilMs = 0;

// Jieli AC79 CTP + MJPEG video receiver state + lwIP netif IPv4 fragment reassembler
static constexpr size_t JPEG_BUF_CAP = 49152; // 48 KB each
static constexpr size_t IP_REASS_CAP = 24576; // 24 KB UDP payload (> 16 IP fragments)
static struct {
  volatile bool open = false;
  IPAddress ip;
  uint16_t ctpPort = 3333;
  uint16_t udpPort1 = 2224;
  uint16_t udpPort2 = 2225;
  uint16_t udpPort3 = 6666;
  volatile uint16_t activePort = 0;
  uint8_t camera = 0;
  uint32_t lastKeepAliveMs = 0;
  volatile uint32_t pkts = 0;
  volatile uint32_t frames = 0;
  volatile uint32_t lastFrameMs = 0;
  volatile uint32_t ipFrags = 0;
  volatile uint32_t ipReassDone = 0;
  volatile int detectedHdrLen = -1;
  bool assembling = false;
  bool wanted = false;
  uint16_t wantedW = 320;
  uint16_t wantedH = 240;
  uint8_t wantedFps = 25;
  size_t workLen = 0;
  volatile size_t readyLen = 0;
  uint8_t *workJpeg = nullptr;
  uint8_t *readyJpeg = nullptr;
  uint8_t *ipReassBuf = nullptr;
  SemaphoreHandle_t readyMux = nullptr;
  uint8_t lastHdrBytes[24] = {0};
  volatile uint8_t lastHdrLen = 0;
  String lastCtp;
  String lastCtpNotify;
} jvideo;

static uint32_t lastSnapFrameSeq = 0;

static struct netif *hookedNetif = nullptr;
static netif_input_fn origNetifInput = nullptr;
static uint16_t ipReassId = 0;
static uint16_t ipReassPort = 0;
static size_t ipReassGot = 0;
static size_t ipReassEnd = 0;
static bool ipReassHasEnd = false;
static bool ipReassMatch = false;
static uint8_t singleUdpBuf[1600];

// Active UDP drone flight control stream
static struct {
  bool active = false;
  bool estop = false;
  IPAddress ip;
  uint16_t port = 8800;
  uint16_t localPort = 0;
  uint16_t hbPort = 0;
  uint32_t hz = 20;
  uint32_t watchdogMs = 1500;
  uint32_t lastTxMs = 0;
  uint32_t lastHbMs = 0;
  uint32_t lastFrameMs = 0;
  uint32_t txCount = 0;
  uint32_t rxCount = 0;
  uint8_t frame[128] = {0};
  size_t frameLen = 0;
  uint8_t neutral[128] = {0};
  size_t neutralLen = 0;
  uint8_t estopPkt[128] = {0};
  size_t estopLen = 0;
  uint8_t hbPkt[64] = {0};
  size_t hbLen = 0;
  String lastRxHex;
} dstream;

static String buildScoutStatusJson(bool compact = false) {
  String j = "{";
  j += "\"ok\":true";
  j += ",\"role\":\"scout\"";
  j += ",\"fw\":\"" + String(FW_VERSION) + "\"";
  j += ",\"wifiMode\":\"" + wifiMode + "\"";
  j += ",\"bridgeMode\":\"" + bridgeMode + "\"";
  j += ",\"ssid\":\"" + jsonEscape(WiFi.SSID()) + "\"";
  j += ",\"ip\":\"" + WiFi.localIP().toString() + "\"";
  j += ",\"gw\":\"" + WiFi.gatewayIP().toString() + "\"";
  j += ",\"rssi\":" + String(WiFi.status() == WL_CONNECTED ? WiFi.RSSI() : 0);
  j += ",\"streaming\":" + String(dstream.active ? "true" : "false");
  j += ",\"uartBaud\":" + String(currentUartBaud);
  j += ",\"btnSeq\":" + String(btnSeq);
  j += ",\"btnEvent\":\"" + jsonEscape(btnEvent) + "\"";
  if (!compact) {
    j += ",\"hostname\":\"" + jsonEscape(cfg.hostname) + "\"";
    j += ",\"mac\":\"" + WiFi.macAddress() + "\"";
    j += ",\"homeSsid\":\"" + jsonEscape(cfg.ssid) + "\"";
    j += ",\"uartMode\":\"" + cfg.uartMode + "\"";
    j += ",\"runningPartition\":\"" + getRunningPartitionLabel() + "\"";
    j += ",\"failbackSec\":" + String(cfg.failbackSec);
    j += ",\"keepAwake\":" + String(droneKeepAwake ? "true" : "false");
    j += ",\"keepAwakeUdpTx\":" + String(keepAwakeUdpTx);
    j += ",\"keepAwakeCtpTx\":" + String(keepAwakeCtpTx);
    j += ",\"ctpAgeMs\":" + String((ctpClient.connected() && lastCtpRxMs > 0) ? (millis() - lastCtpRxMs) : 0);
    j += ",\"targetSsid\":\"" + jsonEscape(lastDroneSsid) + "\"";
    j += ",\"camSsid\":\"" + jsonEscape(camSsid) + "\"";
    j += ",\"detectedCamSsid\":\"" + jsonEscape(detectedCamSsid) + "\"";
    j += ",\"camIp\":\"" + jsonEscape(camIp) + "\"";
    j += ",\"camPort\":" + String(camPort);
    j += ",\"rtspActive\":" + String(rtspActive ? "true" : "false");
    j += ",\"rtspFrames\":" + String(rtspFrames);
    j += ",\"rtspErr\":\"" + jsonEscape(rtspLastErr) + "\"";
    j += ",\"nvtConnected\":" + String(nvtEventCli.connected() ? "true" : "false");
    j += ",\"btnSeq\":" + String(btnSeq);
    j += ",\"btnEvent\":\"" + jsonEscape(btnEvent) + "\"";
    j += ",\"lastNvtXml\":\"" + jsonEscape(lastNvtXml) + "\"";
    j += ",\"ctpConnected\":" + String(ctpClient.connected() ? "true" : "false");
    j += ",\"ctpFlightAck\":\"" + jsonEscape(ctpFlightAck) + "\"";
    j += ",\"txCount\":" + String(dstream.txCount);
    j += ",\"rxCount\":" + String(dstream.rxCount);
    j += ",\"estop\":" + String(dstream.estop ? "true" : "false");
    j += ",\"lastRxHex\":\"" + dstream.lastRxHex + "\"";
    j += ",\"video\":{\"open\":" + String(jvideo.open ? "true" : "false") +
         ",\"wanted\":" + String(jvideo.wanted ? "true" : "false") +
         ",\"camera\":" + String(jvideo.camera) +
         ",\"pkts\":" + String(jvideo.pkts) +
         ",\"frames\":" + String(jvideo.frames) +
         ",\"ipFrags\":" + String(jvideo.ipFrags) +
         ",\"ipReass\":" + String(jvideo.ipReassDone) +
         ",\"port\":" + String(jvideo.activePort) +
         ",\"readyLen\":" + String(jvideo.readyLen) +
         ",\"hdrLen\":" + String(jvideo.detectedHdrLen) +
         ",\"lastHdr\":\"" + bytesToHex(jvideo.lastHdrBytes, jvideo.lastHdrLen) + "\"" +
         ",\"ctpNotify\":\"" + jsonEscape(jvideo.lastCtpNotify) + "\"}";
    j += ",\"freeHeap\":" + String(ESP.getFreeHeap());
    j += ",\"uptimeSec\":" + String(millis() / 1000UL);
    j += ",\"otaUrl\":\"http://" + WiFi.localIP().toString() + "/update\"";
  }
  j += "}";
  return j;
}

static void printScoutStatus() {
  Serial.println(buildScoutStatusJson(false));
}

static void updateScoutLed() {
  if (selfOta.active || uartOtaActive) {
    bool blink = ((millis() / 160) % 2) == 0;
    setLedRgb(blink ? 220 : 20, 0, blink ? 220 : 20);
    return;
  }
  if (millis() < btnLedUntilMs) {
    setLedRgb(255, 255, 255);
    return;
  }
  if (dstream.estop || millis() < estopFlashUntilMs) {
    bool blink = ((millis() / 140) % 2) == 0;
    setLedRgb(blink ? 255 : 40, 0, 0);
    return;
  }
  if (dstream.active) {
    bool blink = ((millis() / 180) % 2) == 0;
    setLedRgb(0, blink ? 255 : 60, 0);
    return;
  }
  if (wifiMode == "sjcam") {
    if (WiFi.status() == WL_CONNECTED) {
      // Solid TEAL: connected to SJCAM C300 AP
      setLedRgb(0, 220, 110);
    } else {
      bool blink = ((millis() / 250) % 2) == 0;
      setLedRgb(0, blink ? 200 : 25, blink ? 100 : 12);
    }
    return;
  }
  if (wifiMode == "drone" && WiFi.status() == WL_CONNECTED) {
    // Solid GREEN: connected to drone Wi-Fi AP
    setLedRgb(0, 220, 0);
    return;
  }
  if (wifiMode == "home" && WiFi.status() == WL_CONNECTED) {
    // Solid ORANGE: connected to home Wi-Fi (OTA / idle)
    setLedRgb(255, 95, 0);
    return;
  }
  bool blink = ((millis() / 250) % 2) == 0;
  setLedRgb(blink ? 220 : 0, blink ? 160 : 0, 0);
}

static void stopDroneStream(bool sendEstopIfConfigured) {
  if (sendEstopIfConfigured && dstream.active && dstream.estopLen > 0) {
    for (int i = 0; i < 5; i++) {
      droneUdp.beginPacket(dstream.ip, dstream.port);
      droneUdp.write(dstream.estopPkt, dstream.estopLen);
      droneUdp.endPacket();
      delay(15);
    }
  }
  if (dstream.active) {
    droneUdp.stop();
  }
  dstream.active = false;
}

static bool sendCtpPacket(const String &topic, const String &payload) {
  if (!ctpClient.connected()) return false;
  uint16_t tlen = (uint16_t)topic.length();
  uint32_t plen = (uint32_t)payload.length();
  uint8_t hdr[6] = {
      'C', 'T', 'P', ':',
      (uint8_t)(tlen & 0xFF),
      (uint8_t)((tlen >> 8) & 0xFF)
  };
  uint8_t lenBuf[4] = {
      (uint8_t)(plen & 0xFF),
      (uint8_t)((plen >> 8) & 0xFF),
      (uint8_t)((plen >> 16) & 0xFF),
      (uint8_t)((plen >> 24) & 0xFF)
  };
  ctpClient.write(hdr, 6);
  ctpClient.write((const uint8_t *)topic.c_str(), tlen);
  ctpClient.write(lenBuf, 4);
  if (plen > 0) ctpClient.write((const uint8_t *)payload.c_str(), plen);
  ctpClient.flush();
  return true;
}

static String drainCtpSummary(uint32_t waitMs, size_t maxKeep = 260) {
  String out;
  uint32_t t0 = millis();
  size_t totalRead = 0;
  while ((millis() - t0) < waitMs && totalRead < 2048) {
    if (!ctpClient.available()) {
      delay(4);
      continue;
    }
    while (ctpClient.available() && totalRead < 2048) {
      char c = (char)ctpClient.read();
      lastCtpRxMs = millis();
      totalRead++;
      if (out.length() < maxKeep) {
        out += (c >= 0x20 && c < 0x7F) ? c : ' ';
      }
    }
    delay(8);
  }
  return out;
}

static bool ensureCtpConnected(uint32_t waitBurstMs = 300) {
  if (WiFi.status() != WL_CONNECTED) return false;
  if (ctpClient.connected()) return true;
  IPAddress target = WiFi.gatewayIP();
  if (target == IPAddress(0, 0, 0, 0)) return false;
  if (!ctpClient.connect(target, 3333, 1800)) return false;
  sendCtpPacket("APP_ACCESS", "{\"op\":\"PUT\",\"param\":{\"type\":\"0\",\"ver\":\"25\"}}");
  drainCtpSummary(waitBurstMs, 180);
  return true;
}

static void sendCtpFlightFrame(const uint8_t *frame, size_t len) {
  if (!ctpFlightMirror || !frame || len == 0) return;
  if (!ensureCtpConnected(150)) return;
  String hex = bytesToHex(frame, len);
  String payload = "{\"op\":\"PUT\",\"param\":{\"DRONE_DATA\":\"" + hex + "\"}}";
  sendCtpPacket("FLIGHT_CONTROL", payload);
}

static uint32_t jieliCurSeq = 0;
static uint32_t jieliDoneSeq = 0;
static bool jieliAnyDone = false;
static uint32_t jieliBytesGot = 0;

static void removeJieliNetifHook() {
  jvideo.open = false;
  delay(20);
  ipReassMatch = false;
  ipReassHasEnd = false;
}

static void closeJieliVideo() {
  if (jvideo.open && ctpClient.connected()) {
    const char *closeTopic = (jvideo.camera == 1) ? "CLOSE_PULL_RT_STREAM" : "CLOSE_RT_STREAM";
    sendCtpPacket(closeTopic, "{\"op\":\"PUT\",\"param\":{\"status\":\"1\"}}");
    delay(40);
  }
  jvideo.open = false;
  removeJieliNetifHook();
  jvideo.assembling = false;
  jvideo.workLen = 0;
  jieliAnyDone = false;
  jieliCurSeq = 0;
  jieliDoneSeq = 0;
  jieliBytesGot = 0;
}

static void freeJieliBuffers() {
  if (jvideo.workJpeg) { free(jvideo.workJpeg); jvideo.workJpeg = nullptr; }
  if (jvideo.readyJpeg) { free(jvideo.readyJpeg); jvideo.readyJpeg = nullptr; }
  if (jvideo.ipReassBuf) { free(jvideo.ipReassBuf); jvideo.ipReassBuf = nullptr; }
  jvideo.readyLen = 0;
  jvideo.workLen = 0;
}

static void closeSjcamRtspSession() {
  if (rtspCli.connected()) {
    if (!rtspSessionId.isEmpty() && !rtspContentBase.isEmpty()) {
      rtspCli.print("TEARDOWN " + rtspContentBase + " RTSP/1.0\r\nCSeq: 4\r\nSession: " + rtspSessionId + "\r\n\r\n");
      rtspCli.flush();
    }
    rtspCli.stop();
  }
  rtspActive = false;
  rtspSessionId = "";
  rtspContentBase = "";
  rtspNeedIdr = true;
  rtspInIdrSlice = false;
  rtspInPFu = false;
  sjcamStreamHasIdr = false;
  sjcamStreamLen = 0;
  sjcamCompleteLen = 0;
  rtspCurIdrStart = 0;
  rtspIdrSeq = 0;
  rtspLastSentIdrSeq = 0;
  rtspParseState = RTSP_ST_IDLE;
  rtspHdrGot = 0;
  rtspPktNeed = 0;
  rtspPktGot = 0;
  rtspTextWin = 0;
  rtspTextSkipped = 0;
  rtspTextFirstLineDone = false;
  rtspTextStatus = "";
}

static void freeSjcamBuffer() {
  closeSjcamRtspSession();
  nvtEventCli.stop();
  sjcamChunkBusy = false;
  sjcamTxPtr = nullptr;
  sjcamTxLen = 0;
  if (sjcamJpegBuf) { free(sjcamJpegBuf); sjcamJpegBuf = nullptr; }
  if (sjcamStreamBuf) { free(sjcamStreamBuf); sjcamStreamBuf = nullptr; }
  if (rtspRtpBuf) { free(rtspRtpBuf); rtspRtpBuf = nullptr; }
  sjcamLastLen = 0;
  sjcamStreamLen = 0;
  sjcamCompleteLen = 0;
}

static bool isSjcamSsid(const String &rawSsid) {
  String s = rawSsid;
  s.toLowerCase();
  return s.indexOf("sjcam") >= 0 || s.indexOf("c300") >= 0 || s.indexOf("novatek") >= 0 || s.startsWith("nvt");
}

static void ensureSjcamLiveview(IPAddress target) {
  WiFiClient cli;
  if (!cli.connect(target, 80, 1200)) return;
  cli.print("GET /?custom=1&cmd=2015&par=1 HTTP/1.1\r\nHost: " + target.toString() + "\r\nConnection: close\r\n\r\n");
  uint32_t t0 = millis();
  while ((millis() - t0) < 350) {
    feedBridgeWatchdog();
    while (cli.available()) cli.read();
    if (!cli.connected()) break;
    delay(5);
  }
  cli.stop();
}

static bool rtspReadHeadersAndBody(WiFiClient &cli, String &hdrOut, String &bodyOut, uint32_t timeoutMs) {
  hdrOut = "";
  bodyOut = "";
  uint32_t t0 = millis();
  while ((millis() - t0) < timeoutMs) {
    feedBridgeWatchdog();
    if (cli.available() > 0) {
      hdrOut += (char)cli.read();
      if (hdrOut.endsWith("\r\n\r\n")) break;
      if (hdrOut.length() > 3072) return false;
    } else {
      if (!cli.connected()) return false;
      delay(2);
    }
  }
  if (!hdrOut.endsWith("\r\n\r\n")) return false;
  String low = hdrOut;
  low.toLowerCase();
  int clIdx = low.indexOf("content-length:");
  size_t contentLen = 0;
  if (clIdx >= 0) {
    int lineEnd = low.indexOf('\n', clIdx);
    String val = (lineEnd > clIdx) ? low.substring(clIdx + 15, lineEnd) : low.substring(clIdx + 15);
    val.trim();
    contentLen = (size_t)val.toInt();
  }
  if (contentLen > 4096) contentLen = 4096;
  while (bodyOut.length() < contentLen && (millis() - t0) < timeoutMs) {
    feedBridgeWatchdog();
    if (cli.available() > 0) {
      bodyOut += (char)cli.read();
    } else {
      if (!cli.connected()) break;
      delay(2);
    }
  }
  return bodyOut.length() >= contentLen;
}

static int rtspReadExact(WiFiClient &cli, uint8_t *dst, size_t need, uint32_t timeoutMs) {
  size_t got = 0;
  uint32_t t0 = millis();
  while (got < need && (millis() - t0) < timeoutMs) {
    feedBridgeWatchdog();
    int avail = cli.available();
    if (avail > 0) {
      size_t want = need - got;
      if ((size_t)avail < want) want = (size_t)avail;
      int n = cli.read(dst + got, want);
      if (n > 0) got += (size_t)n;
    } else {
      if (!cli.connected() && !cli.available()) break;
      delay(2);
    }
  }
  return (got == need) ? (int)got : -1;
}

static bool ensureSjcamRtspBuffers() {
  if (!sjcamStreamBuf) {
    closeJieliVideo();
    freeJieliBuffers();
    if (sjcamJpegBuf) { free(sjcamJpegBuf); sjcamJpegBuf = nullptr; }
    sjcamStreamBuf = (uint8_t *)malloc(SJCAM_STREAM_CAP);
    if (!sjcamStreamBuf) return false;
  }
  if (!rtspRtpBuf) {
    rtspRtpBuf = (uint8_t *)malloc(2048);
    if (!rtspRtpBuf) return false;
  }
  return true;
}

static bool openSjcamRtspSession(IPAddress target, uint16_t port, String &errOut) {
  errOut = "";
  closeSjcamRtspSession();
  if (!ensureSjcamRtspBuffers()) {
    errOut = "oom_sjcam_buf";
    return false;
  }
  if (port == 0) port = 554;
  if (!rtspCli.connect(target, port, 1200)) {
    errOut = "connect_failed";
    rtspConnFailStreak++;
    return false;
  }
  rtspCli.setNoDelay(true);

  String baseUrl = "rtsp://" + target.toString() + ((port != 554 && port != 0) ? (":" + String(port)) : String("")) + "/live";
  rtspCli.print("DESCRIBE " + baseUrl + " RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: pocket-cloud-echo-bridge/" + String(FW_VERSION) + "\r\nAccept: application/sdp\r\n\r\n");

  String hdr, body;
  if (!rtspReadHeadersAndBody(rtspCli, hdr, body, 1200) || hdr.indexOf(" 200 ") < 0) {
    rtspCli.stop();
    errOut = "rtsp_describe_failed";
    rtspConnFailStreak++;
    return false;
  }

  rtspContentBase = baseUrl + "/";
  String lowDescHdr = hdr;
  lowDescHdr.toLowerCase();
  int cbIdx = lowDescHdr.indexOf("content-base:");
  if (cbIdx >= 0) {
    int cbEnd = hdr.indexOf('\n', cbIdx);
    String candBase = (cbEnd > cbIdx) ? hdr.substring(cbIdx + 13, cbEnd) : hdr.substring(cbIdx + 13);
    candBase.trim();
    if (!candBase.isEmpty()) rtspContentBase = candBase;
  }
  String baseNoSlash = rtspContentBase;
  while (baseNoSlash.endsWith("/")) baseNoSlash.remove(baseNoSlash.length() - 1);

  rtspSpsPpsLen = 0;
  int spIdx = body.indexOf("sprop-parameter-sets=");
  if (spIdx >= 0) {
    int spStart = spIdx + 21;
    int spEnd = spStart;
    while (spEnd < (int)body.length()) {
      char c = body[spEnd];
      if (c == ';' || c == '\r' || c == '\n' || c == ' ') break;
      spEnd++;
    }
    String sprops = body.substring(spStart, spEnd);
    int cur = 0;
    while (cur <= (int)sprops.length()) {
      int comma = sprops.indexOf(',', cur);
      String b64 = (comma >= 0) ? sprops.substring(cur, comma) : sprops.substring(cur);
      b64.trim();
      if (!b64.isEmpty()) {
        size_t decLen = base64Decode(b64, rtspRtpBuf, 200);
        if (decLen > 0 && rtspSpsPpsLen + 4 + decLen <= sizeof(rtspSpsPpsBuf)) {
          rtspSpsPpsBuf[rtspSpsPpsLen++] = 0x00;
          rtspSpsPpsBuf[rtspSpsPpsLen++] = 0x00;
          rtspSpsPpsBuf[rtspSpsPpsLen++] = 0x00;
          rtspSpsPpsBuf[rtspSpsPpsLen++] = 0x01;
          memcpy(rtspSpsPpsBuf + rtspSpsPpsLen, rtspRtpBuf, decLen);
          rtspSpsPpsLen += decLen;
        }
      }
      if (comma < 0) break;
      cur = comma + 1;
    }
  }

  String trackCtrl = "track1";
  int mVid = body.indexOf("m=video");
  int ctrlIdx = body.indexOf("a=control:", mVid >= 0 ? mVid : 0);
  if (ctrlIdx >= 0) {
    int cStart = ctrlIdx + 10;
    int cEnd = body.indexOf('\n', cStart);
    String cand = (cEnd > cStart) ? body.substring(cStart, cEnd) : body.substring(cStart);
    cand.trim();
    if (!cand.isEmpty() && cand != "*") trackCtrl = cand;
  }
  String trackUrl = trackCtrl.startsWith("rtsp://")
                      ? trackCtrl
                      : (baseNoSlash + (trackCtrl.startsWith("/") ? trackCtrl : ("/" + trackCtrl)));

  rtspCli.print("SETUP " + trackUrl + " RTSP/1.0\r\nCSeq: 2\r\nUser-Agent: pocket-cloud-echo-bridge/" + String(FW_VERSION) + "\r\nTransport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n\r\n");
  if (!rtspReadHeadersAndBody(rtspCli, hdr, body, 1000) || hdr.indexOf(" 200 ") < 0) {
    rtspCli.stop();
    errOut = "rtsp_setup_failed";
    rtspConnFailStreak++;
    return false;
  }

  rtspSessionId = "";
  String lowHdr = hdr;
  lowHdr.toLowerCase();
  int sessIdx = lowHdr.indexOf("session:");
  if (sessIdx >= 0) {
    int sEnd = hdr.indexOf('\n', sessIdx);
    rtspSessionId = (sEnd > sessIdx) ? hdr.substring(sessIdx + 8, sEnd) : hdr.substring(sessIdx + 8);
    rtspSessionId.trim();
    int semi = rtspSessionId.indexOf(';');
    if (semi >= 0) rtspSessionId = rtspSessionId.substring(0, semi);
    rtspSessionId.trim();
  }

  String playReq = "PLAY " + rtspContentBase + " RTSP/1.0\r\nCSeq: 3\r\nUser-Agent: pocket-cloud-echo-bridge/" + String(FW_VERSION) + "\r\n";
  if (!rtspSessionId.isEmpty()) playReq += "Session: " + rtspSessionId + "\r\n";
  playReq += "\r\n";
  rtspCli.print(playReq);

  rtspActive = true;
  rtspNeedIdr = true;
  rtspInIdrSlice = false;
  rtspInPFu = false;
  rtspLastDataMs = millis();
  rtspConnFailStreak = 0;
  return true;
}

static void handleSjcamWifiAutoRejoin() {
  if (bridgeMode != "sjcam") return;
  WiFi.disconnect(false, false);
  if (camSsid.isEmpty() || camSsid.equalsIgnoreCase("auto")) {
    WiFi.mode(WIFI_STA);
    WiFi.setSleep(false);
    WiFi.scanDelete();
    WiFi.scanNetworks(true, false);
    sjcamScanRunning = true;
    lastSjcamScanMs = millis();
  } else {
    connectWifiCredentials(camSsid, camPass, cfg.hostname, 12000, false);
  }
  updateScoutLed();
}

static bool pumpSjcamRtspStream(uint8_t maxPackets = 16) {
  if (wifiMode != "sjcam" || WiFi.status() != WL_CONNECTED || uartOtaActive) return false;
  IPAddress target;
  if (camIp.isEmpty() || !target.fromString(camIp)) target = WiFi.gatewayIP();
  if (target == IPAddress(0, 0, 0, 0)) return false;

  uint32_t now = millis();
  if (!rtspActive || !rtspCli.connected()) {
    if (rtspActive) closeSjcamRtspSession();
    if ((now - rtspLastOpenTryMs) < 2000) return false;
    rtspLastOpenTryMs = now;
    String openErr;
    if (!openSjcamRtspSession(target, camPort, openErr)) {
      rtspLastErr = openErr;
      if (openErr == "connect_failed") {
        if (rtspConnFailStreak == 2) {
          ensureSjcamLiveview(target);
        } else if (rtspConnFailStreak >= 8) {
          rtspConnFailStreak = 0;
          handleSjcamWifiAutoRejoin();
        }
      }
      return false;
    }
    rtspLastErr = "";
  } else if (rtspLastDataMs > 0 && (now - rtspLastDataMs) > 4500) {
    closeSjcamRtspSession();
    return false;
  }

  auto streamAppendScSlice = [&](const uint8_t *src, size_t len) -> bool {
    if (sjcamStreamLen + 4 + len > SJCAM_STREAM_CAP) return false;
    sjcamStreamBuf[sjcamStreamLen++] = 0x00;
    sjcamStreamBuf[sjcamStreamLen++] = 0x00;
    sjcamStreamBuf[sjcamStreamLen++] = 0x00;
    sjcamStreamBuf[sjcamStreamLen++] = 0x01;
    memcpy(sjcamStreamBuf + sjcamStreamLen, src, len);
    sjcamStreamLen += len;
    return true;
  };
  auto streamAppendRaw = [&](const uint8_t *src, size_t len) -> bool {
    if (sjcamStreamLen + len > SJCAM_STREAM_CAP) return false;
    memcpy(sjcamStreamBuf + sjcamStreamLen, src, len);
    sjcamStreamLen += len;
    return true;
  };
  auto finalizeCompletedIdr = [&]() {
    rtspInIdrSlice = false;
    rtspNeedIdr = false;
    sjcamStreamHasIdr = true;
    sjcamCompleteLen = sjcamStreamLen;
    rtspIdrSeq++;
    rtspConnFailStreak = 0;
    rtspFrames++;
    rtspLastDataMs = millis();
  };

  bool gotAny = false;
  uint8_t pktsDone = 0;
  uint32_t pumpStart = millis();
  while (rtspCli.available() > 0 && (millis() - pumpStart) < 35 && pktsDone < maxPackets) {
    feedBridgeWatchdog();
    int avail = rtspCli.available();
    if (avail <= 0) break;

    if (rtspParseState == RTSP_ST_IDLE) {
      int b = rtspCli.read();
      if (b < 0) break;
      if (b == '$') {
        rtspHdrGot = 0;
        rtspParseState = RTSP_ST_HDR3;
      } else if (b == 'R') {
        rtspTextWin = (uint32_t)'R';
        rtspTextSkipped = 1;
        rtspTextFirstLineDone = false;
        rtspTextStatus = "R";
        rtspParseState = RTSP_ST_TEXT;
      }
      continue;
    }

    if (rtspParseState == RTSP_ST_HDR3) {
      size_t want = min((size_t)avail, (size_t)(3 - rtspHdrGot));
      int r = rtspCli.read(rtspHdr3 + rtspHdrGot, want);
      if (r > 0) rtspHdrGot += (uint8_t)r;
      if (rtspHdrGot < 3) continue;
      uint16_t pktLen = ((uint16_t)rtspHdr3[1] << 8) | rtspHdr3[2];
      rtspPktNeed = pktLen;
      rtspPktGot = 0;
      if (pktLen == 0) {
        rtspParseState = RTSP_ST_IDLE;
      } else if (pktLen > 2048) {
        rtspParseState = RTSP_ST_SKIP;
      } else {
        rtspParseState = RTSP_ST_PKT;
      }
      continue;
    }

    if (rtspParseState == RTSP_ST_SKIP) {
      size_t rem = rtspPktNeed - rtspPktGot;
      size_t want = min((size_t)avail, min((size_t)2048, rem));
      int r = rtspCli.read(rtspRtpBuf, want);
      if (r > 0) rtspPktGot += (size_t)r;
      if (rtspPktGot >= rtspPktNeed) {
        rtspParseState = RTSP_ST_IDLE;
      }
      continue;
    }

    if (rtspParseState == RTSP_ST_TEXT) {
      int b = rtspCli.read();
      if (b < 0) break;
      uint8_t c = (uint8_t)b;
      rtspTextSkipped++;
      if (!rtspTextFirstLineDone) {
        if (c == '\r' || c == '\n') rtspTextFirstLineDone = true;
        else if (rtspTextStatus.length() < 64) rtspTextStatus += (char)c;
      }
      rtspTextWin = (rtspTextWin << 8) | c;
      if (rtspTextWin == 0x0D0A0D0AUL || rtspTextSkipped >= 2048) {
        rtspParseState = RTSP_ST_IDLE;
        if (rtspTextStatus.startsWith("RTSP/") && rtspTextStatus.indexOf(" 200 ") < 0) {
          closeSjcamRtspSession();
          break;
        }
      }
      continue;
    }

    // RTSP_ST_PKT: read partial TCP chunks safely across loop iterations without timeouts
    size_t want = min((size_t)avail, rtspPktNeed - rtspPktGot);
    int r = rtspCli.read(rtspRtpBuf + rtspPktGot, want);
    if (r > 0) rtspPktGot += (size_t)r;
    if (rtspPktGot < rtspPktNeed) continue;

    uint16_t pktLen = (uint16_t)rtspPktNeed;
    rtspParseState = RTSP_ST_IDLE;
    pktsDone++;
    if (rtspHdr3[0] != 0 || pktLen < 12) continue;

    uint8_t v = (rtspRtpBuf[0] >> 6) & 0x03;
    if (v != 2) continue;
    bool pad = (rtspRtpBuf[0] & 0x20) != 0;
    bool ext = (rtspRtpBuf[0] & 0x10) != 0;
    uint8_t cc = rtspRtpBuf[0] & 0x0F;
    size_t off = 12 + (size_t)cc * 4;
    if (ext && off + 4 <= pktLen) {
      uint16_t extWords = ((uint16_t)rtspRtpBuf[off + 2] << 8) | rtspRtpBuf[off + 3];
      off += 4 + (size_t)extWords * 4;
    }
    size_t end = pktLen;
    if (pad && end > off) {
      uint8_t pLen = rtspRtpBuf[end - 1];
      if (pLen > 0 && pLen <= (end - off)) end -= pLen;
    }
    if (off >= end) continue;

    const uint8_t *pay = rtspRtpBuf + off;
    size_t pLen = end - off;
    uint8_t nalType = pay[0] & 0x1F;
    rtspLastDataMs = millis();
    rtspConnFailStreak = 0;

    // Drain TCP packets even while UART is reading sjcamStreamBuf, without touching buffer memory
    if (sjcamChunkBusy) continue;

    if (nalType == 5) {
      sjcamStreamLen = 0;
      sjcamCompleteLen = 0;
      sjcamStreamHasIdr = false;
      rtspCurIdrStart = 0;
      if (rtspSpsPpsLen > 0) streamAppendRaw(rtspSpsPpsBuf, rtspSpsPpsLen);
      if (streamAppendScSlice(pay, pLen)) {
        finalizeCompletedIdr();
        gotAny = true;
      } else {
        sjcamStreamLen = 0;
        sjcamCompleteLen = 0;
        rtspNeedIdr = true;
      }
    } else if (nalType == 28 && pLen >= 2) {
      uint8_t fuInd = pay[0];
      uint8_t fuHdr = pay[1];
      bool S = (fuHdr & 0x80) != 0;
      bool E = (fuHdr & 0x40) != 0;
      uint8_t inner = fuHdr & 0x1F;
      if (inner == 5) {
        if (S) {
          sjcamStreamLen = 0;
          sjcamCompleteLen = 0;
          sjcamStreamHasIdr = false;
          rtspCurIdrStart = 0;
          if (rtspSpsPpsLen > 0 && !streamAppendRaw(rtspSpsPpsBuf, rtspSpsPpsLen)) {
            sjcamStreamLen = 0;
            sjcamCompleteLen = 0;
            rtspInIdrSlice = false;
            rtspNeedIdr = true;
            continue;
          }
          uint8_t recNal = (fuInd & 0xE0) | inner;
          if (!streamAppendScSlice(&recNal, 1) || !streamAppendRaw(pay + 2, pLen - 2)) {
            sjcamStreamLen = 0;
            sjcamCompleteLen = 0;
            rtspInIdrSlice = false;
            rtspNeedIdr = true;
            continue;
          }
          rtspInIdrSlice = true;
          rtspInPFu = false;
        } else if (rtspInIdrSlice) {
          if (!streamAppendRaw(pay + 2, pLen - 2)) {
            sjcamStreamLen = 0;
            sjcamCompleteLen = 0;
            rtspInIdrSlice = false;
            rtspNeedIdr = true;
            continue;
          }
        }
        if (E && rtspInIdrSlice) {
          finalizeCompletedIdr();
          gotAny = true;
        }
      }
    } else if (nalType == 24 && pLen >= 3) {
      size_t pos = 1;
      bool stapHasSpsPps = false;
      while (pos + 2 <= pLen) {
        uint16_t nlen = ((uint16_t)pay[pos] << 8) | pay[pos + 1];
        pos += 2;
        if (nlen == 0 || pos + nlen > pLen) break;
        uint8_t inType = pay[pos] & 0x1F;
        if ((inType == 7 || inType == 8) && rtspSpsPpsLen == 0) {
          if (!stapHasSpsPps) { stapHasSpsPps = true; }
          if (rtspSpsPpsLen + 4 + nlen <= sizeof(rtspSpsPpsBuf)) {
            rtspSpsPpsBuf[rtspSpsPpsLen++] = 0x00;
            rtspSpsPpsBuf[rtspSpsPpsLen++] = 0x00;
            rtspSpsPpsBuf[rtspSpsPpsLen++] = 0x00;
            rtspSpsPpsBuf[rtspSpsPpsLen++] = 0x01;
            memcpy(rtspSpsPpsBuf + rtspSpsPpsLen, pay + pos, nlen);
            rtspSpsPpsLen += nlen;
          }
        } else if (inType == 5) {
          sjcamStreamLen = 0;
          sjcamCompleteLen = 0;
          sjcamStreamHasIdr = false;
          rtspCurIdrStart = 0;
          if (rtspSpsPpsLen > 0) streamAppendRaw(rtspSpsPpsBuf, rtspSpsPpsLen);
          if (streamAppendScSlice(pay + pos, nlen)) {
            finalizeCompletedIdr();
            gotAny = true;
          } else {
            sjcamStreamLen = 0;
            sjcamCompleteLen = 0;
            rtspNeedIdr = true;
          }
        }
        pos += nlen;
      }
    }
  }
  return gotAny;
}

static void pumpNvtEventSocket(IPAddress target) {
  if (wifiMode != "sjcam" || WiFi.status() != WL_CONNECTED || uartOtaActive) return;
  if (target == IPAddress(0, 0, 0, 0)) return;
  uint32_t now = millis();
  if (!nvtEventCli.connected()) {
    if ((now - nvtLastConnTryMs) < 5000) return;
    nvtLastConnTryMs = now;
    if (nvtEventCli.connect(target, 3333, 450)) {
      nvtEventCli.setNoDelay(true);
      nvtConnectedAtMs = millis();
      nvtRxBuf = "";
    }
    return;
  }
  while (nvtEventCli.available() > 0) {
    char c = (char)nvtEventCli.read();
    if (nvtRxBuf.length() < 512) nvtRxBuf += c;
    if (nvtRxBuf.endsWith("</Function>") || (c == '\n' && nvtRxBuf.length() > 8)) {
      nvtRxBuf.trim();
      if (!nvtRxBuf.isEmpty()) {
        lastNvtXml = nvtRxBuf;
        lastNvtXml.replace("\r", " ");
        lastNvtXml.replace("\n", " ");
        if (lastNvtXml.length() > 220) lastNvtXml = lastNvtXml.substring(0, 220);

        String cmdVal = "";
        int c0 = nvtRxBuf.indexOf("<Cmd>");
        int c1 = nvtRxBuf.indexOf("</Cmd>");
        if (c0 >= 0 && c1 > c0 + 5) {
          cmdVal = nvtRxBuf.substring(c0 + 5, c1);
          cmdVal.trim();
        }
        bool pastConnectGrace = (millis() - nvtConnectedAtMs) > 600;
        bool isRealEvent = !cmdVal.isEmpty() && cmdVal != "3019" && cmdVal != "3014";
        if (pastConnectGrace && isRealEvent && (millis() - lastBtnMs) > 1800) {
          lastBtnMs = millis();
          btnSeq++;
          btnEvent = String("c300_cmd_") + cmdVal;
          btnLedUntilMs = millis() + 450;
          updateScoutLed();
        }
      }
      nvtRxBuf = "";
    }
  }
}

static bool captureSjcamRtspIdr(IPAddress target, uint16_t port, size_t &outLen, String &errOut) {
  outLen = 0;
  errOut = "";
  if (!sjcamJpegBuf) {
    closeJieliVideo();
    freeJieliBuffers();
    sjcamJpegBuf = (uint8_t *)malloc(SJCAM_JPEG_CAP);
    if (!sjcamJpegBuf) {
      errOut = "oom_sjcam_buf";
      return false;
    }
  }
  uint8_t *rtpBuf = (uint8_t *)malloc(2048);
  if (!rtpBuf) {
    errOut = "oom_rtsp_pkt";
    return false;
  }

  WiFiClient cli;
  if (!cli.connect(target, port, 1200)) {
    free(rtpBuf);
    errOut = "connect_failed";
    return false;
  }
  cli.setNoDelay(true);

  auto appendStartCodeAndSlice = [&](const uint8_t *src, size_t len) -> bool {
    if (outLen + 4 + len > SJCAM_JPEG_CAP) return false;
    sjcamJpegBuf[outLen++] = 0x00;
    sjcamJpegBuf[outLen++] = 0x00;
    sjcamJpegBuf[outLen++] = 0x00;
    sjcamJpegBuf[outLen++] = 0x01;
    memcpy(sjcamJpegBuf + outLen, src, len);
    outLen += len;
    return true;
  };
  auto appendRawBytes = [&](const uint8_t *src, size_t len) -> bool {
    if (outLen + len > SJCAM_JPEG_CAP) return false;
    memcpy(sjcamJpegBuf + outLen, src, len);
    outLen += len;
    return true;
  };

  String baseUrl = "rtsp://" + target.toString() + ((port != 554 && port != 0) ? (":" + String(port)) : String("")) + "/live";
  cli.print("DESCRIBE " + baseUrl + " RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: pocket-cloud-echo-bridge/" + String(FW_VERSION) + "\r\nAccept: application/sdp\r\n\r\n");

  String hdr, body;
  if (!rtspReadHeadersAndBody(cli, hdr, body, 1200) || hdr.indexOf(" 200 ") < 0) {
    cli.stop();
    free(rtpBuf);
    errOut = "rtsp_describe_failed";
    return false;
  }

  String contentBase = baseUrl + "/";
  String lowDescHdr = hdr;
  lowDescHdr.toLowerCase();
  int cbIdx = lowDescHdr.indexOf("content-base:");
  if (cbIdx >= 0) {
    int cbEnd = hdr.indexOf('\n', cbIdx);
    String candBase = (cbEnd > cbIdx) ? hdr.substring(cbIdx + 13, cbEnd) : hdr.substring(cbIdx + 13);
    candBase.trim();
    if (!candBase.isEmpty()) contentBase = candBase;
  }
  String baseNoSlash = contentBase;
  while (baseNoSlash.endsWith("/")) baseNoSlash.remove(baseNoSlash.length() - 1);

  int spIdx = body.indexOf("sprop-parameter-sets=");
  if (spIdx >= 0) {
    int spStart = spIdx + 21;
    int spEnd = spStart;
    while (spEnd < (int)body.length()) {
      char c = body[spEnd];
      if (c == ';' || c == '\r' || c == '\n' || c == ' ') break;
      spEnd++;
    }
    String sprops = body.substring(spStart, spEnd);
    int cur = 0;
    while (cur <= (int)sprops.length()) {
      int comma = sprops.indexOf(',', cur);
      String b64 = (comma >= 0) ? sprops.substring(cur, comma) : sprops.substring(cur);
      b64.trim();
      if (!b64.isEmpty()) {
        size_t decLen = base64Decode(b64, rtpBuf, 1024);
        if (decLen > 0) appendStartCodeAndSlice(rtpBuf, decLen);
      }
      if (comma < 0) break;
      cur = comma + 1;
    }
  }

  String trackCtrl = "track1";
  int mVid = body.indexOf("m=video");
  int ctrlIdx = body.indexOf("a=control:", mVid >= 0 ? mVid : 0);
  if (ctrlIdx >= 0) {
    int cStart = ctrlIdx + 10;
    int cEnd = body.indexOf('\n', cStart);
    String cand = (cEnd > cStart) ? body.substring(cStart, cEnd) : body.substring(cStart);
    cand.trim();
    if (!cand.isEmpty() && cand != "*") trackCtrl = cand;
  }
  String trackUrl = trackCtrl.startsWith("rtsp://")
                      ? trackCtrl
                      : (baseNoSlash + (trackCtrl.startsWith("/") ? trackCtrl : ("/" + trackCtrl)));

  cli.print("SETUP " + trackUrl + " RTSP/1.0\r\nCSeq: 2\r\nUser-Agent: pocket-cloud-echo-bridge/" + String(FW_VERSION) + "\r\nTransport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n\r\n");
  if (!rtspReadHeadersAndBody(cli, hdr, body, 1000) || hdr.indexOf(" 200 ") < 0) {
    cli.stop();
    free(rtpBuf);
    errOut = "rtsp_setup_failed";
    return false;
  }

  String sessionId;
  String lowHdr = hdr;
  lowHdr.toLowerCase();
  int sessIdx = lowHdr.indexOf("session:");
  if (sessIdx >= 0) {
    int sEnd = hdr.indexOf('\n', sessIdx);
    sessionId = (sEnd > sessIdx) ? hdr.substring(sessIdx + 8, sEnd) : hdr.substring(sessIdx + 8);
    sessionId.trim();
    int semi = sessionId.indexOf(';');
    if (semi >= 0) sessionId = sessionId.substring(0, semi);
    sessionId.trim();
  }

  String playReq = "PLAY " + contentBase + " RTSP/1.0\r\nCSeq: 3\r\nUser-Agent: pocket-cloud-echo-bridge/" + String(FW_VERSION) + "\r\n";
  if (!sessionId.isEmpty()) playReq += "Session: " + sessionId + "\r\n";
  playReq += "\r\n";
  cli.print(playReq);

  bool gotIdr = false;
  bool inIdrFu = false;
  bool hasIdrTs = false;
  uint32_t idrTs = 0;
  uint16_t rtpPkts = 0;
  String playStatus;
  uint32_t t0 = millis();
  while ((millis() - t0) < 3500 && !gotIdr) {
    feedBridgeWatchdog();
    if (cli.available() <= 0) {
      if (!cli.connected() && !cli.available()) break;
      delay(2);
      continue;
    }
    int peekB = cli.peek();
    if (peekB == '$') {
      cli.read();
      uint8_t hdr3[3];
      if (rtspReadExact(cli, hdr3, 3, 1200) < 0) break;
      uint16_t pktLen = ((uint16_t)hdr3[1] << 8) | hdr3[2];
      if (pktLen > 2048) {
        size_t rem = pktLen;
        while (rem > 0) {
          size_t chunk = rem > 2048 ? 2048 : rem;
          if (rtspReadExact(cli, rtpBuf, chunk, 1200) < 0) {
            rem = 1;
            break;
          }
          rem -= chunk;
        }
        if (rem > 0) break;
        continue;
      }
      if (rtspReadExact(cli, rtpBuf, pktLen, 1200) < 0) break;
      if (hdr3[0] != 0 || pktLen < 12) continue;
      rtpPkts++;

      uint8_t v = (rtpBuf[0] >> 6) & 0x03;
      if (v != 2) continue;
      bool pad = (rtpBuf[0] & 0x20) != 0;
      bool ext = (rtpBuf[0] & 0x10) != 0;
      uint8_t cc = rtpBuf[0] & 0x0F;
      size_t off = 12 + (size_t)cc * 4;
      if (ext && off + 4 <= pktLen) {
        uint16_t extWords = ((uint16_t)rtpBuf[off + 2] << 8) | rtpBuf[off + 3];
        off += 4 + (size_t)extWords * 4;
      }
      size_t end = pktLen;
      if (pad && end > off) {
        uint8_t pLen = rtpBuf[end - 1];
        if (pLen > 0 && pLen <= (end - off)) end -= pLen;
      }
      if (off >= end) continue;

      bool mBit = (rtpBuf[1] & 0x80) != 0;
      uint32_t ts = ((uint32_t)rtpBuf[4] << 24) | ((uint32_t)rtpBuf[5] << 16) | ((uint32_t)rtpBuf[6] << 8) | rtpBuf[7];
      if (hasIdrTs && ts != idrTs && inIdrFu) {
        inIdrFu = false;
      }

      const uint8_t *pay = rtpBuf + off;
      size_t pLen = end - off;
      uint8_t nalType = pay[0] & 0x1F;
      if (nalType == 7 || nalType == 8) {
        if (!appendStartCodeAndSlice(pay, pLen)) {
          errOut = "rtsp_buf_full";
          break;
        }
      } else if (nalType == 5) {
        if (!appendStartCodeAndSlice(pay, pLen)) {
          errOut = "rtsp_buf_full";
          break;
        }
        hasIdrTs = true;
        idrTs = ts;
        gotIdr = true;
      } else if (nalType == 28 && pLen >= 2) {
        uint8_t fuInd = pay[0];
        uint8_t fuHdr = pay[1];
        bool S = (fuHdr & 0x80) != 0;
        bool E = (fuHdr & 0x40) != 0;
        uint8_t inner = fuHdr & 0x1F;
        if (inner == 5) {
          if (S) {
            uint8_t recNal = (fuInd & 0xE0) | inner;
            if (!appendStartCodeAndSlice(&recNal, 1) || !appendRawBytes(pay + 2, pLen - 2)) {
              errOut = "rtsp_buf_full";
              break;
            }
            inIdrFu = true;
            hasIdrTs = true;
            idrTs = ts;
          } else if (inIdrFu) {
            if (!appendRawBytes(pay + 2, pLen - 2)) {
              errOut = "rtsp_buf_full";
              break;
            }
          }
          if (E && inIdrFu) {
            inIdrFu = false;
            gotIdr = true;
          }
        }
      } else if (nalType == 24 && pLen >= 3) {
        size_t pos = 1;
        while (pos + 2 <= pLen) {
          uint16_t nlen = ((uint16_t)pay[pos] << 8) | pay[pos + 1];
          pos += 2;
          if (nlen == 0 || pos + nlen > pLen) break;
          uint8_t inType = pay[pos] & 0x1F;
          if (inType == 7 || inType == 8 || inType == 5) {
            if (!appendStartCodeAndSlice(pay + pos, nlen)) {
              errOut = "rtsp_buf_full";
              break;
            }
            if (inType == 5) {
              hasIdrTs = true;
              idrTs = ts;
              if (mBit) gotIdr = true;
            }
          }
          pos += nlen;
        }
      }
      (void)mBit;
    } else if (peekB == 'R') {
      uint32_t win = 0;
      size_t skipped = 0;
      bool firstLineDone = false;
      playStatus = "";
      uint32_t rt0 = millis();
      while ((millis() - rt0) < 500 && skipped < 2048) {
        feedBridgeWatchdog();
        if (cli.available() > 0) {
          uint8_t c = (uint8_t)cli.read();
          skipped++;
          if (!firstLineDone) {
            if (c == '\r' || c == '\n') firstLineDone = true;
            else if (playStatus.length() < 64) playStatus += (char)c;
          }
          win = (win << 8) | c;
          if (win == 0x0D0A0D0AUL) break;
        } else {
          if (!cli.connected() && !cli.available()) break;
          delay(1);
        }
      }
      if (playStatus.startsWith("RTSP/") && playStatus.indexOf(" 200 ") < 0) {
        errOut = "rtsp_play:" + playStatus;
        break;
      }
    } else {
      cli.read();
    }
  }

  if (!sessionId.isEmpty() && cli.connected()) {
    cli.print("TEARDOWN " + contentBase + " RTSP/1.0\r\nCSeq: 4\r\nSession: " + sessionId + "\r\n\r\n");
    cli.flush();
    uint32_t td0 = millis();
    while (cli.connected() && (millis() - td0) < 80) {
      feedBridgeWatchdog();
      while (cli.available()) cli.read();
      delay(2);
    }
  }
  cli.stop();
  free(rtpBuf);
  if (gotIdr && outLen >= 64) {
    sjcamLastFmt = "h264";
    return true;
  }
  if (errOut.isEmpty()) errOut = "no_rtsp_idr(pkts=" + String(rtpPkts) + ",len=" + String(outLen) + ")";
  outLen = 0;
  return false;
}

static bool captureSjcamFrameAttempt(IPAddress target, uint16_t port, size_t &outLen, String &errOut) {
  outLen = 0;
  errOut = "";
  if (!sjcamJpegBuf) {
    closeJieliVideo();
    freeJieliBuffers();
    sjcamJpegBuf = (uint8_t *)malloc(SJCAM_JPEG_CAP);
    if (!sjcamJpegBuf) {
      errOut = "oom_sjcam_buf";
      return false;
    }
  }
  WiFiClient cli;
  if (!cli.connect(target, port, 1500)) {
    errOut = "connect_failed";
    return false;
  }
  cli.setNoDelay(true);
  cli.print("GET / HTTP/1.1\r\nHost: " + target.toString() + ":" + String(port) + "\r\nConnection: close\r\n\r\n");

  bool inJpeg = false;
  uint8_t prevByte = 0;
  bool havePrev = false;
  uint8_t chunk[512];
  uint32_t t0 = millis();
  while ((millis() - t0) < 2200) {
    feedBridgeWatchdog();
    int avail = cli.available();
    if (avail > 0) {
      int n = cli.read(chunk, min(avail, (int)sizeof(chunk)));
      for (int i = 0; i < n; i++) {
        uint8_t b = chunk[i];
        if (!inJpeg) {
          if (havePrev && prevByte == 0xFF && b == 0xD8) {
            inJpeg = true;
            sjcamJpegBuf[0] = 0xFF;
            sjcamJpegBuf[1] = 0xD8;
            outLen = 2;
            prevByte = b;
            continue;
          }
          prevByte = b;
          havePrev = true;
        } else {
          if (outLen >= SJCAM_JPEG_CAP) {
            cli.stop();
            outLen = 0;
            errOut = "jpeg_too_large";
            return false;
          }
          sjcamJpegBuf[outLen++] = b;
          if (prevByte == 0xFF && b == 0xD9 && outLen >= 256) {
            cli.stop();
            sjcamLastFmt = "jpeg";
            return true;
          }
          prevByte = b;
        }
      }
    } else {
      if (!cli.connected() && !cli.available()) break;
      yield();
      delay(2);
    }
  }
  cli.stop();
  outLen = 0;
  errOut = "no_jpeg_frame";
  return false;
}

static bool captureSjcamFrame(IPAddress target, uint16_t port, size_t &outLen, String &errOut) {
  if (port == 554) {
    uint32_t startSeq = rtspIdrSeq;
    sjcamChunkBusy = false;
    uint32_t t0 = millis();
    while ((millis() - t0) < 2800) {
      pumpSjcamRtspStream(32);
      if (sjcamStreamBuf && sjcamStreamHasIdr && !rtspInIdrSlice && sjcamCompleteLen >= 64 && rtspIdrSeq > startSeq) {
        outLen = sjcamCompleteLen;
        sjcamLastFmt = "h264";
        return true;
      }
      delay(2);
    }
    if (sjcamStreamBuf && sjcamStreamHasIdr && !rtspInIdrSlice && sjcamCompleteLen >= 64) {
      outLen = sjcamCompleteLen;
      sjcamLastFmt = "h264";
      return true;
    }
    errOut = !rtspLastErr.isEmpty() ? rtspLastErr : String("no_rtsp_idr");
    return false;
  }
  if (captureSjcamFrameAttempt(target, port, outLen, errOut)) return true;
  if (errOut == "connect_failed") {
    port = 554;
    return captureSjcamFrame(target, port, outLen, errOut);
  }
  if (errOut == "no_jpeg_frame") {
    ensureSjcamLiveview(target);
    delay(150);
    return captureSjcamFrameAttempt(target, port, outLen, errOut);
  }
  return false;
}

static void finalizeJieliFrame() {
  if (!jvideo.workJpeg || !jvideo.readyJpeg || jvideo.workLen < 256) return;
  if (jvideo.workJpeg[0] != 0xFF || jvideo.workJpeg[1] != 0xD8) return;
  size_t end = jvideo.workLen;
  for (size_t i = jvideo.workLen; i >= 4; i--) {
    if (jvideo.workJpeg[i - 2] == 0xFF && jvideo.workJpeg[i - 1] == 0xD9) {
      end = i;
      break;
    }
  }
  if (jvideo.readyMux) {
    if (xSemaphoreTake(jvideo.readyMux, 0) == pdTRUE) {
      memcpy(jvideo.readyJpeg, jvideo.workJpeg, end);
      jvideo.readyLen = end;
      jvideo.frames++;
      jvideo.lastFrameMs = millis();
      xSemaphoreGive(jvideo.readyMux);
    }
  } else {
    memcpy(jvideo.readyJpeg, jvideo.workJpeg, end);
    jvideo.readyLen = end;
    jvideo.frames++;
    jvideo.lastFrameMs = millis();
  }
  jvideo.assembling = false;
  jvideo.workLen = 0;
  jieliBytesGot = 0;
}

static inline uint16_t rdU16LE(const uint8_t *p) {
  return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}
static inline uint32_t rdU32LE(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static void handleVideoPacket(const uint8_t *pkt, int len, uint16_t port) {
  if (len <= 0 || !jvideo.workJpeg || !jvideo.readyJpeg) return;
  jvideo.pkts++;
  jvideo.activePort = port;
  uint8_t hlen = (uint8_t)min(len, 24);
  memcpy(jvideo.lastHdrBytes, pkt, hlen);
  jvideo.lastHdrLen = hlen;

  // Case A: Jieli RtStream (UDP 2224) — one or more 20-byte-header pieces back-to-back
  if (len > 20 && (pkt[0] & 0x7F) == 2 && pkt[1] == 0) {
    int pos = 0;
    while (pos + 20 < len) {
      if ((pkt[pos] & 0x7F) != 2) break;
      uint16_t type = rdU16LE(pkt + pos);
      uint16_t pieceLen = rdU16LE(pkt + pos + 2);
      if (pieceLen == 0 || pos + 20 + (int)pieceLen > len) break;
      uint32_t seq = rdU32LE(pkt + pos + 4);
      // bytes 8..11 may be total frame size OR timestamp depending on FW variant; never reject on total > CAP
      uint32_t off = rdU32LE(pkt + pos + 12);
      bool isLast = (type & 0x80) != 0;
      const uint8_t *pay = pkt + pos + 20;

      if (off + pieceLen <= JPEG_BUF_CAP) {
        if (jieliAnyDone && seq <= jieliDoneSeq) {
          pos += 20 + pieceLen;
          continue;
        }
        if (!jvideo.assembling || seq != jieliCurSeq) {
          if (off == 0 || !jvideo.assembling) {
            jieliCurSeq = seq;
            jvideo.workLen = 0;
            jieliBytesGot = 0;
            jvideo.assembling = true;
            jvideo.detectedHdrLen = 20;
          }
        }
        if (jvideo.assembling && seq == jieliCurSeq) {
          memcpy(jvideo.workJpeg + off, pay, pieceLen);
          if (off + pieceLen > jvideo.workLen) jvideo.workLen = off + pieceLen;
          jieliBytesGot += pieceLen;
          if (isLast && jvideo.workLen >= 512 &&
              jvideo.workJpeg[0] == 0xFF && jvideo.workJpeg[1] == 0xD8) {
            bool completeLen = (jieliBytesGot >= jvideo.workLen);
            bool hasEoi = (jvideo.workJpeg[jvideo.workLen - 2] == 0xFF &&
                           jvideo.workJpeg[jvideo.workLen - 1] == 0xD9);
            if (completeLen || hasEoi) {
              finalizeJieliFrame();
              jieliDoneSeq = seq;
              jieliAnyDone = true;
            }
          }
        }
      }
      pos += 20 + pieceLen;
    }
    return;
  }

  // Case B: Raw JPEG or generic SOI-framed fallback
  int soiOff = -1;
  int limit = min(len - 2, 40);
  for (int i = 0; i < limit; i++) {
    if (pkt[i] == 0xFF && pkt[i + 1] == 0xD8 && pkt[i + 2] == 0xFF) {
      soiOff = i;
      break;
    }
  }
  if (soiOff >= 0) {
    jvideo.detectedHdrLen = soiOff;
    jvideo.workLen = 0;
    jvideo.assembling = true;
    size_t payLen = (size_t)(len - soiOff);
    if (payLen <= JPEG_BUF_CAP) {
      memcpy(jvideo.workJpeg, pkt + soiOff, payLen);
      jvideo.workLen = payLen;
    } else {
      jvideo.assembling = false;
      return;
    }
  } else if (jvideo.assembling) {
    int skip = (jvideo.detectedHdrLen >= 0 && len > jvideo.detectedHdrLen) ? jvideo.detectedHdrLen : 0;
    size_t payLen = (size_t)(len - skip);
    if (payLen > 0 && jvideo.workLen + payLen <= JPEG_BUF_CAP) {
      memcpy(jvideo.workJpeg + jvideo.workLen, pkt + skip, payLen);
      jvideo.workLen += payLen;
    } else {
      jvideo.assembling = false;
      jvideo.workLen = 0;
      return;
    }
  } else {
    return;
  }

  if (jvideo.assembling && jvideo.workLen >= 4) {
    for (size_t i = (jvideo.workLen > (size_t)len + 4) ? (jvideo.workLen - (size_t)len - 4) : 0; i + 1 < jvideo.workLen; i++) {
      if (jvideo.workJpeg[i] == 0xFF && jvideo.workJpeg[i + 1] == 0xD9) {
        jvideo.workLen = i + 2;
        finalizeJieliFrame();
        break;
      }
    }
  }
}

static err_t jieliNetifInputHook(struct pbuf *p, struct netif *inp) {
  if (!origNetifInput) return ERR_IF;
  if (!jvideo.open || !p || p->tot_len < 34 || !jvideo.ipReassBuf) {
    return origNetifInput(p, inp);
  }
  uint8_t hdr[42];
  uint16_t hdrLen = (p->tot_len < sizeof(hdr)) ? p->tot_len : (uint16_t)sizeof(hdr);
  pbuf_copy_partial(p, hdr, hdrLen, 0);

  // Ethernet IPv4 (0x0800) + UDP (proto 17) from jvideo.ip
  if (hdr[12] != 0x08 || hdr[13] != 0x00 || (hdr[14] >> 4) != 4) {
    return origNetifInput(p, inp);
  }
  uint16_t ihl = (uint16_t)(hdr[14] & 0x0F) * 4;
  if (ihl < 20 || (14 + ihl) > hdrLen || hdr[14 + 9] != 17) {
    return origNetifInput(p, inp);
  }
  if (hdr[14 + 12] != jvideo.ip[0] || hdr[14 + 13] != jvideo.ip[1] ||
      hdr[14 + 14] != jvideo.ip[2] || hdr[14 + 15] != jvideo.ip[3]) {
    return origNetifInput(p, inp);
  }

  uint16_t ipTotalLen = ((uint16_t)hdr[14 + 2] << 8) | hdr[14 + 3];
  uint16_t ipId = ((uint16_t)hdr[14 + 4] << 8) | hdr[14 + 5];
  uint16_t fragField = ((uint16_t)hdr[14 + 6] << 8) | hdr[14 + 7];
  bool mf = (fragField & 0x2000) != 0;
  uint32_t fragOff = (uint32_t)(fragField & 0x1FFF) * 8U;
  size_t avail = (p->tot_len > (14 + ihl)) ? (size_t)(p->tot_len - (14 + ihl)) : 0;
  size_t ipPayloadLen = (ipTotalLen > ihl) ? (size_t)(ipTotalLen - ihl) : 0;
  if (ipPayloadLen > avail) ipPayloadLen = avail;

  // Unfragmented UDP packet
  if (!mf && fragOff == 0) {
    if (ipPayloadLen <= 8 || (14 + ihl + 8) > hdrLen) {
      return origNetifInput(p, inp);
    }
    uint16_t dstPort = ((uint16_t)hdr[14 + ihl + 2] << 8) | hdr[14 + ihl + 3];
    if (dstPort != jvideo.udpPort1 && dstPort != jvideo.udpPort2 && dstPort != jvideo.udpPort3) {
      return origNetifInput(p, inp);
    }
    size_t udpLen = ipPayloadLen - 8;
    if (udpLen > sizeof(singleUdpBuf)) udpLen = sizeof(singleUdpBuf);
    pbuf_copy_partial(p, singleUdpBuf, (uint16_t)udpLen, (uint16_t)(14 + ihl + 8));
    handleVideoPacket(singleUdpBuf, (int)udpLen, dstPort);
    pbuf_free(p);
    return ERR_OK;
  }

  // Fragmented IPv4 UDP packet — bypass lwIP CONFIG_LWIP_IP_REASS_MAX_PBUFS=10 limit
  if (ipId != ipReassId) {
    ipReassId = ipId;
    ipReassPort = 0;
    ipReassGot = 0;
    ipReassEnd = 0;
    ipReassHasEnd = false;
    ipReassMatch = false;
  }

  if (fragOff == 0) {
    if (ipPayloadLen <= 8 || (14 + ihl + 8) > hdrLen) {
      return origNetifInput(p, inp);
    }
    uint16_t dstPort = ((uint16_t)hdr[14 + ihl + 2] << 8) | hdr[14 + ihl + 3];
    if (dstPort != jvideo.udpPort1 && dstPort != jvideo.udpPort2 && dstPort != jvideo.udpPort3) {
      return origNetifInput(p, inp);
    }
    ipReassMatch = true;
    ipReassPort = dstPort;
    size_t copyLen = ipPayloadLen - 8;
    if (copyLen <= IP_REASS_CAP) {
      pbuf_copy_partial(p, jvideo.ipReassBuf, (uint16_t)copyLen, (uint16_t)(14 + ihl + 8));
      ipReassGot = copyLen;
      jvideo.ipFrags++;
    } else {
      ipReassMatch = false;
    }
  } else {
    if (!ipReassMatch) {
      return origNetifInput(p, inp);
    }
    size_t udpOff = (size_t)(fragOff - 8);
    if (fragOff >= 8 && udpOff + ipPayloadLen <= IP_REASS_CAP) {
      pbuf_copy_partial(p, jvideo.ipReassBuf + udpOff, (uint16_t)ipPayloadLen, (uint16_t)(14 + ihl));
      ipReassGot += ipPayloadLen;
      jvideo.ipFrags++;
      if (!mf) {
        ipReassHasEnd = true;
        ipReassEnd = udpOff + ipPayloadLen;
      }
    }
  }

  if (ipReassMatch && ipReassHasEnd && ipReassEnd > 0 && ipReassGot >= ipReassEnd) {
    jvideo.ipReassDone++;
    handleVideoPacket(jvideo.ipReassBuf, (int)ipReassEnd, ipReassPort);
    ipReassMatch = false;
    ipReassHasEnd = false;
  }

  pbuf_free(p);
  return ERR_OK;
}

static volatile bool netifHookInstalled = false;

static void installJieliHookOnTcpip(void *arg) {
  (void)arg;
  if (hookedNetif && origNetifInput) {
    netifHookInstalled = true;
    return;
  }
  struct netif *target = nullptr;
  for (struct netif *n = netif_list; n != nullptr; n = n->next) {
    if (n->name[0] == 's' && n->name[1] == 't') {
      target = n;
      break;
    }
  }
  if (!target) target = netif_default;
  if (target && target->input && target->input != jieliNetifInputHook) {
    origNetifInput = target->input;
    target->input = jieliNetifInputHook;
    hookedNetif = target;
    netifHookInstalled = true;
  }
}

static bool installJieliNetifHook() {
  if (netifHookInstalled && hookedNetif && origNetifInput) return true;
  tcpip_callback_with_block(installJieliHookOnTcpip, nullptr, 1);
  for (int i = 0; i < 50 && !netifHookInstalled; i++) {
    delay(4);
  }
  return netifHookInstalled && hookedNetif != nullptr && origNetifInput != nullptr;
}

static void pumpJieliVideo() {
  // Netif input hook handles incoming UDP chunks directly on tcpip_thread
}

static bool joinHomeWifi(uint32_t timeoutMs = 15000) {
  closeJieliVideo();
  stopDroneStream(true);
  dstream.estop = false;
  lastDroneSsid = "";
  lastDronePass = "";
  droneKeepAwake = false;
  if (ctpClient.connected()) ctpClient.stop();
  if (mdnsStarted) {
    MDNS.end();
    mdnsStarted = false;
  }
  if (connectWifiSta(cfg, timeoutMs, false)) {
    wifiMode = "home";
    markAppValidOnce();
    if (MDNS.begin(cfg.hostname.c_str())) {
      mdnsStarted = true;
      MDNS.addService("http", "tcp", 80);
    }
    return true;
  }
  wifiMode = "offline";
  return false;
}

static String executeScoutCommand(const String &raw) {
  String cmd;
  if (!jsonGetString(raw, "c", cmd) && !jsonGetString(raw, "cmd", cmd)) {
    return "{\"ok\":false,\"error\":\"Missing cmd/c\"}";
  }

  if (cmd == "ping") {
    return buildScoutStatusJson(true);
  }
  if (cmd == "status") {
    return buildScoutStatusJson(false);
  }

  if (cmd == "wifi_scan") {
    WiFi.mode(WIFI_STA);
    WiFi.setSleep(false);
    int n = WiFi.scanNetworks(false, true);
    if (n < 0) return "{\"ok\":false,\"error\":\"wifi_scan failed\"}";
    int idx[32];
    int cnt = min(n, 32);
    for (int i = 0; i < cnt; i++) idx[i] = i;
    for (int i = 0; i < cnt; i++) {
      for (int j = i + 1; j < cnt; j++) {
        if (WiFi.RSSI(idx[j]) > WiFi.RSSI(idx[i])) {
          int tmp = idx[i]; idx[i] = idx[j]; idx[j] = tmp;
        }
      }
    }
    int limit = min(cnt, 20);
    String j = "{\"ok\":true,\"count\":" + String(n) + ",\"aps\":[";
    for (int i = 0; i < limit; i++) {
      int k = idx[i];
      if (i > 0) j += ",";
      bool isOpen = (WiFi.encryptionType(k) == WIFI_AUTH_OPEN);
      j += "{\"ssid\":\"" + jsonEscape(WiFi.SSID(k)) + "\""
           ",\"rssi\":" + String(WiFi.RSSI(k)) +
           ",\"ch\":" + String(WiFi.channel(k)) +
           ",\"open\":" + String(isOpen ? "true" : "false") + "}";
    }
    j += "]}";
    WiFi.scanDelete();
    return j;
  }

  if (cmd == "wifi_join") {
    String ssid, pass;
    if (!jsonGetString(raw, "ssid", ssid) || ssid.isEmpty()) {
      return "{\"ok\":false,\"error\":\"Missing ssid\"}";
    }
    jsonGetString(raw, "pass", pass);
    uint32_t timeoutMs = 15000;
    jsonGetUInt(raw, "timeout_ms", timeoutMs);
    if (timeoutMs < 3000) timeoutMs = 3000;
    if (timeoutMs > 30000) timeoutMs = 30000;

    closeJieliVideo();
    stopDroneStream(true);
    dstream.estop = false;
    if (mdnsStarted) {
      MDNS.end();
      mdnsStarted = false;
    }

    WiFi.mode(WIFI_STA);
    WiFi.setSleep(false);
    WiFi.disconnect(false, false);
    delay(120);
    if (pass.isEmpty()) WiFi.begin(ssid.c_str());
    else WiFi.begin(ssid.c_str(), pass.c_str());

    uint32_t t0 = millis();
    bool blink = false;
    bool retried = false;
    while (WiFi.status() != WL_CONNECTED && (millis() - t0) < timeoutMs) {
      feedBridgeWatchdog();
      if (!retried && (millis() - t0) >= (timeoutMs / 2)) {
        retried = true;
        WiFi.disconnect(false, false);
        delay(120);
        if (pass.isEmpty()) WiFi.begin(ssid.c_str());
        else WiFi.begin(ssid.c_str(), pass.c_str());
      }
      blink = !blink;
      setLedRgb(blink ? 220 : 0, blink ? 160 : 0, 0);
      delay(150);
    }
    if (WiFi.status() == WL_CONNECTED) {
      wifiMode = "drone";
      lastDroneSsid = ssid;
      lastDronePass = pass;
      saveBridgeValue("drone_ssid", ssid);
      saveBridgeValue("drone_pass", pass);
      droneKeepAwake = true;
      keepAwakeInitSent = false;
      lastKeepAwakeMs = 0;
      lastKeepAwakeUdpMs = 0;
      lastUartRxMs = millis();
      updateScoutLed();
      return "{\"ok\":true,\"wifiMode\":\"drone\",\"ssid\":\"" + jsonEscape(WiFi.SSID()) +
             "\",\"ip\":\"" + WiFi.localIP().toString() +
             "\",\"gw\":\"" + WiFi.gatewayIP().toString() +
             "\",\"subnet\":\"" + WiFi.subnetMask().toString() +
             "\",\"rssi\":" + String(WiFi.RSSI()) + "}";
    }
    WiFi.disconnect(false, false);
    WiFi.mode(WIFI_STA);
    wifiMode = lastDroneSsid.isEmpty() ? "offline" : "drone";
    updateScoutLed();
    return "{\"ok\":false,\"error\":\"Failed to join target AP\"}";
  }

  if (cmd == "drone_keepawake") {
    bool enabled = droneKeepAwake;
    if (jsonGetBool(raw, "enabled", enabled)) {
      droneKeepAwake = enabled;
    }
    bool mirror = ctpFlightMirror;
    if (jsonGetBool(raw, "ctp_flight", mirror)) {
      ctpFlightMirror = mirror;
    }
    return "{\"ok\":true,\"keepAwake\":" + String(droneKeepAwake ? "true" : "false") +
           ",\"ctpFlight\":" + String(ctpFlightMirror ? "true" : "false") + "}";
  }

  if (cmd == "wifi_home") {
    jvideo.wanted = false;
    saveBridgeValue("drone_ssid", "");
    bool ok = joinHomeWifi(15000);
    updateScoutLed();
    if (ok) {
      return "{\"ok\":true,\"wifiMode\":\"home\",\"ip\":\"" + WiFi.localIP().toString() +
             "\",\"rssi\":" + String(WiFi.RSSI()) + "}";
    }
    return "{\"ok\":false,\"error\":\"Failed to reconnect home Wi-Fi\"}";
  }

  if (cmd == "net_probe") {
    if (WiFi.status() != WL_CONNECTED) return "{\"ok\":false,\"error\":\"Wi-Fi not connected\"}";
    String ipStr;
    jsonGetString(raw, "ip", ipStr);
    IPAddress target = WiFi.gatewayIP();
    if (!ipStr.isEmpty() && !target.fromString(ipStr)) {
      return "{\"ok\":false,\"error\":\"Invalid IP\"}";
    }
    static const uint16_t ports[] = {7070, 80, 8080, 8888, 8800, 554, 5000, 9000};
    String openList = "[";
    bool first = true;
    for (uint16_t p : ports) {
      WiFiClient cli;
      if (cli.connect(target, p, 250)) {
        cli.stop();
        if (!first) openList += ",";
        openList += String(p);
        first = false;
      }
      yield();
    }
    openList += "]";
    return "{\"ok\":true,\"target\":\"" + target.toString() +
           "\",\"ip\":\"" + WiFi.localIP().toString() +
           "\",\"gw\":\"" + WiFi.gatewayIP().toString() +
           "\",\"openTcp\":" + openList + "}";
  }

  if (cmd == "udp_send") {
    if (WiFi.status() != WL_CONNECTED) return "{\"ok\":false,\"error\":\"Wi-Fi not connected\"}";
    String ipStr, hexStr;
    uint32_t port = 0, localPort = 0, listenMs = 300;
    if (!jsonGetString(raw, "ip", ipStr) || !jsonGetUInt(raw, "port", port) || !jsonGetString(raw, "hex", hexStr)) {
      return "{\"ok\":false,\"error\":\"Need ip, port, hex\"}";
    }
    jsonGetUInt(raw, "local_port", localPort);
    jsonGetUInt(raw, "listen_ms", listenMs);
    if (listenMs > 3000) listenMs = 3000;

    IPAddress target;
    if (!target.fromString(ipStr)) return "{\"ok\":false,\"error\":\"Invalid ip\"}";
    uint8_t buf[256];
    size_t len = hexToBytes(hexStr, buf, sizeof(buf));
    if (len == 0) return "{\"ok\":false,\"error\":\"Invalid hex\"}";

    probeUdp.stop();
    probeUdp.begin((uint16_t)localPort);
    probeUdp.beginPacket(target, (uint16_t)port);
    probeUdp.write(buf, len);
    bool sentOk = probeUdp.endPacket();

    String replies = "[";
    int repCount = 0;
    uint32_t t0 = millis();
    while ((millis() - t0) < listenMs && repCount < 4) {
      int rlen = probeUdp.parsePacket();
      if (rlen > 0) {
        uint8_t rbuf[128];
        int n = probeUdp.read(rbuf, sizeof(rbuf));
        if (n > 0) {
          if (repCount > 0) replies += ",";
          replies += "{\"from\":\"" + probeUdp.remoteIP().toString() +
                     "\",\"port\":" + String(probeUdp.remotePort()) +
                     ",\"hex\":\"" + bytesToHex(rbuf, (size_t)n) + "\"}";
          repCount++;
        }
      }
      delay(2);
    }
    replies += "]";
    probeUdp.stop();
    return "{\"ok\":" + String(sentOk ? "true" : "false") +
           ",\"sent\":" + String(len) +
           ",\"replies\":" + replies + "}";
  }

  if (cmd == "udp_sniff") {
    if (WiFi.status() != WL_CONNECTED) return "{\"ok\":false,\"error\":\"Wi-Fi not connected\"}";
    uint32_t localPort = 0, listenMs = 1000;
    if (!jsonGetUInt(raw, "local_port", localPort) || localPort == 0) {
      return "{\"ok\":false,\"error\":\"Need local_port\"}";
    }
    jsonGetUInt(raw, "listen_ms", listenMs);
    if (listenMs > 5000) listenMs = 5000;
    probeUdp.stop();
    if (!probeUdp.begin((uint16_t)localPort)) {
      return "{\"ok\":false,\"error\":\"UDP bind failed\"}";
    }
    String pkts = "[";
    int cnt = 0;
    uint32_t t0 = millis();
    while ((millis() - t0) < listenMs && cnt < 6) {
      int rlen = probeUdp.parsePacket();
      if (rlen > 0) {
        uint8_t rbuf[128];
        int n = probeUdp.read(rbuf, sizeof(rbuf));
        if (n > 0) {
          if (cnt > 0) pkts += ",";
          pkts += "{\"from\":\"" + probeUdp.remoteIP().toString() +
                  "\",\"port\":" + String(probeUdp.remotePort()) +
                  ",\"len\":" + String(rlen) +
                  ",\"hex\":\"" + bytesToHex(rbuf, (size_t)n) + "\"}";
          cnt++;
        }
      }
      delay(2);
    }
    pkts += "]";
    probeUdp.stop();
    return "{\"ok\":true,\"count\":" + String(cnt) + ",\"packets\":" + pkts + "}";
  }

  if (cmd == "tcp_exchange") {
    if (WiFi.status() != WL_CONNECTED) return "{\"ok\":false,\"error\":\"Wi-Fi not connected\"}";
    String ipStr, hexStr;
    uint32_t port = 0, timeoutMs = 1000;
    if (!jsonGetString(raw, "ip", ipStr) || !jsonGetUInt(raw, "port", port)) {
      return "{\"ok\":false,\"error\":\"Need ip and port\"}";
    }
    jsonGetString(raw, "hex", hexStr);
    jsonGetUInt(raw, "timeout_ms", timeoutMs);
    if (timeoutMs > 5000) timeoutMs = 5000;

    IPAddress target;
    if (!target.fromString(ipStr)) return "{\"ok\":false,\"error\":\"Invalid ip\"}";
    WiFiClient cli;
    if (!cli.connect(target, (uint16_t)port, timeoutMs)) {
      return "{\"ok\":false,\"error\":\"TCP connect failed\"}";
    }
    if (!hexStr.isEmpty()) {
      uint8_t buf[256];
      size_t len = hexToBytes(hexStr, buf, sizeof(buf));
      if (len > 0) cli.write(buf, len);
    }
    uint8_t rx[256];
    size_t rxLen = 0;
    uint32_t t0 = millis();
    while ((millis() - t0) < timeoutMs && rxLen < sizeof(rx)) {
      while (cli.available() && rxLen < sizeof(rx)) {
        rx[rxLen++] = (uint8_t)cli.read();
      }
      if (rxLen > 0 && !cli.available()) break;
      delay(5);
    }
    cli.stop();
    return "{\"ok\":true,\"rxLen\":" + String(rxLen) + ",\"rxHex\":\"" + bytesToHex(rx, rxLen) + "\"}";
  }

  if (cmd == "drone_stream_start") {
    if (WiFi.status() != WL_CONNECTED) return "{\"ok\":false,\"error\":\"Wi-Fi not connected\"}";
    String ipStr, hexStr, neutralHex, estopHex, initHex, hbHex;
    uint32_t port = 0, localPort = 0, hz = 20, watchdogMs = 1500, hbPort = 0;
    if (!jsonGetString(raw, "ip", ipStr) || !jsonGetUInt(raw, "port", port) || !jsonGetString(raw, "hex", hexStr)) {
      return "{\"ok\":false,\"error\":\"Need ip, port, hex\"}";
    }
    jsonGetUInt(raw, "local_port", localPort);
    jsonGetUInt(raw, "hz", hz);
    jsonGetUInt(raw, "watchdog_ms", watchdogMs);
    jsonGetString(raw, "neutral_hex", neutralHex);
    jsonGetString(raw, "estop_hex", estopHex);
    jsonGetString(raw, "init_hex", initHex);
    jsonGetString(raw, "heartbeat_hex", hbHex);
    jsonGetUInt(raw, "heartbeat_port", hbPort);

    IPAddress target;
    if (!target.fromString(ipStr)) return "{\"ok\":false,\"error\":\"Invalid ip\"}";
    size_t flen = hexToBytes(hexStr, dstream.frame, sizeof(dstream.frame));
    if (flen == 0) return "{\"ok\":false,\"error\":\"Invalid hex\"}";

    stopDroneStream(false);
    dstream.ip = target;
    dstream.port = (uint16_t)port;
    dstream.localPort = (uint16_t)localPort;
    dstream.hbPort = (uint16_t)(hbPort > 0 ? hbPort : port);
    dstream.hz = (hz < 1) ? 1 : ((hz > 50) ? 50 : hz);
    dstream.watchdogMs = (watchdogMs < 250) ? 250 : watchdogMs;
    dstream.frameLen = flen;
    dstream.neutralLen = neutralHex.isEmpty() ? 0 : hexToBytes(neutralHex, dstream.neutral, sizeof(dstream.neutral));
    dstream.estopLen = estopHex.isEmpty() ? 0 : hexToBytes(estopHex, dstream.estopPkt, sizeof(dstream.estopPkt));
    dstream.hbLen = hbHex.isEmpty() ? 0 : hexToBytes(hbHex, dstream.hbPkt, sizeof(dstream.hbPkt));
    dstream.txCount = 0;
    dstream.rxCount = 0;
    dstream.lastRxHex = "";
    dstream.estop = false;
    dstream.lastTxMs = 0;
    dstream.lastHbMs = 0;
    dstream.lastFrameMs = millis();

    if (!droneUdp.begin(dstream.localPort)) {
      return "{\"ok\":false,\"error\":\"droneUdp bind failed\"}";
    }
    if (!initHex.isEmpty()) {
      uint8_t ipkt[64];
      size_t ilen = hexToBytes(initHex, ipkt, sizeof(ipkt));
      if (ilen > 0) {
        for (int i = 0; i < 3; i++) {
          droneUdp.beginPacket(dstream.ip, dstream.port);
          droneUdp.write(ipkt, ilen);
          droneUdp.endPacket();
          delay(20);
        }
      }
    }
    dstream.active = true;
    return "{\"ok\":true,\"streaming\":true,\"ip\":\"" + dstream.ip.toString() +
           "\",\"port\":" + String(dstream.port) + ",\"hz\":" + String(dstream.hz) + "}";
  }

  if (cmd == "drone_frame") {
    String hexStr;
    if (!jsonGetString(raw, "hex", hexStr)) return "{\"ok\":false,\"error\":\"Need hex\"}";
    size_t flen = hexToBytes(hexStr, dstream.frame, sizeof(dstream.frame));
    if (flen == 0) return "{\"ok\":false,\"error\":\"Invalid hex\"}";
    dstream.frameLen = flen;
    dstream.lastFrameMs = millis();
    sendCtpFlightFrame(dstream.frame, dstream.frameLen);
    return "{\"ok\":true,\"txCount\":" + String(dstream.txCount) + "}";
  }

  if (cmd == "drone_keepalive") {
    dstream.lastFrameMs = millis();
    return "{\"ok\":true,\"txCount\":" + String(dstream.txCount) + "}";
  }

  if (cmd == "drone_estop") {
    String estopHex;
    uint32_t repeat = 10;
    jsonGetString(raw, "estop_hex", estopHex);
    jsonGetUInt(raw, "repeat", repeat);
    if (repeat < 1) repeat = 1;
    if (repeat > 20) repeat = 20;

    if (!estopHex.isEmpty()) {
      dstream.estopLen = hexToBytes(estopHex, dstream.estopPkt, sizeof(dstream.estopPkt));
    }
    if (dstream.estopLen > 0) {
      sendCtpFlightFrame(dstream.estopPkt, dstream.estopLen);
    }
    if (dstream.active && dstream.estopLen > 0) {
      for (uint32_t i = 0; i < repeat; i++) {
        droneUdp.beginPacket(dstream.ip, dstream.port);
        droneUdp.write(dstream.estopPkt, dstream.estopLen);
        droneUdp.endPacket();
        delay(20);
      }
    }
    stopDroneStream(false);
    dstream.estop = true;
    estopFlashUntilMs = millis() + 3000;
    return "{\"ok\":true,\"estop\":true}";
  }

  if (cmd == "drone_stream_stop") {
    stopDroneStream(false);
    return "{\"ok\":true,\"streaming\":false}";
  }

  if (cmd == "http_get") {
    if (WiFi.status() != WL_CONNECTED) return "{\"ok\":false,\"error\":\"Wi-Fi not connected\"}";
    String ipStr, pathStr = "/";
    uint32_t port = 8080, timeoutMs = 2000;
    if (!jsonGetString(raw, "ip", ipStr)) ipStr = WiFi.gatewayIP().toString();
    jsonGetUInt(raw, "port", port);
    jsonGetString(raw, "path", pathStr);
    jsonGetUInt(raw, "timeout_ms", timeoutMs);
    IPAddress target;
    if (!target.fromString(ipStr)) return "{\"ok\":false,\"error\":\"Invalid ip\"}";
    WiFiClient cli;
    if (!cli.connect(target, (uint16_t)port, timeoutMs)) {
      return "{\"ok\":false,\"error\":\"HTTP connect failed\"}";
    }
    cli.print("GET " + pathStr + " HTTP/1.1\r\nHost: " + ipStr + "\r\nConnection: close\r\n\r\n");
    String body;
    uint32_t t0 = millis();
    while ((millis() - t0) < timeoutMs && body.length() < 1500) {
      while (cli.available() && body.length() < 1500) {
        body += (char)cli.read();
      }
      if (!cli.connected() && !cli.available()) break;
      delay(5);
    }
    cli.stop();
    return "{\"ok\":true,\"len\":" + String(body.length()) + ",\"body\":\"" + jsonEscape(body) + "\"}";
  }

  if (cmd == "sjcam_config") {
    String mode, ssid, pass, ipStr;
    uint32_t port = camPort;
    bool joinNow = false;
    bool goHome = false;
    if (jsonGetString(raw, "bridge_mode", mode) && (mode == "sjcam" || mode == "drone")) {
      bridgeMode = mode;
      saveBridgeValue("bridge_mode", bridgeMode);
    }
    if (jsonGetString(raw, "cam_ssid", ssid)) {
      camSsid = ssid;
      saveBridgeValue("cam_ssid", camSsid);
    }
    if (jsonGetString(raw, "cam_pass", pass)) {
      camPass = pass;
      saveBridgeValue("cam_pass", camPass);
    }
    if (jsonGetString(raw, "cam_ip", ipStr) && !ipStr.isEmpty()) {
      camIp = ipStr;
      saveBridgeValue("cam_ip", camIp);
    }
    if (jsonGetUInt(raw, "cam_port", port) && port > 0 && port <= 65535) {
      camPort = (uint16_t)port;
      saveBridgeUInt("cam_port", camPort);
    }
    jsonGetBool(raw, "join", joinNow);
    jsonGetBool(raw, "home", goHome);

    if (bridgeMode == "drone") {
      freeSjcamBuffer();
      if (goHome) {
        saveBridgeValue("drone_ssid", "");
        joinHomeWifi(15000);
      }
    } else if (bridgeMode == "sjcam" && joinNow) {
      closeJieliVideo();
      freeJieliBuffers();
      stopDroneStream(true);
      dstream.estop = false;
      droneKeepAwake = false;
      if (ctpClient.connected()) ctpClient.stop();
      if (mdnsStarted) { MDNS.end(); mdnsStarted = false; }
      wifiMode = "sjcam";
      lastUartRxMs = millis();
      if (camSsid.isEmpty() || camSsid.equalsIgnoreCase("auto")) {
        WiFi.disconnect(false, false);
        WiFi.mode(WIFI_STA);
        WiFi.setSleep(false);
        WiFi.scanDelete();
        WiFi.scanNetworks(true, false);
        sjcamScanRunning = true;
        lastSjcamScanMs = millis();
        updateScoutLed();
        return "{\"ok\":true,\"bridgeMode\":\"sjcam\",\"wifiMode\":\"sjcam\",\"scanning\":true,\"connected\":false}";
      }
      bool ok = connectWifiCredentials(camSsid, camPass, cfg.hostname, 12000, false);
      updateScoutLed();
      return "{\"ok\":true,\"bridgeMode\":\"sjcam\",\"wifiMode\":\"sjcam\",\"connected\":" +
             String(ok ? "true" : "false") +
             ",\"ip\":\"" + WiFi.localIP().toString() +
             "\",\"gw\":\"" + WiFi.gatewayIP().toString() +
             "\",\"rssi\":" + String(WiFi.status() == WL_CONNECTED ? WiFi.RSSI() : 0) + "}";
    }
    updateScoutLed();
    return "{\"ok\":true,\"bridgeMode\":\"" + bridgeMode +
           "\",\"camSsid\":\"" + jsonEscape(camSsid) +
           "\",\"camIp\":\"" + jsonEscape(camIp) +
           "\",\"camPort\":" + String(camPort) + "}";
  }

  if (cmd == "sjcam_grab") {
    static uint8_t sjcamConsecConnFail = 0;
    if (WiFi.status() != WL_CONNECTED) {
      return "{\"ok\":false,\"error\":\"Wi-Fi not connected\"}";
    }
    IPAddress target;
    if (camIp.isEmpty() || !target.fromString(camIp)) {
      target = WiFi.gatewayIP();
    }
    if (target == IPAddress(0, 0, 0, 0)) {
      return "{\"ok\":false,\"error\":\"No camera IP\"}";
    }
    bool wantIdr = false;
    jsonGetBool(raw, "idr", wantIdr);

    if (camPort == 554) {
      sjcamChunkBusy = false;
      uint32_t waitStart = millis();
      while ((millis() - waitStart) < 2500) {
        pumpSjcamRtspStream(32);
        if (sjcamStreamBuf && sjcamStreamHasIdr && !rtspInIdrSlice && sjcamCompleteLen >= 64 && rtspIdrSeq > rtspLastSentIdrSeq) {
          break;
        }
        delay(2);
      }
      bool hasNewIdr = (sjcamStreamBuf && sjcamStreamHasIdr && !rtspInIdrSlice && sjcamCompleteLen >= 64 && rtspIdrSeq > rtspLastSentIdrSeq);
      bool hasCachedIdr = (wantIdr && sjcamStreamBuf && sjcamStreamHasIdr && !rtspInIdrSlice && sjcamCompleteLen >= 64);
      if (!hasNewIdr && !hasCachedIdr) {
        String errMsg = !rtspLastErr.isEmpty() ? rtspLastErr : String("rtsp_idle_no_data");
        return "{\"ok\":false,\"error\":\"" + jsonEscape(errMsg) +
               "\",\"ip\":\"" + target.toString() + "\",\"port\":554}";
      }
      sjcamTxPtr = sjcamStreamBuf;
      sjcamTxLen = sjcamCompleteLen;
      rtspLastSentIdrSeq = rtspIdrSeq;
      sjcamChunkBusy = true;
      sjcamChunkBusyMs = millis();
      return "{\"ok\":true,\"jpeg_len\":" + String(sjcamTxLen) +
             ",\"fmt\":\"h264\",\"idr\":true,\"btnSeq\":" + String(btnSeq) +
             ",\"btnEvent\":\"" + jsonEscape(btnEvent) + "\"" +
             ",\"source\":\"sjcam\",\"rssi\":" + String(WiFi.RSSI()) + "}";
    }

    size_t snapLen = 0;
    String err;
    if (!captureSjcamFrame(target, camPort, snapLen, err) || snapLen < 32) {
      sjcamLastLen = 0;
      if (err == "connect_failed") {
        sjcamConsecConnFail++;
        if (sjcamConsecConnFail >= 3 && bridgeMode == "sjcam") {
          sjcamConsecConnFail = 0;
          handleSjcamWifiAutoRejoin();
        }
      } else {
        sjcamConsecConnFail = 0;
      }
      return "{\"ok\":false,\"error\":\"" + jsonEscape(err.isEmpty() ? String("sjcam_grab failed") : err) +
             "\",\"ip\":\"" + target.toString() + "\",\"port\":" + String(camPort) + "}";
    }
    sjcamConsecConnFail = 0;
    sjcamLastLen = snapLen;
    sjcamTxPtr = sjcamJpegBuf;
    sjcamTxLen = snapLen;
    return "{\"ok\":true,\"jpeg_len\":" + String(snapLen) +
           ",\"fmt\":\"" + sjcamLastFmt + "\"" +
           ",\"btnSeq\":" + String(btnSeq) +
           ",\"btnEvent\":\"" + jsonEscape(btnEvent) + "\"" +
           ",\"source\":\"sjcam\",\"rssi\":" + String(WiFi.RSSI()) + "}";
  }

  if (cmd == "sjcam_chunk") {
    uint32_t off = 0, reqLen = 2048;
    jsonGetUInt(raw, "off", off);
    jsonGetUInt(raw, "len", reqLen);
    if (reqLen < 1) reqLen = 1;
    if (reqLen > 2048) reqLen = 2048;
    if (!sjcamTxPtr || sjcamTxLen < 32 || off >= sjcamTxLen) {
      sjcamChunkBusy = false;
      return "{\"ok\":false,\"error\":\"invalid_chunk_range\"}";
    }
    size_t n = min((size_t)reqLen, sjcamTxLen - (size_t)off);
    Serial2.println("{\"ok\":true,\"len\":" + String(n) + "}");
    Serial2.write(sjcamTxPtr + off, n);
    Serial2.write('\n');
    Serial2.flush();
    if (camPort == 554) {
      pumpSjcamRtspStream(16);
    }
    if (off + n >= sjcamTxLen) {
      sjcamChunkBusy = false;
      rtspLastDataMs = millis();
    }
    skipUartReply = true;
    return "";
  }

  if (cmd == "sjcam_snap") {
    if (WiFi.status() != WL_CONNECTED) {
      return "{\"ok\":false,\"error\":\"Wi-Fi not connected\"}";
    }
    IPAddress target;
    if (camIp.isEmpty() || !target.fromString(camIp)) {
      target = WiFi.gatewayIP();
    }
    if (target == IPAddress(0, 0, 0, 0)) {
      return "{\"ok\":false,\"error\":\"No camera IP\"}";
    }
    size_t snapLen = 0;
    String err;
    if (!captureSjcamFrame(target, camPort, snapLen, err) || snapLen < 32) {
      return "{\"ok\":false,\"error\":\"" + jsonEscape(err.isEmpty() ? String("sjcam_snap failed") : err) +
             "\",\"ip\":\"" + target.toString() + "\",\"port\":" + String(camPort) + "}";
    }
    uint8_t *srcPtr = (camPort == 554 && sjcamStreamBuf && sjcamStreamLen > rtspCurIdrStart)
                        ? (sjcamStreamBuf + rtspCurIdrStart)
                        : sjcamJpegBuf;
    String hdr = "{\"ok\":true,\"jpeg_len\":" + String(snapLen) +
                 ",\"fmt\":\"" + sjcamLastFmt + "\"" +
                 ",\"source\":\"sjcam\",\"rssi\":" + String(WiFi.RSSI()) + "}";
    Serial2.println(hdr);
    size_t off = 0;
    while (off < snapLen) {
      feedBridgeWatchdog();
      size_t chunk = min((size_t)1024, snapLen - off);
      Serial2.write(srcPtr + off, chunk);
      off += chunk;
      if ((off & 0x0FFF) == 0) yield();
    }
    Serial2.write('\n');
    Serial2.flush();
    skipUartReply = true;
    return "";
  }

  if (cmd == "jieli_stream_open" || cmd == "jieli_camera_switch") {
    freeSjcamBuffer();
    if (WiFi.status() != WL_CONNECTED) return "{\"ok\":false,\"error\":\"Wi-Fi not connected\"}";
    String ipStr = WiFi.gatewayIP().toString();
    jsonGetString(raw, "ip", ipStr);
    uint32_t port = 3333, w = 0, h = 0, fps = 25, fmt = 0, rate = 0, udpPort = 2224, cam = 0;
    jsonGetUInt(raw, "port", port);
    jsonGetUInt(raw, "w", w);
    jsonGetUInt(raw, "h", h);
    jsonGetUInt(raw, "fps", fps);
    jsonGetUInt(raw, "format", fmt);
    jsonGetUInt(raw, "rate", rate);
    jsonGetUInt(raw, "udp_port", udpPort);
    jsonGetUInt(raw, "camera", cam);
    if (w == 0) w = cam ? 240 : 640;
    if (h == 0) h = cam ? 320 : 480;

    IPAddress target;
    if (!target.fromString(ipStr)) return "{\"ok\":false,\"error\":\"Invalid ip\"}";

    if (!jvideo.workJpeg) jvideo.workJpeg = (uint8_t *)malloc(JPEG_BUF_CAP);
    if (!jvideo.readyJpeg) jvideo.readyJpeg = (uint8_t *)malloc(JPEG_BUF_CAP);
    if (!jvideo.ipReassBuf) jvideo.ipReassBuf = (uint8_t *)malloc(IP_REASS_CAP);
    if (!jvideo.workJpeg || !jvideo.readyJpeg || !jvideo.ipReassBuf) {
      return "{\"ok\":false,\"error\":\"OOM jpeg buffers\"}";
    }

    closeJieliVideo();
    if (ctpClient.connected()) ctpClient.stop();
    delay(80);
    jvideo.ip = target;
    jvideo.ctpPort = (uint16_t)port;
    jvideo.camera = (uint8_t)(cam ? 1 : 0);
    jvideo.udpPort1 = (uint16_t)udpPort;
    jvideo.udpPort2 = 2225;
    jvideo.udpPort3 = 6666;
    jvideo.pkts = 0;
    jvideo.frames = 0;
    jvideo.ipFrags = 0;
    jvideo.ipReassDone = 0;
    jvideo.readyLen = 0;
    jvideo.workLen = 0;
    jvideo.detectedHdrLen = -1;
    jvideo.lastHdrLen = 0;
    memset(jvideo.lastHdrBytes, 0, sizeof(jvideo.lastHdrBytes));
    jvideo.lastCtpNotify = "";

    jvideo.open = true;
    jvideo.wanted = true;
    jvideo.wantedW = (uint16_t)w;
    jvideo.wantedH = (uint16_t)h;
    jvideo.wantedFps = (uint8_t)fps;
    jvideo.lastFrameMs = millis();
    lastStreamReopenMs = millis();
    installJieliNetifHook();

    if (!ctpClient.connect(target, (uint16_t)port, 2500)) {
      jvideo.open = false;
      removeJieliNetifHook();
      return "{\"ok\":false,\"error\":\"CTP connect failed\"}";
    }

    sendCtpPacket("APP_ACCESS", "{\"op\":\"PUT\",\"param\":{\"type\":\"0\",\"ver\":\"25\"}}");
    String acc = drainCtpSummary(450, 240);
    sendCtpPacket("DATE_TIME", "{\"op\":\"PUT\",\"param\":{\"date\":\"20261212145500\"}}");
    sendCtpPacket("CTP_KEEP_ALIVE", "{\"op\":\"PUT\"}");
    drainCtpSummary(120, 64);

    String openParam = String("{\"op\":\"PUT\",\"param\":{\"format\":\"") + String(fmt) +
                       "\",\"h\":\"" + String(h) +
                       "\",\"w\":\"" + String(w) +
                       "\",\"fps\":\"" + String(fps) +
                       "\",\"rtsp\":\"0\",\"rate\":\"" + String(rate) + "\"}}";
    const char *openTopic = (jvideo.camera == 1) ? "OPEN_PULL_RT_STREAM" : "OPEN_RT_STREAM";
    sendCtpPacket(openTopic, openParam);
    String openRep = drainCtpSummary(450, 240);

    jvideo.lastKeepAliveMs = millis();
    lastKeepAwakeMs = millis();
    jvideo.lastCtp = acc + " | " + openRep;

    uint32_t t0 = millis();
    while ((millis() - t0) < 1500) {
      while (ctpClient.available()) {
        char ch = (char)ctpClient.read();
        if (jvideo.lastCtpNotify.length() < 280) {
          jvideo.lastCtpNotify += (ch >= 0x20 && ch < 0x7F) ? ch : ' ';
        }
      }
      if (jvideo.frames > 0 && (millis() - t0) > 250) break;
      delay(5);
    }

    return "{\"ok\":true,\"open\":true,\"camera\":" + String(jvideo.camera) +
           ",\"ip\":\"" + target.toString() +
           "\",\"pkts\":" + String(jvideo.pkts) +
           ",\"frames\":" + String(jvideo.frames) +
           ",\"ipFrags\":" + String(jvideo.ipFrags) +
           ",\"ipReass\":" + String(jvideo.ipReassDone) +
           ",\"port\":" + String(jvideo.activePort) +
           ",\"readyLen\":" + String(jvideo.readyLen) +
           ",\"hdrLen\":" + String(jvideo.detectedHdrLen) +
           ",\"lastHdr\":\"" + bytesToHex(jvideo.lastHdrBytes, jvideo.lastHdrLen) +
           "\",\"ctp\":\"" + jsonEscape(jvideo.lastCtp) + "\"}";
  }

  if (cmd == "jieli_sensors") {
    if (WiFi.status() != WL_CONNECTED) return "{\"ok\":false,\"error\":\"Wi-Fi not connected\"}";
    if (!ensureCtpConnected(350)) {
      return "{\"ok\":false,\"error\":\"CTP connect failed\"}";
    }
    static const char *topics[] = {
        "BAT_STATUS", "SD_STATUS", "VIDEO_PARAM", "PULL_VIDEO_STATUS",
        "VIDEO_MIC", "WIND_VELOCITY", "FLIGHT_FLIP", "AP_SSID_INFO"
    };
    for (const char *tp : topics) {
      sendCtpPacket(tp, "{\"op\":\"GET\"}");
      delay(15);
    }
    String rep = drainCtpSummary(550, 1200);
    return "{\"ok\":true,\"ctp\":\"" + jsonEscape(rep) +
           "\",\"rssi\":" + String(WiFi.RSSI()) +
           ",\"keepAwake\":" + String(droneKeepAwake ? "true" : "false") +
           ",\"streaming\":" + String(dstream.active ? "true" : "false") +
           ",\"videoOpen\":" + String(jvideo.open ? "true" : "false") + "}";
  }

  if (cmd == "jieli_ctp_cmd") {
    if (WiFi.status() != WL_CONNECTED) return "{\"ok\":false,\"error\":\"Wi-Fi not connected\"}";
    String topic, payload = "{\"op\":\"GET\"}";
    if (!jsonGetString(raw, "topic", topic) || topic.isEmpty()) {
      return "{\"ok\":false,\"error\":\"Need topic\"}";
    }
    jsonGetString(raw, "payload", payload);
    uint32_t waitMs = 450;
    jsonGetUInt(raw, "wait_ms", waitMs);
    if (waitMs > 2500) waitMs = 2500;

    if (!ensureCtpConnected(300)) {
      return "{\"ok\":false,\"error\":\"CTP connect failed\"}";
    }
    sendCtpPacket(topic, payload);
    String rep = drainCtpSummary(waitMs, 512);
    return "{\"ok\":true,\"topic\":\"" + jsonEscape(topic) + "\",\"reply\":\"" + jsonEscape(rep) + "\"}";
  }

  if (cmd == "jieli_stream_close") {
    jvideo.wanted = false;
    closeJieliVideo();
    return "{\"ok\":true,\"open\":false}";
  }

  if (cmd == "jieli_udp_peek") {
    uint32_t listenMs = 700;
    jsonGetUInt(raw, "listen_ms", listenMs);
    if (listenMs > 3000) listenMs = 3000;
    uint32_t t0 = millis();
    while ((millis() - t0) < listenMs) {
      delay(10);
    }
    return "{\"ok\":true,\"pkts\":" + String(jvideo.pkts) +
           ",\"frames\":" + String(jvideo.frames) +
           ",\"ipFrags\":" + String(jvideo.ipFrags) +
           ",\"ipReass\":" + String(jvideo.ipReassDone) +
           ",\"readyLen\":" + String(jvideo.readyLen) +
           ",\"lastHdr\":\"" + bytesToHex(jvideo.lastHdrBytes, jvideo.lastHdrLen) + "\"}";
  }

  if (cmd == "set_baud") {
    uint32_t baud = 0;
    if (!jsonGetUInt(raw, "baud", baud) ||
        (baud != 460800 && baud != 1000000 && baud != 1500000 && baud != 2000000)) {
      return "{\"ok\":false,\"error\":\"Unsupported baud\"}";
    }
    Serial2.println("{\"ok\":true,\"baud\":" + String(baud) + "}");
    Serial2.flush();
    delay(10);
    setBridgeUartBaud(baud);
    lastUartRxMs = millis();
    skipUartReply = true;
    return "";
  }

  if (cmd == "jieli_snap") {
    uint32_t timeoutMs = 450;
    jsonGetUInt(raw, "timeout_ms", timeoutMs);
    if (timeoutMs > 1500) timeoutMs = 1500;
    if (jvideo.readyLen > 0 && jvideo.frames == lastSnapFrameSeq) {
      uint32_t waitCap = min(timeoutMs, (uint32_t)110);
      uint32_t tw0 = millis();
      while ((millis() - tw0) < waitCap && jvideo.frames == lastSnapFrameSeq) {
        feedBridgeWatchdog();
        yield();
        delay(2);
      }
    }
    if (!(jvideo.readyLen > 0 && (millis() - jvideo.lastFrameMs) < 500)) {
      uint32_t prevFrames = jvideo.frames;
      uint32_t t0 = millis();
      while ((millis() - t0) < timeoutMs) {
        feedBridgeWatchdog();
        if (jvideo.readyLen > 0 && (jvideo.frames > prevFrames || (millis() - jvideo.lastFrameMs) < 1200)) {
          break;
        }
        yield();
        delay(4);
      }
    }
    if (jvideo.readyLen > 0 && jvideo.readyJpeg &&
        (!jvideo.readyMux || xSemaphoreTake(jvideo.readyMux, pdMS_TO_TICKS(150)) == pdTRUE)) {
      size_t snapLen = jvideo.readyLen;
      lastSnapFrameSeq = jvideo.frames;
      String hdr = "{\"ok\":true,\"jpeg_len\":" + String(snapLen) +
                   ",\"frames\":" + String(jvideo.frames) +
                   ",\"pkts\":" + String(jvideo.pkts) +
                   ",\"ipFrags\":" + String(jvideo.ipFrags) +
                   ",\"ipReass\":" + String(jvideo.ipReassDone) +
                   ",\"port\":" + String(jvideo.activePort) + "}";
      Serial2.println(hdr);
      size_t off = 0;
      while (off < snapLen) {
        size_t chunk = min((size_t)1024, snapLen - off);
        Serial2.write(jvideo.readyJpeg + off, chunk);
        off += chunk;
        if ((off & 0x0FFF) == 0) yield();
      }
      if (jvideo.readyMux) xSemaphoreGive(jvideo.readyMux);
      Serial2.write('\n');
      Serial2.flush();
      skipUartReply = true;
      return "";
    }
    return "{\"ok\":false,\"error\":\"no jpeg frame\",\"pkts\":" + String(jvideo.pkts) +
           ",\"frames\":" + String(jvideo.frames) +
           ",\"ipFrags\":" + String(jvideo.ipFrags) +
           ",\"ipReass\":" + String(jvideo.ipReassDone) +
           ",\"hdrLen\":" + String(jvideo.detectedHdrLen) +
           ",\"lastHdr\":\"" + bytesToHex(jvideo.lastHdrBytes, jvideo.lastHdrLen) + "\"}";
  }

  if (cmd == "ota_begin") {
    jvideo.wanted = false;
    closeJieliVideo();
    freeSjcamBuffer();
    stopDroneStream(true);
    if (uartOtaActive) Update.abort();
    uartOtaActive = true;
    uartOtaWritten = 0;
    updateScoutLed();
    if (!Update.begin(UPDATE_SIZE_UNKNOWN, U_FLASH)) {
      uartOtaActive = false;
      return "{\"ok\":false,\"error\":\"" + jsonEscape(Update.errorString()) + "\"}";
    }
    return "{\"ok\":true,\"partition\":\"" + getRunningPartitionLabel() + "\"}";
  }

  if (cmd == "ota_chunk") {
    feedBridgeWatchdog();
    if (!uartOtaActive) return "{\"ok\":false,\"error\":\"OTA not started\"}";
    uint32_t off = 0, len = 0, crc = 0;
    String b64;
    if (!jsonGetUInt(raw, "off", off) || !jsonGetUInt(raw, "len", len) ||
        !jsonGetUInt(raw, "crc", crc) || !jsonGetString(raw, "b64", b64)) {
      return "{\"ok\":false,\"error\":\"Invalid ota_chunk fields\"}";
    }
    if (off != uartOtaWritten) {
      return "{\"ok\":false,\"error\":\"Offset mismatch\"}";
    }
    if (len == 0 || len > 1024) {
      return "{\"ok\":false,\"error\":\"Bad chunk len\"}";
    }
    uint8_t buf[1024];
    size_t decoded = base64Decode(b64, buf, sizeof(buf));
    if (decoded != len) {
      return "{\"ok\":false,\"error\":\"Base64 len mismatch\"}";
    }
    if (calcCrc32(buf, decoded) != crc) {
      return "{\"ok\":false,\"error\":\"CRC32 mismatch\"}";
    }
    if (Update.write(buf, decoded) != decoded) {
      uartOtaActive = false;
      Update.abort();
      return "{\"ok\":false,\"error\":\"" + jsonEscape(Update.errorString()) + "\"}";
    }
    uartOtaWritten += (uint32_t)decoded;
    return "{\"ok\":true,\"written\":" + String(uartOtaWritten) + "}";
  }

  if (cmd == "ota_end") {
    if (!uartOtaActive) return "{\"ok\":false,\"error\":\"OTA not active\"}";
    uint32_t expectedSize = 0;
    if (jsonGetUInt(raw, "size", expectedSize) && expectedSize != uartOtaWritten) {
      uartOtaActive = false;
      Update.abort();
      return "{\"ok\":false,\"error\":\"Total size mismatch\"}";
    }
    bool ok = Update.end(true);
    uartOtaActive = false;
    if (!ok) {
      return "{\"ok\":false,\"error\":\"" + jsonEscape(Update.errorString()) + "\"}";
    }
    pendingRestart = true;
    return "{\"ok\":true,\"written\":" + String(uartOtaWritten) + ",\"rebooting\":true}";
  }

  if (cmd == "ota_abort") {
    if (uartOtaActive) {
      Update.abort();
      uartOtaActive = false;
    }
    return "{\"ok\":true}";
  }

  if (cmd == "set_uart_mode") {
    String mode;
    if (!jsonGetString(raw, "uart_mode", mode) || (mode != "grove" && mode != "header")) {
      return "{\"ok\":false,\"error\":\"uart_mode must be grove or header\"}";
    }
    cfg.uartMode = mode;
    saveBridgeValue("uart_mode", mode);
    bool reboot = false;
    jsonGetBool(raw, "reboot", reboot);
    if (reboot) pendingRestart = true;
    return "{\"ok\":true,\"uart_mode\":\"" + mode + "\"}";
  }

  if (cmd == "reboot") {
    pendingRestart = true;
    return "{\"ok\":true,\"rebooting\":true}";
  }

  return "{\"ok\":false,\"error\":\"Unknown cmd\"}";
}

static void pollUartCommands() {
  static String lineBuf;
  while (Serial2.available()) {
    char c = (char)Serial2.read();
    if (c == '\r') continue;
    if (c == '\n') {
      lineBuf.trim();
      if (!lineBuf.isEmpty()) {
        if (lineBuf.startsWith("{")) {
          lastUartRxMs = millis();
          markAppValidOnce();
          skipUartReply = false;
          String resp = executeScoutCommand(lineBuf);
          if (!skipUartReply) {
            Serial2.println(resp);
            Serial2.flush();
          }
        }
        lineBuf = "";
        if (pendingRestart) {
          delay(250);
          ESP.restart();
        }
      } else {
        lineBuf = "";
      }
    } else if ((uint8_t)c >= 0x20 && (uint8_t)c <= 0x7E) {
      if (lineBuf.isEmpty() && c != '{') continue;
      if (lineBuf.length() < 2048) lineBuf += c;
    }
  }
}

static void handleRoot() {
  String html = "<!doctype html><html><head><meta charset='utf-8'><title>Pocket Drone Scout</title>"
                "<style>body{font-family:sans-serif;max-width:680px;margin:24px auto;background:#0f172a;color:#e2e8f0;padding:0 16px}"
                "pre{background:#1e293b;padding:12px;border-radius:8px;overflow:auto}"
                "form{background:#1e293b;padding:12px;border-radius:8px;margin:12px 0}</style></head><body>"
                "<h2>Pocket Cloud Drone Scout (Echo B)</h2>"
                "<p>LED: Orange = Home Wi-Fi, Green = Drone AP, Blinking Green = Streaming, Red = E-STOP</p>"
                "<pre>" + buildScoutStatusJson(false) + "</pre>"
                "<form method='POST' action='/update' enctype='multipart/form-data'>"
                "<strong>Echo B (Scout) Wi-Fi OTA:</strong> <input type='file' name='update' accept='.bin'> "
                "<button type='submit'>Flash Scout</button></form>"
                "</body></html>";
  webServer.send(200, "text/html", html);
}

void setup() {
  Serial.begin(115200);
  delay(150);
  Serial.println("\n[pocket-drone-scout] Booting...");
  jvideo.readyMux = xSemaphoreCreateMutex();
  pinMode(BTN_PIN, INPUT);
  initLed();
  loadBridgeConfig(cfg, "pocket-drone-scout");
  initBridgeWatchdog(15000);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  initBridgeUart(false, cfg.uartMode);
  lastUartRxMs = millis();

  bridgeMode = loadBridgeValue("bridge_mode", "drone");
  if (bridgeMode != "sjcam") bridgeMode = "drone";
  camSsid = loadBridgeValue("cam_ssid", "");
  camPass = loadBridgeValue("cam_pass", "12345678");
  camIp = loadBridgeValue("cam_ip", "192.168.1.254");
  camPort = (uint16_t)loadBridgeUInt("cam_port", 554);
  if (camPort == 0) camPort = 554;

  bool joinedOnBoot = false;
  if (bridgeMode == "sjcam") {
    wifiMode = "sjcam";
    droneKeepAwake = false;
    joinedOnBoot = true; // Keep Scout in sjcam mode so loop() scans/reconnects when C300 powers on
    if (!camSsid.isEmpty() && !camSsid.equalsIgnoreCase("auto")) {
      Serial.printf("[wifi] SJCAM mode boot-joining '%s'...\n", camSsid.c_str());
      if (connectWifiCredentials(camSsid, camPass, cfg.hostname, 6000, false)) {
        Serial.printf("[wifi] Boot-joined SJCAM AP %s IP=%s\n", camSsid.c_str(), WiFi.localIP().toString().c_str());
      } else {
        WiFi.disconnect(false, false);
        Serial.println("[wifi] SJCAM AP not visible yet; will retry in loop");
      }
    } else {
      Serial.println("[wifi] SJCAM auto-discovery mode armed; scanning in loop");
    }
  } else {
    String savedDroneSsid = loadBridgeValue("drone_ssid", "");
    String savedDronePass = loadBridgeValue("drone_pass", "");
    if (!savedDroneSsid.isEmpty()) {
      Serial.printf("[wifi] Trying last drone AP '%s' on boot...\n", savedDroneSsid.c_str());
      if (savedDronePass.isEmpty()) WiFi.begin(savedDroneSsid.c_str());
      else WiFi.begin(savedDroneSsid.c_str(), savedDronePass.c_str());
      uint32_t td0 = millis();
      while (WiFi.status() != WL_CONNECTED && (millis() - td0) < 6000) {
        feedBridgeWatchdog();
        delay(150);
      }
      if (WiFi.status() == WL_CONNECTED) {
        wifiMode = "drone";
        lastDroneSsid = savedDroneSsid;
        lastDronePass = savedDronePass;
        droneKeepAwake = true;
        keepAwakeInitSent = false;
        joinedOnBoot = true;
        Serial.printf("[wifi] Boot-joined drone AP %s IP=%s\n", savedDroneSsid.c_str(), WiFi.localIP().toString().c_str());
      } else {
        WiFi.disconnect(false, false);
      }
    }
  }

  if (!joinedOnBoot) {
    if (joinHomeWifi(12000)) {
      Serial.printf("[wifi] Connected home IP=%s RSSI=%d\n", WiFi.localIP().toString().c_str(), WiFi.RSSI());
      Serial.printf("[mdns] http://%s.local\n", cfg.hostname.c_str());
    } else {
      Serial.println("[wifi] Home Wi-Fi not connected yet (UART link & serial CLI active)");
    }
  }

  webServer.on("/", HTTP_GET, handleRoot);
  webServer.on("/health", HTTP_GET, []() {
    webServer.send(200, "application/json", buildScoutStatusJson(false));
  });
  registerSelfOtaRoutes(webServer, selfOta);
  webServer.on("/cmd", HTTP_POST, []() {
    String body = webServer.arg("plain");
    String resp = executeScoutCommand(body);
    webServer.send(200, "application/json", resp);
    if (pendingRestart) {
      delay(250);
      ESP.restart();
    }
  });
  webServer.begin();
  updateScoutLed();
  Serial.println("Type HELP for serial CLI.");
}

void loop() {
  feedBridgeWatchdog();
  pollSerialCli(cfg, false, printScoutStatus);
  pollUartCommands();
  if (wifiMode == "home" && !uartOtaActive) {
    webServer.handleClient();
  }

  // Auto-reconnect / auto-discover SJCAM C300 AP when in sjcam mode (no droneKeepAwake/CTP)
  if (wifiMode == "sjcam" && !uartOtaActive) {
    uint32_t now = millis();
    if (WiFi.status() != WL_CONNECTED) {
      if (camSsid.isEmpty() || camSsid.equalsIgnoreCase("auto")) {
        if (sjcamScanRunning) {
          int n = WiFi.scanComplete();
          if (n >= 0) {
            String bestSsid = "";
            int bestRssi = -999;
            bool bestOpen = false;
            for (int i = 0; i < n; i++) {
              String s = WiFi.SSID(i);
              int r = WiFi.RSSI(i);
              if (isSjcamSsid(s) && r > bestRssi) {
                bestRssi = r;
                bestSsid = s;
                bestOpen = (WiFi.encryptionType(i) == WIFI_AUTH_OPEN);
              }
            }
            WiFi.scanDelete();
            sjcamScanRunning = false;
            if (!bestSsid.isEmpty()) {
              detectedCamSsid = bestSsid;
              lastReconnectTryMs = now;
              Serial.printf("[wifi] Auto-discovered SJCAM AP '%s' (%d dBm)\n", bestSsid.c_str(), bestRssi);
              WiFi.mode(WIFI_STA);
              WiFi.setSleep(false);
              if (bestOpen || camPass.isEmpty()) WiFi.begin(bestSsid.c_str());
              else WiFi.begin(bestSsid.c_str(), camPass.c_str());
            }
          } else if (n == WIFI_SCAN_FAILED) {
            sjcamScanRunning = false;
          }
        } else if ((now - lastSjcamScanMs) >= 4500 && (now - lastReconnectTryMs) >= 4500) {
          lastSjcamScanMs = now;
          WiFi.mode(WIFI_STA);
          WiFi.setSleep(false);
          WiFi.scanNetworks(true, false);
          sjcamScanRunning = true;
        }
      } else if ((now - lastReconnectTryMs) >= 3500) {
        lastReconnectTryMs = now;
        WiFi.mode(WIFI_STA);
        WiFi.setSleep(false);
        if (camPass.isEmpty()) WiFi.begin(camSsid.c_str());
        else WiFi.begin(camSsid.c_str(), camPass.c_str());
      }
    } else {
      sjcamScanRunning = false;
      if (sjcamChunkBusy && (now - sjcamChunkBusyMs) > 2500) {
        sjcamChunkBusy = false;
      }
      IPAddress camTarget;
      if (camIp.isEmpty() || !camTarget.fromString(camIp)) camTarget = WiFi.gatewayIP();
      pumpNvtEventSocket(camTarget);
      if (camPort == 554) {
        pumpSjcamRtspStream(32);
      }
    }
  }

  // Auto-reconnect to lastDroneSsid & keep drone awake when on drone AP
  if (wifiMode == "drone" && !uartOtaActive) {
    uint32_t now = millis();
    if (WiFi.status() != WL_CONNECTED) {
      keepAwakeInitSent = false;
      if (!lastDroneSsid.isEmpty() && (now - lastReconnectTryMs) >= 3500) {
        lastReconnectTryMs = now;
        WiFi.mode(WIFI_STA);
        WiFi.setSleep(false);
        if (lastDronePass.isEmpty()) WiFi.begin(lastDroneSsid.c_str());
        else WiFi.begin(lastDroneSsid.c_str(), lastDronePass.c_str());
      }
    } else {
      if (ctpClient.connected() && ctpClient.available()) {
        String msg;
        while (ctpClient.available()) {
          char ch = (char)ctpClient.read();
          lastCtpRxMs = millis();
          if (msg.length() < 280) msg += (ch >= 0x20 && ch < 0x7F) ? ch : ' ';
        }
        if (!msg.isEmpty()) {
          jvideo.lastCtpNotify = msg;
          if (msg.indexOf("FLIGHT_CONTROL") >= 0) ctpFlightAck = msg;
        }
      }
      // Half-open CTP TCP socket watchdog (no RX for >15s while connected)
      if (ctpClient.connected() && lastCtpRxMs > 0 && (now - lastCtpRxMs) > 15000) {
        ctpClient.stop();
        keepAwakeInitSent = false;
      }

      if (jvideo.open) {
        pumpJieliVideo();
        if ((now - jvideo.lastKeepAliveMs) >= 5000) {
          jvideo.lastKeepAliveMs = now;
          sendCtpPacket("CTP_KEEP_ALIVE", "{\"op\":\"PUT\"}");
        }
      }

      // Auto-reopen Jieli stream if wanted but silent for >6s
      if (jvideo.wanted &&
          (!jvideo.open || (jvideo.lastFrameMs > 0 && (now - jvideo.lastFrameMs) > 6000)) &&
          (now - lastStreamReopenMs) >= 5000) {
        lastStreamReopenMs = now;
        if (!jvideo.workJpeg) jvideo.workJpeg = (uint8_t *)malloc(JPEG_BUF_CAP);
        if (!jvideo.readyJpeg) jvideo.readyJpeg = (uint8_t *)malloc(JPEG_BUF_CAP);
        if (!jvideo.ipReassBuf) jvideo.ipReassBuf = (uint8_t *)malloc(IP_REASS_CAP);
        if (jvideo.workJpeg && jvideo.readyJpeg && jvideo.ipReassBuf && ensureCtpConnected(200)) {
          jvideo.open = true;
          installJieliNetifHook();
          uint16_t w = jvideo.wantedW ? jvideo.wantedW : 320;
          uint16_t h = jvideo.wantedH ? jvideo.wantedH : 240;
          uint8_t fps = jvideo.wantedFps ? jvideo.wantedFps : 25;
          String openParam = String("{\"op\":\"PUT\",\"param\":{\"format\":\"0\",\"h\":\"") + String(h) +
                             "\",\"w\":\"" + String(w) +
                             "\",\"fps\":\"" + String(fps) +
                             "\",\"rtsp\":\"0\",\"rate\":\"0\"}}";
          const char *openTopic = (jvideo.camera == 1) ? "OPEN_PULL_RT_STREAM" : "OPEN_RT_STREAM";
          sendCtpPacket("CTP_KEEP_ALIVE", "{\"op\":\"PUT\"}");
          sendCtpPacket(openTopic, openParam);
          jvideo.lastFrameMs = now;
        }
      }

      // Dual-path Keep-Awake: 5 Hz UDP 3456 neutral + 1 Hz HFun 8-byte heartbeat + 0.5 Hz CTP FLIGHT_CONTROL
      if (droneKeepAwake && !dstream.active) {
        IPAddress gw = WiFi.gatewayIP();
        if (gw != IPAddress(0, 0, 0, 0)) {
          if (!keepAwakeUdpBound) {
            keepAwakeUdpBound = keepAwakeUdp.begin(0);
          }
          if (keepAwakeUdpBound && !keepAwakeInitSent) {
            static const uint8_t initPkt[1] = {0x00};
            for (int i = 0; i < 3; i++) {
              keepAwakeUdp.beginPacket(gw, 3456);
              keepAwakeUdp.write(initPkt, sizeof(initPkt));
              keepAwakeUdp.endPacket();
            }
            keepAwakeInitSent = true;
          }
          static const uint8_t idleFrame[20] = {
              0x66, 0x14, 0x80, 0x80, 0x80, 0x80, 0x00, 0x00, 0x00, 0x00,
              0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x99
          };
          if (keepAwakeUdpBound && (now - lastKeepAwakeUdpMs) >= 200) {
            lastKeepAwakeUdpMs = now;
            keepAwakeUdp.beginPacket(gw, 3456);
            keepAwakeUdp.write(idleFrame, sizeof(idleFrame));
            if (keepAwakeUdp.endPacket()) keepAwakeUdpTx++;
          }
          if (keepAwakeUdpBound && (now - lastKeepAwakeHbMs) >= 1000) {
            lastKeepAwakeHbMs = now;
            static const uint8_t hb8[8] = {0, 0, 0, 0, 0, 0, 0, 0};
            keepAwakeUdp.beginPacket(gw, 3456);
            keepAwakeUdp.write(hb8, sizeof(hb8));
            keepAwakeUdp.endPacket();
          }
          if ((now - lastKeepAwakeMs) >= 2000) {
            lastKeepAwakeMs = now;
            if (ensureCtpConnected(120)) {
              if ((now - lastKeepAliveAckMs) >= 5000) {
                lastKeepAliveAckMs = now;
                sendCtpPacket("CTP_KEEP_ALIVE", "{\"op\":\"PUT\"}");
                sendCtpPacket("BAT_STATUS", "{\"op\":\"GET\"}");
              }
              sendCtpFlightFrame(idleFrame, sizeof(idleFrame));
              keepAwakeCtpTx++;
            }
          }
        }
      }
    }
  }

  // Non-blocking periodic drone UDP control loop + CTP FLIGHT_CONTROL mirror + watchdog
  if (dstream.active) {
    uint32_t now = millis();
    uint32_t silence = now - dstream.lastFrameMs;
    if (silence > 2UL * dstream.watchdogMs) {
      stopDroneStream(true);
      dstream.estop = true;
      estopFlashUntilMs = now + 3000;
    } else {
      if (dstream.hbLen > 0 && (now - dstream.lastHbMs) >= 1000) {
        dstream.lastHbMs = now;
        droneUdp.beginPacket(dstream.ip, dstream.hbPort);
        droneUdp.write(dstream.hbPkt, dstream.hbLen);
        droneUdp.endPacket();
      }
      uint32_t intervalMs = 1000UL / dstream.hz;
      if ((now - dstream.lastTxMs) >= intervalMs) {
        dstream.lastTxMs = now;
        const uint8_t *pkt = (silence > dstream.watchdogMs && dstream.neutralLen > 0)
                                 ? dstream.neutral
                                 : dstream.frame;
        size_t plen = (silence > dstream.watchdogMs && dstream.neutralLen > 0)
                          ? dstream.neutralLen
                          : dstream.frameLen;
        droneUdp.beginPacket(dstream.ip, dstream.port);
        droneUdp.write(pkt, plen);
        droneUdp.endPacket();
        dstream.txCount++;
        if (ctpFlightMirror && (now - lastCtpFlightMs) >= 125) {
          lastCtpFlightMs = now;
          sendCtpFlightFrame(pkt, plen);
        }
      }
      int rlen = droneUdp.parsePacket();
      if (rlen > 0) {
        uint8_t rbuf[64];
        int n = droneUdp.read(rbuf, sizeof(rbuf));
        if (n > 0) {
          dstream.rxCount++;
          dstream.lastRxHex = bytesToHex(rbuf, (size_t)n);
        }
      }
    }
  }

  // Auto-revert UART to safe 460800 boot/OTA baud if silent at high speed
  if (currentUartBaud != UART_BAUD && !uartOtaActive && (millis() - lastUartRxMs) > 6000) {
    setBridgeUartBaud(UART_BAUD);
  }

  // Fail-safe return to home Wi-Fi if wired Proxy goes silent while on drone/sjcam AP
  if ((wifiMode == "drone" || wifiMode == "sjcam") && !cfg.ssid.isEmpty() &&
      (millis() - lastUartRxMs) > (cfg.failbackSec * 1000UL)) {
    Serial.println("[failback] UART idle timeout on drone AP; returning to home Wi-Fi");
    joinHomeWifi(15000);
    lastUartRxMs = millis();
  }

  // Front U-Button: short press = instant E-STOP, 3s hold = return to home Wi-Fi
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
      joinHomeWifi(15000);
    } else if (held >= 40) {
      stopDroneStream(true);
      dstream.estop = true;
      estopFlashUntilMs = millis() + 3000;
    }
  }

  updateScoutLed();
  delay(jvideo.open ? 1 : 2);
}
