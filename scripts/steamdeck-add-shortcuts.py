#!/usr/bin/env python3
"""Idempotently upsert Pocket Cloud Game Studio shortcuts into Steam shortcuts.vdf.

Preserves all existing Non-Steam shortcuts (e.g., RetroDECK) via a strict
binary VDF round-trip parser. Creates a one-time shortcuts.vdf.bak backup.
"""
import os
import shutil
import struct
import sys
import zlib
from pathlib import Path

BASE_APP_DIR = Path.home() / "Applications" / "PocketCloudGameStudio"
STEAM_USERDATA = Path.home() / ".local" / "share" / "Steam" / "userdata"

SHORTCUTS_DEF = [
    {
        "AppName": "Blink Breaker",
        "Exe": f'"{BASE_APP_DIR / "blink-breaker" / "launch-blink-breaker.sh"}"',
        "StartDir": f'"{BASE_APP_DIR / "blink-breaker"}"',
        "icon_key": "blink-breaker",
        "tags": ["Pocket Cloud Game Studio", "2D"],
    },
    {
        "AppName": "Chrono-Spark 3D",
        "Exe": f'"{BASE_APP_DIR / "chrono-spark" / "launch-chrono-spark.sh"}"',
        "StartDir": f'"{BASE_APP_DIR / "chrono-spark"}"',
        "icon_key": "chrono-spark",
        "tags": ["Pocket Cloud Game Studio", "3D"],
    },
    {
        "AppName": "Pocket Cloud Game Studio",
        "Exe": f'"{BASE_APP_DIR / "launch-game-studio.sh"}"',
        "StartDir": f'"{BASE_APP_DIR}"',
        "icon_key": "game-studio",
        "tags": ["Pocket Cloud Game Studio"],
    },
]


def steam_appid(exe: str, appname: str) -> int:
    return (zlib.crc32((exe + appname).encode("utf-8")) | 0x80000000) & 0xFFFFFFFF


def _read_cstr(data: bytes, pos: int):
    end = data.index(b"\x00", pos)
    return data[pos:end].decode("utf-8", errors="replace"), end + 1


def parse_vdf(data: bytes, pos: int = 0):
    out = {}
    while pos < len(data):
        t = data[pos]
        pos += 1
        if t == 0x08:
            return out, pos
        key, pos = _read_cstr(data, pos)
        if t == 0x00:
            val, pos = parse_vdf(data, pos)
            out[key] = val
        elif t == 0x01:
            val, pos = _read_cstr(data, pos)
            out[key] = val
        elif t == 0x02:
            val = struct.unpack_from("<I", data, pos)[0]
            pos += 4
            out[key] = val
        else:
            raise ValueError(f"Unsupported binary VDF field type 0x{t:02x} at offset {pos - 1} (key={key})")
    raise ValueError("Unexpected EOF while parsing binary VDF")


def dump_vdf(obj: dict) -> bytes:
    buf = bytearray()
    for k, v in obj.items():
        kb = str(k).encode("utf-8") + b"\x00"
        if isinstance(v, dict):
            buf.append(0x00)
            buf += kb
            buf += dump_vdf(v)
        elif isinstance(v, bool):
            buf.append(0x02)
            buf += kb
            buf += struct.pack("<I", 1 if v else 0)
        elif isinstance(v, int):
            buf.append(0x02)
            buf += kb
            buf += struct.pack("<I", v & 0xFFFFFFFF)
        else:
            buf.append(0x01)
            buf += kb
            buf += str(v).encode("utf-8") + b"\x00"
    buf.append(0x08)
    return bytes(buf)


def find_config_dir() -> Path:
    if not STEAM_USERDATA.exists():
        raise FileNotFoundError(f"Steam userdata not found: {STEAM_USERDATA}")
    candidates = [p for p in STEAM_USERDATA.iterdir() if p.is_dir() and p.name.isdigit() and p.name != "0"]
    if not candidates:
        raise FileNotFoundError(f"No Steam user directory found under {STEAM_USERDATA}")
    candidates.sort(key=lambda p: (p / "config" / "shortcuts.vdf").exists(), reverse=True)
    cfg = candidates[0] / "config"
    cfg.mkdir(parents=True, exist_ok=True)
    return cfg


def build_entry(defn: dict, icon_path: str) -> dict:
    appid = steam_appid(defn["Exe"], defn["AppName"])
    tags = {str(i): t for i, t in enumerate(defn["tags"])}
    return {
        "appid": appid,
        "AppName": defn["AppName"],
        "Exe": defn["Exe"],
        "StartDir": defn["StartDir"],
        "icon": icon_path,
        "ShortcutPath": "",
        "LaunchOptions": "",
        "IsHidden": 0,
        "AllowDesktopConfig": 1,
        "AllowOverlay": 1,
        "OpenVR": 0,
        "Devkit": 0,
        "DevkitGameID": "",
        "DevkitOverrideAppID": 0,
        "LastPlayTime": 0,
        "FlatpakAppID": "",
        "tags": tags,
    }


def write_desktop_files(grid_src_dir: Path):
    desktop_dir = Path.home() / "Desktop"
    apps_dir = Path.home() / ".local" / "share" / "applications"
    desktop_dir.mkdir(parents=True, exist_ok=True)
    apps_dir.mkdir(parents=True, exist_ok=True)
    for defn in SHORTCUTS_DEF:
        name = defn["AppName"]
        exe = defn["Exe"].strip('"')
        workdir = defn["StartDir"].strip('"')
        icon = str(grid_src_dir / f"{defn['icon_key']}_icon.png")
        content = (
            "[Desktop Entry]\n"
            "Type=Application\n"
            f"Name={name}\n"
            f"Exec={exe}\n"
            f"Path={workdir}\n"
            f"Icon={icon}\n"
            "Terminal=false\n"
            "Categories=Game;\n"
            "StartupNotify=true\n"
        )
        for d in (desktop_dir, apps_dir):
            fp = d / f"{name}.desktop"
            fp.write_text(content, encoding="utf-8")
            fp.chmod(0o755)


def main():
    cfg_dir = find_config_dir()
    vdf_path = cfg_dir / "shortcuts.vdf"
    grid_dir = cfg_dir / "grid"
    grid_dir.mkdir(parents=True, exist_ok=True)
    grid_src_dir = BASE_APP_DIR / "grid-art"

    if vdf_path.exists():
        raw = vdf_path.read_bytes()
        parsed, _ = parse_vdf(raw, 0)
        existing_shortcuts = parsed.get("shortcuts", {})
        bak_path = cfg_dir / "shortcuts.vdf.bak"
        if not bak_path.exists():
            shutil.copy2(vdf_path, bak_path)
    else:
        existing_shortcuts = {}

    # Preserve non-studio entries untouched and drop old copies of our 3 titles before re-adding
    our_names = {d["AppName"] for d in SHORTCUTS_DEF}
    kept = []
    for k in sorted(existing_shortcuts.keys(), key=lambda x: int(x) if str(x).isdigit() else 999999):
        entry = existing_shortcuts[k]
        if isinstance(entry, dict) and entry.get("AppName") not in our_names:
            kept.append(entry)

    preserved_names = [e.get("AppName") for e in kept]

    # Add our 3 shortcuts + copy grid artwork
    added_info = []
    for defn in SHORTCUTS_DEF:
        icon_src = grid_src_dir / f"{defn['icon_key']}_icon.png"
        entry = build_entry(defn, str(icon_src) if icon_src.exists() else "")
        appid = entry["appid"]
        for suffix in (".png", "p.png", "_hero.png", "_icon.png"):
            src = grid_src_dir / f"{defn['icon_key']}{suffix}"
            if src.exists():
                shutil.copy2(src, grid_dir / f"{appid}{suffix}")
        kept.append(entry)
        added_info.append((defn["AppName"], appid))

    new_root = {"shortcuts": {str(i): e for i, e in enumerate(kept)}}
    out_bytes = dump_vdf(new_root)

    # Round-trip sanity check BEFORE touching shortcuts.vdf
    check_parsed, _ = parse_vdf(out_bytes, 0)
    check_names = [v.get("AppName") for v in check_parsed.get("shortcuts", {}).values()]
    for pn in preserved_names:
        assert pn in check_names, f"Refusing to write: lost existing shortcut {pn}"
    for name, _ in added_info:
        assert name in check_names, f"Refusing to write: missing new shortcut {name}"

    vdf_path.write_bytes(out_bytes)
    write_desktop_files(grid_src_dir)
    print(f"OK shortcuts.vdf updated ({vdf_path})")
    print(f"Preserved: {preserved_names}")
    print(f"Installed: {[(n, aid) for n, aid in added_info]}")


if __name__ == "__main__":
    main()
