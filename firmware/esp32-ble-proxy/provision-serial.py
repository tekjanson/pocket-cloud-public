#!/usr/bin/env python3
"""Provision Wi-Fi, hostname, and MQTT settings onto ESP32 BLE Proxy over USB Serial."""

import argparse
import os
import subprocess
import sys
import time
import serial


def read_nmcli_psk(ssid: str) -> str:
    cmd = ["nmcli", "-s", "-g", "802-11-wireless-security.psk", "connection", "show", ssid]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        return ""
    lines = [ln.strip() for ln in res.stdout.splitlines() if ln.strip()]
    return lines[0] if lines else ""


def read_serial_for(ser: serial.Serial, seconds: float, stop_on: str = "") -> str:
    end = time.time() + seconds
    chunks = []
    while time.time() < end:
        data = ser.read(512)
        if data:
            txt = data.decode("utf-8", errors="replace")
            chunks.append(txt)
            if stop_on and stop_on in "".join(chunks):
                break
        else:
            time.sleep(0.03)
    return "".join(chunks)


def send_cmd(ser: serial.Serial, cmd: str, wait_sec: float = 0.35) -> str:
    ser.write((cmd + "\n").encode("utf-8"))
    ser.flush()
    return read_serial_for(ser, wait_sec)


def main() -> int:
    parser = argparse.ArgumentParser(description="Provision ESP32 BLE Proxy over serial")
    parser.add_argument("--port", default="/dev/ttyUSB0")
    parser.add_argument("--baud", type=int, default=115200)
    parser.add_argument("--ssid", default=os.environ.get("WIFI_SSID", ""))
    parser.add_argument("--pass", dest="psk", default="")
    parser.add_argument("--hostname", default="pocket-solar-proxy")
    parser.add_argument("--mqtt-host", default=os.environ.get("MQTT_HOST", "pocket-cloud.local"))
    parser.add_argument("--mqtt-port", type=int, default=1883)
    args = parser.parse_args()

    if not args.ssid:
        print("ERROR: Wi-Fi SSID is required. Pass --ssid or set WIFI_SSID.", file=sys.stderr)
        return 1

    psk = args.psk or os.environ.get("WIFI_PSK", "") or read_nmcli_psk(args.ssid)
    if not psk:
        print(f"ERROR: Could not obtain Wi-Fi PSK for '{args.ssid}'. Pass --pass or WIFI_PSK.", file=sys.stderr)
        return 1

    ser = serial.Serial(args.port, args.baud, timeout=0.1, dsrdtr=False, rtscts=False)
    try:
        ser.setDTR(False)
        ser.setRTS(False)
        # Cleanly reset ESP32 via RTS pulse without asserting IO0
        ser.setRTS(True)
        time.sleep(0.12)
        ser.setRTS(False)

        boot_log = read_serial_for(ser, 4.0, stop_on="Type HELP")
        if boot_log.strip():
            print(boot_log.strip())

        print(send_cmd(ser, f"SET ssid={args.ssid}").strip())
        # Never echo Wi-Fi password to stdout
        ser.write(f"SET pass={psk}\n".encode("utf-8"))
        ser.flush()
        pass_ack = read_serial_for(ser, 0.4).strip()
        print(pass_ack)

        print(send_cmd(ser, f"SET hostname={args.hostname}").strip())
        print(send_cmd(ser, f"SET mqtt_host={args.mqtt_host}").strip())
        print(send_cmd(ser, f"SET mqtt_port={args.mqtt_port}").strip())
        print(send_cmd(ser, "REBOOT", wait_sec=0.3).strip())

        # Watch boot until Wi-Fi connects
        post_boot = read_serial_for(ser, 18.0, stop_on="[mqtt] Connected")
        if "[wifi] Connected!" not in post_boot:
            post_boot += read_serial_for(ser, 6.0, stop_on="[wifi] Connected!")
        print(post_boot.strip())

        status_resp = send_cmd(ser, "STATUS", wait_sec=0.8).strip()
        print(status_resp)
    finally:
        ser.close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
