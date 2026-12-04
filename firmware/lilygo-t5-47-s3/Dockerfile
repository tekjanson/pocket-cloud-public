FROM pocketcloud-atom-echo-builder:latest

WORKDIR /src
COPY boards /src/boards
COPY partitions_ota_16mb.csv /src/partitions_ota_16mb.csv
COPY platformio.ini /src/platformio.ini
COPY src /src/src

RUN pio pkg install -e T5-ePaper-S3
