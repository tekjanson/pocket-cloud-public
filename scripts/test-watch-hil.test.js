import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  parseArgs,
  parseCropRect,
  formatSerialCommand,
  buildHilPayload,
  parseSerialJsonReply,
  isLikelyOfflinePlaceholder,
  analyzeImageStats,
  transformImage,
  buildContactSheet,
} from "./watch-hil.mjs";

test("parseArgs splits command, positionals, and flags cleanly", () => {
  const res = parseArgs(["suite", "--out-dir", "/tmp/run", "--brightness=115", "--skip-camera"]);
  assert.equal(res.command, "suite");
  assert.deepEqual(res.args, []);
  assert.equal(res.flags["out-dir"], "/tmp/run");
  assert.equal(res.flags.brightness, "115");
  assert.equal(res.flags["skip-camera"], true);
});

test("parseCropRect validates coordinates", () => {
  assert.deepEqual(parseCropRect("100, 50, 410, 502"), { x: 100, y: 50, w: 410, h: 502 });
  assert.throws(() => parseCropRect("10,20,30"));
  assert.throws(() => parseCropRect("-5,10,100,100"));
  assert.throws(() => parseCropRect("0,0,0,100"));
});

test("formatSerialCommand formats all HIL verbs", () => {
  assert.equal(formatSerialCommand("status"), "UI_STATE");
  assert.equal(formatSerialCommand("screen", ["iphone"]), "SCREEN iphone");
  assert.equal(formatSerialCommand("tap", ["200", "145"]), "TAP 200 145");
  assert.equal(formatSerialCommand("bright", ["999"]), "BRIGHT 255");
  assert.equal(formatSerialCommand("bright", ["-5"]), "BRIGHT 0");
  assert.equal(formatSerialCommand("notify", ["iOS", "Alex", "Hi", "there"]), "NOTIFY iOS|Alex|Hi there");
  assert.equal(formatSerialCommand("call", ["Mom"]), "CALL Mom");
  assert.equal(formatSerialCommand("call-end"), "CALL_END");
  assert.equal(formatSerialCommand("clear-notifs"), "CLEAR_NOTIFS");
  assert.equal(formatSerialCommand("steps", ["4280"]), "STEPS 4280");
  assert.equal(formatSerialCommand("time", ["2026-12-22", "10:24:00"]), "TIME 2026-12-22 10:24:00");
});

test("buildHilPayload builds matching JSON payloads", () => {
  assert.deepEqual(buildHilPayload("tap", ["120", "460"]), { cmd: "tap", x: 120, y: 460 });
  assert.deepEqual(buildHilPayload("screen", ["pocket"]), { cmd: "screen", value: "pocket" });
  assert.deepEqual(buildHilPayload("bright", ["110"]), { cmd: "bright", value: 110 });
  assert.deepEqual(buildHilPayload("call", ["Dad"]), { cmd: "call", caller: "Dad" });
});

test("parseSerialJsonReply extracts last valid JSON line from noisy serial output", () => {
  const noisy = [
    "BLE connected: aa:bb:cc",
    '{"ok":true,"screen":"watch","brightness":175}',
    "trailing debug",
  ].join("\n");
  assert.deepEqual(parseSerialJsonReply(noisy), { ok: true, screen: "watch", brightness: 175 });
  assert.equal(parseSerialJsonReply("no json here"), null);
});

test("offline placeholder detection catches Frigate black error frames and passes lit frames", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-hil-test-"));
  const offlineImg = path.join(tmpDir, "offline.jpg");
  const liveImg = path.join(tmpDir, "live.jpg");
  const croppedImg = path.join(tmpDir, "cropped.jpg");
  const sheetImg = path.join(tmpDir, "sheet.jpg");

  try {
    const pyGen = `
import sys
from PIL import Image, ImageDraw
off = Image.new("RGB", (640, 360), (0, 0, 0))
d = ImageDraw.Draw(off)
d.ellipse([290, 120, 350, 180], outline=(255, 255, 255), width=6)
d.rectangle([180, 220, 460, 232], fill=(255, 255, 255))
off.save(sys.argv[1], "JPEG")

live = Image.new("RGB", (640, 360), (24, 34, 52))
dl = ImageDraw.Draw(live)
dl.rounded_rectangle([220, 60, 420, 300], radius=24, fill=(10, 16, 28), outline=(56, 189, 248), width=4)
dl.text((275, 160), "10:24", fill=(248, 250, 252))
live.save(sys.argv[2], "JPEG")
`;
    execFileSync("python3", ["-c", pyGen, offlineImg, liveImg]);

    const offStats = analyzeImageStats(offlineImg);
    const liveStats = analyzeImageStats(liveImg);
    assert.equal(isLikelyOfflinePlaceholder(offStats), true);
    assert.equal(isLikelyOfflinePlaceholder(liveStats), false);

    const cropped = transformImage(liveImg, croppedImg, { crop: { x: 200, y: 40, w: 240, h: 280 }, rotate: 0 });
    assert.equal(cropped.width, 240);
    assert.equal(cropped.height, 280);
    assert.equal(fs.existsSync(croppedImg), true);

    const sheet = buildContactSheet(
      [
        { label: "Watch Face", image: croppedImg },
        { label: "iPhone Remote", image: null, note: "Camera skipped" },
      ],
      sheetImg
    );
    assert.equal(sheet.count, 2);
    assert.equal(fs.existsSync(sheetImg), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
