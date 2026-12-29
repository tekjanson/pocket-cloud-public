"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createGuardian,
  computeAnomalyFingerprint,
  isSwapUnderPressure,
  evaluateEscalation,
  GUARDIAN_MQTT_TOPICS,
  parseProcStatPpid,
  isLeakedTermuxApiProcess,
  isLeakedTermuxDbusProcess,
  parseLinuxBatteryReading,
  computeHealthAlerts,
} = require("../../agent/guardian");

describe("agent/health-utils", () => {
  it("detects leaked libexec/termux-api and orphaned TermuxApiReceiver processes", () => {
    assert.equal(isLeakedTermuxApiProcess("/data/data/com.termux/files/usr/libexec/termux-api BatteryStatus", 1234), true);
    assert.equal(
      isLeakedTermuxApiProcess(
        "/system/bin/app_process -Xnoimage-dex2oat / com.termux.termuxam.Am broadcast --user 0 -n com.termux.api/.TermuxApiReceiver",
        1
      ),
      true
    );
    assert.equal(
      isLeakedTermuxApiProcess(
        "/system/bin/app_process -Xnoimage-dex2oat / com.termux.termuxam.Am broadcast --user 0 -n com.termux.api/.TermuxApiReceiver",
        1234
      ),
      false
    );
    assert.equal(parseProcStatPpid("10162 (app_process) S 1 10162 10162 0 -1"), 1);
  });

  it("detects orphaned Termux dbus-daemon session processes without matching non-orphans or system bus", () => {
    assert.equal(
      isLeakedTermuxDbusProcess(
        "/data/data/com.termux/files/usr/bin/dbus-daemon --syslog --fork --print-pid 4 --print-address 6 --session",
        1
      ),
      true
    );
    assert.equal(
      isLeakedTermuxDbusProcess(
        "/data/data/com.termux/files/usr/bin/dbus-daemon --syslog --fork --print-pid 4 --print-address 6 --session",
        4321
      ),
      false
    );
    assert.equal(
      isLeakedTermuxDbusProcess("/usr/bin/dbus-daemon --system --address=systemd: --nofork", 1),
      false
    );
  });

  it("uses calibrated percentage-aware LOW_RAM thresholds for small-RAM hosts and phones", () => {
    // 745 MB Pi with 410 MB free (55% free) -> healthy, no LOW_RAM alert
    assert.deepEqual(computeHealthAlerts({ mem: { totalMB: 745, availableMB: 410 } }), []);

    // 745 MB Pi with 100 MB free (< 15% = 112 MB, >= 8% = 60 MB) -> warn
    const piWarn = computeHealthAlerts({ mem: { totalMB: 745, availableMB: 100 } });
    assert.equal(piWarn.length, 1);
    assert.equal(piWarn[0].code, "LOW_RAM");
    assert.equal(piWarn[0].level, "warn");

    // 745 MB Pi with 50 MB free (< 8% = 60 MB) -> crit
    const piCrit = computeHealthAlerts({ mem: { totalMB: 745, availableMB: 50 } });
    assert.equal(piCrit.length, 1);
    assert.equal(piCrit[0].code, "LOW_RAM");
    assert.equal(piCrit[0].level, "crit");

    // 5577 MB phone with 942 MB free (17% free, normal Android cache) -> healthy
    assert.deepEqual(computeHealthAlerts({ mem: { totalMB: 5577, availableMB: 942 } }), []);

    // 5577 MB phone with 700 MB free (< 768 MB) -> warn
    const phoneWarn = computeHealthAlerts({ mem: { totalMB: 5577, availableMB: 700 } });
    assert.equal(phoneWarn.length, 1);
    assert.equal(phoneWarn[0].code, "LOW_RAM");
    assert.equal(phoneWarn[0].level, "warn");

    // 5577 MB phone with 350 MB free (< 384 MB) -> crit
    const phoneCrit = computeHealthAlerts({ mem: { totalMB: 5577, availableMB: 350 } });
    assert.equal(phoneCrit.length, 1);
    assert.equal(phoneCrit[0].code, "LOW_RAM");
    assert.equal(phoneCrit[0].level, "crit");
  });

  it("uses calibrated HIGH_TEMP thresholds for plugged-in phones", () => {
    assert.deepEqual(computeHealthAlerts({ battery: { temperature: 42.4 } }), []);

    const tempWarn = computeHealthAlerts({ battery: { temperature: 45.5 } });
    assert.equal(tempWarn.length, 1);
    assert.equal(tempWarn[0].code, "HIGH_TEMP");
    assert.equal(tempWarn[0].level, "warn");

    const tempCrit = computeHealthAlerts({ battery: { temperature: 49.5 } });
    assert.equal(tempCrit.length, 1);
    assert.equal(tempCrit[0].code, "HIGH_TEMP");
    assert.equal(tempCrit[0].level, "crit");
  });

  it("suppresses benign cold Linux HIGH_SWAP and normal Android ZRAM while alerting under real pressure", () => {
    // gpu-host-1: 23.1 GB free of 32 GB (72%), swap 78% -> cold swap, NOT pressured
    assert.equal(isSwapUnderPressure({ swapUsedPct: 78, swapUsedMB: 6300, availableMB: 23154, totalMB: 31980 }), false);
    assert.deepEqual(
      computeHealthAlerts({ mem: { totalMB: 31980, availableMB: 23154, swapUsedPct: 78, swapUsedMB: 6300 } }),
      []
    );

    // node-note: 944 MB free of 5577 MB, swap 76% -> normal Android ZRAM, NOT pressured
    assert.equal(isSwapUnderPressure({ swapUsedPct: 76, swapUsedMB: 1500, availableMB: 944, totalMB: 5577 }), false);
    assert.deepEqual(
      computeHealthAlerts({ mem: { totalMB: 5577, availableMB: 944, swapUsedPct: 76, swapUsedMB: 1500 } }),
      []
    );

    // node-note: 903 MB free of 5577 MB (16%), swap 82% -> real pressure
    assert.equal(isSwapUnderPressure({ swapUsedPct: 82, swapUsedMB: 1650, availableMB: 903, totalMB: 5577 }), true);
    const noteAlerts = computeHealthAlerts({ mem: { totalMB: 5577, availableMB: 903, swapUsedPct: 82, swapUsedMB: 1650 } });
    assert.ok(noteAlerts.some((a) => a.code === "HIGH_SWAP"));

    // swap >= 95% always alerts regardless of free RAM
    assert.equal(isSwapUnderPressure({ swapUsedPct: 95, swapUsedMB: 7600, availableMB: 20000, totalMB: 32000 }), true);
    const critSwap = computeHealthAlerts({ mem: { totalMB: 32000, availableMB: 20000, swapUsedPct: 95, swapUsedMB: 7600 } });
    assert.ok(critSwap.some((a) => a.code === "HIGH_SWAP"));
  });

  it("normalizes volatile telemetry numbers in anomaly fingerprints", () => {
    const fp1 = computeAnomalyFingerprint([
      { type: "cog_degraded", nodeId: "node-note", severity: "medium", detail: "swap 78%; Low free RAM (901 MB free)" },
      { type: "cog_degraded", nodeId: "gpu-host-1", severity: "medium", detail: "swap 78%; High swap usage (6.3 GB / 78%)" },
    ]);
    const fp2 = computeAnomalyFingerprint([
      { type: "cog_degraded", nodeId: "gpu-host-1", severity: "medium", detail: "swap 81%; High swap usage (6.5 GB / 81%)" },
      { type: "cog_degraded", nodeId: "node-note", severity: "medium", detail: "swap 75%; Low free RAM (931 MB free)" },
    ]);
    assert.equal(fp1, fp2);
    assert.match(fp1, /cog_degraded:node-note:medium:/);
  });

  it("suppresses duplicate escalation MQTT events until cleared by a healthy sweep", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "grd-esc-dedupe-"));
    const events = [];
    const mockBus = {
      emitEvent: (domain, type, payload) => events.push({ domain, type, payload }),
      setState: () => {},
      getSnapshot: () => ({ connected: true, activeHost: "127.0.0.1", txCount: 1 }),
    };
    let degraded = true;
    const makeOverview = () => ({
      now: new Date().toISOString(),
      servedBy: "leader-1",
      summary: { totalNodes: 1, onlineNodes: 1, offlineNodes: 0, availRamMB: degraded ? 900 : 4000, totalRamMB: 5577, powerWatts: 8, alertCount: degraded ? 1 : 0, totalOrphans: 0 },
      nodes: [
        {
          nodeId: "leader-1",
          online: true,
          platform: "linux",
          mem: { totalMB: 5577, availableMB: degraded ? 900 : 4000, swapUsedPct: degraded ? 78 : 10 },
          healthAlerts: degraded ? [{ level: "warn", code: "LOW_RAM", message: `Low free RAM (${Math.random() > 0.5 ? 901 : 930} MB free)` }] : [],
        },
      ],
    });
    const mockAgyCore = {
      isAvailable: () => true,
      runOneShotPrompt: async () => ({
        ok: true,
        durationSec: 0.2,
        text: JSON.stringify({
          clusterMood: degraded ? "degraded" : "healthy",
          headline: degraded ? "Still low RAM" : "Recovered",
          narrative: "Test sweep",
          cogAssessments: [],
          actions: [{ type: "noop", reason: "observe" }],
        }),
      }),
    };

    try {
      const guardian = createGuardian({
        clusterDir: tmpDir,
        nodeId: "leader-1",
        agyCore: mockAgyCore,
        bus: mockBus,
        getOverview: async () => makeOverview(),
        getPeers: () => [],
      });
      guardian.updateConfig({ preferLocalAi: false, escalationCooldownMinutes: 360 });

      await guardian.runSweep({ trigger: "manual", dryRun: true });
      await guardian.runSweep({ trigger: "manual", dryRun: true });

      const sweepEvts = events.filter((e) => e.type === "sweep");
      const escEvts = events.filter((e) => e.type === "escalation");
      assert.equal(sweepEvts.length, 2);
      assert.equal(escEvts.length, 1, "Expected duplicate degraded sweep escalation to be suppressed");
      assert.equal(sweepEvts[0].payload.data.escalationSuppressed, false);
      assert.equal(sweepEvts[1].payload.data.escalationSuppressed, true);

      // Healthy sweep clears suppression state so a subsequent degradation escalates again
      degraded = false;
      await guardian.runSweep({ trigger: "manual", dryRun: true });
      degraded = true;
      await guardian.runSweep({ trigger: "manual", dryRun: true });

      const escEvtsAfter = events.filter((e) => e.type === "escalation");
      assert.equal(escEvtsAfter.length, 2, "Expected fresh escalation after healthy recovery");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("evaluates escalation conditions accurately", () => {
    assert.deepEqual(
      evaluateEscalation({ mood: "healthy", anomalies: [], actionsExecuted: [{ type: "noop", status: "noop" }] }),
      { needsEscalation: false, reason: null }
    );
    assert.deepEqual(
      evaluateEscalation({
        mood: "degraded",
        anomalies: [{ type: "cog_degraded", nodeId: "n1", severity: "medium", detail: "3 orphans" }],
        actionsExecuted: [{ type: "cleanup_node", nodeId: "n1", status: "executed" }],
      }),
      { needsEscalation: false, reason: null }
    );
    assert.deepEqual(
      evaluateEscalation({
        mood: "degraded",
        anomalies: [{ type: "cog_degraded", nodeId: "n1", severity: "medium", detail: "unchanged swap" }],
        actionsExecuted: [{ type: "accept_absent_cog", nodeId: "n2", status: "executed" }],
      }),
      { needsEscalation: true, reason: "unhealed_degradation" }
    );
    assert.deepEqual(
      evaluateEscalation({
        mood: "recovering",
        anomalies: [{ type: "cog_degraded", nodeId: "n1", severity: "high", detail: "svc down" }],
        actionsExecuted: [{ type: "restart_service", nodeId: "n1", service: "waymark", status: "failed" }],
      }),
      { needsEscalation: true, reason: "remediation_failed" }
    );
    assert.deepEqual(
      evaluateEscalation({ mood: "degraded", anomalies: [], actionsExecuted: [], error: "AGY timeout" }),
      { needsEscalation: true, reason: "guardian_sweep_error" }
    );
    // Actions rejected purely due to cooldown must NOT trigger escalation on non-critical mood
    assert.deepEqual(
      evaluateEscalation({
        mood: "degraded",
        anomalies: [{ type: "cog_degraded", nodeId: "node-note", severity: "medium", detail: "Low free RAM" }],
        actionsExecuted: [{ type: "cleanup_node", nodeId: "node-note", status: "rejected", error: "Action 'cleanup_node:node-note' is in cooldown (1400s left)" }],
      }),
      { needsEscalation: false, reason: null }
    );
    // Critical mood still escalates even if action is in cooldown
    assert.deepEqual(
      evaluateEscalation({
        mood: "critical",
        anomalies: [{ type: "cog_degraded", nodeId: "node-note", severity: "high", detail: "Low free RAM" }],
        actionsExecuted: [{ type: "cleanup_node", nodeId: "node-note", status: "rejected", error: "Action 'cleanup_node:node-note' is in cooldown (1400s left)" }],
      }),
      { needsEscalation: true, reason: "unhealed_degradation" }
    );
  });

  it("emits sweep, escalation, cog_state, and retained state to MQTT bus without breaking on bus errors", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "grd-mqtt-test-"));
    const events = [];
    const states = [];
    const mockBus = {
      emitEvent: (domain, type, payload) => {
        events.push({ domain, type, payload });
      },
      setState: (topic, payload) => {
        states.push({ topic, payload });
      },
      getSnapshot: () => ({ connected: true, activeHost: "192.0.2.187", txCount: 4 }),
    };

    let onlineN2 = true;
    const makeOverview = () => ({
      now: new Date().toISOString(),
      servedBy: "leader-1",
      summary: { totalNodes: 2, onlineNodes: onlineN2 ? 2 : 1, offlineNodes: onlineN2 ? 0 : 1, availRamMB: 4096, totalRamMB: 8192, powerWatts: 11.2, alertCount: 1, totalOrphans: 4 },
      nodes: [
        { nodeId: "leader-1", online: true, platform: "linux", mem: { totalMB: 8192, availableMB: 4096 }, orphanTermuxApiCount: 4, healthAlerts: [{ level: "warn", code: "ORPHAN_PROCESSES", message: "4 leaked procs" }] },
        { nodeId: "android-2", online: onlineN2, platform: "android", mem: { totalMB: 4096, availableMB: 2048 }, bridge: { available: true }, healthAlerts: [] },
      ],
    });

    const mockAgyCore = {
      isAvailable: () => true,
      runOneShotPrompt: async () => ({
        ok: true,
        durationSec: 0.4,
        text: JSON.stringify({
          clusterMood: "degraded",
          headline: "Unhealed alert on leader-1",
          narrative: "No safe auto-fix available right now.",
          cogAssessments: [],
          actions: [{ type: "noop", reason: "Observe" }],
        }),
      }),
    };

    try {
      const guardian = createGuardian({
        clusterDir: tmpDir,
        nodeId: "leader-1",
        agyCore: mockAgyCore,
        bus: mockBus,
        getOverview: async () => makeOverview(),
        getPeers: () => [],
      });
      guardian.updateConfig({ preferLocalAi: false });

      // First sample initializes cogs; second sample with android-2 offline triggers cog_state
      await guardian.sampleNow();
      onlineN2 = false;
      await guardian.sampleNow();

      const cogEvt = events.find((e) => e.type === "cog_state");
      assert.ok(cogEvt, "Expected cog_state MQTT event when node goes offline");
      assert.equal(cogEvt.domain, "guardian");
      assert.equal(cogEvt.payload.data.eventType, "cog_went_offline");
      assert.equal(cogEvt.payload.data.nodeId, "android-2");

      // Sweep returns degraded + noop -> emits both sweep and escalation + retained state
      const sweepRes = await guardian.runSweep({ trigger: "manual", dryRun: true });
      assert.equal(sweepRes.ok, true);

      const sweepEvt = events.find((e) => e.type === "sweep");
      const escEvt = events.find((e) => e.type === "escalation");
      assert.ok(sweepEvt, "Expected sweep MQTT event");
      assert.ok(escEvt, "Expected escalation MQTT event");
      assert.equal(sweepEvt.payload.data.needsEscalation, true);
      assert.equal(sweepEvt.payload.data.escalationReason, "unhealed_degradation");
      assert.equal(sweepEvt.payload.data.summary.powerWatts, 11.2);
      assert.equal(escEvt.payload.data.priority, "high");

      const lastState = states[states.length - 1];
      assert.equal(lastState.topic, GUARDIAN_MQTT_TOPICS.state);
      assert.equal(lastState.payload.needsEscalation, true);

      const st = guardian.getStatus();
      assert.deepEqual(st.mqtt, { connected: true, activeHost: "192.0.2.187", txCount: 4 });

      // Fault tolerance: throwing bus must never break Guardian
      const brokenBusGuardian = createGuardian({
        clusterDir: tmpDir,
        nodeId: "leader-1",
        agyCore: mockAgyCore,
        bus: {
          emitEvent: () => { throw new Error("broker down"); },
          setState: () => { throw new Error("broker down"); },
          getSnapshot: () => { throw new Error("snapshot boom"); },
        },
        getOverview: async () => makeOverview(),
        getPeers: () => [],
      });
      const res2 = await brokenBusGuardian.runSweep({ trigger: "manual", dryRun: true });
      assert.equal(res2.ok, true);
      assert.deepEqual(brokenBusGuardian.getStatus().mqtt, { connected: false, activeHost: null, txCount: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("treats AC-powered Linux dead-battery flicker (<= 5% Not charging/Unknown) as AC_POWER", () => {
    for (const cap of ["0", "1", "5"]) {
      for (const st of ["Not charging", "Unknown"]) {
        const res = parseLinuxBatteryReading({ acOnline: true, capacityRaw: cap, statusRaw: st, tempRaw: "310" });
        assert.deepEqual(res, {
          percentage: null,
          level: null,
          temperature: 31,
          plugged: "PLUGGED",
          status: "AC_POWER",
          source: "sysfs-ac",
        });
      }
    }
    const discharging = parseLinuxBatteryReading({ acOnline: false, capacityRaw: "3", statusRaw: "Discharging" });
    assert.equal(discharging.percentage, 3);
    assert.equal(discharging.plugged, "UNPLUGGED");
    assert.equal(discharging.status, "DISCHARGING");

    const charging = parseLinuxBatteryReading({ acOnline: true, capacityRaw: "3", statusRaw: "Charging" });
    assert.equal(charging.percentage, 3);
    assert.equal(charging.plugged, "PLUGGED");
    assert.equal(charging.status, "CHARGING");

    const acDischarging = parseLinuxBatteryReading({ acOnline: true, capacityRaw: "3", statusRaw: "Discharging" });
    assert.equal(acDischarging.percentage, 3);
    assert.equal(acDischarging.status, "DISCHARGING");
  });

  it("suppresses cold Android zRAM HIGH_SWAP when >30% and >=1536 MB RAM is available", () => {
    assert.equal(
      isSwapUnderPressure({ swapUsedPct: 98, swapUsedMB: 3987, availableMB: 2675, totalMB: 7452, platform: "android" }),
      false
    );
    assert.deepEqual(
      computeHealthAlerts({
        platform: "android",
        mem: { totalMB: 7452, availableMB: 2675, swapUsedPct: 98, swapUsedMB: 3987 },
      }),
      []
    );
    // Low free RAM on Android with high swap must still alert
    assert.equal(
      isSwapUnderPressure({ swapUsedPct: 98, swapUsedMB: 3987, availableMB: 900, totalMB: 7452, platform: "android" }),
      true
    );
    const alerts = computeHealthAlerts({
      platform: "android",
      mem: { totalMB: 7452, availableMB: 900, swapUsedPct: 98, swapUsedMB: 3987 },
    });
    assert.ok(alerts.some((a) => a.code === "HIGH_SWAP"));
  });
});
