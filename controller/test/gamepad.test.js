"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const GAMEPAD_PY = path.resolve(__dirname, "../../gamepad/pocket-gamepad.py");

function runPy(code) {
  const out = execFileSync("python3", ["-c", code, GAMEPAD_PY], {
    encoding: "utf8",
    timeout: 10000,
  });
  return JSON.parse(out.trim());
}

describe("pocket-gamepad controller matching", () => {
  it("matches 8BitDo, Stadia, Xbox, DualSense and rejects non-gamepad sub-devices", () => {
    const result = runPy(`
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("pocket_gamepad", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

cases = {
    "match_8bitdo_bt": mod.matches_gamepad({
        "name": "8BitDo Ultimate 2C Wireless",
        "vendor": 0x2dc8,
        "product": 0x301c,
        "keyBits": [304, 305, 307, 308, 310, 311, 314, 315],
    }),
    "match_8bitdo_by_name": mod.matches_gamepad({
        "name": "8BitDo Ultimate 2C Wireless",
        "vendor": 0x0000,
        "product": 0x0000,
        "keyBits": [288, 289],
    }),
    "match_stadia_vid_pid": mod.matches_gamepad({
        "name": "Gamepad-80d4",
        "vendor": 0x18d1,
        "product": 0x9400,
        "keyBits": [],
    }),
    "match_xbox": mod.matches_gamepad({
        "name": "Xbox Wireless Controller",
        "vendor": 0x045e,
        "product": 0x0b13,
        "keyBits": [304, 305],
    }),
    "match_dualsense": mod.matches_gamepad({
        "name": "DualSense Wireless Controller",
        "vendor": 0x054c,
        "product": 0x0ce6,
        "keyBits": [304, 305],
    }),
    "reject_8bitdo_consumer": mod.matches_gamepad({
        "name": "8BitDo Ultimate 2C Wireless Consumer Control",
        "vendor": 0x2dc8,
        "product": 0x301c,
        "keyBits": [113, 114, 115],
    }),
    "reject_keyboard": mod.matches_gamepad({
        "name": "AT Translated Set 2 keyboard",
        "vendor": 0x0001,
        "product": 0x0001,
        "keyBits": [1, 2, 3, 28, 30],
    }),
    "reject_hdmi": mod.matches_gamepad({
        "name": "vc4-hdmi-0 HDMI Jack",
        "vendor": 0x0000,
        "product": 0x0000,
        "keyBits": [],
    }),
    "name_8bitdo": mod.is_bt_gamepad_name("8BitDo Ultimate 2C Wireless"),
    "name_stadia": mod.is_bt_gamepad_name("Gamepad-80d4"),
    "name_xbox": mod.is_bt_gamepad_name("Xbox Wireless Controller"),
    "name_dualsense": mod.is_bt_gamepad_name("DualSense Wireless Controller"),
    "name_reject_govee": mod.is_bt_gamepad_name("Govee_H6609_594B"),
    "name_reject_swan": mod.is_bt_gamepad_name("SWAN"),
    "name_reject_lockly": mod.is_bt_gamepad_name("LOCKLY5B029738"),
    "alias_present": mod.list_paired_stadia_devices is mod.list_paired_bt_gamepads,
}
print(json.dumps(cases))
`);

    assert.equal(result.match_8bitdo_bt, true);
    assert.equal(result.match_8bitdo_by_name, true);
    assert.equal(result.match_stadia_vid_pid, true);
    assert.equal(result.match_xbox, true);
    assert.equal(result.match_dualsense, true);
    assert.equal(result.reject_8bitdo_consumer, false);
    assert.equal(result.reject_keyboard, false);
    assert.equal(result.reject_hdmi, false);
    assert.equal(result.name_8bitdo, true);
    assert.equal(result.name_stadia, true);
    assert.equal(result.name_xbox, true);
    assert.equal(result.name_dualsense, true);
    assert.equal(result.name_reject_govee, false);
    assert.equal(result.name_reject_swan, false);
    assert.equal(result.name_reject_lockly, false);
    assert.equal(result.alias_present, true);
  });
});
