#!/usr/bin/env python3
"""
Pocket Cloud BLE Bridge for iStar / SWAN Smart Body Fat Scale (MGB 0xFFB0).

Connects via BlueZ D-Bus (no external pip dependencies), completes the MGB
0xFFB1/0xFFB2 initialization handshake on wakeup, decodes live/final weight and
bioelectrical impedance measurements, computes BMI & body composition metrics,
stores history in ~/.cluster/ble-scale-history.json, and publishes Home
Assistant MQTT Discovery + telemetry/weigh-in events to the cluster broker.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import json
import math
import os
from pathlib import Path
import socket
import struct
import sys
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
import urllib.error
import urllib.parse
import urllib.request

SERVICE_UUID = "0000ffb0-0000-1000-8000-00805f9b34fb"
CHAR_CFG_UUID = "0000ffb1-0000-1000-8000-00805f9b34fb"
CHAR_CTRL_UUID = "0000ffb2-0000-1000-8000-00805f9b34fb"

DEFAULT_MAC = os.environ.get("BLE_SCALE_MAC", "").strip().upper()
DEFAULT_NAME = os.environ.get("BLE_SCALE_NAME", "SWAN").strip()
DEFAULT_DEVICE_ID = os.environ.get("BLE_SCALE_DEVICE_ID", "ble_scale").strip()
DEFAULT_MQTT_HOSTS = [
    h.strip() for h in os.environ.get("MQTT_HOSTS", "127.0.0.1").split(",") if h.strip()
]
DEFAULT_MQTT_PORT = 1883

CLUSTER_DIR = Path.home() / ".cluster"
DEFAULT_CONFIG_PATH = CLUSTER_DIR / "ble-scale.json"
DEFAULT_HISTORY_PATH = CLUSTER_DIR / "ble-scale-history.json"
DISCOVERY_PREFIX = "homeassistant"
STATE_TOPIC_PREFIX = "pocketcloud/v1/sensors"

UNIT_CODES = {"kg": 1, "lb": 2, "st": 3}

SENSORS: List[Dict[str, Any]] = [
    {
        "key": "weight_lb",
        "name": "Weight (lb)",
        "unit": "lb",
        "device_class": "weight",
        "state_class": "measurement",
        "icon": "mdi:scale-bathroom",
    },
    {
        "key": "weight_kg",
        "name": "Weight (kg)",
        "unit": "kg",
        "device_class": "weight",
        "state_class": "measurement",
        "icon": "mdi:scale-bathroom",
    },
    {
        "key": "bmi",
        "name": "BMI",
        "unit": "kg/m²",
        "device_class": None,
        "state_class": "measurement",
        "icon": "mdi:human-male-height",
    },
    {
        "key": "body_fat_pct",
        "name": "Body Fat",
        "unit": "%",
        "device_class": None,
        "state_class": "measurement",
        "icon": "mdi:percent",
    },
    {
        "key": "body_water_pct",
        "name": "Body Water",
        "unit": "%",
        "device_class": None,
        "state_class": "measurement",
        "icon": "mdi:water-percent",
    },
    {
        "key": "muscle_pct",
        "name": "Muscle Mass",
        "unit": "%",
        "device_class": None,
        "state_class": "measurement",
        "icon": "mdi:arm-flex",
    },
    {
        "key": "bone_kg",
        "name": "Bone Mass",
        "unit": "kg",
        "device_class": "weight",
        "state_class": "measurement",
        "icon": "mdi:bone",
    },
    {
        "key": "impedance_ohm",
        "name": "Impedance",
        "unit": "Ω",
        "device_class": None,
        "state_class": "measurement",
        "icon": "mdi:omega",
    },
]


def default_config() -> Dict[str, Any]:
    return {
        "mac": DEFAULT_MAC,
        "name": DEFAULT_NAME,
        "deviceId": DEFAULT_DEVICE_ID,
        "friendlyName": "iStar Smart Scale",
        "mqttHosts": list(DEFAULT_MQTT_HOSTS),
        "mqttPort": DEFAULT_MQTT_PORT,
        "userProfile": {
            "sex": "male",
            "age": 35,
            "heightCm": 178,
            "unit": "lb",
        },
        "waymarkSheetId": None,
        "waymarkCalorieSheetId": None,
        "waymarkOAuthTokenPath": str(Path.home() / ".config/gcloud/waymark-oauth-token.json"),
        "calorieSync": {
            "enabled": True,
            "baselineLb": 180.0,
            "maxDeltaLb": 25.0,
            "minLb": 140.0,
            "maxLb": 230.0,
            "dedupeMinutes": 5,
            "lastSyncedAt": None,
            "lastSyncedLb": None,
        },
    }


def load_config(path: Path = DEFAULT_CONFIG_PATH) -> Dict[str, Any]:
    cfg = default_config()
    if path.exists():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                for key, value in loaded.items():
                    if key in ("userProfile", "calorieSync") and isinstance(value, dict):
                        cfg[key].update(value)
                    elif value is not None:
                        cfg[key] = value
        except (OSError, json.JSONDecodeError) as exc:
            log(f"Warning: failed reading config {path}: {exc}")
    return cfg


def save_config(cfg: Dict[str, Any], path: Path = DEFAULT_CONFIG_PATH) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")


def log(msg: str) -> None:
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)


# ---------------------------------------------------------------------------
# MGB (0xFFB0) BLE Protocol Codec & BIA Calculator
# ---------------------------------------------------------------------------


def build_cfg_frame(b2: int, b3: int, b4: int, b5: int) -> bytes:
    """Build an 8-byte MGB 0xFFB1 configuration packet with checksum."""
    payload = [0xAC, 0x02, b2 & 0xFF, b3 & 0xFF, b4 & 0xFF, b5 & 0xFF, 0xCC]
    checksum = sum(payload[2:7]) & 0xFF
    payload.append(checksum)
    return bytes(payload)


def build_init_sequence(
    profile: Optional[Dict[str, Any]] = None,
    now: Optional[datetime] = None,
) -> List[bytes]:
    """Return the 6-frame MGB init handshake required on connect."""
    prof = profile or {}
    sex_raw = str(prof.get("sex", "male")).strip().lower()
    sex_byte = 2 if sex_raw in ("f", "female", "2") else 1
    age = max(10, min(99, int(prof.get("age", 35))))
    height_cm = max(100, min(220, int(round(float(prof.get("heightCm", 178))))))
    unit_key = str(prof.get("unit", "lb")).strip().lower()
    unit_code = UNIT_CODES.get(unit_key, 2)

    dt = now or datetime.now()
    yy = max(0, min(99, dt.year - 2000))

    return [
        build_cfg_frame(0xF7, 0, 0, 0),
        build_cfg_frame(0xFA, 0, 0, 0),
        build_cfg_frame(0xFB, sex_byte, age, height_cm),
        build_cfg_frame(0xFD, yy, dt.month, dt.day),
        build_cfg_frame(0xFC, dt.hour, dt.minute, dt.second),
        build_cfg_frame(0xFE, 6, unit_code, 0),
    ]


def parse_mgb_frame(data: bytes) -> Optional[Dict[str, Any]]:
    """
    Decode either an 8-byte MGB streaming frame or a 20-byte composite part.

    Returns a dict with a ``kind`` key, or None if the frame is invalid/ignored.
    """
    if not data:
        return None

    n = len(data)
    if n == 8 and data[0] == 0xAC and data[1] == 0x02:
        checksum = sum(data[2:7]) & 0xFF
        if checksum != data[7]:
            return None
        b2, b3, b4, b5, b6 = data[2], data[3], data[4], data[5], data[6]
        if b6 == 0xCE and b4 == 0x00 and b5 == 0x00:
            weight_kg = ((b2 << 8) | b3) / 100.0
            if 2.0 <= weight_kg <= 250.0:
                return {"kind": "live_weight", "weight_kg": round(weight_kg, 2)}
            return None
        if b6 == 0xCA and b4 == 0x00 and b5 == 0x00:
            weight_kg = ((b2 << 8) | b3) / 100.0
            if 2.0 <= weight_kg <= 250.0:
                return {"kind": "final_weight", "weight_kg": round(weight_kg, 2)}
            return None
        if b6 == 0xCB and b2 == 0xFD:
            if b3 == 0x01:
                impedance = (b4 << 8) | b5
                if 50 <= impedance <= 2000:
                    return {"kind": "impedance", "impedance_ohm": impedance}
            return None
        return None

    if n == 20:
        if data[0] == 0xAC and data[1] in (0x02, 0x03) and data[2] == 0xFF:
            weight_kg = ((data[12] << 8) | data[13]) / 10.0
            body_fat_pct = ((data[16] << 8) | data[17]) / 10.0
            if 2.0 <= weight_kg <= 250.0:
                out: Dict[str, Any] = {
                    "kind": "composite_part1",
                    "weight_kg": round(weight_kg, 2),
                }
                if 3.0 <= body_fat_pct <= 70.0:
                    out["body_fat_pct"] = round(body_fat_pct, 1)
                return out
            return None
        if data[0] == 0x01 and data[1] == 0x00:
            muscle_pct = ((data[3] << 8) | data[2]) / 10.0
            bmr_kcal = (data[5] << 8) | data[4]
            bone_kg = ((data[7] << 8) | data[6]) / 10.0
            water_pct = ((data[9] << 8) | data[8]) / 10.0
            return {
                "kind": "composite_part2",
                "muscle_pct": round(muscle_pct, 1) if 10.0 <= muscle_pct <= 80.0 else None,
                "bmr_kcal": bmr_kcal if 500 <= bmr_kcal <= 5000 else None,
                "bone_kg": round(bone_kg, 2) if 0.5 <= bone_kg <= 10.0 else None,
                "body_water_pct": round(water_pct, 1) if 20.0 <= water_pct <= 85.0 else None,
            }

    return None


def _clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, val))


def enrich_measurement(
    raw: Dict[str, Any],
    profile: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Compute lb/kg weights, BMI, and BIA body composition metrics when impedance
    is available (preserving any values already decoded from 20-byte frames).
    """
    prof = profile or {}
    weight_kg = float(raw["weight_kg"])
    weight_lb = round(weight_kg * 2.20462262185, 2)
    height_cm = max(100.0, min(220.0, float(prof.get("heightCm", 178))))
    height_m = height_cm / 100.0
    age = max(10.0, min(99.0, float(prof.get("age", 35))))
    is_female = str(prof.get("sex", "male")).strip().lower() in ("f", "female", "2")

    bmi = round(weight_kg / (height_m * height_m), 2)
    out: Dict[str, Any] = {
        "weight_kg": round(weight_kg, 2),
        "weight_lb": weight_lb,
        "bmi": bmi,
    }

    if raw.get("impedance_ohm") is not None:
        imp = int(raw["impedance_ohm"])
        out["impedance_ohm"] = imp

        # Standard 4-electrode BIA estimation (MGB / Yunmai / Mi Scale family)
        lbm_coeff = (height_cm * 9.058 / 100.0) * (height_cm / 100.0)
        lbm = lbm_coeff + 12.226 + weight_kg * 0.32 - imp * 0.0068 - age * (0.0542 if is_female else 0.03)
        fat_pct = _clamp(((weight_kg - lbm) / weight_kg) * 100.0, 4.0, 60.0)
        if is_female:
            fat_pct = _clamp(fat_pct + 4.5, 5.0, 65.0)
        water_pct = _clamp((100.0 - fat_pct) * (0.715 if is_female else 0.725), 25.0, 80.0)
        bone_kg = _clamp((lbm * 0.052) + (0.0 if is_female else 0.25), 1.0, 6.0)
        muscle_pct = _clamp(((lbm - bone_kg) / weight_kg) * 100.0, 20.0, 75.0)
        bmr_kcal = round((10.0 * weight_kg) + (6.25 * height_cm) - (5.0 * age) + (-161 if is_female else 5))

        out["body_fat_pct"] = round(fat_pct, 1)
        out["body_water_pct"] = round(water_pct, 1)
        out["muscle_pct"] = round(muscle_pct, 1)
        out["bone_kg"] = round(bone_kg, 2)
        out["bmr_kcal"] = bmr_kcal

    for passthrough in ("body_fat_pct", "body_water_pct", "muscle_pct", "bone_kg", "bmr_kcal"):
        if raw.get(passthrough) is not None:
            out[passthrough] = raw[passthrough]

    return out


# ---------------------------------------------------------------------------
# Minimal Pure-Python MQTT 3.1.1 Publisher (Zero External Dependencies)
# ---------------------------------------------------------------------------


def _encode_varint(n: int) -> bytes:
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


def _encode_mqtt_str(text: str) -> bytes:
    raw = text.encode("utf-8")
    return struct.pack(">H", len(raw)) + raw


def encode_mqtt_connect(client_id: str, keepalive: int = 30) -> bytes:
    var_header = _encode_mqtt_str("MQTT") + b"\x04\x02" + struct.pack(">H", keepalive)
    payload = _encode_mqtt_str(client_id)
    remaining = var_header + payload
    return b"\x10" + _encode_varint(len(remaining)) + remaining


def encode_mqtt_publish(topic: str, payload: Any, retain: bool = False) -> bytes:
    if isinstance(payload, (dict, list)):
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    elif isinstance(payload, bytes):
        body = payload
    else:
        body = str(payload).encode("utf-8")
    flags = 0x31 if retain else 0x30
    remaining = _encode_mqtt_str(topic) + body
    return bytes([flags]) + _encode_varint(len(remaining)) + remaining


def publish_mqtt_messages(
    hosts: List[str],
    port: int,
    messages: List[Tuple[str, Any, bool]],
    client_id: str = "pocket-cloud-ble-scale",
    timeout_sec: float = 2.0,
) -> Optional[str]:
    """Connect to the first reachable MQTT broker and publish all messages."""
    if not messages:
        return None
    last_err: Optional[Exception] = None
    for host in hosts:
        if not host:
            continue
        sock: Optional[socket.socket] = None
        try:
            sock = socket.create_connection((host, int(port)), timeout=timeout_sec)
            sock.settimeout(timeout_sec)
            sock.sendall(encode_mqtt_connect(f"{client_id}-{os.getpid()}"))
            connack = sock.recv(4)
            if len(connack) < 4 or connack[0] != 0x20 or connack[3] != 0x00:
                raise RuntimeError(f"MQTT CONNACK rejected: {connack.hex()}")
            for topic, payload, retain in messages:
                sock.sendall(encode_mqtt_publish(topic, payload, retain=retain))
            sock.sendall(b"\xe0\x00")
            return host
        except OSError as exc:
            last_err = exc
        except Exception as exc:
            last_err = exc
        finally:
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
    if last_err:
        log(f"MQTT publish failed across {hosts}:{port}: {last_err}")
    return None


def build_discovery_messages(cfg: Dict[str, Any]) -> List[Tuple[str, Any, bool]]:
    device_id = cfg["deviceId"]
    mac = cfg["mac"]
    friendly_name = cfg.get("friendlyName") or "iStar Smart Scale"
    state_topic = f"{STATE_TOPIC_PREFIX}/{device_id}/state"
    avail_topic = f"{STATE_TOPIC_PREFIX}/{device_id}/availability"

    device_block = {
        "identifiers": [device_id, f"ble_{mac.replace(':', '').lower()}"],
        "name": friendly_name,
        "manufacturer": "iStar / SWAN (MGB)",
        "model": "Smart Body Fat Scale (0xFFB0)",
        "connections": [["mac", mac.lower()]],
    }

    messages: List[Tuple[str, Any, bool]] = []
    for sensor in SENSORS:
        key = sensor["key"]
        unique_id = f"{device_id}_{key}"
        topic = f"{DISCOVERY_PREFIX}/sensor/{unique_id}/config"
        payload: Dict[str, Any] = {
            "name": sensor["name"],
            "unique_id": unique_id,
            "state_topic": state_topic,
            "availability_topic": avail_topic,
            "payload_available": "online",
            "payload_not_available": "offline",
            "value_template": f"{{{{ value_json.{key} }}}}",
            "state_class": sensor["state_class"],
            "icon": sensor["icon"],
            "device": device_block,
        }
        if sensor.get("unit"):
            payload["unit_of_measurement"] = sensor["unit"]
        if sensor.get("device_class"):
            payload["device_class"] = sensor["device_class"]
        if key == "weight_lb":
            payload["json_attributes_topic"] = state_topic
        messages.append((topic, payload, True))

    messages.append((avail_topic, "online", True))
    return messages


def build_state_messages(
    cfg: Dict[str, Any],
    measurement: Dict[str, Any],
    waymark_logged: Optional[bool] = None,
    extra: Optional[Dict[str, Any]] = None,
) -> List[Tuple[str, Any, bool]]:
    device_id = cfg["deviceId"]
    state_topic = f"{STATE_TOPIC_PREFIX}/{device_id}/state"
    avail_topic = f"{STATE_TOPIC_PREFIX}/{device_id}/availability"
    event_topic = f"{STATE_TOPIC_PREFIX}/{device_id}/weighin"

    state_payload = {
        "device_id": device_id,
        "mac": cfg["mac"],
        "timestamp": measurement.get("timestamp")
        or datetime.now(timezone.utc).isoformat(timespec="seconds"),
        **measurement,
    }
    if waymark_logged is not None:
        state_payload["waymark_logged"] = waymark_logged
    if extra:
        state_payload.update(extra)

    return [
        (avail_topic, "online", True),
        (state_topic, state_payload, True),
        (event_topic, state_payload, False),
    ]


def append_history(
    measurement: Dict[str, Any],
    history_path: Path = DEFAULT_HISTORY_PATH,
    max_entries: int = 500,
) -> None:
    history_path.parent.mkdir(parents=True, exist_ok=True)
    entries: List[Dict[str, Any]] = []
    if history_path.exists():
        try:
            loaded = json.loads(history_path.read_text(encoding="utf-8"))
            if isinstance(loaded, list):
                entries = loaded
        except (OSError, json.JSONDecodeError):
            entries = []
    entries.append(measurement)
    if len(entries) > max_entries:
        entries = entries[-max_entries:]
    history_path.write_text(json.dumps(entries, indent=2) + "\n", encoding="utf-8")


# ---------------------------------------------------------------------------
# Waymark Calorie Counter Google Sheets Sync
# ---------------------------------------------------------------------------

SHEETS_BASE_URL = "https://sheets.googleapis.com/v4/spreadsheets"
OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token"


def evaluate_calorie_sync(
    weight_lb: float,
    cfg: Dict[str, Any],
    now_dt: Optional[datetime] = None,
) -> Tuple[bool, str]:
    """Filter out non-owner weights and rapid duplicate weigh-ins."""
    sync_cfg = cfg.get("calorieSync") or {}
    if not sync_cfg.get("enabled", False):
        return False, "disabled"
    if not cfg.get("waymarkCalorieSheetId"):
        return False, "missing_sheet_id"

    min_lb = float(sync_cfg.get("minLb", 140.0))
    max_lb = float(sync_cfg.get("maxLb", 230.0))
    if weight_lb < min_lb or weight_lb > max_lb:
        return False, "out_of_range"

    baseline = sync_cfg.get("baselineLb")
    max_delta = float(sync_cfg.get("maxDeltaLb", 25.0))
    if baseline is not None and abs(weight_lb - float(baseline)) > max_delta:
        return False, "out_of_range"

    last_at = sync_cfg.get("lastSyncedAt")
    last_lb = sync_cfg.get("lastSyncedLb")
    dedupe_min = float(sync_cfg.get("dedupeMinutes", 5))
    if last_at and last_lb is not None and dedupe_min > 0:
        try:
            prev_dt = datetime.fromisoformat(str(last_at))
            cur_dt = now_dt or datetime.now(timezone.utc)
            if prev_dt.tzinfo is None:
                prev_dt = prev_dt.replace(tzinfo=timezone.utc)
            if cur_dt.tzinfo is None:
                cur_dt = cur_dt.replace(tzinfo=timezone.utc)
            age_sec = (cur_dt - prev_dt).total_seconds()
            if 0 <= age_sec < dedupe_min * 60.0 and abs(weight_lb - float(last_lb)) <= 0.2:
                return False, "duplicate"
        except ValueError:
            pass

    return True, "ok"


def get_waymark_access_token(token_path: Optional[str] = None) -> str:
    """Read Waymark OAuth token JSON and refresh it atomically when expired."""
    path = Path(token_path or (Path.home() / ".config/gcloud/waymark-oauth-token.json"))
    if not path.exists():
        raise FileNotFoundError(f"Waymark OAuth token not found at {path}")
    tok = json.loads(path.read_text(encoding="utf-8"))
    access = tok.get("access_token")
    expiry_ms = int(tok.get("expiry_date") or 0)
    if access and int(time.time() * 1000) < expiry_ms - 60_000:
        return str(access)

    refresh_tok = tok.get("refresh_token")
    client_id = tok.get("client_id")
    client_secret = tok.get("client_secret")
    if not refresh_tok or not client_id or not client_secret:
        if access:
            return str(access)
        raise RuntimeError("Waymark OAuth token expired and missing refresh credentials")

    form = urllib.parse.urlencode(
        {
            "client_id": client_id,
            "client_secret": client_secret,
            "refresh_token": refresh_tok,
            "grant_type": "refresh_token",
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        OAUTH_TOKEN_URL,
        data=form,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=12) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    new_access = data.get("access_token")
    if not new_access:
        raise RuntimeError(f"OAuth refresh returned no access_token: {data}")

    updated = {
        **tok,
        "access_token": new_access,
        "expiry_date": int(time.time() * 1000) + int(data.get("expires_in", 3600)) * 1000,
    }
    tmp_path = path.with_name(f"{path.name}.tmp.{os.getpid()}")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(updated, indent=2) + "\n")
    os.replace(tmp_path, path)
    return str(new_access)


def _google_api_json(
    url: str,
    token: str,
    method: str = "GET",
    body: Optional[Dict[str, Any]] = None,
    max_retries: int = 3,
) -> Dict[str, Any]:
    backoffs = (3, 8, 15)
    raw_body = json.dumps(body).encode("utf-8") if body is not None else None
    for attempt in range(max_retries + 1):
        headers = {"Authorization": f"Bearer {token}"}
        if raw_body is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=raw_body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                text = resp.read().decode("utf-8")
                return json.loads(text) if text else {}
        except urllib.error.HTTPError as exc:
            if exc.code == 429 and attempt < max_retries:
                wait_s = backoffs[min(attempt, len(backoffs) - 1)]
                log(f"Google Sheets API 429 rate limit; retrying in {wait_s}s...")
                time.sleep(wait_s)
                continue
            err_body = exc.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"Google Sheets API HTTP {exc.code}: {err_body}") from exc
    raise RuntimeError("Google Sheets API retry loop exhausted")


def build_calorie_weight_row(
    measurement: Dict[str, Any],
    now_dt: Optional[datetime] = None,
) -> List[str]:
    dt = now_dt or datetime.now()
    weight_lb = float(measurement["weight_lb"])
    weight_str = f"{round(weight_lb, 1):.1f}".rstrip("0").rstrip(".")
    details: List[str] = []
    if measurement.get("body_fat_pct") is not None:
        details.append(f"BF {measurement['body_fat_pct']}%")
    if measurement.get("bmi") is not None:
        details.append(f"BMI {measurement['bmi']}")
    notes = f"iStar BLE scale ({', '.join(details)})" if details else "iStar BLE scale"
    return [dt.strftime("%Y-%m-%d"), dt.strftime("%H:%M"), weight_str, "lbs", notes]


def find_profile_weight_row(profile_values: List[List[Any]]) -> Optional[int]:
    """Return 1-based row index of 'weightKg' in Profile!A1:B20, or None."""
    for idx, row in enumerate(profile_values, start=1):
        if row and str(row[0]).strip() == "weightKg":
            return idx
    return None


def sync_to_waymark_calorie(
    cfg: Dict[str, Any],
    measurement: Dict[str, Any],
    config_path: Path = DEFAULT_CONFIG_PATH,
) -> Tuple[bool, str]:
    now_utc = datetime.now(timezone.utc)
    should_sync, reason = evaluate_calorie_sync(float(measurement["weight_lb"]), cfg, now_dt=now_utc)
    if not should_sync:
        log(f"Waymark Calorie sync skipped ({reason}): {measurement['weight_lb']} lb")
        return False, reason

    sid = str(cfg["waymarkCalorieSheetId"])
    token = get_waymark_access_token(cfg.get("waymarkOAuthTokenPath"))
    row = build_calorie_weight_row(measurement)

    append_url = (
        f"{SHEETS_BASE_URL}/{sid}/values/{urllib.parse.quote('Weight!A:E')}:append"
        "?valueInputOption=RAW&insertDataOption=INSERT_ROWS"
    )
    _google_api_json(append_url, token, method="POST", body={"values": [row]})

    profile_url = f"{SHEETS_BASE_URL}/{sid}/values/{urllib.parse.quote('Profile!A1:B20')}"
    profile_resp = _google_api_json(profile_url, token, method="GET")
    profile_rows = profile_resp.get("values") or []
    weight_row = find_profile_weight_row(profile_rows)
    if weight_row is not None:
        put_range = urllib.parse.quote(f"Profile!B{weight_row}")
        put_url = f"{SHEETS_BASE_URL}/{sid}/values/{put_range}?valueInputOption=RAW"
        kg_str = str(round(float(measurement["weight_kg"]), 1))
        _google_api_json(put_url, token, method="PUT", body={"values": [[kg_str]]})

    # Sync sex/age/heightCm back from Calorie Profile into local userProfile
    profile_map = {str(r[0]).strip(): str(r[1]).strip() for r in profile_rows[1:] if len(r) >= 2}
    user_prof = cfg.setdefault("userProfile", {})
    if profile_map.get("sex") in ("male", "female"):
        user_prof["sex"] = profile_map["sex"]
    if profile_map.get("age", "").isdigit():
        user_prof["age"] = int(profile_map["age"])
    try:
        if "heightCm" in profile_map:
            user_prof["heightCm"] = int(round(float(profile_map["heightCm"])))
    except ValueError:
        pass

    rounded_lb = round(float(measurement["weight_lb"]), 1)
    sync_cfg = cfg.setdefault("calorieSync", {})
    sync_cfg["baselineLb"] = rounded_lb
    sync_cfg["lastSyncedLb"] = rounded_lb
    sync_cfg["lastSyncedAt"] = now_utc.isoformat(timespec="seconds")
    save_config(cfg, config_path)
    log(f"Synced weigh-in {row[2]} lbs to Waymark Calorie Counter ({sid})")
    return True, "synced"


# ---------------------------------------------------------------------------
# BlueZ D-Bus BLE Daemon
# ---------------------------------------------------------------------------


class ScaleSession:
    """Stateful collector for a single scale wakeup/connection."""

    def __init__(
        self,
        profile: Dict[str, Any],
        on_final: Callable[[Dict[str, Any]], None],
        grace_sec: float = 4.0,
    ) -> None:
        self.profile = profile
        self.on_final = on_final
        self.grace_sec = grace_sec
        self.final_weight_kg: Optional[float] = None
        self.impedance_ohm: Optional[int] = None
        self.composite: Dict[str, Any] = {}
        self.last_live_kg: Optional[float] = None
        self.completed = False
        self.first_final_ts: Optional[float] = None

    def feed(self, data: bytes, now: Optional[float] = None) -> Optional[Dict[str, Any]]:
        if self.completed:
            return None
        parsed = parse_mgb_frame(data)
        if not parsed:
            return None
        ts = now if now is not None else time.monotonic()
        kind = parsed["kind"]

        if kind == "live_weight":
            self.last_live_kg = parsed["weight_kg"]
            return None

        if kind == "final_weight":
            self.final_weight_kg = parsed["weight_kg"]
            if self.first_final_ts is None:
                self.first_final_ts = ts
            return self._try_complete()

        if kind == "impedance":
            self.impedance_ohm = parsed["impedance_ohm"]
            return self._try_complete()

        if kind == "composite_part1":
            self.final_weight_kg = parsed["weight_kg"]
            if "body_fat_pct" in parsed:
                self.composite["body_fat_pct"] = parsed["body_fat_pct"]
            if self.first_final_ts is None:
                self.first_final_ts = ts
            return None

        if kind == "composite_part2":
            for key in ("muscle_pct", "bmr_kcal", "bone_kg", "body_water_pct"):
                if parsed.get(key) is not None:
                    self.composite[key] = parsed[key]
            if self.final_weight_kg is not None:
                return self._finish()
            return None

        return None

    def maybe_finalize_timeout(self, now: Optional[float] = None) -> Optional[Dict[str, Any]]:
        if self.completed or self.final_weight_kg is None or self.first_final_ts is None:
            return None
        ts = now if now is not None else time.monotonic()
        if ts - self.first_final_ts >= self.grace_sec:
            return self._finish()
        return None

    def _try_complete(self) -> Optional[Dict[str, Any]]:
        if self.final_weight_kg is not None and self.impedance_ohm is not None:
            return self._finish()
        return None

    def _finish(self) -> Dict[str, Any]:
        self.completed = True
        raw: Dict[str, Any] = {"weight_kg": self.final_weight_kg}
        if self.impedance_ohm is not None:
            raw["impedance_ohm"] = self.impedance_ohm
        raw.update(self.composite)
        enriched = enrich_measurement(raw, self.profile)
        enriched["timestamp"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        self.on_final(enriched)
        return enriched


def should_start_discovery(
    adapter_path: Optional[str],
    connecting: bool,
    connected: bool,
) -> bool:
    """Only start LE discovery when an adapter is known and no connection is active."""
    return bool(adapter_path) and not connecting and not connected


def format_adv_summary(props: Dict[str, Any]) -> str:
    """Format BlueZ Device1 advertisement properties (RSSI, mfg/service data, name)."""
    parts: List[str] = []
    if "RSSI" in props and props["RSSI"] is not None:
        parts.append(f"rssi={int(props['RSSI'])}dBm")
    if "ManufacturerData" in props and props["ManufacturerData"]:
        mfg_items: List[str] = []
        for company_id, raw in props["ManufacturerData"].items():
            hex_val = bytes(int(b) for b in raw).hex()
            mfg_items.append(f"0x{int(company_id):04x}:{hex_val}")
        parts.append(f"mfg={{{', '.join(mfg_items)}}}")
    if "ServiceData" in props and props["ServiceData"]:
        svc_items: List[str] = []
        for uuid, raw in props["ServiceData"].items():
            hex_val = bytes(int(b) for b in raw).hex()
            svc_items.append(f"{str(uuid)}:{hex_val}")
        parts.append(f"svc={{{', '.join(svc_items)}}}")
    if "Name" in props and props["Name"]:
        parts.append(f"name={str(props['Name'])}")
    return ", ".join(parts)


def run_ble_daemon(cfg: Dict[str, Any], config_path: Path = DEFAULT_CONFIG_PATH) -> int:
    import dbus
    import dbus.mainloop.glib
    from gi.repository import GLib

    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    bus = dbus.SystemBus()
    obj_mgr = dbus.Interface(
        bus.get_object("org.bluez", "/"),
        "org.freedesktop.DBus.ObjectManager",
    )

    target_mac = cfg["mac"].upper()
    target_name = str(cfg.get("name") or DEFAULT_NAME).upper()

    state: Dict[str, Any] = {
        "adapter_path": None,
        "device_path": None,
        "connecting": False,
        "connected": False,
        "initialized": False,
        "cfg_char": None,
        "ctrl_char": None,
        "last_done_ts": 0.0,
        "session": None,
        "grace_timer_id": None,
        "discovery_active": False,
        "discovery_timer_id": None,
        "connect_gen": 0,
    }

    def publish_discovery() -> None:
        msgs = build_discovery_messages(cfg)
        host = publish_mqtt_messages(cfg["mqttHosts"], cfg["mqttPort"], msgs)
        if host:
            log(f"Published HA MQTT Discovery ({len(SENSORS)} sensors) via {host}:{cfg['mqttPort']}")

    def find_adapter_and_device() -> None:
        objects = obj_mgr.GetManagedObjects()
        for path, ifaces in objects.items():
            if "org.bluez.Adapter1" in ifaces and state["adapter_path"] is None:
                state["adapter_path"] = str(path)
            dev = ifaces.get("org.bluez.Device1")
            if dev:
                addr = str(dev.get("Address", "")).upper()
                name = str(dev.get("Name", "")).upper()
                if addr == target_mac or (target_mac == "" and name == target_name):
                    state["device_path"] = str(path)

    def cancel_discovery_timer() -> None:
        if state["discovery_timer_id"] is not None:
            GLib.source_remove(state["discovery_timer_id"])
            state["discovery_timer_id"] = None

    def mark_device_trusted(device_path: Optional[str]) -> None:
        if not device_path:
            return
        try:
            dev_props = dbus.Interface(
                bus.get_object("org.bluez", device_path),
                "org.freedesktop.DBus.Properties",
            )
            dev_props.Set("org.bluez.Device1", "Trusted", dbus.Boolean(True))
        except dbus.DBusException:
            pass

    def ensure_discovery() -> None:
        if not should_start_discovery(state["adapter_path"], state["connecting"], state["connected"]):
            return
        try:
            adapter_obj = bus.get_object("org.bluez", state["adapter_path"])
            adapter_props = dbus.Interface(adapter_obj, "org.freedesktop.DBus.Properties")
            discovering = bool(adapter_props.Get("org.bluez.Adapter1", "Discovering"))
            if not discovering:
                adapter = dbus.Interface(adapter_obj, "org.bluez.Adapter1")
                try:
                    adapter.SetDiscoveryFilter(
                        {"Transport": dbus.String("le"), "DuplicateData": dbus.Boolean(True)}
                    )
                except dbus.DBusException:
                    try:
                        adapter.SetDiscoveryFilter({"Transport": dbus.String("le")})
                    except dbus.DBusException:
                        pass
                adapter.StartDiscovery()
                state["discovery_active"] = True
                log(f"Started BlueZ LE discovery on {state['adapter_path']} for {target_mac}")
        except dbus.DBusException as exc:
            log(f"Discovery start warning: {exc}")

    def stop_discovery() -> None:
        cancel_discovery_timer()
        if not state["adapter_path"]:
            return
        try:
            adapter_obj = bus.get_object("org.bluez", state["adapter_path"])
            adapter_props = dbus.Interface(adapter_obj, "org.freedesktop.DBus.Properties")
            if bool(adapter_props.Get("org.bluez.Adapter1", "Discovering")):
                adapter = dbus.Interface(adapter_obj, "org.bluez.Adapter1")
                adapter.StopDiscovery()
                state["discovery_active"] = False
                log(f"Paused BlueZ LE discovery on {state['adapter_path']} for connection")
        except dbus.DBusException:
            pass

    def schedule_discovery(delay_ms: int = 1200) -> None:
        cancel_discovery_timer()

        def _resume() -> bool:
            state["discovery_timer_id"] = None
            if should_start_discovery(state["adapter_path"], state["connecting"], state["connected"]):
                ensure_discovery()
            return False

        state["discovery_timer_id"] = GLib.timeout_add(delay_ms, _resume)

    def cancel_grace_timer() -> None:
        if state["grace_timer_id"] is not None:
            GLib.source_remove(state["grace_timer_id"])
            state["grace_timer_id"] = None

    def cleanup_connection() -> None:
        cancel_grace_timer()
        cancel_discovery_timer()
        ctrl = state.get("ctrl_char")
        if ctrl is not None:
            try:
                ctrl.StopNotify()
            except dbus.DBusException:
                pass
        if state.get("device_path"):
            try:
                dev = dbus.Interface(
                    bus.get_object("org.bluez", state["device_path"]),
                    "org.bluez.Device1",
                )
                dev.Disconnect()
            except dbus.DBusException:
                pass
        state["connecting"] = False
        state["connected"] = False
        state["initialized"] = False
        state["cfg_char"] = None
        state["ctrl_char"] = None
        state["session"] = None
        schedule_discovery(1200)

    def _sync_calorie_bg(measurement: Dict[str, Any]) -> None:
        try:
            synced, reason = sync_to_waymark_calorie(cfg, measurement, config_path=config_path)
        except Exception as exc:
            synced, reason = False, f"error: {exc}"
            log(f"Waymark Calorie sync failed: {exc}")
        follow_msgs = build_state_messages(
            cfg,
            measurement,
            waymark_logged=synced,
            extra={"waymark_calorie_synced": synced, "waymark_calorie_reason": reason},
        )
        publish_mqtt_messages(cfg["mqttHosts"], cfg["mqttPort"], follow_msgs)

    def on_measurement_complete(measurement: Dict[str, Any]) -> None:
        state["last_done_ts"] = time.monotonic()
        log(
            "Weigh-in captured: "
            f"{measurement['weight_lb']} lb ({measurement['weight_kg']} kg), "
            f"BMI {measurement['bmi']}, "
            f"BF {measurement.get('body_fat_pct', 'n/a')}%, "
            f"Imp {measurement.get('impedance_ohm', 'n/a')} ohm"
        )
        append_history(measurement)
        msgs = build_state_messages(cfg, measurement)
        host = publish_mqtt_messages(cfg["mqttHosts"], cfg["mqttPort"], msgs)
        if host:
            log(f"Published weigh-in to MQTT broker {host}:{cfg['mqttPort']}")
        threading.Thread(target=_sync_calorie_bg, args=(measurement,), daemon=True).start()
        GLib.timeout_add(400, lambda: (cleanup_connection(), False)[1])

    def find_gatt_chars(device_path: str) -> Tuple[Optional[str], Optional[str]]:
        cfg_path = None
        ctrl_path = None
        objects = obj_mgr.GetManagedObjects()
        prefix = device_path + "/"
        for path, ifaces in objects.items():
            spath = str(path)
            if not spath.startswith(prefix):
                continue
            ch = ifaces.get("org.bluez.GattCharacteristic1")
            if not ch:
                continue
            uuid = str(ch.get("UUID", "")).lower()
            if uuid == CHAR_CFG_UUID:
                cfg_path = spath
            elif uuid == CHAR_CTRL_UUID:
                ctrl_path = spath
        return cfg_path, ctrl_path

    def initialize_gatt() -> None:
        if state["initialized"] or not state["device_path"]:
            return
        cfg_path, ctrl_path = find_gatt_chars(state["device_path"])
        if not cfg_path or not ctrl_path:
            return
        state["initialized"] = True
        cfg_char = dbus.Interface(
            bus.get_object("org.bluez", cfg_path),
            "org.bluez.GattCharacteristic1",
        )
        ctrl_char = dbus.Interface(
            bus.get_object("org.bluez", ctrl_path),
            "org.bluez.GattCharacteristic1",
        )
        state["cfg_char"] = cfg_char
        state["ctrl_char"] = ctrl_char
        state["session"] = ScaleSession(cfg["userProfile"], on_measurement_complete)

        try:
            ctrl_char.StartNotify()
            for idx, frame in enumerate(build_init_sequence(cfg["userProfile"])):
                arr = dbus.Array([dbus.Byte(b) for b in frame], signature="y")
                cfg_char.WriteValue(arr, {"type": dbus.String("command")})
                if idx < 5:
                    time.sleep(0.05)
            log(f"Scale GATT initialized on {target_mac}; listening for weigh-in notifications")
        except dbus.DBusException as exc:
            log(f"GATT init error: {exc}")
            cleanup_connection()

    def connect_device(reason: str, adv_info: str = "") -> None:
        if state["connecting"] or state["connected"] or not state["device_path"]:
            return
        now_mono = time.monotonic()
        if now_mono - state["last_done_ts"] < 8.0:
            return
        state["connecting"] = True
        state["connect_gen"] += 1
        gen = state["connect_gen"]
        cancel_discovery_timer()
        stop_discovery()
        mark_device_trusted(state["device_path"])
        suffix = f"; {adv_info}" if adv_info else ""
        log(f"Scale wakeup detected ({reason}{suffix}); connecting to {target_mac}...")

        def on_connected() -> None:
            if gen != state["connect_gen"]:
                return
            state["connecting"] = False
            state["connected"] = True
            cancel_discovery_timer()
            log(f"Connected to {target_mac}; waiting for GATT services")
            if state["device_path"]:
                props = dbus.Interface(
                    bus.get_object("org.bluez", state["device_path"]),
                    "org.freedesktop.DBus.Properties",
                )
                if bool(props.Get("org.bluez.Device1", "ServicesResolved")):
                    initialize_gatt()

        def on_connect_err(err: Any) -> None:
            if gen != state["connect_gen"]:
                return
            state["connecting"] = False
            in_progress = "InProgress" in str(err)
            if not in_progress and state["device_path"]:
                try:
                    dev_obj = dbus.Interface(
                        bus.get_object("org.bluez", state["device_path"]),
                        "org.bluez.Device1",
                    )
                    dev_obj.Disconnect()
                except dbus.DBusException:
                    pass
            log(f"Connect attempt failed ({err}); waiting for next wakeup packet")
            schedule_discovery(2000 if in_progress else 1200)

        def _do_connect() -> bool:
            if gen != state["connect_gen"] or state["connected"] or not state["connecting"] or not state["device_path"]:
                return False
            try:
                dev = dbus.Interface(
                    bus.get_object("org.bluez", state["device_path"]),
                    "org.bluez.Device1",
                )
                dev.Connect(reply_handler=on_connected, error_handler=on_connect_err, timeout=30)
            except dbus.DBusException as exc:
                on_connect_err(exc)
            return False

        GLib.timeout_add(250, _do_connect)

    def schedule_grace_check() -> None:
        cancel_grace_timer()

        def _check() -> bool:
            state["grace_timer_id"] = None
            sess = state.get("session")
            if sess is not None and not sess.completed:
                sess.maybe_finalize_timeout()
            return False

        state["grace_timer_id"] = GLib.timeout_add(4200, _check)

    def on_interfaces_added(path: str, ifaces: Dict[str, Any]) -> None:
        dev = ifaces.get("org.bluez.Device1")
        if dev:
            addr = str(dev.get("Address", "")).upper()
            name = str(dev.get("Name", "")).upper()
            if addr == target_mac or name == target_name:
                state["device_path"] = str(path)
                connect_device("InterfacesAdded", format_adv_summary(dev))

    def on_interfaces_removed(path: str, interfaces: List[str]) -> None:
        if (
            str(path) == state.get("device_path")
            and "org.bluez.Device1" in interfaces
            and not state["connected"]
            and not state["connecting"]
        ):
            state["device_path"] = None

    def on_properties_changed(iface: str, changed: Dict[str, Any], _invalidated: Any, path: str = "") -> None:
        spath = str(path)
        if iface == "org.bluez.Device1" and spath == state.get("device_path"):
            if "RSSI" in changed or "ManufacturerData" in changed or "ServiceData" in changed:
                connect_device("BLE advertisement", format_adv_summary(changed))
            if changed.get("ServicesResolved"):
                state["connecting"] = False
                state["connected"] = True
                cancel_discovery_timer()
                initialize_gatt()
            if "Connected" in changed:
                if bool(changed["Connected"]):
                    state["connecting"] = False
                    state["connected"] = True
                    cancel_discovery_timer()
                elif state["connected"] or state["initialized"]:
                    log("Scale disconnected")
                    cleanup_connection()
            return

        if iface == "org.bluez.GattCharacteristic1":
            ctrl = state.get("ctrl_char")
            sess = state.get("session")
            if ctrl is not None and sess is not None and "Value" in changed:
                if spath.startswith((state.get("device_path") or "") + "/"):
                    raw_bytes = bytes(int(b) for b in changed["Value"])
                    log(f"MGB notify ({len(raw_bytes)}B): {raw_bytes.hex()}")
                    res = sess.feed(raw_bytes)
                    if res is None and sess.final_weight_kg is not None and not sess.completed:
                        schedule_grace_check()

    bus.add_signal_receiver(
        on_interfaces_added,
        dbus_interface="org.freedesktop.DBus.ObjectManager",
        signal_name="InterfacesAdded",
    )
    bus.add_signal_receiver(
        on_interfaces_removed,
        dbus_interface="org.freedesktop.DBus.ObjectManager",
        signal_name="InterfacesRemoved",
    )
    bus.add_signal_receiver(
        on_properties_changed,
        dbus_interface="org.freedesktop.DBus.Properties",
        signal_name="PropertiesChanged",
        path_keyword="path",
    )

    find_adapter_and_device()
    publish_discovery()
    ensure_discovery()

    # Keep discovery & HA MQTT Discovery alive periodically
    GLib.timeout_add_seconds(300, lambda: (publish_discovery(), True)[1])
    GLib.timeout_add_seconds(60, lambda: (ensure_discovery(), True)[1])

    loop = GLib.MainLoop()
    try:
        log(f"Pocket Cloud BLE Scale Bridge ready for {target_mac} ({target_name})")
        loop.run()
    except KeyboardInterrupt:
        log("Stopping BLE Scale Bridge")
        cleanup_connection()
    return 0


# ---------------------------------------------------------------------------
# Built-In Deterministic Self-Test (--self-test)
# ---------------------------------------------------------------------------


def run_self_test() -> int:
    # 1. Verify init packet checksums & field layout
    dt = datetime(2026, 12, 5, 14, 30, 15)
    seq = build_init_sequence({"sex": "male", "age": 35, "heightCm": 178, "unit": "lb"}, now=dt)
    assert len(seq) == 6
    for pkt in seq:
        assert len(pkt) == 8
        assert pkt[0] == 0xAC and pkt[1] == 0x02 and pkt[6] == 0xCC
        assert pkt[7] == (sum(pkt[2:7]) & 0xFF)
    assert seq[2][2:6] == bytes([0xFB, 1, 35, 178])
    assert seq[5][2:6] == bytes([0xFE, 6, 2, 0])

    # 2. Verify 8-byte streaming weight + impedance decoding
    def mk_stream(b2: int, b3: int, b4: int, b5: int, b6: int) -> bytes:
        chk = (b2 + b3 + b4 + b5 + b6) & 0xFF
        return bytes([0xAC, 0x02, b2, b3, b4, b5, b6, chk])

    # 82.45 kg = 8245 = 0x2035
    live_pkt = mk_stream(0x20, 0x35, 0x00, 0x00, 0xCE)
    assert parse_mgb_frame(live_pkt) == {"kind": "live_weight", "weight_kg": 82.45}

    final_pkt = mk_stream(0x20, 0x35, 0x00, 0x00, 0xCA)
    assert parse_mgb_frame(final_pkt) == {"kind": "final_weight", "weight_kg": 82.45}

    # 520 ohm = 0x0208
    imp_pkt = mk_stream(0xFD, 0x01, 0x02, 0x08, 0xCB)
    assert parse_mgb_frame(imp_pkt) == {"kind": "impedance", "impedance_ohm": 520}

    # Invalid checksum must be rejected
    bad_pkt = bytearray(final_pkt)
    bad_pkt[7] ^= 0xFF
    assert parse_mgb_frame(bytes(bad_pkt)) is None

    # 3. Verify ScaleSession end-to-end enrichment
    captured: List[Dict[str, Any]] = []
    session = ScaleSession({"sex": "male", "age": 35, "heightCm": 178, "unit": "lb"}, captured.append)
    assert session.feed(live_pkt) is None
    assert session.feed(final_pkt) is None
    done = session.feed(imp_pkt)
    assert done is not None and len(captured) == 1
    assert abs(done["weight_lb"] - 181.77) < 0.05
    assert 25.5 <= done["bmi"] <= 26.5
    assert 5.0 <= done["body_fat_pct"] <= 45.0
    assert done["impedance_ohm"] == 520

    # 4. Verify 20-byte composite decoding
    p1 = bytearray(20)
    p1[0:3] = bytes([0xAC, 0x02, 0xFF])
    p1[12:14] = bytes([0x03, 0x38])  # 824 -> 82.4 kg
    p1[16:18] = bytes([0x00, 0xDA])  # 218 -> 21.8%
    p2 = bytearray(20)
    p2[0:2] = bytes([0x01, 0x00])
    p2[2:4] = bytes([0xA4, 0x01])    # little-endian 420 -> 42.0% muscle
    p2[4:6] = bytes([0xE8, 0x06])    # 1768 kcal
    p2[6:8] = bytes([0x21, 0x00])    # 33 -> 3.3 kg bone
    p2[8:10] = bytes([0x3A, 0x02])   # 570 -> 57.0% water
    comp_captured: List[Dict[str, Any]] = []
    comp_sess = ScaleSession({"sex": "male", "age": 35, "heightCm": 178, "unit": "lb"}, comp_captured.append)
    assert comp_sess.feed(bytes(p1)) is None
    comp_done = comp_sess.feed(bytes(p2))
    assert comp_done is not None
    assert comp_done["weight_kg"] == 82.4
    assert comp_done["body_fat_pct"] == 21.8
    assert comp_done["muscle_pct"] == 42.0
    assert comp_done["bone_kg"] == 3.3
    assert comp_done["body_water_pct"] == 57.0

    # 5. Verify MQTT packet & HA Discovery formatting
    cfg = default_config()
    disc = build_discovery_messages(cfg)
    assert len(disc) == len(SENSORS) + 1
    first_topic, first_payload, retain = disc[0]
    assert first_topic == f"homeassistant/sensor/{DEFAULT_DEVICE_ID}_weight_lb/config"
    assert retain is True
    assert first_payload["device"]["identifiers"][0] == DEFAULT_DEVICE_ID
    wire = encode_mqtt_publish(first_topic, first_payload, retain=True)
    assert wire[0] == 0x31

    # 6. Verify Calorie Counter plausible-weight filter, dedupe & row formatting
    cal_cfg = default_config()
    cal_cfg["waymarkCalorieSheetId"] = "test-sheet-id"
    now_t = datetime(2026, 12, 5, 14, 45, tzinfo=timezone.utc)
    assert evaluate_calorie_sync(181.4, cal_cfg, now_dt=now_t) == (True, "ok")
    assert evaluate_calorie_sync(95.0, cal_cfg, now_dt=now_t) == (False, "out_of_range")
    assert evaluate_calorie_sync(220.0, cal_cfg, now_dt=now_t) == (False, "out_of_range")

    cal_cfg["calorieSync"]["lastSyncedAt"] = now_t.isoformat(timespec="seconds")
    cal_cfg["calorieSync"]["lastSyncedLb"] = 181.4
    assert evaluate_calorie_sync(181.5, cal_cfg, now_dt=now_t + timedelta(minutes=2)) == (False, "duplicate")
    assert evaluate_calorie_sync(181.5, cal_cfg, now_dt=now_t + timedelta(minutes=6)) == (True, "ok")

    local_t = datetime(2026, 12, 5, 14, 45)
    row = build_calorie_weight_row(
        {"weight_lb": 181.77, "body_fat_pct": 21.8, "bmi": 24.6},
        now_dt=local_t,
    )
    assert row == ["2026-12-05", "14:45", "181.8", "lbs", "iStar BLE scale (BF 21.8%, BMI 24.6)"]

    prof_rows = [
        ["Setting", "Value"],
        ["sex", "male"],
        ["age", "34"],
        ["heightCm", "183"],
        ["weightKg", "81.6"],
    ]
    assert find_profile_weight_row(prof_rows) == 5

    # 7. Verify discovery guard and advertisement summary formatting
    assert should_start_discovery("/org/bluez/hci0", False, False) is True
    assert should_start_discovery(None, False, False) is False
    assert should_start_discovery("/org/bluez/hci0", True, False) is False
    assert should_start_discovery("/org/bluez/hci0", False, True) is False

    assert format_adv_summary({}) == ""
    adv_str = format_adv_summary(
        {
            "RSSI": -74,
            "ManufacturerData": {0x02AC: [0x01, 0x02, 0xFE]},
            "ServiceData": {"0000ffb0-0000-1000-8000-00805f9b34fb": bytes([0xAA, 0xBB])},
            "Name": "SWAN",
        }
    )
    assert adv_str == "rssi=-74dBm, mfg={0x02ac:0102fe}, svc={0000ffb0-0000-1000-8000-00805f9b34fb:aabb}, name=SWAN"

    print("ble-scale-bridge self-test PASSED")
    return 0


def check_waymark(cfg: Dict[str, Any]) -> int:
    sid = cfg.get("waymarkCalorieSheetId")
    if not sid:
        print("waymarkCalorieSheetId is not configured in ble-scale.json", file=sys.stderr)
        return 1
    token = get_waymark_access_token(cfg.get("waymarkOAuthTokenPath"))
    url = f"{SHEETS_BASE_URL}/{sid}/values/{urllib.parse.quote('Profile!A1:B20')}"
    resp = _google_api_json(url, token, method="GET")
    rows = resp.get("values") or []
    prof = {str(r[0]).strip(): str(r[1]).strip() for r in rows[1:] if len(r) >= 2}
    sync_cfg = cfg.get("calorieSync") or {}
    base = float(sync_cfg.get("baselineLb", 180.0))
    delta = float(sync_cfg.get("maxDeltaLb", 25.0))
    min_lb = max(float(sync_cfg.get("minLb", 140.0)), base - delta)
    max_lb = min(float(sync_cfg.get("maxLb", 230.0)), base + delta)
    print(
        f"Waymark Calorie OAuth OK | sheet={sid} | "
        f"Profile weightKg={prof.get('weightKg', 'missing')} kg | "
        f"syncWindow={min_lb:.1f}-{max_lb:.1f} lbs"
    )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Pocket Cloud BLE Scale Bridge (iStar / SWAN MGB)")
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG_PATH, help="Path to ble-scale.json")
    parser.add_argument("--self-test", action="store_true", help="Run protocol & MQTT unit tests")
    parser.add_argument("--publish-discovery-only", action="store_true", help="Publish HA MQTT Discovery and exit")
    parser.add_argument("--check-waymark", action="store_true", help="Verify Waymark Calorie Counter OAuth & Profile read")
    args = parser.parse_args()

    if args.self_test:
        return run_self_test()

    cfg = load_config(args.config)
    if args.check_waymark:
        return check_waymark(cfg)
    if args.publish_discovery_only:
        msgs = build_discovery_messages(cfg)
        host = publish_mqtt_messages(cfg["mqttHosts"], cfg["mqttPort"], msgs)
        if not host:
            log("Failed to reach MQTT broker for discovery publish")
            return 1
        log(f"Published {len(msgs)} HA Discovery/availability messages to {host}:{cfg['mqttPort']}")
        return 0

    return run_ble_daemon(cfg, config_path=args.config)


if __name__ == "__main__":
    sys.exit(main())
