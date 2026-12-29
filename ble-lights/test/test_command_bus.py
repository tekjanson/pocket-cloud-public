import importlib.util
import io
import json
import os
import socket
import tempfile
import threading
import time
import unittest
from unittest import mock

MOD_PATH = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "pocket-ble-lights.py"))
SPEC = importlib.util.spec_from_file_location("pocket_ble_lights", MOD_PATH)
ble_mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ble_mod)


class FakeMqtt(object):
    def __init__(self):
        self.published = []
        self.connected = True
        self.active_host = "127.0.0.1"
        self.hosts = ["127.0.0.1"]

    def publish(self, topic, data, retain=False):
        self.published.append((topic, data, retain))
        return True

    def start(self):
        pass

    def stop(self):
        pass


class BleLightsCommandBusTests(unittest.TestCase):
    def setUp(self):
        self.orig_dbus = ble_mod.HAS_DBUS
        ble_mod.HAS_DBUS = False
        self.bridge = ble_mod.BleLightsBridge()
        self.bridge.mqtt = FakeMqtt()
        dev = next(iter(self.bridge.devices.values()))
        self.dev_id = dev.id
        self.applied = []

        def fake_apply(cmd):
            self.applied.append(cmd)
            return {"ok": True, "state": {"id": dev.id, "power": True, "brightnessPct": cmd.get("brightnessPct", 50)}}

        dev.apply_command = fake_apply

    def tearDown(self):
        ble_mod.HAS_DBUS = self.orig_dbus

    def test_capability_manifest_and_mqtt_rpc_reply(self):
        self.bridge._on_mqtt_message("$SYS/connected", "127.0.0.1")
        cap_msgs = [m for m in self.bridge.mqtt.published if m[0].startswith("pocketcloud/v1/capabilities/ble-lights/")]
        self.assertEqual(len(cap_msgs), 1)
        manifest = cap_msgs[0][1]
        self.assertEqual(manifest["app"], "ble-lights")
        self.assertIn("lights.ble.set", [a["id"] for a in manifest["actions"]])

        self.bridge._on_mqtt_message(
            "pocketcloud/v1/cmd/lights/ble/set",
            json.dumps({
                "v": 1,
                "cmdId": "cmd_1",
                "correlationId": "corr_1",
                "actionId": "lights.ble.set",
                "params": {"target": self.dev_id, "state": "ON", "brightnessPct": 25},
                "source": {"surface": "pocket-call", "actor": "user"},
                "replyTo": "pocketcloud/v1/reply/agent/corr_1",
            }),
        )
        self.assertEqual(len(self.applied), 1)
        self.assertEqual(self.applied[0]["brightnessPct"], 25)
        replies = [m for m in self.bridge.mqtt.published if m[0] == "pocketcloud/v1/reply/agent/corr_1"]
        self.assertEqual(len(replies), 1)
        self.assertTrue(replies[0][1]["ok"])
        self.assertEqual(replies[0][1]["status"], "ok")

    def test_http_execute_dry_run_and_status(self):
        code, dry = self.bridge.execute_command_envelope({
            "actionId": "lights.ble.set",
            "params": {"target": self.dev_id, "state": "OFF"},
            "options": {"dryRun": True},
        })
        self.assertEqual(code, 200)
        self.assertEqual(dry["status"], "dry_run")
        self.assertEqual(len(self.applied), 0)

        code2, st = self.bridge.execute_command_envelope({"actionId": "lights.ble.status", "params": {}})
        self.assertEqual(code2, 200)
        self.assertTrue(st["ok"])
        self.assertEqual(len(st["result"]["devices"]), len(self.bridge.devices))

    def test_mqtt_ble_control_repair_and_command_bus_repair(self):
        dev = self.bridge.devices[self.dev_id]
        repaired = []

        def fake_repair():
            repaired.append(dev.id)
            dev.ble_connected = True
            return {"ok": True, "repaired": True, "state": dev.get_state_payload(), "error": None}

        dev.repair_ble = fake_repair
        self.bridge._on_mqtt_message(
            "pocketcloud/v1/ble-lights/%s/ble-control" % self.dev_id,
            json.dumps({"action": "repair", "syncCommand": {"state": "ON", "effect": "warm_gold"}}),
        )
        deadline = time.time() + 2.0
        while not self.applied and time.time() < deadline:
            time.sleep(0.02)
        self.assertEqual(repaired, [self.dev_id])
        self.assertEqual(len(self.applied), 1)
        self.assertEqual(self.applied[0]["effect"], "warm_gold")
        topics = [m[0] for m in self.bridge.mqtt.published]
        self.assertTrue(any(t.startswith("homeassistant/light/pocketcloud_") for t in topics))
        self.assertIn("pocketcloud/v1/ble-lights/%s/availability" % self.dev_id, topics)
        self.assertIn("pocketcloud/v1/ble-lights/%s/state" % self.dev_id, topics)

        code, reply = self.bridge.execute_command_envelope({
            "actionId": "lights.ble.repair",
            "params": {"target": self.dev_id, "syncCommand": {"state": "ON", "effect": "fireworks"}},
        })
        self.assertEqual(code, 200)
        self.assertTrue(reply["ok"])
        self.assertEqual(len(repaired), 2)
        self.assertEqual(self.applied[-1]["effect"], "fireworks")


class SurplifeBleRecoveryTests(unittest.TestCase):
    def _make_device(self):
        events = []
        dev = ble_mod.SurplifeBleDevice(
            {
                "id": "christmas-star",
                "name": "Christmas Star",
                "mac": "02:00:00:00:00:01",
                "roomId": "sitting_room",
                "segmentCount": 20,
            },
            bus=None,
            on_state_change=lambda dev_id: events.append(dev_id),
        )
        dev.ble_connected = True
        dev.write_char_path = "/org/bluez/hci0/dev_08_65_F0_41_DE_29/service0012/char0016"
        return dev, events

    def test_in_progress_triggers_recovery_and_retries_once(self):
        dev, _ = self._make_device()
        calls = {"write": 0, "recover": 0}

        def fake_write(_pkt):
            calls["write"] += 1
            if calls["write"] == 1:
                raise RuntimeError("org.bluez.Error.InProgress: In Progress")

        def fake_recover():
            calls["recover"] += 1
            dev.ble_connected = True
            return True

        dev._write_packet = fake_write
        dev._recover_connection = fake_recover

        res = dev.apply_command({"state": "ON"})
        self.assertTrue(res["ok"])
        self.assertEqual(calls["recover"], 1)
        self.assertEqual(calls["write"], 2)
        self.assertIsNone(res["state"]["lastError"])
        self.assertEqual(res["state"]["state"], "ON")

    def test_persistent_noreply_marks_disconnected_after_retry(self):
        dev, _ = self._make_device()
        disconnect_calls = []

        def fake_write(_pkt):
            raise RuntimeError("org.freedesktop.DBus.Error.NoReply: Did not receive a reply")

        def fake_disconnect(remove_device=False):
            disconnect_calls.append(remove_device)
            dev.ble_connected = False
            dev.write_char_path = None

        def fake_recover():
            fake_disconnect(remove_device=True)
            dev.ble_connected = True
            return True

        dev._write_packet = fake_write
        dev._disconnect_dbus = fake_disconnect
        dev._recover_connection = fake_recover

        res = dev.apply_command({"state": "OFF"})
        self.assertFalse(res["ok"])
        self.assertIn("NoReply", res["error"])
        self.assertFalse(dev.ble_connected)
        self.assertFalse(dev.get_state_payload()["online"])
        self.assertEqual(disconnect_calls, [True, True])

    def test_write_packet_uses_acquired_fd_and_closes_on_oserror(self):
        dev, _ = self._make_device()
        r_fd, w_fd = os.pipe()
        try:
            dev._write_fd = w_fd
            dev._write_packet(b"\x01\x02\x03")
            self.assertEqual(os.read(r_fd, 3), b"\x01\x02\x03")
        finally:
            os.close(r_fd)
            dev._close_write_fd()

        # Closed fd raises OSError and clears _write_fd cleanly
        r_fd2, w_fd2 = os.pipe()
        os.close(r_fd2)
        dev._write_fd = w_fd2
        with self.assertRaises(OSError):
            dev._write_packet(b"\x01\x02\x03")
        self.assertIsNone(dev._write_fd)

    def test_probe_connection_succeeds_when_notify_arrives(self):
        dev, _ = self._make_device()
        orig_timeout = ble_mod.BLE_PROBE_TIMEOUT_SEC
        ble_mod.BLE_PROBE_TIMEOUT_SEC = 0.5
        try:
            dev._missed_probes = 1
            writes = []

            def fake_write(pkt):
                writes.append(pkt)
                resp = bytes([
                    0xEA, 0x81, 0x00, 0x01, 0x00, 0x0C,
                    0x23, 0x25, 0x03, 0x3C, 0x00, 0x00, 0x64, 0x64, 0x00, 0x64,
                ])
                dev._handle_notify(resp)

            dev._write_packet = fake_write
            ok = dev._probe_connection()
            self.assertTrue(ok)
            self.assertEqual(len(writes), 1)
            self.assertEqual(dev._missed_probes, 0)
            self.assertIsNotNone(dev.get_state_payload()["lastNotifyAt"])
        finally:
            ble_mod.BLE_PROBE_TIMEOUT_SEC = orig_timeout

    def test_probe_connection_recovers_after_two_missed_notifies(self):
        dev, _ = self._make_device()
        orig_timeout = ble_mod.BLE_PROBE_TIMEOUT_SEC
        ble_mod.BLE_PROBE_TIMEOUT_SEC = 0.05
        try:
            recover_calls = []
            dev._write_packet = lambda _pkt: None
            dev._recover_connection = lambda: recover_calls.append(True) or True

            ok1 = dev._probe_connection()
            self.assertFalse(ok1)
            self.assertEqual(dev._missed_probes, 1)
            self.assertEqual(len(recover_calls), 0)

            ok2 = dev._probe_connection()
            self.assertTrue(ok2)
            self.assertEqual(len(recover_calls), 1)
        finally:
            ble_mod.BLE_PROBE_TIMEOUT_SEC = orig_timeout

    def test_connect_once_clears_stale_cache_after_two_failures(self):
        dev, _ = self._make_device()
        dev._consecutive_connect_failures = 2
        removed = []

        dev._disconnect_dbus = lambda remove_device=False: removed.append(remove_device)
        dev._find_device_path = lambda: None
        dev._bounded_discover = lambda timeout_sec=6.5: None

        ok = dev._connect_once()
        self.assertFalse(ok)
        self.assertEqual(removed, [True])

    def test_repair_ble_resets_state_purges_cache_and_reconnects(self):
        dev, events = self._make_device()
        dev.ble_released = True
        dev._backoff_sec = 60.0
        dev._next_attempt_at = time.time() + 120.0
        dev._consecutive_connect_failures = 9
        dev._missed_probes = 3
        dev.last_error = "stale error"
        removed = []
        connects = []
        powered = []

        dev._disconnect_dbus = lambda remove_device=False: removed.append(remove_device)
        dev._ensure_adapter_powered = lambda: powered.append(True)

        def fake_connect():
            connects.append(True)
            dev.ble_connected = True
            return True

        dev._connect_once = fake_connect
        res = dev.repair_ble()
        self.assertTrue(res["ok"])
        self.assertTrue(res["repaired"])
        self.assertEqual(removed, [True])
        self.assertEqual(powered, [True])
        self.assertEqual(connects, [True])
        self.assertFalse(dev.ble_released)
        self.assertEqual(dev._backoff_sec, 2.0)
        self.assertEqual(dev._consecutive_connect_failures, 0)
        self.assertEqual(dev._missed_probes, 0)
        self.assertIsNone(dev.last_error)
        self.assertTrue(events)


class MqttBrokerDiscoveryTests(unittest.TestCase):
    def test_discover_cluster_mqtt_hosts_docker_and_hosted(self):
        overview = {
            "apps": [
                {
                    "name": "mosquitto",
                    "instances": [
                        {
                            "nodeId": "node-2",
                            "online": True,
                            "state": "down",
                            "lanIp": "192.0.2.47",
                            "tailscaleIp": "100.64.0.47",
                        },
                        {
                            "nodeId": "node-1",
                            "online": True,
                            "state": "run",
                            "lanIp": "192.0.2.38",
                            "tailscaleIp": "100.64.0.38",
                        },
                    ],
                },
                {
                    "name": "mqtt",
                    "containerName": "mqtt",
                    "instances": [
                        {
                            "nodeId": "gpu-host-1",
                            "online": True,
                            "state": "run",
                            "lanIp": "192.0.2.187",
                            "tailscaleIp": "100.64.0.187",
                        }
                    ],
                },
            ]
        }

        class FakeResp(object):
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return json.dumps(overview).encode("utf-8")

        with mock.patch.object(ble_mod.urllib.request, "urlopen", return_value=FakeResp()):
            hosts = ble_mod.discover_cluster_mqtt_hosts("http://127.0.0.1:8080")

        self.assertEqual(
            hosts,
            ["node-1", "100.64.0.38", "192.0.2.38", "gpu-host-1", "100.64.0.187", "192.0.2.187"],
        )

    def test_build_mqtt_hosts_prioritizes_discovered_and_deduplicates(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            site_file = os.path.join(tmpdir, "site-config.json")
            peers_file = os.path.join(tmpdir, "peers.json")
            with open(site_file, "w") as f:
                json.dump({
                    "endpoints": {
                        "gpuHostNode": "gpu-host-1",
                        "mqttPrimaryHost": "192.0.2.47",
                        "mqttFallbackHost": "100.64.0.47",
                        "haFallbackUrl": "http://100.64.0.187:8123",
                        "upstreamIp": "192.0.2.187",
                    }
                }, f)
            with open(peers_file, "w") as f:
                json.dump({
                    "peers": [
                        {"id": "gpu-host-1", "lanIp": "192.0.2.187", "tailscaleIp": "100.64.0.187"}
                    ]
                }, f)

            orig_site = ble_mod.SITE_CONFIG_FILE
            orig_peers = ble_mod.PEERS_FILE
            ble_mod.SITE_CONFIG_FILE = site_file
            ble_mod.PEERS_FILE = peers_file
            try:
                with mock.patch.object(ble_mod, "discover_cluster_mqtt_hosts", return_value=["gpu-host-1", "100.64.0.187"]):
                    with mock.patch.dict(os.environ, {"MQTT_HOST": "192.0.2.187", "MQTT_FALLBACK_HOST": "192.0.2.47"}, clear=False):
                        hosts = ble_mod.build_mqtt_hosts(include_discovery=True)
            finally:
                ble_mod.SITE_CONFIG_FILE = orig_site
                ble_mod.PEERS_FILE = orig_peers

        self.assertEqual(hosts[:3], ["gpu-host-1", "100.64.0.187", "192.0.2.187"])
        self.assertEqual(len(hosts), len(set(hosts)))
        self.assertIn("192.0.2.47", hosts)
        self.assertIn("100.64.0.47", hosts)

    def test_simple_mqtt_client_refreshes_hosts_on_cycle_start(self):
        calls = []
        refreshed_lists = [["192.0.2.47"], ["127.0.0.1"]]
        events = []
        done = threading.Event()

        def refresh_fn():
            calls.append(len(calls))
            return refreshed_lists[min(len(calls) - 1, len(refreshed_lists) - 1)]

        def on_msg(topic, msg):
            events.append((topic, msg))
            if topic == "$SYS/connected":
                done.set()

        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen(2)
        port = srv.getsockname()[1]

        def accept_one():
            conn, _ = srv.accept()
            try:
                conn.recv(1024)
                # CONNACK accepted (0x20 0x02 0x00 0x00)
                conn.sendall(b"\x20\x02\x00\x00")
                conn.recv(1024)
                time.sleep(0.2)
            finally:
                conn.close()

        t_srv = threading.Thread(target=accept_one, daemon=True)
        t_srv.start()

        client = ble_mod.SimpleMqttClient(
            ["192.0.2.47"],
            port,
            on_msg,
            refresh_hosts_fn=refresh_fn,
        )
        try:
            with mock.patch.object(ble_mod.socket, "create_connection", side_effect=[
                OSError("refused"),
                socket.create_connection(("127.0.0.1", port), timeout=2.0),
            ]):
                client.start()
                self.assertTrue(done.wait(timeout=5.0))
            self.assertGreaterEqual(len(calls), 2)
            self.assertIn(("$SYS/connected", "127.0.0.1"), events)
        finally:
            client.stop()
            t_srv.join(timeout=2.0)
            srv.close()


if __name__ == "__main__":
    unittest.main()
