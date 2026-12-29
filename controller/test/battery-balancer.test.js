"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  SHEDDABLE_APPS,
  DEFAULT_POLICY,
  scorePhoneForCarrier,
  planBatteryRotation,
} = require("../lib/battery-balancer");
const { scoreNodeForCompute } = require("../lib/ops");
const { selectUpstream } = require("../../agent/apps-proxy");

function makeAndroidNode(nodeId, { batteryPct = 100, tempC = 30, status = "FULL", plugged = "PLUGGED", totalMB = 6000, availMB = 3000, swapUsedMB = 0, swapTotalMB, swapUsedPct, cpuPct = 10, runningApps = SHEDDABLE_APPS, disabledApps = [], extraSvcs = [] } = {}) {
  const services = [
    { name: "sshd", state: "run", enabled: true },
    { name: "cluster-agent", state: "run", enabled: true },
    { name: "mdns-responder", state: "run", enabled: true },
    { name: "cluster-watchdog", state: "run", enabled: true },
    ...extraSvcs,
  ];
  for (const app of SHEDDABLE_APPS) {
    const isRunning = runningApps.includes(app) && !disabledApps.includes(app);
    services.push({ name: app, state: isRunning ? "run" : "down", enabled: isRunning });
  }
  const mem = { totalMB, availableMB: availMB, swapUsedMB };
  if (typeof swapTotalMB === "number") mem.swapTotalMB = swapTotalMB;
  if (typeof swapUsedPct === "number") mem.swapUsedPct = swapUsedPct;
  return {
    nodeId,
    online: true,
    inventory: { id: nodeId, platform: "android", roles: ["worker", "web"] },
    status: {
      platform: "android",
      roles: ["worker", "web"],
      cpu: { cores: 8, workloadPct: cpuPct, loadAvg: [cpuPct / 12] },
      mem,
      battery: { percentage: batteryPct, temperature: tempC, status, plugged },
      services,
    },
  };
}

describe("battery-balancer", () => {
  it("sheds critical low-battery phones even when plugged in and keeps top 3 carriers", () => {
    const fleet = {
      nodes: [
        makeAndroidNode("node-android-3", { batteryPct: 100, tempC: 33 }),
        makeAndroidNode("node-android-4", { batteryPct: 98, tempC: 33 }),
        makeAndroidNode("node-android-5", { batteryPct: 95, tempC: 34 }),
        makeAndroidNode("node-android-1", { batteryPct: 77, tempC: 27, status: "DISCHARGING" }),
        makeAndroidNode("node-android-2", { batteryPct: 76, tempC: 30, status: "CHARGING" }),
        makeAndroidNode("node-android-6", { batteryPct: 17, tempC: 34, status: "CHARGING", plugged: "PLUGGED" }),
      ],
    };

    const plan = planBatteryRotation(fleet, {}, DEFAULT_POLICY, Date.now());
    assert.equal(plan.activeCarriers.length, 3);
    assert.deepEqual(
      plan.activeCarriers.map((c) => c.nodeId).sort(),
      ["node-android-3", "node-android-4", "node-android-5"]
    );
    assert.ok(plan.criticalNodes.some((c) => c.nodeId === "node-android-6"));
    assert.ok(plan.actions.every((a) => a.phase === "disable"));
    assert.ok(plan.actions.some((a) => a.nodeId === "node-android-6" && a.service === "home-hub"));
    for (const core of ["sshd", "cluster-agent", "mdns-responder", "cluster-watchdog"]) {
      assert.equal(plan.actions.some((a) => a.service === core), false);
    }
  });

  it("sheds overheated phones (>= 42C)", () => {
    const fleet = {
      nodes: [
        makeAndroidNode("node-android-3", { batteryPct: 100, tempC: 32 }),
        makeAndroidNode("node-android-4", { batteryPct: 100, tempC: 33 }),
        makeAndroidNode("node-android-5", { batteryPct: 100, tempC: 44 }),
        makeAndroidNode("node-android-2", { batteryPct: 92, tempC: 30 }),
      ],
    };

    const plan = planBatteryRotation(fleet);
    assert.ok(plan.criticalNodes.some((c) => c.nodeId === "node-android-5"));
    assert.equal(plan.activeCarriers.some((c) => c.nodeId === "node-android-5"), false);
  });

  it("enforces hysteresis so resting phones do not rejoin below rejoinPct", () => {
    const fleet = {
      nodes: [
        makeAndroidNode("node-android-3", { batteryPct: 88, tempC: 32 }),
        makeAndroidNode("node-android-4", { batteryPct: 86, tempC: 32 }),
        makeAndroidNode("node-android-5", { batteryPct: 75, tempC: 31, runningApps: [] }),
        makeAndroidNode("node-android-2", { batteryPct: 76, tempC: 31, runningApps: SHEDDABLE_APPS }),
      ],
    };
    const prevState = {
      nodes: {
        "node-android-5": { mode: "resting" },
        "node-android-2": { mode: "active", activeSince: new Date().toISOString() },
      },
    };
    const plan = planBatteryRotation(fleet, prevState, { ...DEFAULT_POLICY, maxActiveCarriers: 3 });
    assert.ok(plan.activeCarriers.some((c) => c.nodeId === "node-android-2"));
    assert.ok(plan.restingNodes.some((r) => r.nodeId === "node-android-5"));
  });

  it("orders enable actions strictly before disable actions (migrate-before-shed)", () => {
    const fleet = {
      nodes: [
        makeAndroidNode("node-android-3", { batteryPct: 95, runningApps: [] }),
        makeAndroidNode("node-android-4", { batteryPct: 92, runningApps: [] }),
        makeAndroidNode("node-android-6", { batteryPct: 20, runningApps: SHEDDABLE_APPS }),
      ],
    };
    const plan = planBatteryRotation(fleet, {}, { ...DEFAULT_POLICY, minActiveCarriers: 2, maxActiveCarriers: 2 });
    const firstDisableIdx = plan.actions.findIndex((a) => a.phase === "disable");
    const lastEnableIdx = plan.actions.map((a) => a.phase).lastIndexOf("enable");
    assert.ok(lastEnableIdx >= 0);
    assert.ok(firstDisableIdx > lastEnableIdx);
  });

  it("never sheds below minActiveCarriers even when all phones are low", () => {
    const fleet = {
      nodes: [
        makeAndroidNode("node-android-3", { batteryPct: 30 }),
        makeAndroidNode("node-android-2", { batteryPct: 25 }),
        makeAndroidNode("node-android-6", { batteryPct: 12 }),
      ],
    };
    const plan = planBatteryRotation(fleet, {}, { ...DEFAULT_POLICY, minActiveCarriers: 2, maxActiveCarriers: 3 });
    assert.equal(plan.activeCarriers.length, 2);
    assert.deepEqual(
      plan.activeCarriers.map((c) => c.nodeId).sort(),
      ["node-android-2", "node-android-3"]
    );
    assert.equal(plan.criticalNodes[0].nodeId, "node-android-6");
  });

  it("rotates load to rested carriers when forceRotate=true or rotationIntervalHours elapsed", () => {
    const nowMs = Date.now();
    const fleet = {
      nodes: [
        makeAndroidNode("node-android-3", { batteryPct: 85, tempC: 33 }),
        makeAndroidNode("node-android-4", { batteryPct: 85, tempC: 33 }),
        makeAndroidNode("node-android-5", { batteryPct: 85, tempC: 33 }),
        makeAndroidNode("node-android-2", { batteryPct: 99, tempC: 29, runningApps: [] }),
        makeAndroidNode("node-android-1", { batteryPct: 99, tempC: 29, runningApps: [] }),
      ],
    };
    const prevState = {
      nodes: {
        "node-android-3": { mode: "active", activeSince: new Date(nowMs - 5 * 3600000).toISOString() },
        "node-android-4": { mode: "active", activeSince: new Date(nowMs - 5 * 3600000).toISOString() },
        "node-android-5": { mode: "active", activeSince: new Date(nowMs - 5 * 3600000).toISOString() },
        "node-android-2": { mode: "resting" },
        "node-android-1": { mode: "resting" },
      },
    };
    const plan = planBatteryRotation(fleet, prevState, DEFAULT_POLICY, nowMs, { forceRotate: false });
    const carrierIds = plan.activeCarriers.map((c) => c.nodeId);
    assert.ok(carrierIds.includes("node-android-2"));
    assert.ok(carrierIds.includes("node-android-1"));
  });

  it("never sheds singletons and emits warning when singleton owner is low battery", () => {
    const fleet = {
      nodes: [
        makeAndroidNode("node-android-3", { batteryPct: 100 }),
        makeAndroidNode("node-android-4", { batteryPct: 98 }),
        makeAndroidNode("node-android-2", {
          batteryPct: 22,
          extraSvcs: [{ name: "mosquitto", state: "run", enabled: true }],
        }),
      ],
    };
    const plan = planBatteryRotation(fleet);
    assert.equal(plan.actions.some((a) => a.service === "mosquitto"), false);
    assert.equal(plan.warnings.length, 1);
    assert.match(plan.warnings[0].message, /mosquitto/i);
  });

  it("scorePhoneForCarrier returns finite numeric score", () => {
    const s = scorePhoneForCarrier(makeAndroidNode("node-android-3", { batteryPct: 90 }));
    assert.ok(Number.isFinite(s));
  });

  it("sheds a 100%-battery phone under low RAM/high swap in favor of healthy-RAM peers (even lower-battery backfill)", () => {
    const fleet = {
      nodes: [
        makeAndroidNode("node-note", {
          batteryPct: 100,
          tempC: 36.9,
          totalMB: 5577,
          availMB: 920,
          swapUsedPct: 75,
          runningApps: SHEDDABLE_APPS,
        }),
        makeAndroidNode("node-jelly", {
          batteryPct: 100,
          tempC: 39,
          totalMB: 7734,
          availMB: 5400,
          swapUsedPct: 22,
          runningApps: SHEDDABLE_APPS,
        }),
        makeAndroidNode("node-oneplus", {
          batteryPct: 74,
          tempC: 35.6,
          totalMB: 7452,
          availMB: 3200,
          swapUsedPct: 47,
          runningApps: [],
        }),
      ],
    };
    const prevState = {
      nodes: {
        "node-note": { mode: "active", activeSince: new Date().toISOString() },
        "node-jelly": { mode: "active", activeSince: new Date().toISOString() },
        "node-oneplus": { mode: "resting" },
      },
    };
    const plan = planBatteryRotation(fleet, prevState, { ...DEFAULT_POLICY, minActiveCarriers: 2, maxActiveCarriers: 3 });
    const carrierIds = plan.activeCarriers.map((c) => c.nodeId);
    assert.ok(carrierIds.includes("node-jelly"));
    assert.ok(carrierIds.includes("node-oneplus"));
    assert.equal(carrierIds.includes("node-note"), false);
    assert.ok(plan.restingNodes.some((r) => r.nodeId === "node-note" && /low RAM/i.test(r.reason) && /swap 75%/i.test(r.reason)));
    const firstDisableIdx = plan.actions.findIndex((a) => a.phase === "disable");
    const lastEnableIdx = plan.actions.map((a) => a.phase).lastIndexOf("enable");
    assert.ok(lastEnableIdx >= 0 && firstDisableIdx > lastEnableIdx);
  });

  it("enforces RAM/swap hysteresis before allowing a resting phone to rejoin", () => {
    const basePeers = [
      makeAndroidNode("node-jelly", { batteryPct: 100, totalMB: 7734, availMB: 5400, swapUsedPct: 22 }),
      makeAndroidNode("node-poco", { batteryPct: 100, totalMB: 7206, availMB: 2950, swapUsedPct: 55 }),
    ];
    const prevState = {
      nodes: {
        "node-note": { mode: "resting" },
      },
    };

    const stillLowRam = planBatteryRotation(
      {
        nodes: [
          ...basePeers,
          makeAndroidNode("node-note", { batteryPct: 100, totalMB: 5577, availMB: 1250, swapUsedPct: 55, runningApps: [] }),
        ],
      },
      prevState,
      { ...DEFAULT_POLICY, maxActiveCarriers: 3 }
    );
    assert.equal(stillLowRam.activeCarriers.some((c) => c.nodeId === "node-note"), false);
    assert.ok(stillLowRam.restingNodes.some((r) => r.nodeId === "node-note" && /RAM recovering/i.test(r.reason)));

    const stillHighSwap = planBatteryRotation(
      {
        nodes: [
          ...basePeers,
          makeAndroidNode("node-note", { batteryPct: 100, totalMB: 5577, availMB: 1450, swapUsedPct: 70, runningApps: [] }),
        ],
      },
      prevState,
      { ...DEFAULT_POLICY, maxActiveCarriers: 3 }
    );
    assert.equal(stillHighSwap.activeCarriers.some((c) => c.nodeId === "node-note"), false);
    assert.ok(stillHighSwap.restingNodes.some((r) => r.nodeId === "node-note" && /swap recovering/i.test(r.reason)));

    const recovered = planBatteryRotation(
      {
        nodes: [
          ...basePeers,
          makeAndroidNode("node-note", { batteryPct: 100, totalMB: 5577, availMB: 1450, swapUsedPct: 60, runningApps: [] }),
        ],
      },
      prevState,
      { ...DEFAULT_POLICY, maxActiveCarriers: 3 }
    );
    assert.ok(recovered.activeCarriers.some((c) => c.nodeId === "node-note"));
  });

  it("preserves minActiveCarriers even when all phones are memory-pressured", () => {
    const fleet = {
      nodes: [
        makeAndroidNode("android-a", { batteryPct: 100, totalMB: 5577, availMB: 900, swapUsedPct: 80 }),
        makeAndroidNode("android-b", { batteryPct: 95, totalMB: 5577, availMB: 1000, swapUsedPct: 76 }),
        makeAndroidNode("android-c", { batteryPct: 90, totalMB: 5577, availMB: 850, swapUsedPct: 82 }),
      ],
    };
    const plan = planBatteryRotation(fleet, {}, { ...DEFAULT_POLICY, minActiveCarriers: 2, maxActiveCarriers: 3 });
    assert.equal(plan.activeCarriers.length, 2);
  });
});

describe("battery-aware compute dispatch & proxy routing", () => {
  it("scoreNodeForCompute penalizes plugged low-battery phone below healthy peer", () => {
    const lowPlugged = makeAndroidNode("node-android-6", { batteryPct: 17, plugged: "PLUGGED", availMB: 4000, cpuPct: 10 });
    const healthy = makeAndroidNode("node-android-3", { batteryPct: 90, plugged: "PLUGGED", availMB: 3000, cpuPct: 15 });
    assert.ok(scoreNodeForCompute(healthy) > scoreNodeForCompute(lowPlugged));
  });

  it("appsProxy.selectUpstream routes away from low-battery self toward healthy peer", () => {
    const app = {
      name: "home-hub",
      port: 3100,
      instances: [
        { nodeId: "node-android-6", online: true, state: "run", lanIp: "192.0.2.250", batteryPct: 17, batteryTempC: 34, loadPct: 25 },
        { nodeId: "node-android-3", online: true, state: "run", lanIp: "192.0.2.48", batteryPct: 99, batteryTempC: 33, loadPct: 8 },
      ],
    };
    const up = selectUpstream(
      app,
      "node-android-6",
      [{ name: "home-hub", state: "run" }],
      "192.0.2.250"
    );
    assert.equal(up.nodeId, "node-android-3");
    assert.equal(up.host, "192.0.2.48");
  });

  it("appsProxy.selectUpstream prefers lanIp across subnets when local node has no Tailscale", () => {
    const app = {
      name: "site-pulse",
      port: 4200,
      instances: [
        {
          nodeId: "gpu-host-1",
          online: true,
          state: "run",
          lanIp: "192.0.2.187",
          tailscaleIp: "100.64.0.107",
          via: "100.64.0.107",
        },
      ],
    };
    const up = selectUpstream(app, "workstation-1", [], "198.51.100.37", false);
    assert.equal(up.nodeId, "gpu-host-1");
    assert.equal(up.host, "192.0.2.187");
  });

  it("appsProxy.selectUpstream prefers tailscaleIp across subnets when local node has Tailscale", () => {
    const app = {
      name: "site-pulse",
      port: 4200,
      instances: [
        {
          nodeId: "gpu-host-1",
          online: true,
          state: "run",
          lanIp: "192.0.2.187",
          tailscaleIp: "100.64.0.107",
        },
      ],
    };
    const up = selectUpstream(app, "node-hdm", [], "198.51.100.38", true);
    assert.equal(up.nodeId, "gpu-host-1");
    assert.equal(up.host, "100.64.0.107");
  });
});
