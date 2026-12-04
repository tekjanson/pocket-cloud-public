FROM python:3.11-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN pip3 install --no-cache-dir platformio esptool

WORKDIR /src
COPY platformio.ini /src/platformio.ini
COPY src /src/src

# Pre-warm PlatformIO toolchain and libraries
RUN pio pkg install -e m5stack-atom && pio run -e m5stack-atom
