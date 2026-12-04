#include "mapper_proto.h"
#include "printf.h"
#include "em_device.h"
#include "rail.h"
#include <ctype.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern bool HAL_Console_ReadByte(uint8_t *out);

static char gCmdBuf[96];
static uint8_t gCmdLen = 0;
static bool gIncludeRawHex = false;
static bool gPanFilterEnabled = false;
static uint16_t gPanFilterVal = 0;

static void formatEuiHex(const uint8_t eui[8], char out[19]) {
  static const char hex[] = "0123456789abcdef";
  out[0] = '0';
  out[1] = 'x';
  for (int i = 0; i < 8; i++) {
    out[2 + i * 2] = hex[(eui[i] >> 4) & 0x0F];
    out[3 + i * 2] = hex[eui[i] & 0x0F];
  }
  out[18] = '\0';
}

static void formatBytesHex(const uint8_t *buf, uint8_t len, char *out, size_t maxOut) {
  static const char hex[] = "0123456789abcdef";
  size_t pos = 0;
  for (uint8_t i = 0; i < len && pos + 3 < maxOut; i++) {
    out[pos++] = hex[(buf[i] >> 4) & 0x0F];
    out[pos++] = hex[buf[i] & 0x0F];
  }
  out[pos] = '\0';
}

static const char *frameTypeStr(uint8_t ft) {
  switch (ft) {
    case 0: return "beacon";
    case 1: return "data";
    case 2: return "ack";
    case 3: return "cmd";
    default: return "other";
  }
}

void MapperProto_EmitBoot(void) {
  uint8_t eui[8];
  char euiStr[19];
  MapperRadio_ReadEui64(eui);
  formatEuiHex(eui, euiStr);
  printf(
      "{\"t\":\"boot\",\"fw\":\"pocketcloud-rf-mapper\",\"ver\":\"1.0.0\","
      "\"board\":\"zbdongle-e\",\"ch\":%u,\"txpwr\":%d,\"eui64\":\"%s\"}\r\n",
      (unsigned)MapperRadio_GetChannel(),
      (int)MapperRadio_GetTxPowerDbm(),
      euiStr);
}

static void emitInfo(void) {
  uint8_t eui[8];
  char euiStr[19];
  MapperRadio_ReadEui64(eui);
  formatEuiHex(eui, euiStr);
  printf(
      "{\"t\":\"info\",\"fw\":\"pocketcloud-rf-mapper\",\"ver\":\"1.0.0\","
      "\"board\":\"zbdongle-e\",\"ch\":%u,\"txpwr\":%d,\"filterPan\":%u,"
      "\"raw\":%u,\"rxTotal\":%lu,\"txTotal\":%lu,\"eui64\":\"%s\"}\r\n",
      (unsigned)MapperRadio_GetChannel(),
      (int)MapperRadio_GetTxPowerDbm(),
      (unsigned)(gPanFilterEnabled ? gPanFilterVal : 0u),
      (unsigned)(gIncludeRawHex ? 1u : 0u),
      (unsigned long)MapperRadio_GetRxTotal(),
      (unsigned long)MapperRadio_GetTxTotal(),
      euiStr);
}

void MapperProto_EmitRxFrame(const MapperRxFrame_t *f) {
  if (!f || f->len < 3u) return;

  const uint8_t *p = f->payload;
  uint8_t len = f->len;
  uint16_t fcf = (uint16_t)p[0] | ((uint16_t)p[1] << 8);
  uint8_t ft = (uint8_t)(fcf & 0x07u);
  bool panComp = ((fcf >> 6) & 0x01u) != 0;
  uint8_t dstMode = (uint8_t)((fcf >> 10) & 0x03u);
  uint8_t srcMode = (uint8_t)((fcf >> 14) & 0x03u);
  uint8_t seq = p[2];
  uint8_t idx = 3u;

  bool hasPan = false;
  uint16_t panId = 0;
  bool hasDst16 = false;
  uint16_t dst16 = 0;
  bool hasSrc16 = false;
  uint16_t src16 = 0;
  bool hasSrc64 = false;
  uint8_t src64[8];
  memset(src64, 0, sizeof(src64));

  if (dstMode == 2u && (uint16_t)(idx + 4u) <= len) {
    panId = (uint16_t)p[idx] | ((uint16_t)p[idx + 1u] << 8);
    hasPan = true;
    dst16 = (uint16_t)p[idx + 2u] | ((uint16_t)p[idx + 3u] << 8);
    hasDst16 = true;
    idx = (uint8_t)(idx + 4u);
  } else if (dstMode == 3u && (uint16_t)(idx + 10u) <= len) {
    panId = (uint16_t)p[idx] | ((uint16_t)p[idx + 1u] << 8);
    hasPan = true;
    idx = (uint8_t)(idx + 10u);
  }

  if (srcMode != 0u) {
    if (!panComp && (dstMode == 0u || !hasPan) && (uint16_t)(idx + 2u) <= len) {
      panId = (uint16_t)p[idx] | ((uint16_t)p[idx + 1u] << 8);
      hasPan = true;
      idx = (uint8_t)(idx + 2u);
    } else if (!panComp && dstMode != 0u && (uint16_t)(idx + 2u) <= len) {
      /* Read src PAN if distinct */
      panId = (uint16_t)p[idx] | ((uint16_t)p[idx + 1u] << 8);
      hasPan = true;
      idx = (uint8_t)(idx + 2u);
    }

    if (srcMode == 2u && (uint16_t)(idx + 2u) <= len) {
      src16 = (uint16_t)p[idx] | ((uint16_t)p[idx + 1u] << 8);
      hasSrc16 = true;
    } else if (srcMode == 3u && (uint16_t)(idx + 8u) <= len) {
      /* IEEE EUI-64 is transmitted LSB first on wire */
      for (int i = 0; i < 8; i++) {
        src64[i] = p[idx + 7 - i];
      }
      hasSrc64 = true;
    }
  }

  if (gPanFilterEnabled) {
    if (!hasPan || panId != gPanFilterVal) return;
  }

  printf(
      "{\"t\":\"rx\",\"ts\":%lu,\"ch\":%u,\"rssi\":%d,\"lqi\":%u,"
      "\"len\":%u,\"ft\":\"%s\",\"seq\":%u",
      (unsigned long)f->tsUs,
      (unsigned)f->channel,
      (int)f->rssiDbm,
      (unsigned)f->lqi,
      (unsigned)f->len,
      frameTypeStr(ft),
      (unsigned)seq);

  if (hasPan) {
    printf(",\"pan\":\"0x%04x\"", (unsigned)panId);
  }
  if (hasSrc16) {
    printf(",\"src\":\"0x%04x\"", (unsigned)src16);
  }
  if (hasSrc64) {
    char ieee[19];
    formatEuiHex(src64, ieee);
    printf(",\"src_ieee\":\"%s\"", ieee);
  }
  if (hasDst16) {
    printf(",\"dst\":\"0x%04x\"", (unsigned)dst16);
  }
  if (gIncludeRawHex) {
    char hexBuf[260];
    formatBytesHex(f->payload, f->len, hexBuf, sizeof(hexBuf));
    printf(",\"hex\":\"%s\"", hexBuf);
  }
  printf("}\r\n");
}

static bool streqCi(const char *a, const char *b) {
  if (!a || !b) return false;
  while (*a && *b) {
    if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return false;
    a++;
    b++;
  }
  return *a == '\0' && *b == '\0';
}

static void handleEdAll(void) {
  printf("{\"t\":\"ed_all\",\"dbm\":{");
  for (uint8_t ch = 11u; ch <= 26u; ch++) {
    int16_t dbm = MapperRadio_MeasureEnergy(ch);
    printf("%s\"%u\":%d", (ch > 11u ? "," : ""), (unsigned)ch, (int)dbm);
  }
  printf("}}\r\n");
}

static void executeLine(char *line) {
  while (*line == ' ' || *line == '\t') line++;
  size_t n = strlen(line);
  while (n > 0 && (line[n - 1] == ' ' || line[n - 1] == '\t' || line[n - 1] == '\r' || line[n - 1] == '\n')) {
    line[--n] = '\0';
  }
  if (n == 0) return;

  char *tok = strtok(line, " \t");
  if (!tok) return;
  for (char *c = tok; *c; c++) {
    *c = (char)toupper((unsigned char)*c);
  }

  if (strcmp(tok, "INFO") == 0) {
    emitInfo();
  } else if (strcmp(tok, "PING") == 0) {
    printf("{\"t\":\"pong\",\"ch\":%u,\"ts\":%lu}\r\n",
           (unsigned)MapperRadio_GetChannel(),
           (unsigned long)RAIL_GetTime());
  } else if (strcmp(tok, "CH") == 0) {
    char *arg = strtok(NULL, " \t");
    int ch = arg ? atoi(arg) : (int)MapperRadio_GetChannel();
    bool ok = (ch >= 11 && ch <= 26) && MapperRadio_SetChannel((uint8_t)ch);
    printf("{\"t\":\"ch\",\"ok\":%s,\"ch\":%u}\r\n",
           ok ? "true" : "false",
           (unsigned)MapperRadio_GetChannel());
  } else if (strcmp(tok, "BEACON") == 0) {
    char *arg1 = strtok(NULL, " \t");
    char *arg2 = strtok(NULL, " \t");
    int ch = arg1 ? atoi(arg1) : (int)MapperRadio_GetChannel();
    int count = arg2 ? atoi(arg2) : 1;
    if (ch < 11 || ch > 26) ch = (int)MapperRadio_GetChannel();
    if (count < 1) count = 1;
    if (count > 5) count = 5;
    for (int i = 0; i < count; i++) {
      uint8_t seq = 0;
      bool ok = MapperRadio_SendBeaconRequest((uint8_t)ch, &seq);
      printf("{\"t\":\"tx\",\"kind\":\"beacon_req\",\"ch\":%d,\"seq\":%u,\"ok\":%s}\r\n",
             ch, (unsigned)seq, ok ? "true" : "false");
      if (i + 1 < count) {
        uint32_t t0 = RAIL_GetTime();
        while ((uint32_t)(RAIL_GetTime() - t0) < 25000u) {
        }
      }
    }
  } else if (strcmp(tok, "ED") == 0) {
    char *arg = strtok(NULL, " \t");
    if (arg && (toupper((unsigned char)arg[0]) == 'A')) {
      handleEdAll();
    } else {
      int ch = arg ? atoi(arg) : (int)MapperRadio_GetChannel();
      int16_t dbm = MapperRadio_MeasureEnergy((uint8_t)ch);
      printf("{\"t\":\"ed\",\"ch\":%d,\"dbm\":%d}\r\n", ch, (int)dbm);
    }
  } else if (strcmp(tok, "SWEEP") == 0) {
    handleEdAll();
  } else if (strcmp(tok, "FILTER") == 0) {
    char *arg = strtok(NULL, " \t");
    if (!arg || strcmp(arg, "0") == 0 || streqCi(arg, "NONE") || streqCi(arg, "OFF")) {
      gPanFilterEnabled = false;
      gPanFilterVal = 0;
    } else {
      gPanFilterVal = (uint16_t)strtoul(arg, NULL, 16);
      gPanFilterEnabled = (gPanFilterVal != 0);
    }
    printf("{\"t\":\"filter\",\"enabled\":%s,\"pan\":\"0x%04x\"}\r\n",
           gPanFilterEnabled ? "true" : "false",
           (unsigned)gPanFilterVal);
  } else if (strcmp(tok, "RAW") == 0) {
    char *arg = strtok(NULL, " \t");
    gIncludeRawHex = arg ? (atoi(arg) != 0) : false;
    printf("{\"t\":\"raw\",\"enabled\":%s}\r\n", gIncludeRawHex ? "true" : "false");
  } else if (strcmp(tok, "TXPWR") == 0) {
    char *arg = strtok(NULL, " \t");
    int pwr = arg ? atoi(arg) : (int)MapperRadio_GetTxPowerDbm();
    bool ok = MapperRadio_SetTxPowerDbm((int8_t)pwr);
    printf("{\"t\":\"txpwr\",\"ok\":%s,\"dbm\":%d}\r\n",
           ok ? "true" : "false",
           (int)MapperRadio_GetTxPowerDbm());
  } else if (strcmp(tok, "RESET") == 0) {
    printf("{\"t\":\"reset\",\"ok\":true}\r\n");
    uint32_t t0 = RAIL_GetTime();
    while ((uint32_t)(RAIL_GetTime() - t0) < 10000u) {
    }
    NVIC_SystemReset();
  } else {
    printf("{\"t\":\"err\",\"msg\":\"unknown cmd\"}\r\n");
  }
}

void MapperProto_PollUart(void) {
  uint8_t b = 0;
  while (HAL_Console_ReadByte(&b)) {
    if (b == '\r' || b == '\n') {
      if (gCmdLen > 0) {
        gCmdBuf[gCmdLen] = '\0';
        executeLine(gCmdBuf);
        gCmdLen = 0;
      }
    } else if (b >= 0x20u && b < 0x7Fu) {
      if (gCmdLen + 1u < sizeof(gCmdBuf)) {
        gCmdBuf[gCmdLen++] = (char)b;
      } else {
        gCmdLen = 0;
      }
    }
  }
}
