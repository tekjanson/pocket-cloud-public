#include "Hal.h"
#include "BSP_Sonoff_USB_Dongle_Plus_E.h"
#include "mapper_proto.h"
#include "mapper_radio.h"

int main(void) {
  BSP_Init();
  MapperRadio_Init(MAPPER_DEFAULT_CHANNEL);
  MapperProto_EmitBoot();

  MapperRxFrame_t frame;
  while (1) {
    while (MapperRadio_GetNextFrame(&frame)) {
      MapperProto_EmitRxFrame(&frame);
    }
    MapperProto_PollUart();
  }
  return 0;
}
