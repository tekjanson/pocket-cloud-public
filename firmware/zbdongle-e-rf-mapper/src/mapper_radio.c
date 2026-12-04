#include "mapper_radio.h"
#include "BSP_Sonoff_USB_Dongle_Plus_E.h"
#include "em_device.h"
#include "rail.h"
#include "rail_ieee802154.h"
#include <string.h>

#define RX_QUEUE_LEN       16u
#define RADIO_TX_FIFO_SIZE 1024u

static void radioEventHandler(RAIL_Handle_t railHandle, RAIL_Events_t events);

static RAIL_Handle_t gRailHandle = NULL;
static RAIL_Config_t gRailCfg = {
    .eventsCallback = &radioEventHandler,
    .protocol = NULL,
    .scheduler = NULL,
};

static const RAIL_IEEE802154_Config_t gRail154Cfg = {
    .addresses = NULL,
    .ackConfig = {
        .enable = false,
        .ackTimeout = 672,
        .rxTransitions = {
            .success = RAIL_RF_STATE_RX,
            .error = RAIL_RF_STATE_RX,
        },
        .txTransitions = {
            .success = RAIL_RF_STATE_RX,
            .error = RAIL_RF_STATE_RX,
        },
    },
    .timings = {
        .idleToRx = 100,
        .idleToTx = 100,
        .rxToTx = 192,
        .txToRx = 192,
        .rxSearchTimeout = 0,
        .txToRxSearchTimeout = 0,
    },
    .framesMask = (RAIL_IEEE802154_ACCEPT_STANDARD_FRAMES | RAIL_IEEE802154_ACCEPT_ACK_FRAMES),
    .promiscuousMode = true,
    .isPanCoordinator = false,
    .defaultFramePendingInOutgoingAcks = false,
};

static uint8_t gTxFifo[RADIO_TX_FIFO_SIZE];
static uint8_t gActiveChannel = MAPPER_DEFAULT_CHANNEL;
static int8_t gTxPowerDbm = 14;
static uint8_t gTxSeq = 1;
static volatile uint32_t gRxTotal = 0;
static volatile uint32_t gTxTotal = 0;

static volatile RAIL_RxPacketHandle_t gRxRing[RX_QUEUE_LEN];
static volatile uint8_t gRxHead = 0;
static volatile uint8_t gRxTail = 0;

static void radioEventHandler(RAIL_Handle_t railHandle, RAIL_Events_t events) {
  if ((events & RAIL_EVENT_RX_PACKET_RECEIVED) != 0) {
    uint8_t next = (uint8_t)((gRxHead + 1u) % RX_QUEUE_LEN);
    if (next != gRxTail) {
      RAIL_RxPacketHandle_t h = RAIL_HoldRxPacket(railHandle);
      if (h != RAIL_RX_PACKET_HANDLE_INVALID) {
        gRxRing[gRxHead] = h;
        gRxHead = next;
        gRxTotal++;
      }
    }
  }
  if ((events & (RAIL_EVENT_RX_SYNC1_DETECT | RAIL_EVENT_RX_SYNC2_DETECT)) != 0) {
    BSP_SetLed();
  }
  if ((events & RAIL_EVENTS_RX_COMPLETION) != 0) {
    BSP_ClrLed();
  }
  if ((events & RAIL_EVENT_TX_PACKET_SENT) != 0) {
    gTxTotal++;
    BSP_ClrLed();
  }
  if ((events & (RAIL_EVENT_TX_CHANNEL_BUSY | RAIL_EVENT_TX_ABORTED | RAIL_EVENT_TX_BLOCKED | RAIL_EVENT_TX_UNDERFLOW)) != 0) {
    BSP_ClrLed();
  }
}

void HAL_Radio_Init(void) {
  for (uint8_t i = 0; i < RX_QUEUE_LEN; i++) {
    gRxRing[i] = RAIL_RX_PACKET_HANDLE_INVALID;
  }
  gRailHandle = RAIL_Init(&gRailCfg, NULL);
  RAIL_IEEE802154_Config2p4GHzRadio(gRailHandle);
  RAIL_IEEE802154_Init(gRailHandle, &gRail154Cfg);
}

void MapperRadio_Init(uint8_t initialChannel) {
  if (!gRailHandle) {
    HAL_Radio_Init();
  }
  if (initialChannel < 11u || initialChannel > 26u) {
    initialChannel = MAPPER_DEFAULT_CHANNEL;
  }
  gActiveChannel = initialChannel;

  RAIL_ConfigRxOptions(
      gRailHandle,
      RAIL_RX_OPTION_STORE_CRC,
      RAIL_RX_OPTION_STORE_CRC);

  RAIL_IEEE802154_SetPromiscuousMode(gRailHandle, true);
  RAIL_IEEE802154_AcceptFrames(
      gRailHandle,
      RAIL_IEEE802154_ACCEPT_STANDARD_FRAMES | RAIL_IEEE802154_ACCEPT_ACK_FRAMES);

  RAIL_ConfigEvents(
      gRailHandle,
      RAIL_EVENTS_ALL,
      RAIL_EVENT_TX_PACKET_SENT |
          RAIL_EVENT_TX_CHANNEL_BUSY |
          RAIL_EVENT_TX_ABORTED |
          RAIL_EVENT_TX_BLOCKED |
          RAIL_EVENTS_RX_COMPLETION |
          RAIL_EVENT_RX_SYNC1_DETECT |
          RAIL_EVENT_RX_SYNC2_DETECT);

  RAIL_AntennaConfig_t antCfg;
  memset(&antCfg, 0, sizeof(antCfg));
  antCfg.defaultPath = RAIL_ANTENNA_1;
  antCfg.ant1PinEn = true;
  RAIL_ConfigAntenna(gRailHandle, &antCfg);

  RAIL_TxPowerConfig_t txPwrCfg = {
      .mode = RAIL_TX_POWER_MODE_2P4_HP,
      .voltage = 3300,
      .rampTime = 10,
  };
  RAIL_ConfigTxPower(gRailHandle, &txPwrCfg);
  RAIL_SetTxPowerDbm(gRailHandle, (RAIL_TxPower_t)(gTxPowerDbm * 10));

  RAIL_SetTxFifo(gRailHandle, gTxFifo, 0, RADIO_TX_FIFO_SIZE);
  RAIL_StartRx(gRailHandle, gActiveChannel, NULL);
}

bool MapperRadio_SetChannel(uint8_t channel) {
  if (channel < 11u || channel > 26u) return false;
  RAIL_Status_t st = RAIL_StartRx(gRailHandle, channel, NULL);
  if (st == RAIL_STATUS_NO_ERROR) {
    gActiveChannel = channel;
    return true;
  }
  return false;
}

uint8_t MapperRadio_GetChannel(void) {
  return gActiveChannel;
}

bool MapperRadio_SetTxPowerDbm(int8_t dbm) {
  if (dbm < -10) dbm = -10;
  if (dbm > 20) dbm = 20;
  if (RAIL_SetTxPowerDbm(gRailHandle, (RAIL_TxPower_t)(dbm * 10)) == RAIL_STATUS_NO_ERROR) {
    gTxPowerDbm = dbm;
    return true;
  }
  return false;
}

int8_t MapperRadio_GetTxPowerDbm(void) {
  return gTxPowerDbm;
}

bool MapperRadio_GetNextFrame(MapperRxFrame_t *out) {
  if (!out || gRxHead == gRxTail) return false;

  RAIL_RxPacketHandle_t h = gRxRing[gRxTail];
  gRxRing[gRxTail] = RAIL_RX_PACKET_HANDLE_INVALID;
  gRxTail = (uint8_t)((gRxTail + 1u) % RX_QUEUE_LEN);
  if (h == RAIL_RX_PACKET_HANDLE_INVALID) return false;

  RAIL_RxPacketInfo_t info;
  RAIL_RxPacketDetails_t details;
  memset(&info, 0, sizeof(info));
  memset(&details, 0, sizeof(details));

  bool ok = false;
  RAIL_GetRxPacketInfo(gRailHandle, h, &info);
  RAIL_GetRxPacketDetails(gRailHandle, h, &details);

  /* Byte 0 appended by EFR32 IEEE 802.15.4 RX path is length prefix; last 2 bytes are CRC */
  if (info.packetBytes > 1u && info.packetBytes <= MAPPER_MAX_MPDU_LEN + 1u) {
    uint16_t len = (uint16_t)(info.packetBytes - 1u);
    RAIL_PeekRxPacket(gRailHandle, h, out->payload, len, 1u);
    out->len = (uint8_t)len;
    out->rssiDbm = details.rssi;
    out->lqi = details.lqi;
    out->channel = gActiveChannel;
    out->tsUs = details.timeReceived.packetTime;
    ok = true;
  }

  RAIL_ReleaseRxPacket(gRailHandle, h);
  return ok;
}

bool MapperRadio_SendBeaconRequest(uint8_t channel, uint8_t *seqOut) {
  if (channel < 11u || channel > 26u) channel = gActiveChannel;

  /* IEEE 802.15.4 Beacon Request MPDU (8 bytes + 2-byte HW FCS = PHR 10):
   * FCF=0x0803 (Cmd, DstAddr16), Seq, DstPAN=0xFFFF, DstAddr=0xFFFF, Cmd=0x07 */
  uint8_t seq = gTxSeq++;
  uint8_t frame[9];
  frame[0] = 10u; /* PHR: 8-byte MPDU + 2-byte FCS */
  frame[1] = 0x03u;
  frame[2] = 0x08u;
  frame[3] = seq;
  frame[4] = 0xFFu;
  frame[5] = 0xFFu;
  frame[6] = 0xFFu;
  frame[7] = 0xFFu;
  frame[8] = 0x07u;

  RAIL_WriteTxFifo(gRailHandle, frame, sizeof(frame), true);
  BSP_SetLed();

  static const RAIL_CsmaConfig_t csmaCfg = RAIL_CSMA_CONFIG_802_15_4_2003_2p4_GHz_OQPSK_CSMA;
  RAIL_Status_t st = RAIL_StartCcaCsmaTx(gRailHandle, channel, RAIL_TX_OPTIONS_DEFAULT, &csmaCfg, NULL);
  if (st != RAIL_STATUS_NO_ERROR) {
    st = RAIL_StartTx(gRailHandle, channel, RAIL_TX_OPTIONS_DEFAULT, NULL);
  }
  gActiveChannel = channel;
  if (seqOut) *seqOut = seq;
  return (st == RAIL_STATUS_NO_ERROR);
}

int16_t MapperRadio_MeasureEnergy(uint8_t channel) {
  if (channel < 11u || channel > 26u) return RAIL_RSSI_INVALID_DBM;
  uint8_t prevCh = gActiveChannel;
  if (RAIL_StartRx(gRailHandle, channel, NULL) != RAIL_STATUS_NO_ERROR) {
    return RAIL_RSSI_INVALID_DBM;
  }

  /* Brief settle (~1.5-2 ms) before reading live RSSI */
  uint32_t startUs = RAIL_GetTime();
  while ((uint32_t)(RAIL_GetTime() - startUs) < 2000u) {
  }

  int32_t sumQdbm = 0;
  int32_t count = 0;
  for (int i = 0; i < 8; i++) {
    int16_t q = RAIL_GetRssi(gRailHandle, true);
    if (q != RAIL_RSSI_INVALID) {
      sumQdbm += q;
      count++;
    }
  }

  RAIL_StartRx(gRailHandle, prevCh, NULL);
  if (count == 0) return RAIL_RSSI_INVALID_DBM;
  return (int16_t)(sumQdbm / (count * 4));
}

void MapperRadio_ReadEui64(uint8_t out[8]) {
  uint32_t h = DEVINFO->EUI64H;
  uint32_t l = DEVINFO->EUI64L;
  out[0] = (uint8_t)((h >> 24) & 0xFFu);
  out[1] = (uint8_t)((h >> 16) & 0xFFu);
  out[2] = (uint8_t)((h >> 8) & 0xFFu);
  out[3] = (uint8_t)(h & 0xFFu);
  out[4] = (uint8_t)((l >> 24) & 0xFFu);
  out[5] = (uint8_t)((l >> 16) & 0xFFu);
  out[6] = (uint8_t)((l >> 8) & 0xFFu);
  out[7] = (uint8_t)(l & 0xFFu);
}

uint32_t MapperRadio_GetRxTotal(void) {
  return gRxTotal;
}

uint32_t MapperRadio_GetTxTotal(void) {
  return gTxTotal;
}
