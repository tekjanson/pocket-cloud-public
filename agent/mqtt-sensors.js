"use strict";

const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

function loadSiteConfigSafe() {
  const envCfgPath = process.env.SITE_CONFIG_PATH || process.env.POCKET_CLOUD_SITE_CONFIG;
  for (const modPath of ["./_shared/app-kit/site-config", "../shared/app-kit/site-config"]) {
    try {
      const sc = require(modPath);
      if (sc && typeof sc.loadSiteConfig === "function") {
        return sc.loadSiteConfig(envCfgPath ? { configPath: envCfgPath, forceReload: true } : { forceReload: true }) || {};
      }
    } catch {}
  }
  try {
    const cfgPath = envCfgPath
      ? path.resolve(envCfgPath)
      : path.join(process.env.HOME || os.homedir() || "/tmp", ".cluster", "site-config.json");
    if (!fs.existsSync(cfgPath)) return {};
    return JSON.parse(fs.readFileSync(cfgPath, "utf8")) || {};
  } catch {
    return {};
  }
}

function resolveDefaultMqttHosts() {
  const siteConfig = loadSiteConfigSafe();
  const ep = (siteConfig && siteConfig.endpoints) || {};
  let energyHost = "";
  try {
    const energyPath = path.join(process.env.HOME || os.homedir() || "/tmp", ".cluster", "energy-config.json");
    if (fs.existsSync(energyPath)) {
      const energyCfg = JSON.parse(fs.readFileSync(energyPath, "utf8"));
      if (energyCfg && typeof energyCfg.host === "string") {
        energyHost = energyCfg.host.trim();
      }
    }
  } catch {}
  const candidates = [
    process.env.MQTT_HOST || process.env.MQTT_BROKER_HOST || ep.mqttPrimaryHost,
    process.env.MQTT_FALLBACK_HOST || ep.mqttFallbackHost,
    ep.upstreamIp,
    energyHost,
  ]
    .map((v) => String(v || "").trim())
    .filter((v, i, a) => v && a.indexOf(v) === i);
  return candidates.length ? candidates : ["127.0.0.1"];
}

const DEFAULT_POLL_MS = 2000;
const DEFAULT_HEARTBEAT_MS = 15000;
const PING_INTERVAL_MS = 25000;

const METRIC_DEFS = {
  battery_pct: {
    component: "sensor",
    name: "Battery",
    unit: "%",
    device_class: "battery",
    state_class: "measurement",
    delta: 1,
  },
  battery_temp_c: {
    component: "sensor",
    name: "Battery Temperature",
    unit: "°C",
    device_class: "temperature",
    state_class: "measurement",
    delta: 0.3,
  },
  battery_voltage_v: {
    component: "sensor",
    name: "Battery Voltage",
    unit: "V",
    device_class: "voltage",
    state_class: "measurement",
    entity_category: "diagnostic",
    delta: 0.05,
  },
  battery_current_ma: {
    component: "sensor",
    name: "Battery Current",
    unit: "mA",
    device_class: "current",
    state_class: "measurement",
    entity_category: "diagnostic",
    delta: 150,
  },
  charging: {
    component: "binary_sensor",
    name: "Charging",
    device_class: "battery_charging",
    payload_on: "ON",
    payload_off: "OFF",
    exact: true,
  },
  screen_on: {
    component: "binary_sensor",
    name: "Screen On",
    device_class: "running",
    payload_on: "ON",
    payload_off: "OFF",
    entity_category: "diagnostic",
    exact: true,
  },
  thermal_status: {
    component: "sensor",
    name: "Thermal Status",
    state_class: "measurement",
    entity_category: "diagnostic",
    icon: "mdi:thermometer-alert",
    exact: true,
  },
  cpu_workload_pct: {
    component: "sensor",
    name: "CPU Workload",
    unit: "%",
    state_class: "measurement",
    entity_category: "diagnostic",
    icon: "mdi:cpu-64-bit",
    delta: 5,
  },
  cpu_load_1m: {
    component: "sensor",
    name: "CPU Load 1m",
    state_class: "measurement",
    entity_category: "diagnostic",
    icon: "mdi:gauge",
    delta: 0.5,
  },
  ram_used_pct: {
    component: "sensor",
    name: "RAM Used",
    unit: "%",
    state_class: "measurement",
    entity_category: "diagnostic",
    icon: "mdi:memory",
    delta: 5,
  },
  ram_avail_mb: {
    component: "sensor",
    name: "RAM Available",
    unit: "MB",
    device_class: "data_size",
    state_class: "measurement",
    entity_category: "diagnostic",
    delta: 128,
  },
  disk_used_pct: {
    component: "sensor",
    name: "Disk Used",
    unit: "%",
    state_class: "measurement",
    entity_category: "diagnostic",
    icon: "mdi:harddisk",
    delta: 2,
  },
  disk_avail_gb: {
    component: "sensor",
    name: "Disk Available",
    unit: "GB",
    device_class: "data_size",
    state_class: "measurement",
    entity_category: "diagnostic",
    delta: 1,
  },
  wifi_rssi_dbm: {
    component: "sensor",
    name: "Wi-Fi RSSI",
    unit: "dBm",
    device_class: "signal_strength",
    state_class: "measurement",
    entity_category: "diagnostic",
    delta: 3,
  },
  wifi_link_mbps: {
    component: "sensor",
    name: "Wi-Fi Link Speed",
    unit: "Mbit/s",
    device_class: "data_rate",
    state_class: "measurement",
    entity_category: "diagnostic",
    delta: 50,
  },
  bt_peers: {
    component: "sensor",
    name: "BT Mesh Peers",
    state_class: "measurement",
    entity_category: "diagnostic",
    icon: "mdi:bluetooth",
    exact: true,
  },
  uptime_hours: {
    component: "sensor",
    name: "Uptime",
    unit: "h",
    device_class: "duration",
    state_class: "measurement",
    entity_category: "diagnostic",
    delta: 0.5,
  },
  lux: {
    component: "sensor",
    name: "Ambient Light",
    unit: "lx",
    device_class: "illuminance",
    state_class: "measurement",
    delta: 2,
    relDelta: 0.05,
  },
  pressure_hpa: {
    component: "sensor",
    name: "Barometric Pressure",
    unit: "hPa",
    device_class: "atmospheric_pressure",
    state_class: "measurement",
    delta: 0.15,
  },
  proximity_cm: {
    component: "sensor",
    name: "Proximity",
    unit: "cm",
    device_class: "distance",
    state_class: "measurement",
    delta: 1,
  },
  proximity_near: {
    component: "binary_sensor",
    name: "Proximity Near",
    device_class: "occupancy",
    payload_on: "ON",
    payload_off: "OFF",
    exact: true,
  },
  vibration_ms2: {
    component: "sensor",
    name: "Vibration",
    unit: "m/s²",
    state_class: "measurement",
    icon: "mdi:vibrate",
    delta: 0.15,
  },
  vibration_peak_ms2: {
    component: "sensor",
    name: "Vibration Peak 3s",
    unit: "m/s²",
    state_class: "measurement",
    icon: "mdi:waveform",
    delta: 0.15,
  },
  gyro_rads: {
    component: "sensor",
    name: "Gyroscope Motion",
    unit: "rad/s",
    state_class: "measurement",
    icon: "mdi:axis-z-rotate-counterclockwise",
    delta: 0.15,
  },
  magnetic_ut: {
    component: "sensor",
    name: "Magnetic Field",
    unit: "µT",
    state_class: "measurement",
    icon: "mdi:magnet",
    delta: 5,
  },
  ambient_temp_c: {
    component: "sensor",
    name: "Ambient Temperature",
    unit: "°C",
    device_class: "temperature",
    state_class: "measurement",
    delta: 0.3,
  },
  humidity_pct: {
    component: "sensor",
    name: "Ambient Humidity",
    unit: "%",
    device_class: "humidity",
    state_class: "measurement",
    delta: 1,
  },
  steps: {
    component: "sensor",
    name: "Step Counter",
    unit: "steps",
    state_class: "total_increasing",
    icon: "mdi:walk",
    delta: 1,
  },
};

function sanitizeId(str) {
  return String(str || "node")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/^_+|_+$/g, "");
}

function encodeRemainingLength(len) {
  const bytes = [];
  let x = len;
  do {
    let encoded = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encoded |= 128;
    bytes.push(encoded);
  } while (x > 0);
  return Buffer.from(bytes);
}

function encodeMqttString(str) {
  const buf = Buffer.from(String(str || ""), "utf8");
  const len = Buffer.allocUnsafe(2);
  len.writeUInt16BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

function buildConnectPacket(clientId, keepAliveSec = 45, willOpts = {}) {
  const proto = encodeMqttString("MQTT");
  let connectFlags = 0x02; // clean session
  const hasWill = Boolean(willOpts && willOpts.willTopic);
  if (hasWill) {
    const qos = Number(willOpts.willQos || 0) & 0x03;
    const retain = willOpts.willRetain !== false;
    connectFlags |= 0x04 | (qos << 3) | (retain ? 0x20 : 0);
  }
  const header = Buffer.concat([
    proto,
    Buffer.from([0x04, connectFlags, (keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff]),
  ]);
  const parts = [encodeMqttString(clientId)];
  if (hasWill) {
    parts.push(encodeMqttString(willOpts.willTopic), encodeMqttString(willOpts.willMessage || "offline"));
  }
  const payload = Buffer.concat(parts);
  const rem = encodeRemainingLength(header.length + payload.length);
  return Buffer.concat([Buffer.from([0x10]), rem, header, payload]);
}

function buildPublishPacket(topic, message, { retain = false } = {}) {
  const tb = encodeMqttString(topic);
  const mb = Buffer.isBuffer(message) ? message : Buffer.from(String(message ?? ""), "utf8");
  const payload = Buffer.concat([tb, mb]);
  const rem = encodeRemainingLength(payload.length);
  const byte0 = 0x30 | (retain ? 0x01 : 0x00);
  return Buffer.concat([Buffer.from([byte0]), rem, payload]);
}

function hasSignificantChange(prevSnap, nextSnap) {
  if (!nextSnap || typeof nextSnap !== "object") return false;
  if (!prevSnap || typeof prevSnap !== "object") return Object.keys(nextSnap).length > 0;

  for (const [key, nextVal] of Object.entries(nextSnap)) {
    if (key === "ts" || key === "iso" || nextVal === undefined || nextVal === null) continue;
    const prevVal = prevSnap[key];
    if (prevVal === undefined || prevVal === null) return true;

    const def = METRIC_DEFS[key];
    if (!def || def.exact || typeof nextVal !== "number" || typeof prevVal !== "number") {
      if (nextVal !== prevVal) return true;
      continue;
    }

    const diff = Math.abs(nextVal - prevVal);
    if (typeof def.relDelta === "number") {
      const thresh = Math.max(def.delta || 0, Math.abs(prevVal) * def.relDelta);
      if (diff >= thresh) return true;
    } else if (diff >= (def.delta ?? 1)) {
      return true;
    }
  }
  return false;
}

function buildDiscoveryConfigs({ nodeId, keys, metadata = {}, stateTopic, availabilityTopic }) {
  const safeId = sanitizeId(nodeId);
  const resolvedStateTopic = stateTopic || `pocketcloud/v1/nodes/${nodeId}/sensors`;
  const resolvedAvailTopic = availabilityTopic || `pocketcloud/v1/nodes/${nodeId}/availability`;
  const device = {
    identifiers: [`pocketcloud_node_${safeId}`],
    name: `Pocket Cloud ${nodeId}`,
    manufacturer: metadata.manufacturer || "Pocket Cloud",
    model: metadata.model || metadata.osModel || "Android Node",
  };
  if (metadata.swVersion) device.sw_version = String(metadata.swVersion);
  if (metadata.configurationUrl) device.configuration_url = String(metadata.configurationUrl);

  const configs = [];
  for (const key of keys) {
    const def = METRIC_DEFS[key];
    if (!def) continue;
    const uniqueId = `pocketcloud_${safeId}_${key}`;
    const discoveryTopic = `homeassistant/${def.component}/${uniqueId}/config`;
    const payload = {
      name: def.name,
      unique_id: uniqueId,
      object_id: uniqueId,
      state_topic: resolvedStateTopic,
      availability_topic: resolvedAvailTopic,
      payload_available: "online",
      payload_not_available: "offline",
      value_template: `{{ value_json.${key} }}`,
      device,
    };
    if (def.unit) payload.unit_of_measurement = def.unit;
    if (def.device_class) payload.device_class = def.device_class;
    if (def.state_class) payload.state_class = def.state_class;
    if (def.entity_category) payload.entity_category = def.entity_category;
    if (def.icon) payload.icon = def.icon;
    if (def.component === "binary_sensor") {
      payload.payload_on = def.payload_on || "ON";
      payload.payload_off = def.payload_off || "OFF";
    }
    configs.push({ key, discoveryTopic, payload });
  }
  return configs;
}

function roundNum(n, digits = 2) {
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  const f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

function buildFlatSnapshot({ nodeId, port = 8080, bridgeSensors = null, cachedTelemetry = {}, mem = {}, cpu = {}, netSummary = {}, uptimeSec = os.uptime(), osModel = null, swVersion = null }) {
  const snap = {};
  const bridge = cachedTelemetry.bridge && cachedTelemetry.bridge.available ? cachedTelemetry.bridge : null;
  const batt = cachedTelemetry.battery || null;
  const bridgeBatt = bridge && bridge.battery ? bridge.battery : null;
  const bridgeWifi = bridge && bridge.wifi ? bridge.wifi : null;
  const cachedWifi = cachedTelemetry.wifi || null;
  const disk = cachedTelemetry.disk || null;

  const pct = batt && typeof batt.percentage === "number" ? batt.percentage : bridgeBatt && typeof bridgeBatt.level === "number" ? bridgeBatt.level : null;
  if (pct !== null) snap.battery_pct = Math.round(pct);

  const bTemp = batt && typeof batt.temperature === "number" ? batt.temperature : bridgeBatt && typeof bridgeBatt.temperatureC === "number" ? bridgeBatt.temperatureC : null;
  if (bTemp !== null) snap.battery_temp_c = roundNum(bTemp, 1);

  if (bridgeBatt && typeof bridgeBatt.voltageMv === "number" && bridgeBatt.voltageMv > 0) {
    snap.battery_voltage_v = roundNum(bridgeBatt.voltageMv / 1000, 3);
  }
  if (bridgeBatt && typeof bridgeBatt.currentMa === "number") {
    snap.battery_current_ma = roundNum(bridgeBatt.currentMa, 1);
  }

  const plugged = batt && batt.plugged ? batt.plugged !== "UNPLUGGED" : bridgeBatt ? Boolean(bridgeBatt.plugged) : null;
  if (plugged !== null) snap.charging = plugged ? "ON" : "OFF";

  if (bridge && typeof bridge.screenOn === "boolean") {
    snap.screen_on = bridge.screenOn ? "ON" : "OFF";
  }
  if (bridge && typeof bridge.thermalStatus === "number") {
    snap.thermal_status = bridge.thermalStatus;
  }

  const workload =
    typeof cachedTelemetry.workloadPct === "number"
      ? cachedTelemetry.workloadPct
      : cpu && typeof cpu.workloadPct === "number"
        ? cpu.workloadPct
        : null;
  if (workload !== null) snap.cpu_workload_pct = roundNum(workload, 1);
  if (cpu && Array.isArray(cpu.loadAvg) && typeof cpu.loadAvg[0] === "number") {
    snap.cpu_load_1m = roundNum(cpu.loadAvg[0], 2);
  }

  if (mem && typeof mem.totalMB === "number" && mem.totalMB > 0) {
    if (typeof mem.availMB === "number") {
      snap.ram_avail_mb = Math.round(mem.availMB);
      snap.ram_used_pct = roundNum(((mem.totalMB - mem.availMB) / mem.totalMB) * 100, 1);
    } else if (typeof mem.usedMB === "number") {
      snap.ram_used_pct = roundNum((mem.usedMB / mem.totalMB) * 100, 1);
    }
  }

  if (disk && typeof disk.usePct === "number") snap.disk_used_pct = disk.usePct;
  if (disk && typeof disk.availMB === "number") snap.disk_avail_gb = roundNum(disk.availMB / 1024, 1);

  const rssi =
    bridgeWifi && typeof bridgeWifi.rssiDbm === "number"
      ? bridgeWifi.rssiDbm
      : cachedWifi && typeof cachedWifi.rssi === "number"
        ? cachedWifi.rssi
        : null;
  if (rssi !== null && rssi < 0) snap.wifi_rssi_dbm = Math.round(rssi);

  const linkMbps =
    bridgeWifi && typeof bridgeWifi.linkSpeedMbps === "number"
      ? bridgeWifi.linkSpeedMbps
      : cachedWifi && typeof cachedWifi.link_speed_mbps === "number"
        ? cachedWifi.link_speed_mbps
        : null;
  if (linkMbps !== null && linkMbps > 0) snap.wifi_link_mbps = Math.round(linkMbps);

  if (Array.isArray(cachedTelemetry.btPeers)) {
    snap.bt_peers = cachedTelemetry.btPeers.length;
  } else if (bridge && bridge.bluetooth && typeof bridge.bluetooth.peerCount === "number") {
    snap.bt_peers = bridge.bluetooth.peerCount;
  }

  if (typeof uptimeSec === "number" && uptimeSec >= 0) {
    snap.uptime_hours = roundNum(uptimeSec / 3600, 2);
  }

  const sv =
    (bridgeSensors && bridgeSensors.values) ||
    (bridge && bridge.sensors && bridge.sensors.values) ||
    null;
  if (sv && typeof sv === "object") {
    if (typeof sv.lux === "number") snap.lux = roundNum(sv.lux, 2);
    if (typeof sv.pressureHpa === "number") snap.pressure_hpa = roundNum(sv.pressureHpa, 2);
    if (typeof sv.proximityCm === "number") snap.proximity_cm = roundNum(sv.proximityCm, 2);
    if (typeof sv.proximityNear === "boolean") snap.proximity_near = sv.proximityNear ? "ON" : "OFF";
    if (typeof sv.vibrationMag === "number") snap.vibration_ms2 = roundNum(sv.vibrationMag, 3);
    if (typeof sv.vibrationPeak === "number") snap.vibration_peak_ms2 = roundNum(sv.vibrationPeak, 3);
    if (typeof sv.gyroMag === "number") snap.gyro_rads = roundNum(sv.gyroMag, 3);
    if (typeof sv.magneticUt === "number") snap.magnetic_ut = roundNum(sv.magneticUt, 2);
    if (typeof sv.ambientTempC === "number") snap.ambient_temp_c = roundNum(sv.ambientTempC, 2);
    if (typeof sv.humidityPct === "number") snap.humidity_pct = roundNum(sv.humidityPct, 1);
    if (typeof sv.steps === "number") snap.steps = Math.round(sv.steps);
  }

  const lanIp = (netSummary && netSummary.lanIp && netSummary.lanIp !== "unknown" && netSummary.lanIp) || (bridge && bridge.lanIp) || null;
  const metadata = {
    manufacturer: (bridge && bridge.manufacturer) || "Pocket Cloud",
    model: (bridge && bridge.model) || osModel || "Android Node",
    swVersion: swVersion || undefined,
    configurationUrl: lanIp ? `http://${lanIp}:${port}` : undefined,
  };

  snap.ts = Date.now();
  return { snap, metadata };
}

function createSensorPublisher({
  nodeId,
  collectState,
  fetchBridgeSensors = null,
  pollIntervalMs = DEFAULT_POLL_MS,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_MS,
  primaryHost,
  fallbackHost,
  port = parseInt(process.env.MQTT_PORT || process.env.MQTT_BROKER_PORT || "1883", 10) || 1883,
  log = console.log,
} = {}) {
  const hosts = (primaryHost || fallbackHost)
    ? [primaryHost, fallbackHost].filter((v, i, a) => v && a.indexOf(v) === i)
    : resolveDefaultMqttHosts();
  const stateTopic = `pocketcloud/v1/nodes/${nodeId}/sensors`;
  const availabilityTopic = `pocketcloud/v1/nodes/${nodeId}/availability`;

  let hostIdx = 0;
  let activeHost = hosts[0] || "127.0.0.1";
  let socket = null;
  let rxBuf = Buffer.alloc(0);
  let connected = false;
  let stopped = true;
  let reconnectDelayMs = 2000;
  let reconnectTimer = null;
  let pingTimer = null;
  let pollTimer = null;
  let pollInFlight = false;
  let bridgeSensorsSupported = true;
  let lastBridge404Log = false;

  let lastSnapshot = null;
  let lastMetadata = {};
  let lastPublishedAtMs = 0;
  let lastPublishedAtIso = null;
  let publishedCount = 0;
  let discoveryCount = 0;
  let lastError = null;
  const discoveredKeys = new Set();

  function clearTimers() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function disconnectSocket() {
    connected = false;
    clearTimers();
    if (socket) {
      socket.removeAllListeners();
      try {
        socket.destroy();
      } catch {}
      socket = null;
    }
    rxBuf = Buffer.alloc(0);
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    hostIdx = (hostIdx + 1) % Math.max(1, hosts.length);
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(20000, Math.round(reconnectDelayMs * 1.5));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    if (typeof reconnectTimer.unref === "function") reconnectTimer.unref();
  }

  function publishRaw(topic, payload, retain = true) {
    if (!connected || !socket || socket.destroyed) return false;
    try {
      const msg = typeof payload === "string" || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload);
      socket.write(buildPublishPacket(topic, msg, { retain }));
      return true;
    } catch (err) {
      lastError = err.message;
      return false;
    }
  }

  function ensureDiscovery(snap, metadata, forceAll = false) {
    if (!connected || !snap) return;
    const keys = Object.keys(snap).filter((k) => k !== "ts" && METRIC_DEFS[k] && snap[k] !== null && snap[k] !== undefined);
    const missing = forceAll ? keys : keys.filter((k) => !discoveredKeys.has(k));
    if (!missing.length) return;

    const cfgs = buildDiscoveryConfigs({
      nodeId,
      keys: missing,
      metadata,
      stateTopic,
      availabilityTopic,
    });
    for (const cfg of cfgs) {
      if (publishRaw(cfg.discoveryTopic, cfg.payload, true)) {
        discoveredKeys.add(cfg.key);
        discoveryCount += 1;
      }
    }
  }

  function processPackets() {
    while (rxBuf.length >= 2) {
      const type = (rxBuf[0] & 0xf0) >> 4;
      let mult = 1;
      let remLen = 0;
      let idx = 1;
      let complete = false;
      while (idx < rxBuf.length) {
        const byte = rxBuf[idx++];
        remLen += (byte & 0x7f) * mult;
        mult *= 128;
        if ((byte & 0x80) === 0) {
          complete = true;
          break;
        }
        if (idx > 4) {
          rxBuf = Buffer.alloc(0);
          return;
        }
      }
      if (!complete || rxBuf.length < idx + remLen) break;
      const pkt = rxBuf.slice(idx, idx + remLen);
      rxBuf = rxBuf.slice(idx + remLen);

      if (type === 2 && pkt.length >= 2) {
        if (pkt[1] === 0) {
          connected = true;
          reconnectDelayMs = 2000;
          lastError = null;
          publishRaw(availabilityTopic, "online", true);
          discoveredKeys.clear();
          if (lastSnapshot) {
            ensureDiscovery(lastSnapshot, lastMetadata, true);
            if (publishRaw(stateTopic, lastSnapshot, true)) {
              lastPublishedAtMs = Date.now();
              lastPublishedAtIso = new Date(lastPublishedAtMs).toISOString();
              publishedCount += 1;
            }
          }
        } else {
          lastError = `MQTT CONNACK rc=${pkt[1]}`;
          disconnectSocket();
        }
      }
    }
  }

  function connect() {
    if (stopped) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    disconnectSocket();
    activeHost = hosts[hostIdx] || hosts[0] || "127.0.0.1";
    const cid = `pc-sens-${String(nodeId || "node").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 18)}-${Math.floor(Math.random() * 10000)}`;
    const s = net.createConnection({ host: activeHost, port, timeout: 8000 }, () => {
      try {
        s.setTimeout(0);
        s.write(
          buildConnectPacket(cid, 45, {
            willTopic: availabilityTopic,
            willMessage: "offline",
            willRetain: true,
            willQos: 0,
          })
        );
        pingTimer = setInterval(() => {
          if (socket && !socket.destroyed && connected) {
            try {
              socket.write(Buffer.from([0xc0, 0x00]));
            } catch {}
          }
        }, PING_INTERVAL_MS);
        if (typeof pingTimer.unref === "function") pingTimer.unref();
      } catch (err) {
        lastError = err.message;
      }
    });
    socket = s;

    s.on("data", (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      try {
        processPackets();
      } catch (err) {
        lastError = err.message;
      }
    });
    s.on("timeout", () => {
      lastError = `MQTT connect timeout (${activeHost}:${port})`;
      try {
        s.destroy();
      } catch {}
    });
    s.on("error", (err) => {
      lastError = err.message;
    });
    s.on("close", () => {
      connected = false;
      clearTimers();
      if (socket === s) socket = null;
      scheduleReconnect();
    });
  }

  async function pollOnce(forcePublish = false) {
    if (stopped || pollInFlight) return;
    pollInFlight = true;
    try {
      let bridgeSensors = null;
      if (bridgeSensorsSupported && typeof fetchBridgeSensors === "function") {
        try {
          const r = await fetchBridgeSensors();
          if (r && r.status === 404) {
            bridgeSensorsSupported = false;
            if (!lastBridge404Log) {
              lastBridge404Log = true;
              log(`[mqtt-sensors] Bridge /sensors returned 404 on ${nodeId}; using host + battery telemetry`);
            }
          } else if (r && r.ok && r.data) {
            bridgeSensors = r.data;
          }
        } catch {}
      }

      const raw = collectState ? collectState(bridgeSensors) : {};
      const built = buildFlatSnapshot({ nodeId, ...raw, bridgeSensors });
      const prevSnap = lastSnapshot;
      lastSnapshot = built.snap;
      lastMetadata = built.metadata;

      if (!connected) return;
      ensureDiscovery(built.snap, built.metadata, false);

      const now = Date.now();
      const changed = hasSignificantChange(prevSnap, built.snap);
      const heartbeatDue = now - lastPublishedAtMs >= heartbeatIntervalMs;
      if (forcePublish || changed || heartbeatDue) {
        if (publishRaw(stateTopic, built.snap, true)) {
          lastPublishedAtMs = now;
          lastPublishedAtIso = new Date(now).toISOString();
          publishedCount += 1;
        }
      }
    } catch (err) {
      lastError = err && err.message ? err.message : String(err);
    } finally {
      pollInFlight = false;
    }
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    connect();
    pollOnce(true).catch(() => {});
    pollTimer = setInterval(() => {
      pollOnce(false).catch(() => {});
    }, pollIntervalMs);
    if (typeof pollTimer.unref === "function") pollTimer.unref();
  }

  function stop() {
    stopped = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (connected && socket && !socket.destroyed) {
      try {
        publishRaw(availabilityTopic, "offline", true);
        socket.write(Buffer.from([0xe0, 0x00]));
      } catch {}
    }
    disconnectSocket();
  }

  function getSummary() {
    return {
      connected,
      broker: `${activeHost}:${port}`,
      stateTopic,
      availabilityTopic,
      publishedCount,
      discoveryCount,
      discoveredMetrics: discoveredKeys.size,
      lastPublishedAt: lastPublishedAtIso,
      lastError,
    };
  }

  function getStatus() {
    return {
      ...getSummary(),
      nodeId,
      sensors: lastSnapshot,
      metadata: lastMetadata,
      bridgeSensorsSupported,
    };
  }

  return {
    start,
    stop,
    pollOnce,
    getSummary,
    getStatus,
  };
}

module.exports = {
  METRIC_DEFS,
  loadSiteConfigSafe,
  resolveDefaultMqttHosts,
  buildConnectPacket,
  buildPublishPacket,
  hasSignificantChange,
  buildDiscoveryConfigs,
  buildFlatSnapshot,
  createSensorPublisher,
};
