"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  handleFulfillment,
  handleSync,
  handleQuery,
  handleExecute,
  getSafeLightTargets,
  clearOverviewCache,
  buildReportStatePayload,
  computeTargetsFingerprint,
} = require("../../agent/google-smarthome");

function makeTestSiteConfig() {
  return {
    houseProfile: {
      floors: [
        { id: "downstairs", name: "Downstairs", level: 1 },
        { id: "upstairs", name: "Upstairs", level: 2 },
      ],
      rooms: [
        { id: "kitchen", name: "Kitchen", floorId: "downstairs", aliases: ["kitchen"] },
        { id: "office", name: "Office", floorId: "downstairs", aliases: ["office", "home office"] },
        { id: "bedroom", name: "Master Bedroom", floorId: "upstairs", aliases: ["bedroom"] },
      ],
      criticalDevices: [
        ["cluster-power", "Do not turn off cluster power"],
        ["freezer-power", "Do not turn off freezer power"],
      ],
    },
    voiceLights: {
      lightTargets: [
        {
          id: "all_lights",
          label: "all lights",
          aliases: ["all lights", "everything", "the house"],
          z2mTargets: ["kitchen", "office"],
          haEntities: ["light.office_strip"],
        },
        {
          id: "downstairs",
          label: "downstairs lights",
          aliases: ["downstairs", "downstairs lights"],
          z2mTargets: ["kitchen", "office"],
          haEntities: [],
        },
        {
          id: "kitchen",
          label: "kitchen lights",
          aliases: ["kitchen", "kitchen lights"],
          z2mTargets: ["kitchen"],
          haEntities: ["light.pantry"],
        },
        {
          id: "office",
          label: "office lights",
          aliases: ["office", "home office"],
          z2mTargets: ["office"],
          haEntities: ["light.office_strip"],
        },
        {
          id: "bedroom_lamp",
          label: "bedroom lamp",
          aliases: ["bedroom lamp", "nightstand"],
          z2mTargets: ["bedroom lamp"],
          haEntities: [],
        },
        {
          id: "critical_plug_leak",
          label: "cluster-power",
          aliases: ["cluster power"],
          z2mTargets: ["cluster-power"],
          haEntities: ["switch.freezer_power"],
        },
      ],
      lockTargets: [
        {
          id: "front_door",
          label: "front door lock",
          aliases: ["front door"],
          z2mTargets: ["front door lock"],
        },
      ],
    },
  };
}

function makeMockOverview() {
  return {
    zigbee: {
      devices: [
        {
          name: "kitchen_bulb_1",
          roomId: "kitchen",
          availability: "online",
          capabilities: { hasBrightness: true, hasColorTemp: true, hasColor: false },
          state: { state: "ON", brightness: 127, color_temp: 370 },
        },
        {
          name: "office_bulb_1",
          roomId: "office",
          availability: "online",
          capabilities: { hasBrightness: true, hasColorTemp: true, hasColor: true },
          state: { state: "OFF", brightness: 200 },
        },
        {
          name: "bedroom lamp",
          roomId: "bedroom",
          availability: "online",
          capabilities: { hasBrightness: false, hasColorTemp: false, hasColor: false },
          state: { state: "ON" },
        },
      ],
      groups: [
        {
          friendlyName: "kitchen",
          members: ["kitchen_bulb_1"],
          availability: "online",
          state: { state: "ON", brightness: 127, color_temp: 370 },
        },
        {
          friendlyName: "office",
          members: ["office_bulb_1"],
          availability: "online",
          state: { state: "OFF", brightness: 200 },
        },
      ],
    },
    homeAssistant: {
      sections: {
        lights: [
          {
            entityId: "light.pantry",
            state: "off",
            areaId: "kitchen",
            areaName: "Kitchen",
            attributes: { supported_color_modes: ["onoff"] },
          },
          {
            entityId: "light.office_strip",
            state: "on",
            areaId: "office",
            areaName: "Office",
            attributes: {
              supported_color_modes: ["rgb", "color_temp"],
              brightness: 191,
              rgb_color: [255, 0, 128],
            },
          },
        ],
      },
    },
  };
}

test("google-smarthome SYNC exposes curated light targets only, excludes locks and critical plugs, and omits roomHint on floor/house targets", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-gsh-"));
  const cfgPath = path.join(tmpDir, "site-config.json");
  const prevEnv = process.env.POCKET_CLOUD_SITE_CONFIG;
  const siteConfig = makeTestSiteConfig();
  fs.writeFileSync(cfgPath, JSON.stringify(siteConfig), "utf8");
  process.env.POCKET_CLOUD_SITE_CONFIG = cfgPath;

  try {
    const safe = getSafeLightTargets(siteConfig);
    assert.equal(safe.some((t) => t.id === "critical_plug_leak"), false);
    assert.equal(safe.some((t) => t.id === "front_door"), false);

    const syncRes = await handleSync("req-sync-1", {
      siteConfig,
      overview: makeMockOverview(),
      agentUserId: "test-user-1",
    });

    assert.equal(syncRes.requestId, "req-sync-1");
    assert.equal(syncRes.payload.agentUserId, "test-user-1");

    const byId = new Map(syncRes.payload.devices.map((d) => [d.id, d]));
    assert.equal(byId.has("pc-light:critical_plug_leak"), false);
    assert.equal(byId.has("pc-light:front_door"), false);

    const allLights = byId.get("pc-light:all_lights");
    assert.ok(allLights);
    assert.equal(allLights.type, "action.devices.types.LIGHT");
    assert.equal(allLights.roomHint, undefined);
    assert.equal(allLights.name.nicknames.includes("everything"), false);
    assert.equal(allLights.name.nicknames.includes("the house"), false);

    const downstairs = byId.get("pc-light:downstairs");
    assert.ok(downstairs);
    assert.equal(downstairs.roomHint, undefined);

    const kitchen = byId.get("pc-light:kitchen");
    assert.ok(kitchen);
    assert.equal(kitchen.roomHint, "Kitchen");
    assert.deepStrictEqual(kitchen.traits, [
      "action.devices.traits.OnOff",
      "action.devices.traits.Brightness",
      "action.devices.traits.ColorSetting",
    ]);
    assert.equal(kitchen.attributes.colorTemperatureRange.temperatureMinK, 2000);
    assert.equal(kitchen.attributes.colorTemperatureRange.temperatureMaxK, 6500);
    assert.equal(kitchen.attributes.colorModel, undefined);

    const office = byId.get("pc-light:office");
    assert.ok(office);
    assert.equal(office.roomHint, "Office");
    assert.equal(office.attributes.colorModel, "rgb");

    const bedroomLamp = byId.get("pc-light:bedroom_lamp");
    assert.ok(bedroomLamp);
    assert.equal(bedroomLamp.roomHint, "Master Bedroom");
    assert.deepStrictEqual(bedroomLamp.traits, ["action.devices.traits.OnOff"]);
    assert.equal(bedroomLamp.attributes, undefined);
  } finally {
    if (prevEnv === undefined) delete process.env.POCKET_CLOUD_SITE_CONFIG;
    else process.env.POCKET_CLOUD_SITE_CONFIG = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("google-smarthome SYNC falls back cleanly when overview is unavailable", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-gsh-off-"));
  const cfgPath = path.join(tmpDir, "site-config.json");
  const prevEnv = process.env.POCKET_CLOUD_SITE_CONFIG;
  const siteConfig = makeTestSiteConfig();
  fs.writeFileSync(cfgPath, JSON.stringify(siteConfig), "utf8");
  process.env.POCKET_CLOUD_SITE_CONFIG = cfgPath;

  try {
    const syncRes = await handleSync("req-sync-offline", {
      siteConfig,
      overview: null,
      agentUserId: "test-user-2",
    });
    const kitchen = syncRes.payload.devices.find((d) => d.id === "pc-light:kitchen");
    assert.ok(kitchen);
    assert.ok(kitchen.traits.includes("action.devices.traits.OnOff"));
    assert.ok(kitchen.traits.includes("action.devices.traits.Brightness"));
    assert.ok(kitchen.traits.includes("action.devices.traits.ColorSetting"));
  } finally {
    if (prevEnv === undefined) delete process.env.POCKET_CLOUD_SITE_CONFIG;
    else process.env.POCKET_CLOUD_SITE_CONFIG = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("google-smarthome QUERY aggregates Z2M + HA states and returns deviceNotFound for unknown IDs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-gsh-qry-"));
  const cfgPath = path.join(tmpDir, "site-config.json");
  const prevEnv = process.env.POCKET_CLOUD_SITE_CONFIG;
  const siteConfig = makeTestSiteConfig();
  fs.writeFileSync(cfgPath, JSON.stringify(siteConfig), "utf8");
  process.env.POCKET_CLOUD_SITE_CONFIG = cfgPath;

  try {
    const qRes = await handleQuery(
      "req-query-1",
      {
        devices: [
          { id: "pc-light:kitchen" },
          { id: "pc-light:office" },
          { id: "pc-light:bedroom_lamp" },
          { id: "pc-light:does_not_exist" },
        ],
      },
      {
        siteConfig,
        overview: makeMockOverview(),
      }
    );

    const devs = qRes.payload.devices;
    assert.equal(devs["pc-light:kitchen"].online, true);
    assert.equal(devs["pc-light:kitchen"].on, true);
    assert.equal(devs["pc-light:kitchen"].brightness, 50);
    assert.equal(devs["pc-light:kitchen"].color.temperatureK, 2703);

    assert.equal(devs["pc-light:office"].online, true);
    assert.equal(devs["pc-light:office"].on, true);
    assert.equal(devs["pc-light:office"].brightness, 75);
    assert.equal(devs["pc-light:office"].color.spectrumRgb, (255 << 16) + 128);

    assert.equal(devs["pc-light:bedroom_lamp"].online, true);
    assert.equal(devs["pc-light:bedroom_lamp"].on, true);
    assert.equal(devs["pc-light:bedroom_lamp"].brightness, undefined);

    assert.equal(devs["pc-light:does_not_exist"].status, "ERROR");
    assert.equal(devs["pc-light:does_not_exist"].errorCode, "deviceNotFound");
  } finally {
    if (prevEnv === undefined) delete process.env.POCKET_CLOUD_SITE_CONFIG;
    else process.env.POCKET_CLOUD_SITE_CONFIG = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("google-smarthome EXECUTE handles OnOff, BrightnessAbsolute, BrightnessRelative, ColorAbsolute, batch dedup, and errors", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-gsh-exe-"));
  const cfgPath = path.join(tmpDir, "site-config.json");
  const prevEnv = process.env.POCKET_CLOUD_SITE_CONFIG;
  const siteConfig = makeTestSiteConfig();
  fs.writeFileSync(cfgPath, JSON.stringify(siteConfig), "utf8");
  process.env.POCKET_CLOUD_SITE_CONFIG = cfgPath;

  const calls = [];
  const mockExec = async (cmd) => {
    calls.push(cmd);
    return {
      ok: true,
      results: [{ ok: true }],
    };
  };

  try {
    // 1. Batch OnOff + BrightnessAbsolute(0 -> OFF) + BrightnessRelative + ColorAbsolute (temp & rgb) + unknown id
    const execRes = await handleExecute(
      "req-exec-1",
      {
        commands: [
          {
            devices: [{ id: "pc-light:kitchen" }, { id: "pc-light:downstairs" }, { id: "pc-light:missing" }],
            execution: [
              { command: "action.devices.commands.OnOff", params: { on: true } },
              { command: "action.devices.commands.BrightnessAbsolute", params: { brightness: 50 } },
              { command: "action.devices.commands.BrightnessAbsolute", params: { brightness: 0 } },
            ],
          },
          {
            devices: [{ id: "pc-light:kitchen" }],
            execution: [
              { command: "action.devices.commands.BrightnessRelative", params: { brightnessRelativePercent: 20 } },
              { command: "action.devices.commands.ColorAbsolute", params: { color: { temperature: 4000 } } },
            ],
          },
          {
            devices: [{ id: "pc-light:office" }],
            execution: [
              { command: "action.devices.commands.ColorAbsolute", params: { color: { spectrumRGB: 0x112233 } } },
            ],
          },
        ],
      },
      {
        siteConfig,
        overview: makeMockOverview(),
        executeVoiceLightCommand: mockExec,
      }
    );

    assert.equal(calls.length, 6);
    // Deduped z2mTargets across kitchen + downstairs: ["kitchen", "office"]
    assert.deepStrictEqual(calls[0].z2mTargets, ["kitchen", "office"]);
    assert.deepStrictEqual(calls[0].haEntities, ["light.pantry"]);
    assert.equal(calls[0].state, "ON");

    assert.equal(calls[1].state, "ON");
    assert.equal(calls[1].brightness, 127);

    assert.equal(calls[2].state, "OFF");
    assert.equal(calls[2].brightness, undefined);

    // Kitchen starts at 50% in mock overview -> +20% = 70% -> 178
    assert.equal(calls[3].state, "ON");
    assert.equal(calls[3].brightness, Math.round(0.7 * 254));

    assert.equal(calls[4].colorTempKelvin, 4000);
    assert.equal(calls[4].colorTemp, 250);

    assert.deepStrictEqual(calls[5].color.rgb, [0x11, 0x22, 0x33]);

    const cmds = execRes.payload.commands;
    assert.equal(cmds[0].status, "ERROR");
    assert.equal(cmds[0].errorCode, "deviceNotFound");
    assert.deepStrictEqual(cmds[0].ids, ["pc-light:missing"]);

    assert.equal(cmds[1].status, "SUCCESS");
    assert.equal(cmds[2].states.brightness, 50);
    assert.equal(cmds[3].states.on, false);
    assert.equal(cmds[4].states.brightness, 70);
    assert.equal(cmds[5].states.color.temperatureK, 4000);
    assert.equal(cmds[6].states.color.spectrumRgb, 0x112233);

    // 2. Failing executor -> deviceOffline
    const failRes = await handleFulfillment(
      {
        requestId: "req-fail-1",
        inputs: [
          {
            intent: "action.devices.EXECUTE",
            payload: {
              commands: [
                {
                  devices: [{ id: "pc-light:kitchen" }],
                  execution: [{ command: "action.devices.commands.OnOff", params: { on: false } }],
                },
              ],
            },
          },
        ],
      },
      {
        siteConfig,
        overview: makeMockOverview(),
        executeVoiceLightCommand: async () => ({ ok: false, results: [{ ok: false, error: "timeout" }] }),
      }
    );
    assert.equal(failRes.payload.commands[0].status, "ERROR");
    assert.equal(failRes.payload.commands[0].errorCode, "deviceOffline");

    // 3. DISCONNECT returns {}
    const discRes = await handleFulfillment({
      requestId: "req-disc-1",
      inputs: [{ intent: "action.devices.DISCONNECT" }],
    });
    assert.deepStrictEqual(discRes, {});
  } finally {
    if (prevEnv === undefined) delete process.env.POCKET_CLOUD_SITE_CONFIG;
    else process.env.POCKET_CLOUD_SITE_CONFIG = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("google-smarthome supports googleName, googleNicknames, googleExclude, explicit roomHint on floor targets, and room-ID prefix fallback", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-gsh-ov-"));
  const cfgPath = path.join(tmpDir, "site-config.json");
  const prevEnv = process.env.POCKET_CLOUD_SITE_CONFIG;
  const base = makeTestSiteConfig();
  base.voiceLights.lightTargets = [
    {
      id: "all_lights",
      label: "all lights",
      aliases: ["all lights", "everything"],
      roomHint: "House Zones",
      googleName: "Whole House Lights",
      googleNicknames: ["whole house lights", "house lights"],
      z2mTargets: ["kitchen"],
      haEntities: [],
    },
    {
      id: "kitchen_sink",
      label: "kitchen sink light",
      aliases: ["kitchen sink", "sink"],
      z2mTargets: ["kitchen_sink_bulb"],
      haEntities: [],
    },
    {
      id: "hidden_light",
      label: "hidden light",
      aliases: ["hidden"],
      googleExclude: true,
      z2mTargets: ["hidden_bulb"],
      haEntities: [],
    },
  ];
  fs.writeFileSync(cfgPath, JSON.stringify(base), "utf8");
  process.env.POCKET_CLOUD_SITE_CONFIG = cfgPath;

  try {
    const syncRes = await handleSync("req-ov-1", {
      siteConfig: base,
      overview: null,
      agentUserId: "test-user-ov",
    });

    const byId = new Map(syncRes.payload.devices.map((d) => [d.id, d]));
    assert.equal(byId.has("pc-light:hidden_light"), false);

    const allLights = byId.get("pc-light:all_lights");
    assert.ok(allLights);
    assert.equal(allLights.roomHint, "House Zones");
    assert.equal(allLights.name.name, "Whole House Lights");
    assert.deepStrictEqual(allLights.name.nicknames, ["whole house lights", "house lights"]);

    // Overview is null, yet kitchen_sink resolves roomHint via kitchen_ prefix against houseProfile.rooms
    const kitchenSink = byId.get("pc-light:kitchen_sink");
    assert.ok(kitchenSink);
    assert.equal(kitchenSink.roomHint, "Kitchen");
  } finally {
    if (prevEnv === undefined) delete process.env.POCKET_CLOUD_SITE_CONFIG;
    else process.env.POCKET_CLOUD_SITE_CONFIG = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("google-smarthome caches Home Hub overview within TTL and falls back to last-good overview on fetch error", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-gsh-cache-"));
  const cfgPath = path.join(tmpDir, "site-config.json");
  const prevEnv = process.env.POCKET_CLOUD_SITE_CONFIG;
  const siteConfig = makeTestSiteConfig();
  fs.writeFileSync(cfgPath, JSON.stringify(siteConfig), "utf8");
  process.env.POCKET_CLOUD_SITE_CONFIG = cfgPath;
  clearOverviewCache();

  let fetchCount = 0;
  let shouldFail = false;
  const mockFetch = async (_url, init) => {
    fetchCount += 1;
    assert.equal(init.headers["Accept-Encoding"], "gzip");
    if (shouldFail) {
      throw new Error("simulated timeout");
    }
    return {
      ok: true,
      async json() {
        return makeMockOverview();
      },
    };
  };

  try {
    const first = await handleSync("req-cache-1", {
      siteConfig,
      homeHubBaseUrl: "http://127.0.0.1:19999/home-hub",
      fetchImpl: mockFetch,
    });
    assert.equal(fetchCount, 1);
    const office1 = first.payload.devices.find((d) => d.id === "pc-light:office");
    assert.equal(office1.attributes.colorModel, "rgb");

    // Within 5s TTL: served from cache without hitting fetchImpl
    shouldFail = true;
    const second = await handleQuery(
      "req-cache-2",
      { devices: [{ id: "pc-light:kitchen" }] },
      {
        siteConfig,
        homeHubBaseUrl: "http://127.0.0.1:19999/home-hub",
        fetchImpl: mockFetch,
      }
    );
    assert.equal(fetchCount, 1);
    assert.equal(second.payload.devices["pc-light:kitchen"].brightness, 50);

    // Clear cache and test disableOverviewCache=true on failing fetch -> clean null fallback
    clearOverviewCache();
    const third = await handleSync("req-cache-3", {
      siteConfig,
      homeHubBaseUrl: "http://127.0.0.1:19999/home-hub",
      fetchImpl: mockFetch,
      disableOverviewCache: true,
    });
    assert.equal(fetchCount, 2);
    const bedroom3 = third.payload.devices.find((d) => d.id === "pc-light:bedroom_lamp");
    assert.equal(bedroom3.roomHint, "Master Bedroom");
  } finally {
    clearOverviewCache();
    if (prevEnv === undefined) delete process.env.POCKET_CLOUD_SITE_CONFIG;
    else process.env.POCKET_CLOUD_SITE_CONFIG = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("google-smarthome supports willReportState option, buildReportStatePayload, and computeTargetsFingerprint", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-gsh-rs-"));
  const cfgPath = path.join(tmpDir, "site-config.json");
  const prevEnv = process.env.POCKET_CLOUD_SITE_CONFIG;
  const siteConfig = makeTestSiteConfig();
  fs.writeFileSync(cfgPath, JSON.stringify(siteConfig), "utf8");
  process.env.POCKET_CLOUD_SITE_CONFIG = cfgPath;

  try {
    const syncDefault = await handleSync("req-rs-1", { siteConfig, overview: makeMockOverview() });
    assert.ok(syncDefault.payload.devices.every((d) => d.willReportState === false));

    const syncEnabled = await handleSync("req-rs-2", {
      siteConfig,
      overview: makeMockOverview(),
      willReportState: true,
    });
    assert.ok(syncEnabled.payload.devices.every((d) => d.willReportState === true));

    const emptyPayload = buildReportStatePayload({ siteConfig, overview: null });
    assert.equal(emptyPayload.hasOverview, false);
    assert.equal(emptyPayload.deviceCount, 0);
    assert.deepStrictEqual(emptyPayload.states, {});

    const rs = buildReportStatePayload({ siteConfig, overview: makeMockOverview() });
    assert.equal(rs.hasOverview, true);
    assert.ok(rs.deviceCount >= 4);
    const kitchen = rs.states["pc-light:kitchen"];
    assert.ok(kitchen);
    assert.equal("status" in kitchen, false);
    assert.equal(kitchen.online, true);
    assert.equal(kitchen.on, true);
    assert.equal(kitchen.brightness, 50);
    assert.ok(kitchen.color && typeof kitchen.color.temperatureK === "number");

    const office = rs.states["pc-light:office"];
    assert.ok(office);
    assert.equal("status" in office, false);
    assert.equal(office.online, true);
    assert.equal(office.on, true);
    assert.ok(office.color && typeof office.color.spectrumRgb === "number");

    const fp1 = computeTargetsFingerprint(siteConfig);
    const fp2 = computeTargetsFingerprint(JSON.parse(JSON.stringify(siteConfig)));
    assert.equal(fp1, fp2);

    const mutated = JSON.parse(JSON.stringify(siteConfig));
    mutated.voiceLights.lightTargets[2].googleName = "Renamed Kitchen";
    const cfgPath2 = path.join(tmpDir, "site-config-2.json");
    fs.writeFileSync(cfgPath2, JSON.stringify(mutated), "utf8");
    process.env.POCKET_CLOUD_SITE_CONFIG = cfgPath2;
    const fp3 = computeTargetsFingerprint(mutated);
    assert.notEqual(fp1, fp3);

    mutated.voiceLights.lightTargets.push({
      id: "porch",
      label: "porch light",
      aliases: ["porch"],
      z2mTargets: ["porch"],
      haEntities: [],
    });
    const cfgPath3 = path.join(tmpDir, "site-config-3.json");
    fs.writeFileSync(cfgPath3, JSON.stringify(mutated), "utf8");
    process.env.POCKET_CLOUD_SITE_CONFIG = cfgPath3;
    const fp4 = computeTargetsFingerprint(mutated);
    assert.notEqual(fp3, fp4);
  } finally {
    if (prevEnv === undefined) delete process.env.POCKET_CLOUD_SITE_CONFIG;
    else process.env.POCKET_CLOUD_SITE_CONFIG = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
