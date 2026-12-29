#!/usr/bin/env python3
"""Control and probe the drone via the wired Dual ATOM Echo Bridge (pocket-drone-proxy)."""

import argparse
import json
import sys
import urllib.request


def req(host: str, path: str, body: dict | None = None, timeout: float = 20.0) -> dict:
    url = f"http://{host}{path}"
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json"} if data is not None else {}
    r = urllib.request.Request(url, data=data, headers=headers, method="POST" if data is not None else "GET")
    with urllib.request.urlopen(r, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def scout_cmd(host: str, payload: dict, timeout: float = 20.0) -> dict:
    return req(host, f"/scout/cmd?timeout_ms={int(timeout * 1000)}", payload, timeout=timeout + 2.0)


def main() -> int:
    p = argparse.ArgumentParser(description="ATOM Echo Drone Bridge CLI")
    p.add_argument("--host", default="pocket-drone-proxy.local")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("status")
    sub.add_parser("scan")
    j = sub.add_parser("join")
    j.add_argument("ssid")
    j.add_argument("--pass", dest="psk", default="")
    sub.add_parser("home")
    pr = sub.add_parser("probe")
    pr.add_argument("--ip", default="")

    us = sub.add_parser("udp-send")
    us.add_argument("ip")
    us.add_argument("port", type=int)
    us.add_argument("hex")
    us.add_argument("--local-port", type=int, default=0)
    us.add_argument("--listen-ms", type=int, default=400)

    sn = sub.add_parser("udp-sniff")
    sn.add_argument("local_port", type=int)
    sn.add_argument("--listen-ms", type=int, default=1500)

    tc = sub.add_parser("tcp")
    tc.add_argument("ip")
    tc.add_argument("port", type=int)
    tc.add_argument("--hex", default="")

    ss = sub.add_parser("stream-start")
    ss.add_argument("ip")
    ss.add_argument("port", type=int)
    ss.add_argument("hex")
    ss.add_argument("--hz", type=int, default=20)
    ss.add_argument("--neutral-hex", default="")
    ss.add_argument("--estop-hex", default="")
    ss.add_argument("--watchdog-ms", type=int, default=1500)

    fr = sub.add_parser("frame")
    fr.add_argument("hex")

    sub.add_parser("estop")
    sub.add_parser("stream-stop")

    args = p.parse_args()
    if args.cmd == "status":
        out = {"proxy": req(args.host, "/health"), "scout": req(args.host, "/scout/status")}
    elif args.cmd == "scan":
        out = scout_cmd(args.host, {"c": "wifi_scan"}, timeout=15.0)
    elif args.cmd == "join":
        out = scout_cmd(args.host, {"c": "wifi_join", "ssid": args.ssid, "pass": args.psk}, timeout=20.0)
    elif args.cmd == "home":
        out = scout_cmd(args.host, {"c": "wifi_home"}, timeout=20.0)
    elif args.cmd == "probe":
        out = scout_cmd(args.host, {"c": "net_probe", "ip": args.ip}, timeout=12.0)
    elif args.cmd == "udp-send":
        out = scout_cmd(
            args.host,
            {
                "c": "udp_send",
                "ip": args.ip,
                "port": args.port,
                "hex": args.hex,
                "local_port": args.local_port,
                "listen_ms": args.listen_ms,
            },
            timeout=10.0,
        )
    elif args.cmd == "udp-sniff":
        out = scout_cmd(
            args.host,
            {"c": "udp_sniff", "local_port": args.local_port, "listen_ms": args.listen_ms},
            timeout=10.0,
        )
    elif args.cmd == "tcp":
        out = scout_cmd(args.host, {"c": "tcp_exchange", "ip": args.ip, "port": args.port, "hex": args.hex}, timeout=8.0)
    elif args.cmd == "stream-start":
        out = scout_cmd(
            args.host,
            {
                "c": "drone_stream_start",
                "ip": args.ip,
                "port": args.port,
                "hex": args.hex,
                "hz": args.hz,
                "neutral_hex": args.neutral_hex,
                "estop_hex": args.estop_hex,
                "watchdog_ms": args.watchdog_ms,
            },
            timeout=8.0,
        )
    elif args.cmd == "frame":
        out = req(args.host, "/scout/frame?ack=1", {"c": "drone_frame", "hex": args.hex}, timeout=4.0)
    elif args.cmd == "estop":
        out = req(args.host, "/scout/estop", {}, timeout=5.0)
    elif args.cmd == "stream-stop":
        out = scout_cmd(args.host, {"c": "drone_stream_stop"}, timeout=5.0)
    else:
        return 1

    print(json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
