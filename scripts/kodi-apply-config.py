#!/usr/bin/env python3
"""Idempotently configure Kodi userdata, sources, favourites, addon settings, and Addons DB."""

import argparse
import datetime
import glob
import os
import shutil
import sqlite3
import xml.etree.ElementTree as ET


def indent_xml(elem, level=0):
    indent = "\n" + "  " * level
    if len(elem):
        if not elem.text or not elem.text.strip():
            elem.text = indent + "  "
        for child in elem:
            indent_xml(child, level + 1)
        if not child.tail or not child.tail.strip():
            child.tail = indent
    if level and (not elem.tail or not elem.tail.strip()):
        elem.tail = indent


def patch_guisettings(userdata_dir, desired_settings):
    path = os.path.join(userdata_dir, "guisettings.xml")
    if os.path.isfile(path):
        bak_path = path + ".bak"
        if not os.path.isfile(bak_path):
            shutil.copy2(path, bak_path)
        tree = ET.parse(path)
        root = tree.getroot()
    else:
        root = ET.Element("settings", {"version": "2"})
        tree = ET.ElementTree(root)

    existing = {}
    for elem in root.findall("setting"):
        sid = elem.get("id")
        if sid:
            existing[sid] = elem

    for sid, val in desired_settings.items():
        elem = existing.get(sid)
        if elem is None:
            elem = ET.SubElement(root, "setting", {"id": sid})
            existing[sid] = elem
        if "default" in elem.attrib:
            del elem.attrib["default"]
        elem.text = str(val)

    indent_xml(root)
    tree.write(path, encoding="utf-8", xml_declaration=False)
    with open(path, "rb") as fh:
        raw = fh.read()
    if not raw.endswith(b"\n"):
        with open(path, "ab") as fh:
            fh.write(b"\n")


def write_advancedsettings(userdata_dir):
    path = os.path.join(userdata_dir, "advancedsettings.xml")
    content = """<advancedsettings>
  <cache>
    <buffermode>1</buffermode>
    <memorysize>52428800</memorysize>
    <readfactor>4</readfactor>
  </cache>
  <network>
    <curlclienttimeout>20</curlclienttimeout>
    <curllowspeedtime>20</curllowspeedtime>
  </network>
</advancedsettings>
"""
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(content)


def write_favourites(userdata_dir):
    path = os.path.join(userdata_dir, "favourites.xml")
    root = ET.Element("favourites")
    items = [
        ("Pocket Cloud Hub", 'ActivateWindow(10025,"plugin://plugin.video.pocketcloud/",return)'),
        ("MacBook Discs & Rips", 'ActivateWindow(10025,"plugin://plugin.video.pocketcloud/?mode=discs",return)'),
        ("Streaming Services", 'ActivateWindow(10025,"plugin://plugin.video.pocketcloud/?mode=streaming",return)'),
        ("Music & YouTube Music", 'ActivateWindow(10502,"plugin://plugin.video.pocketcloud/?mode=music",return)'),
        ("Pocket Cloud Games", 'ActivateWindow(10025,"plugin://plugin.video.pocketcloud/?mode=games",return)'),
        ("Room Lights & Movie Mode", 'ActivateWindow(10025,"plugin://plugin.video.pocketcloud/?mode=home",return)'),
    ]
    for name, action in items:
        fav = ET.SubElement(root, "favourite", {"name": name})
        fav.text = action
    indent_xml(root)
    ET.ElementTree(root).write(path, encoding="utf-8", xml_declaration=False)


def merge_sources(userdata_dir):
    path = os.path.join(userdata_dir, "sources.xml")
    if os.path.isfile(path):
        try:
            tree = ET.parse(path)
            root = tree.getroot()
        except ET.ParseError:
            root = ET.Element("sources")
            tree = ET.ElementTree(root)
    else:
        root = ET.Element("sources")
        tree = ET.ElementTree(root)

    desired_sections = {
        "video": ("Pocket Cloud (Discs & Streams)", "plugin://plugin.video.pocketcloud/"),
        "music": ("Pocket Cloud (Music & YTM)", "plugin://plugin.video.pocketcloud/?mode=music"),
        "files": ("Pocket Cloud Hub", "plugin://plugin.video.pocketcloud/"),
    }

    for section in ("programs", "video", "music", "pictures", "files"):
        sec_el = root.find(section)
        if sec_el is None:
            sec_el = ET.SubElement(root, section)
            ET.SubElement(sec_el, "default", {"pathversion": "1"})
        if section in desired_sections:
            name, src_path = desired_sections[section]
            existing_paths = {
                (p.text or "").strip()
                for s in sec_el.findall("source")
                for p in s.findall("path")
            }
            if src_path not in existing_paths:
                src_el = ET.SubElement(sec_el, "source")
                n_el = ET.SubElement(src_el, "name")
                n_el.text = name
                p_el = ET.SubElement(src_el, "path", {"pathversion": "1"})
                p_el.text = src_path
                sh_el = ET.SubElement(src_el, "allowsharing")
                sh_el.text = "true"

    indent_xml(root)
    tree.write(path, encoding="utf-8", xml_declaration=False)


def write_addon_settings(userdata_dir, cluster_url, fallback_url, node_id, room_id, other_tv_id):
    cfg_dir = os.path.join(userdata_dir, "addon_data", "plugin.video.pocketcloud")
    os.makedirs(cfg_dir, exist_ok=True)
    path = os.path.join(cfg_dir, "settings.xml")
    root = ET.Element("settings", {"version": "2"})
    pairs = [
        ("cluster_url", cluster_url),
        ("fallback_url", fallback_url),
        ("node_id", node_id),
        ("room_id", room_id),
        ("other_tv_id", other_tv_id),
    ]
    for sid, val in pairs:
        el = ET.SubElement(root, "setting", {"id": sid})
        el.text = val or ""
    indent_xml(root)
    ET.ElementTree(root).write(path, encoding="utf-8", xml_declaration=False)


def enable_addons_in_db(userdata_dir, addon_ids):
    db_dir = os.path.join(userdata_dir, "Database")
    db_files = sorted(glob.glob(os.path.join(db_dir, "Addons*.db")))
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    updated = []
    for db_path in db_files:
        conn = sqlite3.connect(db_path)
        try:
            cur = conn.cursor()
            tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            if "installed" not in tables:
                continue
            for aid in addon_ids:
                row = cur.execute("SELECT id FROM installed WHERE addonID = ?", (aid,)).fetchone()
                if row:
                    cur.execute("UPDATE installed SET enabled = 1, lastUpdated = ? WHERE addonID = ?", (now, aid))
                else:
                    cur.execute(
                        "INSERT INTO installed (addonID, enabled, installDate, lastUpdated, lastUsed, origin) VALUES (?, 1, ?, ?, '', '')",
                        (aid, now, now),
                    )
            conn.commit()
            updated.append(db_path)
        finally:
            conn.close()
    return updated


def apply_config(args):
    kodi_dir = os.path.realpath(os.path.expanduser(args.kodi_dir))
    userdata_dir = os.path.join(kodi_dir, "userdata")
    os.makedirs(userdata_dir, exist_ok=True)

    desired = {
        "services.devicename": args.device_name,
        "services.webserver": "true",
        "services.webserverport": str(args.web_port),
        "services.webserverusername": "kodi",
        "services.esenabled": "true",
        "services.esallinterfaces": "true",
        "services.zeroconf": "true",
        "services.upnp": "true",
        "services.upnprenderer": "true",
        "services.airplay": "true",
        "services.airplayvolumecontrol": "true",
        "addons.unknownsources": "true",
        "lookandfeel.enablerssfeeds": "false",
        "videoplayer.adjustrefreshrate": "2",
        "locale.country": args.country,
        "locale.timezonecountry": args.timezone_country,
        "locale.timezone": args.timezone,
    }

    patch_guisettings(userdata_dir, desired)
    write_advancedsettings(userdata_dir)
    write_favourites(userdata_dir)
    merge_sources(userdata_dir)
    write_addon_settings(
        userdata_dir,
        cluster_url=args.cluster_url,
        fallback_url=args.fallback_url,
        node_id=args.node_id,
        room_id=args.room_id,
        other_tv_id=args.other_tv_id,
    )
    dbs = enable_addons_in_db(
        userdata_dir,
        ["plugin.video.pocketcloud", "inputstream.adaptive", "inputstream.rtmp", "peripheral.joystick"],
    )
    return {"kodiDir": kodi_dir, "userdataDir": userdata_dir, "updatedDbs": dbs}


def main():
    parser = argparse.ArgumentParser(description="Configure Kodi userdata for Pocket Cloud")
    parser.add_argument("--kodi-dir", default="~/.kodi")
    parser.add_argument("--node-id", required=True)
    parser.add_argument("--device-name", default="Pocket Cloud TV")
    parser.add_argument("--room-id", default="sitting_room")
    parser.add_argument("--other-tv-id", default="")
    parser.add_argument("--web-port", type=int, default=8081)
    parser.add_argument("--cluster-url", default="http://127.0.0.1:8080")
    parser.add_argument("--fallback-url", default="http://pocket-cloud.local:8080")
    parser.add_argument("--timezone", default="America/New_York")
    parser.add_argument("--timezone-country", default="United States")
    parser.add_argument("--country", default="USA (12h)")
    args = parser.parse_args()
    res = apply_config(args)
    print("Configured Kodi at %s (dbs=%d)" % (res["userdataDir"], len(res["updatedDbs"])))


if __name__ == "__main__":
    main()
