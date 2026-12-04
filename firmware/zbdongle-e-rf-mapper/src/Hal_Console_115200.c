#include "Hal.h"
#include "BSP_Sonoff_USB_Dongle_Plus_E.h"
#include "em_cmu.h"
#include "em_gpio.h"
#include "em_usart.h"
#include <stddef.h>
#include <stdint.h>

#define RX_BUF_SIZE 256u

static volatile uint8_t rxBuf[RX_BUF_SIZE];
static volatile uint16_t rxHead = 0;
static volatile uint16_t rxTail = 0;

void HAL_Console_Init(void) {
  USART_TypeDef *console_usart = HAL_CONSOLE_USART;
  IRQn_Type irq = USART0_RX_IRQn;

  const USART_InitAsync_TypeDef init = {
      .enable = usartDisable,
      .refFreq = 0,
      .baudrate = 115200,
      .oversampling = usartOVS16,
      .databits = usartDatabits8,
      .parity = usartNoParity,
      .stopbits = usartStopbits1,
#if !defined(_EFM32_GECKO_FAMILY)
      .mvdis = false,
      .prsRxEnable = false,
      .prsRxCh = 0,
#endif
      .autoCsEnable = false,
#if (_SILICON_LABS_32B_SERIES > 0)
      .autoCsHold = 0,
      .autoCsSetup = 0,
      .hwFlowControl = usartHwFlowControlNone,
#endif
  };

  CMU_ClockEnable(HAL_CONSOLE_USART_CLOCK, true);
  USART_InitAsync(console_usart, &init);

  GPIO_PinModeSet(HAL_CONSOLE_USART_TX_PORT, HAL_CONSOLE_USART_TX_PIN, gpioModePushPull, 1);
  GPIO_PinModeSet(HAL_CONSOLE_USART_RX_PORT, HAL_CONSOLE_USART_RX_PIN, gpioModeInputPull, 1);

  console_usart->CMD = USART_CMD_RXEN;
  while (!(console_usart->STATUS & USART_STATUS_RXENS)) {
  }
  GPIO->USARTROUTE[HAL_CONSOLE_USART_ID].RXROUTE =
      (HAL_CONSOLE_USART_RX_PORT << _GPIO_USART_RXROUTE_PORT_SHIFT) |
      (HAL_CONSOLE_USART_RX_PIN << _GPIO_USART_RXROUTE_PIN_SHIFT);
  GPIO->USARTROUTE_SET[HAL_CONSOLE_USART_ID].ROUTEEN = GPIO_USART_ROUTEEN_RXPEN;

  console_usart->CMD = USART_CMD_TXEN;
  while (!(console_usart->STATUS & USART_STATUS_TXENS)) {
  }
  GPIO->USARTROUTE[HAL_CONSOLE_USART_ID].TXROUTE =
      (HAL_CONSOLE_USART_TX_PORT << _GPIO_USART_TXROUTE_PORT_SHIFT) |
      (HAL_CONSOLE_USART_TX_PIN << _GPIO_USART_TXROUTE_PIN_SHIFT);
  GPIO->USARTROUTE_SET[HAL_CONSOLE_USART_ID].ROUTEEN = GPIO_USART_ROUTEEN_TXPEN;

  NVIC_DisableIRQ(irq);
  NVIC_ClearPendingIRQ(irq);
  NVIC_SetPriority(irq, 6);
  NVIC_EnableIRQ(irq);

  console_usart->IF_CLR = USART_IF_RXDATAV | USART_IF_RXOF;
  console_usart->IEN_SET = USART_IEN_RXDATAV;
}

void HAL_Console_Tx_Byte(uint8_t byte) {
  USART_TypeDef *console_usart = HAL_CONSOLE_USART;
  while ((console_usart->STATUS & USART_STATUS_TXBL) != USART_STATUS_TXBL) {
  }
  console_usart->TXDATA = byte;
}

void HAL_Console_WriteStr(const char *s) {
  if (!s) return;
  while (*s) {
    HAL_Console_Tx_Byte((uint8_t)*s++);
  }
}

bool HAL_Console_ReadByte(uint8_t *out) {
  if (rxHead == rxTail) return false;
  uint16_t tail = rxTail;
  *out = rxBuf[tail];
  rxTail = (uint16_t)((tail + 1u) % RX_BUF_SIZE);
  return true;
}

void _putchar(char character) {
  HAL_Console_Tx_Byte((uint8_t)character);
}

void USART0_RX_IRQHandler(void) {
  USART_TypeDef *u = HAL_CONSOLE_USART;
  while (u->STATUS & USART_STATUS_RXDATAV) {
    uint8_t b = (uint8_t)(u->RXDATA & 0xFFu);
    uint16_t next = (uint16_t)((rxHead + 1u) % RX_BUF_SIZE);
    if (next != rxTail) {
      rxBuf[rxHead] = b;
      rxHead = next;
    }
  }
  u->IF_CLR = USART_IF_RXOF;
}
