#!/usr/bin/env python3
"""Zero-dependency HTTP BLE proxy & HIL probe CLI for ESP32-CAM BLE Proxy."""

import argparse
import base64
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib

SCOUT_SVC = "a7c45c00-6e8a-4d2c-9f1b-0000c1057e01"
SCOUT_RX = "a7c45c01-6e8a-4d2c-9f1b-0000c1057e01"
SCOUT_TX = "a7c45c02-6e8a-4d2c-9f1b-0000c1057e01"
DEFAULT_SCOUT_MAC = os.environ.get("ESP_BLE_SCOUT_MAC", "")


def http_req(base_url: str, path: str, method: str = "GET", payload: dict | None = None, timeout: int = 35):
    url = base_url.rstrip("/") + path
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            ct = resp.headers.get("Content-Type", "")
            if "application/json" in ct:
                return resp.status, json.loads(raw.decode("utf-8"))
            return resp.status, raw
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        try:
            return e.code, json.loads(body)
        except Exception:
            return e.code, {"ok": False, "error": body or str(e)}
    except (TimeoutError, urllib.error.URLError, OSError) as e:
        return 599, {"ok": False, "error": str(e)}


def http_upload_multipart(
    base_url: str,
    path: str,
    field_name: str,
    filename: str,
    file_bytes: bytes,
    timeout: int = 180,
):
    url = base_url.rstrip("/") + path
    boundary = f"----PocketBleBoundary{int(time.time() * 1000)}"
    preamble = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'
        f"Content-Type: application/octet-stream\r\n\r\n"
    ).encode("utf-8")
    epilogue = f"\r\n--{boundary}--\r\n".encode("utf-8")
    body = preamble + file_bytes + epilogue
    headers = {"Content-Type": f"multipart/form-data; boundary={boundary}"}
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            ct = resp.headers.get("Content-Type", "")
            if "application/json" in ct:
                return resp.status, json.loads(raw.decode("utf-8"))
            return resp.status, raw
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        try:
            return e.code, json.loads(err_body)
        except Exception:
            return e.code, {"ok": False, "error": err_body or str(e)}
    except (TimeoutError, urllib.error.URLError, OSError) as e:
        return 599, {"ok": False, "error": str(e)}


def print_scan_table(data: dict) -> None:
    devices = sorted(data.get("devices", []), key=lambda d: d.get("rssi", -999), reverse=True)
    print(f"Found {len(devices)} BLE device(s) in {data.get('durationSec')}s (totalSeen={data.get('totalSeen')}):")
    print(f"{'RSSI':>5}  {'ADDR':<17}  {'TYPE':<4}  {'CONN':<4}  {'NAME':<26}  {'SERVICES / MFG'}")
    print("-" * 92)
    for d in devices:
        svcs = ",".join(d.get("serviceUUIDs") or [])
        mfg = d.get("manufacturerDataHex") or ""
        extra = f"svc=[{svcs}]" if svcs else ""
        if mfg:
            extra = (extra + " " if extra else "") + f"mfg={mfg[:24]}"
        t = "rnd" if d.get("addrType") == 1 else "pub"
        c = "yes" if d.get("connectable") else "no"
        name = (d.get("name") or "")[:26]
        print(f"{d.get('rssi', 0):>5}  {d.get('address', ''):<17}  {t:<4}  {c:<4}  {name:<26}  {extra}")


def ensure_scout_ble_link(base_url: str, mac: str = DEFAULT_SCOUT_MAC) -> tuple[int, dict]:
    code, health = http_req(base_url, "/health", timeout=20)
    if code != 200 or not isinstance(health, dict):
        return code, health if isinstance(health, dict) else {"ok": False, "error": "Failed to query /health"}
    if not health.get("bleConnected") or str(health.get("blePeer", "")).lower() != mac.lower():
        c_code, c_res = http_req(base_url, "/ble/connect", "POST", {
            "address": mac,
            "addrType": 0,
            "timeoutMs": 12000,
        }, timeout=25)
        if c_code != 200:
            return c_code, c_res
    s_code, s_res = http_req(base_url, "/ble/subscribe", "POST", {
        "service": SCOUT_SVC,
        "characteristic": SCOUT_TX,
        "indicate": False,
    }, timeout=20)
    if s_code != 200:
        return s_code, s_res
    return 200, {"ok": True}


def scout_rpc_via_generic_ble(base_url: str, cmd_obj: dict, mac: str = DEFAULT_SCOUT_MAC, timeout_s: int = 35) -> tuple[int, dict]:
    l_code, l_res = ensure_scout_ble_link(base_url, mac)
    if l_code != 200:
        return l_code, l_res

    http_req(base_url, "/ble/notifications?clear=1", timeout=20)

    req_payload = dict(cmd_obj)
    req_id = req_payload.setdefault("id", f"cli_{int(time.time() * 1000) % 1000000}")
    raw = (json.dumps(req_payload, separators=(",", ":")) + "\n").encode("utf-8")

    for i in range(0, len(raw), 160):
        chunk = raw[i:i + 160]
        w_code, w_res = http_req(base_url, "/ble/write", "POST", {
            "service": SCOUT_SVC,
            "characteristic": SCOUT_RX,
            "hex": chunk.hex(),
            "response": True,
        }, timeout=20)
        if w_code != 200:
            return w_code, w_res

    seen_count = 0
    buf = bytearray()
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        n_code, n_res = http_req(base_url, "/ble/notifications", timeout=20)
        if n_code == 200 and isinstance(n_res, dict):
            items = n_res.get("notifications", [])
            if len(items) < seen_count:
                seen_count = 0
            for item in items[seen_count:]:
                seen_count += 1
                if str(item.get("characteristic", "")).lower() != SCOUT_TX.lower():
                    continue
                hex_data = item.get("hex", "")
                if hex_data:
                    buf.extend(bytes.fromhex(hex_data))
            while b"\n" in buf:
                line_bytes, _, rest = buf.partition(b"\n")
                buf = bytearray(rest)
                line_str = line_bytes.decode("utf-8", errors="replace").strip()
                if not line_str:
                    continue
                try:
                    parsed = json.loads(line_str)
                except json.JSONDecodeError:
                    continue
                if "event" in parsed and parsed.get("id") != req_id:
                    continue
                if parsed.get("id") in (None, "", req_id):
                    http_req(base_url, "/ble/notifications?clear=1", timeout=15)
                    return (200 if parsed.get("ok", True) else 502), parsed
        time.sleep(0.6)

    return 504, {"ok": False, "error": "Timed out waiting for Scout BLE response"}


def run_scout_ble_ota(
    base_url: str,
    fw_path: str,
    chunk_size: int = 4096,
    max_retries: int = 6,
    mac: str = DEFAULT_SCOUT_MAC,
    window: int = 5,
) -> tuple[int, dict]:
    with open(fw_path, "rb") as f:
        data = f.read()
    total = len(data)
    if total == 0:
        return 400, {"ok": False, "error": f"Empty firmware file: {fw_path}"}
    chunk_size = max(256, min(4096, chunk_size))
    md5_hex = hashlib.md5(data).hexdigest()

    print(f"[ble-ota] Firmware: {fw_path} ({total} bytes, md5={md5_hex})", file=sys.stderr)
    up_started = time.time()
    up_code, up_res = http_upload_multipart(base_url, "/scout/ota/upload", "firmware", "firmware.bin", data, timeout=180)
    if up_code != 404:
        if up_code != 200 or not isinstance(up_res, dict) or not up_res.get("ok"):
            return up_code, up_res if isinstance(up_res, dict) else {"ok": False, "error": "PSRAM upload failed"}
        if up_res.get("stagedBytes") != total or str(up_res.get("md5", "")).lower() != md5_hex.lower():
            return 500, {
                "ok": False,
                "error": f"PSRAM stage verification mismatch: got {up_res}",
            }
        upload_sec = round(max(0.01, time.time() - up_started), 2)
        print(f"[ble-ota] Staged {total} bytes in Proxy PSRAM in {upload_sec}s (md5 verified)", file=sys.stderr)

        st_code, st_res = http_req(
            base_url,
            "/scout/ota/start",
            "POST",
            {
                "mac": mac,
                "window": window,
                "chunkSize": chunk_size,
                "maxRetries": max_retries,
                "expectedMd5": md5_hex,
            },
            timeout=25,
        )
        if st_code != 200 or not isinstance(st_res, dict) or not st_res.get("ok"):
            return st_code, st_res if isinstance(st_res, dict) else {"ok": False, "error": "Failed to start BLE-OTA job"}

        last_phase = ""
        last_offset = -1
        poll_errs = 0
        deadline = time.time() + 900
        while time.time() < deadline:
            time.sleep(4.0)
            p_code, p_res = http_req(base_url, "/scout/ota/status", timeout=15)
            if p_code != 200 or not isinstance(p_res, dict):
                poll_errs += 1
                print(f"[ble-ota] Status poll transient error ({p_code}, err #{poll_errs}/10)", file=sys.stderr)
                if poll_errs >= 10:
                    return 599, {"ok": False, "error": "Too many consecutive /scout/ota/status poll errors"}
                continue
            poll_errs = 0
            phase = str(p_res.get("phase", ""))
            off = int(p_res.get("offset", 0))
            if phase != last_phase or off != last_offset:
                pct = float(p_res.get("pct", 0.0))
                kbps = float(p_res.get("kbps", 0.0))
                retries = int(p_res.get("totalRetries", 0))
                mtu = int(p_res.get("mtu", 0))
                print(
                    f"[ble-ota] [phase={phase}] {off}/{total} bytes ({pct:.1f}%, {kbps:.2f} KB/s, retries={retries}, mtu={mtu})",
                    file=sys.stderr,
                )
                last_phase = phase
                last_offset = off
            if phase == "done":
                out = dict(p_res.get("scoutStatus") or {})
                out.setdefault("ok", True)
                out["bleOtaMode"] = "psram-relay"
                out["bleOtaUploadSec"] = upload_sec
                out["bleOtaDurationSec"] = p_res.get("elapsedSec", round(time.time() - up_started, 1))
                out["bleOtaKbps"] = p_res.get("kbps", 0.0)
                out["bleOtaRetries"] = p_res.get("totalRetries", 0)
                return 200, out
            if phase == "error":
                return 502, p_res
        return 504, {"ok": False, "error": "Timed out polling PSRAM BLE-OTA relay"}

    h_code, h_res = http_req(base_url, "/health", timeout=15)
    already_ready = (
        h_code == 200
        and isinstance(h_res, dict)
        and h_res.get("scoutConnected")
        and h_res.get("scoutOtaReady")
        and (not mac or str(h_res.get("scoutConnectedMac", "")).lower() == mac.lower())
    )
    if not already_ready:
        c_code, c_res = http_req(base_url, "/scout/connect", "POST", {"address": mac} if mac else {}, timeout=30)
        if c_code != 200 or not isinstance(c_res, dict) or not c_res.get("ok"):
            time.sleep(1.0)
            c_code, c_res = http_req(base_url, "/scout/connect", "POST", {"address": mac} if mac else {}, timeout=30)
        if c_code != 200 or not isinstance(c_res, dict) or not c_res.get("ok"):
            return c_code, c_res if isinstance(c_res, dict) else {"ok": False, "error": "Failed to connect Scout BLE"}

    b_code, b_res = http_req(base_url, "/scout/ota/begin", "POST", {"size": total, "md5": md5_hex}, timeout=25)
    if b_code != 200 or not isinstance(b_res, dict) or not b_res.get("ok"):
        return b_code, b_res if isinstance(b_res, dict) else {"ok": False, "error": "ota_begin failed"}

    started = time.time()
    num_chunks = (total + chunk_size - 1) // chunk_size
    offset = 0
    idx = 0
    total_retries = 0
    while offset < total:
        idx += 1
        chunk = data[offset:offset + chunk_size]
        crc_hex = f"{zlib.crc32(chunk) & 0xffffffff:08x}"
        b64 = base64.b64encode(chunk).decode("ascii")

        ok_chunk = False
        last_res: dict = {}
        last_code = 500
        for attempt in range(max_retries):
            last_code, last_res = http_req(
                base_url,
                "/scout/ota/chunk",
                "POST",
                {"offset": offset, "crc32": crc_hex, "b64": b64, "retry": attempt > 0, "window": window},
                timeout=30,
            )
            if last_code == 200 and isinstance(last_res, dict) and last_res.get("ok"):
                ok_chunk = True
                break
            total_retries += 1
            err_msg = last_res.get("error", "") if isinstance(last_res, dict) else str(last_res)
            hc, hr = http_req(base_url, "/health", timeout=10)
            link_ok = (
                hc == 200
                and isinstance(hr, dict)
                and hr.get("scoutConnected")
                and hr.get("scoutOtaReady")
                and (not mac or str(hr.get("scoutConnectedMac", "")).lower() == mac.lower())
            )
            if link_ok:
                print(
                    f"[ble-ota] Chunk {idx}/{num_chunks} attempt {attempt + 1}/{max_retries} failed ({last_code}: {err_msg}); retrying over live BLE...",
                    file=sys.stderr,
                )
                time.sleep(0.3)
            else:
                print(
                    f"[ble-ota] Chunk {idx}/{num_chunks} attempt {attempt + 1}/{max_retries} failed ({last_code}: {err_msg}); BLE link dropped, reconnecting...",
                    file=sys.stderr,
                )
                time.sleep(0.5)
                http_req(base_url, "/scout/connect", "POST", {"address": mac} if mac else {}, timeout=25)

        if not ok_chunk:
            http_req(base_url, "/scout/ota/abort", "POST", {}, timeout=10)
            return last_code, last_res

        offset += len(chunk)
        elapsed = max(0.01, time.time() - started)
        kbps = (offset / 1024.0) / elapsed
        if idx == 1 or idx % 10 == 0 or offset == total:
            pct = (offset * 100.0) / total
            print(f"[ble-ota] [{idx}/{num_chunks}] {offset}/{total} bytes ({pct:.1f}%, {kbps:.2f} KB/s)", file=sys.stderr)

    print("[ble-ota] Finalizing MD5 verification & rebooting Scout...", file=sys.stderr)
    e_code, e_res = http_req(base_url, "/scout/ota/end", "POST", {}, timeout=30)
    if e_code != 200 or not isinstance(e_res, dict) or not e_res.get("ok"):
        return e_code, e_res if isinstance(e_res, dict) else {"ok": False, "error": "ota_end failed"}

    print("[ble-ota] Waiting for Scout reboot over BLE...", file=sys.stderr)
    time.sleep(4.0)
    for _ in range(15):
        r_code, r_res = http_req(base_url, "/scout/connect", "POST", {"address": mac} if mac else {}, timeout=20)
        if r_code == 200 and isinstance(r_res, dict) and r_res.get("ok"):
            duration_s = max(0.01, time.time() - started)
            r_res["bleOtaDurationSec"] = round(duration_s, 1)
            r_res["bleOtaKbps"] = round((total / 1024.0) / duration_s, 2)
            r_res["bleOtaRetries"] = total_retries
            return 200, r_res
        time.sleep(2.0)

    return 504, {"ok": False, "error": "Scout did not reconnect over BLE after ota_end"}


def main() -> int:
    parser = argparse.ArgumentParser(description="Pocket Cloud ESP32 BLE Proxy HIL CLI")
    parser.add_argument("--host", default="pocket-solar-proxy.local", help="Proxy hostname or IP")
    parser.add_argument("--json", action="store_true", help="Output raw JSON")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("status", help="Fetch /health diagnostics")

    p_scan = sub.add_parser("scan", help="Scan nearby BLE devices")
    p_scan.add_argument("--duration", type=int, default=6)
    p_scan.add_argument("--passive", action="store_true")
    p_scan.add_argument("--filter", default="")

    p_conn = sub.add_parser("connect", help="Connect to a BLE peripheral")
    p_conn.add_argument("address")
    p_conn.add_argument("--addr-type", type=int, default=-1, choices=[-1, 0, 1])
    p_conn.add_argument("--timeout-ms", type=int, default=10000)

    sub.add_parser("gatt", help="Inspect GATT services & characteristics of connected peer")

    p_read = sub.add_parser("read", help="Read GATT characteristic")
    p_read.add_argument("service")
    p_read.add_argument("characteristic")

    p_write = sub.add_parser("write", help="Write hex bytes to GATT characteristic")
    p_write.add_argument("service")
    p_write.add_argument("characteristic")
    p_write.add_argument("hex")
    p_write.add_argument("--no-resp", action="store_true")

    p_sub = sub.add_parser("subscribe", help="Subscribe to GATT notifications/indications")
    p_sub.add_argument("service")
    p_sub.add_argument("characteristic")
    p_sub.add_argument("--indicate", action="store_true")

    p_notif = sub.add_parser("notifications", help="Fetch buffered BLE notifications")
    p_notif.add_argument("--clear", action="store_true")

    sub.add_parser("disconnect", help="Disconnect active BLE peripheral")

    p_watch = sub.add_parser("watch", help="Configure periodic background BLE adv -> MQTT")
    p_watch.add_argument("interval_sec", type=int)
    p_watch.add_argument("--duration", type=int, default=4)
    p_watch.add_argument("--active", action="store_true")

    p_cap = sub.add_parser("capture", help="Capture JPEG snapshot from ESP32-CAM")
    p_cap.add_argument("outfile")
    p_cap.add_argument("--flash", type=int, default=0)

    p_led = sub.add_parser("led", help="Control flash/status LED")
    p_led.add_argument("--flash", type=int, default=None)
    p_led.add_argument("--status", type=int, choices=[0, 1], default=None)

    p_scout = sub.add_parser("scout", help="Control chained Node 2 (Wi-Fi Scout) over BLE")
    scout_sub = p_scout.add_subparsers(dest="scout_cmd", required=True)
    scout_sub.add_parser("status", help="Get Scout status over BLE")
    p_sc_conn = scout_sub.add_parser("connect", help="Connect Node 1 to Scout over BLE")
    p_sc_conn.add_argument("address", nargs="?", default="")
    scout_sub.add_parser("disconnect", help="Disconnect Scout BLE link")
    p_sc_wscan = scout_sub.add_parser("wifi-scan", help="Scan Wi-Fi APs near Scout")
    p_sc_wscan.add_argument("--no-hidden", action="store_true")
    p_sc_join = scout_sub.add_parser("wifi-join", help="Join an AP from Scout")
    p_sc_join.add_argument("ssid")
    p_sc_join.add_argument("--pass", dest="psk", default="")
    p_sc_join.add_argument("--timeout-ms", type=int, default=15000)
    scout_sub.add_parser("wifi-home", help="Return Scout to home Wi-Fi")
    p_sc_fetch = scout_sub.add_parser("fetch", help="HTTP/HTTPS fetch from Scout")
    p_sc_fetch.add_argument("url")
    p_sc_fetch.add_argument("--method", default="GET")
    p_sc_fetch.add_argument("--body", default="")
    p_sc_fetch.add_argument("--max-bytes", type=int, default=8192)
    p_sc_tprobe = scout_sub.add_parser("tcp-probe", help="Probe TCP ports from Scout")
    p_sc_tprobe.add_argument("--host", dest="target_host", default="")
    p_sc_tprobe.add_argument("--ports", default="80,443,502,1502,8080,8899,6668,20000")
    p_sc_texch = scout_sub.add_parser("tcp-exchange", help="Send hex bytes and read TCP reply")
    p_sc_texch.add_argument("target_host")
    p_sc_texch.add_argument("port", type=int)
    p_sc_texch.add_argument("--hex", default="")
    p_sc_texch.add_argument("--read-ms", type=int, default=1500)
    p_sc_poll = scout_sub.add_parser("poll", help="Configure autonomous HTTP polling -> BLE/MQTT")
    p_sc_poll.add_argument("interval_sec", type=int)
    p_sc_poll.add_argument("--url", default="")
    p_sc_poll.add_argument("--method", default="GET")
    p_sc_poll.add_argument("--topic", default="solar")
    p_sc_raw = scout_sub.add_parser("cmd", help="Send raw JSON command to Scout")
    p_sc_raw.add_argument("json_str")
    p_sc_ota = scout_sub.add_parser("ota", help="Push firmware .bin to Scout over BLE via Node 1")
    p_sc_ota.add_argument("firmware_bin")
    p_sc_ota.add_argument("--chunk-size", type=int, default=4096)
    p_sc_ota.add_argument("--max-retries", type=int, default=6)
    p_sc_ota.add_argument("--mac", default=DEFAULT_SCOUT_MAC)
    p_sc_ota.add_argument("--window", type=int, default=5)

    args = parser.parse_args()
    base_url = args.host if args.host.startswith("http") else f"http://{args.host}"

    if args.cmd == "status":
        code, res = http_req(base_url, "/health")
    elif args.cmd == "scan":
        q = urllib.parse.urlencode({
            "duration": args.duration,
            "active": "0" if args.passive else "1",
            "filter": args.filter,
        })
        code, res = http_req(base_url, f"/ble/scan?{q}", timeout=args.duration + 15)
        if code == 200 and not args.json and isinstance(res, dict):
            print_scan_table(res)
            return 0
    elif args.cmd == "connect":
        code, res = http_req(base_url, "/ble/connect", "POST", {
            "address": args.address,
            "addrType": args.addr_type,
            "timeoutMs": args.timeout_ms,
        })
    elif args.cmd == "gatt":
        code, res = http_req(base_url, "/ble/gatt")
    elif args.cmd == "read":
        code, res = http_req(base_url, "/ble/read", "POST", {
            "service": args.service,
            "characteristic": args.characteristic,
        })
    elif args.cmd == "write":
        code, res = http_req(base_url, "/ble/write", "POST", {
            "service": args.service,
            "characteristic": args.characteristic,
            "hex": args.hex,
            "response": not args.no_resp,
        })
    elif args.cmd == "subscribe":
        code, res = http_req(base_url, "/ble/subscribe", "POST", {
            "service": args.service,
            "characteristic": args.characteristic,
            "indicate": args.indicate,
        })
    elif args.cmd == "notifications":
        q = "?clear=1" if args.clear else ""
        code, res = http_req(base_url, f"/ble/notifications{q}")
    elif args.cmd == "disconnect":
        code, res = http_req(base_url, "/ble/disconnect", "POST", {})
    elif args.cmd == "watch":
        code, res = http_req(base_url, "/ble/watch", "POST", {
            "intervalSec": args.interval_sec,
            "durationSec": args.duration,
            "active": args.active,
        })
    elif args.cmd == "capture":
        code, res = http_req(base_url, f"/capture?flash={args.flash}", timeout=20)
        if code == 200 and isinstance(res, (bytes, bytearray)):
            with open(args.outfile, "wb") as f:
                f.write(res)
            print(f"Saved {len(res)} bytes to {args.outfile}")
            return 0
    elif args.cmd == "led":
        body = {}
        if args.flash is not None:
            body["flash"] = args.flash
        if args.status is not None:
            body["status"] = args.status
        code, res = http_req(base_url, "/led", "POST", body)
    elif args.cmd == "scout":
        sc = args.scout_cmd
        if sc == "status":
            code, res = http_req(base_url, "/scout/status")
            if code == 404:
                code, res = scout_rpc_via_generic_ble(base_url, {"cmd": "status"})
        elif sc == "connect":
            body = {"address": args.address} if args.address else {}
            code, res = http_req(base_url, "/scout/connect", "POST", body)
            if code == 404:
                mac = args.address or DEFAULT_SCOUT_MAC
                code, res = scout_rpc_via_generic_ble(base_url, {"cmd": "status"}, mac=mac)
        elif sc == "disconnect":
            code, res = http_req(base_url, "/scout/disconnect", "POST", {})
            if code == 404:
                code, res = http_req(base_url, "/ble/disconnect", "POST", {})
        elif sc == "wifi-scan":
            q = "?hidden=0" if args.no_hidden else "?hidden=1"
            code, res = http_req(base_url, f"/scout/wifi/scan{q}")
            if code == 404:
                code, res = scout_rpc_via_generic_ble(base_url, {"cmd": "wifi_scan", "hidden": not args.no_hidden})
        elif sc == "wifi-join":
            payload = {
                "ssid": args.ssid,
                "pass": args.psk,
                "timeoutMs": args.timeout_ms,
            }
            code, res = http_req(base_url, "/scout/wifi/join", "POST", payload)
            if code == 404:
                code, res = scout_rpc_via_generic_ble(base_url, {"cmd": "wifi_join", **payload}, timeout_s=30)
        elif sc == "wifi-home":
            code, res = http_req(base_url, "/scout/wifi/home", "POST", {})
            if code == 404:
                code, res = scout_rpc_via_generic_ble(base_url, {"cmd": "wifi_home"}, timeout_s=30)
        elif sc == "fetch":
            payload = {
                "url": args.url,
                "method": args.method,
                "body": args.body,
                "maxBytes": args.max_bytes,
            }
            code, res = http_req(base_url, "/scout/http/fetch", "POST", payload)
            if code == 404:
                code, res = scout_rpc_via_generic_ble(base_url, {"cmd": "http_fetch", **payload})
        elif sc == "tcp-probe":
            ports = [int(p.strip()) for p in args.ports.split(",") if p.strip()]
            payload = {"host": args.target_host, "ports": ports}
            code, res = http_req(base_url, "/scout/tcp/probe", "POST", payload)
            if code == 404:
                code, res = scout_rpc_via_generic_ble(base_url, {"cmd": "tcp_probe", **payload})
        elif sc == "tcp-exchange":
            payload = {
                "host": args.target_host,
                "port": args.port,
                "hex": args.hex,
                "readMs": args.read_ms,
            }
            code, res = http_req(base_url, "/scout/tcp/exchange", "POST", payload)
            if code == 404:
                code, res = scout_rpc_via_generic_ble(base_url, {"cmd": "tcp_exchange", **payload})
        elif sc == "poll":
            payload = {
                "intervalSec": args.interval_sec,
                "url": args.url,
                "method": args.method,
                "topic": args.topic,
            }
            code, res = http_req(base_url, "/scout/poll", "POST", payload)
            if code == 404:
                code, res = scout_rpc_via_generic_ble(base_url, {"cmd": "poll_set", **payload})
        elif sc == "cmd":
            payload = json.loads(args.json_str)
            code, res = http_req(base_url, "/scout/cmd", "POST", payload)
            if code == 404:
                code, res = scout_rpc_via_generic_ble(base_url, payload)
        elif sc == "ota":
            code, res = run_scout_ble_ota(
                base_url,
                args.firmware_bin,
                chunk_size=args.chunk_size,
                max_retries=args.max_retries,
                mac=args.mac,
                window=args.window,
            )
        else:
            return 2
    else:
        return 2

    print(json.dumps(res, indent=2))
    return 0 if 200 <= code < 300 else 1


if __name__ == "__main__":
    raise SystemExit(main())
