"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  METRIC_DEFS,
  resolveDefaultMqttHosts,
  buildConnectPacket,
  buildPublishPacket,
  hasSignificantChange,
  buildDiscoveryConfigs,
  buildFlatSnapshot,
} = require("../../agent/mqtt-sensors");

describe("agent/mqtt-sensors", () => {
  it("frames MQTT CONNECT packet with LWT availability and retain flag", () => {
    const pkt = buildConnectPacket("pc-sens-node-android-1", 45, {
      willTopic: "pocketcloud/v1/nodes/node-android-1/availability",
      willMessage: "offline",
      willRetain: true,
      willQos: 0,
    });
    assert.equal(pkt[0], 0x10);
    const asStr = pkt.toString("utf8");
    assert.ok(asStr.includes("MQTT"));
    assert.ok(asStr.includes("pc-sens-node-android-1"));
    assert.ok(asStr.includes("pocketcloud/v1/nodes/node-android-1/availability"));
    assert.ok(asStr.includes("offline"));
  });

  it("frames MQTT PUBLISH packet with retain bit when requested", () => {
    const retained = buildPublishPacket("homeassistant/sensor/x/config", '{"ok":true}', { retain: true });
    const ephemeral = buildPublishPacket("homeassistant/sensor/x/config", '{"ok":true}', { retain: false });
    assert.equal(retained[0], 0x31);
    assert.equal(ephemeral[0], 0x30);
    assert.ok(retained.toString("utf8").includes("homeassistant/sensor/x/config"));
  });

  it("builds valid Home Assistant MQTT Auto-Discovery configs", () => {
    const cfgs = buildDiscoveryConfigs({
      nodeId: "node-android-1",
      keys: ["battery_pct", "charging", "lux", "pressure_hpa", "steps"],
      metadata: {
        manufacturer: "PhoneMfg",
        model: "ModelA",
        swVersion: "1.12.0",
        configurationUrl: "http://192.0.2.38:8080",
      },
    });
    assert.equal(cfgs.length, 5);

    const luxCfg = cfgs.find((c) => c.key === "lux");
    assert.equal(luxCfg.discoveryTopic, "homeassistant/sensor/pocketcloud_node_android_1_lux/config");
    assert.equal(luxCfg.payload.device_class, "illuminance");
    assert.equal(luxCfg.payload.state_class, "measurement");
    assert.equal(luxCfg.payload.unit_of_measurement, "lx");
    assert.equal(luxCfg.payload.value_template, "{{ value_json.lux }}");
    assert.equal(luxCfg.payload.availability_topic, "pocketcloud/v1/nodes/node-android-1/availability");
    assert.deepEqual(luxCfg.payload.device.identifiers, ["pocketcloud_node_node_android_1"]);

    const chgCfg = cfgs.find((c) => c.key === "charging");
    assert.equal(chgCfg.discoveryTopic, "homeassistant/binary_sensor/pocketcloud_node_android_1_charging/config");
    assert.equal(chgCfg.payload.device_class, "battery_charging");
    assert.equal(chgCfg.payload.payload_on, "ON");

    const stepCfg = cfgs.find((c) => c.key === "steps");
    assert.equal(stepCfg.payload.state_class, "total_increasing");
  });

  it("detects real-time delta changes accurately and ignores jitter below threshold", () => {
    const base = {
      battery_pct: 80,
      battery_temp_c: 26.0,
      lux: 100,
      pressure_hpa: 1013.2,
      vibration_peak_ms2: 0.05,
      cpu_workload_pct: 12,
      charging: "ON",
    };
    assert.equal(hasSignificantChange(null, base), true);
    assert.equal(
      hasSignificantChange(base, {
        ...base,
        lux: 101,
        pressure_hpa: 1013.25,
        vibration_peak_ms2: 0.1,
        cpu_workload_pct: 15,
      }),
      false
    );
    assert.equal(hasSignificantChange(base, { ...base, lux: 112 }), true);
    assert.equal(hasSignificantChange(base, { ...base, vibration_peak_ms2: 0.45 }), true);
    assert.equal(hasSignificantChange(base, { ...base, charging: "OFF" }), true);
    assert.equal(hasSignificantChange(base, { ...base, gyro_rads: 0.01 }), true);
  });

  it("flattens bridge sensors + host telemetry into HA snapshot", () => {
    const { snap, metadata } = buildFlatSnapshot({
      nodeId: "node-android-3",
      port: 8080,
      bridgeSensors: {
        ok: true,
        values: {
          lux: 245.5,
          pressureHpa: 1014.3,
          vibrationMag: 0.02,
          vibrationPeak: 0.34,
          proximityNear: false,
          steps: 42,
        },
      },
      cachedTelemetry: {
        battery: { percentage: 100, temperature: 26.4, plugged: "PLUGGED" },
        workloadPct: 8,
        disk: { usePct: 18, availMB: 87186 },
        btPeers: [{ id: "node-android-1" }],
        bridge: {
          available: true,
          manufacturer: "PhoneMfg",
          model: "ModelB",
          screenOn: false,
          thermalStatus: 0,
          battery: { voltageMv: 4210, currentMa: 150 },
          wifi: { rssiDbm: -42, linkSpeedMbps: 866 },
        },
      },
      mem: { totalMB: 7205, availMB: 2466 },
      cpu: { loadAvg: [1.1, 0.9, 0.8] },
      netSummary: { lanIp: "192.0.2.48" },
      uptimeSec: 7200,
      swVersion: "1.12.0",
    });

    assert.equal(snap.battery_pct, 100);
    assert.equal(snap.battery_voltage_v, 4.21);
    assert.equal(snap.charging, "ON");
    assert.equal(snap.screen_on, "OFF");
    assert.equal(snap.lux, 245.5);
    assert.equal(snap.vibration_peak_ms2, 0.34);
    assert.equal(snap.proximity_near, "OFF");
    assert.equal(snap.steps, 42);
    assert.equal(snap.bt_peers, 1);
    assert.equal(metadata.model, "ModelB");
    assert.equal(metadata.configurationUrl, "http://192.0.2.48:8080");
    assert.ok(Object.keys(METRIC_DEFS).includes("lux"));
  });

  it("resolves ordered MQTT primary, fallback, and upstreamIp hosts from SITE_CONFIG_PATH", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mqtt-sensors-test-"));
    const cfgPath = path.join(tmpDir, "site-config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        endpoints: {
          mqttPrimaryHost: "192.0.2.47",
          mqttFallbackHost: "100.64.0.39",
          upstreamIp: "192.0.2.187",
        },
      })
    );
    const savedEnv = {
      SITE_CONFIG_PATH: process.env.SITE_CONFIG_PATH,
      HOME: process.env.HOME,
      MQTT_HOST: process.env.MQTT_HOST,
      MQTT_BROKER_HOST: process.env.MQTT_BROKER_HOST,
      MQTT_FALLBACK_HOST: process.env.MQTT_FALLBACK_HOST,
    };
    try {
      process.env.SITE_CONFIG_PATH = cfgPath;
      process.env.HOME = tmpDir;
      delete process.env.MQTT_HOST;
      delete process.env.MQTT_BROKER_HOST;
      delete process.env.MQTT_FALLBACK_HOST;
      assert.deepEqual(resolveDefaultMqttHosts(), ["192.0.2.47", "100.64.0.39", "192.0.2.187"]);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
