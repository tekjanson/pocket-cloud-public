"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  NODE_CLASSES,
  getNodeClass,
  isUserEndpoint,
  isComputeWorker,
  getPowerMode,
  getNodePresence,
  applyNodeClassDefaults,
} = require("../../shared/app-kit");
const { buildPeersPayload } = require("../lib/cluster");
const { scoreNodeForCompute } = require("../lib/ops");
const { isAndroidWebPhone } = require("../lib/battery-balancer");
const { computePoolBudget } = require("../lib/llm-pool");
const { inspectClusterState } = require("../lib/doctor");
const {
  shouldRunGuardianHost,
  isEligibleGuardianPeer,
  extractCompactSnapshot,
  updateCogLifecycle,
  planDeterministicSweep,
  validateGuardianAction,
} = require("../../agent/guardian");
const { KnowledgeGraphStore, syncKnowledgeGraph } = require("../../shared/knowledge-graph");

test("shared/app-kit node-class helpers classify endpoints and workers accurately", () => {
  const boox = { id: "boox", platform: "android", nodeClass: "endpoint", roles: ["endpoint", "eink"] };
  const slate = { id: "tablet-1", platform: "linux", roles: ["endpoint", "workstation"] };
  const deck = { id: "steamdeck", platform: "linux", roles: ["user-endpoint", "handheld"] };
  const phone = { id: "node-hdm", platform: "android", roles: ["worker", "web"] };

  assert.equal(getNodeClass(boox), NODE_CLASSES.ENDPOINT);
  assert.equal(isUserEndpoint(boox), true);
  assert.equal(isComputeWorker(boox), false);
  assert.equal(getPowerMode(boox), "battery-mobile");

  assert.equal(getNodeClass(slate), NODE_CLASSES.ENDPOINT);
  assert.equal(getNodeClass(deck), NODE_CLASSES.ENDPOINT);
  assert.equal(getNodeClass(phone), NODE_CLASSES.WORKER);
  assert.equal(isComputeWorker(phone), true);
  assert.equal(getPowerMode(phone), "always-on");

  assert.deepEqual(getNodePresence({ ...boox, online: false }), {
    state: "asleep",
    label: "Asleep",
    isExpectedOffline: true,
  });
  assert.deepEqual(getNodePresence({ ...boox, online: true }), {
    state: "active",
    label: "Active",
    isExpectedOffline: false,
  });
  assert.deepEqual(getNodePresence({ ...phone, online: false }), {
    state: "offline",
    label: "Offline",
    isExpectedOffline: false,
  });
  assert.deepEqual(getNodePresence({ ...phone, online: true }), {
    state: "online",
    label: "Online",
    isExpectedOffline: false,
  });

  const promoted = applyNodeClassDefaults(
    { id: "boox", platform: "android", agentPort: 8080, roles: ["worker", "web", "eink"] },
    "endpoint"
  );
  assert.deepEqual(promoted, {
    nodeClass: "endpoint",
    powerMode: "battery-mobile",
    haEligible: false,
    roles: ["endpoint", "eink"],
  });

  const restored = applyNodeClassDefaults(
    { id: "android-test", platform: "android", agentPort: 8080, roles: ["endpoint", "web"] },
    "worker"
  );
  assert.deepEqual(restored, {
    nodeClass: "worker",
    powerMode: "always-on",
    haEligible: true,
    roles: ["web", "worker"],
  });
});

test("buildPeersPayload marks Android user endpoints haEligible=false and carries nodeClass", () => {
  const raw = buildPeersPayload([
    { id: "boox", platform: "android", nodeClass: "endpoint", roles: ["endpoint", "eink"], agentPort: 8080 },
    { id: "node-hdm", platform: "android", roles: ["worker", "web"], agentPort: 8080 },
  ]);
  const parsed = JSON.parse(raw);
  const boox = parsed.find((p) => p.id === "boox");
  const hdm = parsed.find((p) => p.id === "node-hdm");

  assert.equal(boox.nodeClass, "endpoint");
  assert.equal(boox.powerMode, "battery-mobile");
  assert.equal(boox.haEligible, false);

  assert.equal(hdm.nodeClass, "worker");
  assert.equal(hdm.powerMode, "always-on");
  assert.equal(hdm.haEligible, true);
});

test("ops, battery-balancer, and llm-pool exclude user endpoints from compute/carrier duties", () => {
  const endpointEntry = {
    nodeId: "boox",
    online: true,
    inventory: { id: "boox", platform: "android", nodeClass: "endpoint", roles: ["endpoint", "eink"] },
    status: {
      nodeId: "boox",
      status: "online",
      platform: "android",
      lanIp: "192.0.2.30",
      mem: { totalMB: 4096, availableMB: 3000 },
      cpu: { cores: 8, loadAvg: [0.1] },
      battery: { percentage: 90, temperature: 27, plugged: "PLUGGED" },
      services: [{ name: "waymark", state: "run" }],
    },
  };
  const workerEntry = {
    nodeId: "node-hdm",
    online: true,
    inventory: { id: "node-hdm", platform: "android", roles: ["worker", "web"] },
    status: {
      nodeId: "node-hdm",
      status: "online",
      platform: "android",
      lanIp: "192.0.2.38",
      mem: { totalMB: 5400, availableMB: 2800 },
      cpu: { cores: 8, loadAvg: [0.5] },
      battery: { percentage: 90, temperature: 29, plugged: "PLUGGED" },
      services: [{ name: "waymark", state: "run" }],
    },
  };

  assert.equal(scoreNodeForCompute(endpointEntry), -Infinity);
  assert.ok(Number.isFinite(scoreNodeForCompute(workerEntry)));

  assert.equal(isAndroidWebPhone(endpointEntry), false);
  assert.equal(isAndroidWebPhone(workerEntry), true);

  const budget = computePoolBudget([endpointEntry, workerEntry], { profile: "hybrid" });
  const skippedBoox = budget.skipped.find((s) => s.id === "boox");
  assert.deepEqual(skippedBoox, { id: "boox", reason: "user-endpoint" });
  assert.ok(budget.devices.some((d) => d.id === "node-hdm"));
});

test("doctor inspectClusterState marks unreachable endpoints asleep with zero errors", async () => {
  const report = await inspectClusterState(
    [
      { id: "boox", platform: "android", nodeClass: "endpoint", roles: ["endpoint", "eink"] },
      { id: "tablet-1", platform: "linux", nodeClass: "endpoint", roles: ["endpoint", "workstation"] },
      {
        id: "node-hdm",
        platform: "android",
        roles: ["worker", "web"],
        lanIp: "192.0.2.38",
        tailscaleIp: "100.64.0.91",
      },
    ],
    "1.13.20",
    "1.2.0",
    {
      checkHa: false,
      requestFn: async (node) => {
        if (node.id === "boox" || node.id === "tablet-1") {
          throw new Error("ETIMEDOUT");
        }
        return {
          ok: true,
          via: node.lanIp,
          data: {
            version: "1.13.20",
            platform: "android",
            lanIp: "192.0.2.38",
            tailscaleIp: "100.64.0.91",
            btPeerCount: 2,
            bridge: { available: true, version: "1.2.0", bluetooth: { running: true, l2capPsm: 129 } },
            services: [
              { name: "sshd", state: "run" },
              { name: "mdns-responder", state: "run" },
              { name: "cluster-agent", state: "run" },
              { name: "cluster-watchdog", state: "run" },
            ],
          },
        };
      },
    }
  );

  assert.equal(report.issues.length, 0);
  const booxRep = report.nodeReports.find((r) => r.nodeId === "boox");
  const slateRep = report.nodeReports.find((r) => r.nodeId === "tablet-1");
  assert.equal(booxRep.presence, "asleep");
  assert.equal(booxRep.isEndpoint, true);
  assert.equal(slateRep.presence, "asleep");
  assert.equal(slateRep.isEndpoint, true);
});

test("guardian migrates stale absent_accepted endpoints to endpoint_asleep and stays healthy", () => {
  const overview = {
    now: "2026-12-22T14:00:00.000Z",
    summary: {
      totalNodes: 2,
      onlineNodes: 1,
      offlineNodes: 0,
      workerNodes: 1,
      onlineWorkerNodes: 1,
      endpointNodes: 1,
      activeEndpoints: 0,
      asleepNodes: 1,
      availRamMB: 4000,
      totalRamMB: 8000,
    },
    nodes: [
      {
        nodeId: "node-hdm",
        online: true,
        platform: "android",
        nodeClass: "worker",
        isEndpoint: false,
        mem: { totalMB: 8000, availableMB: 4000, swapUsedPct: 0 },
        disk: { usePct: 20, availMB: 50000 },
        bridge: { available: true, bluetooth: { running: true } },
        services: [],
        apps: [],
        healthAlerts: [],
      },
      {
        nodeId: "boox",
        online: false,
        platform: "android",
        nodeClass: "endpoint",
        powerMode: "battery-mobile",
        isEndpoint: true,
        roles: ["endpoint", "eink"],
        services: [],
        apps: [],
        healthAlerts: [],
      },
    ],
  };

  const snap = extractCompactSnapshot(overview);
  assert.equal(snap.summary.offlineNodes, 0);
  assert.equal(snap.summary.asleepNodes, 1);

  const staleCogs = {
    boox: {
      nodeId: "boox",
      state: "absent_accepted",
      offlineSince: "2026-12-20T00:00:00.000Z",
      acceptedAbsentAt: "2026-12-20T00:15:00.000Z",
      acceptedReason: "old",
    },
  };

  const { nextCogs, anomalies } = updateCogLifecycle(staleCogs, snap, null);
  assert.equal(nextCogs.boox.state, "endpoint_asleep");
  assert.equal(nextCogs.boox.isEndpoint, true);
  assert.equal(nextCogs.boox.acceptedAbsentAt, null);
  assert.equal(anomalies.length, 0);

  const det = planDeterministicSweep({ snapshot: snap, cogs: nextCogs, anomalies: [] });
  assert.equal(det.handled, true);
  assert.equal(det.parsed.clusterMood, "healthy");
  assert.match(det.parsed.narrative, /1 user endpoint asleep/);

  const retireCheck = validateGuardianAction(
    { type: "accept_absent_cog", nodeId: "boox", reason: "test" },
    { snapshot: snap, cogs: nextCogs }
  );
  assert.equal(retireCheck.allowed, false);
  assert.match(retireCheck.reason, /sleep normally/i);

  const activeEpSnap = {
    ...snap,
    nodes: [
      ...snap.nodes.slice(0, 1),
      { ...snap.nodes[1], online: true, singletonServices: [] },
    ],
  };
  const failoverCheck = validateGuardianAction(
    { type: "failover_singleton", app: "mosquitto", targetNodeId: "boox", reason: "test" },
    { snapshot: activeEpSnap, cogs: nextCogs }
  );
  assert.equal(failoverCheck.allowed, false);
  assert.match(failoverCheck.reason, /endpoint/i);
});

test("knowledge graph tags mobile endpoints and removes cluster_power POWERS edge to boox", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-endpoints-"));
  try {
    const store = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "graph.json") });
    // Seed a stale POWERS edge to verify cleanup during sync
    store.upsertNode({ id: "device:cluster_power", type: "device", label: "Cluster Power" });
    store.upsertNode({ id: "host:boox", type: "host", label: "boox" });
    store.upsertEdge({ from: "device:cluster_power", to: "host:boox", type: "POWERS" });

    const fakeOverview = {
      nodes: [
        {
          nodeId: "boox",
          online: false,
          platform: "android",
          nodeClass: "endpoint",
          powerMode: "battery-mobile",
          isEndpoint: true,
          roles: ["endpoint", "eink"],
        },
        {
          nodeId: "node-hdm",
          online: true,
          platform: "android",
          nodeClass: "worker",
          powerMode: "always-on",
          isEndpoint: false,
          roles: ["worker", "web"],
          lanIp: "192.0.2.38",
        },
      ],
    };

    await syncKnowledgeGraph({
      store,
      repoRoot: tmpDir,
      live: true,
      fleetOverview: fakeOverview,
      skipInventoryFile: true,
      fetchJson: async () => { throw new Error("offline"); },
    });

    const booxNode = store.getNode("host:boox");
    assert.equal(booxNode.attrs.nodeClass, "endpoint");
    assert.equal(booxNode.attrs.isEndpoint, true);
    assert.ok(booxNode.tags.includes("user_endpoint"));

    const powerEdgesToBoox = store.state.edges.filter(
      (e) => e.from === "device:cluster_power" && e.to === "host:boox" && e.type === "POWERS"
    );
    const powerEdgesToHdm = store.state.edges.filter(
      (e) => e.from === "device:cluster_power" && e.to === "host:node-hdm" && e.type === "POWERS"
    );
    assert.equal(powerEdgesToBoox.length, 0);
    assert.equal(powerEdgesToHdm.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("shouldRunGuardianHost and isEligibleGuardianPeer exclude endpoints and android nodes", () => {
  assert.equal(shouldRunGuardianHost({ agyAvailable: true, isTermux: false, isEndpoint: false }), true);
  assert.equal(shouldRunGuardianHost({ agyAvailable: false, isTermux: false, isEndpoint: false }), false);
  assert.equal(shouldRunGuardianHost({ agyAvailable: true, isTermux: true, isEndpoint: false }), false);
  assert.equal(shouldRunGuardianHost({ agyAvailable: true, isTermux: true, isEndpoint: false, allowAndroid: true }), true);
  assert.equal(shouldRunGuardianHost({ agyAvailable: true, isTermux: false, isEndpoint: true }), false);
  assert.equal(shouldRunGuardianHost({ agyAvailable: true, isTermux: false, isEndpoint: true, allowEndpoint: true }), true);

  assert.equal(
    isEligibleGuardianPeer({ id: "workstation-1", platform: "linux", roles: ["workstation", "agy", "worker"] }),
    true
  );
  assert.equal(
    isEligibleGuardianPeer({ id: "steamdeck", platform: "linux", nodeClass: "endpoint", roles: ["endpoint", "handheld", "media"] }),
    false
  );
  assert.equal(
    isEligibleGuardianPeer({ id: "node-oneplus", platform: "android", roles: ["worker", "web"] }),
    false
  );
  assert.equal(isEligibleGuardianPeer(null), false);
});
