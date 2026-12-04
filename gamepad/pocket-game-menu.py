#!/usr/bin/env python3
"""
Pocket Cloud Quick Game Menu (pocket-game-menu)
Runs inside steam-headless on the GPU/docker host (DISPLAY=:0, GDK_BACKEND=x11).

Listens to virtual gamepad evdev devices for a short press of the Stadia/Guide
button (BTN_MODE = 316), pauses the running emulator, grabs controller input
exclusively while open, and renders a fullscreen GTK 4 overlay menu with:
  - Resume Game
  - Quick Save (Slot 1)
  - Quick Load (Slot 1)
  - Exit Game (Back to TV via game-caster /api/cast/stop)

Also exposes a localhost control API on 127.0.0.1:47825 for status & testing.
"""

import ctypes
import fcntl
import glob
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

os.environ.setdefault("GDK_BACKEND", "x11")
os.environ.setdefault("DISPLAY", ":0")
os.environ.setdefault("XDG_RUNTIME_DIR", "/run/user/1000")

import gi  # noqa: E402

gi.require_version("Gtk", "4.0")
gi.require_version("Gdk", "4.0")
from gi.repository import Gdk, GLib, Gtk  # noqa: E402

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

IS_64BIT = struct.calcsize("l") == 8
EVENT_FMT = "<" + ("qq" if IS_64BIT else "ll") + "HHi"
EVENT_SIZE = struct.calcsize(EVENT_FMT)

EV_KEY = 0x01
EV_ABS = 0x03

ABS_Y = 0x01
ABS_HAT0Y = 0x11

BTN_SOUTH = 304  # A
BTN_EAST = 305   # B
BTN_MODE = 316   # Stadia / Xbox Guide button

EVIOCGRAB = 0x40044590
EVIOCGABS_Y = (2 << 30) | (24 << 16) | (ord("E") << 8) | (0x40 + ABS_Y)

HTTP_HOST = os.environ.get("GAME_MENU_HTTP_HOST", "127.0.0.1")
HTTP_PORT = int(os.environ.get("GAME_MENU_HTTP_PORT", "47825"))
RETROARCH_UDP_HOST = "127.0.0.1"
RETROARCH_UDP_PORT = int(os.environ.get("RETROARCH_UDP_PORT", "55355"))

def _build_stop_urls():
    urls = []
    env_url = os.environ.get("GAME_CASTER_STOP_URL", "").strip()
    if env_url:
        urls.append(env_url)
    urls.append("http://pocket-cloud.local:8080/game-caster/api/cast/stop")
    try:
        sc_path = os.path.expanduser("~/.cluster/site-config.json")
        if os.path.exists(sc_path):
            with open(sc_path, "r") as f:
                sc = json.load(f)
            ep = sc.get("endpoints", {}) if isinstance(sc, dict) else {}
            gc = str(ep.get("gameCasterUrl", "")).rstrip("/")
            if gc:
                urls.append(gc + "/api/cast/stop")
            ws_ip = str(ep.get("workstationIp", "")).strip()
            if ws_ip:
                urls.append(f"http://{ws_ip}:8080/game-caster/api/cast/stop")
    except Exception:
        pass
    return [u for u in dict.fromkeys(urls) if u]


GAME_CASTER_STOP_URLS = _build_stop_urls()

XK_F1 = 0xFFBE
XK_F3 = 0xFFC0
XK_F10 = 0xFFC7
XK_ESCAPE = 0xFF1B

MENU_ITEMS = [
    ("resume", "Resume Game", "Close this menu and keep playing"),
    ("quick_save", "Quick Save (Slot 1)", "Save current progress to quick-save slot 1"),
    ("quick_load", "Quick Load (Slot 1)", "Restore quick-save slot 1"),
    ("exit_game", "Exit Game (Back to TV)", "Close game and return downstairs TV to Kodi"),
]

OVERLAY_CSS = """
window.pocket-menu-window {
  background-color: rgba(8, 12, 22, 0.80);
}
.pocket-menu-card {
  background-color: #111827;
  border: 2px solid rgba(99, 102, 241, 0.55);
  border-radius: 18px;
  padding: 28px 32px;
  min-width: 460px;
}
.pocket-menu-title {
  color: #f9fafb;
  font-size: 26px;
  font-weight: 700;
}
.pocket-menu-sub {
  color: #9ca3af;
  font-size: 14px;
  margin-bottom: 14px;
}
.pocket-menu-row {
  background-color: #1f2937;
  border: 2px solid transparent;
  border-radius: 12px;
  padding: 14px 18px;
  margin-top: 8px;
}
.pocket-menu-row.selected {
  background-color: #4f46e5;
  border-color: #a5b4fc;
}
.pocket-menu-row-title {
  color: #f9fafb;
  font-size: 18px;
  font-weight: 700;
}
.pocket-menu-row-desc {
  color: #cbd5e1;
  font-size: 13px;
}
.pocket-menu-status {
  color: #fbbf24;
  font-size: 14px;
  font-weight: 600;
  margin-top: 14px;
  min-height: 20px;
}
.pocket-menu-footer {
  color: #94a3b8;
  font-size: 13px;
  margin-top: 12px;
}
"""


# ---------------------------------------------------------------------------
# X11 XTest & Evdev Helpers
# ---------------------------------------------------------------------------

def _load_x11_xtest():
    x11 = ctypes.CDLL("libX11.so.6")
    xtst = ctypes.CDLL("libXtst.so.6")
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
    x11.XFlush.argtypes = [ctypes.c_void_p]
    x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
    x11.XDefaultRootWindow.restype = ctypes.c_ulong
    x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
    x11.XInternAtom.restype = ctypes.c_ulong
    x11.XGetWindowProperty.argtypes = [
        ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long,
        ctypes.c_int, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int),
        ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_void_p),
    ]
    x11.XGetWindowProperty.restype = ctypes.c_int
    x11.XFetchName.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_char_p)]
    x11.XFetchName.restype = ctypes.c_int
    x11.XFree.argtypes = [ctypes.c_void_p]
    x11.XRaiseWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    x11.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]
    x11.XSendEvent.restype = ctypes.c_int
    x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    x11.XKeysymToKeycode.restype = ctypes.c_uint
    xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
    xtst.XTestFakeKeyEvent.restype = ctypes.c_int
    return x11, xtst


class _XClientMessageEvent(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("window", ctypes.c_ulong),
        ("message_type", ctypes.c_ulong),
        ("format", ctypes.c_int),
        ("l", ctypes.c_long * 5),
    ]


class _XEvent(ctypes.Union):
    _fields_ = [
        ("xclient", _XClientMessageEvent),
        ("pad", ctypes.c_long * 24),
    ]


_X11_LIBS = None


def activate_window_by_title(substr):
    """Focus and raise the first top-level X11 window whose WM_NAME contains substr."""
    global _X11_LIBS
    try:
        if _X11_LIBS is None:
            _X11_LIBS = _load_x11_xtest()
        x11, _xtst = _X11_LIBS
        disp_name = os.environ.get("DISPLAY", ":0").encode("utf-8")
        dpy = x11.XOpenDisplay(disp_name)
        if not dpy:
            return False
        try:
            root = x11.XDefaultRootWindow(dpy)
            client_list_atom = x11.XInternAtom(dpy, b"_NET_CLIENT_LIST", 0)
            active_atom = x11.XInternAtom(dpy, b"_NET_ACTIVE_WINDOW", 0)
            actual_type = ctypes.c_ulong()
            actual_fmt = ctypes.c_int()
            nitems = ctypes.c_ulong()
            bytes_after = ctypes.c_ulong()
            prop_ptr = ctypes.c_void_p()
            rc = x11.XGetWindowProperty(
                dpy, root, client_list_atom, 0, 1024, 0, 33,  # XA_WINDOW = 33
                ctypes.byref(actual_type), ctypes.byref(actual_fmt),
                ctypes.byref(nitems), ctypes.byref(bytes_after), ctypes.byref(prop_ptr),
            )
            if rc != 0 or not prop_ptr.value or nitems.value == 0:
                if prop_ptr.value:
                    x11.XFree(prop_ptr)
                return False
            try:
                wins = (ctypes.c_ulong * nitems.value).from_address(prop_ptr.value)
                target_win = None
                needle = substr.lower()
                for w in wins:
                    name_ptr = ctypes.c_char_p()
                    if x11.XFetchName(dpy, w, ctypes.byref(name_ptr)) and name_ptr.value:
                        try:
                            title = name_ptr.value.decode("utf-8", errors="replace")
                        finally:
                            x11.XFree(name_ptr)
                        if needle in title.lower():
                            target_win = w
                            break
                if not target_win:
                    return False
                ev = _XEvent()
                ev.xclient.type = 33  # ClientMessage
                ev.xclient.serial = 0
                ev.xclient.send_event = 1
                ev.xclient.display = dpy
                ev.xclient.window = target_win
                ev.xclient.message_type = active_atom
                ev.xclient.format = 32
                ev.xclient.l[0] = 2  # pager/app source
                ev.xclient.l[1] = 0
                ev.xclient.l[2] = 0
                ev.xclient.l[3] = 0
                ev.xclient.l[4] = 0
                x11.XSendEvent(dpy, root, 0, 0x180000, ctypes.byref(ev))
                x11.XRaiseWindow(dpy, target_win)
                x11.XFlush(dpy)
                return True
            finally:
                x11.XFree(prop_ptr)
        finally:
            x11.XCloseDisplay(dpy)
    except Exception:
        return False


def send_x11_key(keysym, hold_sec=0.04):
    """Send a synthetic X11 key press+release on DISPLAY using XTest."""
    global _X11_LIBS
    try:
        if _X11_LIBS is None:
            _X11_LIBS = _load_x11_xtest()
        x11, xtst = _X11_LIBS
        disp_name = os.environ.get("DISPLAY", ":0").encode("utf-8")
        dpy = x11.XOpenDisplay(disp_name)
        if not dpy:
            return False
        try:
            kc = x11.XKeysymToKeycode(dpy, keysym)
            if not kc:
                return False
            xtst.XTestFakeKeyEvent(dpy, kc, 1, 0)
            x11.XFlush(dpy)
            time.sleep(hold_sec)
            xtst.XTestFakeKeyEvent(dpy, kc, 0, 0)
            x11.XFlush(dpy)
            return True
        finally:
            x11.XCloseDisplay(dpy)
    except Exception:
        return False


DOLPHIN_PIPE_PATH = os.environ.get(
    "DOLPHIN_PIPE_PATH",
    "/home/steamheadless/.local/share/dolphin-emu/Pipes/pocket-menu",
)


def ensure_dolphin_pipe():
    """Ensure Dolphin named pipe FIFO exists for Hotkeys1 Pipe/0/pocket-menu."""
    try:
        os.makedirs(os.path.dirname(DOLPHIN_PIPE_PATH), exist_ok=True)
        if not os.path.exists(DOLPHIN_PIPE_PATH):
            os.mkfifo(DOLPHIN_PIPE_PATH)
        return True
    except Exception:
        return False


def send_dolphin_pipe_button(btn_name, hold_sec=0.15):
    """Send PRESS/RELEASE <btn> to Dolphin Pipe/0/pocket-menu FIFO."""
    ensure_dolphin_pipe()
    try:
        fd = os.open(DOLPHIN_PIPE_PATH, os.O_WRONLY | os.O_NONBLOCK)
    except OSError as exc:
        print("[pipe] %s ok=False err=%s" % (btn_name, exc), flush=True)
        return False
    try:
        os.write(fd, ("PRESS %s\n" % btn_name).encode("utf-8"))
        time.sleep(hold_sec)
        os.write(fd, ("RELEASE %s\n" % btn_name).encode("utf-8"))
        print("[pipe] %s ok=True" % btn_name, flush=True)
        return True
    except OSError as exc:
        print("[pipe] %s ok=False err=%s" % (btn_name, exc), flush=True)
        return False
    finally:
        try:
            os.close(fd)
        except Exception:
            pass


def send_retroarch_udp(cmd):
    """Send a UDP command to RetroArch network command interface."""
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.sendto((cmd.strip() + "\n").encode("utf-8"), (RETROARCH_UDP_HOST, RETROARCH_UDP_PORT))
            return True
        finally:
            sock.close()
    except Exception:
        return False


def detect_active_emulator():
    """Return ('dolphin', comm) or ('retroarch', comm) or (None, None)."""
    try:
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            try:
                with open(os.path.join("/proc", entry, "comm"), "r") as f:
                    comm = f.read().strip().lower()
            except Exception:
                continue
            if comm in ("dolphin-emu-x11", "dolphin-emu", "dolphin-emu-nog"):
                return "dolphin", comm
            if comm == "retroarch":
                return "retroarch", comm
    except Exception:
        pass
    return None, None


def ioc_eviocgname(length):
    return (2 << 30) | (length << 16) | (ord("E") << 8) | 0x06


def read_device_name(fd, fallback):
    buf = bytearray(128)
    try:
        n = fcntl.ioctl(fd, ioc_eviocgname(len(buf)), buf, True)
        return bytes(buf[: max(0, n)]).split(b"\x00", 1)[0].decode("utf-8", errors="replace").strip()
    except Exception:
        return fallback


def read_abs_y_bounds(fd):
    buf = bytearray(24)
    try:
        fcntl.ioctl(fd, EVIOCGABS_Y, buf, True)
        _val, mn, mx, _fuzz, _flat, _res = struct.unpack("<6i", buf)
        if mx > mn:
            return mn, mx
    except Exception:
        pass
    return -32768, 32767


def is_target_gamepad_name(name):
    low = (name or "").lower()
    if any(skip in low for skip in ("keyboard", "mouse", "touchscreen", "pen tablet", "power button", "sleep button", "lid switch", "video bus", "synaptics")):
        return False
    return any(tok in low for tok in ("xbox", "x-box", "stadia", "gamepad", "controller"))


# ---------------------------------------------------------------------------
# Overlay Menu Controller + GTK4 App
# ---------------------------------------------------------------------------

class PocketGameMenu(object):
    def __init__(self):
        self.lock = threading.Lock()
        self.stop_evt = threading.Event()
        self.menu_open = False
        self.selected_idx = 0
        self.paused_by_menu = False
        self.paused_emulator = None
        self.last_action = None
        self.last_toggle_ts = 0.0
        self.last_nav_ts = 0.0
        self.last_btn_ts = 0.0
        self.mode_press_ts = {}
        self.devices = {}  # path -> {fd, name, abs_min, abs_max, stick_dir}

        self.app = Gtk.Application(application_id="local.pocketcloud.gamemenu")
        self.app.connect("activate", self._on_activate)
        self.window = None
        self.row_widgets = []
        self.subtitle_label = None
        self.status_label = None

    def _on_activate(self, app):
        if self.window is not None:
            return
        css = Gtk.CssProvider()
        css.load_from_data(OVERLAY_CSS.encode("utf-8"))
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(),
            css,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION,
        )

        win = Gtk.ApplicationWindow(application=app)
        win.set_title("Pocket Cloud Game Menu")
        win.add_css_class("pocket-menu-window")
        win.set_decorated(False)
        win.set_default_size(1280, 720)

        key_ctrl = Gtk.EventControllerKey()
        key_ctrl.connect("key-pressed", self._on_gtk_key_pressed)
        win.add_controller(key_ctrl)

        outer = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        outer.set_halign(Gtk.Align.CENTER)
        outer.set_valign(Gtk.Align.CENTER)
        outer.set_hexpand(True)
        outer.set_vexpand(True)

        card = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        card.add_css_class("pocket-menu-card")

        title = Gtk.Label(label="Pocket Cloud Quick Menu")
        title.add_css_class("pocket-menu-title")
        title.set_xalign(0.0)
        card.append(title)

        sub = Gtk.Label(label="Ready")
        sub.add_css_class("pocket-menu-sub")
        sub.set_xalign(0.0)
        card.append(sub)
        self.subtitle_label = sub

        self.row_widgets = []
        for idx, (_act, label_txt, desc_txt) in enumerate(MENU_ITEMS):
            row = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
            row.add_css_class("pocket-menu-row")
            r_title = Gtk.Label(label=label_txt)
            r_title.add_css_class("pocket-menu-row-title")
            r_title.set_xalign(0.0)
            r_desc = Gtk.Label(label=desc_txt)
            r_desc.add_css_class("pocket-menu-row-desc")
            r_desc.set_xalign(0.0)
            row.append(r_title)
            row.append(r_desc)
            card.append(row)
            self.row_widgets.append(row)

        st_lbl = Gtk.Label(label="")
        st_lbl.add_css_class("pocket-menu-status")
        st_lbl.set_xalign(0.0)
        card.append(st_lbl)
        self.status_label = st_lbl

        footer = Gtk.Label(label="D-Pad / Stick: Move   •   A: Select   •   B / Stadia: Resume")
        footer.add_css_class("pocket-menu-footer")
        footer.set_xalign(0.0)
        card.append(footer)

        outer.append(card)
        win.set_child(outer)
        win.set_visible(False)
        self.window = win
        self._refresh_selection_ui()
        # Hold application alive while window is hidden.
        self.app.hold()

    def _on_gtk_key_pressed(self, _ctrl, keyval, _keycode, _state):
        if keyval == Gdk.KEY_Up:
            self.move_selection(-1)
            return True
        if keyval == Gdk.KEY_Down:
            self.move_selection(1)
            return True
        if keyval in (Gdk.KEY_Return, Gdk.KEY_KP_Enter, Gdk.KEY_space):
            self.activate_selected()
            return True
        if keyval == Gdk.KEY_Escape:
            self.close_menu(resume_emulator=True)
            return True
        return False

    def _refresh_selection_ui(self):
        for idx, row in enumerate(self.row_widgets):
            if idx == self.selected_idx:
                row.add_css_class("selected")
            else:
                row.remove_css_class("selected")

    def _set_grab_all(self, grab):
        val = 1 if grab else 0
        with self.lock:
            devs = list(self.devices.values())
        for info in devs:
            try:
                fcntl.ioctl(info["fd"], EVIOCGRAB, val)
            except Exception:
                pass

    def _pause_active_emulator(self):
        kind, comm = detect_active_emulator()
        if kind == "dolphin":
            send_dolphin_pipe_button("START")
            self.paused_by_menu = True
            self.paused_emulator = "dolphin"
        elif kind == "retroarch":
            send_retroarch_udp("PAUSE_TOGGLE")
            self.paused_by_menu = True
            self.paused_emulator = "retroarch"
        else:
            self.paused_by_menu = False
            self.paused_emulator = None
        return kind, comm

    def _unpause_if_needed(self):
        if not self.paused_by_menu:
            return
        emu = self.paused_emulator
        self.paused_by_menu = False
        self.paused_emulator = None
        if emu == "dolphin":
            activate_window_by_title("Dolphin")
            send_dolphin_pipe_button("START")
        elif emu == "retroarch":
            send_retroarch_udp("PAUSE_TOGGLE")

    def open_menu(self):
        if self.menu_open or self.window is None:
            return
        now = time.time()
        self.last_toggle_ts = now
        kind, comm = self._pause_active_emulator()
        self.menu_open = True
        self.selected_idx = 0
        self._set_grab_all(True)
        if self.subtitle_label is not None:
            if comm:
                self.subtitle_label.set_text("Active: %s (Paused)" % comm)
            else:
                self.subtitle_label.set_text("No emulator detected")
        if self.status_label is not None:
            self.status_label.set_text("")
        self._refresh_selection_ui()
        self.window.set_visible(True)
        self.window.fullscreen()
        self.window.present()
        GLib.timeout_add(60, lambda: (activate_window_by_title("Pocket Cloud Game Menu"), False)[1])

    def close_menu(self, resume_emulator=True):
        if not self.menu_open or self.window is None:
            return
        self.last_toggle_ts = time.time()
        self.menu_open = False
        self.window.set_visible(False)
        self._set_grab_all(False)
        if resume_emulator:
            GLib.timeout_add(160, self._delayed_unpause)
        else:
            activate_window_by_title("Dolphin")

    def _delayed_unpause(self):
        self._unpause_if_needed()
        return False

    def toggle_menu(self):
        now = time.time()
        if now - self.last_toggle_ts < 0.4:
            return
        if self.menu_open:
            self.close_menu(resume_emulator=True)
        else:
            self.open_menu()

    def move_selection(self, delta):
        if not self.menu_open:
            return
        self.selected_idx = (self.selected_idx + delta) % len(MENU_ITEMS)
        self._refresh_selection_ui()

    def activate_selected(self):
        if not self.menu_open:
            return
        action = MENU_ITEMS[self.selected_idx][0]
        self.run_action(action)

    def run_action(self, action):
        self.last_action = action
        if action == "resume":
            self.close_menu(resume_emulator=True)
            return {"ok": True, "action": action}

        if action in ("quick_save", "quick_load"):
            kind, _comm = detect_active_emulator()
            was_paused_emu = self.paused_emulator
            if self.menu_open:
                self.close_menu(resume_emulator=False)
            else:
                self._set_grab_all(False)

            def _do_state_op():
                # Ensure emulator is unpaused before quick save/load.
                if was_paused_emu == "dolphin":
                    self.paused_by_menu = False
                    self.paused_emulator = None
                    activate_window_by_title("Dolphin")
                    send_dolphin_pipe_button("START")
                    time.sleep(0.15)
                elif was_paused_emu == "retroarch":
                    self.paused_by_menu = False
                    self.paused_emulator = None
                    send_retroarch_udp("PAUSE_TOGGLE")
                    time.sleep(0.08)

                if kind == "retroarch":
                    send_retroarch_udp("SAVE_STATE" if action == "quick_save" else "LOAD_STATE")
                else:
                    activate_window_by_title("Dolphin")
                    send_dolphin_pipe_button("A" if action == "quick_save" else "B")

            threading.Thread(target=lambda: (time.sleep(0.12), _do_state_op()), daemon=True).start()
            return {"ok": True, "action": action}

        if action == "exit_game":
            if self.status_label is not None and self.menu_open:
                self.status_label.set_text("Exiting game and returning TV to Kodi...")
            self.paused_by_menu = False
            self.paused_emulator = None
            if self.menu_open:
                self.close_menu(resume_emulator=False)
            threading.Thread(target=self._perform_exit_game, daemon=True).start()
            return {"ok": True, "action": action}

        return {"ok": False, "error": "Unknown action '%s'" % action}

    def _perform_exit_game(self):
        payload = json.dumps({"restoreKodi": True}).encode("utf-8")
        stopped_via_api = False
        for url in GAME_CASTER_STOP_URLS:
            if not url:
                continue
            try:
                req = urllib.request.Request(
                    url,
                    data=payload,
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=8.0) as resp:
                    if 200 <= resp.status < 300:
                        stopped_via_api = True
                        break
            except Exception:
                continue
        if not stopped_via_api:
            for proc in ("dolphin-emu-x11", "dolphin-emu", "dolphin-emu-nog", "retroarch"):
                subprocess.call(["pkill", "-TERM", "-x", proc], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    # -----------------------------------------------------------------------
    # Evdev Watcher Thread
    # -----------------------------------------------------------------------

    def _rescan_devices(self):
        found_paths = set()
        for path in sorted(glob.glob("/dev/input/event*")):
            with self.lock:
                already = path in self.devices
            if already:
                found_paths.add(path)
                continue
            try:
                fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
            except Exception:
                continue
            name = read_device_name(fd, os.path.basename(path))
            if not is_target_gamepad_name(name):
                try:
                    os.close(fd)
                except Exception:
                    pass
                continue
            abs_min, abs_max = read_abs_y_bounds(fd)
            if self.menu_open:
                try:
                    fcntl.ioctl(fd, EVIOCGRAB, 1)
                except Exception:
                    pass
            with self.lock:
                self.devices[path] = {
                    "fd": fd,
                    "name": name,
                    "abs_min": abs_min,
                    "abs_max": abs_max,
                    "stick_dir": 0,
                    "buf": b"",
                }
            found_paths.add(path)

        with self.lock:
            stale = [p for p in self.devices.keys() if p not in found_paths]
        for p in stale:
            self._close_device(p)

    def _close_device(self, path):
        with self.lock:
            info = self.devices.pop(path, None)
        if not info:
            return
        try:
            fcntl.ioctl(info["fd"], EVIOCGRAB, 0)
        except Exception:
            pass
        try:
            os.close(info["fd"])
        except Exception:
            pass

    def _handle_evdev_event(self, path, info, ev_type, code, value):
        now = time.time()
        if ev_type == EV_KEY and code == BTN_MODE:
            if value == 1:
                self.mode_press_ts[path] = now
            elif value == 0:
                t0 = self.mode_press_ts.pop(path, None)
                if t0 is not None:
                    held = now - t0
                    if 0.01 <= held <= 1.5:
                        GLib.idle_add(self.toggle_menu)
            return

        if not self.menu_open:
            return

        if ev_type == EV_ABS and code == ABS_HAT0Y:
            if value in (-1, 1) and (now - self.last_nav_ts) >= 0.16:
                self.last_nav_ts = now
                GLib.idle_add(self.move_selection, 1 if value > 0 else -1)
            return

        if ev_type == EV_ABS and code == ABS_Y:
            center = (info["abs_min"] + info["abs_max"]) / 2.0
            half = max(1.0, (info["abs_max"] - info["abs_min"]) / 2.0)
            norm = (value - center) / half
            direction = 1 if norm > 0.55 else (-1 if norm < -0.55 else 0)
            prev_dir = info.get("stick_dir", 0)
            info["stick_dir"] = direction
            if direction != 0 and (direction != prev_dir or (now - self.last_nav_ts) >= 0.24):
                self.last_nav_ts = now
                GLib.idle_add(self.move_selection, direction)
            return

        if ev_type == EV_KEY and value == 1 and (now - self.last_btn_ts) >= 0.20:
            if code == BTN_SOUTH:
                self.last_btn_ts = now
                GLib.idle_add(self.activate_selected)
            elif code == BTN_EAST:
                self.last_btn_ts = now
                GLib.idle_add(lambda: self.close_menu(resume_emulator=True))

    def _evdev_loop(self):
        last_scan = 0.0
        while not self.stop_evt.is_set():
            now = time.time()
            if now - last_scan >= 1.5:
                self._rescan_devices()
                last_scan = now

            with self.lock:
                fd_map = {info["fd"]: (p, info) for p, info in self.devices.items()}

            if not fd_map:
                time.sleep(0.25)
                continue

            try:
                readable, _, _ = select.select(list(fd_map.keys()), [], [], 0.35)
            except Exception:
                for p in list(self.devices.keys()):
                    if not os.path.exists(p):
                        self._close_device(p)
                time.sleep(0.2)
                continue

            for fd in readable:
                pair = fd_map.get(fd)
                if not pair:
                    continue
                path, info = pair
                try:
                    chunk = os.read(fd, EVENT_SIZE * 64)
                    if not chunk:
                        self._close_device(path)
                        continue
                    info["buf"] += chunk
                    while len(info["buf"]) >= EVENT_SIZE:
                        ev_tuple = struct.unpack_from(EVENT_FMT, info["buf"], 0)
                        info["buf"] = info["buf"][EVENT_SIZE:]
                        self._handle_evdev_event(path, info, ev_tuple[2], ev_tuple[3], ev_tuple[4])
                except BlockingIOError:
                    continue
                except OSError:
                    self._close_device(path)

    def get_status(self):
        kind, comm = detect_active_emulator()
        with self.lock:
            devs = [{"path": p, "name": i["name"]} for p, i in self.devices.items()]
        return {
            "ok": True,
            "menuOpen": self.menu_open,
            "selectedIndex": self.selected_idx,
            "selectedAction": MENU_ITEMS[self.selected_idx][0],
            "activeEmulator": comm,
            "emulatorKind": kind,
            "pausedByMenu": self.paused_by_menu,
            "devices": devs,
            "lastAction": self.last_action,
        }

    def start_background_threads(self):
        threading.Thread(target=self._evdev_loop, daemon=True).start()

    def stop(self):
        self.stop_evt.set()
        self._set_grab_all(False)
        for p in list(self.devices.keys()):
            self._close_device(p)
        try:
            GLib.idle_add(self.app.quit)
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Localhost HTTP Control Server (127.0.0.1:47825)
# ---------------------------------------------------------------------------

class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def make_http_handler(menu):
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
            raw = self.rfile.read(min(ln, 65536))
            return json.loads(raw.decode("utf-8")) if raw else {}

        def _call_gtk(self, fn):
            done = threading.Event()
            box = {}

            def _wrapped():
                try:
                    box["res"] = fn()
                except Exception as exc:
                    box["err"] = str(exc)
                finally:
                    done.set()
                return False

            GLib.idle_add(_wrapped)
            done.wait(timeout=3.0)
            if "err" in box:
                return {"ok": False, "error": box["err"]}
            return box.get("res", menu.get_status())

        def do_GET(self):
            if self.path.split("?", 1)[0] == "/status":
                self._send_json(200, menu.get_status())
            else:
                self._send_json(404, {"ok": False, "error": "Not found"})

        def do_POST(self):
            p = self.path.split("?", 1)[0]
            body = self._read_json()
            if p == "/toggle":
                self._call_gtk(lambda: (menu.toggle_menu(), menu.get_status())[1])
                self._send_json(200, menu.get_status())
            elif p == "/open":
                self._call_gtk(lambda: (menu.open_menu(), menu.get_status())[1])
                self._send_json(200, menu.get_status())
            elif p == "/close":
                self._call_gtk(lambda: (menu.close_menu(resume_emulator=True), menu.get_status())[1])
                self._send_json(200, menu.get_status())
            elif p == "/action":
                act = str(body.get("action") or "").strip()
                res = self._call_gtk(lambda: menu.run_action(act))
                self._send_json(200 if res.get("ok") else 400, res)
            else:
                self._send_json(404, {"ok": False, "error": "Not found"})

    return Handler


def main():
    ensure_dolphin_pipe()
    menu = PocketGameMenu()
    menu.start_background_threads()
    httpd = ThreadingHTTPServer((HTTP_HOST, HTTP_PORT), make_http_handler(menu))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    def _sig(_signum, _frame):
        menu.stop()
        sys.exit(0)

    signal.signal(signal.SIGTERM, _sig)
    signal.signal(signal.SIGINT, _sig)
    menu.app.run(None)


if __name__ == "__main__":
    main()
