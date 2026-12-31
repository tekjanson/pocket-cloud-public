"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ENGINE_META = require("../meta.json");
const ENGINE_ROOT = path.resolve(__dirname, "..");
const RUNTIME_DIR = path.join(ENGINE_ROOT, "runtime");

function sha256Hex(input) {
  const s = typeof input === "string" ? input : JSON.stringify(input);
  return crypto.createHash("sha256").update(s, "utf8").digest("hex");
}

function hasInvalidNumber(val, seen = new Set()) {
  if (typeof val === "number") return !Number.isFinite(val);
  if (!val || typeof val !== "object") return false;
  if (seen.has(val)) return false;
  seen.add(val);
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i += 1) {
      if (hasInvalidNumber(val[i], seen)) return true;
    }
    return false;
  }
  const keys = Object.keys(val);
  for (let i = 0; i < keys.length; i += 1) {
    if (hasInvalidNumber(val[keys[i]], seen)) return true;
  }
  return false;
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}

function createBroadcastHub() {
  const channels = new Map();
  return function makeChannel(name) {
    if (!channels.has(name)) channels.set(name, new Set());
    const peers = channels.get(name);
    const ch = {
      name,
      onmessage: null,
      postMessage(data) {
        for (const peer of peers) {
          if (peer !== ch && typeof peer.onmessage === "function") {
            peer.onmessage({ data });
          }
        }
      },
      close() {
        peers.delete(ch);
      },
    };
    peers.add(ch);
    return ch;
  };
}

function createMockCanvas2d() {
  let drawCalls = 0;
  const noop = () => { drawCalls += 1; };
  return {
    width: 1280,
    height: 720,
    getDrawCalls: () => drawCalls,
    resetDrawCalls: () => { drawCalls = 0; },
    getContext: (kind) => {
      if (kind !== "2d") return null;
      return {
        save: noop, restore: noop, translate: noop, scale: noop, rotate: noop,
        beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop, arc: noop, ellipse: noop,
        fill: noop, stroke: noop, fillRect: noop, strokeRect: noop, clearRect: noop,
        drawImage: noop, fillText: noop, strokeText: noop, rect: noop, clip: noop,
        setTransform: noop, createLinearGradient: () => ({ addColorStop: () => {} }),
        createRadialGradient: () => ({ addColorStop: () => {} }),
        measureText: (t) => ({ width: String(t || "").length * 7 }),
        fillStyle: "", strokeStyle: "", lineWidth: 1, globalAlpha: 1, font: "", textAlign: "", textBaseline: "",
      };
    },
  };
}

function createSandbox(opts = {}) {
  let nowMs = typeof opts.startTimeMs === "number" ? opts.startTimeMs : 1000;
  const storage = opts.storage || createMemoryStorage();
  const hub = opts.broadcastHub || createBroadcastHub();
  const canvas = createMockCanvas2d();

  const sandbox = {
    console,
    Math,
    Date: Object.assign(
      function MockDate(...args) { return args.length ? new Date(...args) : new Date(nowMs); },
      { now: () => nowMs, parse: Date.parse, UTC: Date.UTC }
    ),
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Map,
    Set,
    Promise,
    Error,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    performance: { now: () => nowMs },
    localStorage: storage,
    BroadcastChannel: function BroadcastChannel(name) { return hub(name); },
    fetch: typeof opts.fetch === "function" ? opts.fetch : undefined,
    location: opts.location || { origin: "http://pocket-cloud.local:8080", pathname: "/game/", search: "", hash: "", href: "http://pocket-cloud.local:8080/game/" },
    history: opts.history || { replaceState: () => {} },
    document: {
      visibilityState: "visible",
      createElement: () => createMockCanvas2d(),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  function loadRuntime(files) {
    const list = Array.isArray(files) ? files : ENGINE_META.runtimeFiles;
    for (const file of list) {
      const fullPath = path.join(RUNTIME_DIR, file);
      const src = fs.readFileSync(fullPath, "utf8");
      vm.runInContext(src, sandbox, { filename: file });
    }
    return sandbox;
  }

  return {
    sandbox,
    storage,
    canvas,
    loadRuntime,
    now: () => nowMs,
    advanceMs: (delta) => { nowMs += Number(delta) || 0; return nowMs; },
  };
}

function runDeterministicCheck(opts = {}) {
  const simClock = require("../runtime/sim-clock");
  const seed = opts.seed !== undefined ? opts.seed : 424242;
  const ticks = opts.ticks !== undefined ? opts.ticks : 240;
  const fixedDt = opts.fixedDt !== undefined ? opts.fixedDt : 1 / 60;
  const createSim = opts.createSim || ((rngSeed) => {
    const rng = simClock.createRng(rngSeed);
    return {
      rng,
      body: { x: 100, y: 200, z: 0, vx: 0, vy: 0, vz: 0, grounded: true },
      score: 0,
    };
  });
  const inputSchedule = opts.inputSchedule || ((tick, sim) => ({
    moveX: Math.sin(tick * 0.12),
    moveY: Math.cos(tick * 0.09) * 0.6,
    jump: tick % 55 === 0,
    bonus: sim.rng.nextInt(3),
  }));
  const extractState = opts.extractState || ((sim) => ({
    body: sim.body,
    score: sim.score,
    rngState: sim.rng.getState(),
  }));

  function defaultStep(sim, input, dt) {
    sim.body = simClock.stepBody25d(sim.body, input, dt, {
      bounds: { minX: 0, maxX: 1920, minY: 0, maxY: 1080 },
    });
    sim.score += input.bonus || 0;
  }

  const stepFn = opts.stepSim || defaultStep;

  // Run A: Exact integer fixed ticks
  const simA = createSim(seed);
  const clockA = simClock.createFixedClock({ fixedDt });
  clockA.stepTicks(ticks, (dt, tick) => {
    stepFn(simA, inputSchedule(tick, simA), dt, tick);
  });

  // Run B: Varied frame deltas fed through the accumulator (total exact ticks = `ticks`)
  const simB = createSim(seed);
  const clockB = simClock.createFixedClock({ fixedDt, maxSubSteps: 4 });
  const totalSimSec = ticks * fixedDt;
  const pattern = [0.008, 0.021, 0.014, 0.033, 0.0167, 0.012, 0.025];
  let elapsed = 0;
  let idx = 0;
  while (clockB.getTick() < ticks && idx < ticks * 10) {
    let dt = pattern[idx % pattern.length];
    if (elapsed + dt > totalSimSec) dt = Math.max(0.001, totalSimSec - elapsed);
    elapsed += dt;
    clockB.advance(dt, (stepDt, tick) => {
      if (tick <= ticks) {
        stepFn(simB, inputSchedule(tick, simB), stepDt, tick);
      }
    });
    idx += 1;
    if (clockB.getTick() < ticks && elapsed >= totalSimSec) {
      clockB.stepTicks(ticks - clockB.getTick(), (stepDt, tick) => {
        stepFn(simB, inputSchedule(tick, simB), stepDt, tick);
      });
    }
  }

  const stateA = extractState(simA);
  const stateB = extractState(simB);
  const hashA = sha256Hex(stateA);
  const hashB = sha256Hex(stateB);
  const badNum = hasInvalidNumber(stateA) || hasInvalidNumber(stateB);
  const ok = hashA === hashB && !badNum && clockA.getTick() === ticks && clockB.getTick() === ticks;

  return {
    name: "deterministic-fixed-timestep",
    ok,
    seed,
    ticks,
    hashA,
    hashB,
    hasInvalidNumbers: badNum,
    reason: ok ? "ok" : (badNum ? "invalid-number" : "hash-mismatch"),
  };
}

function simulateCoopCluster(opts = {}) {
  const simClock = require("../runtime/sim-clock");
  const p2pNet = require("../runtime/p2p-net");
  const peerCount = Math.max(2, Math.min(8, Number(opts.peerCount) || 6));
  const ticks = Math.max(20, Number(opts.ticks) || 60);
  const jitterMs = opts.jitterMs !== undefined ? Number(opts.jitterMs) : 12;

  const peerIds = [];
  for (let i = 0; i < peerCount; i += 1) {
    peerIds.push(String.fromCharCode(102 - i) + "000000" + String(i + 1));
  }

  // Signaling slot claim + deterministic host election + failover
  const now = 10000;
  const col = new Array(p2pNet.MAX_SLOTS * p2pNet.BLOCK_SIZE).fill("");
  for (let i = 0; i < peerIds.length; i += 1) {
    const slots = p2pNet.parseSignalColumn(col, now);
    const slot = p2pNet.claimSlot(slots, peerIds[i]);
    if (slot !== i) {
      return { name: "coop-cluster-and-interpolation", ok: false, reason: `slot-mismatch:${peerIds[i]}:${slot}` };
    }
    col[slot * p2pNet.BLOCK_SIZE] = JSON.stringify({ peerId: peerIds[i], name: `P${i + 1}`, ts: now });
  }

  const hosts = peerIds.filter((id) => p2pNet.electHost(id, peerIds.filter((x) => x !== id)).isHost);
  if (hosts.length !== 1) {
    return { name: "coop-cluster-and-interpolation", ok: false, reason: `expected-1-host-got-${hosts.length}` };
  }
  const surviving = peerIds.filter((id) => id !== hosts[0]);
  const failoverHosts = surviving.filter((id) => p2pNet.electHost(id, surviving.filter((x) => x !== id)).isHost);
  if (failoverHosts.length !== 1 || failoverHosts[0] === hosts[0]) {
    return { name: "coop-cluster-and-interpolation", ok: false, reason: "host-failover-failed" };
  }

  // Snapshot interpolation under jitter, out-of-order arrival, and teleport snap
  const snapBuf = simClock.createSnapshotBuffer({ interpDelayMs: 90, snapThreshold: 220 });
  const rng = simClock.createRng(9911);
  const packets = [];
  for (let t = 1; t <= ticks; t += 1) {
    const serverTimeMs = 1000 + t * 50;
    packets.push(p2pNet.encodeSnapshot(t, {
      p1: { x: t * 10, y: 200, z: 0, vx: 200, vy: 0, hp: 100 },
    }, { serverTimeMs }));
  }
  // Inject one out-of-order swap
  if (packets.length > 10) {
    const tmp = packets[6];
    packets[6] = packets[7];
    packets[7] = tmp;
  }
  for (const pkt of packets) {
    const decoded = p2pNet.decodeSnapshot(pkt);
    snapBuf.push({
      tick: decoded.tick,
      serverTimeMs: decoded.serverTimeMs,
      recvTimeMs: decoded.serverTimeMs + rng.nextRange(-jitterMs, jitterMs),
      entities: decoded.entities,
    });
  }
  // Mid-point interpolation check inside the rolling buffer (ticks - 5.5)
  const midTick = Math.max(2, ticks - 5.5);
  const sampleTime = 1000 + midTick * 50 + 90;
  const mid = snapBuf.sample(sampleTime);
  const interpErr = mid && mid.entities.p1 ? Math.abs(mid.entities.p1.x - midTick * 10) : 9999;

  // Teleport snap check
  snapBuf.push({ tick: ticks + 1, serverTimeMs: 1000 + (ticks + 1) * 50, entities: { p1: { x: 1800, y: 200, z: 0, vx: 0, vy: 0, hp: 100 } } });
  snapBuf.sample(1000 + (ticks + 0.5) * 50 + 90);
  const stats = snapBuf.getStats();

  const ok = interpErr < 0.01 && stats.outOfOrderCount >= 1 && stats.snappedCount >= 1;
  return {
    name: "coop-cluster-and-interpolation",
    ok,
    peerCount,
    electedHost: hosts[0],
    failoverHost: failoverHosts[0],
    interpErrorPx: interpErr,
    stats,
  };
}

async function runDriveStoreScenario() {
  const driveStore = require("../runtime/drive-world-store");
  let isHost = false;
  let signedIn = true;
  let driveFiles = new Map();
  let folderId = "";
  let idSeq = 1;

  const mockAuth = {
    ensureToken: async () => (signedIn ? "mock-tok-1" : null),
    getCachedToken: () => (signedIn ? "mock-tok-1" : null),
    getStatus: () => ({ signedIn }),
    fetchAuthorized: async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || "GET").toUpperCase();
      if (u.includes("/drive/v3/files?q=") && u.includes("folder") && method === "GET") {
        return { ok: true, status: 200, json: async () => ({ files: folderId ? [{ id: folderId, name: "B2E Engine World Snapshots" }] : [] }) };
      }
      if (u.includes("/drive/v3/files?fields=id") && method === "POST") {
        folderId = "fld_1";
        return { ok: true, status: 200, json: async () => ({ id: folderId }) };
      }
      if (u.includes("/upload/drive/v3/files?uploadType=multipart") && method === "POST") {
        const fid = `file_${idSeq++}`;
        const raw = String(init.body || "");
        const parts = raw.split("\r\n\r\n");
        const jsonPart = parts[2] ? parts[2].split("\r\n--")[0] : "{}";
        driveFiles.set(fid, JSON.parse(jsonPart));
        return { ok: true, status: 200, json: async () => ({ id: fid }) };
      }
      if (u.includes("/upload/drive/v3/files/") && method === "PATCH") {
        const fid = u.split("/upload/drive/v3/files/")[1].split("?")[0];
        driveFiles.set(fid, JSON.parse(String(init.body || "{}")));
        return { ok: true, status: 200, json: async () => ({ id: fid }) };
      }
      if (u.includes("/drive/v3/files/") && u.includes("alt=media") && method === "GET") {
        const fid = u.split("/drive/v3/files/")[1].split("?")[0];
        const env = driveFiles.get(fid);
        return env ? { ok: true, status: 200, json: async () => env } : { ok: false, status: 404, json: async () => ({}) };
      }
      if (u.includes("/drive/v3/files?q=") && method === "GET") {
        const files = [...driveFiles.entries()].map(([id, env]) => ({ id, appProperties: { b2eWorldId: env.worldId, b2eChunkId: env.chunkId } }));
        return { ok: true, status: 200, json: async () => ({ files }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  };

  const store = driveStore.createWorldStore({
    worldId: "harness-world",
    auth: mockAuth,
    isHost: () => isHost,
    getPeerId: () => (isHost ? "host-peer" : "guest-peer"),
    storage: createMemoryStorage(),
  });

  // 1. Guest write must be rejected
  const guestRes = await store.saveChunk("chunk-0", { hp: 100 });
  if (guestRes.ok || guestRes.reason !== "not-host") {
    return { name: "drive-cold-storage-world-store", ok: false, reason: "guest-write-not-blocked" };
  }

  // 2. Host write revisions 1 -> 2 -> 3
  isHost = true;
  const r1 = await store.saveChunk("chunk-0", { hp: 100, rooms: 1 });
  const r2 = await store.saveChunk("chunk-0", { hp: 85, rooms: 2 }, { expectedRevision: 1 });
  const conflict = await store.saveChunk("chunk-0", { hp: 50, rooms: 3 }, { expectedRevision: 1 });
  if (!r1.ok || r1.source !== "drive" || r1.revision !== 1 || !r2.ok || r2.revision !== 2 || !conflict.conflict) {
    return { name: "drive-cold-storage-world-store", ok: false, reason: "revision-or-conflict-check-failed" };
  }

  // 3. Offline fallback writes locally
  signedIn = false;
  const r3 = await store.saveChunk("chunk-0", { hp: 60, rooms: 3 });
  if (!r3.ok || r3.source !== "local-fallback" || !r3.dirtyLocal || r3.revision !== 3) {
    return { name: "drive-cold-storage-world-store", ok: false, reason: "offline-fallback-failed" };
  }

  // 4. Rollback to r1 creates r4
  const rb = await store.rollbackChunk("chunk-0", 1);
  if (!rb.ok || rb.revision !== 4 || rb.envelope.state.hp !== 100) {
    return { name: "drive-cold-storage-world-store", ok: false, reason: "rollback-failed" };
  }

  return {
    name: "drive-cold-storage-world-store",
    ok: true,
    guestBlocked: true,
    revisions: store.listRevisions("chunk-0").length,
    conflictDetected: true,
    offlineFallbackVerified: true,
    rollbackRevision: rb.revision,
  };
}

function runHygieneAudit() {
  const issues = [];
  const checked = [];

  for (const file of ENGINE_META.runtimeFiles) {
    const abs = path.join(RUNTIME_DIR, file);
    if (!fs.existsSync(abs)) {
      issues.push(`missing runtime file: ${file}`);
      continue;
    }
    const src = fs.readFileSync(abs, "utf8");
    const lines = src.split(/\r?\n/).length;
    if (lines > 650) issues.push(`${file} exceeds 650 lines (${lines})`);
    if (/\?\.|\?\?|roundRect\(/.test(src)) issues.push(`${file} contains non-WebView-74 syntax`);
    if (/navigator\s*\.\s*clipboard\s*\.\s*writeText\s*\(/.test(src)) issues.push(`${file} calls navigator.clipboard.writeText directly`);
    try {
      new vm.Script(src, { filename: file });
    } catch (err) {
      issues.push(`${file} syntax error: ${err.message}`);
    }
    const synPath = abs + ".synthetic";
    if (!fs.existsSync(synPath)) {
      issues.push(`${file} missing companion .synthetic file`);
    } else {
      try {
        const syn = JSON.parse(fs.readFileSync(synPath, "utf8"));
        if (!syn || !Array.isArray(syn.workflows) || !syn.workflows.length) {
          issues.push(`${file}.synthetic missing workflows array`);
        }
      } catch (err) {
        issues.push(`${file}.synthetic invalid JSON: ${err.message}`);
      }
    }
    checked.push({ file, lines });
  }

  return {
    name: "runtime-hygiene-audit",
    ok: issues.length === 0,
    checkedCount: checked.length,
    checked,
    issues,
  };
}

async function runAllRegressionSuites() {
  const t0 = Date.now();
  const suites = [
    runDeterministicCheck(),
    simulateCoopCluster(),
    await runDriveStoreScenario(),
    runHygieneAudit(),
  ];
  const ok = suites.every((s) => s.ok);
  return {
    ok,
    engineName: ENGINE_META.name,
    engineVersion: ENGINE_META.version,
    apiVersion: ENGINE_META.apiVersion,
    durationMs: Date.now() - t0,
    passed: suites.filter((s) => s.ok).length,
    failed: suites.filter((s) => !s.ok).length,
    suites,
  };
}

module.exports = {
  createMemoryStorage,
  createBroadcastHub,
  createMockCanvas2d,
  createSandbox,
  runDeterministicCheck,
  simulateCoopCluster,
  runDriveStoreScenario,
  runHygieneAudit,
  runAllRegressionSuites,
};
