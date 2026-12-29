#!/usr/bin/env python3
"""Flash and provision an M5Stack ATOM Echo for the wired Drone Bridge."""

import argparse
import os
import subprocess
import sys
import time
import serial

DEFAULT_ESPTOOL = os.path.expanduser("~/.cluster/esp-flasher/venv/bin/esptool")


def read_nmcli_psk(ssid: str) -> str:
    res = subprocess.run(
        ["nmcli", "-s", "-g", "802-11-wireless-security.psk", "connection", "show", ssid],
        capture_output=True,
        text=True,
        check=False,
    )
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
    parser = argparse.ArgumentParser(description="Flash & provision ATOM Echo Drone Bridge")
    parser.add_argument("--port", required=True)
    parser.add_argument("--bin", default="", help="Optional factory .bin to flash at 0x0 first")
    parser.add_argument("--baud", type=int, default=115200)
    parser.add_argument("--ssid", default=os.environ.get("WIFI_SSID", ""))
    parser.add_argument("--pass", dest="psk", default="")
    parser.add_argument("--hostname", required=True)
    parser.add_argument("--uart-mode", choices=["grove", "header"], default="grove")
    parser.add_argument("--failback-sec", type=int, default=600)
    parser.add_argument("--esptool", default=DEFAULT_ESPTOOL)
    args = parser.parse_args()

    if not args.ssid:
        print("ERROR: --ssid or WIFI_SSID required", file=sys.stderr)
        return 1

    psk = args.psk or os.environ.get("WIFI_PSK", "") or read_nmcli_psk(args.ssid)
    if not psk:
        print(f"ERROR: Could not get PSK for '{args.ssid}'", file=sys.stderr)
        return 1

    if args.bin:
        cmd = [
            args.esptool,
            "--chip", "esp32",
            "--port", args.port,
            "--baud", str(args.baud),
            "--before", "default-reset",
            "--after", "hard-reset",
            "write-flash", "-z",
            "--flash-mode", "dio",
            "--flash-freq", "40m",
            "--flash-size", "4MB",
            "0x0", args.bin,
        ]
        print(f"[provision] Flashing {args.bin} -> {args.port}...")
        res = subprocess.run(cmd, check=False)
        if res.returncode != 0:
            return res.returncode
        time.sleep(0.6)

    ser = serial.Serial(args.port, 115200, timeout=0.1, dsrdtr=False, rtscts=False)
    try:
        ser.setDTR(False)
        ser.setRTS(False)
        ser.setRTS(True)
        time.sleep(0.12)
        ser.setRTS(False)

        boot_log = read_serial_for(ser, 4.5, stop_on="Type HELP")
        if boot_log.strip():
            print(boot_log.strip())

        print(send_cmd(ser, f"SET ssid={args.ssid}").strip())
        # Never echo Wi-Fi password
        ser.write(f"SET pass={psk}\n".encode("utf-8"))
        ser.flush()
        print(read_serial_for(ser, 0.4).strip())

        print(send_cmd(ser, f"SET hostname={args.hostname}").strip())
        print(send_cmd(ser, f"SET uart_mode={args.uart_mode}").strip())
        print(send_cmd(ser, f"SET failback_sec={args.failback_sec}").strip())
        print(send_cmd(ser, "REBOOT", wait_sec=0.35).strip())

        post_boot = read_serial_for(ser, 20.0, stop_on="[mdns]")
        if "[wifi] Connected" not in post_boot:
            post_boot += read_serial_for(ser, 5.0, stop_on="[mdns]")
        print(post_boot.strip())

        status = send_cmd(ser, "STATUS", wait_sec=0.8).strip()
        print(status)
    finally:
        ser.close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
