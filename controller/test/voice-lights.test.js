"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

process.env.POCKET_CLOUD_SITE_CONFIG = "none";

const {
  parseVoiceLightCommand,
  parseVoiceLockCommand,
  parseCompoundVoiceCommand,
  executeVoiceLightCommand,
  VOICE_LIGHT_TARGETS,
  VOICE_LOCK_TARGETS,
} = require("../../agent/voice-lights");

test("parses floors, rooms, and fixtures across polite wrappers and phrasing variants", () => {
  const downstairs = parseVoiceLightCommand("Turn off the downstairs lights.");
  assert.ok(downstairs);
  assert.equal(downstairs.targetId, "downstairs");
  assert.equal(downstairs.state, "OFF");
  assert.ok(downstairs.z2mTargets.includes("downstairs lights"));
  assert.ok(downstairs.z2mTargets.includes("office"));

  const polite = parseVoiceLightCommand("Hey, can you turn on the kitchen lights please?");
  assert.ok(polite);
  assert.equal(polite.targetId, "kitchen");
  assert.equal(polite.state, "ON");

  const lightsInRoom = parseVoiceLightCommand("Turn on the lights in the sitting room");
  assert.ok(lightsInRoom);
  assert.equal(lightsInRoom.targetId, "sitting_room");
  assert.equal(lightsInRoom.state, "ON");

  const putOn = parseVoiceLightCommand("Put the dining room lights on");
  assert.ok(putOn);
  assert.equal(putOn.targetId, "dining_room");
  assert.equal(putOn.state, "ON");

  const toggle = parseVoiceLightCommand("Toggle the foyer light");
  assert.ok(toggle);
  assert.equal(toggle.targetId, "foyer");
  assert.equal(toggle.state, "TOGGLE");

  const lamps = parseVoiceLightCommand("Turn off the downstairs lamps");
  assert.ok(lamps);
  assert.equal(lamps.targetId, "downstairs_lamps");
  assert.deepEqual(lamps.z2mTargets, ["sitting and dining lamps"]);

  const archLamp = parseVoiceLightCommand("Turn on the office architect lamp");
  assert.ok(archLamp);
  assert.equal(archLamp.targetId, "office_architect");
  assert.deepEqual(archLamp.z2mTargets, ["office architect lamp"]);

  const deskLamp = parseVoiceLightCommand("Turn off the office lamp");
  assert.ok(deskLamp);
  assert.equal(deskLamp.targetId, "office_lamp");
  assert.deepEqual(deskLamp.z2mTargets, ["office lamp"]);

  const accentLamp = parseVoiceLightCommand("Turn off the accent lamp");
  assert.ok(accentLamp);
  assert.equal(accentLamp.targetId, "accent_lamp");

  const guestLamp = parseVoiceLightCommand("Turn off the bedroom 2 lamp");
  assert.ok(guestLamp);
  assert.equal(guestLamp.targetId, "bedroom_2");
  assert.deepEqual(guestLamp.z2mTargets, ["bedroom 2 lamp"]);

  const mediaRoom = parseVoiceLightCommand("Turn on the media room light");
  assert.ok(mediaRoom);
  assert.equal(mediaRoom.targetId, "media_room");
  assert.deepEqual(mediaRoom.haEntities, ["light.media_room_light"]);

  const stairs = parseVoiceLightCommand("Turn off the stairs lights");
  assert.ok(stairs);
  assert.equal(stairs.targetId, "stairs");

  const sink = parseVoiceLightCommand("Turn on the kitchen sink");
  assert.ok(sink);
  assert.equal(sink.targetId, "kitchen_sink");

  const ambient = parseVoiceLightCommand("Turn off the ambient lamps");
  assert.ok(ambient);
  assert.equal(ambient.targetId, "ambient_lamps");

  const shed = parseVoiceLightCommand("Turn on the shed light");
  assert.ok(shed);
  assert.equal(shed.targetId, "shed");

  const all = parseVoiceLightCommand("Turn off all lights");
  assert.ok(all);
  assert.equal(all.targetId, "all_lights");
  assert.equal(all.state, "OFF");
});

test("parses brightness percentages and presets including 0% -> OFF", () => {
  const pct = parseVoiceLightCommand("Set the office lights to 40%");
  assert.ok(pct);
  assert.equal(pct.targetId, "office");
  assert.equal(pct.state, "ON");
  assert.equal(pct.brightness, 102);

  const zeroPct = parseVoiceLightCommand("Set the office lights to 0%");
  assert.ok(zeroPct);
  assert.equal(zeroPct.targetId, "office");
  assert.equal(zeroPct.state, "OFF");
  assert.equal(zeroPct.brightness, null);

  const dim = parseVoiceLightCommand("Dim the bedroom lights");
  assert.ok(dim);
  assert.equal(dim.targetId, "bedroom");
  assert.equal(dim.state, "ON");
  assert.equal(dim.brightness, 64);

  const brighten = parseVoiceLightCommand("Brighten the kitchen");
  assert.ok(brighten);
  assert.equal(brighten.targetId, "kitchen");
  assert.equal(brighten.state, "ON");
  assert.equal(brighten.brightness, 254);

  const nightMode = parseVoiceLightCommand("Set the kitchen to night mode");
  assert.ok(nightMode);
  assert.equal(nightMode.targetId, "kitchen");
  assert.equal(nightMode.state, "ON");
  assert.equal(nightMode.brightness, 38);

  const half = parseVoiceLightCommand("Set the dining room to half");
  assert.ok(half);
  assert.equal(half.targetId, "dining_room");
  assert.equal(half.brightness, 128);

  const full = parseVoiceLightCommand("Set the sitting room to full");
  assert.ok(full);
  assert.equal(full.targetId, "sitting_room");
  assert.equal(full.brightness, 254);
});

test("safely rejects bare rooms, critical plugs, questions, timers, and non-light prompts", () => {
  const rejects = [
    "",
    "you",
    "Turn off the office",
    "Turn off the kitchen",
    "Turn off cluster-power",
    "Turn off the garage freezer",
    "Turn off the EV charger",
    "Turn off workstation power",
    "Turn off bedroom router",
    "Why are the kitchen lights on?",
    "Turn off the downstairs lights in 5 minutes",
    "Check the status of the downstairs lights",
    "Add a fast path for the lights in the codebase",
  ];
  for (const phrase of rejects) {
    assert.equal(parseVoiceLightCommand(phrase), null, `Expected null for: ${phrase}`);
  }
});

test("never includes 'bedroom router' in bedroom, upstairs, or all_lights targets", () => {
  for (const target of VOICE_LIGHT_TARGETS) {
    assert.equal(
      target.z2mTargets.some((t) => /bedroom\s*router/i.test(t)),
      false,
      `Target ${target.id} must never include bedroom router`
    );
  }
});

test("executeVoiceLightCommand sends parallel Z2M and batched HA requests with auth header", async () => {
  const cmd = parseVoiceLightCommand("Turn off the downstairs lights.");
  assert.ok(cmd);

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true };
      },
    };
  };

  const res = await executeVoiceLightCommand(cmd, {
    baseUrl: "http://127.0.0.1:8080/home-hub/",
    token: "secret-tok",
    fetchImpl: fakeFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(calls.length, cmd.z2mTargets.length);
  for (const c of calls) {
    assert.equal(c.method, "POST");
    assert.equal(c.headers["X-Cluster-Token"], "secret-tok");
  }
  const z2mCalls = calls.filter((c) => c.url === "http://127.0.0.1:8080/home-hub/api/z2m/control");
  assert.equal(z2mCalls.length, cmd.z2mTargets.length);
  assert.deepEqual(z2mCalls[0].body.payload, { state: "OFF" });

  const kitchenCmd = parseVoiceLightCommand("Turn off the kitchen lights.");
  assert.ok(kitchenCmd);
  calls.length = 0;
  const kRes = await executeVoiceLightCommand(kitchenCmd, {
    baseUrl: "http://127.0.0.1:8080/home-hub/",
    token: "secret-tok",
    fetchImpl: fakeFetch,
  });
  assert.equal(kRes.ok, true);
  const haCalls = calls.filter((c) => c.url === "http://127.0.0.1:8080/home-hub/api/ha/service");
  assert.equal(haCalls.length, 1);
  assert.equal(haCalls[0].body.domain, "light");
  assert.equal(haCalls[0].body.service, "turn_off");
  assert.deepEqual(haCalls[0].body.data.entity_id, kitchenCmd.haEntities);
});

test("executeVoiceLightCommand reports failure when Home Hub returns 503", async () => {
  const cmd = parseVoiceLightCommand("Turn on the kitchen lights");
  assert.ok(cmd);

  const fakeFetch = async () => ({
    ok: false,
    status: 503,
    async json() {
      return { ok: false, error: "MQTT disconnected" };
    },
  });

  const res = await executeVoiceLightCommand(cmd, { fetchImpl: fakeFetch });
  assert.equal(res.ok, false);
  assert.match(res.error, /MQTT disconnected/);
});

test("parses single-door, all-door, and multi-door lock/unlock commands with natural spoken wrappers", () => {
  assert.equal(VOICE_LOCK_TARGETS.length, 4);

  const singleCases = [
    ["Unlock the garage door", "garage_door", "UNLOCK", ["garage door lock"]],
    ["Lock the garage door", "garage_door", "LOCK", ["garage door lock"]],
    ["I want to unlock the garage door.", "garage_door", "UNLOCK", ["garage door lock"]],
    ["I wanted to lock the side door", "front_door", "LOCK", ["front door lock"]],
    ["Lock the front door", "front_door", "LOCK", ["front door lock"]],
    ["Unlock the side door", "front_door", "UNLOCK", ["front door lock"]],
    ["Lock the foyer door", "front_door", "LOCK", ["front door lock"]],
    ["Hey, can you lock the back door please?", "back_door", "LOCK", ["back door lock"]],
    ["Unlock the rear door", "back_door", "UNLOCK", ["back door lock"]],
    ["Lock the garage", "garage_door", "LOCK", ["garage door lock"]],
    ["Deadbolt the front door", "front_door", "LOCK", ["front door lock"]],
    ["Unbolt the back door", "back_door", "UNLOCK", ["back door lock"]],
  ];

  for (const [phrase, expectedId, expectedState, expectedZ2m] of singleCases) {
    const parsed = parseVoiceLightCommand(phrase);
    assert.ok(parsed, `Expected command match for: ${phrase}`);
    assert.equal(parsed.kind, "lock");
    assert.equal(parsed.targetId, expectedId);
    assert.equal(parsed.state, expectedState);
    assert.deepEqual(parsed.z2mTargets, expectedZ2m);
    assert.deepEqual(parsed.haEntities, []);
    assert.equal(parseVoiceLockCommand(phrase)?.targetId, expectedId);
  }

  const allCases = [
    ["Lock all doors", "LOCK"],
    ["Lock all the doors", "LOCK"],
    ["Lock the doors", "LOCK"],
    ["Lock up", "LOCK"],
    ["Lock up the house", "LOCK"],
    ["Unlock all doors", "UNLOCK"],
  ];

  for (const [phrase, expectedState] of allCases) {
    const parsed = parseVoiceLightCommand(phrase);
    assert.ok(parsed, `Expected all_doors match for: ${phrase}`);
    assert.equal(parsed.kind, "lock");
    assert.equal(parsed.targetId, "all_doors");
    assert.equal(parsed.state, expectedState);
    assert.deepEqual(parsed.z2mTargets, ["front door lock", "back door lock", "garage door lock"]);
  }

  const multiFrontBack = parseVoiceLightCommand("Lock the front and back doors");
  assert.ok(multiFrontBack);
  assert.equal(multiFrontBack.kind, "lock");
  assert.equal(multiFrontBack.targetId, "multi_doors");
  assert.equal(multiFrontBack.state, "LOCK");
  assert.deepEqual(multiFrontBack.z2mTargets, ["front door lock", "back door lock"]);

  const multiGarageBack = parseVoiceLightCommand("Unlock the garage door and the back door");
  assert.ok(multiGarageBack);
  assert.equal(multiGarageBack.kind, "lock");
  assert.equal(multiGarageBack.targetId, "multi_doors");
  assert.equal(multiGarageBack.state, "UNLOCK");
  assert.deepEqual(multiGarageBack.z2mTargets, ["garage door lock", "back door lock"]);
});

test("safely rejects non-lock door phrases, critical garage devices, questions, and timers", () => {
  const rejects = [
    "Turn off the garage",
    "Turn off the garage freezer",
    "Open the garage door",
    "Close the garage door",
    "Is the garage door locked?",
    "Check if the back door is locked",
    "Lock the garage door in 5 minutes",
    "Garage door lock",
    "Unlock the kitchen lights",
  ];
  for (const phrase of rejects) {
    assert.equal(parseVoiceLightCommand(phrase), null, `Expected null for: ${phrase}`);
    assert.equal(parseVoiceLockCommand(phrase), null, `Expected null lock command for: ${phrase}`);
  }
  assert.equal(parseVoiceLockCommand("Turn off the kitchen lights and then lock the front door"), null);
});

test("executeVoiceLightCommand dispatches Z2M lock/unlock payloads with zero HA calls", async () => {
  const unlockCmd = parseVoiceLightCommand("I want to unlock the garage door");
  assert.ok(unlockCmd);

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true };
      },
    };
  };

  const unlockRes = await executeVoiceLightCommand(unlockCmd, {
    baseUrl: "http://127.0.0.1:8080/home-hub",
    token: "lock-tok",
    fetchImpl: fakeFetch,
  });
  assert.equal(unlockRes.ok, true);
  assert.equal(unlockRes.intent.kind, "lock");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8080/home-hub/api/z2m/control");
  assert.equal(calls[0].headers["X-Cluster-Token"], "lock-tok");
  assert.deepEqual(calls[0].body, {
    target: "garage door lock",
    payload: { state: "UNLOCK" },
  });

  calls.length = 0;
  const lockAllCmd = parseVoiceLightCommand("Lock all doors");
  assert.ok(lockAllCmd);
  const lockAllRes = await executeVoiceLightCommand(lockAllCmd, {
    baseUrl: "http://127.0.0.1:8080/home-hub",
    token: "lock-tok",
    fetchImpl: fakeFetch,
  });
  assert.equal(lockAllRes.ok, true);
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map((c) => c.body),
    [
      { target: "front door lock", payload: { state: "LOCK" } },
      { target: "back door lock", payload: { state: "LOCK" } },
      { target: "garage door lock", payload: { state: "LOCK" } },
    ]
  );
});

test("matches session-log home-control misses: verb-less %, color/color_temp, fillers, ASR homophones, and locks", () => {
  // Verb-less brightness percentages & presets
  const dining15 = parseVoiceLightCommand("Dining room lights to 15%.");
  assert.ok(dining15);
  assert.equal(dining15.targetId, "dining_room");
  assert.equal(dining15.state, "ON");
  assert.equal(dining15.brightness, Math.round(15 * 2.54));

  const kitchen10 = parseVoiceLightCommand("Kitchen lights to 10%.");
  assert.ok(kitchen10);
  assert.equal(kitchen10.targetId, "kitchen");
  assert.equal(kitchen10.state, "ON");
  assert.equal(kitchen10.brightness, Math.round(10 * 2.54));

  const kitchen25 = parseVoiceLightCommand("Kitchen lights 25%");
  assert.ok(kitchen25);
  assert.equal(kitchen25.targetId, "kitchen");
  assert.equal(kitchen25.brightness, Math.round(25 * 2.54));

  const kitchenNight = parseVoiceLightCommand("Kitchen lights to night mode");
  assert.ok(kitchenNight);
  assert.equal(kitchenNight.targetId, "kitchen");
  assert.equal(kitchenNight.brightness, 38);

  // Leading conversational fillers & verb-less on/off
  const andDownstairs = parseVoiceLightCommand("And turn off downstairs lights, please.");
  assert.ok(andDownstairs);
  assert.equal(andDownstairs.targetId, "downstairs");
  assert.equal(andDownstairs.state, "OFF");

  const andOffDownstairs = parseVoiceLightCommand("and off downstairs lights.");
  assert.ok(andOffDownstairs);
  assert.equal(andOffDownstairs.targetId, "downstairs");
  assert.equal(andOffDownstairs.state, "OFF");

  const heyEvan = parseVoiceLightCommand("Hey Evan, turn on kitchen lights thanks");
  assert.ok(heyEvan);
  assert.equal(heyEvan.targetId, "kitchen");
  assert.equal(heyEvan.state, "ON");

  // Color & color-temperature control
  const officeGreen = parseVoiceLightCommand("Set office to green.");
  assert.ok(officeGreen);
  assert.equal(officeGreen.targetId, "office");
  assert.equal(officeGreen.state, "ON");
  assert.deepEqual(officeGreen.color, { name: "green", rgb: [0, 255, 0] });
  assert.equal(officeGreen.colorTemp, null);

  const officePurple = parseVoiceLightCommand("Make the office lights purple.");
  assert.ok(officePurple);
  assert.equal(officePurple.targetId, "office");
  assert.deepEqual(officePurple.color, { name: "purple", rgb: [160, 32, 240] });

  const officeBlue = parseVoiceLightCommand("Turn office blue.");
  assert.ok(officeBlue);
  assert.equal(officeBlue.targetId, "office");
  assert.deepEqual(officeBlue.color, { name: "blue", rgb: [0, 0, 255] });

  const officeSkyBlue = parseVoiceLightCommand("Office lights to sky blue.");
  assert.ok(officeSkyBlue);
  assert.equal(officeSkyBlue.targetId, "office");
  assert.deepEqual(officeSkyBlue.color, { name: "sky blue", rgb: [135, 206, 235] });

  const officeWarmWhite = parseVoiceLightCommand("Set office to warm white.");
  assert.ok(officeWarmWhite);
  assert.equal(officeWarmWhite.targetId, "office");
  assert.equal(officeWarmWhite.color, null);
  assert.equal(officeWarmWhite.colorTemp, 370);
  assert.equal(officeWarmWhite.colorTempKelvin, 2700);
  assert.equal(officeWarmWhite.colorTempLabel, "warm white");

  const officeDaylight = parseVoiceLightCommand("Set office to daylight.");
  assert.ok(officeDaylight);
  assert.equal(officeDaylight.targetId, "office");
  assert.equal(officeDaylight.colorTemp, 167);
  assert.equal(officeDaylight.colorTempKelvin, 6000);

  const officeGreen50 = parseVoiceLightCommand("Set office to green at 50%.");
  assert.ok(officeGreen50);
  assert.equal(officeGreen50.targetId, "office");
  assert.deepEqual(officeGreen50.color, { name: "green", rgb: [0, 255, 0] });
  assert.equal(officeGreen50.brightness, 127);

  // ASR homophones & mid-utterance punctuation
  for (const phrase of ["Turn on fire light.", "Turn on for your light.", "Turn off four year light."]) {
    const foyer = parseVoiceLightCommand(phrase);
    assert.ok(foyer, `Expected foyer match for: ${phrase}`);
    assert.equal(foyer.targetId, "foyer");
  }

  const stairsLike = parseVoiceLightCommand("Turn on the stairs, like.");
  assert.ok(stairsLike);
  assert.equal(stairsLike.targetId, "stairs");
  assert.equal(stairsLike.state, "ON");

  const mediaClipped = parseVoiceLightCommand("In the media room. Light.");
  assert.ok(mediaClipped);
  assert.equal(mediaClipped.targetId, "media_room");
  assert.equal(mediaClipped.state, "ON");
  assert.equal(mediaClipped.brightness, 64);

  // ASR lock mishearings
  const walksHouse = parseVoiceLightCommand("Walks the house.");
  assert.ok(walksHouse);
  assert.equal(walksHouse.kind, "lock");
  assert.equal(walksHouse.targetId, "all_doors");
  assert.equal(walksHouse.state, "LOCK");

  const locksHouse = parseVoiceLightCommand("Locks the house.");
  assert.ok(locksHouse);
  assert.equal(locksHouse.kind, "lock");
  assert.equal(locksHouse.targetId, "all_doors");
  assert.equal(locksHouse.state, "LOCK");

  const lockGeratoar = parseVoiceLightCommand("Lock the Geratoar.");
  assert.ok(lockGeratoar);
  assert.equal(lockGeratoar.kind, "lock");
  assert.equal(lockGeratoar.targetId, "garage_door");
  assert.equal(lockGeratoar.state, "LOCK");

  const unlockGeratoar = parseVoiceLightCommand("Unlock the Geratoar.");
  assert.ok(unlockGeratoar);
  assert.equal(unlockGeratoar.kind, "lock");
  assert.equal(unlockGeratoar.targetId, "garage_door");
  assert.equal(unlockGeratoar.state, "UNLOCK");
});

test("executeVoiceLightCommand dispatches RGB color and color_temp payloads to Z2M and HA", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, async json() { return { ok: true }; } };
  };

  const greenCmd = parseVoiceLightCommand("Set kitchen to green at 50%");
  assert.ok(greenCmd);
  const greenRes = await executeVoiceLightCommand(greenCmd, {
    baseUrl: "http://127.0.0.1:8080/home-hub",
    fetchImpl: fakeFetch,
  });
  assert.equal(greenRes.ok, true);
  assert.equal(greenRes.summary, "kitchen lights -> ON (green, 50%)");
  const z2mCall = calls.find((c) => c.url.endsWith("/api/z2m/control"));
  assert.deepEqual(z2mCall.body.payload, {
    state: "ON",
    brightness: 127,
    color: { r: 0, g: 255, b: 0 },
  });
  const haCall = calls.find((c) => c.url.endsWith("/api/ha/service"));
  assert.deepEqual(haCall.body.data, {
    entity_id: ["light.pantry"],
    brightness: 127,
    rgb_color: [0, 255, 0],
  });

  calls.length = 0;
  const warmCmd = parseVoiceLightCommand("Set office to warm white");
  assert.ok(warmCmd);
  const warmRes = await executeVoiceLightCommand(warmCmd, {
    baseUrl: "http://127.0.0.1:8080/home-hub",
    fetchImpl: fakeFetch,
  });
  assert.equal(warmRes.ok, true);
  assert.equal(warmRes.summary, "office lights -> ON (warm white)");
  assert.deepEqual(calls[0].body.payload, {
    state: "ON",
    color_temp: 370,
  });
});

test("strictly rejects ambiguous, unsafe, and non-home-control phrases after expansion", () => {
  const rejects = [
    "I'll stay away.",
    "Lock the girl.",
    "Walk the dog.",
    "On the house.",
    "Off the office.",
    "Turn off the fire.",
    "Turn the lights in the kitchen.",
    "I'll turn the lights in the media room.",
    "What color are the office lights?",
    "Set the thermostat to 70%",
    "Set speaker volume to 50%",
    "Unlock walks the house",
    "Set office to green at 150%",
  ];
  for (const phrase of rejects) {
    assert.equal(parseVoiceLightCommand(phrase), null, `Expected null for: ${phrase}`);
  }
});

test("parses multi-target light combinations with shared modifiers, colors, and presets", () => {
  const kitchenFoyer = parseVoiceLightCommand("Turn off kitchen lights and foyer lights.");
  assert.ok(kitchenFoyer);
  assert.equal(kitchenFoyer.kind, "light");
  assert.equal(kitchenFoyer.targetId, "multi_lights");
  assert.equal(kitchenFoyer.state, "OFF");
  assert.deepEqual(kitchenFoyer.z2mTargets, ["kitchen", "pantry light", "foyer light"]);
  assert.deepEqual(kitchenFoyer.haEntities, ["light.pantry"]);

  const sharedEnd = parseVoiceLightCommand("Turn off the kitchen and foyer lights");
  assert.ok(sharedEnd);
  assert.equal(sharedEnd.targetId, "multi_lights");
  assert.equal(sharedEnd.state, "OFF");
  assert.deepEqual(sharedEnd.z2mTargets, ["kitchen", "pantry light", "foyer light"]);

  const threeRooms = parseVoiceLightCommand("Turn on kitchen, foyer, and stairs lights");
  assert.ok(threeRooms);
  assert.equal(threeRooms.targetId, "multi_lights");
  assert.equal(threeRooms.state, "ON");
  assert.deepEqual(threeRooms.z2mTargets, ["kitchen", "pantry light", "foyer light", "stairs"]);

  const lightsInTwo = parseVoiceLightCommand("Turn on the lights in the kitchen and dining room");
  assert.ok(lightsInTwo);
  assert.equal(lightsInTwo.targetId, "multi_lights");
  assert.equal(lightsInTwo.state, "ON");
  assert.deepEqual(lightsInTwo.z2mTargets, ["kitchen", "pantry light", "dining room lights"]);

  const verbLessEnd = parseVoiceLightCommand("Kitchen and foyer lights off");
  assert.ok(verbLessEnd);
  assert.equal(verbLessEnd.targetId, "multi_lights");
  assert.equal(verbLessEnd.state, "OFF");

  const lightsOffIn = parseVoiceLightCommand("Lights off in the kitchen and foyer");
  assert.ok(lightsOffIn);
  assert.equal(lightsOffIn.targetId, "multi_lights");
  assert.equal(lightsOffIn.state, "OFF");

  const pctTwo = parseVoiceLightCommand("Set kitchen and dining room lights to 50%");
  assert.ok(pctTwo);
  assert.equal(pctTwo.targetId, "multi_lights");
  assert.equal(pctTwo.state, "ON");
  assert.equal(pctTwo.brightness, 127);

  const warmThree = parseVoiceLightCommand("Set office, kitchen, and dining room to warm white");
  assert.ok(warmThree);
  assert.equal(warmThree.targetId, "multi_lights");
  assert.equal(warmThree.colorTemp, 370);
  assert.equal(warmThree.colorTempLabel, "warm white");

  const greenTwo = parseVoiceLightCommand("Set office and kitchen to green at 50%");
  assert.ok(greenTwo);
  assert.equal(greenTwo.targetId, "multi_lights");
  assert.deepEqual(greenTwo.color, { name: "green", rgb: [0, 255, 0] });
  assert.equal(greenTwo.brightness, 127);

  const dimTwo = parseVoiceLightCommand("Dim the kitchen and living room");
  assert.ok(dimTwo);
  assert.equal(dimTwo.targetId, "multi_lights");
  assert.equal(dimTwo.brightness, 64);

  const andInsideAlias = parseVoiceLightCommand("Turn off the sitting and dining lamps and the foyer light");
  assert.ok(andInsideAlias);
  assert.equal(andInsideAlias.targetId, "multi_lights");
  assert.deepEqual(andInsideAlias.z2mTargets, ["sitting and dining lamps", "foyer light"]);

  const inherentlyTwo = parseVoiceLightCommand("Turn on kitchen sink and pantry");
  assert.ok(inherentlyTwo);
  assert.equal(inherentlyTwo.targetId, "multi_lights");
  assert.equal(inherentlyTwo.state, "ON");
  assert.deepEqual(inherentlyTwo.z2mTargets, ["kitchen sink light", "pantry light"]);

  const turnOnPct = parseVoiceLightCommand("Turn on the kitchen lights to 50%");
  assert.ok(turnOnPct);
  assert.equal(turnOnPct.targetId, "kitchen");
  assert.equal(turnOnPct.state, "ON");
  assert.equal(turnOnPct.brightness, 127);
});

test("parses multi-action compound chains across lights, brightness, colors, and door locks", () => {
  const twoOps = parseVoiceLightCommand("Turn off kitchen lights and turn on foyer light");
  assert.ok(twoOps);
  assert.equal(twoOps.kind, "compound");
  assert.equal(twoOps.sequential, false);
  assert.equal(twoOps.actions.length, 2);
  assert.equal(twoOps.actions[0].targetId, "kitchen");
  assert.equal(twoOps.actions[0].state, "OFF");
  assert.equal(twoOps.actions[1].targetId, "foyer");
  assert.equal(twoOps.actions[1].state, "ON");

  const lightAndLock = parseVoiceLightCommand("Turn off the kitchen lights and lock the front door");
  assert.ok(lightAndLock);
  assert.equal(lightAndLock.kind, "compound");
  assert.equal(lightAndLock.sequential, false);
  assert.equal(lightAndLock.actions.length, 2);
  assert.equal(lightAndLock.actions[0].kind, "light");
  assert.equal(lightAndLock.actions[1].kind, "lock");

  const seqThen = parseVoiceLightCommand("Turn off the kitchen lights and then lock the front door");
  assert.ok(seqThen);
  assert.equal(seqThen.kind, "compound");
  assert.equal(seqThen.sequential, true);
  assert.equal(seqThen.actions.length, 2);
  assert.equal(seqThen.actions[0].targetId, "kitchen");
  assert.equal(seqThen.actions[1].targetId, "front_door");
  assert.ok(parseCompoundVoiceCommand("Turn off the kitchen lights and then lock the front door"));

  const bigChain = parseVoiceLightCommand(
    "Turn off kitchen lights, foyer lights, and stairs lights, dim bedroom to 20%, and lock the front and back doors"
  );
  assert.ok(bigChain);
  assert.equal(bigChain.kind, "compound");
  assert.equal(bigChain.actions.length, 3);
  assert.equal(bigChain.actions[0].targetId, "multi_lights");
  assert.equal(bigChain.actions[0].state, "OFF");
  assert.equal(bigChain.actions[1].targetId, "bedroom");
  assert.equal(bigChain.actions[1].brightness, 51);
  assert.equal(bigChain.actions[2].kind, "lock");
  assert.equal(bigChain.actions[2].targetId, "multi_doors");
  assert.deepEqual(bigChain.actions[2].z2mTargets, ["front door lock", "back door lock"]);

  const fourActions = parseVoiceLightCommand(
    "Turn off kitchen lights, turn off foyer lights, set bedroom to 20%, and lock all doors"
  );
  assert.ok(fourActions);
  assert.equal(fourActions.kind, "compound");
  assert.equal(fourActions.actions.length, 4);
  assert.equal(fourActions.actions[3].targetId, "all_doors");

  const periodSplit = parseVoiceLightCommand("Turn off kitchen lights. Lock all doors. Dim office to 30%.");
  assert.ok(periodSplit);
  assert.equal(periodSplit.kind, "compound");
  assert.equal(periodSplit.actions.length, 3);
  assert.equal(periodSplit.actions[2].targetId, "office");
  assert.equal(periodSplit.actions[2].brightness, 76);

  const twoColors = parseVoiceLightCommand("Set office to green and kitchen to warm white");
  assert.ok(twoColors);
  assert.equal(twoColors.kind, "compound");
  assert.equal(twoColors.actions.length, 2);
  assert.deepEqual(twoColors.actions[0].color, { name: "green", rgb: [0, 255, 0] });
  assert.equal(twoColors.actions[1].colorTemp, 370);

  const offOn = parseVoiceLightCommand("Turn kitchen lights off and foyer light on");
  assert.ok(offOn);
  assert.equal(offOn.kind, "compound");
  assert.equal(offOn.actions[0].state, "OFF");
  assert.equal(offOn.actions[1].state, "ON");

  const downstairsThenFoyer = parseVoiceLightCommand("Turn off downstairs lights and turn on foyer light");
  assert.ok(downstairsThenFoyer);
  assert.equal(downstairsThenFoyer.kind, "compound");
  assert.equal(downstairsThenFoyer.sequential, true);
  assert.equal(downstairsThenFoyer.actions[0].targetId, "downstairs");
  assert.equal(downstairsThenFoyer.actions[1].targetId, "foyer");
});

test("executeVoiceLightCommand dispatches multi-target, parallel compound, and sequential compound commands", async () => {
  const events = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    events.push({ phase: "start", target: body.target || body.data?.entity_id, state: body.payload?.state || body.service });
    await new Promise((r) => setTimeout(r, 10));
    events.push({ phase: "end", target: body.target || body.data?.entity_id, state: body.payload?.state || body.service });
    return { ok: true, status: 200, async json() { return { ok: true }; } };
  };

  const multiCmd = parseVoiceLightCommand("Turn off kitchen lights and foyer lights");
  assert.ok(multiCmd);
  const multiRes = await executeVoiceLightCommand(multiCmd, {
    baseUrl: "http://127.0.0.1:8080/home-hub",
    fetchImpl: fakeFetch,
  });
  assert.equal(multiRes.ok, true);
  assert.equal(multiRes.summary, "kitchen lights + foyer light -> OFF");
  assert.equal(multiRes.intent.z2mCount, 3);
  assert.equal(multiRes.intent.haCount, 1);

  events.length = 0;
  const parallelCmd = parseVoiceLightCommand("Turn off kitchen lights and lock the front door");
  assert.ok(parallelCmd);
  assert.equal(parallelCmd.sequential, false);
  const parallelRes = await executeVoiceLightCommand(parallelCmd, {
    baseUrl: "http://127.0.0.1:8080/home-hub",
    fetchImpl: fakeFetch,
  });
  assert.equal(parallelRes.ok, true);
  assert.equal(parallelRes.intent.kind, "compound");
  assert.equal(parallelRes.intent.sequential, false);
  assert.match(parallelRes.summary, /kitchen lights -> OFF; front door lock -> LOCK/);

  events.length = 0;
  const seqCmd = parseVoiceLightCommand("Turn off downstairs lights and turn on foyer light");
  assert.ok(seqCmd);
  assert.equal(seqCmd.sequential, true);
  const seqRes = await executeVoiceLightCommand(seqCmd, {
    baseUrl: "http://127.0.0.1:8080/home-hub",
    fetchImpl: fakeFetch,
  });
  assert.equal(seqRes.ok, true);
  assert.equal(seqRes.intent.sequential, true);
  const foyerOnStart = events.findIndex((e) => e.phase === "start" && e.target === "foyer light" && e.state === "ON");
  const lastDownstairsEnd = events.reduce(
    (acc, e, idx) => (e.phase === "end" && e.state === "OFF" ? idx : acc),
    -1
  );
  assert.ok(foyerOnStart > lastDownstairsEnd, "Action 1 (downstairs OFF) must finish before Action 2 (foyer ON) starts");
});

test("strictly rejects unsafe, bare-room, non-smart-home, and delayed compound utterances", () => {
  const unsafeRejects = [
    "Turn off the kitchen and the office",
    "Turn off the kitchen and foyer",
    "Turn off kitchen lights and check the weather",
    "Turn off kitchen lights and open the garage door",
    "Turn off kitchen lights and turn off the garage freezer",
    "Turn off kitchen lights and turn off cluster-power",
    "Turn off kitchen lights and play music",
    "Turn off kitchen lights and turn off foyer lights in 5 minutes",
  ];
  for (const phrase of unsafeRejects) {
    assert.equal(parseVoiceLightCommand(phrase), null, `Expected null for: ${phrase}`);
  }
});

test("strips Riddle's Diary wake prefixes before matching smart-home commands", () => {
  const r1 = parseVoiceLightCommand("Hey Riddle, turn on the kitchen sink light");
  assert.ok(r1);
  assert.equal(r1.targetId, "kitchen_sink");
  assert.equal(r1.state, "ON");

  const r2 = parseVoiceLightCommand("Diary, turn off the foyer light");
  assert.ok(r2);
  assert.equal(r2.targetId, "foyer");
  assert.equal(r2.state, "OFF");
});
