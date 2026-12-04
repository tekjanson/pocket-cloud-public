FROM pocketcloud-atom-echo-builder:latest

WORKDIR /src
COPY platformio.ini /src/platformio.ini
COPY src /src/src

RUN pio pkg install -e esp32cam
