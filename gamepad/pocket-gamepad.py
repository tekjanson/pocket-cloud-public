#!/usr/bin/env python3
"""
Pocket Cloud Gamepad Router (pocket-gamepad)
Zero-dependency Python 3.7+ daemon acting as BOTH:
  - Receiver: captures physical BLE/USB Stadia controllers via Linux evdev
    (skipping /sys/devices/virtual/* to prevent self-loops) and streams
    input_event batches over low-latency LAN UDP (:47821).
  - Target: receives PCGP UDP packets and exposes an exact virtual gamepad
    via /dev/uinput for RetroPie, EmulationStation, RetroArch, Kodi,
    Sunshine, Steam, etc.

Control plane:
  - HTTP REST API on :47822 (GET /status, POST /route, POST /bt/pair,
    POST /bt/connect, POST /test)
  - Optional MQTT 3.1.1 bridge to Mosquitto (pocketcloud/v1/gamepad/*)
"""

import fcntl
import glob
import hmac
import http.server
import json
import os
import select
import signal
import socket
import socketserver
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

# ---------------------------------------------------------------------------
# Architecture-safe Linux input_event & ioctl constants (32-bit & 64-bit)
# ---------------------------------------------------------------------------

IS_64BIT = struct.calcsize("l") == 8
TIME_FMT = "qq" if IS_64BIT else "ll"
EVENT_FMT = "<" + TIME_FMT + "HHi"
EVENT_SIZE = struct.calcsize(EVENT_FMT)
WIRE_EVENT_FMT = "<HHi"
WIRE_EVENT_SIZE = struct.calcsize(WIRE_EVENT_FMT)

PCGP_MAGIC = b"PCGP"
PCGP_VER = 1
MSG_HELLO = 0x01
MSG_INPUT_BATCH = 0x02
MSG_HEARTBEAT = 0x03
MSG_RELEASE = 0x04

EV_SYN = 0x00
EV_KEY = 0x01
EV_REL = 0x02
EV_ABS = 0x03
EV_MSC = 0x04
SYN_REPORT = 0x00

BTN_JOYSTICK = 288
BTN_SOUTH = 304
BTN_EAST = 305
BTN_NORTH = 307
BTN_WEST = 308
BTN_TL = 310
BTN_TR = 311
BTN_SELECT = 314
BTN_START = 315
BTN_MODE = 316
BTN_THUMBL = 317
BTN_THUMBR = 318
ABS_HAT0X = 16
ABS_HAT0Y = 17

# Google Assistant / Capture extra buttons (never bound by RetroArch by default)
EXTRA_SWITCH_CODES = set([99, 167, 256, 257, 583, 0x2c0, 0x2c1, 0x2c2, 0x2c3, 0x2c4])

EVIOCGID = 0x80084502
EVIOCGRAB = 0x40044590
UI_SET_EVBIT = 0x40045564
UI_SET_KEYBIT = 0x40045565
UI_SET_ABSBIT = 0x40045567
UI_DEV_SETUP = 0x405c5503
UI_ABS_SETUP = 0x401c5504
UI_DEV_CREATE = 0x5501
UI_DEV_DESTROY = 0x5502


def ioc_eviocgname(length):
    return (2 << 30) | (length << 16) | (ord("E") << 8) | 0x06


def ioc_eviocgbit(ev_type, length):
    return (2 << 30) | (length << 16) | (ord("E") << 8) | (0x20 + ev_type)


def ioc_eviocgabs(code):
    return (2 << 30) | (24 << 16) | (ord("E") << 8) | (0x40 + code)


STADIA_DEFAULT_PROFILE = {
    "name": os.environ.get("GAMEPAD_DEVICE_NAME", "Stadia-Controller"),
    "bustype": 0x0005,
    "vendor": 0x18d1,
    "product": 0x9400,
    "version": 0x0100,
    "keyBits": [
        304, 305, 307, 308, 310, 311, 314, 315, 316, 317, 318,
        704, 705, 706, 707,
    ],
    "absAxes": [
        {"code": 0, "value": 128, "minimum": 1, "maximum": 255, "fuzz": 0, "flat": 15, "resolution": 0},
        {"code": 1, "value": 128, "minimum": 1, "maximum": 255, "fuzz": 0, "flat": 15, "resolution": 0},
        {"code": 2, "value": 128, "minimum": 1, "maximum": 255, "fuzz": 0, "flat": 15, "resolution": 0},
        {"code": 5, "value": 128, "minimum": 1, "maximum": 255, "fuzz": 0, "flat": 15, "resolution": 0},
        {"code": 9, "value": 0, "minimum": 0, "maximum": 255, "fuzz": 0, "flat": 0, "resolution": 0},
        {"code": 10, "value": 0, "minimum": 0, "maximum": 255, "fuzz": 0, "flat": 0, "resolution": 0},
        {"code": 16, "value": 0, "minimum": -1, "maximum": 1, "fuzz": 0, "flat": 0, "resolution": 0},
        {"code": 17, "value": 0, "minimum": -1, "maximum": 1, "fuzz": 0, "flat": 0, "resolution": 0},
    ],
}


# ---------------------------------------------------------------------------
# Configuration & persisted state
# ---------------------------------------------------------------------------

HOME = os.path.expanduser("~")
CLUSTER_DIR = os.path.join(HOME, ".cluster")
TARGETS_FILE = os.path.join(CLUSTER_DIR, "gamepad-targets.json")
STATE_FILE = os.path.join(CLUSTER_DIR, "gamepad-state.json")
ENV_FILE = os.path.join(CLUSTER_DIR, ".env")


def load_env_token():
    tok = os.environ.get("CLUSTER_TOKEN", "").strip()
    if tok:
        return tok
    if os.path.exists(ENV_FILE):
        try:
            with open(ENV_FILE, "r") as f:
                for line in f:
                    line = line.strip()
                    if line.startswith("CLUSTER_TOKEN="):
                        return line.split("=", 1)[1].strip().strip('"').strip("'")
        except Exception:
            pass
    return ""


NODE_ID = os.environ.get("NODE_ID", "").strip() or socket.gethostname()
UDP_PORT = int(os.environ.get("GAMEPAD_UDP_PORT", "47821"))
HTTP_PORT = int(os.environ.get("GAMEPAD_HTTP_PORT", "47822"))
MQTT_HOST = os.environ.get("MQTT_HOST", "127.0.0.1")
MQTT_FALLBACK_HOST = os.environ.get("MQTT_FALLBACK_HOST", "")
MQTT_PORT = int(os.environ.get("MQTT_PORT", "1883"))
EXTRA_MATCH = [s.strip().lower() for s in os.environ.get("GAMEPAD_MATCH_EXTRA", "").split(",") if s.strip()]
CLUSTER_TOKEN = load_env_token()


def load_targets():
    if os.path.exists(TARGETS_FILE):
        try:
            with open(TARGETS_FILE, "r") as f:
                data = json.load(f)
                if isinstance(data, list) and data:
                    return data
        except Exception:
            pass
    return [
        {
            "id": NODE_ID,
            "label": NODE_ID,
            "roomId": None,
            "ip": "127.0.0.1",
            "udpPort": UDP_PORT,
            "httpPort": HTTP_PORT,
            "sunshineHost": False,
        }
    ]


def load_state(targets):
    sunshine = [t for t in targets if t.get("sunshineHost")]
    default_target = sunshine[0]["id"] if sunshine else targets[0]["id"]
    if os.path.exists(STATE_FILE):
        try:
            with open(STATE_FILE, "r") as f:
                data = json.load(f)
                if isinstance(data, dict) and data.get("activeTargetId"):
                    if data.get("routingMode") not in ("auto", "manual"):
                        data["routingMode"] = "auto"
                    return data
        except Exception:
            pass
    return {
        "activeTargetId": default_target,
        "routingMode": "auto",
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "actor": "default",
    }


def save_state(state):
    try:
        os.makedirs(CLUSTER_DIR, exist_ok=True)
        tmp = STATE_FILE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(state, f, indent=2)
        os.replace(tmp, STATE_FILE)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Pure-stdlib Linux evdev & uinput helpers
# ---------------------------------------------------------------------------

def is_virtual_input_device(event_path):
    base = os.path.basename(event_path)
    sys_dev = os.path.join("/sys/class/input", base, "device")
    try:
        real = os.path.realpath(sys_dev)
        if "/virtual/input/" in real:
            return True
    except Exception:
        pass
    return False


EMULATOR_PROCS = (
    "retroarch",
    "pcsx2",
    "dolphin-emu",
    "ppsspp",
    "mupen64plus",
    "flycast",
    "duckstation",
    "redream",
    "dosbox",
    "scummvm",
    "drastic",
    "lr-",
)
SUNSHINE_PORTS_HEX = set(["BB8A", "BB70", "BB75"])


def _has_established_sunshine_socket():
    for tcp_path in ("/proc/net/tcp", "/proc/net/tcp6"):
        if not os.path.exists(tcp_path):
            continue
        try:
            with open(tcp_path, "r") as f:
                lines = f.readlines()[1:]
            for line in lines:
                cols = line.split()
                if len(cols) < 4:
                    continue
                local_addr = cols[1]
                st = cols[3]
                if st == "01" and ":" in local_addr:
                    port_hex = local_addr.rsplit(":", 1)[1].upper()
                    if port_hex in SUNSHINE_PORTS_HEX:
                        return True
        except Exception:
            pass
    return False


def detect_local_activity(targets=None):
    procs = []
    moonlight_pids = []
    try:
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            comm_path = os.path.join("/proc", entry, "comm")
            try:
                with open(comm_path, "r") as f:
                    name = f.read().strip().lower()
                if name:
                    procs.append(name)
                    if name in ("moonlight", "moonlight-qt"):
                        moonlight_pids.append((entry, name))
            except Exception:
                pass
    except Exception:
        pass

    for pname in procs:
        for emu in EMULATOR_PROCS:
            if pname == emu or pname.startswith(emu):
                return {
                    "kind": "emulator",
                    "score": 100,
                    "detail": pname,
                    "preferredTargetId": NODE_ID,
                }

    if "sunshine" in procs and _has_established_sunshine_socket():
        return {
            "kind": "sunshine_stream",
            "score": 90,
            "detail": "Sunshine client streaming",
            "preferredTargetId": NODE_ID,
        }

    if moonlight_pids:
        pid, pname = moonlight_pids[0]
        cmdline = ""
        try:
            with open(os.path.join("/proc", pid, "cmdline"), "rb") as f:
                cmdline = f.read().replace(b"\x00", b" ").decode("utf-8", errors="replace").lower()
        except Exception:
            pass
        for t in (targets or []):
            if not t.get("sunshineHost"):
                continue
            tid = str(t.get("id") or "")
            tip = str(t.get("ip") or "").lower()
            if (tip and tip in cmdline) or (tid and tid.lower() in cmdline):
                return {
                    "kind": "moonlight_client",
                    "score": 85,
                    "detail": pname + " -> " + tid,
                    "preferredTargetId": tid,
                }
        return {
            "kind": "moonlight_client",
            "score": 85,
            "detail": pname + " -> local (" + NODE_ID + ")",
            "preferredTargetId": NODE_ID,
        }

    if "emulationstation" in procs or "emulationstatio" in procs:
        return {
            "kind": "emulationstation",
            "score": 60,
            "detail": "EmulationStation",
            "preferredTargetId": NODE_ID,
        }

    for pname in procs:
        if pname in ("kodi", "kodi.bin", "kodi.bin_v7"):
            return {
                "kind": "kodi",
                "score": 20,
                "detail": "Kodi",
                "preferredTargetId": NODE_ID,
            }

    return {
        "kind": "idle",
        "score": 0,
        "detail": "Idle",
        "preferredTargetId": None,
    }


def read_evdev_descriptor(event_path):
    fd = os.open(event_path, os.O_RDONLY | os.O_NONBLOCK)
    try:
        gid_buf = bytearray(8)
        fcntl.ioctl(fd, EVIOCGID, gid_buf, True)
        bustype, vendor, product, version = struct.unpack("<HHHH", gid_buf)

        name_buf = bytearray(128)
        try:
            res_len = fcntl.ioctl(fd, ioc_eviocgname(len(name_buf)), name_buf, True)
            raw_name = bytes(name_buf[: max(0, res_len)]).split(b"\x00", 1)[0]
            name = raw_name.decode("utf-8", errors="replace").strip()
        except Exception:
            name = os.path.basename(event_path)

        ev_buf = bytearray(8)
        fcntl.ioctl(fd, ioc_eviocgbit(0, len(ev_buf)), ev_buf, True)

        def has_ev(ev):
            return bool((ev_buf[ev // 8] >> (ev % 8)) & 1)

        key_bits = []
        if has_ev(EV_KEY):
            kbuf = bytearray(96)
            try:
                fcntl.ioctl(fd, ioc_eviocgbit(EV_KEY, len(kbuf)), kbuf, True)
                for code in range(96 * 8):
                    if (kbuf[code // 8] >> (code % 8)) & 1:
                        key_bits.append(code)
            except Exception:
                pass

        abs_axes = []
        if has_ev(EV_ABS):
            abuf = bytearray(8)
            try:
                fcntl.ioctl(fd, ioc_eviocgbit(EV_ABS, len(abuf)), abuf, True)
                for code in range(8 * 8):
                    if (abuf[code // 8] >> (code % 8)) & 1:
                        ibuf = bytearray(24)
                        try:
                            fcntl.ioctl(fd, ioc_eviocgabs(code), ibuf, True)
                            val, mn, mx, fuzz, flat, res = struct.unpack("<6i", ibuf)
                            abs_axes.append({
                                "code": code,
                                "value": val,
                                "minimum": mn,
                                "maximum": mx,
                                "fuzz": fuzz,
                                "flat": flat,
                                "resolution": res,
                            })
                        except Exception:
                            pass
            except Exception:
                pass

        return {
            "path": event_path,
            "name": name,
            "bustype": bustype,
            "vendor": vendor,
            "product": product,
            "version": version,
            "keyBits": key_bits,
            "absAxes": abs_axes,
        }
    finally:
        os.close(fd)


GAMEPAD_VENDORS = set([0x18d1, 0x2dc8, 0x045e, 0x054c, 0x057e])
GAMEPAD_NAME_TOKENS = (
    "stadia",
    "8bitdo",
    "xbox",
    "dualshock",
    "dualsense",
    "wireless controller",
    "pro controller",
    "gamepad",
)


def is_bt_gamepad_name(name):
    nm = (name or "").lower()
    if not nm:
        return False
    for tok in GAMEPAD_NAME_TOKENS:
        if tok in nm:
            return True
    for extra in EXTRA_MATCH:
        if extra and extra in nm:
            return True
    return False


def matches_gamepad(desc):
    if desc.get("vendor") == 0x18d1 and desc.get("product") == 0x9400:
        return True
    key_bits = set(desc.get("keyBits") or [])
    if BTN_SOUTH not in key_bits and BTN_JOYSTICK not in key_bits:
        return False
    if desc.get("vendor") in GAMEPAD_VENDORS:
        return True
    if is_bt_gamepad_name(desc.get("name")):
        return True
    return False


def scan_physical_gamepads():
    pads = []
    paths = sorted(glob.glob("/dev/input/event*"))
    for p in paths:
        if is_virtual_input_device(p):
            continue
        try:
            desc = read_evdev_descriptor(p)
            if matches_gamepad(desc):
                pads.append(desc)
        except Exception:
            continue
    return pads


def scan_physical_gamepad():
    pads = scan_physical_gamepads()
    return pads[0] if pads else None


def create_uinput_device(desc):
    fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
    try:
        fcntl.ioctl(fd, UI_SET_EVBIT, EV_SYN)
        key_bits = desc.get("keyBits") or []
        abs_axes = desc.get("absAxes") or []

        if key_bits:
            fcntl.ioctl(fd, UI_SET_EVBIT, EV_KEY)
            for k in key_bits:
                try:
                    fcntl.ioctl(fd, UI_SET_KEYBIT, int(k))
                except Exception:
                    pass

        if abs_axes:
            fcntl.ioctl(fd, UI_SET_EVBIT, EV_ABS)
            for ax in abs_axes:
                code = int(ax["code"])
                fcntl.ioctl(fd, UI_SET_ABSBIT, code)

        name_raw = str(desc.get("name") or "PocketCloud Stadia Pad").encode("utf-8")[:79]
        name_padded = name_raw + b"\x00" * (80 - len(name_raw))
        bustype = int(desc.get("bustype") or 0x0005)
        vendor = int(desc.get("vendor") or 0x18d1)
        product = int(desc.get("product") or 0x9400)
        version = int(desc.get("version") or 0x0100)

        used_modern = False
        try:
            for ax in abs_axes:
                abs_pkt = struct.pack(
                    "<HH6i",
                    int(ax["code"]),
                    0,
                    int(ax.get("value", 0)),
                    int(ax.get("minimum", -32768)),
                    int(ax.get("maximum", 32767)),
                    int(ax.get("fuzz", 0)),
                    int(ax.get("flat", 0)),
                    int(ax.get("resolution", 0)),
                )
                fcntl.ioctl(fd, UI_ABS_SETUP, abs_pkt)

            dev_pkt = struct.pack("<HHHH80sI", bustype, vendor, product, version, name_padded, 0)
            fcntl.ioctl(fd, UI_DEV_SETUP, dev_pkt)
            used_modern = True
        except OSError:
            # Legacy uinput_user_dev fallback (64 ints each for absmax, absmin, absfuzz, absflat)
            absmax = [0] * 64
            absmin = [0] * 64
            absfuzz = [0] * 64
            absflat = [0] * 64
            for ax in abs_axes:
                c = int(ax["code"])
                if 0 <= c < 64:
                    absmax[c] = int(ax.get("maximum", 32767))
                    absmin[c] = int(ax.get("minimum", -32768))
                    absfuzz[c] = int(ax.get("fuzz", 0))
                    absflat[c] = int(ax.get("flat", 0))
            legacy = (
                struct.pack("<80sHHHHI", name_padded, bustype, vendor, product, version, 0)
                + struct.pack("<64i", *absmax)
                + struct.pack("<64i", *absmin)
                + struct.pack("<64i", *absfuzz)
                + struct.pack("<64i", *absflat)
            )
            os.write(fd, legacy)

        fcntl.ioctl(fd, UI_DEV_CREATE)
        return fd, used_modern
    except Exception:
        try:
            os.close(fd)
        except Exception:
            pass
        raise


def destroy_uinput_device(fd):
    if fd is None:
        return
    try:
        fcntl.ioctl(fd, UI_DEV_DESTROY)
    except Exception:
        pass
    try:
        os.close(fd)
    except Exception:
        pass


def write_uinput_events(fd, events):
    if fd is None or not events:
        return
    sec_float = time.time()
    sec = int(sec_float)
    usec = int((sec_float - sec) * 1000000)
    chunks = []
    for ev_type, code, value in events:
        chunks.append(struct.pack(EVENT_FMT, sec, usec, ev_type, code, value))
    os.write(fd, b"".join(chunks))


def reset_uinput_neutral(fd, desc):
    if fd is None or not isinstance(desc, dict):
        return
    events = []
    for code in (desc.get("keyBits") or []):
        try:
            events.append((EV_KEY, int(code), 0))
        except Exception:
            pass
    for ax in (desc.get("absAxes") or []):
        try:
            if isinstance(ax, dict):
                code = int(ax.get("code", -1))
                amin = int(ax.get("min", 0))
            elif isinstance(ax, (list, tuple)) and len(ax) >= 2:
                code = int(ax[0])
                amin = int(ax[1])
            else:
                continue
            if code < 0:
                continue
            if code in (0, 1, 2, 3, 4, 5, 16, 17):
                val = 0
            elif code in (9, 10) or amin >= 0:
                val = amin
            else:
                val = 0
            events.append((EV_ABS, code, val))
        except Exception:
            pass
    events.append((EV_SYN, SYN_REPORT, 0))
    try:
        write_uinput_events(fd, events)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# PCGP UDP Packet encoding / decoding
# ---------------------------------------------------------------------------

def pack_pcgp(msg_type, seq, payload_bytes):
    return PCGP_MAGIC + struct.pack("!BBH", PCGP_VER, msg_type, seq & 0xffff) + payload_bytes


def unpack_pcgp(raw):
    if len(raw) < 8 or raw[:4] != PCGP_MAGIC:
        return None
    ver, msg_type, seq = struct.unpack("!BBH", raw[4:8])
    if ver != PCGP_VER:
        return None
    return msg_type, seq, raw[8:]


# ---------------------------------------------------------------------------
# Lightweight Python 3.7 stdlib MQTT 3.1.1 client
# ---------------------------------------------------------------------------

def mqtt_encode_rem_len(n):
    out = bytearray()
    while True:
        digit = n % 128
        n //= 128
        if n > 0:
            digit |= 0x80
        out.append(digit)
        if n == 0:
            break
    return bytes(out)


def mqtt_encode_str(s):
    b = str(s).encode("utf-8")
    return struct.pack("!H", len(b)) + b


def mqtt_build_connect(client_id, keepalive=30):
    vh = mqtt_encode_str("MQTT") + struct.pack("!BBH", 4, 0x02, keepalive)
    pl = mqtt_encode_str(client_id)
    rl = mqtt_encode_rem_len(len(vh) + len(pl))
    return b"\x10" + rl + vh + pl


def mqtt_build_subscribe(pid, topics):
    pl = b"".join([mqtt_encode_str(t) + b"\x00" for t in topics])
    vh = struct.pack("!H", pid & 0xffff)
    rl = mqtt_encode_rem_len(len(vh) + len(pl))
    return b"\x82" + rl + vh + pl


def mqtt_build_publish(topic, payload_str, retain=False):
    flags = 0x31 if retain else 0x30
    tb = mqtt_encode_str(topic)
    pb = payload_str.encode("utf-8") if isinstance(payload_str, str) else payload_str
    rl = mqtt_encode_rem_len(len(tb) + len(pb))
    return bytes([flags]) + rl + tb + pb


def mqtt_build_puback(pid):
    return struct.pack("!BBH", 0x40, 2, pid & 0xffff)


class SimpleMqttClient(object):
    def __init__(self, primary_host, fallback_host, port, on_message):
        self.hosts = [h for h in [primary_host, fallback_host] if h]
        self.port = port
        self.on_message = on_message
        self.sock = None
        self.connected = False
        self.active_host = None
        self.stop_evt = threading.Event()
        self.lock = threading.Lock()
        self.pid = 1
        self.host_idx = 0

    def start(self):
        t = threading.Thread(target=self._loop, daemon=True)
        t.start()

    def stop(self):
        self.stop_evt.set()
        self._close()

    def _close(self):
        self.connected = False
        if self.sock is not None:
            try:
                self.sock.close()
            except Exception:
                pass
            self.sock = None

    def publish(self, topic, data, retain=False):
        body = data if isinstance(data, str) else json.dumps(data)
        pkt = mqtt_build_publish(topic, body, retain=retain)
        with self.lock:
            if not self.connected or self.sock is None:
                return False
            try:
                self.sock.sendall(pkt)
                return True
            except Exception:
                self._close()
                return False

    def _loop(self):
        while not self.stop_evt.is_set():
            host = self.hosts[self.host_idx % len(self.hosts)]
            self.host_idx += 1
            try:
                s = socket.create_connection((host, self.port), timeout=5.0)
                s.settimeout(1.0)
                cid = "gamepad-" + NODE_ID[:16] + "-" + str(os.getpid())
                s.sendall(mqtt_build_connect(cid, 30))
                buf = b""
                connacked = False
                t0 = time.time()
                while time.time() - t0 < 5.0:
                    try:
                        chunk = s.recv(4096)
                    except socket.timeout:
                        continue
                    if not chunk:
                        break
                    buf += chunk
                    if len(buf) >= 4 and (buf[0] & 0xf0) == 0x20:
                        if buf[3] == 0:
                            connacked = True
                        buf = buf[4:]
                        break
                if not connacked:
                    s.close()
                    time.sleep(3.0)
                    continue

                with self.lock:
                    self.sock = s
                    self.connected = True
                    self.active_host = host
                    self.pid = (self.pid + 1) & 0xffff or 1
                    sub_pkt = mqtt_build_subscribe(self.pid, [
                        "pocketcloud/v1/cmd/gamepad/#",
                        "pocketcloud/v1/gamepad/route",
                        "pocketcloud/v1/gamepad/mode",
                        "pocketcloud/v1/gamepad/nodes/+",
                    ])
                    s.sendall(sub_pkt)

                self.on_message("$SYS/connected", host)
                last_ping = time.time()

                while not self.stop_evt.is_set():
                    if time.time() - last_ping >= 20.0:
                        with self.lock:
                            if self.sock is not None:
                                self.sock.sendall(b"\xc0\x00")
                        last_ping = time.time()
                    try:
                        chunk = s.recv(4096)
                        if not chunk:
                            break
                        buf += chunk
                    except socket.timeout:
                        continue

                    while len(buf) >= 2:
                        hdr = buf[0]
                        mult = 1
                        rem_len = 0
                        idx = 1
                        need_more = False
                        while True:
                            if idx >= len(buf):
                                need_more = True
                                break
                            b = buf[idx]
                            idx += 1
                            rem_len += (b & 0x7f) * mult
                            if (b & 0x80) == 0:
                                break
                            mult *= 128
                        if need_more or len(buf) < idx + rem_len:
                            break
                        body = buf[idx: idx + rem_len]
                        buf = buf[idx + rem_len:]

                        ptype = hdr & 0xf0
                        if ptype == 0x30 and len(body) >= 2:
                            tlen = struct.unpack("!H", body[:2])[0]
                            if 2 + tlen <= len(body):
                                topic = body[2: 2 + tlen].decode("utf-8", errors="replace")
                                qos = (hdr >> 1) & 0x03
                                pos = 2 + tlen
                                if qos > 0 and pos + 2 <= len(body):
                                    pid = struct.unpack("!H", body[pos: pos + 2])[0]
                                    pos += 2
                                    with self.lock:
                                        if self.sock is not None:
                                            self.sock.sendall(mqtt_build_puback(pid))
                                msg = body[pos:].decode("utf-8", errors="replace")
                                try:
                                    self.on_message(topic, msg)
                                except Exception:
                                    pass
            except Exception:
                pass
            self._close()
            time.sleep(3.0)


# ---------------------------------------------------------------------------
# Bluetooth helpers (BlueZ 5.50 & 5.66 compatible)
# ---------------------------------------------------------------------------

def list_paired_bt_gamepads():
    found = []
    try:
        out = subprocess.check_output(["bluetoothctl", "devices"], timeout=4, stderr=subprocess.STDOUT).decode("utf-8", errors="replace")
        for line in out.splitlines():
            line = line.strip()
            if not line.startswith("Device "):
                continue
            parts = line.split(" ", 2)
            if len(parts) < 3:
                continue
            mac, name = parts[1].strip(), parts[2].strip()
            if not is_bt_gamepad_name(name):
                continue
            paired = False
            trusted = False
            connected = False
            try:
                info = subprocess.check_output(["bluetoothctl", "info", mac], timeout=4, stderr=subprocess.STDOUT).decode("utf-8", errors="replace")
                for iline in info.splitlines():
                    s = iline.strip()
                    if s == "Paired: yes":
                        paired = True
                    elif s == "Trusted: yes":
                        trusted = True
                    elif s == "Connected: yes":
                        connected = True
            except Exception:
                pass
            if paired or trusted or connected:
                found.append({
                    "mac": mac,
                    "name": name,
                    "paired": paired,
                    "trusted": trusted,
                    "connected": connected,
                })
    except Exception:
        pass
    return found


list_paired_stadia_devices = list_paired_bt_gamepads


# ---------------------------------------------------------------------------
# Core Gamepad Router Service
# ---------------------------------------------------------------------------

class GamepadRouter(object):
    def __init__(self):
        self.targets = load_targets()
        self.state = load_state(self.targets)
        self.state_lock = threading.Lock()
        self.udp_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.udp_sock.bind(("0.0.0.0", UDP_PORT))
        self.udp_sock.settimeout(1.0)
        self.tx_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            self.tx_sock.setsockopt(socket.IPPROTO_IP, socket.IP_TOS, 0xB8)
        except Exception:
            pass
        self.seq = 1
        self.stop_evt = threading.Event()

        # Receiver telemetry
        self.rx_connected = False
        self.rx_device_name = None
        self.rx_device_path = None
        self.rx_vendor = None
        self.rx_product = None
        self.rx_packets_sent = 0
        self.rx_last_desc = None
        self.rx_force_rehello = threading.Event()
        self.bt_paired_cache = []
        self.bt_cache_ts = 0.0
        self.bt_pairing = {
            "active": False,
            "status": "idle",
            "mac": None,
            "name": None,
            "message": None,
            "startedAt": None,
            "finishedAt": None,
        }

        # Target telemetry
        self.uinput_lock = threading.Lock()
        self.uinput_fd = None
        self.uinput_desc = None
        self.uinput_desc_sig = None
        self.uinput_device_name = None
        self.uinput_source_node = None
        self.uinput_used_modern = None
        self.tx_packets_recv = 0
        self.tx_last_rx_ts = 0.0

        # Hotkey & auto-follow tracking
        self.held_keys = set()
        self.last_extra_tap_ts = 0.0
        self.last_chord_ts = 0.0
        self.mode_press_ts = None
        self.last_menu_toggle_ts = 0.0
        self.local_activity = detect_local_activity(self.targets)
        self.peer_activities = {}
        self.manual_override_until = 0.0

        self.mqtt = SimpleMqttClient(MQTT_HOST, MQTT_FALLBACK_HOST, MQTT_PORT, self._on_mqtt)

    def get_target_entry(self, target_id):
        for t in self.targets:
            if t.get("id") == target_id:
                return t
        return None

    def get_self_entry(self):
        return self.get_target_entry(NODE_ID) or {"id": NODE_ID, "label": NODE_ID, "roomId": None, "sunshineHost": False}

    def get_bt_paired(self, force=False):
        now = time.time()
        if force or now - self.bt_cache_ts > 15.0:
            self.bt_paired_cache = list_paired_stadia_devices()
            self.bt_cache_ts = now
        return self.bt_paired_cache

    def _next_seq(self):
        self.seq = (self.seq + 1) & 0xffff
        return self.seq

    def _send_pcgp(self, target_id, msg_type, payload_bytes):
        t = self.get_target_entry(target_id)
        if not t:
            return False
        ip = "127.0.0.1" if target_id == NODE_ID else t.get("ip")
        port = int(t.get("udpPort") or UDP_PORT)
        if not ip:
            return False
        pkt = pack_pcgp(msg_type, self._next_seq(), payload_bytes)
        try:
            self.tx_sock.sendto(pkt, (ip, port))
            return True
        except Exception:
            return False

    def publish_mqtt_status(self):
        st = self.get_status_dict(include_bt_refresh=False)
        self.mqtt.publish("pocketcloud/v1/gamepad/nodes/" + NODE_ID, st, retain=True)

    def publish_mqtt_event(self, ev_type, summary, data=None):
        env = {
            "v": 1,
            "id": "gp-" + str(int(time.time() * 1000)),
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "app": "pocket-gamepad",
            "domain": "gamepad",
            "type": ev_type,
            "actor": (data or {}).get("actor", "system"),
            "targetId": (data or {}).get("targetId"),
            "summary": summary,
            "data": data or {},
        }
        self.mqtt.publish("pocketcloud/v1/events/gamepad/" + ev_type, env, retain=False)

    def set_route(self, target_id, actor="user", propagate=True):
        target_entry = self.get_target_entry(target_id)
        if not target_entry:
            return False, "Unknown gamepad target '%s'" % target_id

        with self.state_lock:
            old_target = self.state.get("activeTargetId")
            mode = self.state.get("routingMode") or "auto"
            if mode not in ("auto", "manual"):
                mode = "auto"
            now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            self.state = {
                "activeTargetId": target_id,
                "routingMode": mode,
                "updatedAt": now_iso,
                "actor": actor,
            }
            save_state(self.state)

        if actor in ("cli", "home-hub", "game-caster", "mcp", "http") or str(actor).startswith("controller-"):
            self.manual_override_until = time.time() + 120.0

        if old_target and old_target != target_id and self.rx_connected:
            self._send_pcgp(old_target, MSG_RELEASE, json.dumps({"sourceNode": NODE_ID, "reason": "route-change"}).encode("utf-8"))
        if self.rx_connected and self.rx_last_desc:
            self.rx_force_rehello.set()

        if propagate:
            route_payload = {
                "activeTargetId": target_id,
                "receiverNodeId": NODE_ID if self.rx_connected else None,
                "updatedAt": self.state["updatedAt"],
                "actor": actor,
            }
            self.mqtt.publish("pocketcloud/v1/gamepad/route", route_payload, retain=True)
            self.publish_mqtt_event(
                "routed",
                "Gamepad routed to %s (%s)" % (target_id, actor),
                {"targetId": target_id, "previousTargetId": old_target, "actor": actor},
            )
            self._fanout_route(target_id, actor)

        self.publish_mqtt_status()
        return True, None

    def set_mode(self, mode, actor="user", propagate=True):
        mode = str(mode or "").strip().lower()
        if mode not in ("auto", "manual"):
            return False, "Invalid mode '%s' (must be 'auto' or 'manual')" % mode

        with self.state_lock:
            now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            self.state["routingMode"] = mode
            self.state["updatedAt"] = now_iso
            self.state["actor"] = actor
            save_state(self.state)

        if mode == "auto":
            self.manual_override_until = 0.0

        if propagate:
            mode_payload = {
                "mode": mode,
                "updatedAt": self.state["updatedAt"],
                "actor": actor,
            }
            self.mqtt.publish("pocketcloud/v1/gamepad/mode", mode_payload, retain=True)
            self.publish_mqtt_event(
                "mode",
                "Gamepad routing mode set to %s (%s)" % (mode, actor),
                {"mode": mode, "actor": actor},
            )
            self._fanout_mode(mode, actor)

        self.publish_mqtt_status()
        return True, None

    def _fanout_mode(self, mode, actor):
        def _send(peer):
            ip = peer.get("ip")
            port = int(peer.get("httpPort") or HTTP_PORT)
            if not ip or peer.get("id") == NODE_ID:
                return
            url = "http://%s:%d/mode" % (ip, port)
            body = json.dumps({"mode": mode, "actor": actor, "propagate": False}).encode("utf-8")
            headers = {"Content-Type": "application/json"}
            if CLUSTER_TOKEN:
                headers["X-Cluster-Token"] = CLUSTER_TOKEN
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            try:
                urllib.request.urlopen(req, timeout=2.0).read()
            except Exception:
                pass

        for peer in self.targets:
            if peer.get("id") != NODE_ID:
                threading.Thread(target=_send, args=(peer,), daemon=True).start()

    def _fanout_route(self, target_id, actor):
        def _send(peer):
            ip = peer.get("ip")
            port = int(peer.get("httpPort") or HTTP_PORT)
            if not ip or peer.get("id") == NODE_ID:
                return
            url = "http://%s:%d/route" % (ip, port)
            body = json.dumps({"targetId": target_id, "actor": actor, "propagate": False}).encode("utf-8")
            headers = {"Content-Type": "application/json"}
            if CLUSTER_TOKEN:
                headers["X-Cluster-Token"] = CLUSTER_TOKEN
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            try:
                urllib.request.urlopen(req, timeout=2.0).read()
            except Exception:
                pass

        for peer in self.targets:
            if peer.get("id") != NODE_ID:
                threading.Thread(target=_send, args=(peer,), daemon=True).start()

    def cycle_target(self, step=1, actor="controller-hotkey"):
        ids = [t["id"] for t in self.targets if t.get("id")]
        if not ids:
            return
        with self.state_lock:
            cur = self.state.get("activeTargetId")
        idx = ids.index(cur) if cur in ids else 0
        nxt = ids[(idx + step) % len(ids)]
        if nxt != cur:
            self.set_route(nxt, actor=actor, propagate=True)

    def _on_mqtt(self, topic, message):
        if topic == "$SYS/connected":
            self.publish_mqtt_status()
            return
        if topic == "pocketcloud/v1/cmd/gamepad/route":
            try:
                data = json.loads(message)
                params = data.get("params") if isinstance(data.get("params"), dict) else data
                tid = params.get("targetId") or data.get("targetId")
                actor = params.get("actor") or data.get("actor") or "mqtt"
                if tid:
                    self.set_route(tid, actor=actor, propagate=True)
            except Exception:
                pass
        elif topic == "pocketcloud/v1/gamepad/route":
            try:
                data = json.loads(message)
                tid = data.get("activeTargetId")
                actor = data.get("actor") or "mqtt-sync"
                if tid:
                    with self.state_lock:
                        cur = self.state.get("activeTargetId")
                    if tid != cur:
                        self.set_route(tid, actor=actor, propagate=False)
            except Exception:
                pass
        elif topic == "pocketcloud/v1/cmd/gamepad/mode":
            try:
                data = json.loads(message)
                params = data.get("params") if isinstance(data.get("params"), dict) else data
                mode = params.get("mode") or data.get("mode")
                actor = params.get("actor") or data.get("actor") or "mqtt"
                if mode:
                    self.set_mode(mode, actor=actor, propagate=True)
            except Exception:
                pass
        elif topic == "pocketcloud/v1/gamepad/mode":
            try:
                data = json.loads(message)
                mode = data.get("mode")
                actor = data.get("actor") or "mqtt-sync"
                if mode:
                    with self.state_lock:
                        cur = self.state.get("routingMode")
                    if mode != cur:
                        self.set_mode(mode, actor=actor, propagate=False)
            except Exception:
                pass
        elif topic.startswith("pocketcloud/v1/gamepad/nodes/"):
            peer_id = topic.split("/")[-1]
            if peer_id and peer_id != NODE_ID:
                try:
                    data = json.loads(message)
                    act = data.get("activity")
                    if isinstance(act, dict):
                        self.peer_activities[peer_id] = {
                            "activity": act,
                            "ts": time.time(),
                        }
                except Exception:
                    pass

    def get_status_dict(self, include_bt_refresh=True):
        me = self.get_self_entry()
        with self.state_lock:
            active_id = self.state.get("activeTargetId")
            routing_mode = self.state.get("routingMode") or "auto"
            updated_at = self.state.get("updatedAt")
            actor = self.state.get("actor")
        with self.uinput_lock:
            v_active = self.uinput_fd is not None
            v_name = self.uinput_device_name
            v_src = self.uinput_source_node
            v_modern = self.uinput_used_modern
            last_ago = int((time.time() - self.tx_last_rx_ts) * 1000) if self.tx_last_rx_ts > 0 else None
        bt_paired = self.get_bt_paired(force=include_bt_refresh and not self.bt_paired_cache)
        return {
            "ok": True,
            "nodeId": NODE_ID,
            "label": me.get("label") or NODE_ID,
            "roomId": me.get("roomId"),
            "sunshineHost": bool(me.get("sunshineHost")),
            "udpPort": UDP_PORT,
            "httpPort": HTTP_PORT,
            "archBits": 64 if IS_64BIT else 32,
            "activeTargetId": active_id,
            "routingMode": routing_mode,
            "activity": dict(self.local_activity),
            "routeUpdatedAt": updated_at,
            "routeActor": actor,
            "mqttConnected": self.mqtt.connected,
            "mqttHost": self.mqtt.active_host,
            "receiver": {
                "connected": self.rx_connected,
                "deviceName": self.rx_device_name,
                "devicePath": self.rx_device_path,
                "vendor": self.rx_vendor,
                "product": self.rx_product,
                "packetsSent": self.rx_packets_sent,
                "btPairedStadia": bt_paired,
                "btPairedControllers": bt_paired,
                "btPairing": dict(self.bt_pairing),
            },
            "target": {
                "virtualActive": v_active,
                "deviceName": v_name,
                "sourceNode": v_src,
                "usedModernUinput": v_modern,
                "packetsRecv": self.tx_packets_recv,
                "lastPacketAgoMs": last_ago,
            },
            "targets": self.targets,
        }

    # -----------------------------------------------------------------------
    # Target thread (UDP :47821 -> /dev/uinput)
    # -----------------------------------------------------------------------

    def _target_loop(self):
        last_watchdog = time.time()
        while not self.stop_evt.is_set():
            try:
                raw, _addr = self.udp_sock.recvfrom(65535)
                pkt = unpack_pcgp(raw)
                if pkt is None:
                    continue
                msg_type, _seq, payload = pkt
                if msg_type == MSG_HELLO:
                    desc = json.loads(payload.decode("utf-8"))
                    sig = json.dumps({
                        "name": desc.get("name"),
                        "vendor": desc.get("vendor"),
                        "product": desc.get("product"),
                        "version": desc.get("version"),
                        "keyBits": desc.get("keyBits"),
                        "absAxes": desc.get("absAxes"),
                    }, sort_keys=True)
                    with self.uinput_lock:
                        if self.uinput_fd is not None and self.uinput_desc_sig == sig:
                            self.uinput_source_node = desc.get("sourceNode")
                            self.tx_last_rx_ts = time.time()
                        else:
                            if self.uinput_fd is not None:
                                destroy_uinput_device(self.uinput_fd)
                                self.uinput_fd = None
                            fd, used_modern = create_uinput_device(desc)
                            self.uinput_fd = fd
                            self.uinput_desc = desc
                            self.uinput_desc_sig = sig
                            self.uinput_device_name = desc.get("name")
                            self.uinput_source_node = desc.get("sourceNode")
                            self.uinput_used_modern = used_modern
                            self.tx_last_rx_ts = time.time()
                    self.publish_mqtt_status()

                elif msg_type == MSG_INPUT_BATCH:
                    count = len(payload) // WIRE_EVENT_SIZE
                    if count > 0:
                        events = []
                        for i in range(count):
                            ev_type, code, value = struct.unpack_from(WIRE_EVENT_FMT, payload, i * WIRE_EVENT_SIZE)
                            events.append((ev_type, code, value))
                        with self.uinput_lock:
                            if self.uinput_fd is not None:
                                write_uinput_events(self.uinput_fd, events)
                                self.tx_packets_recv += 1
                                self.tx_last_rx_ts = time.time()

                elif msg_type == MSG_HEARTBEAT:
                    with self.uinput_lock:
                        if self.uinput_fd is not None:
                            self.tx_last_rx_ts = time.time()

                elif msg_type == MSG_RELEASE:
                    reason = "route-change"
                    try:
                        rel_data = json.loads(payload.decode("utf-8")) if payload else {}
                        if isinstance(rel_data, dict) and rel_data.get("reason"):
                            reason = str(rel_data.get("reason"))
                    except Exception:
                        pass
                    with self.uinput_lock:
                        if self.uinput_fd is not None:
                            if reason == "disconnect":
                                reset_uinput_neutral(self.uinput_fd, self.uinput_desc)
                                self.tx_last_rx_ts = time.time()
                            else:
                                destroy_uinput_device(self.uinput_fd)
                                self.uinput_fd = None
                                self.uinput_desc = None
                                self.uinput_desc_sig = None
                                self.uinput_device_name = None
                                self.uinput_source_node = None
                    self.publish_mqtt_status()

            except socket.timeout:
                pass
            except Exception:
                pass

            now = time.time()
            if now - last_watchdog >= 2.0:
                last_watchdog = now
                expired = False
                with self.uinput_lock:
                    if self.uinput_fd is not None and self.tx_last_rx_ts > 0 and (now - self.tx_last_rx_ts) > 300.0:
                        destroy_uinput_device(self.uinput_fd)
                        self.uinput_fd = None
                        self.uinput_desc = None
                        self.uinput_desc_sig = None
                        self.uinput_device_name = None
                        self.uinput_source_node = None
                        expired = True
                if expired:
                    self.publish_mqtt_status()

    # -----------------------------------------------------------------------
    # Receiver thread (physical evdev -> UDP :47821)
    # -----------------------------------------------------------------------

    def _trigger_remote_game_menu(self):
        menu_ip = os.environ.get("GAME_MENU_HOST", "").strip()
        if not menu_ip:
            sunshine = [t for t in self.targets if t.get("sunshineHost") and t.get("ip")]
            if sunshine:
                menu_ip = str(sunshine[0].get("ip"))
        if not menu_ip:
            return
        url = "http://%s:47825/toggle" % menu_ip

        def _post():
            try:
                req = urllib.request.Request(
                    url,
                    data=b"{}",
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                urllib.request.urlopen(req, timeout=2.0).read()
            except Exception:
                pass

        threading.Thread(target=_post, daemon=True).start()

    def _process_hotkey_and_filter(self, events):
        out = []
        now = time.time()
        local_moonlight = (
            self.local_activity.get("kind") == "moonlight_client"
            and self.local_activity.get("preferredTargetId") == NODE_ID
        )
        for ev_type, code, value in events:
            if ev_type == EV_KEY and code == BTN_MODE and local_moonlight:
                if value == 1:
                    self.mode_press_ts = now
                elif value == 0:
                    t0 = self.mode_press_ts
                    self.mode_press_ts = None
                    if t0 is not None:
                        held = now - t0
                        if 0.01 <= held <= 1.5 and (now - self.last_menu_toggle_ts) >= 0.4:
                            self.last_menu_toggle_ts = now
                            self._trigger_remote_game_menu()
                continue
            if ev_type == EV_KEY:
                if value == 1:
                    self.held_keys.add(code)
                    # Deliberate 3-button thumbstick chord: L3 + R3 + R1/L1
                    if BTN_THUMBL in self.held_keys and BTN_THUMBR in self.held_keys and (now - self.last_chord_ts) > 0.6:
                        if code == BTN_TR:
                            self.last_chord_ts = now
                            self.cycle_target(1, actor="controller-chord")
                            continue
                        if code == BTN_TL:
                            self.last_chord_ts = now
                            self.cycle_target(-1, actor="controller-chord")
                            continue
                elif value == 0:
                    self.held_keys.discard(code)
            out.append((ev_type, code, value))
        return out

    def _close_pad(self, entry):
        fd = entry.get("fd")
        if fd is not None:
            try:
                fcntl.ioctl(fd, EVIOCGRAB, 0)
            except Exception:
                pass
            try:
                os.close(fd)
            except Exception:
                pass

    def _activate_pad(self, path, entry, send_hello_now=False):
        desc = entry["desc"]
        desc_payload = dict(desc)
        desc_payload["sourceNode"] = NODE_ID
        self.rx_connected = True
        self.rx_device_name = desc["name"]
        self.rx_device_path = path
        self.rx_vendor = "0x%04x" % desc["vendor"]
        self.rx_product = "0x%04x" % desc["product"]
        self.rx_last_desc = desc_payload
        self.held_keys.clear()
        if send_hello_now:
            with self.state_lock:
                target_id = self.state.get("activeTargetId")
            self._send_pcgp(target_id, MSG_HELLO, json.dumps(desc_payload).encode("utf-8"))
        else:
            self.rx_force_rehello.set()
        self.publish_mqtt_event(
            "connected",
            "Controller '%s' connected on %s" % (desc["name"], NODE_ID),
            {"receiverNodeId": NODE_ID, "deviceName": desc["name"]},
        )
        self.publish_mqtt_status()

    def _clear_active_pad(self):
        with self.state_lock:
            cur_target = self.state.get("activeTargetId")
        self._send_pcgp(cur_target, MSG_RELEASE, json.dumps({"sourceNode": NODE_ID, "reason": "disconnect"}).encode("utf-8"))
        self.rx_connected = False
        self.rx_device_name = None
        self.rx_device_path = None
        self.rx_vendor = None
        self.rx_product = None
        self.rx_last_desc = None
        self.held_keys.clear()
        self.publish_mqtt_status()

    def _receiver_loop(self):
        open_pads = {}
        active_path = None
        last_scan = 0.0
        last_hb = 0.0
        last_dev_mtime = 0
        try:
            while not self.stop_evt.is_set():
                now = time.time()
                dev_changed = False
                try:
                    cur_mtime = os.stat("/dev/input").st_mtime_ns
                    if cur_mtime != last_dev_mtime:
                        dev_changed = True
                        last_dev_mtime = cur_mtime
                except OSError:
                    pass
                if (not open_pads and (now - last_scan >= 1.5)) or dev_changed:
                    last_scan = now
                    # Drop disappeared paths
                    for p in list(open_pads.keys()):
                        if not os.path.exists(p):
                            self._close_pad(open_pads.pop(p))
                            if p == active_path:
                                active_path = None

                    # Discover and grab newly appeared physical gamepads
                    newly_added = []
                    for desc in scan_physical_gamepads():
                        p = desc["path"]
                        if p in open_pads:
                            continue
                        fd = None
                        try:
                            fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK)
                            try:
                                fcntl.ioctl(fd, EVIOCGRAB, 1)
                            except Exception:
                                pass
                            open_pads[p] = {"fd": fd, "desc": desc, "buf": b""}
                            newly_added.append(p)
                        except OSError:
                            if fd is not None:
                                try:
                                    os.close(fd)
                                except Exception:
                                    pass

                    if active_path is None and open_pads:
                        chosen = newly_added[-1] if newly_added else sorted(open_pads.keys())[-1]
                        active_path = chosen
                        self._activate_pad(active_path, open_pads[active_path], send_hello_now=False)
                        last_hb = 0.0
                    elif active_path is None and self.rx_connected:
                        self._clear_active_pad()

                if not open_pads:
                    time.sleep(1.0)
                    continue

                with self.state_lock:
                    target_id = self.state.get("activeTargetId")

                if active_path is not None and active_path in open_pads:
                    if self.rx_force_rehello.is_set():
                        self.rx_force_rehello.clear()
                        self._send_pcgp(target_id, MSG_HELLO, json.dumps(self.rx_last_desc).encode("utf-8"))
                        last_hb = now
                    elif now - last_hb >= 2.0:
                        self._send_pcgp(target_id, MSG_HEARTBEAT, b"")
                        last_hb = now

                fd_to_path = {entry["fd"]: p for p, entry in open_pads.items()}
                try:
                    ready, _, _ = select.select(list(fd_to_path.keys()), [], [], 0.05)
                except (OSError, ValueError):
                    ready = []

                for rfd in ready:
                    p = fd_to_path.get(rfd)
                    entry = open_pads.get(p)
                    if not entry:
                        continue
                    chunk = b""
                    eof = False
                    while True:
                        try:
                            part = os.read(rfd, EVENT_SIZE * 64)
                        except BlockingIOError:
                            break
                        except OSError:
                            eof = True
                            break
                        if not part:
                            eof = True
                            break
                        chunk += part
                        if len(part) < EVENT_SIZE * 64:
                            break
                    if eof and not chunk:
                        self._close_pad(open_pads.pop(p))
                        if p == active_path:
                            if open_pads:
                                active_path = sorted(open_pads.keys())[-1]
                                self._activate_pad(active_path, open_pads[active_path], send_hello_now=False)
                                last_hb = 0.0
                            else:
                                active_path = None
                                self._clear_active_pad()
                        continue

                    entry["buf"] += chunk
                    raw_events = []
                    while len(entry["buf"]) >= EVENT_SIZE:
                        ev_tuple = struct.unpack_from(EVENT_FMT, entry["buf"], 0)
                        entry["buf"] = entry["buf"][EVENT_SIZE:]
                        ev_type, code, value = ev_tuple[2], ev_tuple[3], ev_tuple[4]
                        raw_events.append((ev_type, code, value))

                    if not raw_events:
                        continue

                    if p != active_path:
                        has_real_input = any(t in (EV_KEY, EV_ABS) for (t, _c, _v) in raw_events)
                        if not has_real_input:
                            continue
                        active_path = p
                        self._activate_pad(active_path, entry, send_hello_now=True)
                        last_hb = time.time()

                    filtered = self._process_hotkey_and_filter(raw_events)
                    if filtered:
                        with self.state_lock:
                            cur_target = self.state.get("activeTargetId")
                        packed = b"".join([struct.pack(WIRE_EVENT_FMT, t, c, v) for (t, c, v) in filtered])
                        if self._send_pcgp(cur_target, MSG_INPUT_BATCH, packed):
                            self.rx_packets_sent += 1
        finally:
            for p in list(open_pads.keys()):
                self._close_pad(open_pads.pop(p))
            if self.rx_connected:
                self._clear_active_pad()

    # -----------------------------------------------------------------------
    # Bluetooth pairing & test injection
    # -----------------------------------------------------------------------

    def start_bt_pair(self, timeout_sec=30, target_mac=None):
        if self.bt_pairing.get("active"):
            return dict(self.bt_pairing)
        timeout_sec = max(10, min(90, int(timeout_sec or 30)))
        wanted_mac = str(target_mac or "").strip().lower() or None
        self.bt_pairing = {
            "active": True,
            "status": "scanning",
            "mac": None,
            "name": None,
            "message": "Put your Bluetooth controller in pairing mode (8BitDo: hold Pair 3s; Stadia: hold Y + Stadia 2s)...",
            "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "finishedAt": None,
        }
        self.publish_mqtt_status()

        def _worker():
            proc = None
            try:
                proc = subprocess.Popen(
                    ["bluetoothctl"],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                )
                proc.stdin.write(b"power on\nagent NoInputNoOutput\ndefault-agent\nscan on\n")
                proc.stdin.flush()

                found_mac = None
                found_name = None
                deadline = time.time() + timeout_sec
                while time.time() < deadline and not self.stop_evt.is_set():
                    r, _, _ = select.select([proc.stdout], [], [], 0.5)
                    if not r:
                        continue
                    line = proc.stdout.readline().decode("utf-8", errors="replace").strip()
                    if "Device " not in line:
                        continue
                    parts = line.split("Device ", 1)[1].split(" ", 1)
                    mac = parts[0].strip()
                    name = parts[1].strip() if len(parts) > 1 else ""
                    if len(mac) != 17 or mac.count(":") != 5:
                        continue
                    if (wanted_mac and mac.lower() == wanted_mac) or (not wanted_mac and is_bt_gamepad_name(name)):
                        found_mac = mac
                        found_name = name or mac
                        break

                if not found_mac:
                    try:
                        proc.stdin.write(b"scan off\nquit\n")
                        proc.stdin.flush()
                    except Exception:
                        pass
                    self.bt_pairing.update({
                        "active": False,
                        "status": "timeout",
                        "message": "No Bluetooth controller discovered within %ds." % timeout_sec,
                        "finishedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    })
                    self.publish_mqtt_status()
                    return

                self.bt_pairing.update({
                    "status": "pairing",
                    "mac": found_mac,
                    "name": found_name,
                    "message": "Found %s (%s), stopping scan & bonding..." % (found_name, found_mac),
                })
                # Stop LE scan BEFORE pair so BlueZ 5.66 completes LTK bonding cleanly
                proc.stdin.write(b"scan off\n")
                proc.stdin.flush()
                time.sleep(0.35)
                pair_log = []
                pair_done = False
                for attempt in range(2):
                    proc.stdin.write(("pair %s\n" % found_mac).encode("utf-8"))
                    proc.stdin.flush()
                    pair_deadline = time.time() + 12.0
                    attempt_failed = False
                    while time.time() < pair_deadline and not self.stop_evt.is_set():
                        r, _, _ = select.select([proc.stdout], [], [], 0.35)
                        if not r:
                            continue
                        ln = proc.stdout.readline().decode("utf-8", errors="replace").strip()
                        if ln:
                            pair_log.append(ln)
                        low = ln.lower()
                        if "confirm passkey" in low or "authorize service" in low or "request confirmation" in low:
                            try:
                                proc.stdin.write(b"yes\n")
                                proc.stdin.flush()
                            except Exception:
                                pass
                        if "Pairing successful" in ln or "Bonded: yes" in ln or "AlreadyExists" in ln:
                            pair_done = True
                            break
                        if "Failed to pair" in ln or ("Authentication" in ln and "Failed" in ln):
                            attempt_failed = True
                            break
                    if pair_done:
                        break
                    if attempt == 0 and attempt_failed:
                        time.sleep(0.6)

                proc.stdin.write(("trust %s\nconnect %s\n" % (found_mac, found_mac)).encode("utf-8"))
                proc.stdin.flush()
                conn_deadline = time.time() + 8.0
                while time.time() < conn_deadline and not self.stop_evt.is_set():
                    r, _, _ = select.select([proc.stdout], [], [], 0.35)
                    if not r:
                        continue
                    ln = proc.stdout.readline().decode("utf-8", errors="replace").strip()
                    if ln:
                        pair_log.append(ln)
                    low = ln.lower()
                    if "confirm passkey" in low or "authorize service" in low or "request confirmation" in low:
                        try:
                            proc.stdin.write(b"yes\n")
                            proc.stdin.flush()
                        except Exception:
                            pass
                    if "Connection successful" in ln or "Connected: yes" in ln or "Failed to connect" in ln:
                        break

                try:
                    proc.stdin.write(b"quit\n")
                    proc.stdin.flush()
                    proc.wait(timeout=3)
                except Exception:
                    pass

                out_str = "\n".join(pair_log)
                paired_list = self.get_bt_paired(force=True)
                ok_pair = any(d["mac"].lower() == found_mac.lower() and d.get("paired") for d in paired_list) or pair_done
                self.bt_pairing.update({
                    "active": False,
                    "status": "paired" if ok_pair else "failed",
                    "mac": found_mac,
                    "name": found_name,
                    "message": "Bonded, paired, and trusted %s (%s)" % (found_name, found_mac) if ok_pair else out_str[-240:],
                    "finishedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                })
                self.publish_mqtt_status()
            except Exception as exc:
                self.bt_pairing.update({
                    "active": False,
                    "status": "error",
                    "message": str(exc),
                    "finishedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                })
                self.publish_mqtt_status()
            finally:
                if proc is not None and proc.poll() is None:
                    try:
                        proc.terminate()
                    except Exception:
                        pass

        threading.Thread(target=_worker, daemon=True).start()
        return dict(self.bt_pairing)

    def connect_bt(self, mac=None):
        if not mac:
            paired = self.get_bt_paired(force=True)
            if not paired:
                return {"ok": False, "error": "No paired Stadia controller found on " + NODE_ID}
            mac = paired[0]["mac"]
        try:
            out = subprocess.check_output(["bluetoothctl", "connect", mac], timeout=12, stderr=subprocess.STDOUT).decode("utf-8", errors="replace")
            self.get_bt_paired(force=True)
            self.publish_mqtt_status()
            return {"ok": "Connection successful" in out or "Connected: yes" in out, "mac": mac, "output": out.strip()}
        except Exception as exc:
            return {"ok": False, "mac": mac, "error": str(exc)}

    def run_synthetic_test(self, target_id, hold_sec=1.2):
        t = self.get_target_entry(target_id)
        if not t:
            return {"ok": False, "error": "Unknown targetId '%s'" % target_id}
        desc = dict(STADIA_DEFAULT_PROFILE)
        desc["sourceNode"] = NODE_ID
        if not self._send_pcgp(target_id, MSG_HELLO, json.dumps(desc).encode("utf-8")):
            return {"ok": False, "error": "Failed to send HELLO to " + target_id}
        time.sleep(0.15)
        batch = struct.pack(WIRE_EVENT_FMT, EV_KEY, BTN_SOUTH, 1) + struct.pack(WIRE_EVENT_FMT, EV_SYN, SYN_REPORT, 0)
        self._send_pcgp(target_id, MSG_INPUT_BATCH, batch)
        time.sleep(0.1)
        rel_batch = struct.pack(WIRE_EVENT_FMT, EV_KEY, BTN_SOUTH, 0) + struct.pack(WIRE_EVENT_FMT, EV_SYN, SYN_REPORT, 0)
        self._send_pcgp(target_id, MSG_INPUT_BATCH, rel_batch)

        hold_sec = max(0.3, min(5.0, float(hold_sec or 1.2)))
        time.sleep(hold_sec)

        target_status = None
        ip = "127.0.0.1" if target_id == NODE_ID else t.get("ip")
        port = int(t.get("httpPort") or HTTP_PORT)
        try:
            with urllib.request.urlopen("http://%s:%d/status" % (ip, port), timeout=3.0) as resp:
                target_status = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            target_status = {"error": str(exc)}

        self._send_pcgp(target_id, MSG_RELEASE, json.dumps({"sourceNode": NODE_ID}).encode("utf-8"))
        time.sleep(0.15)
        return {
            "ok": bool(target_status and target_status.get("target", {}).get("virtualActive")),
            "sourceNode": NODE_ID,
            "targetId": target_id,
            "targetDuringTest": target_status.get("target") if isinstance(target_status, dict) else target_status,
        }

    def _activity_loop(self):
        candidate_target = None
        candidate_ticks = 0
        while not self.stop_evt.is_set():
            time.sleep(2.0)
            try:
                prev = self.local_activity
                cur = detect_local_activity(self.targets)
                self.local_activity = cur
                if cur.get("kind") != prev.get("kind") or cur.get("score") != prev.get("score"):
                    self.publish_mqtt_status()

                with self.state_lock:
                    mode = self.state.get("routingMode") or "auto"
                    active_target = self.state.get("activeTargetId")

                if not self.rx_connected or mode != "auto" or time.time() < self.manual_override_until:
                    candidate_target = None
                    candidate_ticks = 0
                    continue

                now = time.time()
                candidates = []
                if cur.get("score", 0) >= 50 and cur.get("preferredTargetId"):
                    candidates.append((NODE_ID, cur))
                for pid, entry in list(self.peer_activities.items()):
                    if now - entry.get("ts", 0) <= 60.0:
                        act = entry.get("activity") or {}
                        if act.get("score", 0) >= 50 and act.get("preferredTargetId"):
                            candidates.append((pid, act))

                valid_ids = set([t.get("id") for t in self.targets if t.get("id")])
                best_target = None
                best_rank = (-1, -1, -1)
                for src_id, act in candidates:
                    pref = act.get("preferredTargetId")
                    if pref not in valid_ids:
                        continue
                    t_entry = self.get_target_entry(pref) or {}
                    rank = (
                        int(act.get("score", 0)),
                        1 if t_entry.get("sunshineHost") else 0,
                        1 if src_id == NODE_ID else 0,
                    )
                    if rank > best_rank:
                        best_rank = rank
                        best_target = pref

                if best_target and best_target != active_target:
                    if candidate_target == best_target:
                        candidate_ticks += 1
                    else:
                        candidate_target = best_target
                        candidate_ticks = 1
                    if candidate_ticks >= 2:
                        self.set_route(best_target, actor="auto-follow", propagate=True)
                        candidate_target = None
                        candidate_ticks = 0
                else:
                    candidate_target = None
                    candidate_ticks = 0
            except Exception:
                pass

    def start(self):
        self.mqtt.start()
        threading.Thread(target=self._target_loop, daemon=True).start()
        threading.Thread(target=self._receiver_loop, daemon=True).start()
        threading.Thread(target=self._activity_loop, daemon=True).start()

        def _periodic_status():
            while not self.stop_evt.is_set():
                time.sleep(30.0)
                self.publish_mqtt_status()

        threading.Thread(target=_periodic_status, daemon=True).start()

    def stop(self):
        self.stop_evt.set()
        self.mqtt.stop()
        with self.uinput_lock:
            destroy_uinput_device(self.uinput_fd)
            self.uinput_fd = None
        try:
            self.udp_sock.close()
        except Exception:
            pass


# ---------------------------------------------------------------------------
# HTTP Server
# ---------------------------------------------------------------------------

class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def make_handler(router):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def _send_json(self, code, obj):
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self):
            ln = int(self.headers.get("Content-Length") or "0")
            if ln <= 0:
                return {}
            raw = self.rfile.read(min(ln, 1024 * 1024))
            return json.loads(raw.decode("utf-8")) if raw else {}

        def _check_auth(self):
            if not CLUSTER_TOKEN:
                return True
            hdr = self.headers.get("X-Cluster-Token", "")
            return hmac.compare_digest(str(hdr or ""), str(CLUSTER_TOKEN))

        def do_GET(self):
            if self.path.split("?", 1)[0] == "/status":
                self._send_json(200, router.get_status_dict())
            else:
                self._send_json(404, {"ok": False, "error": "Not found"})

        def do_POST(self):
            if not self._check_auth():
                self._send_json(401, {"ok": False, "error": "Unauthorized"})
                return
            p = self.path.split("?", 1)[0]
            try:
                body = self._read_json()
            except Exception:
                self._send_json(400, {"ok": False, "error": "Invalid JSON"})
                return

            if p == "/route":
                tid = body.get("targetId")
                actor = body.get("actor") or "http"
                propagate = body.get("propagate", True)
                ok, err = router.set_route(tid, actor=actor, propagate=bool(propagate))
                if not ok:
                    self._send_json(400, {"ok": False, "error": err})
                    return
                self._send_json(200, router.get_status_dict(include_bt_refresh=False))
                return

            if p == "/mode":
                mode = body.get("mode")
                actor = body.get("actor") or "http"
                propagate = body.get("propagate", True)
                ok, err = router.set_mode(mode, actor=actor, propagate=bool(propagate))
                if not ok:
                    self._send_json(400, {"ok": False, "error": err})
                    return
                self._send_json(200, router.get_status_dict(include_bt_refresh=False))
                return

            if p == "/bt/pair":
                res = router.start_bt_pair(body.get("timeoutSec", 30), body.get("mac"))
                self._send_json(202, {"ok": True, "pairing": res})
                return

            if p == "/bt/connect":
                res = router.connect_bt(body.get("mac"))
                self._send_json(200 if res.get("ok") else 400, res)
                return

            if p == "/test":
                tid = body.get("targetId") or router.state.get("activeTargetId")
                hold_sec = body.get("holdSec", 1.2)
                res = router.run_synthetic_test(tid, hold_sec=hold_sec)
                self._send_json(200 if res.get("ok") else 500, res)
                return

            self._send_json(404, {"ok": False, "error": "Not found"})

    return Handler


def main():
    router = GamepadRouter()
    router.start()
    server = ThreadingHTTPServer(("0.0.0.0", HTTP_PORT), make_handler(router))

    def _sig(_signum, _frame):
        router.stop()
        sys.exit(0)

    signal.signal(signal.SIGTERM, _sig)
    signal.signal(signal.SIGINT, _sig)

    try:
        server.serve_forever()
    finally:
        router.stop()


if __name__ == "__main__":
    main()
