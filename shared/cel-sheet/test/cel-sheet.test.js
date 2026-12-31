"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const cel = require("../index");

test("cel-schema templates and prompts cover hero/enemy/flyer/quadruped/vfx", () => {
  for (const id of ["hero-12", "enemy-12", "flyer-12", "quadruped-12", "vfx-burst-12", "vfx-loop-12"]) {
    const tpl = cel.getTemplate(id);
    assert.equal(tpl.id, id);
    assert.equal(tpl.frameCount, 12);
    assert.equal(tpl.frames.length, 12);
  }
  const p = cel.buildSheetPrompts({
    id: "hero-test",
    template: "hero-12",
    stylePack: "boston-bastion-ink",
    subject: "Test hero",
    traits: "blue scarf",
    weapon: "brass wrench",
    guardrails: "no cap",
  });
  assert.match(p.sheetA, /3 columns × 2 rows/);
  assert.match(p.sheetA, /#00FF00/);
  assert.match(p.sheetB, /frames 6–11/);
  assert.match(p.sheetB, /no cap/);
  assert.match(p.buildRerollPrompt(9, "fix wrench angle"), /frame 9/);
});

test("cel-player samples looping and one-shot clips deterministically", () => {
  const tpl = cel.getTemplate("hero-12");
  const meta = {
    schemaVersion: cel.CEL_SCHEMA_VERSION,
    id: "demo",
    image: "demo-cel12.png",
    frameCount: 12,
    frameW: 256,
    frameH: 256,
    anchor: { x: 0.5, y: 0.92 },
    clips: tpl.clips,
  };
  assert.equal(cel.validateCelManifest(meta).ok, true);
  assert.equal(cel.sampleCelClip(meta, "run", 0).frame, 2);
  assert.equal(cel.sampleCelClip(meta, "run", 1 / 12 + 0.001).frame, 3);
  assert.equal(cel.sampleCelClip(meta, "run", 4 / 12 + 0.001).frame, 2); // loop wraps
  const slashEnd = cel.sampleCelClip(meta, "slash", 1.0);
  assert.equal(slashEnd.done, true);
  assert.equal(slashEnd.frame, 1);
});

test("compile-cel-sheet.py + verify-cel-sheet.py pass on synthetic 3x2 green sheets and catch frozen duplicates", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-sheet-test-"));
  const sheetA = path.join(tmp, "sheet-a.png");
  const sheetB = path.join(tmp, "sheet-b.png");
  const seed = path.join(tmp, "seed.png");
  const dupA = path.join(tmp, "dup-a.png");
  const outOk = path.join(tmp, "out-ok");
  const outDup = path.join(tmp, "out-dup");

  const pyMake = `
from PIL import Image, ImageDraw
import sys
def draw_char(img, cx, cy, pose):
    d = ImageDraw.Draw(img)
    # Torso
    d.rectangle([cx-18, cy-68, cx+18, cy-18], fill=(220, 120, 40, 255))
    # Head
    d.ellipse([cx-16, cy-100, cx+16, cy-68], fill=(240, 200, 165, 255))
    # Legs vary per pose
    spread = [-18, -10, 22, 6, -24, 14][pose % 6]
    d.line([cx-8, cy-18, cx-8+spread, cy+16], fill=(40, 60, 120, 255), width=10)
    d.line([cx+8, cy-18, cx+8-spread, cy+16], fill=(30, 50, 100, 255), width=10)
    # Arm/weapon varies
    arm = [10, 20, 32, -16, -26, 26][pose % 6]
    d.line([cx+12, cy-58, cx+12+arm, cy-42], fill=(220, 230, 255, 255), width=8)

for out, dup in [(sys.argv[1], False), (sys.argv[3], True)]:
    im = Image.new("RGBA", (900, 600), (0, 255, 0, 255))
    for i in range(6):
        cx = (i % 3) * 300 + 150
        cy = (i // 3) * 300 + 210
        draw_char(im, cx, cy, 0 if dup else i)
    im.save(out)

imb = Image.new("RGBA", (900, 600), (0, 255, 0, 255))
for i in range(6):
    cx = (i % 3) * 300 + 150
    cy = (i // 3) * 300 + 210
    draw_char(imb, cx, cy, i + 2)
imb.save(sys.argv[2])

s = Image.new("RGBA", (200, 200), (0, 255, 0, 255))
draw_char(s, 100, 150, 0)
s.save(sys.argv[4])
`;
  execFileSync("python3", ["-c", pyMake, sheetA, sheetB, dupA, seed]);

  execFileSync("python3", [
    cel.COMPILER_PATH,
    "compile",
    "--sheet-a", sheetA,
    "--sheet-b", sheetB,
    "--seed", seed,
    "--id", "syn-hero",
    "--out", outOk,
    "--template", "hero-12",
  ]);
  const metaPath = path.join(outOk, "syn-hero-cel12.json");
  assert.equal(fs.existsSync(path.join(outOk, "syn-hero-cel12.png")), true);
  assert.equal(fs.existsSync(path.join(outOk, "syn-hero-cel12-qa.png")), true);
  assert.equal(fs.existsSync(path.join(outOk, "syn-hero-cel12-preview.webp")), true);

  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  assert.equal(cel.validateCelManifest(meta).ok, true);

  const qaOk = JSON.parse(
    execFileSync("python3", [cel.VERIFIER_PATH, metaPath, "--seed", seed], { encoding: "utf8" })
  );
  assert.equal(qaOk.pass, true);
  assert.ok(qaOk.score >= 85, `Expected score >= 85, got ${qaOk.score}`);

  // Duplicate sheet A should fail motion contrast
  execFileSync("python3", [
    cel.COMPILER_PATH,
    "compile",
    "--sheet-a", dupA,
    "--sheet-b", sheetB,
    "--seed", seed,
    "--id", "dup-hero",
    "--out", outDup,
    "--template", "hero-12",
  ]);
  const qaDup = JSON.parse(
    execFileSync("python3", [cel.VERIFIER_PATH, path.join(outDup, "dup-hero-cel12.json"), "--seed", seed], { encoding: "utf8" })
  );
  assert.equal(qaDup.metrics.motionOk, false);
  assert.equal(qaDup.pass, false);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("v2 dynamic compile-pack packs base 12f + walk-8 + run-8 into 28-frame 8x4 2D atlas with reroll-patch and 2D player sampling", () => {
  assert.ok(cel.MOVESET_PRESETS["walk-8"]);
  assert.ok(cel.MOVESET_PRESETS["run-8"]);
  assert.ok(cel.MOVESET_PRESETS["glide-4"]);
  const glidePrompt = cel.buildClipPrompt({ id: "hero-test", subject: "Test Hero", stylePack: "boston-bastion-ink" }, { preset: "glide-4" });
  assert.match(glidePrompt, /2 columns × 2 rows/);
  assert.match(glidePrompt, /NO standing pose/);
  const walkPrompt = cel.buildClipPrompt({ id: "hero-test", subject: "Test Hero", stylePack: "boston-bastion-ink" }, { preset: "walk-8" });
  assert.match(walkPrompt, /4 columns × 2 rows/);
  assert.match(walkPrompt, /OPPOSITE half-stride/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-dyn-test-"));
  const clipsDir = path.join(tmp, "clips");
  fs.mkdirSync(clipsDir, { recursive: true });
  const sheetA = path.join(tmp, "sheet-a.png");
  const sheetB = path.join(tmp, "sheet-b.png");
  const walkSheet = path.join(clipsDir, "walk.png");
  const runSheet = path.join(clipsDir, "run.png");
  const seed = path.join(tmp, "seed.png");
  const patchImg = path.join(tmp, "patch.png");

  const pyMake = `
from PIL import Image, ImageDraw
import sys
def draw_char(img, cx, cy, pose, lean=0):
    d = ImageDraw.Draw(img)
    d.rectangle([cx-14+lean, cy-58, cx+14+lean, cy-16], fill=(220, 120, 40, 255))
    d.ellipse([cx-13+lean, cy-84, cx+13+lean, cy-58], fill=(240, 200, 165, 255))
    sp = [-20, -10, 4, 16, 22, 10, -4, -18][pose % 8]
    d.line([cx-6, cy-16, cx-6+sp, cy+16], fill=(40, 60, 120, 255), width=8)
    d.line([cx+6, cy-16, cx+6-sp, cy+16], fill=(30, 50, 100, 255), width=8)
    arm = [14, 24, 6, -12, -22, -10, 4, 20][pose % 8]
    d.line([cx+10+lean, cy-50, cx+10+lean+arm, cy-36], fill=(220, 230, 255, 255), width=6)

def make_grid(path, cols, rows, lean=0, offset=0):
    cw, ch = 220, 240
    im = Image.new("RGBA", (cw*cols, ch*rows), (0, 255, 0, 255))
    for i in range(cols*rows):
        cx = (i % cols)*cw + cw//2
        cy = (i // cols)*ch + 168
        draw_char(im, cx, cy, i + offset, lean=lean)
    im.save(path)

make_grid(sys.argv[1], 3, 2, 0, 0)
make_grid(sys.argv[2], 3, 2, 2, 2)
make_grid(sys.argv[3], 4, 2, 0, 0)
make_grid(sys.argv[4], 4, 2, 6, 1)
s = Image.new("RGBA", (200, 200), (0, 255, 0, 255))
draw_char(s, 100, 140, 0)
s.save(sys.argv[5])
p = Image.new("RGBA", (200, 200), (0, 255, 0, 255))
draw_char(p, 100, 140, 5, lean=4)
p.save(sys.argv[6])
`;
  execFileSync("python3", ["-c", pyMake, sheetA, sheetB, walkSheet, runSheet, seed, patchImg]);

  const specPath = path.join(tmp, "spec.json");
  fs.writeFileSync(specPath, JSON.stringify({
    id: "dyn-hero",
    label: "Dyn Hero",
    template: "hero-12",
    stylePack: "boston-bastion-ink",
    seedFile: "seed.png",
    dynamicClips: {
      walk: { preset: "walk-8", cols: 4, rows: 2, frames: 8, fps: 12, loop: true, sheetFile: "clips/walk.png" },
      run: { preset: "run-8", cols: 4, rows: 2, frames: 8, fps: 15, loop: true, sheetFile: "clips/run.png" },
    },
  }));

  execFileSync("python3", [cel.COMPILER_PATH, "compile-pack", "--spec", specPath, "--out", tmp, "--frame-w", "128", "--frame-h", "128"]);
  const metaPath = path.join(tmp, "dyn-hero-cel12.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  assert.equal(meta.schemaVersion, 2);
  assert.equal(meta.frameCount, 28);
  assert.equal(meta.cols, 8);
  assert.equal(meta.rows, 4);
  assert.equal(meta.clips.walk.frames.length, 8);
  assert.equal(meta.clips.run.frames.length, 8);
  assert.equal(cel.validateCelManifest(meta).ok, true);

  const qa = JSON.parse(execFileSync("python3", [cel.VERIFIER_PATH, metaPath, "--seed", seed], { encoding: "utf8" }));
  assert.equal(qa.pass, true);
  assert.ok(qa.metrics.perClipMotion.walk.ok, "walk-8 clip motion must pass");
  assert.ok(qa.metrics.perClipMotion.run.ok, "run-8 clip motion must pass");

  // Patch frame 15 (row 1, col 7) in 2D atlas
  execFileSync("python3", [cel.COMPILER_PATH, "reroll-patch", "--manifest", metaPath, "--frame", "15", "--image", patchImg, "--seed", seed]);
  const metaAfter = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  assert.equal(metaAfter.frameCount, 28);
  assert.equal(metaAfter.cols, 8);

  // Verify cel-player.js draws from 2D (sx, sy) grid coordinates
  const drawn = [];
  const fakeCtx = {
    save() {}, restore() {}, translate() {}, rotate() {}, scale() {},
    drawImage(_img, sx, sy, sw, sh, dx, dy, dw, dh) { drawn.push({ sx, sy, sw, sh, dx, dy, dw, dh }); },
  };
  const player = cel.createCelPlayer();
  const sheet = player.registerSheet("dyn-hero", metaAfter, {});
  player.drawCelFrame(fakeCtx, sheet, 15, 0, 0, 128);
  assert.equal(drawn[0].sx, (15 % 8) * 128);
  assert.equal(drawn[0].sy, Math.floor(15 / 8) * 128);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("story acting presets (talk-4/react-4/point-4/sit-idle-4) and npc-12/prop-12 templates build valid prompts", () => {
  for (const pid of ["talk-4", "react-4", "point-4", "sit-idle-4"]) {
    const preset = cel.getMovesetPreset(pid);
    assert.ok(preset, `missing preset ${pid}`);
    assert.equal(preset.frames, 4);
    assert.equal(preset.cols, 2);
    assert.equal(preset.rows, 2);
    const prompt = cel.buildClipPrompt({ id: "hero-marcy", subject: "Marcy", stylePack: "boston-bastion-ink" }, { preset: pid });
    assert.match(prompt, /2 columns × 2 rows/);
    assert.match(prompt, /#00FF00/);
  }
  for (const tid of ["npc-12", "prop-12"]) {
    const tpl = cel.getTemplate(tid);
    assert.equal(tpl.id, tid);
    assert.equal(tpl.frameCount, 12);
    assert.equal(tpl.frames.length, 12);
    const p = cel.buildSheetPrompts({ id: `test-${tid}`, template: tid, subject: "Test Subject" });
    assert.match(p.sheetA, /3 columns × 2 rows/);
    assert.match(p.sheetB, /frames 6–11/);
  }
  const npcTpl = cel.getTemplate("npc-12");
  assert.ok(npcTpl.clips.talk && npcTpl.clips.react && npcTpl.clips.point && npcTpl.clips["sit-idle"]);
  const propTpl = cel.getTemplate("prop-12");
  assert.ok(propTpl.clips.idle && propTpl.clips.pop && propTpl.clips.active && propTpl.clips.settle);
});

test("cast-registry.json validates and resolves hero, enemy, and Shorts bindings", () => {
  const reg = cel.loadCastRegistry();
  const valid = cel.validateCastRegistry(reg);
  assert.equal(valid.ok, true, valid.errors.join("; "));
  assert.equal(cel.resolveGameHeroCelId(reg, "hero-glass-phantom"), "hero-marcy");
  assert.equal(cel.resolveGameHeroCelId(reg, "hero-bonk-knight"), "hero-arthur");
  assert.equal(cel.resolveGameHeroCelId(reg, "unknown-hero", { "unknown-hero": "fallback-id" }), "fallback-id");
  assert.equal(cel.resolveGameEnemyCelId(reg, 0), "enemy-swarmer");
  assert.equal(cel.resolveGameEnemyCelId(reg, 1), "enemy-brute");
  assert.equal(cel.resolveGameEnemyCelId(reg, 9), "enemy-brute");
  assert.equal(cel.resolveGameEnemyCelId(reg, 8), "enemy-orbiter");
  assert.equal(cel.resolveGameEnemyCelId(reg, 99, { 99: "fallback-foe" }), "fallback-foe");
  const sb = cel.resolveShortsCastBinding(reg, "hero-arthur");
  assert.equal(sb.displayName, "Arthur");
  assert.ok(sb.speed > 0);
  assert.equal(cel.validateCastRegistry({ schemaVersion: 2, entries: {} }).ok, false);
});

test("cel-factory export --to all gates on QA --strict and writes atomically with cast-registry.json", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-export-test-"));
  const factoryPath = path.resolve(__dirname, "../../../scripts/cel-factory.mjs");
  const storeRoot = path.join(tmp, "store");
  const packDir = path.join(storeRoot, "npc-demo");
  const tBlink = path.join(tmp, "blink");
  const tVideo = path.join(tmp, "video");
  const tGame = path.join(tmp, "game");
  fs.mkdirSync(packDir, { recursive: true });
  const targetsJson = JSON.stringify({ "blink-breaker": tBlink, "video-studio": tVideo, "game-studio": tGame });

  const sheetA = path.join(packDir, "sheet-a.png");
  const sheetB = path.join(packDir, "sheet-b.png");
  const dupA = path.join(packDir, "dup-a.png");
  const seed = path.join(packDir, "seed.png");
  const pyMake = `
from PIL import Image, ImageDraw
import sys
def draw_char(img, cx, cy, pose):
    d = ImageDraw.Draw(img)
    d.rectangle([cx-18, cy-68, cx+18, cy-18], fill=(220, 120, 40, 255))
    d.ellipse([cx-16, cy-100, cx+16, cy-68], fill=(240, 200, 165, 255))
    sp = [-18, -10, 22, 6, -24, 14][pose % 6]
    d.line([cx-8, cy-18, cx-8+sp, cy+16], fill=(40, 60, 120, 255), width=10)
    d.line([cx+8, cy-18, cx+8-sp, cy+16], fill=(30, 50, 100, 255), width=10)
    arm = [10, 20, 32, -16, -26, 26][pose % 6]
    d.line([cx+12, cy-58, cx+12+arm, cy-42], fill=(220, 230, 255, 255), width=8)
for out, dup in [(sys.argv[1], False), (sys.argv[3], True)]:
    im = Image.new("RGBA", (900, 600), (0, 255, 0, 255))
    for i in range(6):
        draw_char(im, (i % 3) * 300 + 150, (i // 3) * 300 + 210, 0 if dup else i)
    im.save(out)
imb = Image.new("RGBA", (900, 600), (0, 255, 0, 255))
for i in range(6):
    draw_char(imb, (i % 3) * 300 + 150, (i // 3) * 300 + 210, i + 2)
imb.save(sys.argv[2])
s = Image.new("RGBA", (200, 200), (0, 255, 0, 255))
draw_char(s, 100, 150, 0)
s.save(sys.argv[4])
`;
  execFileSync("python3", ["-c", pyMake, sheetA, sheetB, dupA, seed]);

  // First compile failing duplicate pack -> export without --force MUST fail
  fs.writeFileSync(path.join(packDir, "spec.json"), JSON.stringify({ id: "npc-demo", label: "NPC Demo", template: "hero-12", stylePack: "boston-bastion-ink", seedFile: "seed.png" }));
  execFileSync("python3", [cel.COMPILER_PATH, "compile", "--sheet-a", dupA, "--sheet-b", sheetB, "--seed", seed, "--id", "npc-demo", "--out", packDir, "--template", "hero-12"]);
  let blocked = false;
  try {
    execFileSync("node", [factoryPath, "export", "npc-demo", "--to", "all", "--store-root", storeRoot, "--targets-json", targetsJson], { stdio: "pipe" });
  } catch {
    blocked = true;
  }
  assert.equal(blocked, true, "export without --force must fail when QA --strict fails");

  // Recompile passing pack -> export --to all MUST succeed and write registry + sheets
  execFileSync("python3", [cel.COMPILER_PATH, "compile", "--sheet-a", sheetA, "--sheet-b", sheetB, "--seed", seed, "--id", "npc-demo", "--out", packDir, "--template", "hero-12"]);
  const out = JSON.parse(execFileSync("node", [factoryPath, "export", "npc-demo", "--to", "all", "--store-root", storeRoot, "--targets-json", targetsJson], { encoding: "utf8" }));
  assert.equal(out.ok, true);
  assert.equal(out.qaPass, true);
  for (const dir of [tBlink, tVideo, tGame]) {
    assert.ok(fs.existsSync(path.join(dir, "npc-demo-cel12.png")));
    assert.ok(fs.existsSync(path.join(dir, "npc-demo-cel12.json")));
    assert.ok(fs.existsSync(path.join(dir, "cast-registry.json")));
    const reg = JSON.parse(fs.readFileSync(path.join(dir, "cast-registry.json"), "utf8"));
    assert.ok(reg.entries["npc-demo"]);
  }
  assert.ok(!fs.existsSync(path.join(tBlink, "npc-demo-cel12-qa.json")));
  assert.ok(fs.existsSync(path.join(tVideo, "npc-demo-cel12-qa.json")));
  assert.ok(fs.existsSync(path.join(tGame, "npc-demo-cel12-qa.json")));
  fs.rmSync(tmp, { recursive: true, force: true });
});
