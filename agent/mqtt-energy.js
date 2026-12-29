"use strict";

const net = require("net");
const fs = require("fs");
const path = require("path");
const { loadSiteConfigSafe } = require("./mqtt-sensors");

const MAX_HISTORY = 360;
const SAVE_THROTTLE_MS = 30000;
const PING_INTERVAL_MS = 30000;
const REFRESH_COOLDOWN_MS = 30000;

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch {
    // ignore disk errors
  }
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

function buildConnectPacket(clientId, keepAliveSec = 60) {
  const proto = encodeMqttString("MQTT");
  const flags = Buffer.from([0x04, 0x02, (keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff]);
  const vh = Buffer.concat([proto, flags]);
  const pl = encodeMqttString(clientId);
  const rem = encodeRemainingLength(vh.length + pl.length);
  return Buffer.concat([Buffer.from([0x10]), rem, vh, pl]);
}

function buildSubscribePacket(packetId, topics) {
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  const parts = [pid];
  for (const t of topics) {
    parts.push(encodeMqttString(t), Buffer.from([0x00]));
  }
  const pl = Buffer.concat(parts);
  const rem = encodeRemainingLength(pl.length);
  return Buffer.concat([Buffer.from([0x82]), rem, pl]);
}

function buildPublishPacket(topic, message) {
  const tb = encodeMqttString(topic);
  const mb = Buffer.from(String(message || ""), "utf8");
  const pl = Buffer.concat([tb, mb]);
  const rem = encodeRemainingLength(pl.length);
  return Buffer.concat([Buffer.from([0x30]), rem, pl]);
}

function buildPubackPacket(packetId) {
  const buf = Buffer.allocUnsafe(4);
  buf[0] = 0x40;
  buf[1] = 0x02;
  buf.writeUInt16BE(packetId & 0xffff, 2);
  return buf;
}

function createEnergyMonitor({ clusterDir, nodeId, log = console.log }) {
  const configFile = path.join(clusterDir, "energy-config.json");
  const historyFile = path.join(clusterDir, "energy-history.json");

  let config = loadConfig();
  let history = loadHistory();
  let latest = history.length ? { ...history[history.length - 1] } : null;
  let availability = null;
  let updatedAt = latest && latest.ts ? new Date(latest.ts).toISOString() : null;
  let lastSavedHistoryMs = 0;
  let lastManualRefreshMs = 0;
  let lastError = null;
  let connected = false;
  let stopped = false;

  let socket = null;
  let rxBuf = Buffer.alloc(0);
  let nextPacketId = 1;
  let reconnectDelayMs = 2000;
  let reconnectTimer = null;
  let pingTimer = null;

  function defaultConfig() {
    const siteConfig = loadSiteConfigSafe();
    const ep = (siteConfig && siteConfig.endpoints) || {};
    const siteHost = String(ep.mqttFallbackHost || ep.upstreamIp || ep.mqttPrimaryHost || "").trim();
    const siteTopic = String(siteConfig.energyTopic || "").trim();
    return {
      enabled: process.env.MQTT_ENERGY_ENABLED !== "false",
      host: (process.env.MQTT_BROKER_HOST || siteHost || "127.0.0.1").trim(),
      port: parseInt(process.env.MQTT_BROKER_PORT || "1883", 10) || 1883,
      topic: (process.env.MQTT_ENERGY_TOPIC || siteTopic || "zigbee2mqtt/cluster-power").trim(),
      ratePerKwh: parseFloat(process.env.ENERGY_RATE_KWH || "0.16") || 0.16,
    };
  }

  function loadConfig() {
    const def = defaultConfig();
    const saved = readJsonSafe(configFile, {});
    if (!saved || typeof saved !== "object") return def;
    return {
      enabled: typeof saved.enabled === "boolean" ? saved.enabled : def.enabled,
      host: typeof saved.host === "string" && saved.host.trim() ? saved.host.trim() : def.host,
      port: Number(saved.port) > 0 && Number(saved.port) < 65536 ? Number(saved.port) : def.port,
      topic: typeof saved.topic === "string" && saved.topic.trim() ? saved.topic.trim() : def.topic,
      ratePerKwh:
        typeof saved.ratePerKwh === "number" && saved.ratePerKwh >= 0 ? saved.ratePerKwh : def.ratePerKwh,
    };
  }

  function loadHistory() {
    const raw = readJsonSafe(historyFile, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter((x) => x && typeof x === "object" && typeof x.ts === "number").slice(-MAX_HISTORY);
  }

  function persistHistory(force = false) {
    const now = Date.now();
    if (!force && now - lastSavedHistoryMs < SAVE_THROTTLE_MS) return;
    lastSavedHistoryMs = now;
    writeJsonAtomic(historyFile, history);
  }

  function clearConnectionTimers() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function scheduleReconnect() {
    if (stopped || !config.enabled || reconnectTimer) return;
    const delay = reconnectDelayMs;
    reconnectDelayMs = delay < 5000 ? 5000 : delay < 15000 ? 15000 : 30000;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function handleTelemetryPayload(msgStr) {
    let data;
    try {
      data = JSON.parse(msgStr);
    } catch {
      return;
    }
    if (!data || typeof data !== "object") return;
    const now = Date.now();
    updatedAt = new Date(now).toISOString();
    latest = {
      power: typeof data.power === "number" ? data.power : latest ? latest.power : null,
      voltage: typeof data.voltage === "number" ? data.voltage : latest ? latest.voltage : null,
      current: typeof data.current === "number" ? data.current : latest ? latest.current : null,
      energy: typeof data.energy === "number" ? data.energy : latest ? latest.energy : null,
      power_factor: typeof data.power_factor === "number" ? data.power_factor : latest ? latest.power_factor : null,
      ac_frequency: typeof data.ac_frequency === "number" ? data.ac_frequency : latest ? latest.ac_frequency : null,
      state: typeof data.state === "string" ? data.state : latest ? latest.state : null,
      linkquality: typeof data.linkquality === "number" ? data.linkquality : latest ? latest.linkquality : null,
      last_seen: typeof data.last_seen === "string" ? data.last_seen : updatedAt,
      update_available: Boolean(data.update_available),
    };
    if (availability === null) availability = "online";

    if (typeof latest.power === "number") {
      const prev = history.length ? history[history.length - 1] : null;
      const shouldAppend =
        !prev || now - prev.ts >= 10000 || (typeof prev.power === "number" && Math.abs(latest.power - prev.power) >= 1);
      if (shouldAppend) {
        history.push({
          ts: now,
          power: latest.power,
          voltage: latest.voltage,
          current: latest.current,
          energy: latest.energy,
          power_factor: latest.power_factor,
          linkquality: latest.linkquality,
          state: latest.state,
        });
        if (history.length > MAX_HISTORY) {
          history = history.slice(-MAX_HISTORY);
        }
        persistHistory(false);
      }
    }
  }

  function handleAvailabilityPayload(msgStr) {
    try {
      const obj = JSON.parse(msgStr);
      if (obj && typeof obj.state === "string") {
        availability = obj.state;
        return;
      }
    } catch {
      // plain string fallback
    }
    const s = String(msgStr || "").trim();
    if (s) availability = s;
  }

  function processPackets() {
    while (rxBuf.length >= 2) {
      const headerByte = rxBuf[0];
      const type = headerByte >> 4;
      const flags = headerByte & 0x0f;

      let mul = 1;
      let remLen = 0;
      let idx = 1;
      let complete = false;
      while (idx < rxBuf.length) {
        const b = rxBuf[idx++];
        remLen += (b & 127) * mul;
        mul *= 128;
        if ((b & 128) === 0) {
          complete = true;
          break;
        }
        if (idx > 5) {
          rxBuf = Buffer.alloc(0);
          return;
        }
      }
      if (!complete || rxBuf.length < idx + remLen) break;

      const pkt = rxBuf.slice(idx, idx + remLen);
      rxBuf = rxBuf.slice(idx + remLen);

      if (type === 2 && pkt.length >= 2) {
        const rc = pkt[1];
        if (rc === 0) {
          connected = true;
          reconnectDelayMs = 2000;
          lastError = null;
          const pid = nextPacketId++ & 0xffff || 1;
          try {
            socket.write(buildSubscribePacket(pid, [config.topic, `${config.topic}/availability`]));
          } catch (err) {
            lastError = err.message;
          }
        } else {
          lastError = `MQTT CONNACK error code ${rc}`;
          try {
            socket.destroy();
          } catch {}
        }
      } else if (type === 3 && pkt.length >= 2) {
        const qos = (flags & 0x06) >> 1;
        const tlen = pkt.readUInt16BE(0);
        if (2 + tlen > pkt.length) continue;
        const topic = pkt.slice(2, 2 + tlen).toString("utf8");
        let offset = 2 + tlen;
        if (qos > 0) {
          if (offset + 2 > pkt.length) continue;
          const pid = pkt.readUInt16BE(offset);
          offset += 2;
          if (qos === 1 && socket && !socket.destroyed) {
            try {
              socket.write(buildPubackPacket(pid));
            } catch {}
          }
        }
        const payload = pkt.slice(offset).toString("utf8");
        if (topic === config.topic) {
          handleTelemetryPayload(payload);
        } else if (topic === `${config.topic}/availability`) {
          handleAvailabilityPayload(payload);
        }
      }
    }
  }

  function disconnectSocket() {
    connected = false;
    clearConnectionTimers();
    if (socket) {
      socket.removeAllListeners();
      try {
        socket.destroy();
      } catch {}
      socket = null;
    }
    rxBuf = Buffer.alloc(0);
  }

  function connect() {
    if (stopped || !config.enabled) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    disconnectSocket();

    const cid = `pocket-cloud-${String(nodeId || "node").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20)}-${Math.floor(Math.random() * 10000)}`;
    const s = net.createConnection({ host: config.host, port: config.port, timeout: 10000 }, () => {
      try {
        s.setTimeout(0);
        s.write(buildConnectPacket(cid, 60));
        pingTimer = setInterval(() => {
          if (socket && !socket.destroyed && connected) {
            try {
              socket.write(Buffer.from([0xc0, 0x00]));
            } catch {}
          }
        }, PING_INTERVAL_MS);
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
      lastError = "MQTT socket timeout";
      try {
        s.destroy();
      } catch {}
    });

    s.on("error", (err) => {
      lastError = err.message;
    });

    s.on("close", () => {
      connected = false;
      clearConnectionTimers();
      if (socket === s) socket = null;
      scheduleReconnect();
    });
  }

  function refreshNow() {
    if (!config.enabled) {
      return { ok: false, error: "Energy monitor disabled" };
    }
    if (!connected || !socket || socket.destroyed) {
      connect();
      return { ok: true, reconnecting: true };
    }
    const now = Date.now();
    const elapsed = now - lastManualRefreshMs;
    if (lastManualRefreshMs > 0 && elapsed < REFRESH_COOLDOWN_MS) {
      return { ok: true, throttled: true, nextAllowedInMs: REFRESH_COOLDOWN_MS - elapsed };
    }
    try {
      lastManualRefreshMs = now;
      socket.write(buildPublishPacket(`${config.topic}/get`, JSON.stringify({ state: "" })));
      return { ok: true, requested: `${config.topic}/get` };
    } catch (err) {
      lastError = err.message;
      return { ok: false, error: err.message };
    }
  }

  function getStats(extraStats = {}) {
    const powers = history.map((h) => h.power).filter((p) => typeof p === "number");
    if (latest && typeof latest.power === "number" && !powers.length) {
      powers.push(latest.power);
    }
    const sampleCount = powers.length;
    const avgPowerW = sampleCount
      ? Number((powers.reduce((a, b) => a + b, 0) / sampleCount).toFixed(2))
      : null;
    const minPowerW = sampleCount ? Number(Math.min(...powers).toFixed(2)) : null;
    const maxPowerW = sampleCount ? Number(Math.max(...powers).toFixed(2)) : null;

    const refWatts =
      sampleCount >= 3 && avgPowerW !== null
        ? avgPowerW
        : latest && typeof latest.power === "number"
          ? latest.power
          : avgPowerW;
    const estDailyKwh = refWatts !== null ? Number(((refWatts * 24) / 1000).toFixed(3)) : null;
    const estMonthlyKwh = estDailyKwh !== null ? Number((estDailyKwh * 30).toFixed(2)) : null;
    const estYearlyKwh = estDailyKwh !== null ? Number((estDailyKwh * 365).toFixed(1)) : null;
    const rate = typeof config.ratePerKwh === "number" ? config.ratePerKwh : 0.16;
    const estDailyCostUsd = estDailyKwh !== null ? Number((estDailyKwh * rate).toFixed(3)) : null;
    const estMonthlyCostUsd = estMonthlyKwh !== null ? Number((estMonthlyKwh * rate).toFixed(2)) : null;
    const estYearlyCostUsd = estYearlyKwh !== null ? Number((estYearlyKwh * rate).toFixed(2)) : null;

    const totalCores = Number(extraStats.totalCores || 0);
    const onlineNodes = Number(extraStats.onlineNodes || 0);
    const liveW = latest && typeof latest.power === "number" ? latest.power : null;
    const savedKwhYearRaw = refWatts !== null ? ((100 - refWatts) * 24 * 365) / 1000 : null;

    return {
      sampleCount,
      avgPowerW,
      minPowerW,
      maxPowerW,
      refWatts,
      estDailyKwh,
      estMonthlyKwh,
      estYearlyKwh,
      estDailyCostUsd,
      estMonthlyCostUsd,
      estYearlyCostUsd,
      ledBulbEquiv: liveW !== null ? Number((liveW / 9).toFixed(1)) : null,
      estVs100wSavedKwhYear: savedKwhYearRaw !== null ? Math.max(0, Number(savedKwhYearRaw.toFixed(0))) : null,
      estVs100wSavedUsdYear: savedKwhYearRaw !== null ? Math.max(0, Number((savedKwhYearRaw * rate).toFixed(2))) : null,
      wattsPerCore: liveW !== null && totalCores > 0 ? Number((liveW / totalCores).toFixed(2)) : null,
      wattsPerNode: liveW !== null && onlineNodes > 0 ? Number((liveW / onlineNodes).toFixed(2)) : null,
    };
  }

  function getSnapshot(extraStats = {}) {
    const topicParts = String(config.topic || "").split("/").filter(Boolean);
    const device = topicParts.length ? topicParts[topicParts.length - 1] : "cluster-power";
    return {
      ok: true,
      enabled: config.enabled,
      connected,
      broker: `${config.host}:${config.port}`,
      host: config.host,
      port: config.port,
      topic: config.topic,
      device,
      availability,
      ratePerKwh: config.ratePerKwh,
      readOnly: true,
      current: latest,
      stats: getStats(extraStats),
      history: history.slice(-120),
      updatedAt,
      lastError,
    };
  }

  function updateConfig(patch = {}) {
    const next = { ...config };
    let reconnectNeeded = false;
    if (typeof patch.enabled === "boolean" && patch.enabled !== next.enabled) {
      next.enabled = patch.enabled;
      reconnectNeeded = true;
    }
    if (typeof patch.host === "string" && patch.host.trim() && patch.host.trim() !== next.host) {
      next.host = patch.host.trim();
      reconnectNeeded = true;
    }
    if (patch.port !== undefined) {
      const p = parseInt(patch.port, 10);
      if (p > 0 && p < 65536 && p !== next.port) {
        next.port = p;
        reconnectNeeded = true;
      }
    }
    if (typeof patch.topic === "string" && patch.topic.trim() && patch.topic.trim() !== next.topic) {
      next.topic = patch.topic.trim();
      history = [];
      latest = null;
      availability = null;
      reconnectNeeded = true;
    }
    if (patch.ratePerKwh !== undefined) {
      const r = parseFloat(patch.ratePerKwh);
      if (!Number.isNaN(r) && r >= 0) next.ratePerKwh = r;
    }
    config = next;
    writeJsonAtomic(configFile, config);
    if (!config.enabled) {
      disconnectSocket();
    } else if (reconnectNeeded) {
      reconnectDelayMs = 2000;
      connect();
    }
    return getSnapshot();
  }

  function start() {
    stopped = false;
    if (config.enabled) {
      log(`[energy] Connecting MQTT to ${config.host}:${config.port} topic=${config.topic}`);
      connect();
    }
  }

  function stop() {
    stopped = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    persistHistory(true);
    disconnectSocket();
  }

  return {
    start,
    stop,
    refreshNow,
    getSnapshot,
    getConfig: () => ({ ...config }),
    updateConfig,
  };
}

module.exports = { createEnergyMonitor };
