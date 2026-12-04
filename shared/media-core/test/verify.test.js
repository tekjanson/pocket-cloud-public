"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
process.env.POCKET_CLOUD_SITE_CONFIG = "none";
const { mqttWire, createBusClient, TOPIC_ROOT } = require("../../event-bus");
const {
  createProgressStore,
  createMediaCoordinator,
  classifyNodeTarget,
  normalizeMediaItem,
} = require("../index");

function decodeStr(buf, off) {
  const len = buf.readUInt16BE(off);
  return { str: buf.subarray(off + 2, off + 2 + len).toString("utf8"), next: off + 2 + len };
}

function createMockBroker() {
  const clients = new Set();
  const retained = new Map();
  const server = net.createServer((sock) => {
    const c = { sock, subs: new Set(), rx: Buffer.alloc(0), pid: 1 };
    clients.add(c);
    sock.on("data", (chunk) => {
      c.rx = Buffer.concat([c.rx, chunk]);
      while (c.rx.length >= 2) {
        const hdr = c.rx[0];
        const type = hdr >> 4;
        const flags = hdr & 0x0f;
        let mul = 1;
        let rem = 0;
        let idx = 1;
        let done = false;
        while (idx < c.rx.length) {
          const b = c.rx[idx++];
          rem += (b & 127) * mul;
          mul *= 128;
          if ((b & 128) === 0) {
            done = true;
            break;
          }
        }
        if (!done || c.rx.length < idx + rem) break;
        const body = c.rx.subarray(idx, idx + rem);
        c.rx = c.rx.subarray(idx + rem);
        if (type === 1) {
          sock.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        } else if (type === 3) {
          const qos = (flags & 0x06) >> 1;
          const retain = Boolean(flags & 0x01);
          const t = decodeStr(body, 0);
          let off = t.next;
          let pid = null;
          if (qos > 0) {
            pid = body.readUInt16BE(off);
            off += 2;
          }
          const pl = body.subarray(off);
          if (qos === 1 && pid !== null) sock.write(mqttWire.buildPubackPacket(pid));
          if (retain) {
            if (!pl.length) retained.delete(t.str);
            else retained.set(t.str, Buffer.from(pl));
          }
          for (const cl of clients) {
            for (const f of cl.subs) {
              if (mqttWire.matchTopic(f, t.str)) {
                cl.sock.write(mqttWire.buildPublishPacket(t.str, pl, { retain: false, qos: 0 }));
                break;
              }
            }
          }
        } else if (type === 8) {
          const pid = body.readUInt16BE(0);
          let off = 2;
          const granted = [];
          const newF = [];
          while (off < body.length) {
            const tf = decodeStr(body, off);
            off = tf.next;
            granted.push(body[off++]);
            c.subs.add(tf.str);
            newF.push(tf.str);
          }
          sock.write(Buffer.concat([Buffer.from([0x90]), mqttWire.encodeRemainingLength(2 + granted.length), Buffer.from([(pid >> 8) & 0xff, pid & 0xff]), Buffer.from(granted)]));
          for (const [rt, rpl] of retained.entries()) {
            for (const f of newF) {
              if (mqttWire.matchTopic(f, rt)) {
                sock.write(mqttWire.buildPublishPacket(rt, rpl, { retain: true, qos: 0 }));
                break;
              }
            }
          }
        } else if (type === 12) {
          sock.write(Buffer.from([0xd0, 0x00]));
        } else if (type === 14) {
          sock.end();
        }
      }
    });
    sock.on("close", () => clients.delete(c));
  });
  return {
    listen: () => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port))),
    close: () =>
      new Promise((r) => {
        for (const c of clients) try { c.sock.destroy(); } catch {}
        server.close(r);
      }),
    retained,
  };
}

function waitFor(fn, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const v = fn();
      if (v) return resolve(v);
      if (Date.now() - start > timeoutMs) return reject(new Error("waitFor timed out"));
      setTimeout(tick, 20);
    };
    tick();
  });
}

function runUnitTests() {
  // Room enrichment
  const kodiTarget = classifyNodeTarget(
    {
      nodeId: "media-box-1",
      platform: "linux",
      online: true,
      capabilities: ["kodi", "tv"],
      roles: ["tv"],
    },
    { "media-box-1": "sitting_room" }
  );
  assert.strictEqual(kodiTarget.roomId, "sitting_room");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "media-core-unit-"));
  const storePath = path.join(tmpDir, "progress.json");
  try {
    const ps = createProgressStore({ provider: "disc-caster", storePath });
    const movie = normalizeMediaItem({
      mediaId: "dvd:dino:abc123:t1",
      containerId: "dvd:dino:abc123",
      provider: "disc-caster",
      mediaKind: "video",
      sourceKind: "live-disc",
      timelineOwner: "source",
      title: "Dinosaur Movie",
      durationSec: 4000,
    });

    // Below minRecordSec (15s) -> ignored when not forced
    assert.strictEqual(ps.recordProgress(movie, { positionSec: 8, durationSec: 4000 }), null);

    // At 1200s -> saved with rewind cushion (-5s = 1195s)
    const rec = ps.recordProgress(movie, { positionSec: 1200, durationSec: 4000, targetId: "media-box-1", roomId: "sitting_room", force: true });
    assert.strictEqual(rec.positionSec, 1200);
    assert.strictEqual(rec.completed, false);
    const off = ps.getResumeOffset(movie.mediaId);
    assert.strictEqual(off.resumable, true);
    assert.strictEqual(off.resumeSec, 1195);

    // Reload from disk verifies durability
    const ps2 = createProgressStore({ provider: "disc-caster", storePath });
    assert.strictEqual(ps2.getResumeOffset(movie.mediaId).resumeSec, 1195);
    assert.strictEqual(ps2.getContainerProgress("dvd:dino:abc123").lastMediaId, movie.mediaId);

    // At 95% -> marked completed, no longer auto-resumable
    const doneRec = ps2.recordProgress(movie, { positionSec: 3820, durationSec: 4000, force: true });
    assert.strictEqual(doneRec.completed, true);
    assert.strictEqual(ps2.getResumeOffset(movie.mediaId).resumable, false);

    ps.close();
    ps2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runCoordinatorIntegrationTests() {
  const broker = createMockBroker();
  const port = await broker.listen();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "media-coord-int-"));

  const bus = createBusClient({
    app: "music-player",
    instanceId: "mac",
    primaryHost: "127.0.0.1",
    fallbackHost: "127.0.0.1",
    port,
    autoDiscover: false,
  });
  const hubBus = createBusClient({
    app: "home-hub",
    instanceId: "hub",
    primaryHost: "127.0.0.1",
    fallbackHost: "127.0.0.1",
    port,
    autoDiscover: false,
  });

  const eventsSeen = [];
  hubBus.subscribe(`${TOPIC_ROOT}/events/media/#`, (m) => eventsSeen.push(m));
  bus.start();
  hubBus.start();
  await waitFor(() => bus.getSnapshot().connected && hubBus.getSnapshot().connected);

  const progressStore = createProgressStore({
    provider: "music-player",
    storePath: path.join(tmpDir, "music.json"),
    bus,
  });

  const targets = [
    { id: "media-box-1", label: "Living Room TV", kind: "kodi", roomId: "sitting_room", online: true, supportsVolume: true },
    { id: "game-host-1", label: "Media Room", kind: "kodi", roomId: "media_room", online: true, supportsVolume: true },
  ];
  const targetRegistry = {
    getTargets: async () => targets,
    getTarget: async (id) => targets.find((t) => t.id === id) || null,
    publishTargets: async () => {},
  };

  let driverState = { playing: false, paused: false, positionSec: 0, durationSec: 600, volume: 75, startSeen: 0 };
  const mockDriver = {
    play: async (_tgt, { startAtSec }) => {
      driverState.playing = true;
      driverState.paused = false;
      driverState.startSeen = startAtSec;
      driverState.positionSec = startAtSec || 0;
      return { ok: true, launchMode: "mock" };
    },
    pause: async () => {
      driverState.paused = true;
      return { ok: true };
    },
    resume: async () => {
      driverState.paused = false;
      return { ok: true };
    },
    stop: async () => {
      driverState.playing = false;
      return { ok: true };
    },
    seek: async (_tgt, { positionSec }) => {
      driverState.positionSec = positionSec;
      return { ok: true };
    },
    setVolume: async (_tgt, { volume }) => {
      driverState.volume = volume;
      return { ok: true, volume };
    },
    getStatus: async () => ({ ...driverState }),
  };
  const drivers = { getDriver: () => mockDriver, browser: { broadcastPlayerCommand: () => {} } };

  const provider = {
    preparePlayback: async ({ media }) => ({
      streamUrl: `http://127.0.0.1:9000/${media.mediaId}.mp3`,
      media,
    }),
  };

  const coord = createMediaCoordinator({
    provider,
    providerId: "music-player",
    instanceId: "mac",
    nodeId: "mac",
    bus,
    progressStore,
    targetRegistry,
    drivers,
    trackerIntervalMs: 10000,
  });

  try {
    const track = {
      mediaId: "mix:ambient-1",
      containerId: "album:ambient",
      mediaKind: "audio",
      sourceKind: "file",
      timelineOwner: "target",
      title: "Ambient Mix #1",
      durationSec: 600,
    };

    const p1 = await coord.play({ media: track, targetId: "media-box-1" });
    assert.strictEqual(p1.ok, true);
    assert.strictEqual(p1.session.roomId, "sitting_room");

    // Advance target position & pause -> forces checkpoint
    driverState.positionSec = 210;
    await coord.control("media-box-1", "pause");
    assert.strictEqual(progressStore.getProgress("mix:ambient-1").positionSec, 210);

    // Switch target -> transfers 210s position to game-host-1
    const sw = await coord.switchTarget(p1.session.sessionId, "game-host-1");
    assert.strictEqual(sw.session.targetId, "game-host-1");
    assert.strictEqual(sw.session.roomId, "media_room");
    assert.strictEqual(driverState.startSeen, 210);

    // Inbound MQTT command pauses active session
    const cmdReply = await hubBus.sendCommand("media", "music-player", "pause", {}, { waitForReply: true, timeoutMs: 3000 });
    assert.strictEqual(cmdReply.ok, true);
    assert.strictEqual(coord.getActiveSession().state, "paused");

    // Stop & verify resume offset (-3s audioLong rewind cushion -> 207s)
    await coord.control(null, "stop-all");
    assert.strictEqual(coord.getActiveSession(), null);

    const p2 = await coord.play({ media: track, targetId: "media-box-1", resume: "auto" });
    assert.strictEqual(driverState.startSeen, 207);
    assert.strictEqual(p2.session.positionSec, 207);

    await waitFor(() => eventsSeen.some((e) => e.json && e.json.type === "target_switched"));
    await waitFor(() => eventsSeen.some((e) => e.json && e.json.type === "playback_resumed"));

    await coord.shutdown();
  } finally {
    progressStore.close();
    bus.stop();
    hubBus.stop();
    await broker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runUnitTests();
runCoordinatorIntegrationTests()
  .then(() => {
    console.log("[PASS] shared/media-core unit & integration tests PASSED");
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
