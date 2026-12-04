HAL_ROOT ?= /opt/efr32-hal
BUILD_DIR ?= /src/build
OUT_NAME := pocketcloud-rf-mapper

CC := arm-none-eabi-gcc
OBJCOPY := arm-none-eabi-objcopy
OBJSIZE := arm-none-eabi-size

CFLAGS := -Os \
	-mthumb \
	-mcpu=cortex-m33 \
	-mfpu=fpv5-sp-d16 \
	-mfloat-abi=hard \
	-DTARGET_SONOFF_USB_DONGLE_PLUS_E=1 \
	-include "$(HAL_ROOT)/Sources/buildCfg.h" \
	-fdata-sections \
	-ffunction-sections \
	-fomit-frame-pointer \
	-fno-builtin \
	-std=c99 \
	-Wall \
	-Wextra \
	-Wno-unused-parameter \
	--specs=nano.specs

INCLUDES := \
	-I/src/src \
	-I$(HAL_ROOT)/Sources \
	-I$(HAL_ROOT)/Sources/Target/Sonoff_USB_Dongle_Plus_E \
	-I$(HAL_ROOT)/Sources/SnifferSharedComponents/802.15.4 \
	-I$(HAL_ROOT)/Sources/SnifferSharedComponents/Console \
	-I$(HAL_ROOT)/Sources/HAL \
	-I$(HAL_ROOT)/Sources/HAL/SiliconLabs \
	-I$(HAL_ROOT)/Sources/HAL/SiliconLabs/bootloaderInterface \
	-I$(HAL_ROOT)/Sources/HAL/SiliconLabs/EFR32MG21/Include \
	-I$(HAL_ROOT)/Sources/HAL/SiliconLabs/SDK/gecko_sdk_3.1.1/platform/emlib/inc \
	-I$(HAL_ROOT)/Sources/HAL/SiliconLabs/SDK/gecko_sdk_3.1.1/platform/radio/rail_lib/chip/efr32/efr32xg2x \
	-I$(HAL_ROOT)/Sources/HAL/SiliconLabs/SDK/gecko_sdk_3.1.1/platform/radio/rail_lib/common \
	-I$(HAL_ROOT)/Sources/HAL/SiliconLabs/SDK/gecko_sdk_3.1.1/platform/radio/rail_lib/protocol/ieee802154 \
	-I$(HAL_ROOT)/Sources/HAL/CMSIS/Include

LDFLAGS := \
	-mthumb \
	-mcpu=cortex-m33 \
	-mfpu=fpv5-sp-d16 \
	-mfloat-abi=hard \
	-Wl,-Map="$(BUILD_DIR)/$(OUT_NAME).map" \
	-Wl,--gc-sections \
	-nostartfiles \
	-nodefaultlibs \
	--specs=nano.specs \
	--specs=nosys.specs \
	-L"$(HAL_ROOT)/Sources/HAL/SiliconLabs/SDK/gecko_sdk_3.1.1/platform/radio/rail_lib/autogen/librail_release" \
	-l:librail_efr32xg21_gcc_release.a \
	-lgcc \
	-lc_nano \
	-lnosys \
	-T"$(HAL_ROOT)/Sources/Target/Sonoff_USB_Dongle_Plus_E/EFR32MG21A020F768IM32_for_bootloader.ld"

SRCS := \
	/src/src/main.c \
	/src/src/Hal_Console_115200.c \
	/src/src/mapper_radio.c \
	/src/src/mapper_proto.c \
	$(HAL_ROOT)/Sources/SnifferSharedComponents/Console/printf.c \
	$(HAL_ROOT)/Sources/HAL/SiliconLabs/SDK/gecko_sdk_3.1.1/platform/emlib/src/em_assert.c \
	$(HAL_ROOT)/Sources/HAL/SiliconLabs/SDK/gecko_sdk_3.1.1/platform/emlib/src/em_cmu.c \
	$(HAL_ROOT)/Sources/HAL/SiliconLabs/SDK/gecko_sdk_3.1.1/platform/emlib/src/em_core.c \
	$(HAL_ROOT)/Sources/HAL/SiliconLabs/SDK/gecko_sdk_3.1.1/platform/emlib/src/em_gpio.c \
	$(HAL_ROOT)/Sources/HAL/SiliconLabs/SDK/gecko_sdk_3.1.1/platform/emlib/src/em_system.c \
	$(HAL_ROOT)/Sources/HAL/SiliconLabs/SDK/gecko_sdk_3.1.1/platform/emlib/src/em_usart.c \
	$(HAL_ROOT)/Sources/HAL/SiliconLabs/EFR32MG21/Source/GCC/startup_efr32mg21.c \
	$(HAL_ROOT)/Sources/HAL/SiliconLabs/EFR32MG21/Source/system_efr32mg21.c \
	$(HAL_ROOT)/Sources/HAL/SiliconLabs/Hal_Clocks.c \
	$(HAL_ROOT)/Sources/Target/Sonoff_USB_Dongle_Plus_E/BSP_Sonoff_USB_Dongle_Plus_E.c

OBJS := $(addprefix $(BUILD_DIR)/obj/,$(addsuffix .o,$(basename $(notdir $(SRCS)))))

.PHONY: all clean

all: $(BUILD_DIR)/$(OUT_NAME).gbl

$(BUILD_DIR)/obj:
	mkdir -p $(BUILD_DIR)/obj

define compile_rule
$(BUILD_DIR)/obj/$(notdir $(basename $(1))).o: $(1) | $(BUILD_DIR)/obj
	$(CC) -c $(CFLAGS) $(INCLUDES) "$$<" -o "$$@"
endef

$(foreach s,$(SRCS),$(eval $(call compile_rule,$(s))))

$(BUILD_DIR)/$(OUT_NAME).elf: $(OBJS)
	$(CC) $(INCLUDES) -o "$@" $(OBJS) $(LDFLAGS)
	$(OBJCOPY) -I elf32-littlearm -O binary "$@" "$(BUILD_DIR)/$(OUT_NAME).bin"
	$(OBJCOPY) -I elf32-littlearm -O ihex "$@" "$(BUILD_DIR)/$(OUT_NAME).hex"
	$(OBJSIZE) -x "$@"

$(BUILD_DIR)/$(OUT_NAME).gbl: $(BUILD_DIR)/$(OUT_NAME).elf /src/make_gbl.py
	python3 /src/make_gbl.py "$(BUILD_DIR)/$(OUT_NAME).elf" "$@"

clean:
	rm -rf $(BUILD_DIR)
