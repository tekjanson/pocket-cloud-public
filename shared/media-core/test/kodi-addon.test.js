"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFile, execFileSync } = require("node:child_process");
const { promisify } = require("node:util");
const execFileAsync = promisify(execFile);
const fs = require("node:fs");
const http = require("node:http");
const os = require("os");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const ADDON_DIR = path.join(REPO_ROOT, "kodi", "plugin.video.pocketcloud");
const APPLY_SCRIPT = path.join(REPO_ROOT, "scripts", "kodi-apply-config.py");

function runPython(code, args = [], env = {}) {
  return execFileSync("python3", ["-c", code, ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

describe("Pocket Cloud Kodi Addon", () => {
  it("has valid addon.xml, settings.xml, PNG assets, and Python 2.7 compatible AST", () => {
    for (const rel of ["addon.xml", "default.py", "icon.png", "fanart.png", "lib/__init__.py", "lib/api.py", "resources/settings.xml"]) {
      assert.ok(fs.existsSync(path.join(ADDON_DIR, rel)), `Missing ${rel}`);
    }
    const iconSig = fs.readFileSync(path.join(ADDON_DIR, "icon.png")).subarray(0, 8);
    const fanartSig = fs.readFileSync(path.join(ADDON_DIR, "fanart.png")).subarray(0, 8);
    assert.deepEqual(iconSig, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.deepEqual(fanartSig, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const defaultSrc = fs.readFileSync(path.join(ADDON_DIR, "default.py"), "utf8");
    const apiSrc = fs.readFileSync(path.join(ADDON_DIR, "lib", "api.py"), "utf8");
    assert.ok(!defaultSrc.includes("unicode_literals"), "default.py must not use unicode_literals (breaks Kodi 18 Py2.7 import codecs)");
    assert.ok(!apiSrc.includes("unicode_literals"), "lib/api.py must not use unicode_literals");
    assert.ok(defaultSrc.includes("from lib.api import"), "default.py must import via from lib.api import");

    const pyCheck = `
import ast, sys, xml.etree.ElementTree as ET
for xml_p in sys.argv[1:3]:
    ET.parse(xml_p)
for py_p in sys.argv[3:]:
    src = open(py_p, "rb").read().decode("utf-8")
    tree = ast.parse(src, filename=py_p)
    for node in ast.walk(tree):
        assert not isinstance(node, ast.JoinedStr), "f-string forbidden in Py2.7: " + py_p
        assert not isinstance(node, ast.AnnAssign), "type annotation forbidden in Py2.7: " + py_p
        assert not isinstance(node, ast.AsyncFunctionDef), "async def forbidden in Py2.7: " + py_p
        if isinstance(node, ast.FunctionDef):
            assert node.returns is None, "return annotation forbidden in Py2.7: " + py_p
            for a in node.args.args:
                assert a.annotation is None, "arg annotation forbidden in Py2.7: " + py_p
print("AST_OK")
`;
    const out = runPython(pyCheck, [
      path.join(ADDON_DIR, "addon.xml"),
      path.join(ADDON_DIR, "resources", "settings.xml"),
      path.join(ADDON_DIR, "default.py"),
      path.join(ADDON_DIR, "lib", "api.py"),
    ]);
    assert.match(out, /AST_OK/);
  });

  it("executes root, discs, streaming, music, games, and home routes against Pocket Cloud HTTP APIs", async () => {
    const calls = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        let body = null;
        try {
          body = bodyText ? JSON.parse(bodyText) : null;
        } catch {}
        calls.push({ method: req.method, url: req.url, body });
        res.writeHead(200, { "Content-Type": "application/json" });
        if (req.url === "/api/status") {
          return res.end(JSON.stringify({ status: "online", version: "1.13.17" }));
        }
        if (req.url === "/disc-caster/api/state") {
          return res.end(
            JSON.stringify({
              ok: true,
              disc: { present: true, kind: "dvd", label: "Rudolph", titles: [{ number: 1, length: "00:53:24", chapters: 1 }] },
              files: [{ rel: "Movies/Example.mkv", isPlayable: true }],
              recentProgress: [],
            })
          );
        }
        if (req.url === "/media-caster/api/overview") {
          return res.end(
            JSON.stringify({
              ok: true,
              displays: [
                { id: "media-box-1", name: "Downstairs TV", kind: "pi" },
                { id: "media-box-2", name: "Upstairs TV", kind: "pi" },
              ],
              services: [
                { id: "netflix", name: "Netflix" },
                { id: "youtube", name: "YouTube" },
              ],
              bookmarks: [],
              player: { running: true, title: "Fireplace 10 Hours (4K) \u{1F525} - YouTube" },
            })
          );
        }
        if (req.url === "/sound-caster/api/presets") {
          return res.end(
            JSON.stringify({
              ok: true,
              presets: [
                { id: "preset:somafm-groove", title: "SomaFM \u00B7 Groove Salad", subtitle: "Ambient", url: "https://ice1.somafm.com/groovesalad-256-mp3", category: "radio" },
                { id: "preset:ytm", title: "YouTube Music Classics", subtitle: "YTM", url: "https://music.youtube.com/playlist?list=PL123", category: "youtube-music" },
              ],
            })
          );
        }
        if (req.url === "/sound-caster/api/library") {
          return res.end(JSON.stringify({ ok: true, tracks: [] }));
        }
        if (req.url === "/sound-caster/api/ytm/resolve") {
          return res.end(
            JSON.stringify({
              ok: true,
              tracks: [{ ytVideoId: "abc123XYZ00", title: "Winter Song", subtitle: "Artist", artworkUrl: "" }],
            })
          );
        }
        if (req.url === "/game-caster/api/overview") {
          return res.end(
            JSON.stringify({
              ok: true,
              history: [],
              discovery: {
                gameHosts: [
                  { nodeId: "gpu-host-1", online: true, sunshine: { running: true } },
                  { nodeId: "game-host-1", online: true, sunshine: { running: false } },
                ],
              },
            })
          );
        }
        if (req.url.startsWith("/game-caster/api/library/systems")) {
          if (req.url.includes("host=gpu-host-1")) {
            return res.end(JSON.stringify({ ok: true, systems: [{ id: "snes", label: "Super Nintendo", count: 97 }] }));
          }
          return res.end(
            JSON.stringify({
              ok: true,
              systems: [
                { id: "snes", label: "Super Nintendo", count: 97 },
                { id: "ps2", label: "PlayStation 2", count: 120 },
              ],
            })
          );
        }
        if (req.url.startsWith("/game-caster/api/library/games")) {
          return res.end(
            JSON.stringify({
              ok: true,
              total: 1,
              games: [
                {
                  id: "snes:smw",
                  title: "Super Mario World",
                  system: "snes",
                  systemLabel: "Super Nintendo",
                  sourceType: "retropie",
                  hostId: "game-host-1",
                  romPath: "/roms/snes/smw.sfc",
                },
              ],
            })
          );
        }
        return res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kodi-mock-"));

    try {
      const mockLib = path.join(tmpDir, "mocks");
      fs.mkdirSync(mockLib, { recursive: true });
      const logFile = path.join(tmpDir, "kodi-events.json");

      fs.writeFileSync(
        path.join(mockLib, "xbmc.py"),
        `import json, os
LOG = os.environ["MOCK_KODI_LOG"]
PLAYLIST_MUSIC = 0
def _rec(ev):
    data = json.load(open(LOG)) if os.path.exists(LOG) else []
    data.append(ev)
    json.dump(data, open(LOG, "w"))
class PlayList(object):
    def __init__(self, kind): self.kind = kind; self.items = []
    def clear(self): self.items = []
    def add(self, url, li=None): self.items.append(url)
class Player(object):
    def play(self, item, li=None):
        urls = item.items if hasattr(item, "items") else [item]
        _rec({"type": "play", "urls": urls})
class Keyboard(object):
    def __init__(self, *a): pass
    def doModal(self): pass
    def isConfirmed(self): return False
    def getText(self): return ""
def executebuiltin(cmd): _rec({"type": "builtin", "cmd": cmd})
`
      );
      fs.writeFileSync(
        path.join(mockLib, "xbmcaddon.py"),
        `import os
class Addon(object):
    def getAddonInfo(self, k):
        if k == "id": return "plugin.video.pocketcloud"
        if k == "path": return os.environ["MOCK_ADDON_DIR"]
        return ""
    def getSetting(self, k):
        return {
            "cluster_url": os.environ["MOCK_PRIMARY_URL"],
            "fallback_url": os.environ["MOCK_FALLBACK_URL"],
            "node_id": "media-box-1",
            "room_id": "sitting_room",
            "other_tv_id": "media-box-2",
        }.get(k, "")
`
      );
      fs.writeFileSync(
        path.join(mockLib, "xbmcgui.py"),
        `NOTIFICATION_INFO = 0
NOTIFICATION_WARNING = 1
NOTIFICATION_ERROR = 2
class ListItem(object):
    def __init__(self, label=""): self.label = label; self.art = {}; self.info = {}
    def setArt(self, a): self.art = a
    def setInfo(self, t, i): self.info = i
class DialogProgress(object):
    def create(self, *a): pass
    def update(self, *a): pass
    def close(self): pass
class Dialog(object):
    def notification(self, *a): pass
    def textviewer(self, *a): pass
    def ok(self, *a): pass
`
      );
      fs.writeFileSync(
        path.join(mockLib, "xbmcplugin.py"),
        `import json, os
LOG = os.environ["MOCK_KODI_LOG"]
def _rec(ev):
    data = json.load(open(LOG)) if os.path.exists(LOG) else []
    data.append(ev)
    json.dump(data, open(LOG, "w"))
def addDirectoryItem(handle, url, listitem, isFolder=False):
    _rec({"type": "dir_item", "label": listitem.label, "url": url, "isFolder": isFolder})
def setContent(handle, content): _rec({"type": "content", "content": content})
def endOfDirectory(handle, succeeded=True, cacheToDisc=False): _rec({"type": "end_dir", "succeeded": succeeded})
`
      );

      const env = {
        PYTHONPATH: mockLib,
        MOCK_KODI_LOG: logFile,
        MOCK_ADDON_DIR: ADDON_DIR,
        MOCK_PRIMARY_URL: `http://127.0.0.1:${port}`,
        MOCK_FALLBACK_URL: `http://127.0.0.1:${port}`,
      };

      const defaultPy = path.join(ADDON_DIR, "default.py");
      const invoke = async (qs) => {
        fs.rmSync(logFile, { force: true });
        await execFileAsync(
          "python3",
          [
            "-c",
            "import sys; p=sys.argv[1]; qs=sys.argv[2]; sys.argv=['plugin://plugin.video.pocketcloud/', '1', qs]; exec(compile(open(p, 'rb').read(), p, 'exec'), {'__name__': '__main__', '__file__': p})",
            defaultPy,
            qs,
          ],
          {
            env: { ...process.env, ...env },
            encoding: "utf8",
          }
        );
        return fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf8")) : [];
      };

      // 1. Root menu
      const rootEv = await invoke("");
      const labels = rootEv.filter((e) => e.type === "dir_item").map((e) => e.label);
      assert.ok(labels.includes("MacBook Discs & Rips"));
      assert.ok(labels.includes("Streaming Services (Netflix, YouTube, Disney+, Max, Prime)"));
      assert.ok(labels.includes("Music, Radio & YouTube Music"));
      assert.ok(labels.includes("Games (Game Caster, RetroPie & PC Stream)"));

      // 2. Discs & Play (plain nodeId, NOT kodi: prefix)
      const discsEv = await invoke("?mode=discs");
      assert.ok(discsEv.some((e) => e.type === "dir_item" && e.label.includes("Rudolph")));
      await invoke("?mode=disc_play&source=disc&resume=auto&title_label=Rudolph");
      assert.ok(calls.some((c) => c.url === "/disc-caster/api/cast" && c.body && c.body.targetId === "media-box-1"));

      // 3. Streaming launch (including non-ASCII YouTube title & wakeCec=false)
      const streamEv = await invoke("?mode=streaming");
      assert.ok(streamEv.some((e) => e.type === "dir_item" && e.label.includes("Cast Current Browser:")));
      assert.ok(streamEv.some((e) => e.type === "dir_item" && e.label === "Open Netflix"));
      await invoke("?mode=stream_launch&service_id=netflix&title=Netflix");
      assert.ok(
        calls.some(
          (c) =>
            c.url === "/media-caster/api/stream/launch" &&
            c.body &&
            c.body.serviceId === "netflix" &&
            c.body.displayId === "media-box-1" &&
            c.body.wakeCec === false
        )
      );

      // 4. Music YTM playlist & ?content_type=audio
      const musicEv = await invoke("?mode=music");
      assert.ok(musicEv.some((e) => e.type === "dir_item" && e.label.includes("SomaFM")));
      const audioCtEv = await invoke("?content_type=audio");
      assert.ok(audioCtEv.some((e) => e.type === "dir_item" && e.label.includes("SomaFM")));
      const ytmPlayEv = await invoke("?mode=music_ytm_preset&url=" + encodeURIComponent("https://music.youtube.com/playlist?list=PL123") + "&title=YTM");
      assert.ok(ytmPlayEv.some((e) => e.type === "play" && e.urls[0] === `http://127.0.0.1:${port}/sound-caster/stream/ytm/abc123XYZ00`));

      // 5. Games browse (prefers sunshine.running=true host gpu-host-1), ?content_type=game & launch
      const gameCtEv = await invoke("?content_type=game");
      assert.ok(gameCtEv.some((e) => e.type === "dir_item" && e.label.includes("Super Nintendo") && e.label.includes("[gpu-host-1]")));
      assert.ok(!gameCtEv.some((e) => e.type === "dir_item" && e.label.includes("PlayStation 2")));
      const sysEv = await invoke("?mode=games_system&system=snes&host_id=gpu-host-1&offset=0");
      const gameItem = sysEv.find((e) => e.type === "dir_item" && e.label.includes("Super Mario World"));
      assert.ok(gameItem);
      await invoke(gameItem.url.slice(gameItem.url.indexOf("?")));
      assert.ok(calls.some((c) => c.url === "/game-caster/api/cast/launch" && c.body && c.body.displayId === "media-box-1" && c.body.autoSelectHost === true));

      // 6. Room lights
      await invoke("?mode=home_lights&room_id=sitting_room&state=ON&brightness=38&color_temp=450");
      assert.ok(calls.some((c) => c.url === "/home-hub/api/z2m/room-lights" && c.body && c.body.roomId === "sitting_room" && c.body.brightness === 38));
    } finally {
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("kodi-apply-config.py patches guisettings.xml, sources.xml, favourites.xml, and Addons27.db cleanly", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kodi-cfg-"));
    try {
      const userdata = path.join(tmpDir, "userdata");
      const dbDir = path.join(userdata, "Database");
      fs.mkdirSync(dbDir, { recursive: true });

      fs.writeFileSync(
        path.join(userdata, "guisettings.xml"),
        `<settings version="2">
  <setting id="services.webserver" default="true">false</setting>
  <setting id="services.webserverport" default="true">8080</setting>
  <setting id="services.devicename" default="true">Kodi</setting>
</settings>\n`
      );
      fs.writeFileSync(
        path.join(userdata, "sources.xml"),
        `<sources>
  <video>
    <default pathversion="1"></default>
    <source><name>ExistingNAS</name><path pathversion="1">nfs://192.0.2.10/movies</path><allowsharing>true</allowsharing></source>
  </video>
</sources>\n`
      );

      runPython(
        `import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("CREATE TABLE installed (id INTEGER PRIMARY KEY, addonID TEXT UNIQUE, enabled BOOLEAN, installDate TEXT, lastUpdated TEXT, lastUsed TEXT, origin TEXT NOT NULL DEFAULT '')")
conn.execute("INSERT INTO installed (addonID, enabled, installDate, lastUpdated, lastUsed, origin) VALUES ('inputstream.adaptive', 0, '', '', '', '')")
conn.commit()
conn.close()
`,
        [path.join(dbDir, "Addons27.db")]
      );

      execFileSync(
        "python3",
        [
          APPLY_SCRIPT,
          "--kodi-dir",
          tmpDir,
          "--node-id",
          "media-box-1",
          "--device-name",
          "Downstairs TV (Pocket Cloud)",
          "--room-id",
          "sitting_room",
          "--other-tv-id",
          "media-box-2",
          "--web-port",
          "8081",
        ],
        { encoding: "utf8" }
      );

      const verifyOut = runPython(
        `import json, os, sqlite3, sys, xml.etree.ElementTree as ET
ud = sys.argv[1]
gs = ET.parse(os.path.join(ud, "guisettings.xml")).getroot()
settings = {e.get("id"): (e.text, e.attrib) for e in gs.findall("setting")}
assert settings["services.webserver"][0] == "true"
assert "default" not in settings["services.webserver"][1]
assert settings["services.webserverport"][0] == "8081"
assert settings["services.devicename"][0] == "Downstairs TV (Pocket Cloud)"
assert settings["services.airplay"][0] == "true"
assert settings["services.upnprenderer"][0] == "true"
assert settings["addons.unknownsources"][0] == "true"

favs = ET.parse(os.path.join(ud, "favourites.xml")).getroot().findall("favourite")
assert len(favs) == 6

srcs = ET.parse(os.path.join(ud, "sources.xml")).getroot()
vid_paths = [p.text for p in srcs.findall("./video/source/path")]
assert "nfs://192.0.2.10/movies" in vid_paths
assert "plugin://plugin.video.pocketcloud/" in vid_paths

adv = ET.parse(os.path.join(ud, "advancedsettings.xml")).getroot()
assert adv.find("./cache/memorysize").text == "52428800"

addon_cfg = {e.get("id"): e.text for e in ET.parse(os.path.join(ud, "addon_data/plugin.video.pocketcloud/settings.xml")).getroot().findall("setting")}
assert addon_cfg["node_id"] == "media-box-1"
assert addon_cfg["other_tv_id"] == "media-box-2"

conn = sqlite3.connect(os.path.join(ud, "Database/Addons27.db"))
rows = dict(conn.execute("SELECT addonID, enabled FROM installed").fetchall())
assert rows["plugin.video.pocketcloud"] == 1
assert rows["inputstream.adaptive"] == 1
conn.close()
print("CFG_OK")
`,
        [userdata]
      );
      assert.match(verifyOut, /CFG_OK/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("pocket-moonlight.sh pre-probes Sunshine, falls back to reachable IP, and restores Kodi on exit", async () => {
    const net = require("node:net");
    const srv = net.createServer((sock) => sock.end());
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = srv.address().port;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ml-wrap-"));
    const scriptPath = path.join(REPO_ROOT, "scripts", "pocket-moonlight.sh");

    try {
      // 1. Unreachable host fails fast without running moonlight/kodi
      let failedUnreach = false;
      try {
        execFileSync("bash", [scriptPath, "--probe-only", "Desktop", "127.0.0.1"], {
          env: { ...process.env, POCKET_MOONLIGHT_PORT: "1" },
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch {
        failedUnreach = true;
      }
      assert.ok(failedUnreach);

      // 2. Falls back from dead IP to reachable IP (127.0.0.1) in --probe-only
      const probeOut = execFileSync("bash", [scriptPath, "--probe-only", "Desktop", "192.0.2.254", "127.0.0.1"], {
        env: { ...process.env, POCKET_MOONLIGHT_PORT: String(port) },
        encoding: "utf8",
      });
      assert.match(probeOut, /SUNSHINE_OK 127\.0\.0\.1/);

      // 3. Supervised launch runs mock moonlight with 127.0.0.1 and restores mock kodi after exit
      const mockMl = path.join(tmpDir, "moonlight-qt");
      const mockKodi = path.join(tmpDir, "kodi-standalone");
      const mlLog = path.join(tmpDir, "ml-args.txt");
      const kodiLog = path.join(tmpDir, "kodi-restored.txt");

      fs.writeFileSync(mockMl, `#!/usr/bin/env bash\necho "$@" > "${mlLog}"\nsleep 3\n`);
      fs.writeFileSync(mockKodi, `#!/usr/bin/env bash\necho "RESTORED" > "${kodiLog}"\n`);
      fs.chmodSync(mockMl, 0o755);
      fs.chmodSync(mockKodi, 0o755);

      const startOut = execFileSync(
        "bash",
        [scriptPath, "--no-cec", "--bin", mockMl, "Desktop", "192.0.2.254", "127.0.0.1"],
        {
          env: {
            ...process.env,
            POCKET_MOONLIGHT_PORT: String(port),
            POCKET_MOONLIGHT_KODI_BIN: mockKodi,
            POCKET_MOONLIGHT_SESSION_FILE: path.join(tmpDir, "sess"),
            POCKET_MOONLIGHT_NO_RESTORE_FILE: path.join(tmpDir, "no-restore"),
            POCKET_MOONLIGHT_LOG_FILE: path.join(tmpDir, "ml.log"),
          },
          encoding: "utf8",
        }
      );
      assert.match(startOut, /MOONLIGHT_STARTED host=127\.0\.0\.1 app=Desktop/);
      assert.match(fs.readFileSync(mlLog, "utf8"), /stream 127\.0\.0\.1 Desktop/);

      // Wait up to 3s for mock moonlight to finish and supervisor to invoke mock kodi-standalone
      const deadline = Date.now() + 3500;
      while (!fs.existsSync(kodiLog) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(fs.existsSync(kodiLog), "Supervisor should restore kodi-standalone when moonlight exits");
      assert.match(fs.readFileSync(kodiLog, "utf8"), /RESTORED/);
    } finally {
      srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
