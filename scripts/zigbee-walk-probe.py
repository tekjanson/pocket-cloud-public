#!/usr/bin/env python3
"""
Pocket Cloud USB Zigbee Walk Probe (Cross-platform Linux / macOS / Termux USB-OTG)

Supports:
  1. Custom `pocketcloud-rf-mapper` EFR32MG21 JSONL firmware (CH, BEACON, ED ALL, live Ch 11 RX frames)
  2. Stock ITead ZBDongle-E Router CLI fallback

Streams 802.15.4 signal telemetry into Home Hub `/api/bim/ingest` (or `/api/rf-map/usb-telemetry`).
"""

import argparse
import glob
import json
import re
import ssl
import subprocess
import sys
import time
import urllib.request

try:
    import serial  # type: ignore
except ImportError:
    serial = None


def auto_detect_port():
    for pattern in ("/dev/serial/by-id/*", "/dev/ttyACM*", "/dev/ttyUSB*", "/dev/cu.usb*"):
        matches = sorted(glob.glob(pattern))
        if matches:
            return matches[0]
    return None


def open_serial_stream(dev, baud=115200):
    if serial is not None:
        s = serial.Serial(dev, baudrate=baud, timeout=0.4, dsrdtr=False, rtscts=False)
        try:
            s.setDTR(False)
            s.setRTS(False)
        except Exception:
            pass
        return ("pyserial", s)

    subprocess.run(["stty", "-F", dev, str(baud), "raw", "-echo", "-hupcl"], check=True)
    f = open(dev, "r+b", buffering=0)
    return ("raw", f)


def write_serial_cmd(kind, handle, cmd):
    data = (cmd.strip() + "\r\n").encode("ascii")
    if kind == "pyserial":
        handle.write(data)
        handle.flush()
    else:
        handle.write(data)


def post_json(url, payload, insecure=False):
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=body, method="POST")
    req.add_header("Content-Type", "application/json")
    ctx = None
    if insecure and url.startswith("https://"):
        ctx = ssl._create_unverified_context()
    with urllib.request.urlopen(req, timeout=6, context=ctx) as resp:
        return json.loads(resp.read().decode("utf-8"))


def parse_legacy_line(line):
    m = re.search(r"LQI[:=]\s*(\d+).*?RSSI[:=]\s*(-?\d+)", line, re.I)
    if m:
        return {"lqi": int(m.group(1)), "rssiDbm": int(m.group(2))}
    m2 = re.search(r"RSSI[:=]\s*(-?\d+).*?LQI[:=]\s*(\d+)", line, re.I)
    if m2:
        return {"rssiDbm": int(m2.group(1)), "lqi": int(m2.group(2))}
    return None


def main():
    p = argparse.ArgumentParser(description="Pocket Cloud ZBDongle-E USB walk probe -> Home Hub BIM / RF Mapper")
    p.add_argument("--device", default=None, help="Serial device path (auto-detected if omitted)")
    p.add_argument("--url", default=os.environ.get("HOME_HUB_URL", "https://pocket-cloud.local:8443/home-hub"), help="Home Hub base URL")
    p.add_argument("--channel", type=int, default=11, help="802.15.4 channel (11-26)")
    p.add_argument("--interval", type=float, default=1.5, help="Upload interval in seconds")
    p.add_argument("--duration", type=float, default=0.0, help="Stop after N seconds (0 = continuous)")
    p.add_argument("--once", action="store_true", help="Capture ~3s burst (INFO + ED ALL + BEACON), upload once, and exit")
    p.add_argument("--x", type=float, default=560.0, help="Initial SVG X coordinate")
    p.add_argument("--y", type=float, default=260.0, help="Initial SVG Y coordinate")
    p.add_argument("--floor", type=int, default=1, help="Floor number")
    p.add_argument("--localize", action="store_true", help="Also call legacy /api/rf-map/usb-telemetry localization")
    p.add_argument("--insecure", action="store_true", help="Skip TLS verification for local self-signed CA")
    args = p.parse_args()

    if args.once and args.duration <= 0:
        args.duration = 3.2
        args.interval = 2.8

    dev = args.device or auto_detect_port()
    if not dev:
        print("No USB Zigbee serial device found (/dev/ttyACM* / /dev/ttyUSB*)", file=sys.stderr)
        return 1

    kind, handle = open_serial_stream(dev, 115200)
    print(f"[walk-probe] Connected {dev} ({kind}), streaming to {args.url} (ch={args.channel})")

    base_url = args.url.rstrip("/")
    bim_url = f"{base_url}/api/bim/ingest"
    rf_url = f"{base_url}/api/rf-map/usb-telemetry"

    firmware_info = {"fw": "unknown", "board": "zbdongle-e", "ch": args.channel}
    ed_spectrum = {}
    rx_frames = []
    nodes_by_src = {}
    last_push = time.time()
    last_poke = 0.0
    start_ts = time.time()

    try:
        for init_cmd in ("INFO", f"CH {args.channel}", "ED ALL", f"BEACON {args.channel} 1"):
            write_serial_cmd(kind, handle, init_cmd)
            time.sleep(0.15)
        last_poke = time.time()

        buf = b""
        while True:
            now = time.time()
            if args.duration > 0 and (now - start_ts) >= args.duration:
                break

            if now - last_poke >= 4.0 and not args.once:
                write_serial_cmd(kind, handle, f"BEACON {args.channel} 1")
                last_poke = now

            if kind == "pyserial":
                line_bytes = handle.readline()
                lines = [line_bytes] if line_bytes else []
            else:
                chunk = handle.read(256)
                lines = []
                if chunk:
                    buf += chunk
                    while b"\n" in buf:
                        ln, buf = buf.split(b"\n", 1)
                        lines.append(ln)

            for raw_line in lines:
                txt = raw_line.decode("utf-8", "replace").strip()
                if not txt:
                    continue
                if txt.startswith("{"):
                    try:
                        obj = json.loads(txt)
                    except Exception:
                        continue
                    t = obj.get("t")
                    if t in ("boot", "info"):
                        firmware_info.update({k: v for k, v in obj.items() if k != "t"})
                    elif t == "ed_all" and isinstance(obj.get("dbm"), dict):
                        ed_spectrum = obj["dbm"]
                    elif t == "ed" and obj.get("ch"):
                        ed_spectrum[str(obj["ch"])] = obj.get("dbm")
                    elif t == "rx":
                        rx_frames.append(obj)
                        src_key = obj.get("src") or obj.get("src_ieee")
                        if src_key:
                            nodes_by_src[src_key] = {
                                "key": f"{obj.get('pan', '')}:{src_key}",
                                "pan": obj.get("pan", ""),
                                "src": obj.get("src", ""),
                                "srcIeee": obj.get("src_ieee", ""),
                                "channel": obj.get("ch", args.channel),
                                "lastRssi": obj.get("rssi"),
                                "lastLqi": obj.get("lqi"),
                            }
                else:
                    legacy = parse_legacy_line(txt)
                    if legacy:
                        rx_frames.append({
                            "t": "rx",
                            "ch": args.channel,
                            "rssi": legacy.get("rssiDbm"),
                            "lqi": legacy.get("lqi"),
                            "ft": "legacy",
                        })

            if now - last_push >= args.interval:
                if rx_frames or ed_spectrum:
                    flush_payload(bim_url, rf_url, args, dev, firmware_info, ed_spectrum, rx_frames, nodes_by_src)
                    rx_frames = []
                last_push = now
            time.sleep(0.02)

        if rx_frames or ed_spectrum:
            flush_payload(bim_url, rf_url, args, dev, firmware_info, ed_spectrum, rx_frames, nodes_by_src)

    except KeyboardInterrupt:
        print("\n[walk-probe] Stopped.")
    finally:
        try:
            handle.close()
        except Exception:
            pass
    return 0


def flush_payload(bim_url, rf_url, args, dev, fw, ed_spectrum, rx_frames, nodes_by_src):
    bim_pkt = {
        "nodeId": "usb-walk-probe",
        "ts": int(time.time() * 1000),
        "pdr": {"floor": args.floor, "x": args.x, "y": args.y},
        "radio": {
            "connected": True,
            "firmware": fw.get("fw", "zbdongle-e"),
            "channel": fw.get("ch", args.channel),
            "edSpectrum": ed_spectrum,
            "nodes": list(nodes_by_src.values()),
        },
        "radioFrames": rx_frames[-80:],
        "edSpectrum": ed_spectrum,
    }
    try:
        res = post_json(bim_url, bim_pkt, insecure=args.insecure)
        names = [f.get("resolvedName") or f.get("src") for f in res.get("resolvedFrames", []) if f.get("resolvedName") or f.get("src")]
        uniq_names = list(dict.fromkeys(names))[:6]
        print(f"[walk-probe] BIM ingest ok: frames={len(rx_frames)} obsTotal={res.get('observationCount')} resolved={uniq_names}")
    except Exception as exc:
        print(f"[walk-probe] BIM push error: {exc}", file=sys.stderr)

    if args.localize and rx_frames:
        best = max(rx_frames, key=lambda r: r.get("rssi", -128))
        legacy_pkt = {
            "portLabel": f"{fw.get('fw', 'ZBDongle-E')} ({dev})",
            "channel": args.channel,
            "rssiDbm": best.get("rssi"),
            "lqi": best.get("lqi"),
            "localize": True,
        }
        try:
            post_json(rf_url, legacy_pkt, insecure=args.insecure)
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
