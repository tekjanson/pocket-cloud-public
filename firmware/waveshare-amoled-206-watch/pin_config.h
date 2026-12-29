#pragma once

// Unified Waveshare AMOLED 2.06" Pin Configuration
// Supports both:
//   - ESP32-S3-Touch-AMOLED-2.06 (Dual-core 240MHz, 8MB OPI PSRAM, 32MB Flash, Wi-Fi+BLE)
//   - ESP32-C6-Touch-AMOLED-2.06 (Single-core RISC-V, 16MB Flash, Wi-Fi 6+BLE 5+Zigbee)
// Verified against waveshareteam/ESP32-{S3,C6}-Touch-AMOLED-2.06 official pin_config.h.

#define XPOWERS_CHIP_AXP2101

// Shared display dimensions & I2C device addresses
#define LCD_WIDTH    410
#define LCD_HEIGHT   502
#define TP_I2C_ADDR  0x38
#define PMIC_I2C_ADDR 0x34
#define IMU_I2C_ADDR 0x6B
#define RTC_I2C_ADDR 0x51

#if defined(CONFIG_IDF_TARGET_ESP32S3)
  #define WATCH_HAS_ZIGBEE 0
  #define WATCH_MCU_NAME   "ESP32-S3-Touch-AMOLED-2.06"

  // Display: CO5300 410x502 AMOLED (QSPI)
  #define LCD_SDIO0   4
  #define LCD_SDIO1   5
  #define LCD_SDIO2   6
  #define LCD_SDIO3   7
  #define LCD_SCLK    11
  #define LCD_CS      12
  #define LCD_RESET   8

  // Shared I2C Bus (Touch FT3168, PMU AXP2101, IMU QMI8658, RTC PCF85063, Audio)
  #define IIC_SDA     15
  #define IIC_SCL     14

  // Touch: FT3168
  #define TP_RESET    9
  #define TP_INT      38

  // Buttons (NOTE: NEVER touch GPIO 19/20 USB D-/D+ on ESP32-S3!)
  #define BTN_BOOT    0
#else
  #define WATCH_HAS_ZIGBEE 1
  #define WATCH_MCU_NAME   "ESP32-C6-Touch-AMOLED-2.06"

  // Display: CO5300 410x502 AMOLED (QSPI)
  // NOTE: NEVER touch GPIO 12 (USB D-) or GPIO 13 (USB D+) on ESP32-C6!
  #define LCD_SCLK    0
  #define LCD_SDIO0   1
  #define LCD_SDIO1   2
  #define LCD_SDIO2   3
  #define LCD_SDIO3   4
  #define LCD_CS      5
  #define LCD_RESET   11

  // Shared I2C Bus (Touch FT3168, PMU AXP2101, IMU QMI8658, RTC PCF85063, Audio)
  #define IIC_SDA     8
  #define IIC_SCL     7

  // Touch: FT3168
  #define TP_RESET    10
  #define TP_INT      15

  // IMU & Audio (C6)
  #define IMU_INT1    16
  #define IMU_INT2    17
  #define PA_CTRL     6
  #define I2S_MCLK    19
  #define I2S_BCLK    20
  #define I2S_DIN     21
  #define I2S_LRCK    22
  #define I2S_DOUT    23

  // Buttons
  #define BTN_BOOT    9
  #define BTN_PWR     18
#endif
