#!/usr/bin/env node
"use strict";

const dgram = require("dgram");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");

const proto = require("./tuya-protocol");
const { MqttLiteClient } = require("./mqtt-lite");

const HOME = os.homedir();
const CLUSTER_DIR = path.join(HOME, ".cluster");
const CONFIG_FILE = process.env.TUYA_LIGHTS_CONFIG || path.join(CLUSTER_DIR, "tuya-lights.json");
const SITE_CONFIG_FILE = path.join(CLUSTER_DIR, "site-config.json");

const NODE_ID = (process.env.NODE_ID || "").trim() || os.hostname();
const HTTP_PORT = parseInt(process.env.TUYA_LIGHTS_HTTP_PORT || "47826", 10) || 47826;
const MQTT_PORT = parseInt(process.env.MQTT_PORT || "1883", 10) || 1883;
const UDP_DISCOVERY_PORT = parseInt(process.env.TUYA_UDP_PORT || "6667", 10) || 6667;
const TUYA_TCP_PORT = 6668;

const DEFAULT_DEVICE = {
  id: "star-projector",
  name: "The Universe (Star Projector)",
  roomId: "sitting_room",
  gwId: process.env.TUYA_GW_ID || "",
  productKey: process.env.TUYA_PRODUCT_KEY || "",
  modelId: "SK20 Smart Star Projector",
  ip: process.env.TUYA_DEVICE_IP || "127.0.0.1",
  version: "3.3",
  localKey: "",
  dpSchema: "modern",
};

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  process.stdout.write(`[tuya-lights ${ts}] ${msg}\n`);
}

function loadSiteEndpoints() {
  try {
    if (fs.existsSync(SITE_CONFIG_FILE)) {
      const data = JSON.parse(fs.readFileSync(SITE_CONFIG_FILE, "utf8"));
      if (data && typeof data === "object" && data.endpoints && typeof data.endpoints === "object") {
        return data.endpoints;
      }
    }
  } catch {}
  return {};
}

function buildMqttHosts() {
  const ep = loadSiteEndpoints();
  const candidates = [
    process.env.MQTT_HOST,
    process.env.MQTT_FALLBACK_HOST,
    ep.upstreamIp,
    ep.mqttPrimaryHost,
    ep.mqttFallbackHost,
    "127.0.0.1",
  ];
  const out = [];
  for (const h of candidates) {
    const clean = String(h || "").trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function normalizeDeviceCfg(raw) {
  const d = raw && typeof raw === "object" ? raw : {};
  return {
    id: String(d.id || DEFAULT_DEVICE.id).trim(),
    name: String(d.name || DEFAULT_DEVICE.name).trim(),
    roomId: String(d.roomId || DEFAULT_DEVICE.roomId).trim(),
    gwId: String(d.gwId || DEFAULT_DEVICE.gwId).trim(),
    productKey: String(d.productKey || DEFAULT_DEVICE.productKey).trim(),
    modelId: String(d.modelId || DEFAULT_DEVICE.modelId).trim(),
    ip: String(d.ip || DEFAULT_DEVICE.ip).trim(),
    version: String(d.version || DEFAULT_DEVICE.version).trim(),
    localKey: String(d.localKey || "").trim(),
    dpSchema: d.dpSchema === "legacy" ? "legacy" : "modern",
  };
}

function loadDevicesConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
      const rawList = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.devices) ? parsed.devices : []);
      const cleaned = rawList.filter((d) => d && (d.gwId || d.id)).map(normalizeDeviceCfg);
      if (cleaned.length) return cleaned;
    }
  } catch (err) {
    log(`Warning: failed to read ${CONFIG_FILE}: ${err.message}`);
  }
  return [normalizeDeviceCfg(DEFAULT_DEVICE)];
}

function saveDevicesConfig(devices) {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  const payload = {
    updatedAt: new Date().toISOString(),
    devices: devices.map((d) => ({
      id: d.id,
      name: d.name,
      roomId: d.roomId,
      gwId: d.gwId,
      productKey: d.productKey,
      modelId: d.modelId,
      ip: d.ip,
      version: d.version,
      localKey: d.localKey,
      dpSchema: d.dpSchema,
    })),
  };
  const tmp = `${CONFIG_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
  try {
    fs.chmodSync(CONFIG_FILE, 0o600);
  } catch {}
}

class TuyaDeviceController {
  constructor(cfg, onStateChange) {
    this.cfg = normalizeDeviceCfg(cfg);
    this.id = this.cfg.id;
    this.name = this.cfg.name;
    this.roomId = this.cfg.roomId;
    this.gwId = this.cfg.gwId;
    this.productKey = this.cfg.productKey;
    this.modelId = this.cfg.modelId;
    this.ip = this.cfg.ip;
    this.version = this.cfg.version;
    this.localKey = this.cfg.localKey;
    this.dpSchema = this.cfg.dpSchema;
    this.onStateChange = onStateChange;

    this.tuyaConnected = false;
    this.lastBeaconAt = null;
    this.lastCmdAt = null;
    this.lastDpAt = null;
    this.lastError = null;
    this.lastDps = {};

    this.state = {
      power: false,
      brightnessPct: 85,
      brightness: 217,
      color: { r: 80, g: 140, b: 255 },
      effect: "christmas_twinkle",
      laser: true,
      nebula: true,
      laserBrightness: 65,
      rotationSpeed: 40,
      workMode: "colour",
    };

    this._seq = 1;
    this._socket = null;
    this._rxBuf = Buffer.alloc(0);
    this._stopped = false;
    this._reconnectTimer = null;
    this._heartbeatTimer = null;
    this._reconnectDelayMs = 2000;
    this._pendingProbeResolve = null;
  }

  hasValidLocalKey() {
    return Buffer.from(String(this.localKey || ""), "latin1").length === 16;
  }

  _nextSeq() {
    this._seq = (this._seq % 0x7ffffff0) + 1;
    return this._seq;
  }

  getStatePayload() {
    const needsLocalKey = !this.hasValidLocalKey();
    const online = !needsLocalKey && this.tuyaConnected;
    const statusDetail = needsLocalKey
      ? "Awaiting 16-char Tuya local_key"
      : (this.tuyaConnected ? "Connected (Tuya v3.3 LAN)" : (this.lastError || "Connecting to Tuya LAN..."));
    return {
      id: this.id,
      name: this.name,
      roomId: this.roomId,
      gwId: this.gwId,
      productKey: this.productKey,
      modelId: this.modelId,
      ip: this.ip,
      version: this.version,
      dpSchema: this.dpSchema,
      host: NODE_ID,
      state: this.state.power ? "ON" : "OFF",
      online,
      availability: "online",
      tuyaConnected: this.tuyaConnected,
      needsLocalKey,
      statusDetail,
      brightness: this.state.brightness,
      brightnessPct: this.state.brightnessPct,
      color: this.state.color,
      effect: this.state.effect,
      effectList: proto.EFFECT_LIST,
      laser: this.state.laser,
      nebula: this.state.nebula,
      laserBrightness: this.state.laserBrightness,
      rotationSpeed: this.state.rotationSpeed,
      lastBeaconAt: this.lastBeaconAt,
      lastDpAt: this.lastDpAt,
      lastCmdAt: this.lastCmdAt,
      lastError: this.lastError,
      updatedAt: new Date().toISOString(),
    };
  }

  updateFromBeacon(info) {
    if (!info || typeof info !== "object") return;
    this.lastBeaconAt = new Date().toISOString();
    const prevIp = this.ip;
    if (info.ip && String(info.ip).trim()) this.ip = String(info.ip).trim();
    if (info.productKey) this.productKey = String(info.productKey).trim();
    if (info.version) this.version = String(info.version).trim();
    this.cfg.ip = this.ip;
    this.cfg.productKey = this.productKey;
    this.cfg.version = this.version;

    if (this.ip && prevIp !== this.ip) {
      log(`${this.id} UDP beacon updated IP ${prevIp} -> ${this.ip}`);
      if (this.hasValidLocalKey() && !this._stopped) {
        this._disconnectSocket();
        this._connect();
      }
      this.onStateChange(this.id);
    }
  }

  setLocalKey(newKey) {
    const clean = String(newKey || "").trim();
    if (Buffer.from(clean, "latin1").length !== 16) {
      throw new Error("Tuya localKey must be exactly 16 characters");
    }
    this.localKey = clean;
    this.cfg.localKey = clean;
    this.lastError = null;
    this._reconnectDelayMs = 1500;
    this._disconnectSocket();
    if (!this._stopped) {
      this._connect();
    }
    this.onStateChange(this.id);
  }

  start() {
    this._stopped = false;
    if (this.hasValidLocalKey()) {
      this._connect();
    } else {
      log(`${this.id} starting in awaiting_local_key mode (UDP tracking ${this.gwId} @ ${this.ip})`);
    }
  }

  stop() {
    this._stopped = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._disconnectSocket();
  }

  _clearHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _disconnectSocket() {
    this._clearHeartbeat();
    this.tuyaConnected = false;
    if (this._socket) {
      try {
        this._socket.destroy();
      } catch {}
      this._socket = null;
    }
    this._rxBuf = Buffer.alloc(0);
  }

  _scheduleReconnect() {
    if (this._stopped || !this.hasValidLocalKey() || this._reconnectTimer) return;
    const delay = this._reconnectDelayMs;
    this._reconnectDelayMs = Math.min(30000, Math.round(this._reconnectDelayMs * 1.5));
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connect();
    }, delay);
  }

  _sendFrame(cmd, payloadObj) {
    if (!this._socket || this._socket.destroyed) {
      throw new Error("Tuya TCP socket not connected");
    }
    const frame = proto.encodeV33Packet({
      cmd,
      seqno: this._nextSeq(),
      payloadObj,
      localKey: this.localKey,
    });
    this._socket.write(frame);
  }

  queryDps() {
    if (!this.hasValidLocalKey()) {
      return Promise.resolve({ ok: false, error: "Awaiting 16-char Tuya local_key" });
    }
    return new Promise((resolve) => {
      const done = (res) => {
        if (this._pendingProbeResolve === done) {
          this._pendingProbeResolve = null;
        }
        resolve(res);
      };
      this._pendingProbeResolve = done;
      const timer = setTimeout(() => {
        if (this._pendingProbeResolve === done) {
          this._pendingProbeResolve = null;
          resolve({ ok: false, error: this.lastError || "DP_QUERY timeout" });
        }
      }, 4500);

      const orig = done;
      this._pendingProbeResolve = (res) => {
        clearTimeout(timer);
        orig(res);
      };

      try {
        if (!this.tuyaConnected) {
          this._connect();
        } else {
          this._sendFrame(proto.CMD_DP_QUERY, { gwId: this.gwId, devId: this.gwId, uid: this.gwId, t: String(Math.floor(Date.now() / 1000)) });
        }
      } catch (err) {
        clearTimeout(timer);
        this._pendingProbeResolve = null;
        resolve({ ok: false, error: err.message });
      }
    });
  }

  _connect() {
    if (this._stopped || !this.hasValidLocalKey() || !this.ip) return;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._disconnectSocket();

    const sock = net.createConnection({ host: this.ip, port: TUYA_TCP_PORT });
    sock.setNoDelay(true);
    this._socket = sock;

    const connTimeout = setTimeout(() => {
      if (!this.tuyaConnected && sock === this._socket) {
        this.lastError = `TCP ${this.ip}:${TUYA_TCP_PORT} connect timeout`;
        try {
          sock.destroy();
        } catch {}
      }
    }, 5000);

    sock.on("connect", () => {
      clearTimeout(connTimeout);
      if (sock !== this._socket) return;
      this.tuyaConnected = true;
      this.lastError = null;
      this._reconnectDelayMs = 2000;
      log(`${this.id} connected to Tuya v3.3 ${this.ip}:${TUYA_TCP_PORT}`);
      try {
        this._sendFrame(proto.CMD_DP_QUERY, {
          gwId: this.gwId,
          devId: this.gwId,
          uid: this.gwId,
          t: String(Math.floor(Date.now() / 1000)),
        });
      } catch (err) {
        this.lastError = err.message;
      }
      this._heartbeatTimer = setInterval(() => {
        if (this.tuyaConnected && this._socket && !this._socket.destroyed) {
          try {
            this._sendFrame(proto.CMD_HEART_BEAT, null);
          } catch {}
        }
      }, 15000);
      this.onStateChange(this.id);
    });

    sock.on("data", (chunk) => {
      if (sock !== this._socket) return;
      this._rxBuf = Buffer.concat([this._rxBuf, chunk]);
      const decoded = proto.decodeV33Packets(this._rxBuf, this.localKey);
      this._rxBuf = decoded.remainder;
      for (const pkt of decoded.packets) {
        if (pkt.error) {
          this.lastError = `Decrypt/parse error: ${pkt.error}`;
          continue;
        }
        if (pkt.payload && typeof pkt.payload === "object" && pkt.payload.dps) {
          this.lastDpAt = new Date().toISOString();
          this.lastDps = { ...this.lastDps, ...pkt.payload.dps };
          const parsed = proto.parseDpsIntoState(pkt.payload.dps, this.state, this.dpSchema);
          this.state = parsed.state;
          if (parsed.schema && parsed.schema.name !== this.dpSchema) {
            this.dpSchema = parsed.schema.name;
            this.cfg.dpSchema = this.dpSchema;
          }
          this.lastError = null;
          if (this._pendingProbeResolve) {
            this._pendingProbeResolve({ ok: true, schema: this.dpSchema, dps: this.lastDps, state: this.getStatePayload() });
          }
          this.onStateChange(this.id);
        }
      }
    });

    sock.on("error", (err) => {
      clearTimeout(connTimeout);
      this.lastError = err.message;
      if (this._pendingProbeResolve) {
        this._pendingProbeResolve({ ok: false, error: err.message });
      }
    });

    sock.on("close", () => {
      clearTimeout(connTimeout);
      this._clearHeartbeat();
      const wasConnected = this.tuyaConnected;
      this.tuyaConnected = false;
      if (sock === this._socket) {
        this._socket = null;
        if (wasConnected) {
          log(`${this.id} TCP disconnected (${this.lastError || "closed"})`);
          this.onStateChange(this.id);
        }
        this._scheduleReconnect();
      }
    });
  }

  applyCommand(cmd) {
    if (!cmd || typeof cmd !== "object") {
      return { ok: false, error: "Invalid command payload" };
    }
    if (!this.hasValidLocalKey()) {
      this.lastError = "Awaiting 16-char Tuya local_key";
      this.onStateChange(this.id);
      return {
        ok: false,
        needsLocalKey: true,
        error: "SK20 local_key not configured yet — supply via deploy-tuya-lights.sh --local-key <KEY> or POST /devices/star-projector/local-key",
      };
    }

    const { dps, nextState } = proto.buildProjectorDpsForCommand(cmd, this.state, this.dpSchema);
    try {
      if (!this.tuyaConnected || !this._socket || this._socket.destroyed) {
        this._connect();
      }
      this._sendFrame(proto.CMD_CONTROL, {
        devId: this.gwId,
        uid: this.gwId,
        t: String(Math.floor(Date.now() / 1000)),
        dps,
      });
      this.state = nextState;
      this.lastCmdAt = new Date().toISOString();
      this.lastError = null;
      this.onStateChange(this.id);
      return { ok: true, dps, state: this.getStatePayload() };
    } catch (err) {
      this.lastError = err.message;
      this.onStateChange(this.id);
      return { ok: false, error: err.message };
    }
  }
}

class TuyaLightsBridge {
  constructor() {
    this.devicesCfg = loadDevicesConfig();
    this.mqttHosts = buildMqttHosts();
    this.devices = new Map();
    for (const cfg of this.devicesCfg) {
      const ctrl = new TuyaDeviceController(cfg, (id) => this._publishDeviceState(id));
      this.devices.set(cfg.id, ctrl);
    }

    const primaryId = this.devicesCfg[0] ? this.devicesCfg[0].id : "star-projector";
    this.mqtt = new MqttLiteClient({
      hosts: this.mqttHosts,
      port: MQTT_PORT,
      clientId: `pocket-tuya-${NODE_ID}-${process.pid}`.slice(0, 48),
      subscriptions: ["pocketcloud/v1/tuya-lights/+/set"],
      will: {
        topic: `pocketcloud/v1/tuya-lights/${primaryId}/availability`,
        message: "offline",
        retain: true,
      },
    });
    this.mqtt.on("connected", (host) => {
      log(`Connected to MQTT broker ${host}:${MQTT_PORT}`);
      this._publishCapabilities("online");
      for (const dev of this.devices.values()) {
        this._publishHaDiscovery(dev);
        this._publishDeviceState(dev.id);
      }
    });
    this.mqtt.on("message", (topic, msg) => this._onMqttMessage(topic, msg));

    this.udpSocket = null;
  }

  _publishDeviceState(devId) {
    const dev = this.devices.get(devId);
    if (!dev) return;
    const payload = dev.getStatePayload();
    this.mqtt.publish(`pocketcloud/v1/tuya-lights/${devId}/availability`, payload.availability || "online", { retain: true });
    this.mqtt.publish(`pocketcloud/v1/tuya-lights/${devId}/state`, payload, { retain: true });
  }

  _publishHaDiscovery(dev) {
    const slug = dev.id.replace(/[^a-zA-Z0-9_]/g, "_");
    const deviceInfo = {
      identifiers: [`pocketcloud_tuya_${dev.gwId}`],
      name: dev.name,
      manufacturer: "Tuya",
      model: dev.modelId || "SK20 Smart Star Projector",
      suggested_area: "Sitting Room",
    };

    const lightDisc = {
      name: dev.name,
      unique_id: `pocketcloud_tuya_${slug}`,
      object_id: `pocketcloud_tuya_${slug}`,
      schema: "json",
      command_topic: `pocketcloud/v1/tuya-lights/${dev.id}/set`,
      state_topic: `pocketcloud/v1/tuya-lights/${dev.id}/state`,
      availability_topic: `pocketcloud/v1/tuya-lights/${dev.id}/availability`,
      payload_available: "online",
      payload_not_available: "offline",
      brightness: true,
      brightness_scale: 255,
      supported_color_modes: ["rgb"],
      effect: true,
      effect_list: proto.EFFECT_LIST,
      device: deviceInfo,
    };
    this.mqtt.publish(`homeassistant/light/pocketcloud_tuya_${slug}/config`, lightDisc, { retain: true });

    const laserDisc = {
      name: `${dev.name} Star Laser`,
      unique_id: `pocketcloud_tuya_${slug}_laser`,
      object_id: `pocketcloud_tuya_${slug}_laser`,
      command_topic: `pocketcloud/v1/tuya-lights/${dev.id}/set`,
      command_template: "{\"laser\": {{ 'true' if value == 'ON' else 'false' }}}",
      state_topic: `pocketcloud/v1/tuya-lights/${dev.id}/state`,
      value_template: "{{ 'ON' if value_json.laser else 'OFF' }}",
      availability_topic: `pocketcloud/v1/tuya-lights/${dev.id}/availability`,
      payload_on: "ON",
      payload_off: "OFF",
      device: deviceInfo,
    };
    this.mqtt.publish(`homeassistant/switch/pocketcloud_tuya_${slug}_laser/config`, laserDisc, { retain: true });

    const nebulaDisc = {
      name: `${dev.name} Nebula LED`,
      unique_id: `pocketcloud_tuya_${slug}_nebula`,
      object_id: `pocketcloud_tuya_${slug}_nebula`,
      command_topic: `pocketcloud/v1/tuya-lights/${dev.id}/set`,
      command_template: "{\"nebula\": {{ 'true' if value == 'ON' else 'false' }}}",
      state_topic: `pocketcloud/v1/tuya-lights/${dev.id}/state`,
      value_template: "{{ 'ON' if value_json.nebula else 'OFF' }}",
      availability_topic: `pocketcloud/v1/tuya-lights/${dev.id}/availability`,
      payload_on: "ON",
      payload_off: "OFF",
      device: deviceInfo,
    };
    this.mqtt.publish(`homeassistant/switch/pocketcloud_tuya_${slug}_nebula/config`, nebulaDisc, { retain: true });

    const speedDisc = {
      name: `${dev.name} Rotation Speed`,
      unique_id: `pocketcloud_tuya_${slug}_rotation_speed`,
      object_id: `pocketcloud_tuya_${slug}_rotation_speed`,
      command_topic: `pocketcloud/v1/tuya-lights/${dev.id}/set`,
      command_template: "{\"rotationSpeed\": {{ value | int }}}",
      state_topic: `pocketcloud/v1/tuya-lights/${dev.id}/state`,
      value_template: "{{ value_json.rotationSpeed }}",
      availability_topic: `pocketcloud/v1/tuya-lights/${dev.id}/availability`,
      min: 0,
      max: 100,
      step: 1,
      unit_of_measurement: "%",
      device: deviceInfo,
    };
    this.mqtt.publish(`homeassistant/number/pocketcloud_tuya_${slug}_rotation_speed/config`, speedDisc, { retain: true });

    const laserBriDisc = {
      name: `${dev.name} Laser Brightness`,
      unique_id: `pocketcloud_tuya_${slug}_laser_brightness`,
      object_id: `pocketcloud_tuya_${slug}_laser_brightness`,
      command_topic: `pocketcloud/v1/tuya-lights/${dev.id}/set`,
      command_template: "{\"laserBrightness\": {{ value | int }}}",
      state_topic: `pocketcloud/v1/tuya-lights/${dev.id}/state`,
      value_template: "{{ value_json.laserBrightness }}",
      availability_topic: `pocketcloud/v1/tuya-lights/${dev.id}/availability`,
      min: 0,
      max: 100,
      step: 1,
      unit_of_measurement: "%",
      device: deviceInfo,
    };
    this.mqtt.publish(`homeassistant/number/pocketcloud_tuya_${slug}_laser_brightness/config`, laserBriDisc, { retain: true });
  }

  _publishCapabilities(status = "online") {
    this.mqtt.publish(
      `pocketcloud/v1/capabilities/tuya-lights/${NODE_ID}`,
      {
        v: 1,
        app: "tuya-lights",
        instanceId: NODE_ID,
        version: "1.0.0",
        httpBaseUrl: `http://127.0.0.1:${HTTP_PORT}`,
        status,
        domains: ["lights"],
        updatedAt: new Date().toISOString(),
      },
      { retain: true }
    );
  }

  _onMqttMessage(topic, message) {
    if (!topic.startsWith("pocketcloud/v1/tuya-lights/")) return;
    const rest = topic.slice("pocketcloud/v1/tuya-lights/".length);
    const parts = rest.split("/");
    if (parts.length !== 2) return;
    const [devId, action] = parts;
    if (action !== "set") return;
    const dev = this.devices.get(devId);
    if (!dev) return;

    let payload = {};
    try {
      payload = message ? JSON.parse(message) : {};
    } catch {
      payload = {};
    }
    const res = dev.applyCommand(payload);
    if (!res.ok) {
      log(`Command error for ${devId}: ${res.error}`);
    }
  }

  _startUdpListener() {
    const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    this.udpSocket = sock;
    sock.on("message", (msg) => {
      try {
        const info = proto.decodeUdpDiscoveryPacket(msg);
        if (!info || !info.gwId) return;
        for (const dev of this.devices.values()) {
          if (dev.gwId === info.gwId) {
            dev.updateFromBeacon(info);
          }
        }
      } catch {}
    });
    sock.on("error", (err) => {
      log(`UDP discovery warning on :${UDP_DISCOVERY_PORT}: ${err.message}`);
    });
    sock.bind(UDP_DISCOVERY_PORT, "0.0.0.0", () => {
      log(`Listening for Tuya UDP beacons on :${UDP_DISCOVERY_PORT}`);
    });
  }

  getStatus() {
    return {
      ok: true,
      host: NODE_ID,
      httpPort: HTTP_PORT,
      mqttConnected: this.mqtt.connected,
      mqttHost: this.mqtt.activeHost,
      mqttHosts: this.mqttHosts,
      mqttError: this.mqtt.lastError,
      devices: Array.from(this.devices.values()).map((d) => d.getStatePayload()),
      updatedAt: new Date().toISOString(),
    };
  }

  start() {
    this._startUdpListener();
    this.mqtt.start();
    for (const dev of this.devices.values()) {
      dev.start();
    }
  }

  stop() {
    this._publishCapabilities("offline");
    for (const dev of this.devices.values()) {
      this.mqtt.publish(`pocketcloud/v1/tuya-lights/${dev.id}/availability`, "offline", { retain: true });
      dev.stop();
    }
    this.mqtt.stop();
    if (this.udpSocket) {
      try {
        this.udpSocket.close();
      } catch {}
      this.udpSocket = null;
    }
  }
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total <= 65536) chunks.push(c);
    });
    req.on("end", () => {
      try {
        const txt = Buffer.concat(chunks).toString("utf8");
        resolve(txt ? JSON.parse(txt) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function sendJson(res, code, data) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Content-Length": body.length,
  });
  res.end(body);
}

function main() {
  const bridge = new TuyaLightsBridge();
  bridge.start();

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (req.method === "GET" && (urlPath === "/" || urlPath === "/status" || urlPath === "/health")) {
      return sendJson(res, 200, bridge.getStatus());
    }

    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const mCmd = urlPath.match(/^\/devices\/([^/]+)\/command$/);
      if (mCmd || urlPath === "/control") {
        const devId = mCmd ? decodeURIComponent(mCmd[1]) : String(body.id || bridge.devicesCfg[0].id).trim();
        const dev = bridge.devices.get(devId);
        if (!dev) return sendJson(res, 404, { ok: false, error: `Unknown device '${devId}'` });
        const out = dev.applyCommand(body);
        return sendJson(res, out.ok ? 200 : (out.needsLocalKey ? 409 : 502), out);
      }

      const mKey = urlPath.match(/^\/devices\/([^/]+)\/local-key$/);
      if (mKey) {
        const devId = decodeURIComponent(mKey[1]);
        const dev = bridge.devices.get(devId);
        if (!dev) return sendJson(res, 404, { ok: false, error: `Unknown device '${devId}'` });
        try {
          dev.setLocalKey(body.localKey);
          saveDevicesConfig(Array.from(bridge.devices.values()).map((d) => d.cfg));
          const probe = await dev.queryDps();
          return sendJson(res, 200, {
            ok: true,
            probed: Boolean(probe.ok),
            schema: probe.schema || dev.dpSchema,
            dps: probe.dps || null,
            error: probe.ok ? null : probe.error,
            state: dev.getStatePayload(),
          });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      const mProbe = urlPath.match(/^\/devices\/([^/]+)\/probe$/);
      if (mProbe) {
        const devId = decodeURIComponent(mProbe[1]);
        const dev = bridge.devices.get(devId);
        if (!dev) return sendJson(res, 404, { ok: false, error: `Unknown device '${devId}'` });
        const probe = await dev.queryDps();
        return sendJson(res, probe.ok ? 200 : 502, probe);
      }
    }

    return sendJson(res, 404, { ok: false, error: "Not found" });
  });

  server.listen(HTTP_PORT, "0.0.0.0", () => {
    log(`HTTP server listening on :${HTTP_PORT} (mqttHosts=${bridge.mqttHosts.join(",")})`);
  });

  const shutdown = (sig) => {
    log(`Shutting down on ${sig}`);
    bridge.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (require.main === module) {
  main();
}

module.exports = {
  TuyaDeviceController,
  TuyaLightsBridge,
  loadDevicesConfig,
  saveDevicesConfig,
  DEFAULT_DEVICE,
};
