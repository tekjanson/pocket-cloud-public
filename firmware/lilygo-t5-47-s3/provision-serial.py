#!/usr/bin/env python3
"""Provision Wi-Fi, hostname, and cluster endpoints onto LILYGO T5 4.7 S3 over USB CDC Serial."""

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
        try:
            data = ser.read(512)
        except Exception:
            break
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


def open_serial_wait(port: str, baud: int, timeout_sec: float = 15.0) -> serial.Serial:
    deadline = time.time() + timeout_sec
    last_err = None
    while time.time() < deadline:
        if os.path.exists(port):
            try:
                ser = serial.Serial(port, baud, timeout=0.1, dsrdtr=False, rtscts=False)
                ser.setDTR(False)
                ser.setRTS(False)
                return ser
            except Exception as exc:
                last_err = exc
        time.sleep(0.25)
    raise RuntimeError(f"Timed out waiting for {port}: {last_err}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Provision LILYGO T5 4.7 S3 over USB CDC serial")
    parser.add_argument("--port", default="/dev/ttyACM1")
    parser.add_argument("--baud", type=int, default=115200)
    parser.add_argument("--ssid", default=os.environ.get("WIFI_SSID", ""))
    parser.add_argument("--pass", dest="psk", default="")
    parser.add_argument("--hostname", default="pocket-epaper")
    parser.add_argument("--mqtt-host", default=os.environ.get("MQTT_HOST", "pocket-cloud.local"))
    parser.add_argument("--mqtt-port", type=int, default=1883)
    parser.add_argument("--cad-url", default=os.environ.get("CAD_STATUS_URL", "http://pocket-cloud.local:3500/api/printer/status"))
    parser.add_argument("--agent-url", default=os.environ.get("AGENT_STATUS_URL", "http://pocket-cloud.local:8080/api/status"))
    args = parser.parse_args()

    if not args.ssid:
        print("ERROR: Wi-Fi SSID is required. Pass --ssid or set WIFI_SSID.", file=sys.stderr)
        return 1

    psk = args.psk or os.environ.get("WIFI_PSK", "") or read_nmcli_psk(args.ssid)
    if not psk:
        print(f"ERROR: Could not obtain Wi-Fi PSK for '{args.ssid}'. Pass --pass or WIFI_PSK.", file=sys.stderr)
        return 1

    ser = open_serial_wait(args.port, args.baud, timeout_sec=12.0)
    try:
        # Opening USB CDC on ESP32-S3 may trigger a reset; wait for setup() & CLI prompt
        boot_log = read_serial_for(ser, 16.0, stop_on="Type HELP")
        if boot_log.strip():
            print(boot_log.strip())

        # Ensure CLI is responsive before sending SET commands
        ready = False
        for _ in range(12):
            st = send_cmd(ser, "STATUS", wait_sec=0.6).strip()
            if "v=" in st:
                print(st)
                ready = True
                break
            time.sleep(0.5)
        if not ready:
            print("ERROR: Serial CLI did not respond to STATUS.", file=sys.stderr)
            return 1

        print(send_cmd(ser, f"SET ssid={args.ssid}", wait_sec=0.5).strip())

        # Never echo Wi-Fi password to stdout
        ser.write(f"SET pass={psk}\n".encode("utf-8"))
        ser.flush()
        print(read_serial_for(ser, 0.5).strip())

        print(send_cmd(ser, f"SET hostname={args.hostname}", wait_sec=0.5).strip())
        print(send_cmd(ser, f"SET mqtt_host={args.mqtt_host}", wait_sec=0.5).strip())
        print(send_cmd(ser, f"SET mqtt_port={args.mqtt_port}", wait_sec=0.5).strip())
        print(send_cmd(ser, f"SET cad_url={args.cad_url}", wait_sec=0.5).strip())
        print(send_cmd(ser, f"SET agent_url={args.agent_url}", wait_sec=0.5).strip())
        print(send_cmd(ser, "REBOOT", wait_sec=0.4).strip())
    finally:
        try:
            ser.close()
        except Exception:
            pass

    # ESP32-S3 native USB CDC re-enumerates on reboot
    time.sleep(3.0)
    ser = open_serial_wait(args.port, args.baud, timeout_sec=15.0)
    try:
        post_boot = read_serial_for(ser, 20.0, stop_on="[mqtt] Connected")
        if "[wifi] Connected!" not in post_boot:
            post_boot += read_serial_for(ser, 5.0, stop_on="[wifi] Connected!")
        if post_boot.strip():
            print(post_boot.strip())
        for _ in range(8):
            st = send_cmd(ser, "STATUS", wait_sec=0.8).strip()
            if "v=" in st:
                print(st)
                break
            time.sleep(0.5)
    finally:
        ser.close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
