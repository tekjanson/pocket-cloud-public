"""Pure-Python Surplife / Zengge IOTBT Segment (0x56) BLE protocol codec.

Zero third-party dependencies; compatible with Python 3.7+.
Implements:
- Transport framing (wrap_command, segment_command, unwrap_response)
- Packed hue/saturation encoding ((hue << 7) | sat)
- 0x3B / 0x71 power, 0x3B 0x01 brightness, 0xE1 0x03 solid RGB, 0xE1 0x01 scenes
- 0xEA 0x81 state query and notification parser
"""

import colorsys
import json


def json_loads_bytes(raw_bytes):
    return json.loads(raw_bytes.decode("utf-8", errors="replace"))

WRITE_CHAR_UUID = "0000ff01-0000-1000-8000-00805f9b34fb"
NOTIFY_CHAR_UUID = "0000ff02-0000-1000-8000-00805f9b34fb"
SERVICE_UUID = "0000ffff-0000-1000-8000-00805f9b34fb"

IOTBT_STATE_STATIC = 0x24
IOTBT_STATE_MODE = 0x25
IOTBT_STATE_PAINT = 0x66
IOTBT_STATE_WHITE = 0x6F

# Verified 0xE1 0x01 scene templates mapped to Twinkly Christmas Tree Button effects
# Palette tuples are (hs_hi, hs_lo, brightness_0_to_100) using (hue << 7) | sat.
EFFECT_SCENES = {
    "rainbow_wave": {
        "label": "Rainbow Waterfall",
        "perform_mode": 0x02,
        "other_mode": 0x02,
        "direction": 0x01,
        "density": 0x64,
        "speed": 65,
        "palette": [
            (0x00, 0x64, 0x64),
            (0x0F, 0x64, 0x64),
            (0x1E, 0x64, 0x64),
            (0x3C, 0x64, 0x64),
            (0x5A, 0x64, 0x64),
            (0x78, 0x64, 0x64),
            (0x88, 0xE4, 0x64),
        ],
    },
    "unicorn_sparkle": {
        "label": "Unicorn Sparkle",
        "perform_mode": 0x0A,
        "other_mode": 0x00,
        "direction": 0x01,
        "density": 0x64,
        "speed": 55,
        "palette": [
            (0x1C, 0x64, 0x64),
            (0x0D, 0xE4, 0x64),
            (0xA6, 0xE4, 0x64),
            (0x93, 0x64, 0x64),
            (0x8A, 0x64, 0x64),
        ],
    },
    "rainbow_spiral": {
        "label": "3D Rainbow Spiral",
        "perform_mode": 0x06,
        "other_mode": 0x00,
        "direction": 0x01,
        "density": 0x64,
        "speed": 65,
        "palette": [
            (0x00, 0x64, 0x64),
            (0x13, 0xE4, 0x64),
            (0x1E, 0x64, 0x64),
            (0x3C, 0x64, 0x64),
            (0x78, 0x64, 0x64),
            (0x69, 0x64, 0x64),
            (0x88, 0xE4, 0x64),
        ],
    },
    "falling_snow": {
        "label": "Falling Snow",
        "perform_mode": 0x03,
        "other_mode": 0x00,
        "direction": 0x01,
        "density": 0x64,
        "speed": 50,
        "palette": [
            (0x5A, 0xE4, 0x64),
            (0x67, 0x64, 0x64),
            (0x00, 0x00, 0x64),
            (0x63, 0xAC, 0x64),
        ],
    },
    "frozen_aurora": {
        "label": "Northern Lights",
        "perform_mode": 0x02,
        "other_mode": 0x00,
        "direction": 0x01,
        "density": 0x64,
        "speed": 50,
        "palette": [
            (0x70, 0xE4, 0x64),
            (0x5F, 0xE4, 0x64),
            (0x47, 0xE4, 0x64),
        ],
    },
    "warm_twinkle": {
        "label": "Cozy Starry Twinkle",
        "perform_mode": 0x0D,
        "other_mode": 0x02,
        "direction": 0x01,
        "density": 0x64,
        "speed": 60,
        "palette": [
            (0x1E, 0x64, 0x64),
            (0x00, 0x00, 0x64),
        ],
    },
    "candy_cane": {
        "label": "3D Candy Cane",
        "perform_mode": 0x03,
        "other_mode": 0x00,
        "direction": 0x01,
        "density": 0x64,
        "speed": 60,
        "palette": [
            (0x00, 0x64, 0x64),
            (0x00, 0x00, 0x64),
            (0x00, 0x64, 0x64),
            (0x00, 0x00, 0x64),
        ],
    },
    "christmas_twinkle": {
        "label": "Christmas Sparkle",
        "perform_mode": 0x03,
        "other_mode": 0x00,
        "direction": 0x01,
        "density": 0x64,
        "speed": 60,
        "palette": [
            (0x00, 0x64, 0x64),
            (0x19, 0xE4, 0x64),
            (0x3B, 0xE4, 0x64),
            (0x66, 0xE4, 0x64),
            (0x85, 0x64, 0x64),
        ],
    },
    "elf_bounce": {
        "label": "Elf Bounce",
        "perform_mode": 0x66,
        "other_mode": 0x00,
        "direction": 0x01,
        "density": 0x64,
        "speed": 65,
        "palette": [
            (0x00, 0x64, 0x64),
            (0x00, 0x00, 0x64),
            (0x3C, 0x64, 0x64),
            (0x00, 0x00, 0x64),
        ],
    },
    "fireworks": {
        "label": "3D Tree Fireworks",
        "perform_mode": 0x10,
        "other_mode": 0x00,
        "direction": 0x01,
        "density": 0x64,
        "speed": 70,
        "palette": [
            (0x00, 0x64, 0x64),
            (0x1E, 0x64, 0x64),
            (0x3C, 0x64, 0x64),
            (0x5A, 0x64, 0x64),
            (0x94, 0x64, 0x64),
            (0x00, 0x00, 0x64),
        ],
    },
    "confetti_party": {
        "label": "Confetti Disco",
        "perform_mode": 0x03,
        "other_mode": 0x00,
        "direction": 0x01,
        "density": 0x64,
        "speed": 75,
        "palette": [
            (0x0C, 0x64, 0x64),
            (0x1E, 0x64, 0x64),
            (0x5A, 0x64, 0x64),
            (0x6C, 0xE4, 0x64),
            (0x96, 0x64, 0x64),
        ],
    },
    "shooting_star": {
        "label": "Shooting Star",
        "perform_mode": 0x11,
        "other_mode": 0x01,
        "direction": 0x01,
        "density": 0x64,
        "speed": 70,
        "palette": [
            (0x1A, 0x64, 0x64),
            (0x00, 0x00, 0x64),
        ],
    },
    "warm_gold": {
        "label": "Warm Gold Shimmer",
        "perform_mode": 0x0D,
        "other_mode": 0x02,
        "direction": 0x01,
        "density": 0x64,
        "speed": 45,
        "palette": [
            (0x16, 0x64, 0x64),
            (0x1E, 0x55, 0x64),
            (0x00, 0x00, 0x64),
        ],
    },
}

EFFECT_LIST = [
    "christmas_twinkle",
    "candy_cane",
    "elf_bounce",
    "rainbow_wave",
    "unicorn_sparkle",
    "rainbow_spiral",
    "falling_snow",
    "frozen_aurora",
    "warm_twinkle",
    "warm_gold",
    "fireworks",
    "confetti_party",
    "shooting_star",
    "solid",
]


def clamp_int(val, lo, hi, default=0):
    """Clamp numeric value to integer range [lo, hi]."""
    try:
        n = int(round(float(val)))
    except (TypeError, ValueError):
        return default
    if n < lo:
        return lo
    if n > hi:
        return hi
    return n


def calculate_checksum(data):
    """Calculate additive 8-bit checksum."""
    return sum(data) & 0xFF


def wrap_command(raw_payload, cmd_family=0x0B, seq=0):
    """Wrap raw payload in the 8-byte Zengge v0 transport header."""
    payload = bytes(raw_payload)
    payload_len = len(payload)
    pkt = bytearray(8 + payload_len)
    pkt[0] = 0x00
    pkt[1] = seq & 0xFF
    pkt[2] = 0x80
    pkt[3] = 0x00
    pkt[4] = (payload_len >> 8) & 0xFF
    pkt[5] = payload_len & 0xFF
    pkt[6] = (payload_len + 1) & 0xFF
    pkt[7] = cmd_family & 0xFF
    pkt[8:] = payload
    return pkt


def segment_command(raw_payload, cmd_family=0x0B, seq=0, max_segment=182):
    """Split payload into Zengge v0 transport packets when exceeding max_segment."""
    max_seg = clamp_int(max_segment, 20, 255, 182)
    payload = bytes(raw_payload)
    total = len(payload)
    seq_b = seq & 0xFF
    first_cap = max_seg - 8
    if total <= first_cap:
        return [wrap_command(payload, cmd_family=cmd_family, seq=seq_b)]

    first_hdr = bytearray([
        0x40,
        seq_b,
        0x00,
        0x00,
        (total >> 8) & 0xFF,
        total & 0xFF,
        (first_cap + 1) & 0xFF,
        cmd_family & 0xFF,
    ])
    packets = [first_hdr + payload[:first_cap]]
    step = max_seg - 5
    offsets = list(range(first_cap, total, step))
    last_idx = len(offsets)
    for idx, start in enumerate(offsets, 1):
        chunk = payload[start:start + step]
        frag = (idx | 0x8000) if idx == last_idx else idx
        hdr = bytearray([
            0x40,
            seq_b,
            (frag >> 8) & 0xFF,
            frag & 0xFF,
            len(chunk) & 0xFF,
        ])
        packets.append(hdr + chunk)
    return packets


def unwrap_response(data):
    """Strip 8-byte transport header from a notification frame if present."""
    if not data or len(data) < 8:
        return None
    return bytes(data[8:])


def pack_hue_saturation(hue, sat):
    """Pack hue (0-360) and saturation (0-100) into two big-endian bytes."""
    h = clamp_int(hue, 0, 360, 0) & 0x1FF
    s = clamp_int(sat, 0, 100, 100) & 0x7F
    packed = (h << 7) | s
    return (packed >> 8) & 0xFF, packed & 0xFF


def rgb_to_packed_hsv(r, g, b, brightness_pct=100):
    """Convert RGB (0-255) and brightness (1-100) to (hs_hi, hs_lo, value_0_100)."""
    rr = clamp_int(r, 0, 255, 255) / 255.0
    gg = clamp_int(g, 0, 255, 255) / 255.0
    bb = clamp_int(b, 0, 255, 255) / 255.0
    bri = clamp_int(brightness_pct, 1, 100, 100)
    hf, sf, vf = colorsys.rgb_to_hsv(rr, gg, bb)
    h = int(hf * 360.0 + 0.5) & 0x1FF
    s = clamp_int(sf * 100.0 + 0.5, 0, 100, 0)
    v = clamp_int(bri * vf + 0.5, 1, 100, bri)
    hs_hi, hs_lo = pack_hue_saturation(h, s)
    return hs_hi, hs_lo, v


def build_power_command(turn_on, seq=0, delay=0x14):
    """Build 0x3B power ON/OFF command (used by IOTBT segment 0x56 devices)."""
    mode = 0x23 if turn_on else 0x24
    d = clamp_int(delay, 0, 0xFFFFFF, 0x14)
    raw = bytearray([
        0x3B,
        mode,
        0x00, 0x00, 0x00,
        0x00, 0x00,
        (d >> 16) & 0xFF,
        (d >> 8) & 0xFF,
        d & 0xFF,
        0x00, 0x00,
    ])
    raw.append(calculate_checksum(raw))
    return wrap_command(raw, cmd_family=0x0B, seq=seq)


def build_power_command_0x71(turn_on, seq=0):
    """Build legacy 0x71 power ON/OFF fallback command."""
    mode = 0x23 if turn_on else 0x24
    raw = bytearray([0x71, mode, 0x0F])
    raw.append(calculate_checksum(raw))
    return wrap_command(raw, cmd_family=0x0B, seq=seq)


def build_brightness_command(brightness_pct, seq=0, delay=0):
    """Build 0x3B 0x01 standalone brightness command (0-100)."""
    bri = clamp_int(brightness_pct, 0, 100, 100)
    d = clamp_int(delay, 0, 0xFFFFFF, 0)
    raw = bytearray([
        0x3B,
        0x01,
        0x00, 0x00,
        bri & 0xFF,
        0x00,
        bri & 0xFF,
        (d >> 16) & 0xFF,
        (d >> 8) & 0xFF,
        d & 0xFF,
        0x00, 0x00,
    ])
    raw.append(calculate_checksum(raw))
    return wrap_command(raw, cmd_family=0x0B, seq=seq)


def build_solid_color_payload(r, g, b, brightness_pct=100, segment_count=20):
    """Build raw 0xE1 0x03 solid RGB segment payload (no checksum)."""
    segs = clamp_int(segment_count, 1, 20, 20)
    hs_hi, hs_lo, val = rgb_to_packed_hsv(r, g, b, brightness_pct=brightness_pct)
    raw = bytearray([
        0xE1, 0x03,
        0x00,
        segs & 0xFF,
        0x00, 0x00,
        segs & 0xFF,
    ])
    for _ in range(segs):
        raw.extend([0xA1, hs_hi, hs_lo, val & 0xFF])
    return raw


def build_solid_color_packets(r, g, b, brightness_pct=100, segment_count=20, seq=0, max_segment=182):
    """Build wrapped/segmented BLE packets for 0xE1 0x03 solid color."""
    payload = build_solid_color_payload(r, g, b, brightness_pct=brightness_pct, segment_count=segment_count)
    return segment_command(payload, cmd_family=0x0B, seq=seq, max_segment=max_segment)


def build_scene_payload(scene_name, brightness_pct=100, speed=None):
    """Build raw 0xE1 0x01 SPI scene payload (no checksum)."""
    key = str(scene_name or "christmas_twinkle").strip().lower()
    scene = EFFECT_SCENES.get(key) or EFFECT_SCENES["christmas_twinkle"]
    bri = clamp_int(brightness_pct, 1, 100, 100)
    spd = clamp_int(speed if speed is not None else scene.get("speed", 60), 1, 100, 60)
    palette = scene["palette"]
    raw = bytearray([
        0xE1, 0x01,
        0x00,
        bri & 0xFF,
        scene["perform_mode"] & 0xFF,
        scene["other_mode"] & 0xFF,
        scene["direction"] & 0xFF,
        scene.get("density", 0x64) & 0xFF,
        spd & 0xFF,
        0x00,
        0xA1, 0x00, 0x00, 0x00,
        len(palette) & 0xFF,
    ])
    for b1, b2, b3 in palette:
        raw.extend([0xA1, b1 & 0xFF, b2 & 0xFF, b3 & 0xFF])
    return raw


def build_scene_packets(scene_name, brightness_pct=100, speed=None, seq=0, max_segment=182):
    """Build wrapped/segmented BLE packets for 0xE1 0x01 SPI scene."""
    payload = build_scene_payload(scene_name, brightness_pct=brightness_pct, speed=speed)
    return segment_command(payload, cmd_family=0x0B, seq=seq, max_segment=max_segment)


def build_state_query(seq=0):
    """Build 0xEA 0x81 DeviceState2 query packet (cmd_family=0x0A)."""
    return wrap_command(bytearray([0xEA, 0x81, 0x8A, 0x8B]), cmd_family=0x0A, seq=seq)


def parse_state_response(data):
    """Parse 0xEA 0x81 notification frame (binary or JSON-wrapped hex payload)."""
    if not data:
        return None
    raw = bytes(data)
    if len(raw) >= 10 and raw[0] != 0xEA and raw[8] == 0xEA and raw[9] == 0x81:
        raw = raw[8:]
    elif len(raw) >= 10 and raw[0] != 0xEA and raw[8:9] == b"{":
        try:
            obj = json_loads_bytes(raw[8:])
            hex_pl = str(obj.get("payload") or "").strip()
            if hex_pl:
                raw = bytes.fromhex(hex_pl)
        except Exception:
            return None
    elif raw.startswith(b"{"):
        try:
            obj = json_loads_bytes(raw)
            hex_pl = str(obj.get("payload") or "").strip()
            if hex_pl:
                raw = bytes.fromhex(hex_pl)
        except Exception:
            return None
    if len(raw) < 16 or raw[0] != 0xEA or raw[1] != 0x81:
        return None

    output = raw[7] & 0xFF
    scene = raw[8] & 0xFF
    packed = (raw[11] << 8) | raw[12]
    if output == IOTBT_STATE_STATIC:
        mode = "static"
    elif output == IOTBT_STATE_PAINT:
        mode = "paint"
    elif output == IOTBT_STATE_MODE and scene == IOTBT_STATE_WHITE:
        mode = "white"
    else:
        mode = "scene"

    return {
        "on": raw[6] == 0x23,
        "mode": mode,
        "scene": scene,
        "speed": raw[9] & 0xFF,
        "hue": packed >> 7,
        "saturation": raw[12] & 0x7F,
        "value": raw[13] & 0xFF,
        "white_brightness": raw[15] & 0xFF,
    }
