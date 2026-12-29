#!/usr/bin/env python3
"""Pocket Cloud BLE Lights Bridge (pocket-ble-lights).

Zero-pip Python 3.7+ daemon using BlueZ D-Bus (python3-dbus + PyGObject GLib)
and an embedded stdlib MQTT 3.1.1 client with Last Will & Testament.

Bridges Surplife / Zengge IOTBT SPI BLE LED controllers (e.g. Christmas Star)
into Pocket Cloud MQTT (pocketcloud/v1/ble-lights/<id>/{set,state,availability}),
Home Assistant MQTT Discovery, and a local HTTP status/control API on :47825.
"""

import http.server
import json
import os
import signal
import socket
import socketserver
import struct
import sys
import threading
import time
import urllib.parse
import urllib.request

try:
    import dbus
    import dbus.mainloop.glib
    from gi.repository import GLib
    HAS_DBUS = True
except Exception as _dbus_err:
    dbus = None
    GLib = None
    HAS_DBUS = False
    _DBUS_IMPORT_ERR = str(_dbus_err)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import surplife_protocol as proto


HOME = os.path.expanduser("~")
CLUSTER_DIR = os.path.join(HOME, ".cluster")
CONFIG_FILE = os.path.join(CLUSTER_DIR, "ble-lights.json")
SITE_CONFIG_FILE = os.path.join(CLUSTER_DIR, "site-config.json")
PEERS_FILE = os.path.join(CLUSTER_DIR, "peers.json")

NODE_ID = os.environ.get("NODE_ID", "").strip() or socket.gethostname()
CLUSTER_AGENT_URL = os.environ.get("CLUSTER_AGENT_URL", "http://127.0.0.1:8080").strip().rstrip("/")
HTTP_PORT = int(os.environ.get("BLE_LIGHTS_HTTP_PORT", "47825"))
MQTT_PORT = int(os.environ.get("MQTT_PORT", "1883"))
BLUEZ_ADAPTER = os.environ.get("BLE_ADAPTER", "hci0").strip() or "hci0"
BLE_PROBE_INTERVAL_SEC = float(os.environ.get("BLE_PROBE_INTERVAL_SEC", "60"))
BLE_PROBE_TIMEOUT_SEC = float(os.environ.get("BLE_PROBE_TIMEOUT_SEC", "5"))

DEFAULT_DEVICE = {
    "id": "christmas-star",
    "name": "Christmas Star",
    "mac": os.environ.get("BLE_LIGHTS_MAC", "").strip().upper(),
    "roomId": "sitting_room",
    "segmentCount": 20,
}


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def log(msg):
    ts = time.strftime("%H:%M:%S")
    sys.stdout.write("[ble-lights %s] %s\n" % (ts, msg))
    sys.stdout.flush()


def load_site_endpoints():
    if os.path.exists(SITE_CONFIG_FILE):
        try:
            with open(SITE_CONFIG_FILE, "r") as f:
                data = json.load(f)
                if isinstance(data, dict) and isinstance(data.get("endpoints"), dict):
                    return data["endpoints"]
        except Exception:
            pass
    return {}


def _clean_host_value(val):
    s = str(val or "").strip()
    if not s or s.lower() in ("unknown", "null", "none", "undefined"):
        return ""
    return s


def _extract_url_host(raw_url):
    s = _clean_host_value(raw_url)
    if not s:
        return ""
    try:
        parsed = urllib.parse.urlparse(s if "://" in s else "http://" + s)
        return _clean_host_value(parsed.hostname or "")
    except Exception:
        return ""


def _append_unique_host(out, val):
    h = _clean_host_value(val)
    if h and h not in out:
        out.append(h)


def discover_cluster_mqtt_hosts(agent_url=None, timeout_sec=2.5):
    base = str(agent_url if agent_url is not None else CLUSTER_AGENT_URL or "").strip().rstrip("/")
    if not base:
        return []
    try:
        req = urllib.request.Request(base + "/api/cluster/overview", method="GET")
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
        overview = json.loads(raw)
    except Exception:
        return []
    apps = overview.get("apps") if isinstance(overview, dict) else None
    if not isinstance(apps, list):
        return []
    hosts = []
    for app in apps:
        if not isinstance(app, dict):
            continue
        name = str(app.get("name") or "").strip().lower()
        cname = str(app.get("containerName") or "").strip().lower()
        if name not in ("mosquitto", "mqtt") and cname not in ("mosquitto", "mqtt"):
            continue
        instances = app.get("instances")
        if not isinstance(instances, list):
            continue
        for inst in instances:
            if not isinstance(inst, dict):
                continue
            if not inst.get("online") or inst.get("state") != "run":
                continue
            for key in ("nodeId", "mdnsHost", "tailscaleIp", "lanIp"):
                _append_unique_host(hosts, inst.get(key))
    return hosts


def load_peer_hosts(target_ids=(), peers_file=None):
    path = peers_file or PEERS_FILE
    if not os.path.exists(path):
        return []
    try:
        with open(path, "r") as f:
            data = json.load(f)
    except Exception:
        return []
    peers = data.get("peers") if isinstance(data, dict) else data
    if not isinstance(peers, list):
        return []
    targets = set(str(t).strip().lower() for t in target_ids if t)
    hosts = []
    for p in peers:
        if not isinstance(p, dict):
            continue
        pid = _clean_host_value(p.get("id") or p.get("nodeId"))
        if targets and pid.lower() not in targets:
            continue
        for val in (pid, p.get("mdnsHost"), p.get("tailscaleIp"), p.get("lanIp")):
            _append_unique_host(hosts, val)
    return hosts


def build_mqtt_hosts(include_discovery=True):
    ep = load_site_endpoints()
    out = []
    if include_discovery:
        for h in discover_cluster_mqtt_hosts():
            _append_unique_host(out, h)
    for h in (
        os.environ.get("MQTT_HOST", ""),
        os.environ.get("MQTT_FALLBACK_HOST", ""),
        ep.get("mqttPrimaryHost"),
        ep.get("mqttFallbackHost"),
        _extract_url_host(ep.get("haFallbackUrl")),
        ep.get("upstreamIp"),
    ):
        _append_unique_host(out, h)
    gpu_node = str(ep.get("gpuHostNode") or "").strip()
    peer_targets = (gpu_node,) if gpu_node else ()
    for h in load_peer_hosts(peer_targets):
        _append_unique_host(out, h)
    if not out:
        _append_unique_host(out, "127.0.0.1")
    return out


def load_devices_config():
    if os.path.exists(CONFIG_FILE):
        try:
            with open(CONFIG_FILE, "r") as f:
                data = json.load(f)
                devs = data.get("devices") if isinstance(data, dict) else data
                if isinstance(devs, list) and devs:
                    cleaned = []
                    for d in devs:
                        if not isinstance(d, dict) or not d.get("mac"):
                            continue
                        cleaned.append({
                            "id": str(d.get("id") or "christmas-star").strip(),
                            "name": str(d.get("name") or d.get("id") or "Christmas Star").strip(),
                            "mac": str(d.get("mac")).strip().upper(),
                            "roomId": str(d.get("roomId") or "sitting_room").strip(),
                            "segmentCount": proto.clamp_int(d.get("segmentCount", 20), 1, 20, 20),
                        })
                    if cleaned:
                        return cleaned
        except Exception as err:
            log("Warning: failed to read %s: %s" % (CONFIG_FILE, err))
    return [dict(DEFAULT_DEVICE)]


# ---------------------------------------------------------------------------
# Stdlib MQTT 3.1.1 Client with Last Will & Testament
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


def mqtt_build_connect(client_id, keepalive=30, will_topic=None, will_payload=None, will_retain=True):
    flags = 0x02  # CleanSession
    if will_topic:
        flags |= 0x04  # WillFlag
        if will_retain:
            flags |= 0x20  # WillRetain
    vh = mqtt_encode_str("MQTT") + struct.pack("!BBH", 4, flags, keepalive)
    pl = mqtt_encode_str(client_id)
    if will_topic:
        pl += mqtt_encode_str(will_topic) + mqtt_encode_str(will_payload or "")
    rl = mqtt_encode_rem_len(len(vh) + len(pl))
    return b"\x10" + rl + vh + pl


def mqtt_build_subscribe(pid, topics):
    pl = b"".join([mqtt_encode_str(t) + b"\x00" for t in topics])
    vh = struct.pack("!H", pid & 0xFFFF)
    rl = mqtt_encode_rem_len(len(vh) + len(pl))
    return b"\x82" + rl + vh + pl


def mqtt_build_publish(topic, payload_str, retain=False):
    flags = 0x31 if retain else 0x30
    tb = mqtt_encode_str(topic)
    pb = payload_str.encode("utf-8") if isinstance(payload_str, str) else payload_str
    rl = mqtt_encode_rem_len(len(tb) + len(pb))
    return bytes([flags]) + rl + tb + pb


def mqtt_build_puback(pid):
    return struct.pack("!BBH", 0x40, 2, pid & 0xFFFF)


class SimpleMqttClient(object):
    def __init__(self, hosts, port, on_message, will_topic=None, will_payload="offline", refresh_hosts_fn=None):
        self.hosts = [h for h in hosts if h]
        self.port = port
        self.on_message = on_message
        self.will_topic = will_topic
        self.will_payload = will_payload
        self.refresh_hosts_fn = refresh_hosts_fn
        self.sock = None
        self.connected = False
        self.active_host = None
        self.stop_evt = threading.Event()
        self.lock = threading.Lock()
        self.pid = 1
        self.host_idx = 0
        self._last_err_log = {}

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

    def _log_loop_error(self, host, err):
        msg = str(err)
        key = (host, msg)
        now = time.monotonic()
        last = self._last_err_log.get(key, 0.0)
        if now - last >= 60.0:
            self._last_err_log[key] = now
            log("MQTT loop (%s:%s) error: %s" % (host, self.port, msg))

    def _loop(self):
        failed_cycles = 0
        while not self.stop_evt.is_set():
            if self.host_idx == 0 or not self.hosts:
                if callable(self.refresh_hosts_fn):
                    try:
                        refreshed = self.refresh_hosts_fn()
                        if refreshed:
                            self.hosts = [h for h in refreshed if h]
                    except Exception:
                        pass
                self.host_idx = 0
            if not self.hosts:
                time.sleep(5.0)
                continue
            host = self.hosts[self.host_idx]
            self.host_idx += 1
            was_connected = False
            try:
                s = socket.create_connection((host, self.port), timeout=5.0)
                s.settimeout(1.0)
                cid = "ble-lights-" + NODE_ID[:14] + "-" + str(os.getpid())
                s.sendall(mqtt_build_connect(
                    cid,
                    keepalive=30,
                    will_topic=self.will_topic,
                    will_payload=self.will_payload,
                    will_retain=True,
                ))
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
                    if len(buf) >= 4 and (buf[0] & 0xF0) == 0x20:
                        if buf[3] == 0:
                            connacked = True
                        buf = buf[4:]
                        break
                if not connacked:
                    s.close()
                    if self.host_idx >= len(self.hosts):
                        self.host_idx = 0
                        failed_cycles += 1
                        time.sleep(min(10.0, 2.0 * failed_cycles))
                    else:
                        time.sleep(0.5)
                    continue

                with self.lock:
                    self.sock = s
                    self.connected = True
                    self.active_host = host
                    self.pid = (self.pid + 1) & 0xFFFF or 1
                    sub_pkt = mqtt_build_subscribe(self.pid, [
                        "pocketcloud/v1/ble-lights/+/set",
                        "pocketcloud/v1/ble-lights/+/ble-control",
                        "pocketcloud/v1/cmd/lights/ble/+",
                    ])
                    s.sendall(sub_pkt)

                was_connected = True
                failed_cycles = 0
                self.host_idx = 0
                self._last_err_log.clear()
                self.on_message("$SYS/connected", host)
                last_ping = time.time()
                last_rx = time.time()

                while not self.stop_evt.is_set():
                    if time.time() - last_rx > 75.0:
                        log("MQTT keepalive timeout (%s:%s); reconnecting" % (host, self.port))
                        break
                    if time.time() - last_ping >= 20.0:
                        with self.lock:
                            if self.sock is not None:
                                self.sock.sendall(b"\xC0\x00")
                        last_ping = time.time()
                    try:
                        chunk = s.recv(4096)
                        if not chunk:
                            break
                        last_rx = time.time()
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
                            rem_len += (b & 0x7F) * mult
                            if (b & 0x80) == 0:
                                break
                            mult *= 128
                        if need_more or len(buf) < idx + rem_len:
                            break
                        body = buf[idx: idx + rem_len]
                        buf = buf[idx + rem_len:]

                        ptype = hdr & 0xF0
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
                                msg_text = body[pos:].decode("utf-8", errors="replace")
                                try:
                                    self.on_message(topic, msg_text)
                                except Exception as err:
                                    log("MQTT on_message error: %s" % err)
                        elif ptype == 0xD0:
                            pass
                with self.lock:
                    self._close()
            except Exception as err:
                with self.lock:
                    self._close()
                self._log_loop_error(host, err)
            if was_connected:
                time.sleep(1.0)
            elif self.host_idx >= len(self.hosts):
                self.host_idx = 0
                failed_cycles += 1
                time.sleep(min(10.0, 2.0 * failed_cycles))
            else:
                time.sleep(0.5)


# ---------------------------------------------------------------------------
# BlueZ D-Bus GATT Controller for one Surplife device
# ---------------------------------------------------------------------------

class SurplifeBleDevice(object):
    def __init__(self, cfg, bus, on_state_change):
        self.id = cfg["id"]
        self.name = cfg["name"]
        self.mac = cfg["mac"].upper()
        self.room_id = cfg["roomId"]
        self.segment_count = cfg.get("segmentCount", 20)
        self.bus = bus
        self.on_state_change = on_state_change

        self.lock = threading.RLock()
        self.seq = 1
        self.max_segment = 182
        self.ble_connected = False
        self.ble_released = False
        self.rssi = None
        self.last_error = None
        self.last_cmd_at = None

        # Desired / reported state
        self.power_on = False
        self.brightness = 255
        self.brightness_pct = 100
        self.color = {"r": 255, "g": 200, "b": 110}
        self.effect = "christmas_twinkle"
        self.speed = 60

        self.device_path = None
        self.write_char_path = None
        self.notify_char_path = None
        self._write_fd = None
        self._notify_started = False
        self._signal_matches = []
        self._backoff_sec = 2.0
        self._next_attempt_at = 0.0
        self._consecutive_connect_failures = 0
        self._last_notify_mono = 0.0
        self.last_notify_at = None
        self._last_probe_mono = 0.0
        self._missed_probes = 0
        self._stop_evt = threading.Event()
        self._connect_thread = None
        self._repair_in_progress = False
        self._repair_lock = threading.Lock()

    def _adapter_path(self):
        return "/org/bluez/%s" % BLUEZ_ADAPTER

    def _expected_dev_path(self):
        return "/org/bluez/%s/dev_%s" % (BLUEZ_ADAPTER, self.mac.replace(":", "_"))

    def _next_seq(self):
        s = self.seq & 0xFF
        self.seq = (self.seq + 1) & 0xFF
        return s

    def get_state_payload(self):
        with self.lock:
            return {
                "id": self.id,
                "name": self.name,
                "roomId": self.room_id,
                "state": "ON" if self.power_on else "OFF",
                "online": bool(self.ble_connected and not self.ble_released),
                "bleConnected": bool(self.ble_connected),
                "bleReleased": bool(self.ble_released),
                "rssi": self.rssi,
                "brightness": self.brightness,
                "brightnessPct": self.brightness_pct,
                "color": dict(self.color),
                "effect": self.effect,
                "effectList": list(proto.EFFECT_LIST),
                "speed": self.speed,
                "host": NODE_ID,
                "mac": self.mac,
                "maxSegment": self.max_segment,
                "lastError": self.last_error,
                "lastNotifyAt": self.last_notify_at,
                "updatedAt": now_iso(),
            }

    def start(self):
        if not HAS_DBUS or self.bus is None:
            self.last_error = "python3-dbus unavailable"
            return
        self._connect_thread = threading.Thread(target=self._reconnect_loop, daemon=True)
        self._connect_thread.start()

    def stop(self):
        self._stop_evt.set()
        self._clear_signals()
        self._disconnect_dbus()

    def _clear_signals(self):
        for m in self._signal_matches:
            try:
                m.remove()
            except Exception:
                pass
        self._signal_matches = []
        self._notify_started = False

    def _get_managed_objects(self):
        mgr = dbus.Interface(
            self.bus.get_object("org.bluez", "/"),
            "org.freedesktop.DBus.ObjectManager",
        )
        return mgr.GetManagedObjects()

    def _find_device_path(self, objects=None):
        if objects is None:
            objects = self._get_managed_objects()
        expected = self._expected_dev_path()
        if expected in objects and "org.bluez.Device1" in objects[expected]:
            return expected
        for path, ifaces in objects.items():
            dev = ifaces.get("org.bluez.Device1")
            if dev and str(dev.get("Address", "")).upper() == self.mac:
                return str(path)
        return None

    def _bounded_discover(self, timeout_sec=6.5):
        adapter_obj = self.bus.get_object("org.bluez", self._adapter_path())
        adapter = dbus.Interface(adapter_obj, "org.bluez.Adapter1")
        started_here = False
        try:
            try:
                adapter.SetDiscoveryFilter({"Transport": "le"})
            except Exception:
                pass
            try:
                adapter.StartDiscovery()
                started_here = True
            except dbus.DBusException as err:
                if "InProgress" not in str(err):
                    raise
            deadline = time.time() + timeout_sec
            while time.time() < deadline and not self._stop_evt.is_set() and not self.ble_released:
                path = self._find_device_path()
                if path:
                    return path
                time.sleep(0.35)
        finally:
            if started_here:
                try:
                    adapter.StopDiscovery()
                except Exception:
                    pass
        return self._find_device_path()

    def _resolve_characteristics(self, dev_path):
        objects = self._get_managed_objects()
        write_path = None
        notify_path = None
        prefix = dev_path + "/"
        for path, ifaces in objects.items():
            pstr = str(path)
            if not pstr.startswith(prefix):
                continue
            ch = ifaces.get("org.bluez.GattCharacteristic1")
            if not ch:
                continue
            uuid = str(ch.get("UUID", "")).lower()
            if uuid == proto.WRITE_CHAR_UUID:
                write_path = pstr
                mtu = ch.get("MTU")
                if mtu is not None:
                    try:
                        mval = int(mtu)
                        if mval > 23:
                            self.max_segment = min(mval - 4, 255)
                    except Exception:
                        pass
            elif uuid == proto.NOTIFY_CHAR_UUID:
                notify_path = pstr
        return write_path, notify_path

    def _attach_signals(self, dev_path, notify_path):
        self._clear_signals()

        def on_dev_props(iface, changed, invalidated):
            if iface != "org.bluez.Device1":
                return
            if "RSSI" in changed:
                try:
                    self.rssi = int(changed["RSSI"])
                except Exception:
                    pass
            if "Connected" in changed:
                conn = bool(changed["Connected"])
                if not conn and self.ble_connected:
                    log("%s BLE disconnected" % self.id)
                    self._close_write_fd()
                    self.ble_connected = False
                    self.write_char_path = None
                    self.notify_char_path = None
                    self.on_state_change(self.id)

        m1 = self.bus.add_signal_receiver(
            on_dev_props,
            dbus_interface="org.freedesktop.DBus.Properties",
            signal_name="PropertiesChanged",
            path=dev_path,
        )
        self._signal_matches.append(m1)

        if notify_path:
            def on_char_props(iface, changed, invalidated):
                if iface != "org.bluez.GattCharacteristic1":
                    return
                if "Value" in changed:
                    raw = bytes([int(b) for b in changed["Value"]])
                    self._handle_notify(raw)

            m2 = self.bus.add_signal_receiver(
                on_char_props,
                dbus_interface="org.freedesktop.DBus.Properties",
                signal_name="PropertiesChanged",
                path=notify_path,
            )
            self._signal_matches.append(m2)
            try:
                ch_iface = dbus.Interface(
                    self.bus.get_object("org.bluez", notify_path),
                    "org.bluez.GattCharacteristic1",
                )
                ch_iface.StartNotify()
                self._notify_started = True
            except Exception as err:
                log("%s StartNotify warning: %s" % (self.id, err))

    def _handle_notify(self, raw):
        parsed = proto.parse_state_response(raw)
        if not parsed:
            return
        with self.lock:
            self._last_notify_mono = time.monotonic()
            self.last_notify_at = now_iso()
            self._missed_probes = 0
            self.power_on = bool(parsed["on"])
            if parsed["mode"] == "static" and parsed.get("value"):
                v = proto.clamp_int(parsed["value"], 1, 100, self.brightness_pct)
                self.brightness_pct = v
                self.brightness = proto.clamp_int(round(v * 255.0 / 100.0), 1, 255, 255)
        log("%s state notify: on=%s mode=%s scene=%s" % (
            self.id, parsed["on"], parsed["mode"], parsed["scene"]
        ))
        self.on_state_change(self.id)

    def _connect_once(self):
        with self.lock:
            if self.ble_released or self._stop_evt.is_set():
                return False
            if self._consecutive_connect_failures >= 2:
                log("%s clearing stale BlueZ cache after %d connect failures" % (
                    self.id, self._consecutive_connect_failures
                ))
                self._disconnect_dbus(remove_device=True)
                time.sleep(0.3)
            dev_path = self._find_device_path()
            if not dev_path:
                log("%s scanning briefly for %s..." % (self.id, self.mac))
                dev_path = self._bounded_discover(timeout_sec=6.5)
            if not dev_path:
                self.last_error = "BLE device %s not found in scan" % self.mac
                return False

            self.device_path = dev_path
            dev_obj = self.bus.get_object("org.bluez", dev_path)
            dev_iface = dbus.Interface(dev_obj, "org.bluez.Device1")
            props_iface = dbus.Interface(dev_obj, "org.freedesktop.DBus.Properties")

            try:
                rssi = props_iface.Get("org.bluez.Device1", "RSSI")
                self.rssi = int(rssi)
            except Exception:
                pass

            connected = False
            try:
                connected = bool(props_iface.Get("org.bluez.Device1", "Connected"))
            except Exception:
                connected = False

            if not connected:
                log("%s connecting to %s (rssi=%s)..." % (self.id, self.mac, self.rssi))
                dev_iface.Connect()

            # Wait up to 10s for GATT ServicesResolved
            resolved = False
            deadline = time.time() + 10.0
            while time.time() < deadline and not self._stop_evt.is_set():
                try:
                    resolved = bool(props_iface.Get("org.bluez.Device1", "ServicesResolved"))
                    if resolved:
                        break
                except Exception:
                    pass
                time.sleep(0.25)

            if not resolved:
                self.last_error = "GATT ServicesResolved timeout"
                try:
                    dev_iface.Disconnect()
                except Exception:
                    pass
                return False

            write_path, notify_path = self._resolve_characteristics(dev_path)
            if not write_path:
                self.last_error = "Write characteristic 0xff01 not found"
                return False

            self.write_char_path = write_path
            self.notify_char_path = notify_path
            self.ble_connected = True
            self.last_error = None
            self._backoff_sec = 2.0
            self._consecutive_connect_failures = 0
            self._missed_probes = 0
            self._last_probe_mono = time.monotonic()
            try:
                self._try_acquire_write(write_path)
            except Exception as err:
                log("%s AcquireWrite wedged (%s); removing device" % (self.id, err))
                self.last_error = str(err)
                self._disconnect_dbus(remove_device=True)
                return False
            self._attach_signals(dev_path, notify_path)
            log("%s connected to %s (write=%s, max_seg=%s, fd=%s)" % (
                self.id, self.mac, os.path.basename(write_path), self.max_segment,
                "yes" if self._write_fd is not None else "no"
            ))

        # Query initial state outside critical lock or safely under RLock
        try:
            q_pkt = proto.build_state_query(seq=self._next_seq())
            self._write_packet(q_pkt)
        except Exception as err:
            log("%s state query warn: %s" % (self.id, err))
            if self._is_recoverable_ble_error(err):
                self.last_error = str(err)
                self._disconnect_dbus(remove_device=True)
                return False

        self.on_state_change(self.id)
        return True

    def _close_write_fd(self):
        fd = self._write_fd
        self._write_fd = None
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass

    def _try_acquire_write(self, write_path):
        self._close_write_fd()
        if self.bus is None or not write_path:
            return
        ch = dbus.Interface(
            self.bus.get_object("org.bluez", write_path),
            "org.bluez.GattCharacteristic1",
        )
        try:
            unix_fd, mtu = ch.AcquireWrite({}, timeout=5.0)
            fd = unix_fd.take() if hasattr(unix_fd, "take") else int(unix_fd)
            self._write_fd = fd
            try:
                mval = int(mtu)
                if mval > 23:
                    self.max_segment = min(mval - 4, 255)
            except Exception:
                pass
            log("%s acquired write fd (mtu=%s, max_seg=%s)" % (self.id, mtu, self.max_segment))
        except Exception as err:
            if "InProgress" in str(err):
                raise
            log("%s AcquireWrite fallback to WriteValue (%s)" % (self.id, err))

    def _is_recoverable_ble_error(self, err):
        if isinstance(err, (OSError, IOError)):
            return True
        msg = str(err)
        for token in (
            "InProgress",
            "NoReply",
            "NotConnected",
            "UnknownObject",
            "org.bluez.Error.Failed",
            "NotPermitted",
            "Broken pipe",
            "not connected",
        ):
            if token in msg:
                return True
        return False

    def _recover_connection(self):
        log("%s recovering BLE link (disconnect + remove device)..." % self.id)
        self._disconnect_dbus(remove_device=True)
        time.sleep(0.5)
        return self._connect_once()

    def _disconnect_dbus(self, remove_device=False):
        with self.lock:
            dev_path = self.device_path
            self._close_write_fd()
            self._clear_signals()
            self.ble_connected = False
            self.write_char_path = None
            self.notify_char_path = None
            if dev_path and self.bus is not None:
                try:
                    dev_iface = dbus.Interface(
                        self.bus.get_object("org.bluez", dev_path),
                        "org.bluez.Device1",
                    )
                    dev_iface.Disconnect(timeout=5.0)
                except Exception:
                    pass
                if remove_device:
                    try:
                        adapter = dbus.Interface(
                            self.bus.get_object("org.bluez", self._adapter_path()),
                            "org.bluez.Adapter1",
                        )
                        adapter.RemoveDevice(dev_path, timeout=5.0)
                    except Exception as err:
                        if "DoesNotExist" not in str(err):
                            log("%s RemoveDevice warning: %s" % (self.id, err))
                    self.device_path = None

    def _probe_connection(self):
        with self.lock:
            if not self.ble_connected or self.ble_released or self._stop_evt.is_set():
                return True
            if self.bus is not None and self.device_path:
                try:
                    dev_obj = self.bus.get_object("org.bluez", self.device_path)
                    props_iface = dbus.Interface(dev_obj, "org.freedesktop.DBus.Properties")
                    if not bool(props_iface.Get("org.bluez.Device1", "Connected")):
                        log("%s BlueZ reports disconnected during probe; recovering" % self.id)
                        self._last_probe_mono = time.monotonic()
                        return self._recover_connection()
                except Exception as err:
                    if self._is_recoverable_ble_error(err):
                        log("%s BlueZ probe property check failed (%s); recovering" % (self.id, err))
                        self._last_probe_mono = time.monotonic()
                        return self._recover_connection()
            before = self._last_notify_mono
            self._last_probe_mono = time.monotonic()
            try:
                q_pkt = proto.build_state_query(seq=self._next_seq())
                self._write_packet(q_pkt)
            except Exception as err:
                log("%s BLE probe write failed (%s); recovering" % (self.id, err))
                self.last_error = str(err)
                if self._is_recoverable_ble_error(err):
                    return self._recover_connection()
                return False

        # Wait outside self.lock so GLib notify callbacks (_handle_notify) cannot deadlock.
        deadline = time.monotonic() + BLE_PROBE_TIMEOUT_SEC
        while time.monotonic() < deadline and not self._stop_evt.is_set():
            with self.lock:
                if self._last_notify_mono > before:
                    self._missed_probes = 0
                    return True
                if not self.ble_connected or self.ble_released:
                    return False
            time.sleep(0.2)

        with self.lock:
            if self._last_notify_mono > before:
                self._missed_probes = 0
                return True
            self._missed_probes += 1
            missed = self._missed_probes
        log("%s BLE probe missed notify (%d/2)" % (self.id, missed))
        if missed >= 2:
            log("%s silent BLE link drop detected; recovering" % self.id)
            return self._recover_connection()
        return False

    def _reconnect_loop(self):
        while not self._stop_evt.is_set():
            if self.ble_released:
                time.sleep(1.0)
                continue
            if self.ble_connected:
                if BLE_PROBE_INTERVAL_SEC > 0 and (time.monotonic() - self._last_probe_mono) >= BLE_PROBE_INTERVAL_SEC:
                    try:
                        self._probe_connection()
                    except Exception as err:
                        log("%s BLE probe error: %s" % (self.id, err))
                time.sleep(1.0)
                continue
            now = time.time()
            if now < self._next_attempt_at:
                time.sleep(0.5)
                continue
            ok = False
            try:
                ok = self._connect_once()
            except Exception as err:
                self.last_error = str(err)
                log("%s connect error: %s" % (self.id, err))
            if not ok and not self.ble_released:
                self._consecutive_connect_failures += 1
                self._next_attempt_at = time.time() + self._backoff_sec
                max_backoff = 60.0 if (self.last_error and "AccessDenied" in str(self.last_error)) else 15.0
                self._backoff_sec = min(max_backoff, self._backoff_sec * 2.0)
                self.on_state_change(self.id)

    def release_ble(self):
        with self.lock:
            self.ble_released = True
            self._disconnect_dbus()
        log("%s BLE released for app access" % self.id)
        self.on_state_change(self.id)

    def reconnect_ble(self):
        with self.lock:
            self.ble_released = False
            self._backoff_sec = 2.0
            self._next_attempt_at = 0.0
        log("%s BLE reconnect requested" % self.id)
        self.on_state_change(self.id)

    def _ensure_adapter_powered(self):
        if self.bus is None:
            return
        try:
            adapter_obj = self.bus.get_object("org.bluez", self._adapter_path())
            props = dbus.Interface(adapter_obj, "org.freedesktop.DBus.Properties")
            powered = bool(props.Get("org.bluez.Adapter1", "Powered"))
            if not powered:
                log("%s powering on BlueZ adapter %s" % (self.id, BLUEZ_ADAPTER))
                props.Set("org.bluez.Adapter1", "Powered", dbus.Boolean(True))
        except Exception as err:
            log("%s adapter power check warning: %s" % (self.id, err))

    def repair_ble(self):
        with self._repair_lock:
            if self._repair_in_progress:
                return {"ok": True, "inProgress": True, "state": self.get_state_payload()}
            self._repair_in_progress = True
        try:
            log("%s BLE repair requested (full disconnect + BlueZ cache purge + reconnect)" % self.id)
            with self.lock:
                self.ble_released = False
                self._backoff_sec = 2.0
                self._next_attempt_at = time.time() + 30.0
                self._consecutive_connect_failures = 0
                self._missed_probes = 0
                self.last_error = None
                self._disconnect_dbus(remove_device=True)
                self._ensure_adapter_powered()
            time.sleep(0.4)
            ok = False
            for attempt in range(2):
                try:
                    ok = bool(self._connect_once())
                except Exception as err:
                    self.last_error = str(err)
                    log("%s BLE repair connect error (attempt %d): %s" % (self.id, attempt + 1, err))
                    ok = False
                if ok:
                    break
                if attempt == 0 and not self._stop_evt.is_set() and not self.ble_released:
                    if self.last_error and "AccessDenied" in str(self.last_error):
                        break
                    log("%s BLE repair retrying connect after transient error..." % self.id)
                    time.sleep(1.0)
            with self.lock:
                self._next_attempt_at = 0.0 if ok else (time.time() + 2.0)
            self.on_state_change(self.id)
            return {
                "ok": bool(ok),
                "repaired": bool(ok),
                "state": self.get_state_payload(),
                "error": None if ok else (self.last_error or "BLE repair failed"),
            }
        finally:
            with self._repair_lock:
                self._repair_in_progress = False

    def _write_packet(self, pkt):
        if not self.ble_connected:
            raise RuntimeError("BLE device not connected")
        if self._write_fd is not None:
            try:
                os.write(self._write_fd, bytes(pkt))
                return
            except OSError:
                self._close_write_fd()
                raise
        if not self.write_char_path:
            raise RuntimeError("BLE device not connected")
        ch = dbus.Interface(
            self.bus.get_object("org.bluez", self.write_char_path),
            "org.bluez.GattCharacteristic1",
        )
        arr = dbus.Array([dbus.Byte(b) for b in pkt], signature="y")
        try:
            ch.WriteValue(arr, {"type": "command"}, timeout=5.0)
        except dbus.DBusException as err:
            msg = str(err)
            if "InvalidArgs" in msg or "NotSupported" in msg or "type" in msg:
                ch.WriteValue(arr, {}, timeout=5.0)
            else:
                raise

    def _send_payload_segmented(self, raw_payload, cmd_family=0x0B):
        seq = self._next_seq()
        pkts = proto.segment_command(raw_payload, cmd_family=cmd_family, seq=seq, max_segment=self.max_segment)
        try:
            for i, pkt in enumerate(pkts):
                self._write_packet(pkt)
                if i + 1 < len(pkts):
                    time.sleep(0.025)
        except dbus.DBusException as err:
            msg = str(err)
            if self.max_segment > 20 and ("InvalidValueLength" in msg or "Length" in msg or "NotPermitted" in msg):
                log("%s MTU fallback triggered (%s), latching max_segment=20" % (self.id, msg))
                self.max_segment = 20
                pkts20 = proto.segment_command(raw_payload, cmd_family=cmd_family, seq=seq, max_segment=20)
                for i, pkt in enumerate(pkts20):
                    self._write_packet(pkt)
                    if i + 1 < len(pkts20):
                        time.sleep(0.025)
            else:
                raise

    def apply_command(self, cmd):
        if not isinstance(cmd, dict):
            return {"ok": False, "error": "Invalid command payload"}
        with self.lock:
            if self.ble_released:
                return {"ok": False, "error": "BLE is currently released"}
            if not self.ble_connected:
                if not self._connect_once():
                    return {"ok": False, "error": self.last_error or "BLE not connected"}

            req_state = str(cmd.get("state") or "").strip().upper()
            has_bri = cmd.get("brightness") is not None or cmd.get("brightnessPct") is not None
            has_color = isinstance(cmd.get("color"), dict)
            has_effect = bool(str(cmd.get("effect") or "").strip())
            if req_state == "TOGGLE":
                req_state = "OFF" if self.power_on else "ON"
            if not req_state and (has_bri or has_color or has_effect):
                req_state = "ON"

            if cmd.get("brightnessPct") is not None:
                bri_pct = proto.clamp_int(cmd.get("brightnessPct"), 1, 100, self.brightness_pct)
                bri_255 = proto.clamp_int(round(bri_pct * 255.0 / 100.0), 1, 255, 255)
            elif cmd.get("brightness") is not None:
                bri_255 = proto.clamp_int(cmd.get("brightness"), 1, 255, self.brightness)
                bri_pct = proto.clamp_int(round(bri_255 * 100.0 / 255.0), 1, 100, 100)
            else:
                bri_pct = self.brightness_pct
                bri_255 = self.brightness

            speed = proto.clamp_int(cmd.get("speed"), 1, 100, self.speed) if cmd.get("speed") is not None else self.speed
            effect_name = str(cmd.get("effect") or "").strip().lower()
            log("%s cmd: state=%s effect=%s bri=%s" % (self.id, req_state or "KEEP", effect_name or "-", bri_pct))

            for attempt in range(2):
                try:
                    if req_state == "OFF":
                        self._write_packet(proto.build_power_command(False, seq=self._next_seq()))
                        self.power_on = False
                    else:
                        was_on = self.power_on
                        self.brightness = bri_255
                        self.brightness_pct = bri_pct
                        self.speed = speed
                        if not was_on:
                            self._write_packet(proto.build_power_command(True, seq=self._next_seq()))
                            time.sleep(0.04)
                        if effect_name and effect_name in proto.EFFECT_SCENES:
                            self.effect = effect_name
                            raw_scene = proto.build_scene_payload(effect_name, brightness_pct=bri_pct, speed=speed)
                            self._send_payload_segmented(raw_scene, cmd_family=0x0B)
                        elif has_color or effect_name == "solid":
                            c = cmd.get("color") if has_color else self.color
                            r = proto.clamp_int(c.get("r", 255), 0, 255, 255)
                            g = proto.clamp_int(c.get("g", 200), 0, 255, 200)
                            b = proto.clamp_int(c.get("b", 110), 0, 255, 110)
                            self.color = {"r": r, "g": g, "b": b}
                            self.effect = "solid"
                            raw_color = proto.build_solid_color_payload(
                                r, g, b, brightness_pct=bri_pct, segment_count=self.segment_count
                            )
                            self._send_payload_segmented(raw_color, cmd_family=0x0B)
                        elif has_bri and was_on:
                            self._write_packet(proto.build_brightness_command(bri_pct, seq=self._next_seq()))
                        self.power_on = True

                    self.last_cmd_at = now_iso()
                    self.last_error = None
                    break
                except Exception as err:
                    self.last_error = str(err)
                    log("%s command write error (attempt %d): %s" % (self.id, attempt + 1, err))
                    if attempt == 0 and self._is_recoverable_ble_error(err):
                        if self._recover_connection():
                            continue
                    if self._is_recoverable_ble_error(err):
                        msg = str(err)
                        self._disconnect_dbus(remove_device=("InProgress" in msg or "NoReply" in msg))
                    self.on_state_change(self.id)
                    return {"ok": False, "error": str(err)}

        self.on_state_change(self.id)
        return {"ok": True, "state": self.get_state_payload()}


# ---------------------------------------------------------------------------
# Bridge Coordinator & HTTP Server
# ---------------------------------------------------------------------------

class BleLightsBridge(object):
    def __init__(self):
        self.devices_cfg = load_devices_config()
        self.mqtt_hosts = build_mqtt_hosts()
        self.bus = None
        self.mainloop = None
        if HAS_DBUS:
            dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
            dbus.mainloop.glib.threads_init()
            self.bus = dbus.SystemBus()
            self.mainloop = GLib.MainLoop()

        self.devices = {}
        for cfg in self.devices_cfg:
            self.devices[cfg["id"]] = SurplifeBleDevice(cfg, self.bus, self._publish_device_state)

        primary_id = self.devices_cfg[0]["id"]
        self.mqtt = SimpleMqttClient(
            self.mqtt_hosts,
            MQTT_PORT,
            self._on_mqtt_message,
            will_topic="pocketcloud/v1/ble-lights/%s/availability" % primary_id,
            will_payload="offline",
            refresh_hosts_fn=self._refresh_mqtt_hosts,
        )

    def _refresh_mqtt_hosts(self):
        self.mqtt_hosts = build_mqtt_hosts(include_discovery=True)
        return self.mqtt_hosts

    def _publish_device_state(self, dev_id):
        dev = self.devices.get(dev_id)
        if not dev:
            return
        payload = dev.get_state_payload()
        av = "online" if payload["online"] else "offline"
        self.mqtt.publish("pocketcloud/v1/ble-lights/%s/availability" % dev_id, av, retain=True)
        self.mqtt.publish("pocketcloud/v1/ble-lights/%s/state" % dev_id, payload, retain=True)

    def _publish_ha_discovery(self, dev):
        slug = dev.id.replace("-", "_")
        disc_topic = "homeassistant/light/pocketcloud_%s/config" % slug
        disc = {
            "name": dev.name,
            "unique_id": "pocketcloud_%s" % slug,
            "object_id": "pocketcloud_%s" % slug,
            "schema": "json",
            "command_topic": "pocketcloud/v1/ble-lights/%s/set" % dev.id,
            "state_topic": "pocketcloud/v1/ble-lights/%s/state" % dev.id,
            "availability_topic": "pocketcloud/v1/ble-lights/%s/availability" % dev.id,
            "payload_available": "online",
            "payload_not_available": "offline",
            "brightness": True,
            "brightness_scale": 255,
            "supported_color_modes": ["rgb"],
            "effect": True,
            "effect_list": list(proto.EFFECT_LIST),
            "device": {
                "identifiers": ["pocketcloud_ble_%s" % dev.mac.replace(":", "").lower()],
                "name": dev.name,
                "manufacturer": "Surplife/Zengge",
                "model": "BT SPI LED Controller (IOTBT)",
                "suggested_area": "Sitting Room",
            },
        }
        self.mqtt.publish(disc_topic, disc, retain=True)

    def build_capability_manifest(self, status="online"):
        return {
            "v": 1,
            "app": "ble-lights",
            "instanceId": NODE_ID,
            "version": "1.1.0",
            "httpBaseUrl": "http://127.0.0.1:%s" % HTTP_PORT,
            "status": status,
            "domains": ["lights"],
            "actions": [
                {
                    "id": "lights.ble.set",
                    "domain": "lights",
                    "scope": "ble",
                    "action": "set",
                    "title": "Set BLE light state/color/brightness",
                    "description": "Control a Surplife/Zengge BLE LED controller (e.g. Christmas Star)",
                    "safetyLevel": "safe",
                    "privacyMin": "household",
                    "supportsDryRun": True,
                    "aliases": ["ble light", "christmas star"],
                    "paramsSchema": {
                        "type": "object",
                        "properties": {
                            "target": {"type": "string"},
                            "id": {"type": "string"},
                            "state": {"type": "string"},
                            "brightnessPct": {"type": "number"},
                            "color": {"type": "object"},
                        },
                    },
                },
                {
                    "id": "lights.ble.effect",
                    "domain": "lights",
                    "scope": "ble",
                    "action": "effect",
                    "title": "Set BLE light effect scene",
                    "description": "Apply a built-in Surplife effect scene and speed",
                    "safetyLevel": "safe",
                    "privacyMin": "household",
                    "supportsDryRun": True,
                    "aliases": ["ble light effect", "christmas star effect"],
                    "paramsSchema": {
                        "type": "object",
                        "required": ["effect"],
                        "properties": {
                            "target": {"type": "string"},
                            "id": {"type": "string"},
                            "effect": {"type": "string"},
                            "speed": {"type": "number"},
                            "brightnessPct": {"type": "number"},
                        },
                    },
                },
                {
                    "id": "lights.ble.status",
                    "domain": "lights",
                    "scope": "ble",
                    "action": "status",
                    "title": "Get BLE lights status",
                    "description": "Return current BLE lights power, color, effect, and connectivity",
                    "safetyLevel": "safe",
                    "privacyMin": "household",
                    "supportsDryRun": True,
                    "aliases": ["ble lights status"],
                    "paramsSchema": {"type": "object", "properties": {}},
                },
                {
                    "id": "lights.ble.repair",
                    "domain": "lights",
                    "scope": "ble",
                    "action": "repair",
                    "title": "Repair BLE light connection",
                    "description": "Force BlueZ cache purge, adapter power check, reconnect, and optional state resync",
                    "safetyLevel": "safe",
                    "privacyMin": "household",
                    "supportsDryRun": True,
                    "aliases": ["repair ble light", "repair christmas star"],
                    "paramsSchema": {
                        "type": "object",
                        "properties": {
                            "target": {"type": "string"},
                            "id": {"type": "string"},
                            "syncCommand": {"type": "object"},
                        },
                    },
                },
            ],
            "updatedAt": now_iso(),
        }

    def _publish_capabilities(self, status="online"):
        topic = "pocketcloud/v1/capabilities/ble-lights/%s" % NODE_ID
        self.mqtt.publish(topic, self.build_capability_manifest(status=status), retain=True)

    def _resolve_device(self, dev_id):
        if dev_id and dev_id in self.devices:
            return self.devices[dev_id]
        if dev_id:
            low = str(dev_id).strip().lower()
            for d in self.devices.values():
                if d.id.lower() == low or d.name.strip().lower() == low:
                    return d
            return None
        if self.devices_cfg:
            return self.devices.get(self.devices_cfg[0]["id"])
        return None

    def execute_command_envelope(self, envelope, action_hint=None):
        t0 = time.time()
        env = envelope if isinstance(envelope, dict) else {}
        params = env.get("params") if isinstance(env.get("params"), dict) else env
        options = env.get("options") if isinstance(env.get("options"), dict) else {}
        source = env.get("source") if isinstance(env.get("source"), dict) else {}
        action = str(action_hint or env.get("action") or "").strip().lower()
        action_id = str(env.get("actionId") or "").strip()
        if not action and action_id:
            action = action_id.split(".")[-1].lower()
        if not action_id:
            action_id = "lights.ble.%s" % (action or "set")

        def make_reply(ok, summary, result=None, error=None, status=None):
            return {
                "v": 1,
                "ok": bool(ok),
                "cmdId": env.get("cmdId"),
                "correlationId": env.get("correlationId"),
                "actionId": action_id,
                "status": status or ("ok" if ok else "error"),
                "requiresConfirmation": False,
                "policyDenied": False,
                "warning": None,
                "summary": summary,
                "result": result,
                "provider": {"app": "ble-lights", "instanceId": NODE_ID},
                "latencyMs": int((time.time() - t0) * 1000),
                "error": error,
                "completedAt": now_iso(),
            }

        if options.get("dryRun"):
            return 200, make_reply(True, "Dry run validated %s" % action_id, result={"dryRun": True, "params": params}, status="dry_run")

        if action == "status":
            st = self.get_status()
            return 200, make_reply(True, "BLE lights status (%d device(s))" % len(st["devices"]), result=st)

        if action not in ("set", "effect", "repair"):
            return 404, make_reply(False, "Unknown BLE lights action '%s'" % action, error="Unknown action '%s'" % action, status="not_found")

        target_id = params.get("target") or params.get("id") or params.get("deviceId")
        dev = self._resolve_device(target_id)
        if not dev:
            return 404, make_reply(False, "Unknown BLE light '%s'" % target_id, error="Unknown BLE light '%s'" % target_id, status="not_found")

        if action == "repair":
            sync_cmd = params.get("syncCommand") if isinstance(params.get("syncCommand"), dict) else None
            res = self._run_device_repair(dev, sync_cmd=sync_cmd)
            ok = bool(res.get("ok"))
            summary = "%s BLE repaired" % dev.name if ok else (res.get("error") or "BLE repair failed")
            reply = make_reply(ok, summary, result=res, error=None if ok else res.get("error"))
            return (200 if ok else 502), reply

        cmd = dict(params)
        if action == "effect" and not cmd.get("state"):
            cmd["state"] = "ON"
        res = dev.apply_command(cmd)
        ok = bool(res.get("ok"))
        summary = "%s %s updated" % (dev.name, action) if ok else (res.get("error") or "BLE light command failed")
        reply = make_reply(ok, summary, result=res, error=None if ok else res.get("error"))

        surface = str(source.get("surface") or "unknown")
        self.mqtt.publish(
            "pocketcloud/v1/events/command/%s/lights" % surface,
            {
                "v": 1,
                "app": "ble-lights",
                "instanceId": NODE_ID,
                "domain": "lights",
                "type": "command",
                "actor": source.get("actor") or "system",
                "targetId": action_id,
                "summary": summary,
                "data": {"actionId": action_id, "ok": ok, "surface": surface},
            },
            retain=False,
        )
        return (200 if ok else 502), reply

    def _run_device_repair(self, dev, sync_cmd=None):
        res = dev.repair_ble()
        self._publish_ha_discovery(dev)
        self._publish_device_state(dev.id)
        if res.get("ok") and not res.get("inProgress") and isinstance(sync_cmd, dict) and sync_cmd:
            sync_res = dev.apply_command(sync_cmd)
            res["syncResult"] = sync_res
            res["state"] = dev.get_state_payload()
        return res

    def _on_mqtt_message(self, topic, message):
        if topic == "$SYS/connected":
            log("Connected to MQTT broker %s:%s" % (message, MQTT_PORT))
            self._publish_capabilities("online")
            for dev in self.devices.values():
                self._publish_ha_discovery(dev)
                self._publish_device_state(dev.id)
            return

        if topic.startswith("pocketcloud/v1/cmd/lights/ble/"):
            action = topic[len("pocketcloud/v1/cmd/lights/ble/"):].split("/")[0]
            try:
                payload = json.loads(message) if message else {}
            except Exception:
                payload = {}
            _, reply = self.execute_command_envelope(payload, action_hint=action)
            reply_to = payload.get("replyTo") if isinstance(payload, dict) else None
            if reply_to:
                self.mqtt.publish(reply_to, reply, retain=False)
            return

        if not topic.startswith("pocketcloud/v1/ble-lights/"):
            return
        rest = topic[len("pocketcloud/v1/ble-lights/"):]
        parts = rest.split("/")
        if len(parts) != 2:
            return
        dev_id, action = parts[0], parts[1]
        dev = self.devices.get(dev_id)
        if not dev:
            return
        try:
            payload = json.loads(message) if message else {}
        except Exception:
            payload = {}

        if action == "set":
            res = dev.apply_command(payload)
            if not res.get("ok"):
                log("Command error for %s: %s" % (dev_id, res.get("error")))
        elif action == "ble-control":
            act = str(payload.get("action") or "").strip().lower()
            if act == "release":
                dev.release_ble()
            elif act == "reconnect":
                dev.reconnect_ble()
            elif act == "repair":
                sync_cmd = payload.get("syncCommand") if isinstance(payload.get("syncCommand"), dict) else None
                threading.Thread(
                    target=self._run_device_repair,
                    args=(dev, sync_cmd),
                    daemon=True,
                ).start()

    def get_status(self):
        return {
            "ok": True,
            "host": NODE_ID,
            "hasDbus": HAS_DBUS,
            "mqttConnected": self.mqtt.connected,
            "mqttHost": self.mqtt.active_host,
            "mqttHosts": list(getattr(self.mqtt, "hosts", self.mqtt_hosts)),
            "devices": [d.get_state_payload() for d in self.devices.values()],
            "updatedAt": now_iso(),
        }

    def start(self):
        if self.mainloop is not None:
            t = threading.Thread(target=self.mainloop.run, daemon=True)
            t.start()
        self.mqtt.start()
        for dev in self.devices.values():
            dev.start()

    def stop(self):
        self._publish_capabilities("offline")
        for dev in self.devices.values():
            self.mqtt.publish("pocketcloud/v1/ble-lights/%s/availability" % dev.id, "offline", retain=True)
            dev.stop()
        self.mqtt.stop()
        if self.mainloop is not None:
            try:
                self.mainloop.quit()
            except Exception:
                pass


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def make_http_handler(bridge):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def _send_json(self, code, data):
            body = json.dumps(data).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self):
            try:
                n = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                n = 0
            if n <= 0:
                return {}
            raw = self.rfile.read(n).decode("utf-8", errors="replace")
            try:
                return json.loads(raw)
            except Exception:
                return {}

        def do_GET(self):
            path = self.path.split("?")[0]
            if path in ("/", "/status", "/health"):
                self._send_json(200, bridge.get_status())
            else:
                self._send_json(404, {"ok": False, "error": "Not found"})

        def do_POST(self):
            path = self.path.split("?")[0]
            body = self._read_json()
            if path == "/api/cmd/execute":
                code, reply = bridge.execute_command_envelope(body)
                self._send_json(code, reply)
                return
            dev_id = str(body.get("id") or bridge.devices_cfg[0]["id"]).strip()
            dev = bridge.devices.get(dev_id)
            if not dev:
                self._send_json(404, {"ok": False, "error": "Unknown device '%s'" % dev_id})
                return
            if path == "/control":
                res = dev.apply_command(body)
                self._send_json(200 if res.get("ok") else 502, res)
            elif path == "/ble/release":
                dev.release_ble()
                self._send_json(200, {"ok": True, "state": dev.get_state_payload()})
            elif path == "/ble/reconnect":
                dev.reconnect_ble()
                self._send_json(200, {"ok": True, "state": dev.get_state_payload()})
            elif path == "/ble/repair":
                sync_cmd = body.get("syncCommand") if isinstance(body.get("syncCommand"), dict) else None
                res = bridge._run_device_repair(dev, sync_cmd=sync_cmd)
                self._send_json(200 if res.get("ok") else 502, res)
            else:
                self._send_json(404, {"ok": False, "error": "Not found"})

    return Handler


def main():
    bridge = BleLightsBridge()
    bridge.start()
    httpd = ThreadingHTTPServer(("0.0.0.0", HTTP_PORT), make_http_handler(bridge))
    log("HTTP server listening on :%s (hosts=%s)" % (HTTP_PORT, bridge.mqtt_hosts))

    def shutdown_handler(signum, frame):
        log("Shutting down on signal %s" % signum)
        bridge.stop()
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, shutdown_handler)
    signal.signal(signal.SIGINT, shutdown_handler)
    try:
        httpd.serve_forever()
    finally:
        bridge.stop()


if __name__ == "__main__":
    main()
