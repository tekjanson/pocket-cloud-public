"use strict";

const fs = require("fs");
const path = require("path");
const http = require("http");
const { loadSiteConfig } = require("../../shared/app-kit/site-config");
const {
  REPO_ROOT,
  getClusterConfig,
  loadInventory,
  resolveSshTarget,
  runSshCommand,
} = require("./cluster");

const UDP_PORT = 47821;
const HTTP_PORT = 47822;

function getGamepadDeviceName(siteCfg) {
  return (siteCfg && siteCfg.gamepadDeviceName) || process.env.GAMEPAD_DEVICE_NAME || "Stadia-Controller";
}

function buildRetroArchCfg(deviceName) {
  const dev = String(deviceName || "Stadia-Controller").replace(/"/g, "");
  return `input_device = "${dev}"
input_driver = "udev"
input_enable_hotkey_btn = "8"
input_r3_btn = "10"
input_r_y_minus_axis = "-3"
input_l_btn = "4"
input_load_state_btn = "4"
input_r_y_plus_axis = "+3"
input_up_btn = "h0up"
input_left_btn = "h0left"
input_state_slot_decrease_btn = "h0left"
input_select_btn = "6"
input_r_x_minus_axis = "-2"
input_l_y_plus_axis = "+1"
input_l_x_plus_axis = "+0"
input_right_btn = "h0right"
input_state_slot_increase_btn = "h0right"
input_r2_btn = "13"
input_l2_btn = "14"
input_l_x_minus_axis = "-0"
input_r_x_plus_axis = "+2"
input_l3_btn = "9"
input_r_btn = "5"
input_save_state_btn = "5"
input_l_y_minus_axis = "-1"
input_y_btn = "2"
input_x_btn = "3"
input_menu_toggle_btn = "3"
input_down_btn = "h0down"
input_start_btn = "7"
input_exit_emulator_btn = "7"
input_b_btn = "0"
input_reset_btn = "0"
input_a_btn = "1"
`;
}

function buildEsInputBlock(deviceName) {
  const dev = String(deviceName || "Stadia-Controller").replace(/"/g, "");
  return `  <inputConfig type="joystick" deviceName="${dev}" deviceGUID="05000000d11800000094000000010000">
    <input name="rightanalogup" type="axis" id="3" value="-1"/>
    <input name="pageup" type="button" id="4" value="1"/>
    <input name="rightanalogdown" type="axis" id="3" value="1"/>
    <input name="up" type="hat" id="0" value="1"/>
    <input name="left" type="hat" id="0" value="8"/>
    <input name="select" type="button" id="6" value="1"/>
    <input name="rightanalogleft" type="axis" id="2" value="-1"/>
    <input name="leftanalogdown" type="axis" id="1" value="1"/>
    <input name="leftanalogright" type="axis" id="0" value="1"/>
    <input name="right" type="hat" id="0" value="2"/>
    <input name="leftanalogleft" type="axis" id="0" value="-1"/>
    <input name="rightanalogright" type="axis" id="2" value="1"/>
    <input name="pagedown" type="button" id="5" value="1"/>
    <input name="leftanalogup" type="axis" id="1" value="-1"/>
    <input name="y" type="button" id="3" value="1"/>
    <input name="x" type="button" id="2" value="1"/>
    <input name="down" type="hat" id="0" value="4"/>
    <input name="start" type="button" id="7" value="1"/>
    <input name="b" type="button" id="1" value="1"/>
    <input name="a" type="button" id="0" value="1"/>
  </inputConfig>`;
}

function getTargetMetaMap() {
  const site = loadSiteConfig();
  return (site && site.gamepadTargets && typeof site.gamepadTargets === "object") ? site.gamepadTargets : {};
}

function isGamepadNode(node) {
  if (!node || node.platform !== "linux") return false;
  const metaMap = getTargetMetaMap();
  if (metaMap[node.id]) return true;
  const caps = Array.isArray(node.capabilities) ? node.capabilities : [];
  const roles = Array.isArray(node.roles) ? node.roles : [];
  return caps.includes("gamepad") || caps.includes("retropie") || caps.includes("moonlight") || roles.includes("steam") || roles.includes("tv");
}

function listGamepadTargets() {
  const inv = loadInventory();
  const metaMap = getTargetMetaMap();
  const nodes = (inv.nodes || []).filter(isGamepadNode);
  return nodes
    .map((n) => {
      const meta = metaMap[n.id] || {};
      const caps = Array.isArray(n.capabilities) ? n.capabilities : [];
      const roles = Array.isArray(n.roles) ? n.roles : [];
      const sunshineHost = typeof meta.sunshineHost === "boolean"
        ? meta.sunshineHost
        : (caps.includes("sunshine") || roles.includes("steam") || roles.includes("gaming"));
      return {
        id: n.id,
        label: meta.label || n.id,
        roomId: meta.roomId || null,
        ip: n.lanIp || n.tailscaleIp || n.mdnsHost,
        lanIp: n.lanIp || null,
        tailscaleIp: n.tailscaleIp || null,
        udpPort: UDP_PORT,
        httpPort: HTTP_PORT,
        sunshineHost: Boolean(meta.sunshineHost),
        sortRank: meta.sortRank !== undefined ? meta.sortRank : 10,
      };
    })
    .sort((a, b) => a.sortRank - b.sortRank);
}

function httpGamepadJson(ip, httpPort, reqPath, method = "GET", body = null, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const { clusterToken } = getClusterConfig();
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {};
    if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        hostname: ip,
        port: httpPort || HTTP_PORT,
        path: reqPath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { raw: text };
          }
          resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, data: parsed });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Timeout after ${timeoutMs}ms`)));
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function getGamepadStatus() {
  const targets = listGamepadTargets();
  const nodes = await Promise.all(
    targets.map(async (t) => {
      try {
        const res = await httpGamepadJson(t.ip, t.httpPort, "/status", "GET", null, 3000);
        return {
          ...t,
          online: res.ok,
          status: res.data,
        };
      } catch (err) {
        return {
          ...t,
          online: false,
          error: err.message,
          status: null,
        };
      }
    })
  );

  const onlineNodes = nodes.filter((n) => n.online && n.status);
  const receiverNode = onlineNodes.find((n) => n.status.receiver && n.status.receiver.connected) || null;
  const activeTargetId =
    (receiverNode && receiverNode.status.activeTargetId) ||
    (onlineNodes[0] && onlineNodes[0].status.activeTargetId) ||
    (targets[0] && targets[0].id) ||
    null;
  const routingMode =
    (receiverNode && receiverNode.status.routingMode) ||
    (onlineNodes[0] && onlineNodes[0].status.routingMode) ||
    "auto";
  const pairedNodes = onlineNodes
    .filter((n) => n.status.receiver && Array.isArray(n.status.receiver.btPairedStadia) && n.status.receiver.btPairedStadia.length)
    .map((n) => ({
      nodeId: n.id,
      devices: n.status.receiver.btPairedStadia,
    }));

  return {
    ok: true,
    activeTargetId,
    routingMode,
    connectedReceiver: receiverNode
      ? {
          nodeId: receiverNode.id,
          deviceName: receiverNode.status.receiver.deviceName,
          devicePath: receiverNode.status.receiver.devicePath,
        }
      : null,
    pairedNodes,
    targets,
    nodes,
  };
}

async function routeGamepad(targetId, { actor = "cli" } = {}) {
  const targets = listGamepadTargets();
  const target = targets.find((t) => t.id === targetId);
  if (!target) {
    throw new Error(`Unknown gamepad target '${targetId}'. Valid targets: ${targets.map((t) => t.id).join(", ")}`);
  }
  const results = await Promise.all(
    targets.map(async (t) => {
      try {
        const res = await httpGamepadJson(t.ip, t.httpPort, "/route", "POST", { targetId, actor, propagate: true }, 3500);
        return { nodeId: t.id, ok: res.ok, error: res.ok ? null : res.data && res.data.error };
      } catch (err) {
        return { nodeId: t.id, ok: false, error: err.message };
      }
    })
  );
  if (!results.some((r) => r.ok)) {
    throw new Error(`No gamepad nodes accepted route to '${targetId}': ${JSON.stringify(results)}`);
  }
  const status = await getGamepadStatus();
  return { ...status, routedTo: targetId, results };
}

async function setGamepadMode(mode, { actor = "cli" } = {}) {
  const normalized = String(mode || "").trim().toLowerCase();
  if (normalized !== "auto" && normalized !== "manual") {
    throw new Error(`Invalid gamepad mode '${mode}'. Must be 'auto' or 'manual'.`);
  }
  const targets = listGamepadTargets();
  const results = await Promise.all(
    targets.map(async (t) => {
      try {
        const res = await httpGamepadJson(t.ip, t.httpPort, "/mode", "POST", { mode: normalized, actor, propagate: true }, 3500);
        return { nodeId: t.id, ok: res.ok, error: res.ok ? null : res.data && res.data.error };
      } catch (err) {
        return { nodeId: t.id, ok: false, error: err.message };
      }
    })
  );
  if (!results.some((r) => r.ok)) {
    throw new Error(`No gamepad nodes accepted mode '${normalized}': ${JSON.stringify(results)}`);
  }
  const status = await getGamepadStatus();
  return { ...status, routingMode: normalized, results };
}

async function pairGamepad(nodeId = null, { timeoutSec = 30, mac = null } = {}) {
  const targets = listGamepadTargets();
  const site = loadSiteConfig();
  const wantedId = nodeId || (site.nodes && site.nodes.gameHost) || (targets[0] && targets[0].id);
  const node = targets.find((t) => t.id === wantedId);
  if (!node) {
    throw new Error(`Unknown gamepad node '${wantedId}'. Valid nodes: ${targets.map((t) => t.id).join(", ")}`);
  }
  const payload = { timeoutSec };
  if (mac) payload.mac = String(mac).trim();
  const res = await httpGamepadJson(node.ip, node.httpPort, "/bt/pair", "POST", payload, 5000);
  if (!res.ok) {
    throw new Error((res.data && res.data.error) || `Pairing trigger failed (${res.status})`);
  }
  return {
    ok: true,
    nodeId: node.id,
    instructions: "Put your Bluetooth controller in pairing mode (8BitDo: hold Pair 3s; Stadia: hold Y + Stadia 2s).",
    pairing: res.data.pairing || res.data,
  };
}

async function testGamepad(targetId = null, { fromNodeId = null, holdSec = 1.2 } = {}) {
  const targets = listGamepadTargets();
  const statusBefore = await getGamepadStatus();
  const site = loadSiteConfig();
  const effectiveTarget = targetId || statusBefore.activeTargetId || (site.nodes && site.nodes.gameHost) || (targets[0] && targets[0].id);
  const targetEntry = targets.find((t) => t.id === effectiveTarget);
  if (!targetEntry) {
    throw new Error(`Unknown target '${effectiveTarget}'`);
  }
  const preferredSenderId = (site.nodes && site.nodes.tvDownstairs) || "";
  const sender =
    (fromNodeId && targets.find((t) => t.id === fromNodeId)) ||
    (preferredSenderId && targets.find((t) => t.id === preferredSenderId && t.id !== effectiveTarget)) ||
    targets.find((t) => t.id !== effectiveTarget) ||
    targetEntry;

  const res = await httpGamepadJson(sender.ip, sender.httpPort, "/test", "POST", { targetId: effectiveTarget, holdSec }, 10000);
  return {
    ok: Boolean(res.ok && res.data && res.data.ok),
    senderNodeId: sender.id,
    targetId: effectiveTarget,
    result: res.data,
  };
}

async function deployGamepad({ nodeIds = null } = {}) {
  const inv = loadInventory();
  const allTargets = listGamepadTargets();
  const selected = nodeIds && nodeIds.length
    ? allTargets.filter((t) => nodeIds.includes(t.id))
    : allTargets;
  if (!selected.length) {
    throw new Error("No matching gamepad Linux targets found in inventory");
  }

  const daemonSrc = fs.readFileSync(path.join(REPO_ROOT, "gamepad", "pocket-gamepad.py"), "utf8");
  const targetsJson = JSON.stringify(
    allTargets.map((t) => ({
      id: t.id,
      label: t.label,
      roomId: t.roomId,
      ip: t.ip,
      udpPort: t.udpPort,
      httpPort: t.httpPort,
      sunshineHost: t.sunshineHost,
    })),
    null,
    2
  );

  const siteCfg = loadSiteConfig();
  const { host: mqttHost, fallbackHost: mqttFallbackHost, port: mqttPort } = (() => {
    const ep = (siteCfg && siteCfg.endpoints) || {};
    try {
      const m = getClusterConfig();
      return {
        host: m.mqttHost || ep.mqttHost || "127.0.0.1",
        fallbackHost: m.mqttFallbackHost || ep.mqttFallbackHost || "",
        port: 1883,
      };
    } catch {
      return { host: ep.mqttHost || "127.0.0.1", fallbackHost: ep.mqttFallbackHost || "", port: 1883 };
    }
  })();

  const deployed = [];
  for (const t of selected) {
    const node = (inv.nodes || []).find((n) => n.id === t.id);
    const caps = Array.isArray(node && node.capabilities) ? node.capabilities : [];
    const roles = Array.isArray(node && node.roles) ? node.roles : [];
    const ssh = await resolveSshTarget(node);

    const payload = Buffer.from(
      JSON.stringify({
        nodeId: t.id,
        daemonPy: daemonSrc,
        targetsJson,
        mqttHost,
        mqttFallbackHost,
        mqttPort,
        configureRetropie: caps.includes("retropie") || roles.includes("retropie") || t.id === (siteCfg.nodes && siteCfg.nodes.gameHost),
        isDockerGamepad: caps.includes("steam-headless") || roles.includes("steam") || t.id === (siteCfg.nodes && siteCfg.nodes.server),
        gamepadDevName: getGamepadDeviceName(siteCfg),
        stadiaRetroArchCfg: buildRetroArchCfg(getGamepadDeviceName(siteCfg)),
        stadiaEsInputBlock: buildEsInputBlock(getGamepadDeviceName(siteCfg)),
      }),
      "utf8"
    );

    const remoteScript = `python3 -c '
import json, os, subprocess, sys
data = json.load(sys.stdin)
home = os.path.expanduser("~")
app_dir = os.path.join(home, "apps", "pocket-gamepad")
cluster_dir = os.path.join(home, ".cluster")
unit_dir = os.path.join(home, ".config", "systemd", "user")
os.makedirs(app_dir, exist_ok=True)
os.makedirs(cluster_dir, exist_ok=True)
os.makedirs(unit_dir, exist_ok=True)

py_path = os.path.join(app_dir, "pocket-gamepad.py")
with open(py_path, "w") as f:
    f.write(data["daemonPy"])
os.chmod(py_path, 0o755)

with open(os.path.join(cluster_dir, "gamepad-targets.json"), "w") as f:
    f.write(data["targetsJson"] + "\\n")

ra_dir = "/opt/retropie/configs/all/retroarch/autoconfig"
dev_name = data.get("gamepadDevName") or "Stadia-Controller"
if os.path.isdir(ra_dir):
    with open(os.path.join(ra_dir, f"{dev_name}.cfg"), "w") as f:
        f.write(data["stadiaRetroArchCfg"])

steam_ra_dir = os.path.join(home, "steam-headless", "home", ".config", "retroarch", "autoconfig")
if os.path.isdir(os.path.join(home, "steam-headless", "home")):
    os.makedirs(steam_ra_dir, exist_ok=True)
    with open(os.path.join(steam_ra_dir, f"{dev_name}.cfg"), "w") as f:
        f.write(data["stadiaRetroArchCfg"])

if data.get("configureRetropie"):
    es_path = "/opt/retropie/configs/all/emulationstation/es_input.cfg"
    if os.path.isfile(es_path):
        with open(es_path, "r") as f:
            es_txt = f.read()
        if dev_name not in es_txt and "</inputList>" in es_txt:
            with open(es_path + ".bak", "w") as f:
                f.write(es_txt)
            updated = es_txt.replace("</inputList>", data["stadiaEsInputBlock"] + "\\n</inputList>")
            with open(es_path, "w") as f:
                f.write(updated)

if data.get("isDockerGamepad"):
    cname = "pocket-gamepad-" + data["nodeId"]
    chk = subprocess.call(["docker", "inspect", cname], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if chk == 0:
        subprocess.check_call(["docker", "restart", cname])
else:
    unit_path = os.path.join(unit_dir, "pocket-gamepad.service")
    unit_body = """[Unit]
Description=Pocket Cloud Gamepad Router (%s)
After=network-online.target bluetooth.target

[Service]
Type=simple
Environment=NODE_ID=%s
Environment=MQTT_HOST=%s
Environment=MQTT_FALLBACK_HOST=%s
Environment=MQTT_PORT=%s
ExecStart=/usr/bin/python3 %s
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
""" % (data["nodeId"], data["nodeId"], data["mqttHost"], data["mqttFallbackHost"], data["mqttPort"], py_path)

    with open(unit_path, "w") as f:
        f.write(unit_body)

    uid = os.getuid()
    env = dict(os.environ)
    env["XDG_RUNTIME_DIR"] = "/run/user/%d" % uid
    subprocess.check_call(["systemctl", "--user", "daemon-reload"], env=env)
    subprocess.check_call(["systemctl", "--user", "enable", "pocket-gamepad.service"], env=env)
    subprocess.check_call(["systemctl", "--user", "restart", "pocket-gamepad.service"], env=env)

# Disable Wi-Fi power saving on wlan0 if present for low-latency UDP & Moonlight/Sunshine streaming
import shutil
iw_bin = shutil.which("iw") or ("/sbin/iw" if os.path.exists("/sbin/iw") else ("/usr/sbin/iw" if os.path.exists("/usr/sbin/iw") else None))
if iw_bin and os.path.exists("/sys/class/net/wlan0"):
    try:
        subprocess.call(["sudo", "-n", iw_bin, "dev", "wlan0", "set", "power_save", "off"])
        rule_txt = "ACTION==\\"add\\", SUBSYSTEM==\\"net\\", KERNEL==\\"wlan*\\", RUN+=\\"%s dev $name set power_save off\\"\\n" % iw_bin
        p = subprocess.Popen(["sudo", "-n", "tee", "/etc/udev/rules.d/70-pocket-wifi-powersave.rules"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL)
        p.communicate(rule_txt.encode("utf-8"))
    except Exception:
        pass

print("DEPLOYED_OK " + data["nodeId"])
'`;

    const res = await runSshCommand(ssh, remoteScript, payload, 60000);
    deployed.push({
      nodeId: t.id,
      ok: res.ok && res.stdout.includes("DEPLOYED_OK"),
      stdout: res.stdout.trim(),
      stderr: res.stderr.trim(),
    });
  }

  // Wait briefly for services to bind sockets
  await new Promise((r) => setTimeout(r, 1200));
  const status = await getGamepadStatus();
  return {
    ok: deployed.every((d) => d.ok),
    deployed,
    status,
  };
}

module.exports = {
  UDP_PORT,
  HTTP_PORT,
  listGamepadTargets,
  getGamepadStatus,
  routeGamepad,
  setGamepadMode,
  pairGamepad,
  testGamepad,
  deployGamepad,
};
