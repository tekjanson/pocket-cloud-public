"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

process.env.POCKET_CLOUD_SITE_CONFIG = "none";

const {
  parseVoiceLightCommand,
  parseVoiceLockCommand,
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
    "Turn off the kitchen lights and then lock the front door",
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
    "Turn off the kitchen lights and then lock the front door",
    "Unlock the kitchen lights",
  ];
  for (const phrase of rejects) {
    assert.equal(parseVoiceLightCommand(phrase), null, `Expected null for: ${phrase}`);
    assert.equal(parseVoiceLockCommand(phrase), null, `Expected null lock command for: ${phrase}`);
  }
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
