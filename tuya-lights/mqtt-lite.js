"use strict";

const net = require("net");
const EventEmitter = require("events");

function encodeRemainingLength(len) {
  const bytes = [];
  let x = Math.max(0, Number(len) || 0);
  do {
    let encoded = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encoded |= 128;
    bytes.push(encoded);
  } while (x > 0);
  return Buffer.from(bytes);
}

function encodeMqttString(str) {
  const buf = Buffer.from(String(str === undefined || str === null ? "" : str), "utf8");
  const len = Buffer.allocUnsafe(2);
  len.writeUInt16BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

function buildConnectPacket(clientId, { keepAliveSec = 30, cleanSession = true, will = null } = {}) {
  let connectFlags = cleanSession ? 0x02 : 0x00;
  const payloadParts = [encodeMqttString(clientId)];
  if (will && will.topic) {
    const willQos = Number(will.qos) === 1 ? 1 : 0;
    connectFlags |= 0x04 | ((willQos & 0x03) << 3);
    if (will.retain) connectFlags |= 0x20;
    const msg = typeof will.message === "string"
      ? will.message
      : (will.message == null ? "" : JSON.stringify(will.message));
    payloadParts.push(encodeMqttString(will.topic), encodeMqttString(msg));
  }
  const vh = Buffer.concat([
    encodeMqttString("MQTT"),
    Buffer.from([0x04, connectFlags, (keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff]),
  ]);
  const pl = Buffer.concat(payloadParts);
  return Buffer.concat([Buffer.from([0x10]), encodeRemainingLength(vh.length + pl.length), vh, pl]);
}

function buildSubscribePacket(packetId, topics) {
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  const parts = [pid];
  for (const t of (Array.isArray(topics) ? topics : [topics])) {
    if (!t) continue;
    parts.push(encodeMqttString(t), Buffer.from([0x00]));
  }
  const pl = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([0x82]), encodeRemainingLength(pl.length), pl]);
}

function buildPublishPacket(topic, message, { retain = false, qos = 0, packetId = 1 } = {}) {
  const tb = encodeMqttString(topic);
  let mb;
  if (Buffer.isBuffer(message)) mb = message;
  else if (message === undefined || message === null) mb = Buffer.alloc(0);
  else if (typeof message === "string") mb = Buffer.from(message, "utf8");
  else mb = Buffer.from(JSON.stringify(message), "utf8");

  const parts = [tb];
  if (qos > 0) {
    const pid = Buffer.allocUnsafe(2);
    pid.writeUInt16BE(packetId & 0xffff || 1, 0);
    parts.push(pid);
  }
  parts.push(mb);
  const pl = Buffer.concat(parts);
  const hdr = 0x30 | ((qos & 0x03) << 1) | (retain ? 0x01 : 0x00);
  return Buffer.concat([Buffer.from([hdr]), encodeRemainingLength(pl.length), pl]);
}

function buildPubackPacket(packetId) {
  const buf = Buffer.allocUnsafe(4);
  buf[0] = 0x40;
  buf[1] = 0x02;
  buf.writeUInt16BE(packetId & 0xffff, 2);
  return buf;
}

function parsePacketsFromBuffer(rxBuf) {
  const packets = [];
  let offset = 0;
  while (rxBuf.length - offset >= 2) {
    const headerByte = rxBuf[offset];
    const type = headerByte >> 4;
    const flags = headerByte & 0x0f;
    let mul = 1;
    let remLen = 0;
    let idx = offset + 1;
    let complete = false;
    while (idx < rxBuf.length) {
      const b = rxBuf[idx++];
      remLen += (b & 127) * mul;
      mul *= 128;
      if ((b & 128) === 0) {
        complete = true;
        break;
      }
      if (idx - offset > 5) {
        return { packets, remainder: Buffer.alloc(0), error: "Malformed MQTT remaining length" };
      }
    }
    if (!complete || rxBuf.length < idx + remLen) break;
    const payload = rxBuf.subarray(idx, idx + remLen);
    offset = idx + remLen;

    if (type === 2 && payload.length >= 2) {
      packets.push({ type: "connack", returnCode: payload[1] });
    } else if (type === 3 && payload.length >= 2) {
      const qos = (flags & 0x06) >> 1;
      const retain = Boolean(flags & 0x01);
      const tlen = payload.readUInt16BE(0);
      if (2 + tlen <= payload.length) {
        const topic = payload.subarray(2, 2 + tlen).toString("utf8");
        let pOff = 2 + tlen;
        let packetId = null;
        if (qos > 0) {
          if (pOff + 2 > payload.length) continue;
          packetId = payload.readUInt16BE(pOff);
          pOff += 2;
        }
        const message = payload.subarray(pOff).toString("utf8");
        packets.push({ type: "publish", qos, retain, packetId, topic, message });
      }
    } else if (type === 13) {
      packets.push({ type: "pingresp" });
    }
  }
  return {
    packets,
    remainder: offset > 0 ? Buffer.from(rxBuf.subarray(offset)) : rxBuf,
    error: null,
  };
}

class MqttLiteClient extends EventEmitter {
  constructor({ hosts = [], port = 1883, clientId, subscriptions = [], will = null, keepAliveSec = 30 } = {}) {
    super();
    this.hosts = (Array.isArray(hosts) ? hosts : [hosts]).map((h) => String(h || "").trim()).filter(Boolean);
    if (!this.hosts.length) this.hosts = ["127.0.0.1"];
    this.port = Number(port) || 1883;
    this.clientId = clientId || `pocket-tuya-${process.pid}`;
    this.subscriptions = Array.isArray(subscriptions) ? subscriptions : [];
    this.will = will;
    this.keepAliveSec = keepAliveSec;

    this.connected = false;
    this.activeHost = null;
    this.lastError = null;
    this._hostIdx = 0;
    this._packetId = 1;
    this._stopped = false;
    this._socket = null;
    this._rxBuf = Buffer.alloc(0);
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._reconnectDelayMs = 1500;
  }

  _nextPacketId() {
    this._packetId = (this._packetId % 65000) + 1;
    return this._packetId;
  }

  start() {
    this._stopped = false;
    this._connect();
  }

  stop() {
    this._stopped = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._clearPing();
    if (this._socket) {
      try {
        if (this.connected) this._socket.write(Buffer.from([0xe0, 0x00]));
      } catch {}
      try {
        this._socket.destroy();
      } catch {}
      this._socket = null;
    }
    this.connected = false;
  }

  publish(topic, payload, { retain = false, qos = 0 } = {}) {
    if (!this.connected || !this._socket || this._socket.destroyed) {
      return { ok: false, error: "MQTT not connected" };
    }
    try {
      const pkt = buildPublishPacket(topic, payload, {
        retain,
        qos,
        packetId: qos > 0 ? this._nextPacketId() : 1,
      });
      this._socket.write(pkt);
      return { ok: true, topic };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  _clearPing() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this._stopped || this._reconnectTimer) return;
    this._hostIdx = (this._hostIdx + 1) % this.hosts.length;
    const delay = this._reconnectDelayMs;
    this._reconnectDelayMs = Math.min(15000, Math.round(this._reconnectDelayMs * 1.5));
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connect();
    }, delay);
  }

  _connect() {
    if (this._stopped) return;
    if (this._socket) {
      try {
        this._socket.destroy();
      } catch {}
      this._socket = null;
    }
    this._clearPing();
    this.connected = false;
    this._rxBuf = Buffer.alloc(0);

    const host = this.hosts[this._hostIdx % this.hosts.length];
    const sock = net.createConnection({ host, port: this.port });
    sock.setNoDelay(true);
    this._socket = sock;

    const connTimeout = setTimeout(() => {
      if (!this.connected && sock === this._socket) {
        this.lastError = `MQTT connect timeout (${host}:${this.port})`;
        try {
          sock.destroy();
        } catch {}
      }
    }, 6000);

    sock.on("connect", () => {
      clearTimeout(connTimeout);
      if (sock !== this._socket) return;
      try {
        sock.write(buildConnectPacket(this.clientId, { keepAliveSec: this.keepAliveSec, will: this.will }));
      } catch (err) {
        this.lastError = err.message;
        try {
          sock.destroy();
        } catch {}
      }
    });

    sock.on("data", (chunk) => {
      if (sock !== this._socket) return;
      this._rxBuf = Buffer.concat([this._rxBuf, chunk]);
      const parsed = parsePacketsFromBuffer(this._rxBuf);
      this._rxBuf = parsed.remainder;
      if (parsed.error) {
        this.lastError = parsed.error;
        try {
          sock.destroy();
        } catch {}
        return;
      }
      for (const pkt of parsed.packets) {
        if (pkt.type === "connack") {
          if (pkt.returnCode === 0) {
            this.connected = true;
            this.activeHost = host;
            this.lastError = null;
            this._reconnectDelayMs = 1500;
            if (this.subscriptions.length) {
              try {
                sock.write(buildSubscribePacket(this._nextPacketId(), this.subscriptions));
              } catch {}
            }
            this._pingTimer = setInterval(() => {
              if (this.connected && this._socket && !this._socket.destroyed) {
                try {
                  this._socket.write(Buffer.from([0xc0, 0x00]));
                } catch {}
              }
            }, Math.max(8000, Math.floor((this.keepAliveSec * 1000) / 2)));
            this.emit("connected", host);
          } else {
            this.lastError = `MQTT CONNACK code ${pkt.returnCode}`;
            try {
              sock.destroy();
            } catch {}
          }
        } else if (pkt.type === "publish") {
          if (pkt.qos === 1 && pkt.packetId != null) {
            try {
              sock.write(buildPubackPacket(pkt.packetId));
            } catch {}
          }
          this.emit("message", pkt.topic, pkt.message);
        }
      }
    });

    sock.on("error", (err) => {
      clearTimeout(connTimeout);
      this.lastError = err.message;
    });

    sock.on("close", () => {
      clearTimeout(connTimeout);
      this._clearPing();
      const wasConnected = this.connected;
      this.connected = false;
      if (sock === this._socket) {
        this._socket = null;
        if (wasConnected) this.emit("disconnected", host);
        this._scheduleReconnect();
      }
    });
  }
}

module.exports = {
  MqttLiteClient,
  buildConnectPacket,
  buildSubscribePacket,
  buildPublishPacket,
  parsePacketsFromBuffer,
};
