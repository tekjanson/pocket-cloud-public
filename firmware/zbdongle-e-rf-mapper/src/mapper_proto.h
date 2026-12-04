#ifndef MAPPER_PROTO_H
#define MAPPER_PROTO_H

#include "mapper_radio.h"

void MapperProto_EmitBoot(void);
void MapperProto_EmitRxFrame(const MapperRxFrame_t *frame);
void MapperProto_PollUart(void);

#endif /* MAPPER_PROTO_H */
