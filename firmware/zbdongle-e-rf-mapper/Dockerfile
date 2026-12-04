FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    gcc-arm-none-eabi \
    binutils-arm-none-eabi \
    libnewlib-arm-none-eabi \
    make \
    git \
    ca-certificates \
    python3 \
    python3-pip \
 && rm -rf /var/lib/apt/lists/*

RUN pip3 install --no-cache-dir --break-system-packages pygbl intelhex

RUN git clone --depth 1 https://github.com/ErkSponge/Sniffer_802.15.4_SONOFF_USB_Dongle_Plus_E.git /opt/efr32-hal

WORKDIR /src
