# -*- coding: utf-8 -*-
import codecs
try:
    codecs.lookup("utf-8")
except LookupError:
    import encodings
    codecs.register(encodings.search_function)

import json
import os
import subprocess
import sys

import xbmc
import xbmcaddon
import xbmcgui
import xbmcplugin

ADDON = xbmcaddon.Addon()
ADDON_ID = ADDON.getAddonInfo("id")
ADDON_PATH = ADDON.getAddonInfo("path")
if isinstance(ADDON_PATH, bytes):
    _ADDON_DIR = ADDON_PATH
else:
    _ADDON_DIR = ADDON_PATH.encode("utf-8") if sys.version_info[0] == 2 else ADDON_PATH
if _ADDON_DIR and _ADDON_DIR not in sys.path:
    sys.path.insert(0, _ADDON_DIR)

from lib.api import (  # noqa: E402
    DEFAULT_FALLBACK_URL,
    DEFAULT_PRIMARY_URL,
    PocketCloudClient,
    PocketCloudError,
    parse_query,
    to_kodi_str,
    to_text,
    url_encode,
)

BASE_URL = sys.argv[0]
HANDLE = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].lstrip("-").isdigit() else -1
PARAMS = parse_query(sys.argv[2] if len(sys.argv) > 2 else "")

ICON_PATH = os.path.join(to_kodi_str(ADDON_PATH), "icon.png")
FANART_PATH = os.path.join(to_kodi_str(ADDON_PATH), "fanart.png")


def build_client():
    return PocketCloudClient(
        primary_url=ADDON.getSetting("cluster_url") or DEFAULT_PRIMARY_URL,
        fallback_url=ADDON.getSetting("fallback_url") or DEFAULT_FALLBACK_URL,
        node_id=ADDON.getSetting("node_id") or "",
        room_id=ADDON.getSetting("room_id") or "",
        other_tv_id=ADDON.getSetting("other_tv_id") or "",
    )


def plugin_url(**kwargs):
    return to_kodi_str(BASE_URL) + "?" + url_encode(kwargs)


def notify(message, title="Pocket Cloud", icon=xbmcgui.NOTIFICATION_INFO, ms=3500):
    xbmcgui.Dialog().notification(to_kodi_str(title), to_kodi_str(message), icon, ms)


def show_error_dialog(heading, message):
    try:
        xbmcgui.Dialog().ok(to_kodi_str(heading), to_kodi_str(message))
    except Exception:
        notify(message, title=heading, icon=xbmcgui.NOTIFICATION_ERROR)


def with_progress(heading, line1, fn):
    dlg = None
    try:
        dlg = xbmcgui.DialogProgress()
        dlg.create(to_kodi_str(heading), to_kodi_str(line1))
    except Exception:
        dlg = None
    try:
        return fn()
    finally:
        if dlg is not None:
            try:
                dlg.close()
            except Exception:
                pass


def prompt_keyboard(heading, default=""):
    kb = xbmc.Keyboard(to_kodi_str(default), to_kodi_str(heading))
    kb.doModal()
    if not kb.isConfirmed():
        return None
    val = to_text(kb.getText()).strip()
    return val if val else None


def add_item(label, url, is_folder=True, icon=None, fanart=None, plot="", info_type="video", info=None):
    li = xbmcgui.ListItem(label=to_kodi_str(label))
    art = {
        "icon": to_kodi_str(icon or ICON_PATH),
        "thumb": to_kodi_str(icon or ICON_PATH),
        "fanart": to_kodi_str(fanart or FANART_PATH),
    }
    li.setArt(art)
    meta = {}
    for k, v in (info or {}).items():
        meta[to_kodi_str(k)] = to_kodi_str(v) if not isinstance(v, (int, float, bool)) else v
    if plot and "plot" not in meta and info_type == "video":
        meta["plot"] = to_kodi_str(plot)
    if meta:
        li.setInfo(info_type, meta)
    xbmcplugin.addDirectoryItem(handle=HANDLE, url=to_kodi_str(url), listitem=li, isFolder=is_folder)


def finish_dir(content="files"):
    if HANDLE >= 0:
        xbmcplugin.setContent(HANDLE, content)
        xbmcplugin.endOfDirectory(HANDLE, succeeded=True, cacheToDisc=False)


def format_duration(sec):
    try:
        total = int(float(sec or 0))
    except Exception:
        return ""
    if total <= 0:
        return ""
    h = total // 3600
    m = (total % 3600) // 60
    s = total % 60
    if h > 0:
        return "%d:%02d:%02d" % (h, m, s)
    return "%d:%02d" % (m, s)


def resolve_other_tv(client, media_overview=None):
    if client.other_tv_id:
        return {"id": client.other_tv_id, "name": client.other_tv_id}
    ov = media_overview
    if ov is None:
        try:
            ov = client.get_media_overview()
        except Exception:
            ov = {}
    for disp in ov.get("displays") or []:
        if disp.get("kind") == "pi" and disp.get("id") and disp.get("id") != client.node_id:
            return {"id": disp["id"], "name": disp.get("name") or disp["id"]}
    return None


def show_root(client):
    disc_hint = "Play DVDs, CDs & ripped media from MacBook"
    try:
        st = client.get_disc_state()
        disc = st.get("disc") or {}
        if disc.get("present"):
            kind = to_text(disc.get("kind") or "disc").upper()
            label = to_text(disc.get("label") or "Inserted Disc")
            disc_hint = "INSERTED (%s): %s" % (kind, label)
    except Exception:
        pass

    add_item("MacBook Discs & Rips", plugin_url(mode="discs"), is_folder=True, plot=disc_hint)
    add_item(
        "Streaming Services (Netflix, YouTube, Disney+, Max, Prime)",
        plugin_url(mode="streaming"),
        is_folder=True,
        plot="Browse and cast streaming platforms via Media Caster",
    )
    add_item(
        "Music, Radio & YouTube Music",
        plugin_url(mode="music"),
        is_folder=True,
        plot="Ad-free YouTube Music, SomaFM radio, ambient audio & whole-house Google Cast speakers",
    )
    add_item(
        "Games (Game Caster, RetroPie & PC Stream)",
        plugin_url(mode="games"),
        is_folder=True,
        plot="Browse RetroPie/Steam games across the cluster, stream via Moonlight, or switch to RetroPie",
    )
    add_item(
        "Room Lights & Movie Mode",
        plugin_url(mode="home"),
        is_folder=True,
        plot="Dim room lights for movies or toggle Home Hub room lighting",
    )
    add_item(
        "Switch Room / Transfer Playback",
        plugin_url(mode="handoff"),
        is_folder=True,
        plot="Hand off active disc or stream to the other TV",
    )
    add_item(
        "Pocket Cloud Status",
        plugin_url(mode="status"),
        is_folder=False,
        plot="Inspect cluster health, disc drive, streaming, audio, and game status",
    )
    finish_dir("files")


# --- Discs ---
def show_discs(client):
    try:
        st = client.get_disc_state()
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)
        finish_dir("videos")
        return

    disc = st.get("disc") or {}
    if disc.get("present"):
        kind = to_text(disc.get("kind") or "dvd").lower()
        label = to_text(disc.get("label") or "Disc")
        add_item(
            "Play / Resume %s (%s)" % (label, kind.upper()),
            plugin_url(mode="disc_play", source="disc", resume="auto", title_label=label),
            is_folder=False,
            plot="Play inserted %s from last saved position" % kind.upper(),
        )
        add_item(
            "Play %s from Beginning" % label,
            plugin_url(mode="disc_play", source="disc", resume="restart", title_label=label),
            is_folder=False,
            plot="Restart inserted %s from 0:00" % kind.upper(),
        )
        for t in disc.get("titles") or []:
            num = t.get("number")
            length = to_text(t.get("length") or "")
            chapters = t.get("chapters") or 0
            add_item(
                "  Title %s - %s (%s ch)" % (num, length, chapters),
                plugin_url(mode="disc_play", source="disc", title=str(num), resume="auto", title_label="%s Title %s" % (label, num)),
                is_folder=False,
            )
        for tr in disc.get("tracks") or []:
            tnum = tr.get("number") or tr.get("track")
            tname = to_text(tr.get("title") or ("Track %s" % tnum))
            add_item(
                "  Track %s: %s" % (tnum, tname),
                plugin_url(mode="disc_play", source="disc", title=str(tnum), resume="restart", title_label=tname),
                is_folder=False,
                info_type="music",
            )
    else:
        add_item("No disc inserted in MacBook SuperDrive (Refresh)", plugin_url(mode="discs"), is_folder=True)

    files = st.get("files") or []
    for f in files:
        if not f.get("isPlayable", True):
            continue
        rel = to_text(f.get("rel") or f.get("name") or "")
        if not rel:
            continue
        add_item(
            "Ripped File: %s" % rel,
            plugin_url(mode="disc_play", source="file", file_rel=rel, resume="auto", title_label=rel),
            is_folder=False,
        )

    for prog in st.get("recentProgress") or []:
        if prog.get("sourceKind") == "file" and prog.get("fileRel"):
            pos = format_duration(prog.get("positionSec"))
            add_item(
                "Resume %s (%s)" % (to_text(prog.get("title") or prog.get("fileRel")), pos or "saved"),
                plugin_url(mode="disc_play", source="file", file_rel=prog.get("fileRel"), resume="auto"),
                is_folder=False,
            )

    add_item("Stop Active Disc Playback", plugin_url(mode="disc_stop"), is_folder=False)
    if disc.get("present"):
        add_item("Eject Disc from MacBook", plugin_url(mode="disc_eject"), is_folder=False)
    finish_dir("videos")


def action_disc_play(client):
    source = PARAMS.get("source") or "disc"
    resume = PARAMS.get("resume") or "auto"
    title_num = PARAMS.get("title")
    file_rel = PARAMS.get("file_rel")
    label = PARAMS.get("title_label") or file_rel or "Disc"
    try:
        with_progress(
            "Pocket Cloud Disc",
            "Starting %s on %s..." % (to_text(label), to_text(client.node_id)),
            lambda: client.cast_disc(
                target_id=client.node_id,
                source=source,
                title=int(title_num) if title_num and title_num.isdigit() else None,
                file_rel=file_rel,
                resume=resume,
            ),
        )
        notify("Playing %s" % to_text(label))
    except PocketCloudError as err:
        show_error_dialog("Pocket Cloud - Disc Error", err.message)


def action_disc_stop(client):
    try:
        client.control_disc("stop")
        notify("Stopped disc playback")
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)


def action_disc_eject(client):
    try:
        client.eject_disc()
        notify("Ejected disc from MacBook")
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)


# --- Streaming ---
def show_streaming(client):
    try:
        ov = client.get_media_overview()
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)
        finish_dir("videos")
        return

    player = ov.get("player") or {}
    if player.get("running"):
        ptitle = to_text(player.get("title") or player.get("url") or "Active Browser Stream")
        add_item(
            "Cast Current Browser: %s" % ptitle[:55],
            plugin_url(mode="stream_current"),
            is_folder=False,
            plot="Send the already-open Media Caster browser directly to this TV",
        )

    for svc in ov.get("services") or []:
        sid = to_text(svc.get("id") or "")
        sname = to_text(svc.get("name") or sid)
        add_item(
            "Open %s" % sname,
            plugin_url(mode="stream_launch", service_id=sid, title=sname),
            is_folder=False,
            plot="Launch %s on this TV via Media Caster + Moonlight" % sname,
        )

    add_item(
        "YouTube TV (Link App / Remote Control)",
        plugin_url(mode="stream_ytv"),
        is_folder=False,
        plot="Launch youtube.com/tv leanback mode on this TV",
    )
    add_item(
        "Search YouTube / Cast Custom URL (Keyboard)",
        plugin_url(mode="stream_search"),
        is_folder=False,
        plot="Type a search query for YouTube or an http(s) URL",
    )

    for bm in ov.get("bookmarks") or []:
        btitle = to_text(bm.get("title") or bm.get("url") or "Bookmark")
        burl = to_text(bm.get("url") or "")
        if burl:
            add_item(
                "Bookmark: %s" % btitle,
                plugin_url(mode="stream_launch", url=burl, title=btitle),
                is_folder=False,
            )

    add_item("Stop Active TV Stream", plugin_url(mode="stream_stop"), is_folder=False)
    finish_dir("videos")


def action_stream_launch(client):
    service_id = PARAMS.get("service_id") or None
    url = PARAMS.get("url") or None
    query = PARAMS.get("query") or None
    title = PARAMS.get("title") or service_id or url or "Stream"
    try:
        with_progress(
            "Pocket Cloud Streaming",
            "Launching %s (quit Moonlight: Start+Select+L1+R1 or Ctrl+Alt+Shift+Q)..." % to_text(title),
            lambda: client.launch_stream(display_id=client.node_id, service_id=service_id, url=url, query=query),
        )
    except PocketCloudError as err:
        show_error_dialog("Pocket Cloud - Stream Error", err.message)


def action_stream_search(client):
    text = prompt_keyboard("Search YouTube or enter URL")
    if not text:
        return
    try:
        if text.startswith("http://") or text.startswith("https://") or ("." in text and " " not in text):
            with_progress("Pocket Cloud Streaming", "Opening URL on TV...", lambda: client.launch_stream(display_id=client.node_id, url=text))
        else:
            with_progress("Pocket Cloud Streaming", "Searching YouTube...", lambda: client.launch_stream(display_id=client.node_id, service_id="youtube", query=text))
    except PocketCloudError as err:
        show_error_dialog("Pocket Cloud - Stream Error", err.message)


def action_stream_ytv(client):
    try:
        with_progress("Pocket Cloud Streaming", "Launching YouTube TV...", lambda: client.launch_youtube_tv(display_id=client.node_id))
    except PocketCloudError as err:
        show_error_dialog("Pocket Cloud - Stream Error", err.message)


def action_stream_current(client):
    try:
        with_progress("Pocket Cloud Streaming", "Casting current Media Caster page...", lambda: client.cast_current_page(display_id=client.node_id))
    except PocketCloudError as err:
        show_error_dialog("Pocket Cloud - Stream Error", err.message)


def action_stream_stop(client):
    try:
        client.stop_tv(display_id=client.node_id)
        notify("Stopped TV stream")
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)


# --- Music & Sound Caster ---
def show_music(client):
    try:
        presets_res = client.get_sound_presets()
        lib_res = client.get_sound_library()
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)
        finish_dir("songs")
        return

    add_item(
        "Play YouTube / YouTube Music URL (Ad-Free)",
        plugin_url(mode="music_ytm_search"),
        is_folder=False,
        info_type="music",
        info={"title": "Play YouTube / YouTube Music URL"},
    )
    add_item(
        "Whole-House Google Cast Speakers",
        plugin_url(mode="music_speakers"),
        is_folder=True,
        info_type="music",
        info={"title": "Whole-House Google Cast Speakers"},
    )

    for p in presets_res.get("presets") or []:
        cat = to_text(p.get("category") or "")
        if cat == "chime":
            continue
        title = to_text(p.get("title") or p.get("id") or "Preset")
        sub = to_text(p.get("subtitle") or "")
        label = "%s - %s" % (title, sub) if sub else title
        if cat == "youtube-music" and p.get("url"):
            add_item(
                label,
                plugin_url(mode="music_ytm_preset", url=p["url"], title=title),
                is_folder=False,
                info_type="music",
                info={"title": title, "album": sub},
            )
        elif p.get("tone"):
            stream = client.stream_url("stream/tone/%s.wav" % p["tone"])
            add_item(
                label,
                plugin_url(mode="music_play_url", url=stream, title=title, artist="Pocket Cloud"),
                is_folder=False,
                info_type="music",
                info={"title": title, "artist": "Pocket Cloud"},
            )
        elif p.get("url"):
            add_item(
                label,
                plugin_url(mode="music_play_url", url=p["url"], title=title, artist=sub or "Radio"),
                is_folder=False,
                info_type="music",
                info={"title": title, "artist": sub or "Radio"},
            )

    for trk in lib_res.get("tracks") or []:
        tid = to_text(trk.get("id") or "")
        tname = to_text(trk.get("title") or trk.get("filename") or tid)
        if not tid:
            continue
        stream = client.stream_url("stream/track/" + tid)
        add_item(
            "Library: %s" % tname,
            plugin_url(mode="music_play_url", url=stream, title=tname, artist=to_text(trk.get("artist") or "Pocket Cloud")),
            is_folder=False,
            info_type="music",
            info={"title": tname},
        )

    finish_dir("songs")


def action_music_play_url():
    url = PARAMS.get("url") or ""
    title = PARAMS.get("title") or "Pocket Cloud Audio"
    artist = PARAMS.get("artist") or "Pocket Cloud"
    if not url:
        return
    li = xbmcgui.ListItem(label=to_kodi_str(title))
    li.setArt({"icon": ICON_PATH, "thumb": ICON_PATH})
    li.setInfo("music", {"title": to_kodi_str(title), "artist": to_kodi_str(artist)})
    xbmc.Player().play(to_kodi_str(url), li)
    notify("Playing: %s" % title)


def _play_ytm_url(client, url, heading="YouTube Music"):
    notify("Resolving %s..." % heading)
    try:
        res = client.resolve_ytm(url)
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)
        return
    tracks = res.get("tracks") or []
    if not tracks:
        notify("No tracks found in YouTube Music URL", icon=xbmcgui.NOTIFICATION_WARNING)
        return
    playlist = xbmc.PlayList(xbmc.PLAYLIST_MUSIC)
    playlist.clear()
    for t in tracks:
        vid = to_text(t.get("ytVideoId") or "").strip()
        if not vid:
            continue
        tname = to_text(t.get("title") or "YouTube Music Track")
        artist = to_text(t.get("subtitle") or "YouTube Music")
        art = to_text(t.get("artworkUrl") or "") or ICON_PATH
        stream = client.stream_url("stream/ytm/" + vid)
        li = xbmcgui.ListItem(label=to_kodi_str(tname))
        li.setArt({"icon": art, "thumb": art})
        li.setInfo("music", {"title": to_kodi_str(tname), "artist": to_kodi_str(artist)})
        playlist.add(to_kodi_str(stream), li)
    xbmc.Player().play(playlist)
    notify("Playing %d track(s) from %s" % (len(tracks), heading))


def action_music_ytm_preset(client):
    url = PARAMS.get("url") or ""
    title = PARAMS.get("title") or "YouTube Music"
    if url:
        _play_ytm_url(client, url, title)


def action_music_ytm_search(client):
    url = prompt_keyboard("Enter YouTube or YouTube Music URL")
    if url:
        _play_ytm_url(client, url, "YouTube Music")


def show_music_speakers(client):
    try:
        ov = client.get_sound_overview()
        presets_res = client.get_sound_presets()
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)
        finish_dir("songs")
        return

    presets = [p for p in (presets_res.get("presets") or []) if p.get("category") != "chime"]
    default_preset = presets[0] if presets else None

    for t in ov.get("targets") or []:
        tid = to_text(t.get("id") or "")
        label = to_text(t.get("label") or t.get("name") or tid)
        state = "Playing" if t.get("playing") else "Idle"
        if default_preset:
            add_item(
                "%s (%s) - Play %s" % (label, state, to_text(default_preset.get("title"))),
                plugin_url(mode="music_speaker_play", target_id=tid, preset_id=default_preset.get("id")),
                is_folder=False,
            )
        if t.get("playing"):
            add_item(
                "Stop %s" % label,
                plugin_url(mode="music_speaker_stop", target_id=tid, label=label),
                is_folder=False,
            )

    add_item("Stop All Speakers", plugin_url(mode="music_speaker_stop", label="All Speakers"), is_folder=False)
    finish_dir("songs")


def action_music_speaker_play(client):
    tid = PARAMS.get("target_id") or ""
    pid = PARAMS.get("preset_id") or ""
    try:
        client.play_on_speaker({"targetId": tid, "presetId": pid})
        notify("Started speaker playback")
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)


def action_music_speaker_stop(client):
    tid = PARAMS.get("target_id") or None
    label = PARAMS.get("label") or "Speakers"
    try:
        client.stop_speaker(target_id=tid)
        notify("Stopped %s" % label)
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)


# --- Games ---
def _compact_game(g):
    keys = ("id", "title", "system", "systemLabel", "sourceType", "hostId", "romPath", "appName", "appId")
    out = {}
    for k in keys:
        if g.get(k) is not None:
            out[k] = g.get(k)
    return out


def show_games(client):
    add_item(
        "Search All Games (Keyboard)",
        plugin_url(mode="games_search"),
        is_folder=True,
        info_type="video",
        plot="Search all RetroPie, Steam & PC games across the Pocket Cloud cluster",
    )
    add_item(
        "Recently Played Games",
        plugin_url(mode="games_recent"),
        is_folder=True,
    )
    add_item(
        "Switch to RetroPie (EmulationStation)",
        plugin_url(mode="games_retropie"),
        is_folder=False,
        plot="Exit Kodi to open RetroPie & EmulationStation on this Pi",
    )

    ml_dir = os.path.expanduser("~/RetroPie/roms/steam")
    if os.path.isdir(ml_dir):
        ml_files = sorted([f for f in os.listdir(ml_dir) if f.endswith(".ml")])
        for mf in ml_files:
            add_item(
                "Local Moonlight: %s" % mf[:-3],
                plugin_url(mode="games_moonlight_local", file_name=mf),
                is_folder=False,
            )

    try:
        ov = client.get_game_overview()
        hosts = (ov.get("discovery") or {}).get("gameHosts") or []
        ready_hosts = [
            h for h in hosts
            if h and h.get("online") and (h.get("sunshine") or {}).get("running")
        ]
        if ready_hosts:
            for h in ready_hosts:
                hid = to_text(h.get("nodeId") or "")
                sys_res = client.get_game_systems(host_id=hid)
                for s in sys_res.get("systems") or []:
                    sid = to_text(s.get("id") or "")
                    slabel = to_text(s.get("label") or sid.upper())
                    cnt = s.get("count") or 0
                    add_item(
                        "%s (%s) [%s]" % (slabel, cnt, hid),
                        plugin_url(mode="games_system", system=sid, host_id=hid, offset="0"),
                        is_folder=True,
                        plot="Ready to stream right now from %s" % hid,
                    )
            add_item(
                "All Cluster Systems (includes hosts with Sunshine offline)",
                plugin_url(mode="games_all_systems"),
                is_folder=True,
            )
        else:
            sys_res = client.get_game_systems()
            for s in sys_res.get("systems") or []:
                sid = to_text(s.get("id") or "")
                slabel = to_text(s.get("label") or sid.upper())
                cnt = s.get("count") or 0
                add_item(
                    "%s (%s)" % (slabel, cnt),
                    plugin_url(mode="games_system", system=sid, offset="0"),
                    is_folder=True,
                )
    except PocketCloudError as err:
        add_item("Game Caster offline (%s)" % err.message, plugin_url(mode="games"), is_folder=True)

    add_item("Stop Active Game Session", plugin_url(mode="games_stop"), is_folder=False)
    finish_dir("games")


def show_games_all_systems(client):
    try:
        sys_res = client.get_game_systems()
        for s in sys_res.get("systems") or []:
            sid = to_text(s.get("id") or "")
            slabel = to_text(s.get("label") or sid.upper())
            cnt = s.get("count") or 0
            add_item(
                "%s (%s)" % (slabel, cnt),
                plugin_url(mode="games_system", system=sid, offset="0"),
                is_folder=True,
            )
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)
    finish_dir("games")


def _render_game_list(client, games, system=None, host_id=None, offset=0, total=0, limit=50):
    for g in games:
        title = to_text(g.get("title") or g.get("appName") or "Game")
        sys_lbl = to_text(g.get("systemLabel") or g.get("system") or "")
        gid_host = to_text(g.get("hostId") or "")
        art = client.art_url(gid_host, g.get("artRelPath"))
        label = "%s [%s]" % (title, sys_lbl) if sys_lbl else title
        add_item(
            label,
            plugin_url(mode="game_launch", game=json.dumps(_compact_game(g))),
            is_folder=False,
            icon=art or ICON_PATH,
            plot="Host: %s | System: %s" % (gid_host, sys_lbl),
        )
    if system and (offset + len(games) < total):
        next_off = offset + limit
        add_item(
            "Next Page (%d - %d of %d) >>" % (next_off + 1, min(next_off + limit, total), total),
            plugin_url(mode="games_system", system=system, host_id=host_id or "", offset=str(next_off)),
            is_folder=True,
        )
    finish_dir("games")


def show_games_system(client):
    system = PARAMS.get("system") or ""
    host_id = PARAMS.get("host_id") or None
    offset = int(PARAMS.get("offset") or "0")
    limit = 50
    try:
        res = client.get_games(system=system, limit=limit, offset=offset, host_id=host_id)
        _render_game_list(client, res.get("games") or [], system=system, host_id=host_id, offset=offset, total=int(res.get("total") or 0), limit=limit)
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)
        finish_dir("games")


def show_games_search(client):
    q = PARAMS.get("q") or prompt_keyboard("Search games")
    if not q:
        finish_dir("games")
        return
    try:
        res = client.get_games(q=q, limit=50, offset=0)
        _render_game_list(client, res.get("games") or [])
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)
        finish_dir("games")


def show_games_recent(client):
    try:
        ov = client.get_game_overview()
        _render_game_list(client, ov.get("history") or [])
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)
        finish_dir("games")


def action_game_launch(client):
    raw = PARAMS.get("game") or "{}"
    try:
        game = json.loads(raw)
    except Exception:
        show_error_dialog("Pocket Cloud - Game Error", "Invalid game entry")
        return
    title = to_text(game.get("title") or game.get("appName") or "Game")
    try:
        with_progress(
            "Pocket Cloud Games",
            "Launching %s (quit Moonlight: Start+Select+L1+R1 or Ctrl+Alt+Shift+Q)..." % title,
            lambda: client.launch_game(game=game, display_id=client.node_id, auto_select_host=True),
        )
    except PocketCloudError as err:
        show_error_dialog("Pocket Cloud - Game Error", err.message)


def action_games_retropie():
    notify("Switching to RetroPie...")
    xbmc.executebuiltin("Quit")


def action_games_moonlight_local():
    fname = os.path.basename(PARAMS.get("file_name") or "")
    ml_path = os.path.join(os.path.expanduser("~/RetroPie/roms/steam"), fname)
    if not fname or not os.path.isfile(ml_path):
        notify("Moonlight preset not found", icon=xbmcgui.NOTIFICATION_ERROR)
        return
    cfg = {}
    with open(ml_path, "rb") as fh:
        for line in fh.read().decode("utf-8", "replace").splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                cfg[k.strip().lower()] = v.strip()
    address = cfg.get("address")
    app = cfg.get("app") or "Desktop"
    conf = cfg.get("config") or "/opt/retropie/configs/all/moonlight/global.conf"
    if not address:
        notify("Missing host address in %s" % fname, icon=xbmcgui.NOTIFICATION_ERROR)
        return
    ml_bin = "/opt/retropie/supplementary/moonlight/moonlight.sh"
    if not os.path.exists(ml_bin):
        ml_bin = "moonlight"
    notify("Launching Moonlight (%s)..." % app)
    cmd = (
        "sleep 1; pkill -TERM -x kodi.bin_v7 kodi.bin kodi 2>/dev/null || true; "
        "sleep 1; nohup '%s' stream -config '%s' -app '%s' '%s' >/tmp/kodi-moonlight.log 2>&1 </dev/null &"
    ) % (ml_bin, conf, app.replace("'", "'\\''"), address.replace("'", "'\\''"))
    subprocess.Popen(["/bin/bash", "-c", cmd], stdin=None, stdout=None, stderr=None, close_fds=True)


def action_games_stop(client):
    try:
        client.stop_game(restore_kodi=True)
        notify("Stopped Game Caster session")
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)


# --- Home Hub ---
def show_home(client):
    room_id = client.room_id
    add_item(
        "Movie Mode (Dim Warm Lights 15%)",
        plugin_url(mode="home_lights", room_id=room_id, state="ON", brightness="38", color_temp="450"),
        is_folder=False,
    )
    add_item(
        "Room Lights OFF (%s)" % room_id,
        plugin_url(mode="home_lights", room_id=room_id, state="OFF"),
        is_folder=False,
    )
    add_item(
        "Room Lights ON (Bright 85%% - %s)" % room_id,
        plugin_url(mode="home_lights", room_id=room_id, state="ON", brightness="220"),
        is_folder=False,
    )
    try:
        ov = client.get_home_overview()
        for fl in (ov.get("house") or {}).get("floors") or []:
            for r in fl.get("rooms") or []:
                rid = to_text(r.get("id") or "")
                rname = to_text(r.get("name") or rid)
                if not rid or rid == room_id:
                    continue
                add_item(
                    "%s: Lights OFF" % rname,
                    plugin_url(mode="home_lights", room_id=rid, state="OFF"),
                    is_folder=False,
                )
    except Exception:
        pass
    finish_dir("files")


def action_home_lights(client):
    rid = PARAMS.get("room_id") or client.room_id
    state = PARAMS.get("state") or "ON"
    bri = PARAMS.get("brightness")
    ct = PARAMS.get("color_temp")
    try:
        client.set_room_lights(
            room_id=rid,
            state=state,
            brightness=int(bri) if bri else None,
            color_temp=int(ct) if ct else None,
        )
        notify("Room '%s' lights -> %s" % (rid, state))
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)


# --- Room Handoff & Status ---
def show_handoff(client):
    other = resolve_other_tv(client)
    if not other:
        add_item("No other Kodi TV discovered", plugin_url(mode="handoff"), is_folder=True)
        finish_dir("files")
        return
    add_item(
        "Send Active Disc to %s" % other["name"],
        plugin_url(mode="handoff_disc", target_id=other["id"], label=other["name"]),
        is_folder=False,
    )
    add_item(
        "Send Active Stream to %s" % other["name"],
        plugin_url(mode="handoff_stream", to_id=other["id"], label=other["name"]),
        is_folder=False,
    )
    finish_dir("files")


def action_handoff_disc(client):
    tid = PARAMS.get("target_id") or ""
    label = PARAMS.get("label") or tid
    try:
        client.switch_disc_target(tid)
        notify("Transferred disc playback to %s" % label)
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)


def action_handoff_stream(client):
    to_id = PARAMS.get("to_id") or ""
    label = PARAMS.get("label") or to_id
    try:
        client.switch_tv(to_display_id=to_id, from_display_id=client.node_id)
        notify("Transferred stream to %s" % label)
    except PocketCloudError as err:
        notify(err.message, icon=xbmcgui.NOTIFICATION_ERROR)


def show_status(client):
    lines = [
        "TV Node ID: %s" % client.node_id,
        "Home Room: %s" % client.room_id,
        "Proxy URL: %s" % client.primary_url,
    ]
    try:
        h = client.get_cluster_health()
        lines.append("Local Agent: ONLINE (v%s)" % to_text(h.get("version") or "?"))
    except PocketCloudError as err:
        lines.append("Local Agent: ERROR (%s)" % err.message)
    try:
        ds = client.get_disc_state()
        disc = ds.get("disc") or {}
        if disc.get("present"):
            lines.append("MacBook SuperDrive: %s - %s" % (to_text(disc.get("kind")).upper(), to_text(disc.get("label"))))
        else:
            lines.append("MacBook SuperDrive: Empty")
    except PocketCloudError as err:
        lines.append("Disc Caster: %s" % err.message)
    try:
        mo = client.get_media_overview()
        pl = mo.get("player") or {}
        lines.append("Media Caster: %s" % (to_text(pl.get("title")) if pl.get("running") else "Idle"))
    except PocketCloudError as err:
        lines.append("Media Caster: %s" % err.message)
    try:
        so = client.get_sound_overview()
        lines.append("Sound Caster: %d speaker target(s)" % len(so.get("targets") or []))
    except PocketCloudError as err:
        lines.append("Sound Caster: %s" % err.message)
    try:
        go = client.get_game_overview()
        hosts = (go.get("discovery") or {}).get("gameHosts") or []
        lines.append("Game Caster: %d host(s) online" % len(hosts))
    except PocketCloudError as err:
        lines.append("Game Caster: %s" % err.message)

    xbmcgui.Dialog().textviewer(to_kodi_str("Pocket Cloud Status"), to_kodi_str("\n".join(lines)))


def dispatch():
    mode = PARAMS.get("mode") or ""
    content_type = (PARAMS.get("content_type") or "").lower()
    client = build_client()
    if not mode:
        if content_type == "game":
            show_games(client)
            return
        if content_type == "audio":
            show_music(client)
            return
        show_root(client)
        return
    routes = {
        "": lambda: show_root(client),
        "discs": lambda: show_discs(client),
        "disc_play": lambda: action_disc_play(client),
        "disc_stop": lambda: action_disc_stop(client),
        "disc_eject": lambda: action_disc_eject(client),
        "streaming": lambda: show_streaming(client),
        "stream_launch": lambda: action_stream_launch(client),
        "stream_search": lambda: action_stream_search(client),
        "stream_ytv": lambda: action_stream_ytv(client),
        "stream_current": lambda: action_stream_current(client),
        "stream_stop": lambda: action_stream_stop(client),
        "music": lambda: show_music(client),
        "music_play_url": action_music_play_url,
        "music_ytm_preset": lambda: action_music_ytm_preset(client),
        "music_ytm_search": lambda: action_music_ytm_search(client),
        "music_speakers": lambda: show_music_speakers(client),
        "music_speaker_play": lambda: action_music_speaker_play(client),
        "music_speaker_stop": lambda: action_music_speaker_stop(client),
        "games": lambda: show_games(client),
        "games_all_systems": lambda: show_games_all_systems(client),
        "games_system": lambda: show_games_system(client),
        "games_search": lambda: show_games_search(client),
        "games_recent": lambda: show_games_recent(client),
        "game_launch": lambda: action_game_launch(client),
        "games_retropie": action_games_retropie,
        "games_moonlight_local": action_games_moonlight_local,
        "games_stop": lambda: action_games_stop(client),
        "home": lambda: show_home(client),
        "home_lights": lambda: action_home_lights(client),
        "handoff": lambda: show_handoff(client),
        "handoff_disc": lambda: action_handoff_disc(client),
        "handoff_stream": lambda: action_handoff_stream(client),
        "status": lambda: show_status(client),
    }
    handler = routes.get(mode, routes[""])
    handler()


if __name__ == "__main__":
    dispatch()
