# -*- coding: utf-8 -*-
import codecs
try:
    codecs.lookup("utf-8")
except LookupError:
    import encodings
    codecs.register(encodings.search_function)

import json
import os
import socket
import sys

PY2 = sys.version_info[0] == 2
if PY2:
    import urllib2 as url_request
    from urllib2 import HTTPError, URLError
    from urllib import quote as _quote, urlencode as _urlencode
    from urlparse import parse_qsl
    TEXT_TYPE = unicode  # noqa: F821
    STR_TYPES = (str, unicode)  # noqa: F821
else:
    import urllib.request as url_request
    from urllib.error import HTTPError, URLError
    from urllib.parse import parse_qsl, quote as _quote, urlencode as _urlencode
    TEXT_TYPE = str
    STR_TYPES = (str,)

DEFAULT_PRIMARY_URL = "http://127.0.0.1:8080"
DEFAULT_FALLBACK_URL = "http://pocket-cloud.local:8080"


def to_text(val):
    if val is None:
        return TEXT_TYPE("")
    if isinstance(val, TEXT_TYPE):
        return val
    if isinstance(val, bytes):
        return val.decode("utf-8", "replace")
    return TEXT_TYPE(val)


def to_utf8(val):
    if val is None:
        return "" if PY2 else b""
    if PY2:
        if isinstance(val, unicode):  # noqa: F821
            return val.encode("utf-8")
        return str(val)
    if isinstance(val, bytes):
        return val
    return str(val).encode("utf-8")


def to_kodi_str(val):
    if PY2:
        return to_utf8(val)
    return to_text(val)


def url_quote(val, safe="/"):
    if PY2:
        return _quote(to_utf8(val), safe=to_utf8(safe))
    return _quote(to_text(val), safe=safe)


def url_encode(params):
    clean = []
    for k, v in params.items():
        if v is None:
            continue
        if PY2:
            clean.append((to_utf8(k), to_utf8(v)))
        else:
            clean.append((to_text(k), to_text(v)))
    return _urlencode(clean)


def parse_query(qs):
    raw = qs.lstrip("?") if qs else ""
    if PY2 and isinstance(raw, unicode):  # noqa: F821
        raw = raw.encode("utf-8")
    out = {}
    for k, v in parse_qsl(raw, keep_blank_values=True):
        out[to_text(k)] = to_text(v)
    return out


class PocketCloudError(Exception):
    def __init__(self, message, status=None):
        super(PocketCloudError, self).__init__(to_utf8(message) if PY2 else to_text(message))
        self.message = to_text(message)
        self.status = status


def read_node_env(env_path=None):
    target = env_path or os.path.expanduser("~/.cluster/node.env")
    out = {}
    if not os.path.isfile(target):
        return out
    try:
        with open(target, "rb") as fh:
            raw = fh.read().decode("utf-8", "replace")
        for line in raw.splitlines():
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            k = k.strip()
            v = v.strip()
            if (v.startswith('"') and v.endswith('"')) or (v.startswith("'") and v.endswith("'")):
                v = v[1:-1]
            out[k] = v
    except Exception:
        pass
    return out


def detect_node_id(explicit_id=None, env_path=None):
    clean = to_text(explicit_id).strip()
    if clean:
        return clean
    env = read_node_env(env_path=env_path)
    if env.get("NODE_ID"):
        return to_text(env["NODE_ID"]).strip()
    host = to_text(socket.gethostname()).strip()
    if host.endswith(".local"):
        host = host[:-6]
    return host or "media-box-1"


def detect_room_id(explicit_room=None, node_id=None):
    clean = to_text(explicit_room).strip()
    if clean:
        return clean
    nid = to_text(node_id).lower()
    if "upstairs" in nid or "bedroom" in nid or nid.endswith("-2"):
        return "bedroom"
    return "sitting_room"


class PocketCloudClient(object):
    def __init__(
        self,
        primary_url=DEFAULT_PRIMARY_URL,
        fallback_url=DEFAULT_FALLBACK_URL,
        node_id="",
        room_id="",
        other_tv_id="",
        cluster_token="",
        env_path=None,
    ):
        env = read_node_env(env_path=env_path)
        self.primary_url = (to_text(primary_url).strip() or DEFAULT_PRIMARY_URL).rstrip("/")
        self.fallback_url = (to_text(fallback_url).strip() or DEFAULT_FALLBACK_URL).rstrip("/")
        self.active_base_url = self.primary_url
        self.node_id = detect_node_id(node_id, env_path=env_path)
        self.room_id = detect_room_id(room_id, self.node_id)
        self.other_tv_id = to_text(other_tv_id).strip()
        self.cluster_token = to_text(cluster_token or env.get("CLUSTER_TOKEN", "")).strip()

    def build_url(self, rel_path, base_url=None):
        base = (base_url or self.active_base_url or self.primary_url).rstrip("/")
        path = to_text(rel_path)
        if not path.startswith("/"):
            path = "/" + path
        return base + path

    def _single_request(self, base_url, method, rel_path, body=None, timeout=10):
        url = self.build_url(rel_path, base_url=base_url)
        headers = {"Accept": "application/json"}
        if self.cluster_token:
            headers["X-Cluster-Token"] = self.cluster_token
        data = None
        if body is not None:
            payload_str = json.dumps(body, ensure_ascii=True)
            data = payload_str.encode("utf-8") if not PY2 else to_utf8(payload_str)
            headers["Content-Type"] = "application/json"

        req = url_request.Request(url, data=data, headers=headers)
        if method and method.upper() not in ("GET", "POST"):
            req.get_method = lambda: method.upper()
        elif method and method.upper() == "POST" and data is None:
            data = b""
            req = url_request.Request(url, data=data, headers=headers)

        try:
            resp = url_request.urlopen(req, timeout=timeout)
            raw = resp.read()
            text = raw.decode("utf-8", "replace")
            self.active_base_url = base_url
            return json.loads(text) if text.strip() else {}
        except HTTPError as err:
            err_body = ""
            try:
                err_body = err.read().decode("utf-8", "replace")
            except Exception:
                pass
            msg = "HTTP %d" % err.code
            if err_body:
                try:
                    parsed = json.loads(err_body)
                    if isinstance(parsed, dict) and parsed.get("error"):
                        msg = to_text(parsed["error"])
                except Exception:
                    msg = "%s: %s" % (msg, err_body[:160])
            raise PocketCloudError(msg, status=err.code)

    def request_json(self, method, rel_path, body=None, timeout=10):
        candidates = [self.primary_url]
        if self.fallback_url and self.fallback_url != self.primary_url:
            candidates.append(self.fallback_url)
        last_err = None
        for base in candidates:
            try:
                return self._single_request(base, method, rel_path, body=body, timeout=timeout)
            except PocketCloudError:
                raise
            except (URLError, socket.timeout, OSError) as err:
                last_err = err
                continue
        raise PocketCloudError("Pocket Cloud unreachable (%s): %s" % (rel_path, to_text(last_err)))

    # --- Cluster & Health ---
    def get_cluster_health(self):
        return self.request_json("GET", "/api/status", timeout=4)

    # --- Disc Caster ---
    def get_disc_state(self):
        return self.request_json("GET", "/disc-caster/api/state", timeout=8)

    def cast_disc(self, target_id=None, source="disc", title=None, file_rel=None, resume="auto"):
        payload = {
            "targetId": target_id or self.node_id,
            "source": source or "disc",
            "resume": resume if resume is not None else "auto",
        }
        if title is not None:
            payload["title"] = title
        if file_rel:
            payload["fileRel"] = file_rel
        return self.request_json("POST", "/disc-caster/api/cast", body=payload, timeout=45)

    def control_disc(self, action, value=None):
        payload = {"action": action}
        if value is not None:
            payload["value"] = value
        return self.request_json("POST", "/disc-caster/api/control", body=payload, timeout=10)

    def switch_disc_target(self, target_id):
        return self.request_json("POST", "/disc-caster/api/media/switch-target", body={"targetId": target_id}, timeout=12)

    def eject_disc(self):
        return self.request_json("POST", "/disc-caster/api/eject", body={}, timeout=12)

    # --- Media Caster ---
    def get_media_overview(self):
        return self.request_json("GET", "/media-caster/api/overview", timeout=8)

    def launch_stream(self, display_id=None, service_id=None, url=None, query=None, wake_cec=False):
        payload = {"displayId": display_id or self.node_id, "wakeCec": bool(wake_cec)}
        if service_id:
            payload["serviceId"] = service_id
        if url:
            payload["url"] = url
        if query:
            payload["query"] = query
        return self.request_json("POST", "/media-caster/api/stream/launch", body=payload, timeout=25)

    def launch_youtube_tv(self, display_id=None, wake_cec=False):
        return self.request_json(
            "POST",
            "/media-caster/api/stream/youtube-tv",
            body={"displayId": display_id or self.node_id, "wakeCec": bool(wake_cec)},
            timeout=25,
        )

    def cast_current_page(self, display_id=None, wake_cec=False):
        return self.request_json(
            "POST",
            "/media-caster/api/browse/cast-current",
            body={"displayId": display_id or self.node_id, "wakeCec": bool(wake_cec)},
            timeout=25,
        )

    def control_stream(self, command, value=None):
        payload = {"command": command}
        if value is not None:
            payload["value"] = value
        return self.request_json("POST", "/media-caster/api/stream/control", body=payload, timeout=8)

    def stop_tv(self, display_id=None):
        return self.request_json("POST", "/media-caster/api/tv/stop", body={"displayId": display_id or self.node_id}, timeout=15)

    def switch_tv(self, to_display_id, from_display_id=None):
        return self.request_json(
            "POST",
            "/media-caster/api/tv/switch",
            body={"fromDisplayId": from_display_id or self.node_id, "toDisplayId": to_display_id},
            timeout=20,
        )

    # --- Sound Caster ---
    def get_sound_overview(self):
        return self.request_json("GET", "/sound-caster/api/overview", timeout=8)

    def get_sound_presets(self):
        return self.request_json("GET", "/sound-caster/api/presets", timeout=6)

    def get_sound_library(self):
        return self.request_json("GET", "/sound-caster/api/library", timeout=6)

    def resolve_ytm(self, url):
        return self.request_json("POST", "/sound-caster/api/ytm/resolve", body={"url": url}, timeout=15)

    def play_on_speaker(self, payload):
        return self.request_json("POST", "/sound-caster/api/play", body=payload, timeout=15)

    def stop_speaker(self, target_id=None):
        body = {"action": "stop"}
        if target_id:
            body["targetId"] = target_id
        return self.request_json("POST", "/sound-caster/api/control", body=body, timeout=10)

    def stream_url(self, rel_path):
        clean = to_text(rel_path).lstrip("/")
        return self.build_url("/sound-caster/" + clean)

    # --- Game Caster ---
    def get_game_overview(self):
        return self.request_json("GET", "/game-caster/api/overview", timeout=8)

    def get_game_systems(self, host_id=None):
        qs = ("?" + url_encode({"host": host_id})) if host_id else ""
        return self.request_json("GET", "/game-caster/api/library/systems" + qs, timeout=18)

    def get_games(self, system=None, q=None, limit=50, offset=0, host_id=None):
        qs = url_encode({"system": system, "q": q, "limit": limit, "offset": offset, "host": host_id})
        return self.request_json("GET", "/game-caster/api/library/games?" + qs, timeout=18)

    def launch_game(self, game, display_id=None, auto_select_host=True):
        return self.request_json(
            "POST",
            "/game-caster/api/cast/launch",
            body={
                "game": game,
                "displayId": display_id or self.node_id,
                "autoSelectHost": bool(auto_select_host),
            },
            timeout=25,
        )

    def stop_game(self, restore_kodi=True):
        return self.request_json("POST", "/game-caster/api/cast/stop", body={"restoreKodi": bool(restore_kodi)}, timeout=15)

    def art_url(self, host_id, rel_path):
        if not host_id or not rel_path:
            return ""
        qs = url_encode({"host": host_id, "path": rel_path})
        return self.build_url("/game-caster/api/art?" + qs)

    # --- Home Hub ---
    def get_home_overview(self):
        return self.request_json("GET", "/home-hub/api/overview", timeout=8)

    def set_room_lights(self, room_id=None, state="ON", brightness=None, color_temp=None):
        body = {"roomId": room_id or self.room_id, "state": state}
        if brightness is not None:
            body["brightness"] = int(brightness)
        if color_temp is not None:
            body["colorTemp"] = int(color_temp)
        return self.request_json("POST", "/home-hub/api/z2m/room-lights", body=body, timeout=10)
