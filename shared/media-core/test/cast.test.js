"use strict";

const assert = require("assert");
const crypto = require("crypto");
const tls = require("tls");
const { execFileSync } = require("child_process");

const castv2 = require("../targets/castv2-client");
const castDiscovery = require("../targets/cast-discovery");
const castDriver = require("../targets/cast-driver");

function encodeDnsName(name) {
  return Buffer.concat([
    ...name.split(".").map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p, "utf8")])),
    Buffer.from([0]),
  ]);
}

function buildMockMdnsResponse({ instanceName, hostName, ip, port, txtMap }) {
  const header = Buffer.from([0x00, 0x00, 0x84, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00]);
  const ptrData = encodeDnsName(instanceName);
  const ptrRr = Buffer.concat([
    encodeDnsName("_googlecast._tcp.local"),
    Buffer.from([0x00, 0x0c, 0x00, 0x01, 0x00, 0x00, 0x00, 0x78]),
    Buffer.from([(ptrData.length >> 8) & 0xff, ptrData.length & 0xff]),
    ptrData,
  ]);
  const srvTarget = encodeDnsName(hostName);
  const srvData = Buffer.concat([Buffer.from([0, 0, 0, 0, (port >> 8) & 0xff, port & 0xff]), srvTarget]);
  const srvRr = Buffer.concat([
    encodeDnsName(instanceName),
    Buffer.from([0x00, 0x21, 0x00, 0x01, 0x00, 0x00, 0x00, 0x78]),
    Buffer.from([(srvData.length >> 8) & 0xff, srvData.length & 0xff]),
    srvData,
  ]);
  const txtBufs = Object.entries(txtMap).map(([k, v]) => {
    const b = Buffer.from(`${k}=${v}`, "utf8");
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  const txtData = Buffer.concat(txtBufs);
  const txtRr = Buffer.concat([
    encodeDnsName(instanceName),
    Buffer.from([0x00, 0x10, 0x00, 0x01, 0x00, 0x00, 0x00, 0x78]),
    Buffer.from([(txtData.length >> 8) & 0xff, txtData.length & 0xff]),
    txtData,
  ]);
  const aData = Buffer.from(ip.split(".").map((x) => parseInt(x, 10)));
  const aRr = Buffer.concat([
    encodeDnsName(hostName),
    Buffer.from([0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x78, 0x00, 0x04]),
    aData,
  ]);
  return Buffer.concat([header, ptrRr, srvRr, txtRr, aRr]);
}

function generateSelfSignedCert() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-cert-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  fs.writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  execFileSync("openssl", [
    "req", "-new", "-x509", "-key", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost",
  ], { stdio: "ignore" });
  const key = fs.readFileSync(keyPath);
  const cert = fs.readFileSync(certPath);
  fs.rmSync(dir, { recursive: true, force: true });
  return { key, cert };
}

async function run() {
  // 1. CastMessage protobuf encode/decode round-trip
  const frame = castv2.encodeCastMessage({
    sourceId: "sender-0",
    destinationId: "transport-1",
    namespace: castv2.NS_MEDIA,
    payload: { type: "GET_STATUS", requestId: 42 },
  });
  const len = frame.readUInt32BE(0);
  assert.strictEqual(len, frame.length - 4);
  const decoded = castv2.decodeCastMessage(frame.slice(4));
  assert.strictEqual(decoded.sourceId, "sender-0");
  assert.strictEqual(decoded.destinationId, "transport-1");
  assert.strictEqual(decoded.namespace, castv2.NS_MEDIA);
  assert.deepStrictEqual(JSON.parse(decoded.payloadUtf8), { type: "GET_STATUS", requestId: 42 });

  // 2. mDNS packet parsing + room inference
  const pkt1 = buildMockMdnsResponse({
    instanceName: "Kitchen-display._googlecast._tcp.local",
    hostName: "kitchen.local",
    ip: "192.0.2.41",
    port: 8009,
    txtMap: { fn: "Kitchen display", md: "Lenovo Smart Display 7", id: "abc123", rs: "" },
  });
  const parsed1 = castDiscovery.parseMdnsPacket(pkt1, "192.0.2.41");
  assert.strictEqual(parsed1.length, 1);
  const norm1 = castDiscovery.normalizeDiscoveredCast(parsed1[0]);
  assert.strictEqual(norm1.id, "cast:kitchen-display");
  assert.strictEqual(norm1.roomId, "kitchen");
  assert.strictEqual(norm1.isGroup, false);

  const pkt2 = buildMockMdnsResponse({
    instanceName: "All-group._googlecast._tcp.local",
    hostName: "bedroom-2.local",
    ip: "192.0.2.155",
    port: 32053,
    txtMap: { fn: "All", md: "Google Cast Group", id: "grp-all", rs: "" },
  });
  const parsed2 = castDiscovery.parseMdnsPacket(pkt2, "192.0.2.155");
  const norm2 = castDiscovery.normalizeDiscoveredCast(parsed2[0]);
  assert.strictEqual(norm2.id, "cast:group-all");
  assert.strictEqual(norm2.isGroup, true);
  assert.strictEqual(norm2.roomId, null);

  const pkt3 = buildMockMdnsResponse({
    instanceName: "Kids-clock._googlecast._tcp.local",
    hostName: "kids-clock.local",
    ip: "192.0.2.156",
    port: 8009,
    txtMap: { fn: "Guest room clock speaker", md: "Lenovo CD-4N341Y", id: "guest-clk", rs: "" },
  });
  const parsed3 = castDiscovery.parseMdnsPacket(pkt3, "192.0.2.156");
  const norm3 = castDiscovery.normalizeDiscoveredCast(parsed3[0]);
  assert.strictEqual(norm3.id, "cast:guest-room-clock-speaker");
  assert.strictEqual(norm3.isGroup, false);
  assert.strictEqual(norm3.roomId, "bedroom_2");

  // 3. Mock TLS Castv2 server end-to-end handshake
  const { key, cert } = generateSelfSignedCert();
  let mockState = {
    vol: 0.5,
    muted: false,
    launched: false,
    playerState: "IDLE",
    currentTime: 0,
    contentId: null,
  };

  const server = tls.createServer({ key, cert }, (sock) => {
    let rx = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 4) {
        const l = rx.readUInt32BE(0);
        if (rx.length < 4 + l) break;
        const msg = castv2.decodeCastMessage(rx.slice(4, 4 + l));
        rx = rx.slice(4 + l);
        const body = msg.payloadUtf8 ? JSON.parse(msg.payloadUtf8) : {};

        const reply = (ns, src, payload) => {
          sock.write(castv2.encodeCastMessage({ sourceId: src, destinationId: msg.sourceId, namespace: ns, payload }));
        };

        if (msg.namespace === castv2.NS_RECEIVER) {
          if (body.type === "GET_STATUS") {
            reply(castv2.NS_RECEIVER, "receiver-0", {
              type: "RECEIVER_STATUS",
              requestId: body.requestId,
              status: {
                volume: { level: mockState.vol, muted: mockState.muted },
                applications: mockState.launched
                  ? [{ appId: "CC1AD845", displayName: "Default Media Receiver", sessionId: "sess-1", transportId: "tr-1", isIdleScreen: false }]
                  : [{ appId: "E8C28D3C", displayName: "Backdrop", sessionId: "bg-1", isIdleScreen: true }],
              },
            });
          } else if (body.type === "SET_VOLUME") {
            if (typeof body.volume.level === "number") mockState.vol = body.volume.level;
            if (typeof body.volume.muted === "boolean") mockState.muted = body.volume.muted;
            reply(castv2.NS_RECEIVER, "receiver-0", {
              type: "RECEIVER_STATUS",
              requestId: body.requestId,
              status: { volume: { level: mockState.vol, muted: mockState.muted }, applications: [] },
            });
          } else if (body.type === "LAUNCH") {
            mockState.launched = true;
            reply(castv2.NS_RECEIVER, "receiver-0", {
              type: "RECEIVER_STATUS",
              requestId: body.requestId,
              status: {
                volume: { level: mockState.vol, muted: mockState.muted },
                applications: [{ appId: "CC1AD845", displayName: "Default Media Receiver", sessionId: "sess-1", transportId: "tr-1", isIdleScreen: false }],
              },
            });
          }
        } else if (msg.namespace === castv2.NS_MEDIA) {
          if (body.type === "LOAD") {
            mockState.playerState = "PLAYING";
            mockState.contentId = body.media.contentId;
            mockState.currentTime = body.currentTime || 0;
          } else if (body.type === "PAUSE") {
            mockState.playerState = "PAUSED";
          } else if (body.type === "PLAY") {
            mockState.playerState = "PLAYING";
          } else if (body.type === "SEEK") {
            mockState.currentTime = body.currentTime;
          } else if (body.type === "STOP") {
            mockState.playerState = "IDLE";
          }
          reply(castv2.NS_MEDIA, "tr-1", {
            type: "MEDIA_STATUS",
            requestId: body.requestId,
            status: [
              {
                mediaSessionId: 99,
                playerState: mockState.playerState,
                currentTime: mockState.currentTime,
                media: { contentId: mockState.contentId, duration: 120, metadata: { title: "Test Song" } },
              },
            ],
          });
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const mockTarget = { id: "cast:test", label: "Test Speaker", host: "127.0.0.1", port };

  try {
    const volRes = await castDriver.setVolume(mockTarget, { volume: 65 });
    assert.strictEqual(volRes.volume, 65);

    const playRes = await castDriver.play(mockTarget, {
      streamUrl: "http://192.0.2.26:3600/sound-caster/stream/track/trk_1",
      media: { title: "Test Track" },
    });
    assert.strictEqual(playRes.ok, true);
    assert.strictEqual(playRes.mediaSessionId, 99);

    const st1 = await castDriver.getStatus(mockTarget);
    assert.strictEqual(st1.playing, true);
    assert.strictEqual(st1.paused, false);

    await castDriver.pause(mockTarget);
    const st2 = await castDriver.getStatus(mockTarget);
    assert.strictEqual(st2.paused, true);

    await castDriver.seek(mockTarget, { positionSec: 42 });
    const st3 = await castDriver.getStatus(mockTarget);
    assert.strictEqual(st3.positionSec, 42);

    await castDriver.stop(mockTarget);
    const st4 = await castDriver.getStatus(mockTarget);
    assert.strictEqual(st4.playing, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log("cast.test.js: all assertions passed");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
