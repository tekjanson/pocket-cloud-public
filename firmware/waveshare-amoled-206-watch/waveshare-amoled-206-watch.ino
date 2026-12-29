#include <Arduino.h>
#include <Wire.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <WebServer.h>
#include <ESPmDNS.h>
#include <Update.h>
#include <Preferences.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <NimBLEDevice.h>
#include <NimBLEHIDDevice.h>
#include <esp_ota_ops.h>
#include <time.h>
#include <sys/time.h>
#include <math.h>

#include <Arduino_GFX_Library.h>
#include "pin_config.h"
#include "config.h"
#include "watch_ui.h"
#include <XPowersLib.h>

#if WATCH_HAS_ZIGBEE
#include <Zigbee.h>
#endif

// =============================================================================
// Display: CO5300 QSPI 410x502 AMOLED
// =============================================================================
Arduino_DataBus *bus = new Arduino_ESP32QSPI(
    LCD_CS, LCD_SCLK, LCD_SDIO0, LCD_SDIO1, LCD_SDIO2, LCD_SDIO3);
Arduino_CO5300 *gfx = new Arduino_CO5300(
    bus, LCD_RESET, 0 /* rotation */, LCD_WIDTH, LCD_HEIGHT,
    22 /* col_offset1 */, 0 /* row_offset1 */, 0 /* col_offset2 */, 0 /* row_offset2 */);

// =============================================================================
// Peripherals, NVS & Networking
// =============================================================================
XPowersPMU pmu;
Preferences prefs;
WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);
WebServer web(80);
#if WATCH_HAS_ZIGBEE
ZigbeeSwitch *zbSwitch = nullptr;
#endif

static inline bool isZigbeeConnected() {
#if WATCH_HAS_ZIGBEE
  return Zigbee.connected();
#else
  return false;
#endif
}

// NVS-backed state
uint8_t radioMode = 0;   // 0 = Wi-Fi+BLE, 1 = Zigbee ED
uint8_t otaState = 0;    // 0 = Normal, 1 = Auto-OTA (LAN first -> Hotspot fallback), 2 = Hotspot OTA trigger
uint8_t returnMode = 0;  // radioMode to restore after OTA finishes

String cfgWifiSsid;
String cfgWifiPass;
String cfgHotSsid;
String cfgHotPass;
String cfgLanOtaUrl;
String cfgRemOtaUrl;
String cfgRemToken;

bool pmuReady = false;
bool touchReady = false;
bool qmiReady = false;
bool rtcReady = false;
bool webStarted = false;
bool mdnsStarted = false;
bool rollbackConfirmed = false;
bool zbStarted = false;
bool lastZbConnected = false;
bool otaRunning = false;
bool otaPushFailed = false;
bool otaPushOk = false;
size_t otaPushExpected = 0;
size_t otaPushWritten = 0;
size_t otaPushLastDrawBytes = 0;
String otaPushError = "";
int lastOtaPct = -1;
String serialBuf;

volatile bool touchIrq = false;

// =============================================================================
// BLE UUIDs (ANCS & Current Time Service)
// =============================================================================
static NimBLEUUID ancsServiceUUID("7905F431-B5CE-4E99-A40F-4B1E122D00D0");
static NimBLEUUID ancsNotifSrcUUID("9FBF120D-6301-42D9-8C58-25E699A21DBD");
static NimBLEUUID ancsCtrlPtUUID("69D1D8F3-45E1-49A8-9821-9BBDFDAAD9D9");
static NimBLEUUID ancsDataSrcUUID("22EAC6E9-24D6-4BB5-BE44-B36ACE7C7BFB");

static NimBLEUUID ctsServiceUUID((uint16_t)0x1805);
static NimBLEUUID ctsCurrentTimeUUID((uint16_t)0x2A2B);

NimBLEServer *pServer = nullptr;
NimBLEHIDDevice *pHid = nullptr;
NimBLECharacteristic *pHidInput = nullptr;
NimBLECharacteristic *pBridgeRx = nullptr;
NimBLECharacteristic *pBridgeTx = nullptr;
NimBLERemoteCharacteristic *pAncsCtrlPt = nullptr;

volatile bool bleConnected = false;
volatile bool bleEncrypted = false;
volatile bool bleBridgeReady = false;
volatile bool bleBridgeNetOk = false;
volatile bool ancsPendingSetup = false;
volatile uint16_t peerConnHandle = BLE_HS_CONN_HANDLE_NONE;
bool ancsReady = false;
uint32_t bleHttpSeq = 0;
String bleWeather = "";

// Thread-safe static RX line queue for BLE GATT Bridge (NimBLE callback -> loop)
static portMUX_TYPE bridgeMux = portMUX_INITIALIZER_UNLOCKED;
static constexpr size_t BRIDGE_LINE_MAX = 768;
static constexpr uint8_t BRIDGE_QUEUE_CAP = 4;
static char bridgeRxAccum[BRIDGE_LINE_MAX];
static size_t bridgeRxAccumLen = 0;
static char bridgeRxQueue[BRIDGE_QUEUE_CAP][BRIDGE_LINE_MAX];
static size_t bridgeRxLens[BRIDGE_QUEUE_CAP];
static uint8_t bridgeRxHead = 0;
static uint8_t bridgeRxTail = 0;
static uint8_t bridgeRxCount = 0;

volatile bool ancsAttrPending = false;
uint8_t ancsPendingUid[4] = {0};
volatile bool incomingCall = false;
uint8_t incomingCallUid[4] = {0};
String incomingCallTitle = "";

static uint8_t ancsAttrBuf[256];
static size_t ancsAttrLen = 0;

// =============================================================================
// Notification Ring Buffer (5 entries)
// =============================================================================
struct NotifItem {
  String source;
  String title;
  String body;
  bool valid;
};

static constexpr int MAX_NOTIFS = 5;
NotifItem notifList[MAX_NOTIFS];
int notifHead = 0;

void pushNotification(const String &src, const String &title, const String &body);
void wakeScreen();
void renderScreen();
void startAutoOta(bool forceHotspot);
void switchRadioMode(uint8_t targetMode);
void triggerZigbeePairingReset();
bool sendBleBridgeJson(const String &json);
void sendBleTelemetry();
void processBridgeRxQueue();

// =============================================================================
// UI & System State
// =============================================================================
enum ScreenMode {
  SCREEN_WATCH = 0,
  SCREEN_IPHONE = 1,
  SCREEN_POCKET = 2,
  SCREEN_NOTIFS = 3,
  SCREEN_POWER = 4
};

ScreenMode currentScreen = SCREEN_WATCH;
bool screenAwake = true;
bool needsRedraw = true;
uint8_t brightnessLevels[3] = {80, 175, 255};
uint8_t brightnessIdx = 1;
uint8_t currentBrightness = 175;

unsigned long lastActivityMs = 0;
unsigned long lastUiUpdate = 0;
unsigned long lastTelemetry = 0;
unsigned long lastPowerPollMs = 0;
unsigned long lastImuMs = 0;
unsigned long lastTouchMs = 0;
unsigned long lastBtnMs = 0;
unsigned long bootBtnDownMs = 0;
bool bootBtnWasDown = false;
bool bootLongHandled = false;
unsigned long lastMqttTry = 0;
unsigned long bootMs = 0;
bool wifiStarted = false;
bool ntpConfigured = false;
bool timeValid = false;
int lastDrawnSec = -1;

// Touch swipe + tap tracking
bool touchDownActive = false;
int16_t touchStartX = 0;
int16_t touchStartY = 0;
int16_t touchLastX = 0;
int16_t touchLastY = 0;
unsigned long touchLastSeenMs = 0;

// Power & AXP2101 LiPo charging telemetry
int batteryPct = 100;
bool isCharging = false;
bool battPresent = false;
bool vbusPresent = false;
uint16_t battMv = 0;
uint16_t vbusMv = 0;
uint16_t sysMv = 0;
uint8_t chgCurIdx = 1; // 0=200mA, 1=300mA, 2=500mA
String chgStateLabel = "Idle";

uint32_t stepCount = 0;
float lastAccMag = 1.0f;
bool stepPeakHigh = false;
String statusBanner = "FW " FW_VERSION;

// Palette (RGB565)
#define BG_COLOR      0x0000
#define CARD_COLOR    0x18E3
#define CARD_ALT      0x2124
#define ACCENT_COLOR  0x07FF
#define GREEN_COLOR   0x07E0
#define WARN_COLOR    0xFD20
#define RED_COLOR     0xF800
#define PURPLE_COLOR  0x781F
#define TEXT_COLOR    0xFFFF
#define MUTED_COLOR   0x9CD3
#define NAV_BG        0x10A2

// =============================================================================
// NVS Config Load / Save
// =============================================================================
void loadConfig() {
  prefs.begin("pcwatch", false);
  radioMode    = prefs.getUChar("radioMode", 0);
  otaState     = prefs.getUChar("otaState", 0);
  returnMode   = prefs.getUChar("returnMode", 0);
  chgCurIdx    = prefs.getUChar("chgCurIdx", 1);
  if (chgCurIdx > 2) chgCurIdx = 1;
  cfgWifiSsid  = prefs.getString("wifiSsid", WIFI_SSID);
  cfgWifiPass  = prefs.getString("wifiPass", WIFI_PASS);
  cfgHotSsid   = prefs.getString("hotSsid", DEFAULT_HOTSPOT_SSID);
  cfgHotPass   = prefs.getString("hotPass", DEFAULT_HOTSPOT_PASS);
  cfgLanOtaUrl = prefs.getString("lanOtaUrl", DEFAULT_LAN_OTA_URL);
  cfgRemOtaUrl = prefs.getString("remOtaUrl", DEFAULT_REMOTE_OTA_URL);
  cfgRemToken  = prefs.getString("remToken", "");
  if (radioMode > 1) radioMode = 0;
  if (returnMode > 1) returnMode = 0;
  if (otaState > 2) otaState = 0;
#if !WATCH_HAS_ZIGBEE
  radioMode = 0;
  returnMode = 0;
#endif
  if (cfgWifiSsid == "StarTrek") {
    cfgWifiSsid = WIFI_SSID;
    prefs.putString("wifiSsid", cfgWifiSsid);
    Serial.printf("Migrated stale SSID 'StarTrek' -> '%s'\n", cfgWifiSsid.c_str());
  }
  if ((cfgWifiPass.length() == 0 || cfgWifiPass == "PicardKirkJanewaySiskoArcher") && strlen(WIFI_PASS) > 0) {
    cfgWifiPass = WIFI_PASS;
    prefs.putString("wifiPass", cfgWifiPass);
    Serial.println("Migrated house Wi-Fi password from vault-hydrated build config");
  }
  if (otaState == 2 && cfgHotSsid.length() == 0) {
    otaState = 0;
    prefs.putUChar("otaState", 0);
    Serial.println("Cleared stale Hotspot OTA flag (hotSsid unset) -> booting on house Wi-Fi");
  }
  Serial.printf("NVS: mode=%u otaState=%u ret=%u wifi=%s hot=%s fw=%s\n",
                radioMode, otaState, returnMode,
                cfgWifiSsid.c_str(), cfgHotSsid.length() ? cfgHotSsid.c_str() : "(unset)",
                FW_VERSION);
}

void saveRadioState(uint8_t newMode, uint8_t newOtaState, uint8_t newReturnMode) {
  radioMode = newMode;
  otaState = newOtaState;
  returnMode = newReturnMode;
  prefs.putUChar("radioMode", radioMode);
  prefs.putUChar("otaState", otaState);
  prefs.putUChar("returnMode", returnMode);
}

void switchRadioMode(uint8_t targetMode) {
#if !WATCH_HAS_ZIGBEE
  if (targetMode == 1) {
    statusBanner = "S3: Wi-Fi + BLE only";
    needsRedraw = true;
    Serial.println("Ignored Zigbee mode switch: target MCU has no IEEE 802.15.4 radio");
    return;
  }
#endif
  saveRadioState(targetMode, 0, targetMode);
  wakeScreen();
  renderBanded(gfx, [targetMode](BandCanvas &c) {
    c.drawTextCentered(24, 195, LCD_WIDTH - 48, 36, FONT_TITLE_26, "Switching to", UI_SKY);
    c.drawTextCentered(24, 240, LCD_WIDTH - 48, 36, FONT_TITLE_26,
                       targetMode == 1 ? "Zigbee Mode..." : "Wi-Fi + iOS...", UI_TEXT);
  });
  delay(400);
  ESP.restart();
}

void startAutoOta(bool forceHotspot) {
  if (forceHotspot && cfgHotSsid.length() == 0) {
    statusBanner = "Hotspot unset";
    needsRedraw = true;
    Serial.println("Ignored Hotspot OTA request: hotSsid is unset");
    return;
  }
  uint8_t ret = (radioMode == 1) ? 1 : 0;
  uint8_t targetState = forceHotspot ? 2 : 1;
  saveRadioState(0, targetState, ret);
  wakeScreen();
  renderBanded(gfx, [forceHotspot](BandCanvas &c) {
    c.drawTextCentered(24, 195, LCD_WIDTH - 48, 36, FONT_TITLE_26,
                       forceHotspot ? "Hotspot OTA" : "Auto OTA", UI_AMBER);
    c.drawTextCentered(24, 240, LCD_WIDTH - 48, 36, FONT_BODY_20, "Rebooting...", UI_TEXT);
  });
  delay(400);
  ESP.restart();
}

String currentOtaSlotName() {
  const esp_partition_t *running = esp_ota_get_running_partition();
  return running ? String(running->label) : String("unknown");
}

// =============================================================================
// Helpers: BCD & Notifications
// =============================================================================
static uint8_t bcdToDec(uint8_t v) { return ((v >> 4) * 10) + (v & 0x0F); }
static uint8_t decToBcd(uint8_t v) { return ((v / 10) << 4) | (v % 10); }

void pushNotification(const String &src, const String &title, const String &body) {
  notifList[notifHead].source = src;
  notifList[notifHead].title = title;
  notifList[notifHead].body = body;
  notifList[notifHead].valid = true;
  notifHead = (notifHead + 1) % MAX_NOTIFS;
  wakeScreen();
  needsRedraw = true;
}

void clearNotifications() {
  for (int i = 0; i < MAX_NOTIFS; i++) {
    notifList[i].valid = false;
    notifList[i].source = "";
    notifList[i].title = "";
    notifList[i].body = "";
  }
  needsRedraw = true;
}

String latestNotifPreview() {
  int idx = (notifHead + MAX_NOTIFS - 1) % MAX_NOTIFS;
  if (!notifList[idx].valid) return "No notifications yet";
  String s = notifList[idx].title;
  if (s.length() == 0) s = notifList[idx].body;
  return s.substring(0, 26);
}

// =============================================================================
// I2C Scanner & Direct Wire Helpers
// =============================================================================
void scanI2C() {
  Serial.println("I2C scan (SDA=8, SCL=7):");
  int count = 0;
  for (uint8_t addr = 1; addr < 127; addr++) {
    Wire.beginTransmission(addr);
    if (Wire.endTransmission() == 0) {
      Serial.printf("  found 0x%02X\n", addr);
      count++;
    }
  }
  Serial.printf("I2C total devices: %d\n", count);
}

bool writeReg8(uint8_t addr, uint8_t reg, uint8_t val) {
  Wire.beginTransmission(addr);
  Wire.write(reg);
  Wire.write(val);
  return Wire.endTransmission() == 0;
}

bool readRegs(uint8_t addr, uint8_t reg, uint8_t *buf, size_t len) {
  Wire.beginTransmission(addr);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(addr, (uint8_t)len) != len) return false;
  for (size_t i = 0; i < len; i++) buf[i] = Wire.read();
  return true;
}

// =============================================================================
// Direct Wire Driver: PCF85063 RTC (0x51)
// =============================================================================
bool writeRtcFromTm(const struct tm &t) {
  Wire.beginTransmission(RTC_I2C_ADDR);
  Wire.write(0x04);
  Wire.write(decToBcd(t.tm_sec & 0x7F));
  Wire.write(decToBcd(t.tm_min & 0x7F));
  Wire.write(decToBcd(t.tm_hour & 0x3F));
  Wire.write(decToBcd(t.tm_mday & 0x3F));
  Wire.write(decToBcd(t.tm_wday & 0x07));
  Wire.write(decToBcd((t.tm_mon + 1) & 0x1F));
  Wire.write(decToBcd((t.tm_year >= 100) ? (t.tm_year - 100) : 0));
  return Wire.endTransmission() == 0;
}

bool readRtcToSystem() {
  uint8_t buf[7];
  if (!readRegs(RTC_I2C_ADDR, 0x04, buf, 7)) return false;

  struct tm t = {};
  t.tm_sec  = bcdToDec(buf[0] & 0x7F);
  t.tm_min  = bcdToDec(buf[1] & 0x7F);
  t.tm_hour = bcdToDec(buf[2] & 0x3F);
  t.tm_mday = bcdToDec(buf[3] & 0x3F);
  t.tm_wday = bcdToDec(buf[4] & 0x07);
  t.tm_mon  = bcdToDec(buf[5] & 0x1F) - 1;
  t.tm_year = bcdToDec(buf[6]) + 100;

  if (t.tm_year < 124 || t.tm_mon < 0 || t.tm_mon > 11 || t.tm_mday < 1 || t.tm_mday > 31) {
    return false;
  }
  time_t epoch = mktime(&t);
  if (epoch > 1700000000) {
    struct timeval tv = { .tv_sec = epoch, .tv_usec = 0 };
    settimeofday(&tv, nullptr);
    timeValid = true;
    Serial.printf("RTC loaded: %04d-%02d-%02d %02d:%02d:%02d\n",
                  t.tm_year + 1900, t.tm_mon + 1, t.tm_mday,
                  t.tm_hour, t.tm_min, t.tm_sec);
    return true;
  }
  return false;
}

void initRTC() {
  Wire.beginTransmission(RTC_I2C_ADDR);
  if (Wire.endTransmission() == 0) {
    rtcReady = true;
    readRtcToSystem();
  }
}

void syncSystemTime(int year, int mon, int day, int hour, int min, int sec) {
  if (year < 2024 || mon < 1 || mon > 12 || day < 1 || day > 31) return;
  struct tm t = {};
  t.tm_year = year - 1900;
  t.tm_mon  = mon - 1;
  t.tm_mday = day;
  t.tm_hour = hour;
  t.tm_min  = min;
  t.tm_sec  = sec;
  time_t epoch = mktime(&t);
  if (epoch > 1700000000) {
    struct timeval tv = { .tv_sec = epoch, .tv_usec = 0 };
    settimeofday(&tv, nullptr);
    timeValid = true;
    if (rtcReady) writeRtcFromTm(t);
    needsRedraw = true;
  }
}

// =============================================================================
// Direct Wire Driver: QMI8658 6-Axis IMU (0x6B)
// =============================================================================
void initIMU() {
  uint8_t whoami = 0;
  if (readRegs(IMU_I2C_ADDR, 0x00, &whoami, 1) && whoami == 0x05) {
    writeReg8(IMU_I2C_ADDR, 0x02, 0x60);
    writeReg8(IMU_I2C_ADDR, 0x03, 0x15);
    writeReg8(IMU_I2C_ADDR, 0x08, 0x01);
    qmiReady = true;
    Serial.println("QMI8658 ready (direct Wire)");
  } else {
    Serial.printf("QMI8658 not found (WHO_AM_I=0x%02X)\n", whoami);
  }
}

void pollIMU() {
  if (!qmiReady) return;
  uint8_t raw[6];
  if (!readRegs(IMU_I2C_ADDR, 0x35, raw, 6)) return;
  int16_t ax = (int16_t)((raw[1] << 8) | raw[0]);
  int16_t ay = (int16_t)((raw[3] << 8) | raw[2]);
  int16_t az = (int16_t)((raw[5] << 8) | raw[4]);
  float gx = ax / 8192.0f;
  float gy = ay / 8192.0f;
  float gz = az / 8192.0f;
  float mag = sqrtf(gx * gx + gy * gy + gz * gz);

  if (mag > 1.28f && !stepPeakHigh) {
    stepPeakHigh = true;
    stepCount++;
  } else if (mag < 1.08f) {
    stepPeakHigh = false;
  }

  if (!screenAwake && gz < -0.55f && fabsf(mag - lastAccMag) > 0.22f) {
    wakeScreen();
  }
  lastAccMag = mag;
}

// =============================================================================
// PMU: AXP2101 (0x34) — 2-Pin LiPo Charging & Live Power Telemetry
// =============================================================================
int chargeCurrentMa(uint8_t idx) {
  static const int kMa[3] = {200, 300, 500};
  return kMa[idx <= 2 ? idx : 1];
}

void applyChargeCurrent(uint8_t idx) {
  chgCurIdx = (idx <= 2) ? idx : 1;
  prefs.putUChar("chgCurIdx", chgCurIdx);
  if (!pmuReady) return;
  static const uint8_t kReg[3] = {
      XPOWERS_AXP2101_CHG_CUR_200MA,
      XPOWERS_AXP2101_CHG_CUR_300MA,
      XPOWERS_AXP2101_CHG_CUR_500MA,
  };
  pmu.setChargerConstantCurr(kReg[chgCurIdx]);
  Serial.printf("AXP2101 charge current set to %dmA\n", chargeCurrentMa(chgCurIdx));
}

void refreshPowerMetrics() {
  if (!pmuReady) return;
  battPresent = pmu.isBatteryConnect();
  vbusPresent = pmu.isVbusIn();
  vbusMv = vbusPresent ? pmu.getVbusVoltage() : 0;
  sysMv = pmu.getSystemVoltage();

  if (battPresent) {
    batteryPct = pmu.getBatteryPercent();
    battMv = pmu.getBattVoltage();
    isCharging = pmu.isCharging();
    xpowers_chg_status_t st = pmu.getChargerStatus();
    switch (st) {
      case XPOWERS_AXP2101_CHG_TRI_STATE:  chgStateLabel = "Trickle"; break;
      case XPOWERS_AXP2101_CHG_PRE_STATE:  chgStateLabel = "Pre-Chg"; break;
      case XPOWERS_AXP2101_CHG_CC_STATE:   chgStateLabel = "Fast CC"; break;
      case XPOWERS_AXP2101_CHG_CV_STATE:   chgStateLabel = "CV Top"; break;
      case XPOWERS_AXP2101_CHG_DONE_STATE: chgStateLabel = "Full"; break;
      default:
        chgStateLabel = vbusPresent ? "USB Idle" : "Battery";
        break;
    }
  } else {
    batteryPct = -1;
    battMv = 0;
    isCharging = false;
    chgStateLabel = vbusPresent ? "USB Only" : "No Batt";
  }
}

void initPMU() {
  if (pmu.begin(Wire, AXP2101_SLAVE_ADDRESS, IIC_SDA, IIC_SCL)) {
    pmuReady = true;
    pmu.disableIRQ(XPOWERS_AXP2101_ALL_IRQ);

    // CRITICAL: Waveshare 2-pin JST LiPo batteries have NO NTC thermistor.
    // Leaving TS pin measurement enabled causes AXP2101 to block charging!
    pmu.disableTSPinMeasure();

    // Safe 1-cell 4.2V LiPo charging profile
    pmu.setVbusCurrentLimit(XPOWERS_AXP2101_VBUS_CUR_LIM_1500MA);
    pmu.setPrechargeCurr(XPOWERS_AXP2101_PRECHARGE_50MA);
    applyChargeCurrent(chgCurIdx);
    pmu.setChargerTerminationCurr(XPOWERS_AXP2101_CHG_ITERM_25MA);
    pmu.enableChargerTerminationLimit();
    pmu.setChargeTargetVoltage(XPOWERS_AXP2101_CHG_VOL_4V2);
    pmu.enableBATFET();
    pmu.enableCellbatteryCharge();
    pmu.setChargingLedMode(XPOWERS_CHG_LED_CTRL_CHG);

    pmu.enableTemperatureMeasure();
    pmu.enableBattDetection();
    pmu.enableVbusVoltageMeasure();
    pmu.enableBattVoltageMeasure();
    pmu.enableSystemVoltageMeasure();

    pmu.clearIrqStatus();
    pmu.enableIRQ(XPOWERS_AXP2101_PKEY_SHORT_IRQ |
                  XPOWERS_AXP2101_VBUS_INSERT_IRQ |
                  XPOWERS_AXP2101_VBUS_REMOVE_IRQ |
                  XPOWERS_AXP2101_BAT_CHG_START_IRQ |
                  XPOWERS_AXP2101_BAT_CHG_DONE_IRQ);

    delay(60);
    refreshPowerMetrics();
    Serial.printf("AXP2101 ready: present=%d batt=%d%% (%umV) vbus=%d (%umV) sys=%umV chg=%d state=%s cur=%dmA\n",
                  battPresent, batteryPct, battMv, vbusPresent, vbusMv, sysMv,
                  isCharging, chgStateLabel.c_str(), chargeCurrentMa(chgCurIdx));
  } else {
    Serial.println("AXP2101 not found");
  }
}

String buildPmuDiagJson() {
  uint8_t s1 = 0, s2 = 0, r12 = 0, r18 = 0, r30 = 0, r50 = 0, r62 = 0, r64 = 0, r68 = 0, rA4 = 0;
  uint8_t vb[2] = {0, 0};
  if (pmuReady) {
    readRegs(PMIC_I2C_ADDR, 0x00, &s1, 1);
    readRegs(PMIC_I2C_ADDR, 0x01, &s2, 1);
    readRegs(PMIC_I2C_ADDR, 0x12, &r12, 1);
    readRegs(PMIC_I2C_ADDR, 0x18, &r18, 1);
    readRegs(PMIC_I2C_ADDR, 0x30, &r30, 1);
    readRegs(PMIC_I2C_ADDR, 0x34, vb, 2);
    readRegs(PMIC_I2C_ADDR, 0x50, &r50, 1);
    readRegs(PMIC_I2C_ADDR, 0x62, &r62, 1);
    readRegs(PMIC_I2C_ADDR, 0x64, &r64, 1);
    readRegs(PMIC_I2C_ADDR, 0x68, &r68, 1);
    readRegs(PMIC_I2C_ADDR, 0xA4, &rA4, 1);
  }
  uint16_t rawBattMv = (uint16_t)(((vb[0] & 0x1F) << 8) | vb[1]);
  char hx[12];
  JsonDocument doc;
  doc["pmuReady"] = pmuReady;
  snprintf(hx, sizeof(hx), "0x%02X", s1);  doc["status1"] = String(hx);
  snprintf(hx, sizeof(hx), "0x%02X", s2);  doc["status2"] = String(hx);
  snprintf(hx, sizeof(hx), "0x%02X", r12); doc["batfetCtrl"] = String(hx);
  snprintf(hx, sizeof(hx), "0x%02X", r18); doc["chgCtrl"] = String(hx);
  snprintf(hx, sizeof(hx), "0x%02X", r30); doc["adcCtrl"] = String(hx);
  snprintf(hx, sizeof(hx), "0x%02X", r50); doc["tsCtrl"] = String(hx);
  snprintf(hx, sizeof(hx), "0x%02X", r62); doc["iccChg"] = String(hx);
  snprintf(hx, sizeof(hx), "0x%02X", r64); doc["cvVol"] = String(hx);
  snprintf(hx, sizeof(hx), "0x%02X", r68); doc["batDetCtrl"] = String(hx);
  doc["rawBattMv"] = rawBattMv;
  doc["rawSoc"] = rA4;
  doc["isBatteryConnect"] = pmuReady ? pmu.isBatteryConnect() : false;
  doc["isCharging"] = pmuReady ? pmu.isCharging() : false;
  doc["batfetState"] = pmuReady ? pmu.getBatfetState() : false;
  doc["vbusMv"] = pmuReady ? pmu.getVbusVoltage() : 0;
  doc["sysMv"] = pmuReady ? pmu.getSystemVoltage() : 0;
  doc["chgState"] = chgStateLabel;
  doc["chgMa"] = chargeCurrentMa(chgCurIdx);
  String out;
  serializeJson(doc, out);
  return out;
}

// =============================================================================
// Touch: FT3168 (0x38)
// =============================================================================
void IRAM_ATTR onTouchInterrupt() { touchIrq = true; }

void initTouch() {
  pinMode(TP_RESET, OUTPUT);
  digitalWrite(TP_RESET, LOW);
  delay(10);
  digitalWrite(TP_RESET, HIGH);
  delay(50);

  pinMode(TP_INT, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(TP_INT), onTouchInterrupt, FALLING);

  Wire.beginTransmission(TP_I2C_ADDR);
  if (Wire.endTransmission() == 0) {
    touchReady = true;
    Serial.println("FT3168 ready");
  } else {
    Serial.println("FT3168 not found");
  }
}

bool readTouch(int16_t &x, int16_t &y) {
  if (!touchReady) return false;
  uint8_t buf[5];
  if (!readRegs(TP_I2C_ADDR, 0x02, buf, 5)) return false;
  uint8_t points = buf[0] & 0x0F;
  if (points == 0) return false;
  x = ((buf[1] & 0x0F) << 8) | buf[2];
  y = ((buf[3] & 0x0F) << 8) | buf[4];
  return true;
}

// =============================================================================
// Screen Sleep / Wake & OTA Progress Screen
// =============================================================================
void wakeScreen() {
  lastActivityMs = millis();
  if (!screenAwake) {
    screenAwake = true;
    gfx->displayOn();
    gfx->setBrightness(currentBrightness);
    needsRedraw = true;
  }
}

void sleepScreen() {
  if (screenAwake) {
    screenAwake = false;
    gfx->displayOff();
  }
}

void cycleBrightness() {
  brightnessIdx = (brightnessIdx + 1) % 3;
  currentBrightness = brightnessLevels[brightnessIdx];
  gfx->setBrightness(currentBrightness);
  statusBanner = String("Bright: ") + String(currentBrightness);
  needsRedraw = true;
}

void drawOtaScreen(const String &stage, const String &detail, int pct, bool showCancel) {
  wakeScreen();
  if (pct != lastOtaPct || pct < 0) {
    lastOtaPct = pct;
    int clampedPct = constrain(pct, 0, 100);
    renderBanded(gfx, [&](BandCanvas &c) {
      drawStatusPill(c, radioMode, isZigbeeConnected(),
                     WiFi.status() == WL_CONNECTED, bleConnected, ancsReady,
                     mqtt.connected(), batteryPct, isCharging);
      c.drawTextCentered(24, 92, LCD_WIDTH - 48, 36, FONT_TITLE_26, "PocketCloud OTA", UI_SKY);
      String sLine = BandCanvas::truncateText(FONT_BODY_20, stage, LCD_WIDTH - 64);
      String dLine = BandCanvas::truncateText(FONT_SMALL_16, detail, LCD_WIDTH - 64);
      c.drawTextCentered(24, 152, LCD_WIDTH - 48, 28, FONT_BODY_20, sLine.c_str(), UI_TEXT);
      c.drawTextCentered(24, 188, LCD_WIDTH - 48, 24, FONT_SMALL_16, dLine.c_str(), UI_MUTED);

      const int16_t barX = 40, barY = 242, barW = 330, barH = 26;
      c.fillRoundRect(barX, barY, barW, barH, 13, UI_SURFACE);
      c.drawRoundRect(barX, barY, barW, barH, 13, UI_BORDER, 1.2f);
      if (pct >= 0) {
        int16_t fillW = ((barW - 6) * clampedPct) / 100;
        if (fillW >= 8) {
          c.fillRoundRect(barX + 3, barY + 3, fillW, barH - 6, 10, UI_GREEN);
        } else if (fillW > 0) {
          c.fillRect(barX + 3, barY + 3, fillW, barH - 6, UI_GREEN);
        }
        char pctStr[8];
        snprintf(pctStr, sizeof(pctStr), "%d%%", clampedPct);
        c.drawTextCentered(24, 288, LCD_WIDTH - 48, 34, FONT_TITLE_26, pctStr, UI_TEXT);
      }

      if (showCancel) {
        c.drawButton(105, 382, 200, 56, 18, UI_RED_DARK, UI_RED, UI_TEXT, "Cancel", FONT_BODY_20);
      }
    });
  }
}

// =============================================================================
// BLE HID Consumer Control Helpers
// =============================================================================
void sendHidMediaKey(uint8_t bitMask) {
  if (!bleConnected || pHidInput == nullptr) {
    statusBanner = "iPhone not connected";
    needsRedraw = true;
    return;
  }
  uint8_t report[1] = {bitMask};
  pHidInput->setValue(report, 1);
  pHidInput->notify();
  delay(20);
  report[0] = 0;
  pHidInput->setValue(report, 1);
  pHidInput->notify();
  statusBanner = "Sent iPhone HID key";
  needsRedraw = true;
}

// =============================================================================
// ANCS Callbacks & Parser
// =============================================================================
static void ancsDataSourceCb(NimBLERemoteCharacteristic *, uint8_t *pData, size_t len, bool) {
  if (len < 1) return;
  if (pData[0] == 0x00 && len >= 8) {
    ancsAttrLen = 0;
  }
  size_t copyLen = min(len, sizeof(ancsAttrBuf) - ancsAttrLen);
  if (copyLen > 0) {
    memcpy(ancsAttrBuf + ancsAttrLen, pData, copyLen);
    ancsAttrLen += copyLen;
  }

  if (ancsAttrLen < 8 || ancsAttrBuf[0] != 0x00) return;
  String title = "";
  String message = "";
  size_t pos = 5;
  bool gotTitle = false;
  bool gotMsg = false;

  while (pos + 3 <= ancsAttrLen) {
    uint8_t attrId = ancsAttrBuf[pos];
    uint16_t attrLen = (uint16_t)ancsAttrBuf[pos + 1] | ((uint16_t)ancsAttrBuf[pos + 2] << 8);
    pos += 3;
    if (pos + attrLen > ancsAttrLen) return;
    String val;
    val.reserve(attrLen);
    for (uint16_t i = 0; i < attrLen; i++) val += (char)ancsAttrBuf[pos + i];
    pos += attrLen;
    if (attrId == 0x01) {
      title = val;
      gotTitle = true;
    } else if (attrId == 0x03) {
      message = val;
      gotMsg = true;
    }
  }

  if (gotTitle || gotMsg) {
    if (incomingCall) incomingCallTitle = title.length() ? title : "Incoming Call";
    pushNotification("iOS", title, message);
    ancsAttrLen = 0;
  }
}

static void ancsNotifSourceCb(NimBLERemoteCharacteristic *, uint8_t *pData, size_t len, bool) {
  if (len < 8) return;
  uint8_t eventId = pData[0];
  uint8_t categoryId = pData[2];

  if (eventId == 0) {
    memcpy(ancsPendingUid, pData + 4, 4);
    ancsAttrPending = true;
    if (categoryId == 1) {
      incomingCall = true;
      memcpy(incomingCallUid, pData + 4, 4);
      currentScreen = SCREEN_IPHONE;
      wakeScreen();
      needsRedraw = true;
    }
  } else if (eventId == 2 && categoryId == 1) {
    incomingCall = false;
    incomingCallTitle = "";
    needsRedraw = true;
  }
}

void requestAncsAttributes() {
  if (pAncsCtrlPt == nullptr || !ancsReady) return;
  uint8_t cmd[11] = {
      0x00,
      ancsPendingUid[0], ancsPendingUid[1], ancsPendingUid[2], ancsPendingUid[3],
      0x01, 32, 0,
      0x03, 64, 0
  };
  pAncsCtrlPt->writeValue(cmd, sizeof(cmd), true);
}

void sendAncsCallAction(bool accept) {
  if (pAncsCtrlPt == nullptr || !incomingCall) return;
  uint8_t cmd[6] = {
      0x02,
      incomingCallUid[0], incomingCallUid[1], incomingCallUid[2], incomingCallUid[3],
      (uint8_t)(accept ? 0x00 : 0x01)
  };
  pAncsCtrlPt->writeValue(cmd, sizeof(cmd), true);
  incomingCall = false;
  incomingCallTitle = "";
  needsRedraw = true;
}

void setupAncsAndTime() {
  if (pServer == nullptr || peerConnHandle == BLE_HS_CONN_HANDLE_NONE) return;
  NimBLEClient *pClient = pServer->getClient(peerConnHandle);
  if (pClient == nullptr || !pClient->isConnected()) return;

  NimBLERemoteService *pCts = pClient->getService(ctsServiceUUID);
  if (pCts != nullptr) {
    NimBLERemoteCharacteristic *pCt = pCts->getCharacteristic(ctsCurrentTimeUUID);
    if (pCt != nullptr) {
      NimBLEAttValue val = pCt->readValue();
      if (val.size() >= 7) {
        int yr = val[0] | (val[1] << 8);
        syncSystemTime(yr, val[2], val[3], val[4], val[5], val[6]);
        Serial.printf("BLE CTS synced: %04d-%02d-%02d %02d:%02d:%02d\n",
                      yr, val[2], val[3], val[4], val[5], val[6]);
      }
    }
  }

  NimBLERemoteService *pAncs = pClient->getService(ancsServiceUUID);
  if (pAncs == nullptr) {
    Serial.println("ANCS service not found on peer");
    ancsReady = false;
    return;
  }
  auto pDataSrc = pAncs->getCharacteristic(ancsDataSrcUUID);
  auto pNotifSrc = pAncs->getCharacteristic(ancsNotifSrcUUID);
  pAncsCtrlPt = pAncs->getCharacteristic(ancsCtrlPtUUID);

  if (pDataSrc && pNotifSrc && pAncsCtrlPt) {
    pDataSrc->subscribe(true, ancsDataSourceCb, true);
    pNotifSrc->subscribe(true, ancsNotifSourceCb, true);
    ancsReady = true;
    Serial.println("ANCS subscribed!");
    pushNotification("iOS", "iPhone Connected", "ANCS & HID active");
  } else {
    Serial.println("ANCS characteristics missing");
    ancsReady = false;
  }
}

// =============================================================================
// BLE Server Callbacks & Initialization (Normal vs Hotspot OTA Trigger)
// =============================================================================
class WatchBLEServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer *, NimBLEConnInfo &connInfo) override {
    bleConnected = true;
    peerConnHandle = connInfo.getConnHandle();
    Serial.printf("BLE connected: %s\n", connInfo.getAddress().toString().c_str());
    needsRedraw = true;
  }

  void onDisconnect(NimBLEServer *, NimBLEConnInfo &connInfo, int reason) override {
    Serial.printf("BLE disconnected: %s (reason=%d)\n",
                  connInfo.getAddress().toString().c_str(), reason);
    bleConnected = false;
    bleEncrypted = false;
    bleBridgeReady = false;
    bleBridgeNetOk = false;
    ancsReady = false;
    ancsPendingSetup = false;
    incomingCall = false;
    pAncsCtrlPt = nullptr;
    peerConnHandle = BLE_HS_CONN_HANDLE_NONE;
    portENTER_CRITICAL(&bridgeMux);
    bridgeRxAccumLen = 0;
    bridgeRxHead = 0;
    bridgeRxTail = 0;
    bridgeRxCount = 0;
    portEXIT_CRITICAL(&bridgeMux);
    needsRedraw = true;
  }

  void onAuthenticationComplete(NimBLEConnInfo &connInfo) override {
    Serial.printf("BLE auth complete: enc=%d bonded=%d\n",
                  connInfo.isEncrypted(), connInfo.isBonded());
    if (connInfo.isEncrypted() && otaState != 2) {
      bleEncrypted = true;
      peerConnHandle = connInfo.getConnHandle();
      ancsPendingSetup = true;
    }
    needsRedraw = true;
  }
} watchBleCallbacks;

// =============================================================================
// BLE GATT Bridge Callbacks (iOS Companion App <-> Watch)
// =============================================================================
class WatchBridgeCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *pChar, NimBLEConnInfo &) override {
    if (pChar != pBridgeRx) return;
    std::string val = pChar->getValue();
    if (val.empty()) return;

    portENTER_CRITICAL(&bridgeMux);
    for (size_t i = 0; i < val.size(); i++) {
      char ch = val[i];
      if (ch == '\r') continue;
      if (ch == '\n') {
        if (bridgeRxAccumLen > 0) {
          if (bridgeRxCount < BRIDGE_QUEUE_CAP) {
            size_t copyLen = min(bridgeRxAccumLen, BRIDGE_LINE_MAX - 1);
            memcpy(bridgeRxQueue[bridgeRxHead], bridgeRxAccum, copyLen);
            bridgeRxQueue[bridgeRxHead][copyLen] = '\0';
            bridgeRxLens[bridgeRxHead] = copyLen;
            bridgeRxHead = (uint8_t)((bridgeRxHead + 1) % BRIDGE_QUEUE_CAP);
            bridgeRxCount++;
          }
          bridgeRxAccumLen = 0;
        }
      } else if (bridgeRxAccumLen < BRIDGE_LINE_MAX - 1) {
        bridgeRxAccum[bridgeRxAccumLen++] = ch;
      } else {
        // Drop oversized corrupt frame cleanly
        bridgeRxAccumLen = 0;
      }
    }
    portEXIT_CRITICAL(&bridgeMux);
  }

  void onSubscribe(NimBLECharacteristic *pChar, NimBLEConnInfo &, uint16_t subValue) override {
    if (pChar != pBridgeTx) return;
    bleBridgeReady = (subValue != 0);
    if (!bleBridgeReady) {
      bleBridgeNetOk = false;
    }
    Serial.printf("BLE Bridge TX subscribe: sub=0x%04x ready=%d\n", subValue, bleBridgeReady);
    needsRedraw = true;
  }
} watchBridgeCallbacks;

void initBLE(bool otaTriggerMode) {
  const char *advName = otaTriggerMode ? BLE_OTA_DEVICE_NAME : BLE_DEVICE_NAME;
  NimBLEDevice::init(advName);
  NimBLEDevice::setMTU(247);

  // Use a separate static random MAC in OTA trigger mode so iOS treats
  // PocketCloud-OTA as a distinct Bluetooth trigger for Hotspot Automation.
  if (otaTriggerMode) {
    NimBLEDevice::setOwnAddrType(BLE_OWN_ADDR_RANDOM);
    static const uint8_t otaAddr[6] = {0x48, 0xA1, 0xB7, 0x06, 0x42, 0xC0};
    NimBLEDevice::setOwnAddr(otaAddr);
  }

  NimBLEDevice::setPower(9);
  NimBLEDevice::setSecurityAuth(true, false, true);
  NimBLEDevice::setSecurityIOCap(BLE_HS_IO_NO_INPUT_OUTPUT);
  NimBLEDevice::setSecurityInitKey(BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID);
  NimBLEDevice::setSecurityRespKey(BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID);

  pServer = NimBLEDevice::createServer();
  pServer->setCallbacks(&watchBleCallbacks);
  pServer->advertiseOnDisconnect(true);

  pHid = new NimBLEHIDDevice(pServer);
  pHid->setManufacturer("PocketCloud");
  pHid->setPnp(0x02, 0x05AC, otaTriggerMode ? 0x0221 : 0x0220, 0x0110);
  pHid->setHidInfo(0x00, 0x01);

  static const uint8_t hidReportMap[] = {
      0x05, 0x0C, 0x09, 0x01, 0xA1, 0x01, 0x85, 0x01,
      0x15, 0x00, 0x25, 0x01, 0x75, 0x01, 0x95, 0x05,
      0x09, 0xCD, 0x09, 0xB5, 0x09, 0xB6, 0x09, 0xE9, 0x09, 0xEA,
      0x81, 0x02, 0x75, 0x03, 0x95, 0x01, 0x81, 0x03, 0xC0
  };
  pHid->setReportMap((uint8_t *)hidReportMap, sizeof(hidReportMap));
  pHidInput = pHid->getInputReport(1);
  pHid->setBatteryLevel((uint8_t)batteryPct, false);

  if (!otaTriggerMode) {
    NimBLEService *pBridgeSvc = pServer->createService(BLE_BRIDGE_SVC_UUID);
    pBridgeRx = pBridgeSvc->createCharacteristic(
        BLE_BRIDGE_RX_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR);
    pBridgeRx->setCallbacks(&watchBridgeCallbacks);
    pBridgeTx = pBridgeSvc->createCharacteristic(
        BLE_BRIDGE_TX_UUID, NIMBLE_PROPERTY::NOTIFY | NIMBLE_PROPERTY::READ);
    pBridgeTx->setCallbacks(&watchBridgeCallbacks);
    pBridgeSvc->start();
  }

  pServer->start();

  NimBLEAdvertisementData advData;
  advData.setFlags(0x06);
  advData.setAppearance(0x00C1);
  advData.addServiceUUID(NimBLEUUID((uint16_t)0x1812));
  advData.addServiceUUID(NimBLEUUID((uint16_t)0x180F));
  advData.setName(advName);

  NimBLEAdvertising *pAdv = pServer->getAdvertising();
  pAdv->setAdvertisementData(advData);

  if (!otaTriggerMode) {
    static const uint8_t ancsSolicitation[] = {
        17, 0x15,
        0xD0, 0x00, 0x2D, 0x12, 0x1E, 0x4B, 0x0F, 0xA4,
        0x99, 0x4E, 0xCE, 0xB5, 0x31, 0xF4, 0x05, 0x79
    };
    NimBLEAdvertisementData scanResp;
    scanResp.addData(ancsSolicitation, sizeof(ancsSolicitation));
    pAdv->setScanResponseData(scanResp);
  }

  bool advOk = pAdv->start();
  Serial.printf("BLE adv start: %d (name=%s, otaTrigger=%d)\n", advOk, advName, otaTriggerMode);
}

// =============================================================================
// Pull OTA Engine (HTTP & HTTPS)
// =============================================================================
String resolveOrigin(const String &url) {
  int schemeEnd = url.indexOf("://");
  if (schemeEnd < 0) return "";
  int slash = url.indexOf('/', schemeEnd + 3);
  return (slash < 0) ? url : url.substring(0, slash);
}

bool performPullOta(const String &manifestUrl, const String &bearerToken) {
  if (manifestUrl.length() == 0) {
    drawOtaScreen("OTA Error", "No manifest URL set", 0, false);
    delay(2500);
    return false;
  }

  otaRunning = true;
  lastOtaPct = -1;
  drawOtaScreen("Checking manifest...", manifestUrl.substring(0, 28), 0, false);

  HTTPClient http;
  WiFiClient plainClient;
  WiFiClientSecure secureClient;
  bool isHttps = manifestUrl.startsWith("https://");
  http.setTimeout(10000);

  bool ok = false;
  if (isHttps) {
    secureClient.setInsecure();
    ok = http.begin(secureClient, manifestUrl);
  } else {
    ok = http.begin(plainClient, manifestUrl);
  }
  if (!ok) {
    drawOtaScreen("OTA Error", "HTTP begin failed", 0, false);
    otaRunning = false;
    delay(2500);
    return false;
  }
  if (bearerToken.length() > 0) {
    http.addHeader("Authorization", "Bearer " + bearerToken);
  }

  int code = http.GET();
  if (code != 200) {
    drawOtaScreen("Manifest Error", "HTTP " + String(code), 0, false);
    http.end();
    otaRunning = false;
    delay(2500);
    return false;
  }

  String body = http.getString();
  http.end();

  JsonDocument doc;
  if (deserializeJson(doc, body) != DeserializationError::Ok) {
    drawOtaScreen("OTA Error", "Invalid manifest JSON", 0, false);
    otaRunning = false;
    delay(2500);
    return false;
  }

  String fwUrl = doc["url"] | "";
  String fwVer = doc["version"] | doc["name"] | "update";
  size_t fwSize = doc["size"] | 0;
  if (fwUrl.startsWith("/")) {
    fwUrl = resolveOrigin(manifestUrl) + fwUrl;
  }
  if (fwUrl.length() == 0) {
    drawOtaScreen("OTA Error", "Manifest missing url", 0, false);
    otaRunning = false;
    delay(2500);
    return false;
  }

  drawOtaScreen("Downloading " + fwVer, String(fwSize / 1024) + " KB", 0, false);

  HTTPClient fwHttp;
  WiFiClient fwPlain;
  WiFiClientSecure fwSecure;
  bool fwHttps = fwUrl.startsWith("https://");
  fwHttp.setTimeout(30000);
  if (fwHttps) {
    fwSecure.setInsecure();
    ok = fwHttp.begin(fwSecure, fwUrl);
  } else {
    ok = fwHttp.begin(fwPlain, fwUrl);
  }
  if (!ok) {
    drawOtaScreen("OTA Error", "FW begin failed", 0, false);
    otaRunning = false;
    delay(2500);
    return false;
  }
  if (bearerToken.length() > 0) {
    fwHttp.addHeader("Authorization", "Bearer " + bearerToken);
  }

  int fwCode = fwHttp.GET();
  if (fwCode != 200) {
    drawOtaScreen("Download Error", "HTTP " + String(fwCode), 0, false);
    fwHttp.end();
    otaRunning = false;
    delay(2500);
    return false;
  }

  int contentLen = fwHttp.getSize();
  size_t totalSize = (contentLen > 0) ? (size_t)contentLen : fwSize;
  if (!Update.begin(totalSize > 0 ? totalSize : UPDATE_SIZE_UNKNOWN)) {
    drawOtaScreen("OTA Begin Fail", Update.errorString(), 0, false);
    fwHttp.end();
    otaRunning = false;
    delay(2500);
    return false;
  }

  WiFiClient *stream = fwHttp.getStreamPtr();
  uint8_t buf[2048];
  size_t written = 0;
  unsigned long lastData = millis();

  while (fwHttp.connected() && (totalSize == 0 || written < totalSize)) {
    size_t avail = stream->available();
    if (avail > 0) {
      size_t toRead = min(avail, sizeof(buf));
      int r = stream->readBytes(buf, toRead);
      if (r > 0) {
        if (Update.write(buf, r) != (size_t)r) {
          drawOtaScreen("OTA Write Fail", Update.errorString(), 0, false);
          Update.abort();
          fwHttp.end();
          otaRunning = false;
          delay(2500);
          return false;
        }
        written += r;
        lastData = millis();
        int pct = (totalSize > 0) ? (int)((written * 100) / totalSize) : -1;
        if (pct >= 0 && pct != lastOtaPct) {
          drawOtaScreen("Flashing " + fwVer, String(written / 1024) + "/" + String(totalSize / 1024) + " KB", pct, false);
        }
      }
    } else if (millis() - lastData > 15000) {
      break;
    } else {
      delay(5);
    }
  }
  fwHttp.end();

  if (!Update.end(true)) {
    drawOtaScreen("OTA Verify Fail", Update.errorString(), 0, false);
    otaRunning = false;
    delay(2500);
    return false;
  }

  drawOtaScreen("OTA Complete!", "Rebooting...", 100, false);
  delay(800);
  otaRunning = false;
  return true;
}

bool waitForWiFi(const String &ssid, const String &pass, unsigned long timeoutMs, bool allowCancel) {
  if (ssid.length() == 0) return false;
  WiFi.disconnect(true);
  delay(100);
  WiFi.mode(WIFI_STA);
  WiFi.begin(ssid.c_str(), pass.c_str());

  unsigned long start = millis();
  while (millis() - start < timeoutMs) {
    if (WiFi.status() == WL_CONNECTED) return true;
    if (allowCancel && touchReady) {
      int16_t tx = 0, ty = 0;
      if (readTouch(tx, ty) && ty >= 380 && tx >= 100 && tx <= 310) {
        return false;
      }
    }
    int elapsedSec = (int)((millis() - start) / 1000);
    int pct = (int)(((millis() - start) * 100) / timeoutMs);
    drawOtaScreen("Connecting Wi-Fi", ssid + " (" + String(elapsedSec) + "s)", pct, allowCancel);
    delay(150);
  }
  return WiFi.status() == WL_CONNECTED;
}

void runOtaBootStateMachine() {
  uint8_t activeOta = otaState;
  uint8_t retMode = returnMode;
  // Clear NVS OTA flag immediately so no timeout, crash, or NimBLE issue can boot-loop.
  saveRadioState(retMode, 0, retMode);

  if (activeOta == 1) {
    // Auto-OTA: try LAN Wi-Fi first, escalate to Hotspot OTA if configured
    lastOtaPct = -1;
    drawOtaScreen("Auto OTA", "Trying " + cfgWifiSsid, 0, true);
    if (waitForWiFi(cfgWifiSsid, cfgWifiPass, 9000, true)) {
      if (performPullOta(cfgLanOtaUrl, "")) {
        ESP.restart();
      }
    }
    if (cfgHotSsid.length() > 0) {
      saveRadioState(0, 2, retMode);
      ESP.restart();
    }
    drawOtaScreen("OTA Aborted", "No Wi-Fi / Hotspot unset", 0, false);
    delay(2000);
    ESP.restart();
  }

  if (activeOta == 2) {
    // Hotspot OTA Trigger Mode: PocketCloud-OTA BLE is already advertising!
    lastOtaPct = -1;
    drawOtaScreen("iPhone Hotspot OTA", "Waiting: " + (cfgHotSsid.length() ? cfgHotSsid : String("UNSET")), 0, true);
    bool connected = false;
    if (cfgHotSsid.length() > 0) {
      connected = waitForWiFi(cfgHotSsid, cfgHotPass, 45000, true);
    } else {
      delay(1500);
    }
    if (connected) {
      String targetUrl = cfgRemOtaUrl.length() > 0 ? cfgRemOtaUrl : cfgLanOtaUrl;
      performPullOta(targetUrl, cfgRemToken);
    } else {
      drawOtaScreen("Hotspot Timeout", "Returning to house Wi-Fi...", 0, false);
      delay(1200);
    }
    // Avoid NimBLEDevice::deinit(true) — it can deadlock NimBLE 2.6.0 on ESP32-C6.
    if (NimBLEDevice::getAdvertising()) {
      NimBLEDevice::getAdvertising()->stop();
    }
    delay(250);
    ESP.restart();
  }
}

// =============================================================================
// Embedded Web Server (port 80, Mode 0)
// =============================================================================
void applyConfigJsonOrArgs(const JsonDocument *doc) {
  if (doc) {
    if (doc->containsKey("wifiSsid"))  { cfgWifiSsid  = (*doc)["wifiSsid"].as<String>();  prefs.putString("wifiSsid", cfgWifiSsid); }
    if (doc->containsKey("wifiPass"))  { cfgWifiPass  = (*doc)["wifiPass"].as<String>();  prefs.putString("wifiPass", cfgWifiPass); }
    if (doc->containsKey("hotSsid"))   { cfgHotSsid   = (*doc)["hotSsid"].as<String>();   prefs.putString("hotSsid", cfgHotSsid); }
    if (doc->containsKey("hotPass"))   { cfgHotPass   = (*doc)["hotPass"].as<String>();   prefs.putString("hotPass", cfgHotPass); }
    if (doc->containsKey("lanOtaUrl")) { cfgLanOtaUrl = (*doc)["lanOtaUrl"].as<String>(); prefs.putString("lanOtaUrl", cfgLanOtaUrl); }
    if (doc->containsKey("remOtaUrl")) { cfgRemOtaUrl = (*doc)["remOtaUrl"].as<String>(); prefs.putString("remOtaUrl", cfgRemOtaUrl); }
    if (doc->containsKey("remToken"))  { cfgRemToken  = (*doc)["remToken"].as<String>();  prefs.putString("remToken", cfgRemToken); }
  } else {
    if (web.hasArg("wifiSsid"))  { cfgWifiSsid  = web.arg("wifiSsid");  prefs.putString("wifiSsid", cfgWifiSsid); }
    if (web.hasArg("wifiPass") && web.arg("wifiPass").length()) { cfgWifiPass = web.arg("wifiPass"); prefs.putString("wifiPass", cfgWifiPass); }
    if (web.hasArg("hotSsid"))   { cfgHotSsid   = web.arg("hotSsid");   prefs.putString("hotSsid", cfgHotSsid); }
    if (web.hasArg("hotPass") && web.arg("hotPass").length())   { cfgHotPass  = web.arg("hotPass");  prefs.putString("hotPass", cfgHotPass); }
    if (web.hasArg("lanOtaUrl")) { cfgLanOtaUrl = web.arg("lanOtaUrl"); prefs.putString("lanOtaUrl", cfgLanOtaUrl); }
    if (web.hasArg("remOtaUrl")) { cfgRemOtaUrl = web.arg("remOtaUrl"); prefs.putString("remOtaUrl", cfgRemOtaUrl); }
    if (web.hasArg("remToken"))  { cfgRemToken  = web.arg("remToken");  prefs.putString("remToken", cfgRemToken); }
  }
}

// =============================================================================
// Direct Wi-Fi Push OTA Helpers & Streaming Handler (/update, /update-raw)
// =============================================================================
void restoreRadiosAfterPushOta() {
  WiFi.setSleep(true);
  if (radioMode == 0 && !bleConnected && NimBLEDevice::getAdvertising()) {
    NimBLEDevice::getAdvertising()->start();
  }
}

void beginPushOta(const String &label, size_t expectedSize) {
  otaRunning = true;
  otaPushFailed = false;
  otaPushOk = false;
  otaPushError = "";
  otaPushWritten = 0;
  otaPushExpected = expectedSize;
  otaPushLastDrawBytes = 0;
  lastOtaPct = -1;

  // Eliminate 2.4 GHz radio stalls during ESP32-C6 flash writes
  WiFi.setSleep(false);
  if (!bleConnected && NimBLEDevice::getAdvertising()) {
    NimBLEDevice::getAdvertising()->stop();
  }

  String detail = expectedSize > 0
                      ? (label + " (" + String(expectedSize / 1024) + " KB)")
                      : label;
  drawOtaScreen("Receiving Push OTA", detail, 0, false);

  size_t beginSize = (expectedSize > 0) ? expectedSize : UPDATE_SIZE_UNKNOWN;
  if (!Update.begin(beginSize)) {
    otaPushFailed = true;
    otaPushError = String(Update.errorString());
    Update.printError(Serial);
    drawOtaScreen("Push OTA Fail", otaPushError, 0, false);
    restoreRadiosAfterPushOta();
  }
}

void writePushOta(const uint8_t *buf, size_t len) {
  if (otaPushFailed || len == 0) return;
  size_t written = Update.write(const_cast<uint8_t *>(buf), len);
  if (written != len) {
    otaPushFailed = true;
    otaPushError = String(Update.errorString());
    Update.printError(Serial);
    return;
  }
  otaPushWritten += written;
  yield();

  // Throttle OLED redraws to keep single-core ESP32-C6 flashing fast
  if (otaPushExpected > 0) {
    int pct = constrain((int)((otaPushWritten * 100ULL) / otaPushExpected), 0, 99);
    int bucket = (pct / 10) * 10;
    if (bucket > lastOtaPct) {
      drawOtaScreen("Flashing Push OTA",
                    String(otaPushWritten / 1024) + "/" + String(otaPushExpected / 1024) + " KB",
                    bucket, false);
    }
  } else if (otaPushWritten - otaPushLastDrawBytes >= 262144) {
    otaPushLastDrawBytes = otaPushWritten;
    int approxPct = constrain((int)((otaPushWritten * 100ULL) / 2097152ULL), 0, 95);
    drawOtaScreen("Flashing Push OTA",
                  String(otaPushWritten / 1024) + " KB",
                  approxPct, false);
  }
}

void endPushOta() {
  if (otaPushFailed) {
    Update.abort();
    otaRunning = false;
    restoreRadiosAfterPushOta();
    drawOtaScreen("Push OTA Fail", otaPushError, 0, false);
    needsRedraw = true;
    return;
  }
  if (Update.end(true)) {
    otaPushOk = true;
    otaRunning = false;
    drawOtaScreen("OTA Complete!", "Rebooting...", 100, false);
    Serial.printf("Push OTA complete: %lu bytes\n", (unsigned long)otaPushWritten);
  } else {
    otaPushFailed = true;
    otaPushError = String(Update.errorString());
    Update.printError(Serial);
    otaRunning = false;
    restoreRadiosAfterPushOta();
    drawOtaScreen("Push OTA Fail", otaPushError, 0, false);
    needsRedraw = true;
  }
}

void abortPushOta(const String &reason) {
  Update.abort();
  otaPushFailed = true;
  otaPushOk = false;
  otaPushError = reason;
  otaRunning = false;
  restoreRadiosAfterPushOta();
  Serial.printf("Push OTA aborted: %s\n", reason.c_str());
  drawOtaScreen("Push OTA Aborted", reason, 0, false);
  needsRedraw = true;
}

class WatchPushOtaHandler : public RequestHandler {
 public:
  bool canHandle(WebServer &, HTTPMethod method, const String &uri) override {
    return method == HTTP_POST && (uri == "/update" || uri == "/update-raw");
  }
  bool canUpload(WebServer &, const String &uri) override {
    return uri == "/update";
  }
  bool canRaw(WebServer &, const String &uri) override {
    return uri == "/update" || uri == "/update-raw";
  }

  void raw(WebServer &server, const String &, HTTPRaw &r) override {
    if (r.status == RAW_START) {
      size_t expected = 0;
      int cl = server.clientContentLength();
      if (cl > 0) expected = (size_t)cl;
      if (expected == 0 && server.hasHeader("X-Firmware-Size")) {
        long hs = server.header("X-Firmware-Size").toInt();
        if (hs > 0) expected = (size_t)hs;
      }
      beginPushOta("raw stream", expected);
    } else if (r.status == RAW_WRITE) {
      writePushOta(r.buf, r.currentSize);
    } else if (r.status == RAW_END) {
      endPushOta();
    } else if (r.status == RAW_ABORTED) {
      abortPushOta("stream dropped");
    }
  }

  void upload(WebServer &server, const String &, HTTPUpload &u) override {
    if (u.status == UPLOAD_FILE_START) {
      size_t expected = 0;
      if (server.hasHeader("X-Firmware-Size")) {
        long hs = server.header("X-Firmware-Size").toInt();
        if (hs > 0) expected = (size_t)hs;
      }
      beginPushOta(u.filename.length() ? u.filename : String("firmware.bin"), expected);
    } else if (u.status == UPLOAD_FILE_WRITE) {
      writePushOta(u.buf, u.currentSize);
    } else if (u.status == UPLOAD_FILE_END) {
      endPushOta();
    } else if (u.status == UPLOAD_FILE_ABORTED) {
      abortPushOta("upload dropped");
    }
  }

  bool handle(WebServer &server, HTTPMethod, const String &) override {
    bool ok = otaPushOk && !otaPushFailed && !Update.hasError();
    JsonDocument doc;
    doc["ok"] = ok;
    doc["bytes"] = (unsigned long)otaPushWritten;
    doc["rebooting"] = ok;
    if (!ok) {
      doc["error"] = otaPushError.length() ? otaPushError : String(Update.errorString());
    }
    String out;
    serializeJson(doc, out);
    server.sendHeader("Connection", "close");
    server.send(ok ? 200 : 500, "application/json", out);
    delay(350);
    if (ok) {
      ESP.restart();
    } else {
      restoreRadiosAfterPushOta();
    }
    return true;
  }
};

void startWebServer() {
  if (webStarted) return;
  webStarted = true;
  static const char *collectedHeaders[] = {"X-Firmware-Size", "Content-Length", "Content-Type"};
  web.collectHeaders(collectedHeaders, 3);

  web.on("/", HTTP_GET, []() {
    String html = "<!doctype html><html><head><meta name=viewport content='width=device-width,initial-scale=1'>"
                  "<title>PocketCloud Watch</title>"
                  "<style>body{font-family:system-ui;background:#0b1020;color:#fff;padding:16px;max-width:480px;margin:auto}"
                  "input,button{width:100%;padding:10px;margin:6px 0;border-radius:8px;border:1px solid #334;background:#16203a;color:#fff;box-sizing:border-box}"
                  "button{background:#0ea5e9;border:none;font-weight:600;cursor:pointer}.warn{background:#f59e0b;color:#000}</style></head><body>"
                  "<h2>PocketCloud Watch</h2>"
                  "<p>FW: " FW_VERSION " | Slot: " + currentOtaSlotName() +
                  " | Batt: " + String(batteryPct) + "% | Steps: " + String(stepCount) + "</p>"
                  "<form method=POST action=/config>"
                  "<label>Home Wi-Fi SSID</label><input name=wifiSsid value='" + cfgWifiSsid + "'>"
                  "<label>Home Wi-Fi Pass</label><input name=wifiPass type=password placeholder='(unchanged)'>"
                  "<label>iPhone Hotspot SSID</label><input name=hotSsid value='" + cfgHotSsid + "'>"
                  "<label>iPhone Hotspot Pass</label><input name=hotPass type=password placeholder='(unchanged)'>"
                  "<label>LAN OTA Manifest URL</label><input name=lanOtaUrl value='" + cfgLanOtaUrl + "'>"
                  "<label>Remote OTA Manifest URL (HTTPS)</label><input name=remOtaUrl value='" + cfgRemOtaUrl + "'>"
                  "<label>Remote Bearer Token</label><input name=remToken value='" + cfgRemToken + "'>"
                  "<button type=submit>Save Config</button></form>"
                  "<form method=POST action=/ota/pull><button class=warn type=submit>Pull OTA Now</button></form>"
                  "<form method=POST action=/mode><input type=hidden name=mode value=zigbee><button type=submit>Switch to Zigbee Mode</button></form>"
                  "<form method=POST action=/update enctype=multipart/form-data>"
                  "<label>Direct Push OTA (.bin)</label><input type=file name=update accept=.bin><button type=submit>Upload & Flash</button></form>"
                  "</body></html>";
    web.send(200, "text/html", html);
  });

  web.on("/status", HTTP_GET, []() {
    JsonDocument doc;
    doc["watchId"] = WATCH_ID;
    doc["fwVersion"] = FW_VERSION;
    doc["slot"] = currentOtaSlotName();
    doc["radioMode"] = radioMode == 1 ? "zigbee" : "wifi";
    doc["battery"] = batteryPct;
    doc["charging"] = isCharging;
    doc["steps"] = stepCount;
    doc["ble"] = bleConnected;
    doc["ancs"] = ancsReady;
    doc["ip"] = WiFi.localIP().toString();
    doc["rssi"] = WiFi.RSSI();
    doc["hotSsid"] = cfgHotSsid;
    doc["lanOtaUrl"] = cfgLanOtaUrl;
    doc["remOtaUrl"] = cfgRemOtaUrl;
    String out;
    serializeJson(doc, out);
    web.send(200, "application/json", out);
  });

  web.on("/config", HTTP_POST, []() {
    if (web.hasArg("plain") && web.arg("plain").startsWith("{")) {
      JsonDocument doc;
      if (deserializeJson(doc, web.arg("plain")) == DeserializationError::Ok) {
        applyConfigJsonOrArgs(&doc);
        web.send(200, "application/json", "{\"ok\":true}");
        return;
      }
    }
    applyConfigJsonOrArgs(nullptr);
    web.send(200, "text/html", "<meta http-equiv=refresh content='1;url=/'><p>Saved!</p>");
  });

  web.on("/mode", HTTP_POST, []() {
    String mode = web.arg("mode");
    if (web.hasArg("plain") && web.arg("plain").startsWith("{")) {
      JsonDocument doc;
      if (deserializeJson(doc, web.arg("plain")) == DeserializationError::Ok) {
        mode = doc["mode"] | mode;
      }
    }
    web.send(200, "application/json", "{\"ok\":true}");
    delay(200);
    switchRadioMode(mode == "zigbee" ? 1 : 0);
  });

  web.on("/ota/pull", HTTP_POST, []() {
    bool hotspot = web.arg("hotspot") == "1";
    web.send(200, "application/json", "{\"ok\":true}");
    delay(200);
    startAutoOta(hotspot);
  });

  web.on("/hil", HTTP_POST, []() {
    if (!web.hasArg("plain")) {
      web.send(400, "application/json", "{\"ok\":false,\"error\":\"missing json body\"}");
      return;
    }
    JsonDocument doc;
    if (deserializeJson(doc, web.arg("plain")) != DeserializationError::Ok) {
      web.send(400, "application/json", "{\"ok\":false,\"error\":\"invalid json\"}");
      return;
    }
    String cmd = doc["cmd"] | doc["action"] | "";
    executeHilJson(cmd, doc);
    web.send(200, "application/json", buildUiStateJson());
  });

  web.on("/api/pmu", HTTP_GET, []() {
    refreshPowerMetrics();
    web.send(200, "application/json", buildPmuDiagJson());
  });

  web.addHandler(new WatchPushOtaHandler());

  web.begin();
  Serial.println("WebServer started on :80");
}

// =============================================================================
// Pocket Cloud Wi-Fi + MQTT + HTTP
// =============================================================================
// =============================================================================
// HIL State & Command Engine (Shared by Serial, HTTP /hil, and MQTT /cmd)
// =============================================================================
const char *screenModeName(int m) {
  switch ((ScreenMode)m) {
    case SCREEN_WATCH:  return "watch";
    case SCREEN_IPHONE: return "iphone";
    case SCREEN_POCKET: return "pocket";
    case SCREEN_NOTIFS: return "notifs";
    case SCREEN_POWER:  return "power";
  }
  return "watch";
}

int notifValidCount() {
  int n = 0;
  for (int i = 0; i < MAX_NOTIFS; i++) {
    if (notifList[i].valid) n++;
  }
  return n;
}

String buildUiStateJson() {
  JsonDocument doc;
  doc["ok"] = true;
  doc["watchId"] = WATCH_ID;
  doc["fw"] = FW_VERSION;
  doc["slot"] = currentOtaSlotName();
  doc["radioMode"] = radioMode == 1 ? "zigbee" : "wifi";
  doc["screen"] = radioMode == 1 ? "zigbee" : screenModeName((int)currentScreen);
  doc["screenIdx"] = (int)currentScreen;
  doc["awake"] = screenAwake;
  doc["brightness"] = currentBrightness;
  doc["battery"] = batteryPct;
  doc["charging"] = isCharging;
  doc["battMv"] = battMv;
  doc["vbus"] = vbusPresent;
  doc["vbusMv"] = vbusMv;
  doc["chgState"] = chgStateLabel;
  doc["chgMa"] = chargeCurrentMa(chgCurIdx);
  doc["steps"] = stepCount;
  doc["ble"] = bleConnected;
  doc["ancs"] = ancsReady;
  doc["bleBridge"] = bleBridgeReady;
  doc["bleNet"] = bleBridgeNetOk;
  doc["wifi"] = (WiFi.status() == WL_CONNECTED);
  doc["ip"] = WiFi.localIP().toString();
  doc["mqtt"] = mqtt.connected();
  doc["incomingCall"] = incomingCall;
  doc["notifCount"] = notifValidCount();
  doc["statusBanner"] = statusBanner;
  String out;
  serializeJson(doc, out);
  return out;
}

bool setScreenByName(const String &raw) {
  String s = raw;
  s.trim();
  s.toLowerCase();
  if (s == "watch" || s == "0") currentScreen = SCREEN_WATCH;
  else if (s == "iphone" || s == "1") currentScreen = SCREEN_IPHONE;
  else if (s == "pocket" || s == "2") currentScreen = SCREEN_POCKET;
  else if (s == "notifs" || s == "notifications" || s == "3") currentScreen = SCREEN_NOTIFS;
  else if (s == "power" || s == "battery" || s == "4") currentScreen = SCREEN_POWER;
  else if (s == "zigbee") {
    switchRadioMode(1);
    return true;
  } else {
    return false;
  }
  wakeScreen();
  needsRedraw = false;
  renderScreen();
  return true;
}

void setBrightnessValue(int val) {
  currentBrightness = (uint8_t)constrain(val, 0, 255);
  if (screenAwake) gfx->setBrightness(currentBrightness);
  statusBanner = String("Bright: ") + String(currentBrightness);
  needsRedraw = false;
  renderScreen();
}

void applyTimeString(const String &ts) {
  int yr = 0, mo = 0, dy = 0, hr = 0, mi = 0, se = 0;
  if (sscanf(ts.c_str(), "%d-%d-%d %d:%d:%d", &yr, &mo, &dy, &hr, &mi, &se) == 6 ||
      sscanf(ts.c_str(), "%d-%d-%dT%d:%d:%d", &yr, &mo, &dy, &hr, &mi, &se) == 6) {
    syncSystemTime(yr, mo, dy, hr, mi, se);
    wakeScreen();
    needsRedraw = false;
    renderScreen();
  }
}

void executeHilJson(const String &cmdRaw, const JsonDocument &doc) {
  String cmd = cmdRaw;
  cmd.trim();
  cmd.toLowerCase();
  if (cmd == "ui_state" || cmd == "state" || cmd == "status") {
    return;
  } else if (cmd == "screen") {
    String val = doc["value"] | doc["screen"] | "";
    setScreenByName(val);
  } else if (cmd == "tap") {
    int16_t tx = (int16_t)(doc["x"] | 0);
    int16_t ty = (int16_t)(doc["y"] | 0);
    handleTouch(tx, ty);
    if (needsRedraw) {
      needsRedraw = false;
      renderScreen();
    }
  } else if (cmd == "wake") {
    wakeScreen();
    needsRedraw = false;
    renderScreen();
  } else if (cmd == "sleep") {
    sleepScreen();
  } else if (cmd == "bright" || cmd == "brightness") {
    int val = doc["value"] | doc["brightness"] | currentBrightness;
    setBrightnessValue(val);
  } else if (cmd == "notify") {
    String src = doc["src"] | "PC";
    String title = doc["title"] | "Test";
    String body = doc["body"] | doc["message"] | "";
    pushNotification(src, title, body);
    needsRedraw = false;
    renderScreen();
  } else if (cmd == "clear_notifs" || cmd == "clear-notifs") {
    clearNotifications();
    needsRedraw = false;
    renderScreen();
  } else if (cmd == "call") {
    incomingCall = true;
    incomingCallTitle = doc["caller"] | doc["value"] | doc["name"] | "Caller";
    currentScreen = SCREEN_IPHONE;
    wakeScreen();
    needsRedraw = false;
    renderScreen();
  } else if (cmd == "call_end" || cmd == "call-end") {
    incomingCall = false;
    incomingCallTitle = "";
    needsRedraw = false;
    renderScreen();
  } else if (cmd == "steps") {
    stepCount = (uint32_t)(doc["value"] | doc["steps"] | stepCount);
    needsRedraw = false;
    renderScreen();
  } else if (cmd == "time") {
    String ts = doc["value"] | doc["time"] | "";
    if (ts.length()) applyTimeString(ts);
  }
}

void mqttCallback(char *topic, byte *payload, unsigned int length) {
  String msg;
  msg.reserve(length);
  for (unsigned int i = 0; i < length; i++) msg += (char)payload[i];

  String t(topic);
  if (t.endsWith("/cmd")) {
    JsonDocument doc;
    if (deserializeJson(doc, msg) == DeserializationError::Ok) {
      String action = doc["action"] | doc["cmd"] | "";
      if (action == "ota")          startAutoOta(false);
      else if (action == "hotspot_ota") startAutoOta(true);
      else if (action == "zigbee")  switchRadioMode(1);
      else if (action == "wifi")    switchRadioMode(0);
      else if (action == "config") {
        applyConfigJsonOrArgs(&doc);
        statusBanner = "Config updated!";
        needsRedraw = true;
      } else {
        executeHilJson(action, doc);
      }
    }
    return;
  }

  JsonDocument doc;
  if (deserializeJson(doc, msg) == DeserializationError::Ok) {
    String title = doc["title"] | "Pocket Cloud";
    String body = doc["body"] | doc["message"] | msg;
    pushNotification("PC", title, body);
  } else {
    pushNotification("PC", "Pocket Cloud", msg);
  }
}

void publishWatchTelemetry() {
  if (radioMode != 0 || !mqtt.connected()) return;
  String ipStr = WiFi.localIP().toString();
  JsonDocument doc;
  doc["watchId"] = WATCH_ID;
  doc["fwVersion"] = FW_VERSION;
  doc["slot"] = currentOtaSlotName();
  doc["ip"] = ipStr;
  doc["pushUrl"] = "http://" + ipStr + "/update";
  doc["battery"] = batteryPct;
  doc["charging"] = isCharging;
  doc["battMv"] = battMv;
  doc["vbus"] = vbusPresent;
  doc["vbusMv"] = vbusMv;
  doc["chgState"] = chgStateLabel;
  doc["chgMa"] = chargeCurrentMa(chgCurIdx);
  doc["steps"] = stepCount;
  doc["ble"] = bleConnected;
  doc["ancs"] = ancsReady;
  doc["bleBridge"] = bleBridgeReady;
  doc["bleNet"] = bleBridgeNetOk;
  doc["rssi"] = WiFi.RSSI();
  char buf[448];
  serializeJson(doc, buf, sizeof(buf));
  mqtt.publish("pocket-cloud/watch/" WATCH_ID "/telemetry", buf, true);
}

void initWiFiAndMQTT() {
  WiFi.persistent(false);
  WiFi.setAutoReconnect(true);
  WiFi.mode(WIFI_STA);
  WiFi.begin(cfgWifiSsid.c_str(), cfgWifiPass.c_str());
  mqtt.setBufferSize(512);
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(mqttCallback);
  Serial.printf("WiFi connecting to %s...\n", cfgWifiSsid.c_str());
}

bool sendBleBridgeJson(const String &json) {
  if (!bleConnected || !bleBridgeReady || pBridgeTx == nullptr) return false;
  String framed = json;
  if (!framed.endsWith("\n")) framed += "\n";
  const uint8_t *data = (const uint8_t *)framed.c_str();
  size_t total = framed.length();
  static constexpr size_t CHUNK = 180;
  size_t offset = 0;
  while (offset < total) {
    size_t n = min(CHUNK, total - offset);
    pBridgeTx->setValue(data + offset, n);
    if (!pBridgeTx->notify()) {
      return false;
    }
    offset += n;
    if (offset < total) delay(10);
  }
  return true;
}

void sendBleTelemetry() {
  if (!bleConnected || !bleBridgeReady) return;
  JsonDocument doc;
  doc["t"] = "telem";
  doc["batt"] = batteryPct;
  doc["chg"] = isCharging;
  doc["battMv"] = battMv;
  doc["vbus"] = vbusPresent;
  doc["vbusMv"] = vbusMv;
  doc["chgState"] = chgStateLabel;
  doc["chgMa"] = chargeCurrentMa(chgCurIdx);
  doc["steps"] = stepCount;
  doc["wifi"] = (WiFi.status() == WL_CONNECTED);
  doc["fw"] = FW_VERSION;
  String out;
  serializeJson(doc, out);
  sendBleBridgeJson(out);
}

void processBridgeRxQueue() {
  while (true) {
    char lineBuf[BRIDGE_LINE_MAX];
    size_t lineLen = 0;
    portENTER_CRITICAL(&bridgeMux);
    if (bridgeRxCount > 0) {
      lineLen = bridgeRxLens[bridgeRxTail];
      memcpy(lineBuf, bridgeRxQueue[bridgeRxTail], lineLen + 1);
      bridgeRxTail = (uint8_t)((bridgeRxTail + 1) % BRIDGE_QUEUE_CAP);
      bridgeRxCount--;
    }
    portEXIT_CRITICAL(&bridgeMux);
    if (lineLen == 0) break;

    JsonDocument doc;
    DeserializationError err = deserializeJson(doc, lineBuf, lineLen);
    if (err != DeserializationError::Ok) {
      Serial.printf("BLE Bridge JSON error: %s\n", err.c_str());
      continue;
    }
    String type = doc["t"] | "";
    if (type == "hello") {
      bleBridgeReady = true;
      bleBridgeNetOk = doc["net"] | false;
      statusBanner = bleBridgeNetOk ? "iOS BLE Net OK" : "iOS App Linked";
      Serial.printf("BLE Bridge hello: net=%d\n", bleBridgeNetOk);
      sendBleTelemetry();
      needsRedraw = true;
    } else if (type == "time") {
      String ts = doc["ts"] | "";
      if (ts.length()) applyTimeString(ts);
    } else if (type == "notify") {
      String src = doc["src"] | "PC";
      String title = doc["title"] | "Pocket Cloud";
      String body = doc["body"] | "";
      pushNotification(src, title, body);
    } else if (type == "http_res") {
      String lbl = doc["lbl"] | "Pocket";
      int code = doc["code"] | 0;
      String msg = doc["msg"] | "";
      if (msg.length() > 0) {
        statusBanner = lbl + ": " + msg;
      } else if (code >= 200 && code < 300) {
        statusBanner = lbl + ": OK";
      } else {
        statusBanner = lbl + " HTTP " + String(code);
      }
      if (doc["notify"] == true) {
        pushNotification("PC", lbl, msg.length() ? msg : statusBanner);
      } else {
        wakeScreen();
        needsRedraw = true;
      }
    } else if (type == "weather") {
      String w = doc["text"] | "";
      if (w.length() > 0) {
        bleWeather = w;
        statusBanner = bleWeather;
        needsRedraw = true;
      }
    } else if (type == "cmd") {
      String c = doc["cmd"] | "";
      if (c.length() > 0) {
        executeHilJson(c, doc);
      }
    }
  }
}

void publishAction(const char *action) {
  if (mqtt.connected()) {
    JsonDocument doc;
    doc["watchId"] = WATCH_ID;
    doc["action"] = action;
    doc["ts"] = millis();
    char buf[160];
    serializeJson(doc, buf);
    mqtt.publish("pocket-cloud/watch/" WATCH_ID "/action", buf);
    return;
  }
  if (bleBridgeReady) {
    JsonDocument doc;
    doc["t"] = "action";
    doc["a"] = action;
    String out;
    serializeJson(doc, out);
    sendBleBridgeJson(out);
  }
}

void pocketHttpAction(const char *label, const char *method, const char *path, const char *body) {
  if (WiFi.status() == WL_CONNECTED) {
    HTTPClient http;
    String url = String(POCKET_CLOUD_URL) + path;
    http.setTimeout(3000);
    http.begin(url);
    int code = -1;
    if (strcmp(method, "POST") == 0) {
      http.addHeader("Content-Type", "application/json");
      code = http.POST(body ? body : "{}");
    } else {
      code = http.GET();
    }
    if (code >= 200 && code < 300) {
      statusBanner = String(label) + ": OK";
    } else {
      statusBanner = String(label) + " HTTP " + String(code);
    }
    http.end();
    needsRedraw = true;
    return;
  }
  if (bleBridgeReady) {
    JsonDocument doc;
    doc["t"] = "http";
    doc["id"] = ++bleHttpSeq;
    doc["m"] = method;
    doc["p"] = path;
    doc["b"] = body ? body : "{}";
    doc["lbl"] = label;
    String out;
    serializeJson(doc, out);
    if (sendBleBridgeJson(out)) {
      statusBanner = String(label) + " via BLE...";
    } else {
      statusBanner = "BLE send failed";
    }
    needsRedraw = true;
    return;
  }
  statusBanner = "WiFi/BLE offline";
  needsRedraw = true;
}

// =============================================================================
// Non-blocking Serial Commands (USB config / quick actions)
// =============================================================================
void handleSerialCommand(const String &line) {
  String cmd = line;
  cmd.trim();
  if (cmd.length() == 0) return;

  if (cmd == "STATUS") {
    Serial.printf("fw=%s slot=%s mode=%u batt=%d%% wifi=%d ip=%s hot=%s\n",
                  FW_VERSION, currentOtaSlotName().c_str(), radioMode,
                  batteryPct, WiFi.status() == WL_CONNECTED,
                  WiFi.localIP().toString().c_str(), cfgHotSsid.c_str());
  } else if (cmd == "UI_STATE") {
    Serial.println(buildUiStateJson());
  } else if (cmd == "PMU_DIAG") {
    refreshPowerMetrics();
    Serial.println(buildPmuDiagJson());
  } else if (cmd.startsWith("SCREEN ")) {
    if (setScreenByName(cmd.substring(7))) {
      Serial.println(buildUiStateJson());
    } else {
      Serial.println("{\"ok\":false,\"error\":\"unknown screen\"}");
    }
  } else if (cmd.startsWith("TAP ")) {
    int tx = 0, ty = 0;
    if (sscanf(cmd.substring(4).c_str(), "%d %d", &tx, &ty) == 2) {
      handleTouch((int16_t)tx, (int16_t)ty);
      if (needsRedraw) {
        needsRedraw = false;
        renderScreen();
      }
      Serial.println(buildUiStateJson());
    } else {
      Serial.println("{\"ok\":false,\"error\":\"usage: TAP <x> <y>\"}");
    }
  } else if (cmd == "WAKE") {
    wakeScreen();
    needsRedraw = false;
    renderScreen();
    Serial.println(buildUiStateJson());
  } else if (cmd == "SLEEP") {
    sleepScreen();
    Serial.println(buildUiStateJson());
  } else if (cmd.startsWith("BRIGHT ")) {
    setBrightnessValue(cmd.substring(7).toInt());
    Serial.println(buildUiStateJson());
  } else if (cmd.startsWith("NOTIFY ")) {
    String rest = cmd.substring(7);
    int s1 = rest.indexOf('|');
    int s2 = (s1 >= 0) ? rest.indexOf('|', s1 + 1) : -1;
    String src = "PC", title = rest, body = "";
    if (s1 >= 0 && s2 > s1) {
      src = rest.substring(0, s1);
      title = rest.substring(s1 + 1, s2);
      body = rest.substring(s2 + 1);
    } else if (s1 >= 0) {
      title = rest.substring(0, s1);
      body = rest.substring(s1 + 1);
    }
    pushNotification(src, title, body);
    needsRedraw = false;
    renderScreen();
    Serial.println(buildUiStateJson());
  } else if (cmd == "CLEAR_NOTIFS") {
    clearNotifications();
    needsRedraw = false;
    renderScreen();
    Serial.println(buildUiStateJson());
  } else if (cmd.startsWith("CALL ")) {
    incomingCall = true;
    incomingCallTitle = cmd.substring(5);
    currentScreen = SCREEN_IPHONE;
    wakeScreen();
    needsRedraw = false;
    renderScreen();
    Serial.println(buildUiStateJson());
  } else if (cmd == "CALL_END") {
    incomingCall = false;
    incomingCallTitle = "";
    needsRedraw = false;
    renderScreen();
    Serial.println(buildUiStateJson());
  } else if (cmd.startsWith("STEPS ")) {
    stepCount = (uint32_t)max(0L, cmd.substring(6).toInt());
    needsRedraw = false;
    renderScreen();
    Serial.println(buildUiStateJson());
  } else if (cmd.startsWith("TIME ")) {
    applyTimeString(cmd.substring(5));
    Serial.println(buildUiStateJson());
  } else if (cmd.startsWith("HOTSPOT ")) {
    String rest = cmd.substring(8);
    int sep = rest.indexOf('|');
    if (sep > 0) {
      cfgHotSsid = rest.substring(0, sep);
      cfgHotPass = rest.substring(sep + 1);
      prefs.putString("hotSsid", cfgHotSsid);
      prefs.putString("hotPass", cfgHotPass);
      Serial.printf("Saved hotspot SSID=%s\n", cfgHotSsid.c_str());
    }
  } else if (cmd.startsWith("WIFI ")) {
    String rest = cmd.substring(5);
    int sep = rest.indexOf('|');
    if (sep > 0) {
      cfgWifiSsid = rest.substring(0, sep);
      cfgWifiPass = rest.substring(sep + 1);
      prefs.putString("wifiSsid", cfgWifiSsid);
      prefs.putString("wifiPass", cfgWifiPass);
      Serial.printf("Saved WiFi SSID=%s\n", cfgWifiSsid.c_str());
    }
  } else if (cmd.startsWith("REMOTE ")) {
    String rest = cmd.substring(7);
    int sep = rest.indexOf('|');
    if (sep >= 0) {
      cfgRemOtaUrl = rest.substring(0, sep);
      cfgRemToken = rest.substring(sep + 1);
    } else {
      cfgRemOtaUrl = rest;
      cfgRemToken = "";
    }
    prefs.putString("remOtaUrl", cfgRemOtaUrl);
    prefs.putString("remToken", cfgRemToken);
    Serial.printf("Saved remote OTA URL=%s\n", cfgRemOtaUrl.c_str());
  } else if (cmd == "ZIGBEE") {
    switchRadioMode(1);
  } else if (cmd == "ZB_PAIR" || cmd == "ZB_RESET") {
    triggerZigbeePairingReset();
  } else if (cmd == "WIFI_MODE") {
    switchRadioMode(0);
  } else if (cmd == "OTA") {
    startAutoOta(false);
  } else if (cmd == "HOTSPOT_OTA") {
    startAutoOta(true);
  }
}

void pollSerial() {
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (serialBuf.length() > 0) {
        handleSerialCommand(serialBuf);
        serialBuf = "";
      }
    } else if (serialBuf.length() < 256) {
      serialBuf += c;
    }
  }
}

// =============================================================================
// UI Drawing (410x502 Banded Anti-Aliased AMOLED Renderer)
// =============================================================================
void triggerZigbeePairingReset() {
#if WATCH_HAS_ZIGBEE
  wakeScreen();
  renderBanded(gfx, [](BandCanvas &c) {
    c.drawTextCentered(24, 195, LCD_WIDTH - 48, 36, FONT_TITLE_26, "Resetting Zigbee...", UI_AMBER);
    c.drawTextCentered(24, 240, LCD_WIDTH - 48, 28, FONT_BODY_20, "Entering Pairing Mode", UI_TEXT);
  });
  Serial.println("Factory-resetting Zigbee NVRAM and rebooting into pairing mode...");
  delay(250);
  if (Zigbee.initialized()) {
    Zigbee.factoryReset(true);
  } else {
    ESP.restart();
  }
#else
  statusBanner = "S3: No Zigbee radio";
  needsRedraw = true;
#endif
}

void drawZigbeeScene(BandCanvas &c) {
  bool conn = isZigbeeConnected();
  drawStatusPill(c, 1, conn, false, false, false, false, batteryPct, isCharging);
  c.drawTextCentered(24, 58, LCD_WIDTH - 48, 36, FONT_TITLE_26, "Zigbee Mode", conn ? UI_GREEN : UI_AMBER);
  String subStr = conn ? String("Joined Zigbee!") : statusBanner;
  if (subStr.startsWith("FW ")) subStr = conn ? String("Joined Zigbee!") : String("Scanning ch 11-26...");
  String sub = BandCanvas::truncateText(FONT_SMALL_16, subStr, LCD_WIDTH - 56);
  c.drawTextCentered(24, 98, LCD_WIDTH - 48, 24, FONT_SMALL_16, sub.c_str(), conn ? UI_GREEN : UI_MUTED);

  c.drawButton(28, 136, 354, 66, 18, UI_GREEN_DARK, UI_GREEN, UI_TEXT, "Toggle Zigbee Switch", FONT_BODY_20);
  c.drawButton(28, 214, 354, 66, 18, UI_AMBER_DARK, UI_AMBER, UI_TEXT, "Pair / Reset Zigbee", FONT_BODY_20);
  c.drawButton(28, 292, 354, 66, 18, UI_SKY_DARK, UI_SKY, UI_TEXT, "Wi-Fi + iPhone Mode", FONT_BODY_20);
  c.drawButton(28, 370, 354, 54, 16, UI_SURFACE_HI, UI_BORDER, UI_TEXT, "Auto OTA -> Zigbee", FONT_SMALL_16);
  c.drawTextCentered(40, 436, LCD_WIDTH - 80, 28, FONT_MICRO_14, "Hold BOOT 2s to toggle Wi-Fi", UI_DIM);
}

void drawWatchScene(BandCanvas &c) {
  c.fillVerticalGradient(0, 230, UI_AURA_TOP, UI_BG);

  struct tm t;
  char hh[4] = "--";
  char mm[4] = "--";
  char ss[4] = "--";
  char dateStr[28] = "SYNC VIA IOS / NTP";
  bool hasTime = (getLocalTime(&t, 0) && t.tm_year >= 124);
  if (hasTime) {
    strftime(hh, sizeof(hh), "%H", &t);
    strftime(mm, sizeof(mm), "%M", &t);
    strftime(ss, sizeof(ss), "%S", &t);
    strftime(dateStr, sizeof(dateStr), "%a  -  %b %d", &t);
    for (int i = 0; dateStr[i]; i++) dateStr[i] = (char)toupper((unsigned char)dateStr[i]);
  }
  c.drawTextCentered(24, 52, LCD_WIDTH - 48, 22, FONT_MICRO_14, dateStr, UI_SKY);

  // Giant Modular-Ultra HH:MM with glowing cyan colon + live SS pill
  int16_t wH = BandCanvas::measureText(FONT_CLOCK_104, hh);
  int16_t wC = BandCanvas::measureText(FONT_CLOCK_104, ":");
  int16_t wM = BandCanvas::measureText(FONT_CLOCK_104, mm);
  int16_t clockW = wH + wC + wM + 6;
  int16_t startX = (LCD_WIDTH - clockW - 38) / 2;
  c.drawText(startX, 74, FONT_CLOCK_104, hh, UI_TEXT);
  c.drawText(startX + wH + 3, 66, FONT_CLOCK_104, ":", UI_SKY);
  c.drawText(startX + wH + wC + 6, 74, FONT_CLOCK_104, mm, UI_TEXT);

  // Frosted live seconds pill
  int16_t secX = startX + clockW + 10;
  c.fillRoundRectGrad(secX, 128, 36, 26, 9, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);
  c.drawTextCentered(secX, 128, 36, 26, FONT_SMALL_16, ss, UI_SKY);

  // 3 Anti-Aliased SDF Circular Complication Rings
  const float rY = 248.0f;
  const float rRad = 42.0f;
  const float rThick = 7.5f;

  // 1) Battery Ring (left: cx=79)
  float battPct01 = battPresent ? (float)constrain(batteryPct, 0, 100) / 100.0f : 1.0f;
  uint16_t battStart = isCharging ? UI_AMBER : (battPresent && batteryPct <= 20 ? UI_RED : UI_TEAL);
  uint16_t battEnd   = isCharging ? UI_GREEN : (battPresent && batteryPct <= 20 ? UI_CORAL : UI_GREEN);
  c.drawRingGauge(79.0f, rY, rRad, rThick, battPct01, UI_TRACK, battStart, battEnd);
  if (isCharging) {
    drawBoltIcon(c, 79.0f, rY - 14.0f, 0.7f, UI_AMBER);
    char bLbl[8];
    snprintf(bLbl, sizeof(bLbl), "%d%%", constrain(batteryPct, 0, 100));
    c.drawTextCentered(41, (int16_t)rY - 2, 76, 24, FONT_BODY_20, bLbl, UI_TEXT);
  } else if (battPresent) {
    char bLbl[8];
    snprintf(bLbl, sizeof(bLbl), "%d%%", constrain(batteryPct, 0, 100));
    c.drawTextCentered(41, (int16_t)rY - 12, 76, 24, FONT_BODY_20, bLbl, UI_TEXT);
  } else {
    c.drawTextCentered(41, (int16_t)rY - 12, 76, 24, FONT_BODY_20, "USB", UI_SKY);
  }
  char vSub[14];
  if (battPresent && battMv > 0) snprintf(vSub, sizeof(vSub), "%.2fV", battMv / 1000.0f);
  else strcpy(vSub, "POWER");
  c.drawTextCentered(36, 296, 86, 18, FONT_MICRO_14, vSub, isCharging ? UI_AMBER : UI_DIM);

  // 2) Activity Ring (center: cx=205)
  float stepPct01 = min(1.0f, (float)stepCount / 6000.0f);
  c.drawRingGauge(205.0f, rY, rRad, rThick, stepPct01 > 0.04f ? stepPct01 : 0.04f,
                  UI_TRACK, UI_CORAL, UI_AMBER);
  char sBuf[12];
  if (stepCount >= 1000) snprintf(sBuf, sizeof(sBuf), "%.1fk", stepCount / 1000.0f);
  else snprintf(sBuf, sizeof(sBuf), "%lu", (unsigned long)stepCount);
  c.drawTextCentered(167, (int16_t)rY - 12, 76, 24, FONT_BODY_20, sBuf, UI_TEXT);
  c.drawTextCentered(162, 296, 86, 18, FONT_MICRO_14, "STEPS", UI_DIM);

  // 3) Cloud / Link Ring (right: cx=331)
  bool wifiUp = (WiFi.status() == WL_CONNECTED);
  bool netUp = wifiUp || (bleBridgeReady && bleBridgeNetOk);
  float linkPct01 = netUp ? 1.0f : (bleConnected ? 0.6f : 0.18f);
  uint16_t linkStart = netUp ? UI_SKY : (bleConnected ? UI_INDIGO : UI_AMBER);
  uint16_t linkEnd   = netUp ? UI_GREEN : (bleConnected ? UI_SKY : UI_CORAL);
  const char *linkWord = (bleBridgeReady && bleBridgeNetOk) ? "NET"
                       : (wifiUp ? "WiFi" : (bleBridgeReady ? "APP" : (bleConnected ? "iOS" : "Pair")));
  c.drawRingGauge(331.0f, rY, rRad, rThick, linkPct01, UI_TRACK, linkStart, linkEnd);
  c.drawTextCentered(293, (int16_t)rY - 12, 76, 24, FONT_BODY_20, linkWord, UI_TEXT);
  c.drawTextCentered(288, 296, 86, 18, FONT_MICRO_14, "CLOUD", UI_DIM);

  // Frosted Glass Glance Card (Charging readout when plugged on battery, else Latest Notification)
  c.fillRoundRectGrad(24, 322, 362, 88, 22, UI_GLASS_TOP, UI_GLASS_BOT,
                      (isCharging) ? UI_AMBER : UI_GLASS_RIM);
  if (battPresent && (isCharging || vbusPresent)) {
    drawBoltIcon(c, 50.0f, 352.0f, 0.85f, isCharging ? UI_AMBER : UI_GREEN);
    char chgHdr[44];
    if (isCharging) snprintf(chgHdr, sizeof(chgHdr), "CHARGING - %s %dmA", chgStateLabel.c_str(), chargeCurrentMa(chgCurIdx));
    else snprintf(chgHdr, sizeof(chgHdr), "%s - %d%%", chgStateLabel.c_str(), constrain(batteryPct, 0, 100));
    c.drawText(66, 336, FONT_MICRO_14, chgHdr, isCharging ? UI_AMBER : UI_GREEN);

    char chgSub[44];
    snprintf(chgSub, sizeof(chgSub), "%.2fV / 4.20V  -  USB %.2fV", battMv / 1000.0f, vbusMv / 1000.0f);
    c.drawText(66, 356, FONT_SMALL_16, chgSub, UI_TEXT);

    const int16_t bx = 42, by = 386, bw = 326, bh = 10;
    c.fillRoundRect(bx, by, bw, bh, 5, UI_TRACK);
    int16_t fw = (bw * constrain(batteryPct, 0, 100)) / 100;
    if (fw > 4) c.fillRoundRectGrad(bx, by, fw, bh, 5, UI_AMBER, UI_GREEN);
  } else {
    c.fillRoundRect(36, 340, 5, 52, 3, UI_SKY);
    c.drawText(52, 335, FONT_MICRO_14, "LATEST", UI_DIM);
    String prev = BandCanvas::truncateText(FONT_BODY_20, latestNotifPreview(), 316);
    c.drawText(52, 356, FONT_BODY_20, prev.c_str(), UI_TEXT);
    String sb = BandCanvas::truncateText(FONT_MICRO_14,
                                         statusBanner.startsWith("FW ") ? String("Tap battery ring for power") : statusBanner,
                                         316);
    c.drawText(52, 384, FONT_MICRO_14, sb.c_str(), UI_MUTED);
  }
}

void drawPowerScene(BandCanvas &c) {
  c.fillVerticalGradient(0, 240, UI_AURA_GREEN, UI_BG);
  c.drawText(28, 52, FONT_TITLE_26, "Battery & Power", UI_TEXT);

  uint16_t pillCol = isCharging ? UI_AMBER : (battPresent ? UI_GREEN : UI_SKY);
  String stUpper = chgStateLabel;
  stUpper.toUpperCase();
  c.fillRoundRectGrad(276, 52, 110, 28, 14, lerp565(pillCol, UI_BG, 0.72f), UI_GLASS_BOT, pillCol);
  c.drawTextCentered(276, 52, 110, 28, FONT_MICRO_14, stUpper.c_str(), pillCol);

  // Large centered SDF power gauge
  float pct01 = battPresent ? (float)constrain(batteryPct, 0, 100) / 100.0f : 1.0f;
  uint16_t gStart = isCharging ? UI_AMBER : (battPresent && batteryPct <= 20 ? UI_RED : UI_TEAL);
  uint16_t gEnd   = isCharging ? UI_GREEN : (battPresent && batteryPct <= 20 ? UI_CORAL : UI_GREEN);
  c.drawRingGauge(205.0f, 178.0f, 68.0f, 12.0f, pct01, UI_TRACK, gStart, gEnd);

  if (battPresent) {
    if (isCharging) drawBoltIcon(c, 205.0f, 140.0f, 0.9f, UI_AMBER);
    char bigPct[10];
    snprintf(bigPct, sizeof(bigPct), "%d%%", constrain(batteryPct, 0, 100));
    c.drawTextCentered(135, isCharging ? 156 : 148, 140, 42, FONT_NUM_30, bigPct, UI_TEXT);
    c.drawTextCentered(135, isCharging ? 198 : 192, 140, 22, FONT_MICRO_14,
                       isCharging ? "CHARGING" : (batteryPct >= 99 ? "FULL" : "ON BATT"),
                       pillCol);
  } else {
    c.drawTextCentered(135, 152, 140, 38, FONT_NUM_30, "USB", UI_SKY);
    c.drawTextCentered(135, 192, 140, 22, FONT_MICRO_14, "NO BATT", UI_MUTED);
  }

  // 2x2 Frosted Power Metric & Control Cards
  char buf[24];
  // Cell voltage
  c.fillRoundRectGrad(24, 268, 174, 68, 18, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);
  c.drawText(40, 280, FONT_MICRO_14, "CELL VOLT", UI_DIM);
  if (battPresent && battMv > 0) snprintf(buf, sizeof(buf), "%.2f V", battMv / 1000.0f);
  else strcpy(buf, "--");
  c.drawText(40, 300, FONT_BODY_20, buf, UI_GREEN);

  // USB VBUS
  c.fillRoundRectGrad(212, 268, 174, 68, 18, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);
  c.drawText(228, 280, FONT_MICRO_14, "USB VBUS", UI_DIM);
  if (vbusPresent && vbusMv > 0) snprintf(buf, sizeof(buf), "%.2f V", vbusMv / 1000.0f);
  else strcpy(buf, "Unplugged");
  c.drawText(228, 300, FONT_BODY_20, buf, vbusPresent ? UI_SKY : UI_MUTED);

  // Interactive Charge Rate selector (200 / 300 / 500 mA)
  c.fillRoundRectGrad(24, 348, 174, 68, 18, UI_TEAL_DARK, UI_GLASS_BOT, UI_TEAL);
  c.drawText(40, 360, FONT_MICRO_14, "CHG RATE (TAP)", UI_TEAL);
  snprintf(buf, sizeof(buf), "%d mA", chargeCurrentMa(chgCurIdx));
  c.drawText(40, 380, FONT_BODY_20, buf, UI_TEXT);

  // System rail voltage
  c.fillRoundRectGrad(212, 348, 174, 68, 18, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);
  c.drawText(228, 360, FONT_MICRO_14, "SYS RAIL", UI_DIM);
  if (sysMv > 0) snprintf(buf, sizeof(buf), "%.2f V", sysMv / 1000.0f);
  else strcpy(buf, "--");
  c.drawText(228, 380, FONT_BODY_20, buf, UI_AMBER);
}

void drawIphoneScene(BandCanvas &c) {
  c.fillVerticalGradient(0, 230, UI_AURA_INDIGO, UI_BG);
  c.drawTextCentered(24, 52, LCD_WIDTH - 48, 34, FONT_TITLE_26,
                     incomingCall ? "Incoming Call" : "Now Playing", UI_TEXT);

  if (incomingCall) {
    c.fillRoundRectGrad(24, 108, 362, 104, 22, UI_AMBER_DARK, UI_GLASS_BOT, UI_AMBER);
    c.drawTextCentered(36, 122, 338, 22, FONT_MICRO_14, "INCOMING CALL", UI_AMBER);
    String caller = BandCanvas::truncateText(FONT_TITLE_26,
                                             incomingCallTitle.length() ? incomingCallTitle : String("Caller"), 324);
    c.drawTextCentered(36, 152, 338, 40, FONT_TITLE_26, caller.c_str(), UI_TEXT);

    c.fillCircleGrad(118.0f, 294.0f, 46.0f, UI_GREEN, UI_GREEN_DARK, UI_GREEN);
    c.drawTextCentered(72, 270, 92, 48, FONT_BODY_20, "Answer", UI_TEXT);
    c.fillCircleGrad(292.0f, 294.0f, 46.0f, UI_RED, UI_RED_DARK, UI_RED);
    c.drawTextCentered(246, 270, 92, 48, FONT_BODY_20, "Decline", UI_TEXT);
    return;
  }

  // Apple-Watch-style circular media transport
  c.fillCircleGrad(84.0f, 178.0f, 38.0f, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);
  drawPrevIcon(c, 84, 178, UI_SKY);

  c.fillCircleGrad(205.0f, 178.0f, 54.0f, UI_SKY, UI_SKY_BTN, UI_TEXT);
  drawPlayPauseIcon(c, 205, 178, UI_TEXT);

  c.fillCircleGrad(326.0f, 178.0f, 38.0f, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);
  drawNextIcon(c, 326, 178, UI_SKY);

  // Sleek Volume pills
  c.fillRoundRectGrad(24, 266, 174, 64, 20, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);
  c.drawTextCentered(24, 266, 174, 64, FONT_BODY_20, "Vol  -", UI_TEXT);

  c.fillRoundRectGrad(212, 266, 174, 64, 20, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);
  c.drawTextCentered(212, 266, 174, 64, FONT_BODY_20, "Vol  +", UI_TEXT);

  // Find iPhone / status frosted strip
  bool showFind = (bleBridgeReady && statusBanner.startsWith("FW "));
  c.fillRoundRectGrad(24, 348, 362, 56, 18,
                      showFind ? UI_SKY_DARK : UI_GLASS_TOP, UI_GLASS_BOT,
                      showFind ? UI_SKY : UI_GLASS_RIM);
  String bannerTxt = showFind ? String("Tap to Find My iPhone") : statusBanner;
  String sb = BandCanvas::truncateText(FONT_SMALL_16, bannerTxt, 332);
  c.drawTextCentered(24, 348, 362, 56, FONT_SMALL_16, sb.c_str(), showFind ? UI_SKY : UI_MUTED);
}

void drawPocketScene(BandCanvas &c) {
  c.fillVerticalGradient(0, 210, UI_AURA_TOP, UI_BG);
  c.drawTextCentered(24, 50, LCD_WIDTH - 48, 32, FONT_TITLE_26, "Pocket Cloud", UI_TEXT);

  // 2x3 Squircle App Launcher Grid with Vector Icons
  c.fillRoundRectGrad(24, 90, 174, 82, 22, UI_AMBER_DARK, UI_GLASS_BOT, UI_AMBER);
  drawLockIcon(c, 111, 120, UI_AMBER);
  c.drawTextCentered(24, 140, 174, 24, FONT_SMALL_16, "Lock All", UI_TEXT);

  c.fillRoundRectGrad(212, 90, 174, 82, 22, UI_SKY_DARK, UI_GLASS_BOT, UI_SKY);
  drawPlayPauseIcon(c, 299, 120, UI_SKY);
  c.drawTextCentered(212, 140, 174, 24, FONT_SMALL_16, "Media", UI_TEXT);

  c.fillRoundRectGrad(24, 182, 174, 82, 22, UI_GREEN_DARK, UI_GLASS_BOT, UI_GREEN);
  drawPollyIcon(c, 111.0f, 212.0f, UI_GREEN);
  c.drawTextCentered(24, 232, 174, 24, FONT_SMALL_16, "Ping Polly", UI_TEXT);

  c.fillRoundRectGrad(212, 182, 174, 82, 22, UI_PURPLE_DARK, UI_GLASS_BOT, UI_PURPLE);
#if WATCH_HAS_ZIGBEE
  drawZigbeeIcon(c, 299.0f, 212.0f, UI_PURPLE);
  c.drawTextCentered(212, 232, 174, 24, FONT_SMALL_16, "Zigbee", UI_TEXT);
#else
  drawOtaIcon(c, 299.0f, 212.0f, UI_PURPLE);
  c.drawTextCentered(212, 232, 174, 24, FONT_SMALL_16, "Hotspot OTA", UI_TEXT);
#endif

  c.fillRoundRectGrad(24, 274, 174, 82, 22, UI_TEAL_DARK, UI_GLASS_BOT, UI_TEAL);
  drawBatteryBigIcon(c, 111, 304, UI_TEAL);
  c.drawTextCentered(24, 324, 174, 24, FONT_SMALL_16, "Battery", UI_TEXT);

  c.fillRoundRectGrad(212, 274, 174, 82, 22, UI_INDIGO_DARK, UI_GLASS_BOT, UI_INDIGO);
  drawOtaIcon(c, 299.0f, 304.0f, UI_SKY);
  c.drawTextCentered(212, 324, 174, 24, FONT_SMALL_16, "Auto OTA", UI_TEXT);

  c.fillRoundRectGrad(24, 368, 362, 48, 16, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);
  String sb = BandCanvas::truncateText(FONT_SMALL_16, statusBanner, 332);
  c.drawTextCentered(32, 368, 346, 48, FONT_SMALL_16, sb.c_str(), UI_TEXT);
}

void drawNotifsScene(BandCanvas &c) {
  c.fillVerticalGradient(0, 180, UI_AURA_TOP, UI_BG);
  c.drawText(28, 52, FONT_TITLE_26, "Notifications", UI_TEXT);
  c.fillRoundRectGrad(298, 50, 88, 34, 17, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);
  c.drawTextCentered(298, 50, 88, 34, FONT_SMALL_16, "Clear", UI_TEXT);

  int drawn = 0;
  for (int i = 0; i < MAX_NOTIFS && drawn < 4; i++) {
    int idx = (notifHead + MAX_NOTIFS - 1 - i) % MAX_NOTIFS;
    if (!notifList[idx].valid) continue;
    int16_t y = 98 + drawn * 79;
    uint16_t barCol = (notifList[idx].source == "iOS") ? UI_SKY
                    : (notifList[idx].source == "Polly" ? UI_AMBER : UI_GREEN);

    c.fillRoundRectGrad(24, y, 362, 70, 18, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);
    c.fillCircle(44.0f, (float)(y + 35), 9.0f, barCol);

    String hdr = BandCanvas::truncateText(
        FONT_SMALL_16, notifList[idx].title, 260);
    String srcTag = BandCanvas::truncateText(FONT_MICRO_14, notifList[idx].source, 56);
    String body = BandCanvas::truncateText(FONT_SMALL_16, notifList[idx].body, 312);
    c.drawText(62, y + 14, FONT_SMALL_16, hdr.c_str(), UI_TEXT);
    int16_t sw = BandCanvas::measureText(FONT_MICRO_14, srcTag.c_str());
    c.drawText(374 - sw, y + 15, FONT_MICRO_14, srcTag.c_str(), barCol);
    c.drawText(62, y + 38, FONT_SMALL_16, body.c_str(), UI_MUTED);
    drawn++;
  }

  if (drawn == 0) {
    c.fillRoundRectGrad(48, 212, 314, 76, 22, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);
    c.drawTextCentered(48, 212, 314, 76, FONT_BODY_20, "All caught up", UI_MUTED);
  }
}

void renderScreen() {
  if (!screenAwake || otaRunning) return;
  if (radioMode == 1) {
    renderBanded(gfx, [](BandCanvas &c) { drawZigbeeScene(c); });
    return;
  }
  renderBanded(gfx, [](BandCanvas &c) {
    switch (currentScreen) {
      case SCREEN_WATCH:  drawWatchScene(c); break;
      case SCREEN_IPHONE: drawIphoneScene(c); break;
      case SCREEN_POCKET: drawPocketScene(c); break;
      case SCREEN_NOTIFS: drawNotifsScene(c); break;
      case SCREEN_POWER:  drawPowerScene(c); break;
    }
    drawStatusPill(c, 0, false, WiFi.status() == WL_CONNECTED, bleConnected,
                   ancsReady, mqtt.connected(), batteryPct, isCharging,
                   bleBridgeReady && bleBridgeNetOk);
    drawNavDock(c, currentScreen == SCREEN_POWER ? 0 : (int)currentScreen);
  });
}

// =============================================================================
// Touch Handling (matches exact geometry in watch_ui.h)
// =============================================================================
void handleTouch(int16_t tx, int16_t ty) {
  if (otaRunning) return;
  if (!screenAwake) {
    wakeScreen();
    return;
  }
  lastActivityMs = millis();

  // Status pill tap cycles brightness
  if (ty < 50) {
    cycleBrightness();
    return;
  }

  // Mode 1: Zigbee screen buttons
  if (radioMode == 1) {
#if WATCH_HAS_ZIGBEE
    if (ty >= 136 && ty <= 202) {
      if (zbSwitch && Zigbee.connected()) {
        zbSwitch->lightToggle();
        statusBanner = "Zigbee toggled";
      } else {
        statusBanner = "Not joined yet";
      }
      needsRedraw = true;
    } else if (ty >= 214 && ty <= 280) {
      triggerZigbeePairingReset();
    } else if (ty >= 292 && ty <= 358) {
      switchRadioMode(0);
    } else if (ty >= 370 && ty <= 424) {
      startAutoOta(false);
    }
#endif
    return;
  }

  // Floating navigation dock (x=56..354, y=430..502)
  if (ty >= 430) {
    int relX = constrain(tx - NAV_DOCK_X, 0, NAV_DOCK_W - 1);
    int tab = constrain((relX * 4) / NAV_DOCK_W, 0, 3);
    currentScreen = (ScreenMode)tab;
    needsRedraw = true;
    return;
  }

  if (currentScreen == SCREEN_WATCH) {
    if (tx < 142 && ty >= 195 && ty <= 316) {
      currentScreen = SCREEN_POWER;
      needsRedraw = true;
    } else if (ty >= 322 && ty <= 410) {
      currentScreen = (battPresent && (isCharging || vbusPresent)) ? SCREEN_POWER : SCREEN_NOTIFS;
      needsRedraw = true;
    }
  } else if (currentScreen == SCREEN_POWER) {
    if (tx < 205 && ty >= 348 && ty <= 416) {
      applyChargeCurrent((uint8_t)((chgCurIdx + 1) % 3));
      statusBanner = String("Chg rate ") + String(chargeCurrentMa(chgCurIdx)) + "mA";
      needsRedraw = true;
    }
  } else if (currentScreen == SCREEN_IPHONE) {
    if (incomingCall) {
      if (ty >= 240 && ty <= 345) sendAncsCallAction(tx < 205);
      return;
    }
    if (ty >= 120 && ty <= 236) {
      if (tx < 138) sendHidMediaKey(0x04);      // Prev circle
      else if (tx > 272) sendHidMediaKey(0x02); // Next circle
      else sendHidMediaKey(0x01);               // Play/Pause center circle
    } else if (ty >= 266 && ty <= 330) {
      sendHidMediaKey(tx < 205 ? 0x10 : 0x08);
    } else if (ty >= 348 && ty <= 408 && bleBridgeReady) {
      sendBleBridgeJson("{\"t\":\"find_phone\"}");
      statusBanner = "Ringing iPhone...";
      needsRedraw = true;
    }
  } else if (currentScreen == SCREEN_POCKET) {
    if (ty >= 90 && ty <= 172) {
      if (tx < 205) {
        publishAction("lock-all");
        pocketHttpAction("Lock", "POST", "/home-hub/api/z2m/lock-all", "{}");
      } else {
        publishAction("media-toggle");
        pocketHttpAction("Media", "POST", "/home-hub/api/media/control", "{\"action\":\"play_pause\"}");
      }
    } else if (ty >= 182 && ty <= 264) {
      if (tx < 205) {
        publishAction("ping-polly");
        statusBanner = "Pinged Polly!";
        needsRedraw = true;
      } else {
#if WATCH_HAS_ZIGBEE
        switchRadioMode(1);
#else
        startAutoOta(true);
#endif
      }
    } else if (ty >= 274 && ty <= 356) {
      if (tx < 205) {
        currentScreen = SCREEN_POWER;
        needsRedraw = true;
      } else {
        startAutoOta(false);
      }
    }
  } else if (currentScreen == SCREEN_NOTIFS) {
    if (tx >= 292 && ty >= 46 && ty <= 92) {
      clearNotifications();
    }
  }
}

// =============================================================================
// Setup & Main Loop
// =============================================================================
void setup() {
  Serial.begin(115200);
  bootMs = millis();
  lastActivityMs = bootMs;
  delay(200);
  Serial.println("\n=== PocketCloud Watch v" FW_VERSION " (" WATCH_MCU_NAME ") ===");

  pinMode(BTN_BOOT, INPUT_PULLUP);
  Wire.begin(IIC_SDA, IIC_SCL);
  loadConfig();
  scanI2C();

  initPMU();
  initRTC();
  initIMU();
  initTouch();

  if (!gfx->begin()) {
    Serial.println("CO5300 display init failed!");
  } else {
    currentBrightness = brightnessLevels[brightnessIdx];
    gfx->setBrightness(currentBrightness);
    gfx->fillScreen(UI_BG);
    Serial.println("CO5300 display ready");
  }

  // Mode 1: Pure Zigbee End Device (when not in OTA boot flow)
#if WATCH_HAS_ZIGBEE
  if (radioMode == 1 && otaState == 0) {
    Zigbee.setPrimaryChannelMask(ZB_TRANSCEIVER_ALL_CHANNELS_MASK);
    if (!Zigbee.role(ZIGBEE_END_DEVICE)) {
      Serial.println("Zigbee.role(ZIGBEE_END_DEVICE) failed!");
      statusBanner = "Zigbee role failed";
      renderScreen();
      return;
    }
    zbSwitch = new ZigbeeSwitch(10);
    zbSwitch->setManufacturerAndModel("PocketCloud", "AMOLED-206");
    Zigbee.addEndpoint(zbSwitch);
    statusBanner = "Scanning ch 11-26...";
    renderScreen();
    zbStarted = Zigbee.begin();
    lastZbConnected = Zigbee.connected();
    statusBanner = zbStarted ? (lastZbConnected ? "Joined Zigbee!" : "Scanning ch 11-26...") : "Zigbee begin failed";
    Serial.printf("Zigbee End Device started (EP 10): ok=%d connected=%d\n", zbStarted, lastZbConnected);
    renderScreen();
    return;
  }
#endif

  // Mode 0 or OTA flow: BLE starts first (PocketCloud-OTA when otaState == 2)
  initBLE(otaState == 2);

  if (otaState == 1 || otaState == 2) {
    runOtaBootStateMachine();
  }

  renderScreen();
}

void loop() {
  unsigned long now = millis();
  pollSerial();

  // Monitor live Zigbee join state transitions
#if WATCH_HAS_ZIGBEE
  if (radioMode == 1 && zbStarted) {
    bool nowConn = Zigbee.connected();
    if (nowConn != lastZbConnected) {
      lastZbConnected = nowConn;
      statusBanner = nowConn ? "Joined Zigbee!" : "Scanning ch 11-26...";
      needsRedraw = true;
      Serial.printf("Zigbee state changed: connected=%d\n", nowConn);
    }
  }
#endif

  // Confirm OTA slot valid after 10s of clean uptime
  if (!rollbackConfirmed && otaState == 0 && now - bootMs > 10000) {
    rollbackConfirmed = true;
    esp_ota_mark_app_valid_cancel_rollback();
    Serial.printf("OTA slot '%s' confirmed valid\n", currentOtaSlotName().c_str());
  }

  // BOOT button: short press cycles screen, 2s long press toggles Zigbee (C6) or opens Power (S3)
  bool btnDown = (digitalRead(BTN_BOOT) == LOW);
  if (btnDown && !bootBtnWasDown) {
    bootBtnWasDown = true;
    bootBtnDownMs = now;
    bootLongHandled = false;
  } else if (btnDown && bootBtnWasDown && !bootLongHandled && (now - bootBtnDownMs >= 2000)) {
    bootLongHandled = true;
#if WATCH_HAS_ZIGBEE
    switchRadioMode(radioMode == 1 ? 0 : 1);
#else
    currentScreen = (currentScreen == SCREEN_POWER) ? SCREEN_WATCH : SCREEN_POWER;
    lastActivityMs = now;
    wakeScreen();
    needsRedraw = true;
#endif
  } else if (!btnDown && bootBtnWasDown) {
    bootBtnWasDown = false;
    if (!bootLongHandled && now - lastBtnMs > 250) {
      lastBtnMs = now;
      if (!screenAwake) wakeScreen();
      else if (radioMode == 0) {
        currentScreen = (ScreenMode)(((int)currentScreen + 1) % 4);
        lastActivityMs = now;
        needsRedraw = true;
      }
    }
  }

  // AXP2101 PWR button + USB VBUS + Charge state IRQs
  if (pmuReady && pmu.getIrqStatus()) {
    if (pmu.isPekeyShortPressIrq()) {
      if (screenAwake) sleepScreen();
      else wakeScreen();
    }
    if (pmu.isVbusInsertIrq() || pmu.isBatChargeStartIrq()) {
      refreshPowerMetrics();
      wakeScreen();
      statusBanner = battPresent ? (String("Charging ") + String(batteryPct) + "%") : String("USB Connected");
      needsRedraw = true;
    }
    if (pmu.isBatChargeDoneIrq()) {
      refreshPowerMetrics();
      wakeScreen();
      statusBanner = "Battery Full!";
      needsRedraw = true;
    }
    if (pmu.isVbusRemoveIrq()) {
      refreshPowerMetrics();
      wakeScreen();
      statusBanner = "USB Unplugged";
      needsRedraw = true;
    }
    pmu.clearIrqStatus();
  }

  // Smooth horizontal swipe + tap gesture detector
  if (touchReady && (touchIrq || touchDownActive || (now - lastTouchMs > 18))) {
    touchIrq = false;
    int16_t tx = 0, ty = 0;
    if (readTouch(tx, ty)) {
      if (!touchDownActive) {
        touchDownActive = true;
        touchStartX = tx;
        touchStartY = ty;
      }
      touchLastX = tx;
      touchLastY = ty;
      touchLastSeenMs = now;
    } else if (touchDownActive && (now - touchLastSeenMs > 45)) {
      touchDownActive = false;
      if (now - lastTouchMs > 180) {
        lastTouchMs = now;
        int16_t dx = touchLastX - touchStartX;
        int16_t dy = touchLastY - touchStartY;
        if (radioMode == 0 && !otaRunning && abs(dx) >= 55 && abs(dx) > (int16_t)(abs(dy) * 1.3f)) {
          if (currentScreen == SCREEN_POWER) {
            currentScreen = SCREEN_WATCH;
          } else {
            int dir = (dx < 0) ? 1 : -1;
            currentScreen = (ScreenMode)(((int)currentScreen + dir + 4) % 4);
          }
          lastActivityMs = now;
          wakeScreen();
          needsRedraw = true;
        } else {
          handleTouch(touchStartX, touchStartY);
        }
      }
    }
  }

  // IMU polling (~50 Hz)
  if (now - lastImuMs >= 20) {
    lastImuMs = now;
    pollIMU();
  }

  // Mode 0 networking
  if (radioMode == 0 && otaState == 0) {
    if (!wifiStarted && now - bootMs > 4000) {
      wifiStarted = true;
      initWiFiAndMQTT();
    }

    if (wifiStarted && WiFi.status() == WL_CONNECTED && !ntpConfigured) {
      ntpConfigured = true;
      configTime(GMT_OFFSET_SEC, DAYLIGHT_OFFSET_SEC, NTP_SERVER);
      if (!mdnsStarted) {
        mdnsStarted = MDNS.begin("pocketcloud-watch");
        if (mdnsStarted) MDNS.addService("http", "tcp", 80);
        Serial.printf("mDNS pocketcloud-watch.local: %d\n", mdnsStarted);
      }
      startWebServer();
      Serial.printf("WiFi connected! IP=%s RSSI=%d\n",
                    WiFi.localIP().toString().c_str(), WiFi.RSSI());
      needsRedraw = true;
    }

    if (webStarted) web.handleClient();

    if (ntpConfigured && !timeValid) {
      struct tm t;
      if (getLocalTime(&t, 0) && t.tm_year >= 124) {
        timeValid = true;
        if (rtcReady) writeRtcFromTm(t);
        needsRedraw = true;
      }
    }

    if (wifiStarted && WiFi.status() == WL_CONNECTED && !mqtt.connected()) {
      if (now - lastMqttTry > 5000) {
        lastMqttTry = now;
        if (mqtt.connect(WATCH_ID)) {
          mqtt.subscribe("pocket-cloud/watch/" WATCH_ID "/notify");
          mqtt.subscribe("pocket-cloud/watch/" WATCH_ID "/cmd");
          publishWatchTelemetry();
          Serial.printf("MQTT connected to %s:%d\n", MQTT_HOST, MQTT_PORT);
          needsRedraw = true;
        }
      }
    }
    if (mqtt.connected()) mqtt.loop();

    if (ancsPendingSetup && bleConnected && bleEncrypted) {
      ancsPendingSetup = false;
      setupAncsAndTime();
    }
    if (ancsAttrPending && ancsReady) {
      ancsAttrPending = false;
      requestAncsAttributes();
    }
    if (bleBridgeReady || bridgeRxCount > 0) {
      processBridgeRxQueue();
    }
  }

  // Fast local power poll (5s while awake so live voltage/charge state updates smoothly)
  if (pmuReady && screenAwake && (now - lastPowerPollMs > 5000)) {
    lastPowerPollMs = now;
    int prevPct = batteryPct;
    bool prevChg = isCharging;
    bool prevVbus = vbusPresent;
    uint16_t prevMv = battMv;
    refreshPowerMetrics();
    if (batteryPct != prevPct || isCharging != prevChg || vbusPresent != prevVbus ||
        (currentScreen == SCREEN_POWER && abs((int)battMv - (int)prevMv) >= 15)) {
      needsRedraw = true;
    }
  }

  // Live 1-second clock tick on Watch Face
  if (screenAwake && radioMode == 0 && currentScreen == SCREEN_WATCH && !otaRunning && !touchDownActive) {
    struct tm tNow;
    if (getLocalTime(&tNow, 0) && tNow.tm_year >= 124 && tNow.tm_sec != lastDrawnSec) {
      lastDrawnSec = tNow.tm_sec;
      needsRedraw = true;
    }
  }

  // Periodic PMU & MQTT/BLE telemetry (30s)
  if (now - lastTelemetry > 30000) {
    lastTelemetry = now;
    if (pmuReady) {
      refreshPowerMetrics();
      if (battPresent && radioMode == 0 && pHid) {
        pHid->setBatteryLevel((uint8_t)constrain(batteryPct, 0, 100), bleConnected);
      }
    }
    if (radioMode == 0) {
      if (mqtt.connected()) {
        publishWatchTelemetry();
      } else if (bleBridgeReady) {
        sendBleTelemetry();
      }
    }
    if (screenAwake) needsRedraw = true;
  }

  if (needsRedraw || (screenAwake && now - lastUiUpdate > 30000)) {
    lastUiUpdate = now;
    needsRedraw = false;
    renderScreen();
  }
}
