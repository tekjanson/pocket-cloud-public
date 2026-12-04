#ifndef MAPPER_RADIO_H
#define MAPPER_RADIO_H

#include <stdbool.h>
#include <stdint.h>

#define MAPPER_DEFAULT_CHANNEL 11u
#define MAPPER_MAX_MPDU_LEN    127u

typedef struct {
  uint32_t tsUs;
  uint8_t channel;
  int8_t rssiDbm;
  uint8_t lqi;
  uint8_t len;
  uint8_t payload[MAPPER_MAX_MPDU_LEN];
} MapperRxFrame_t;

void MapperRadio_Init(uint8_t initialChannel);
bool MapperRadio_SetChannel(uint8_t channel);
uint8_t MapperRadio_GetChannel(void);
bool MapperRadio_SetTxPowerDbm(int8_t dbm);
int8_t MapperRadio_GetTxPowerDbm(void);
bool MapperRadio_GetNextFrame(MapperRxFrame_t *out);
bool MapperRadio_SendBeaconRequest(uint8_t channel, uint8_t *seqOut);
int16_t MapperRadio_MeasureEnergy(uint8_t channel);
void MapperRadio_ReadEui64(uint8_t out[8]);
uint32_t MapperRadio_GetRxTotal(void);
uint32_t MapperRadio_GetTxTotal(void);

#endif /* MAPPER_RADIO_H */
