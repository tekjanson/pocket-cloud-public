"use strict";

const assert = require("assert");
const net = require("net");
const { mqttWire, createBusClient, createEventEnvelope, TOPIC_ROOT } = require("../index");

function decodeMqttString(buf, offset) {
  const len = buf.readUInt16BE(offset);
  const str = buf.subarray(offset + 2, offset + 2 + len).toString("utf8");
  return { str, nextOffset: offset + 2 + len };
}

function createMockMqttBroker() {
  const clients = new Set();
  const retained = new Map(); // topic -> { topic, payload, qos }

  function sendPublishToClient(client, topic, payloadBuf, qos = 0, retainFlag = false) {
    if (!client.socket || client.socket.destroyed) return;
    const pkt = mqttWire.buildPublishPacket(topic, payloadBuf, {
      retain: retainFlag,
      qos,
      packetId: qos > 0 ? client.nextPid++ : null,
    });
    try {
      client.socket.write(pkt);
    } catch {}
  }

  function broadcastPublish(topic, payloadBuf, retain, sourceClient) {
    if (retain) {
      if (!payloadBuf || payloadBuf.length === 0) {
        retained.delete(topic);
      } else {
        retained.set(topic, { topic, payload: Buffer.from(payloadBuf) });
      }
    }
    for (const c of clients) {
      for (const filter of c.subscriptions) {
        if (mqttWire.matchTopic(filter, topic)) {
          sendPublishToClient(c, topic, payloadBuf, 0, false);
          break;
        }
      }
    }
  }

  const server = net.createServer((socket) => {
    const client = {
      socket,
      clientId: null,
      will: null,
      cleanDisconnect: false,
      subscriptions: new Set(),
      nextPid: 1,
      rxBuf: Buffer.alloc(0),
    };
    clients.add(client);

    socket.on("data", (chunk) => {
      client.rxBuf = Buffer.concat([client.rxBuf, chunk]);
      while (client.rxBuf.length >= 2) {
        const hdr = client.rxBuf[0];
        const type = hdr >> 4;
        const flags = hdr & 0x0f;
        let mul = 1;
        let remLen = 0;
        let idx = 1;
        let done = false;
        while (idx < client.rxBuf.length) {
          const b = client.rxBuf[idx++];
          remLen += (b & 127) * mul;
          mul *= 128;
          if ((b & 128) === 0) {
            done = true;
            break;
          }
        }
        if (!done || client.rxBuf.length < idx + remLen) break;
        const body = client.rxBuf.subarray(idx, idx + remLen);
        client.rxBuf = client.rxBuf.subarray(idx + remLen);

        if (type === 1) {
          // CONNECT
          const proto = decodeMqttString(body, 0);
          let off = proto.nextOffset + 1; // level
          const connectFlags = body[off++];
          off += 2; // keepAlive
          const cid = decodeMqttString(body, off);
          client.clientId = cid.str;
          off = cid.nextOffset;
          if (connectFlags & 0x04) {
            const wt = decodeMqttString(body, off);
            off = wt.nextOffset;
            const wm = decodeMqttString(body, off);
            off = wm.nextOffset;
            client.will = {
              topic: wt.str,
              payload: Buffer.from(wm.str, "utf8"),
              retain: Boolean(connectFlags & 0x20),
            };
          }
          socket.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        } else if (type === 3) {
          // PUBLISH
          const qos = (flags & 0x06) >> 1;
          const retain = Boolean(flags & 0x01);
          const t = decodeMqttString(body, 0);
          let off = t.nextOffset;
          let pid = null;
          if (qos > 0) {
            pid = body.readUInt16BE(off);
            off += 2;
          }
          const payloadBuf = body.subarray(off);
          if (qos === 1 && pid !== null) {
            socket.write(mqttWire.buildPubackPacket(pid));
          }
          broadcastPublish(t.str, payloadBuf, retain, client);
        } else if (type === 8) {
          // SUBSCRIBE
          const pid = body.readUInt16BE(0);
          let off = 2;
          const granted = [];
          const newFilters = [];
          while (off < body.length) {
            const tf = decodeMqttString(body, off);
            off = tf.nextOffset;
            const q = body[off++];
            client.subscriptions.add(tf.str);
            newFilters.push(tf.str);
            granted.push(q);
          }
          const suback = Buffer.concat([
            Buffer.from([0x90]),
            mqttWire.encodeRemainingLength(2 + granted.length),
            Buffer.from([(pid >> 8) & 0xff, pid & 0xff]),
            Buffer.from(granted),
          ]);
          socket.write(suback);
          for (const ret of retained.values()) {
            for (const f of newFilters) {
              if (mqttWire.matchTopic(f, ret.topic)) {
                sendPublishToClient(client, ret.topic, ret.payload, 0, true);
                break;
              }
            }
          }
        } else if (type === 10) {
          // UNSUBSCRIBE
          const pid = body.readUInt16BE(0);
          let off = 2;
          while (off < body.length) {
            const tf = decodeMqttString(body, off);
            off = tf.nextOffset;
            client.subscriptions.delete(tf.str);
          }
          socket.write(Buffer.from([0xb0, 0x02, (pid >> 8) & 0xff, pid & 0xff]));
        } else if (type === 12) {
          // PINGREQ
          socket.write(Buffer.from([0xd0, 0x00]));
        } else if (type === 14) {
          // DISCONNECT
          client.cleanDisconnect = true;
          socket.end();
        }
      }
    });

    socket.on("close", () => {
      clients.delete(client);
      if (!client.cleanDisconnect && client.will) {
        broadcastPublish(client.will.topic, client.will.payload, client.will.retain, client);
      }
    });
  });

  return {
    listen: () =>
      new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve(server.address().port));
      }),
    close: () =>
      new Promise((resolve) => {
        for (const c of clients) {
          try {
            c.socket.destroy();
          } catch {}
        }
        server.close(resolve);
      }),
    dropClientByPrefix: (prefix) => {
      for (const c of clients) {
        if (c.clientId && c.clientId.startsWith(prefix)) {
          c.socket.destroy();
        }
      }
    },
    getRetained: (topic) => retained.get(topic) || null,
  };
}

function waitFor(fn, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const val = fn();
      if (val) return resolve(val);
      if (Date.now() - start > timeoutMs) return reject(new Error("waitFor timed out"));
      setTimeout(check, 25);
    };
    check();
  });
}

function runWireUnitTests() {
  assert.strictEqual(mqttWire.matchTopic("pocketcloud/v1/apps/+/+/status", "pocketcloud/v1/apps/disc-caster/status"), false);
  assert.strictEqual(mqttWire.matchTopic("pocketcloud/v1/apps/+/+/status", "pocketcloud/v1/apps/disc-caster/mac1/status"), true);
  assert.strictEqual(mqttWire.matchTopic("pocketcloud/v1/events/#", "pocketcloud/v1/events/media/disc-caster/playback_started"), true);
  assert.strictEqual(mqttWire.matchTopic("#", "$SYS/broker/clients"), false);
  assert.strictEqual(mqttWire.matchTopic("$SYS/#", "$SYS/broker/clients"), true);
  assert.strictEqual(mqttWire.matchTopic("zigbee2mqtt/+", "zigbee2mqtt/Kitchen sink light"), true);
  assert.strictEqual(mqttWire.matchTopic("zigbee2mqtt/+", "zigbee2mqtt/Kitchen sink light/set"), false);

  const conPkt = mqttWire.buildConnectPacket("cid1", {
    keepAliveSec: 30,
    will: { topic: "a/b", message: '{"status":"offline"}', retain: true, qos: 1 },
  });
  assert.strictEqual(conPkt[0], 0x10);

  const pubPkt = mqttWire.buildPublishPacket("pocketcloud/v1/state/test", { ok: true }, { retain: true, qos: 1, packetId: 42 });
  const parsed = mqttWire.parsePacketsFromBuffer(pubPkt);
  assert.strictEqual(parsed.packets.length, 1);
  assert.strictEqual(parsed.packets[0].retain, true);
  assert.strictEqual(parsed.packets[0].qos, 1);
  assert.strictEqual(parsed.packets[0].packetId, 42);
  assert.strictEqual(parsed.packets[0].topic, "pocketcloud/v1/state/test");

  const env = createEventEnvelope({
    app: "disc-caster",
    instanceId: "mac",
    domain: "media",
    type: "playback_paused",
    actor: "user",
    roomId: "sitting_room",
    summary: "Paused DVD",
  });
  assert.strictEqual(env.v, 1);
  assert.strictEqual(env.domain, "media");
  assert.strictEqual(env.actor, "user");
  assert.strictEqual(env.roomId, "sitting_room");
  assert.ok(env.id.startsWith("evt_"));
}

async function runIntegrationTests() {
  const broker = createMockMqttBroker();
  const port = await broker.listen();

  const observerMsgs = [];
  const observer = createBusClient({
    app: "mqtt-profiler",
    instanceId: "obs",
    primaryHost: "127.0.0.1",
    fallbackHost: "127.0.0.1",
    port,
    readOnly: true,
    autoDiscover: false,
    subscribeTopics: [`${TOPIC_ROOT}/#`],
  });

  // Strict readOnly verification
  assert.strictEqual(observer.publish, undefined);
  assert.strictEqual(observer.emitEvent, undefined);
  assert.strictEqual(observer.sendCommand, undefined);
  assert.strictEqual(observer.setState, undefined);
  assert.strictEqual(observer.onCommand, undefined);

  observer.on("message", (m) => observerMsgs.push(m));
  observer.start();

  const producer = createBusClient({
    app: "disc-caster",
    instanceId: "mac-1",
    nodeId: "mac-host-1",
    version: "1.0.0",
    primaryHost: "127.0.0.1",
    fallbackHost: "127.0.0.1",
    port,
    autoDiscover: false,
  });

  // Queue an offline event before start
  const offlineRes = producer.emitEvent("media", "queued_boot", { summary: "Queued before connect" });
  assert.strictEqual(offlineRes.queued, true);

  let cmdHandled = null;
  producer.onCommand("media", "disc-caster", async (action, params) => {
    cmdHandled = { action, params };
    return { paused: true, action };
  });

  producer.start();

  await waitFor(() => producer.getSnapshot().connected && observer.getSnapshot().connected);

  // Verify LWT presence online + queued event flushed
  await waitFor(() =>
    observerMsgs.find((m) => m.topic === `${TOPIC_ROOT}/apps/disc-caster/mac-1/status` && m.json && m.json.status === "online")
  );
  await waitFor(() =>
    observerMsgs.find((m) => m.topic === `${TOPIC_ROOT}/events/media/disc-caster/queued_boot`)
  );

  // Verify retained state set + clear
  producer.setState("media/sessions/s1", { sessionId: "s1", state: "playing" }, { retain: true });
  await waitFor(() => broker.getRetained(`${TOPIC_ROOT}/media/sessions/s1`));
  producer.clearState("media/sessions/s1");
  await waitFor(() => !broker.getRetained(`${TOPIC_ROOT}/media/sessions/s1`));

  // Verify sendCommand + onCommand waitForReply roundtrip
  const commander = createBusClient({
    app: "home-hub",
    instanceId: "hub-1",
    primaryHost: "127.0.0.1",
    fallbackHost: "127.0.0.1",
    port,
    autoDiscover: false,
  });
  commander.start();
  await waitFor(() => commander.getSnapshot().connected);

  const reply = await commander.sendCommand("media", "disc-caster", "pause", { targetId: "media-box-1" }, { waitForReply: true, timeoutMs: 3000 });
  assert.strictEqual(reply.ok, true);
  assert.strictEqual(reply.result.paused, true);
  assert.strictEqual(cmdHandled.action, "pause");
  assert.strictEqual(cmdHandled.params.targetId, "media-box-1");

  // Verify ungraceful socket drop triggers MQTT LWT offline message
  broker.dropClientByPrefix("disc-caster");
  await waitFor(() =>
    observerMsgs.find((m) => m.topic === `${TOPIC_ROOT}/apps/disc-caster/mac-1/status` && m.json && m.json.status === "offline")
  );

  producer.stop();
  commander.stop();
  observer.stop();
  await broker.close();
}

runWireUnitTests();
runIntegrationTests()
  .then(() => {
    console.log("[PASS] shared/event-bus unit & integration tests PASSED");
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
