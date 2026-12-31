"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const GRADER = path.resolve(__dirname, "..", "grade-animation-quality.py");

function makePackFixture(dir, id, pyDrawBody, metaExtra = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const script = `
import json, math, os, sys
from PIL import Image, ImageDraw
out_dir, pid = sys.argv[1], sys.argv[2]
fw, fh, n = 128, 128, 6
atlas = Image.new("RGBA", (fw * n, fh), (0, 0, 0, 0))
seed = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
${pyDrawBody}
atlas.save(os.path.join(out_dir, f"{pid}-cel12.png"))
seed.save(os.path.join(out_dir, "seed.png"))
`;
  execFileSync("python3", ["-c", script, dir, id]);
  const manifest = {
    id,
    label: id,
    family: "serpentine",
    sourceType: "glb-nano-restyle",
    image: `${id}-cel12.png`,
    frameW: 128,
    frameH: 128,
    frameCount: 6,
    cols: 6,
    rows: 1,
    clips: {
      "walk": { frames: [0, 1, 2, 3, 4, 5], fps: 8, loop: true },
    },
    ...metaExtra,
  };
  const mp = path.join(dir, `${id}-cel12.json`);
  fs.writeFileSync(mp, JSON.stringify(manifest, null, 2));
  return mp;
}

test("grade-animation-quality flags coiled gliding snake and scores low", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-grade-snake-"));
  try {
    const mp = makePackFixture(tmp, "glb-fake-snake", `
for i in range(n):
    fr = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    d = ImageDraw.Draw(fr)
    # Upright narrow stiff S-coil barely twitching (classic lawn-ornament glide)
    ox = (i % 2) * 1
    d.rectangle([52 + ox, 26, 74 + ox, 114], fill=(60, 150, 90, 255))
    d.ellipse([48 + ox, 22, 78 + ox, 44], fill=(80, 180, 100, 255))
    atlas.alpha_composite(fr, (i * fw, 0))
    if i == 0: seed = fr.copy()
`);
    const out = JSON.parse(execFileSync("python3", [GRADER, mp, "--json"], { encoding: "utf8" }));
    assert.equal(out.kind, "animated");
    assert.ok(out.defects.includes("serpentine-coil-glide"), `Expected serpentine-coil-glide, got ${out.defects}`);
    assert.ok(out.overallScore < 65, `Expected low score < 65, got ${out.overallScore}`);
    assert.equal(out.recommendedStrategy, "cel-sheet-redesign");
    assert.equal(out.worstClip, "walk");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("grade-animation-quality scores dynamic horizontal slithering snake high", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-grade-dyn-"));
  try {
    const mp = makePackFixture(tmp, "glb-good-snake", `
for i in range(n):
    fr = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    d = ImageDraw.Draw(fr)
    phase = (i / float(n)) * math.tau
    pts = []
    for k in range(12):
        t = k / 11.0
        x = 14 + t * 98
        y = 92 + math.sin(t * math.tau * 1.4 - phase) * 16
        pts.append((x, y))
    d.line(pts, fill=(60, 150, 90, 255), width=14)
    hx, hy = pts[-1]
    d.ellipse([hx - 10, hy - 8, hx + 10, hy + 8], fill=(80, 180, 100, 255))
    atlas.alpha_composite(fr, (i * fw, 0))
    if i == 0: seed = fr.copy()
`);
    const out = JSON.parse(execFileSync("python3", [GRADER, mp, "--json"], { encoding: "utf8" }));
    assert.equal(out.kind, "animated");
    assert.ok(!out.defects.includes("serpentine-coil-glide"), `Did not expect serpentine-coil-glide, got ${out.defects}`);
    assert.ok(out.overallScore >= 70, `Expected high score >= 70, got ${out.overallScore}`);
    assert.ok(out.perClip.walk.poseSpan > 0.3, `Expected strong poseSpan, got ${out.perClip.walk.poseSpan}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("grade-animation-quality does not flag hero glide hold when dynamic run exists", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-grade-glide-"));
  try {
    fs.mkdirSync(tmp, { recursive: true });
    const script = `
import os, sys
from PIL import Image, ImageDraw
out_dir = sys.argv[1]
fw, fh, n = 128, 128, 8
atlas = Image.new("RGBA", (fw * n, fh), (0, 0, 0, 0))
seed = None
for i in range(6):
    fr = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    d = ImageDraw.Draw(fr)
    stride = int((i - 2.5) * 14)
    d.rectangle([50, 30, 78, 86], fill=(90, 110, 190, 255))
    d.line([(58, 86), (58 + stride, 118)], fill=(40, 40, 60, 255), width=10)
    d.line([(70, 86), (70 - stride, 118)], fill=(40, 40, 60, 255), width=10)
    atlas.alpha_composite(fr, (i * fw, 0))
    if i == 0: seed = fr.copy()
for i in range(6, 8):
    fr = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    d = ImageDraw.Draw(fr)
    d.rectangle([48, 28, 80, 108], fill=(90, 110, 190, 255))
    atlas.alpha_composite(fr, (i * fw, 0))
atlas.save(os.path.join(out_dir, "hero-test-cel12.png"))
seed.save(os.path.join(out_dir, "seed.png"))
`;
    execFileSync("python3", ["-c", script, tmp]);
    const mp = path.join(tmp, "hero-test-cel12.json");
    fs.writeFileSync(mp, JSON.stringify({
      id: "hero-test", label: "Hero Test", family: "biped", sourceType: "",
      image: "hero-test-cel12.png", frameW: 128, frameH: 128, frameCount: 8, cols: 8, rows: 1,
      clips: {
        run: { frames: [0, 1, 2, 3, 4, 5], fps: 10, loop: true },
        glide: { frames: [6, 7], fps: 4, loop: true },
      },
    }));
    const out = JSON.parse(execFileSync("python3", [GRADER, mp, "--json"], { encoding: "utf8" }));
    assert.ok(!out.defects.includes("static-glide"), `Unexpected static-glide: ${out.defects}`);
    assert.ok(!out.defects.includes("stiff-legs-glide"), `Unexpected stiff-legs-glide: ${out.defects}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("grade-animation-quality catches clip-scale-collapse on ant-sized jump", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-grade-scale-"));
  try {
    fs.mkdirSync(tmp, { recursive: true });
    const script = `
import os, sys
from PIL import Image, ImageDraw
out_dir = sys.argv[1]
fw, fh, n = 128, 128, 6
atlas = Image.new("RGBA", (fw * n, fh), (0, 0, 0, 0))
seed = None
for i in range(4):
    fr = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    d = ImageDraw.Draw(fr)
    stride = (i - 1.5) * 14
    d.rectangle([48, 22, 80, 90], fill=(150, 130, 90, 255))
    d.line([(56, 90), (56 + stride, 118)], fill=(60, 60, 60, 255), width=10)
    d.line([(72, 90), (72 - stride, 118)], fill=(60, 60, 60, 255), width=10)
    atlas.alpha_composite(fr, (i * fw, 0))
    if i == 0: seed = fr.copy()
for i in range(4, 6):
    fr = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    d = ImageDraw.Draw(fr)
    d.rectangle([60, 96, 68, 114], fill=(150, 130, 90, 255))
    atlas.alpha_composite(fr, (i * fw, 0))
atlas.save(os.path.join(out_dir, "glb-mini-jump-cel12.png"))
seed.save(os.path.join(out_dir, "seed.png"))
`;
    execFileSync("python3", ["-c", script, tmp]);
    const mp = path.join(tmp, "glb-mini-jump-cel12.json");
    fs.writeFileSync(mp, JSON.stringify({
      id: "glb-mini-jump", label: "Mini Jump", family: "mech", sourceType: "glb-nano-restyle",
      image: "glb-mini-jump-cel12.png", frameW: 128, frameH: 128, frameCount: 6, cols: 6, rows: 1,
      clips: {
        walk: { frames: [0, 1, 2, 3], fps: 8, loop: true },
        jump: { frames: [4, 5], fps: 8, loop: false },
      },
    }));
    const out = JSON.parse(execFileSync("python3", [GRADER, mp, "--json"], { encoding: "utf8" }));
    assert.ok(out.defects.includes("clip-scale-collapse"), `Expected clip-scale-collapse: ${out.defects}`);
    assert.ok(out.overallScore <= 54, `Expected capped score <= 54, got ${out.overallScore}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("grade-animation-quality catches split-wrap-clip on misaligned idle frames", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-grade-wrap-"));
  try {
    fs.mkdirSync(tmp, { recursive: true });
    const script = `
import os, sys
from PIL import Image, ImageDraw
out_dir = sys.argv[1]
fw, fh, n = 128, 128, 4
atlas = Image.new("RGBA", (fw * n, fh), (0, 0, 0, 0))
seed = None
for i in range(4):
    fr = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    d = ImageDraw.Draw(fr)
    # Wrapped halves touching left and right borders with wide empty gap in center
    d.rectangle([0, 48, 28, 110], fill=(110, 120, 130, 255))
    d.rectangle([100, 48, 127, 110], fill=(110, 120, 130, 255))
    atlas.alpha_composite(fr, (i * fw, 0))
    if i == 0: seed = fr.copy()
atlas.save(os.path.join(out_dir, "glb-wrap-cel12.png"))
seed.save(os.path.join(out_dir, "seed.png"))
`;
    execFileSync("python3", ["-c", script, tmp]);
    const mp = path.join(tmp, "glb-wrap-cel12.json");
    fs.writeFileSync(mp, JSON.stringify({
      id: "glb-wrap", label: "Wrap Dino", family: "quadruped", sourceType: "glb-nano-restyle",
      image: "glb-wrap-cel12.png", frameW: 128, frameH: 128, frameCount: 4, cols: 4, rows: 1,
      clips: { idle: { frames: [0, 1, 2, 3], fps: 6, loop: true } },
    }));
    const out = JSON.parse(execFileSync("python3", [GRADER, mp, "--json"], { encoding: "utf8" }));
    assert.ok(out.defects.includes("split-wrap-clip"), `Expected split-wrap-clip: ${out.defects}`);
    assert.ok(out.overallScore <= 58, `Expected capped score <= 58, got ${out.overallScore}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("grade-animation-quality catches double-blob duplicate bodies inside single frame", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-grade-dbl-"));
  try {
    fs.mkdirSync(tmp, { recursive: true });
    const script = `
import os, sys
from PIL import Image, ImageDraw
out_dir = sys.argv[1]
fw, fh, n = 128, 128, 4
atlas = Image.new("RGBA", (fw * n, fh), (0, 0, 0, 0))
seed = None
for i in range(4):
    fr = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    d = ImageDraw.Draw(fr)
    # Two separated frogs side by side NOT touching left/right border
    d.ellipse([18, 60, 50, 108], fill=(90, 150, 80, 255))
    d.ellipse([76, 60, 108, 108], fill=(90, 150, 80, 255))
    atlas.alpha_composite(fr, (i * fw, 0))
    if i == 0: seed = fr.copy()
atlas.save(os.path.join(out_dir, "glb-dbl-cel12.png"))
seed.save(os.path.join(out_dir, "seed.png"))
`;
    execFileSync("python3", ["-c", script, tmp]);
    const mp = path.join(tmp, "glb-dbl-cel12.json");
    fs.writeFileSync(mp, JSON.stringify({
      id: "glb-dbl", label: "Double Frog", family: "hopper", sourceType: "glb-nano-restyle",
      image: "glb-dbl-cel12.png", frameW: 128, frameH: 128, frameCount: 4, cols: 4, rows: 1,
      clips: { idle: { frames: [0, 1, 2, 3], fps: 6, loop: true } },
    }));
    const out = JSON.parse(execFileSync("python3", [GRADER, mp, "--json"], { encoding: "utf8" }));
    assert.ok(out.defects.includes("split-wrap-clip"), `Expected split-wrap-clip on double blob: ${out.defects}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("grade-animation-quality catches 0.55x half-size run clip scale collapse", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-grade-half-"));
  try {
    fs.mkdirSync(tmp, { recursive: true });
    const script = `
import os, sys
from PIL import Image, ImageDraw
out_dir = sys.argv[1]
fw, fh, n = 128, 128, 6
atlas = Image.new("RGBA", (fw * n, fh), (0, 0, 0, 0))
seed = None
for i in range(3):
    fr = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    d = ImageDraw.Draw(fr)
    d.rectangle([42, 28, 86, 114], fill=(120, 120, 130, 255))
    atlas.alpha_composite(fr, (i * fw, 0))
    if i == 0: seed = fr.copy()
for i in range(3, 6):
    fr = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    d = ImageDraw.Draw(fr)
    # 0.55x height shrunk run frames
    d.rectangle([48, 66, 80, 114], fill=(120, 120, 130, 255))
    atlas.alpha_composite(fr, (i * fw, 0))
atlas.save(os.path.join(out_dir, "glb-half-cel12.png"))
seed.save(os.path.join(out_dir, "seed.png"))
`;
    execFileSync("python3", ["-c", script, tmp]);
    const mp = path.join(tmp, "glb-half-cel12.json");
    fs.writeFileSync(mp, JSON.stringify({
      id: "glb-half", label: "Half Run", family: "quadruped", sourceType: "glb-nano-restyle",
      image: "glb-half-cel12.png", frameW: 128, frameH: 128, frameCount: 6, cols: 6, rows: 1,
      clips: {
        idle: { frames: [0, 1, 2], fps: 6, loop: true },
        run: { frames: [3, 4, 5], fps: 10, loop: true },
      },
    }));
    const out = JSON.parse(execFileSync("python3", [GRADER, mp, "--json"], { encoding: "utf8" }));
    assert.ok(out.defects.includes("clip-scale-collapse"), `Expected clip-scale-collapse on 0.55x run: ${out.defects}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("grade-animation-quality flags white-sticker-halo on pale cutout borders", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-grade-halo-"));
  try {
    fs.mkdirSync(tmp, { recursive: true });
    const script = `
import os, sys
from PIL import Image, ImageDraw
out_dir = sys.argv[1]
fw, fh, n = 256, 256, 4
atlas = Image.new("RGBA", (fw * n, fh), (0, 0, 0, 0))
seed = None
for i in range(4):
    fr = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    d = ImageDraw.Draw(fr)
    d.ellipse([64, 52, 192, 228], fill=(248, 248, 240, 255))
    d.ellipse([76, 64, 180, 216], fill=(35, 42, 58, 255))
    atlas.alpha_composite(fr, (i * fw, 0))
    if i == 0: seed = fr.copy()
atlas.save(os.path.join(out_dir, "halo-cat-cel12.png"))
seed.save(os.path.join(out_dir, "seed.png"))
`;
    execFileSync("python3", ["-c", script, tmp]);
    const mp = path.join(tmp, "halo-cat-cel12.json");
    fs.writeFileSync(mp, JSON.stringify({
      id: "halo-cat", label: "Halo Cat", family: "quadruped", sourceType: "",
      image: "halo-cat-cel12.png", frameW: 256, frameH: 256, frameCount: 4, cols: 4, rows: 1,
      clips: { walk: { frames: [0, 1, 2, 3], fps: 8, loop: true } },
    }));
    const out = JSON.parse(execFileSync("python3", [GRADER, mp, "--json"], { encoding: "utf8" }));
    assert.ok(out.defects.includes("white-sticker-halo"), `Expected white-sticker-halo: ${out.defects}`);
    assert.ok(out.overallScore <= 65, `Expected capped score <= 65, got ${out.overallScore}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("grade-animation-quality flags rigid-rock-gait when sprite only shifts without changing silhouette", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cel-grade-rock-"));
  try {
    fs.mkdirSync(tmp, { recursive: true });
    const script = `
import os, sys
from PIL import Image, ImageDraw
out_dir = sys.argv[1]
fw, fh, n = 256, 256, 4
atlas = Image.new("RGBA", (fw * n, fh), (0, 0, 0, 0))
seed = None
for i in range(4):
    fr = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    d = ImageDraw.Draw(fr)
    # Identical rigid silhouette translated horizontally/vertically (high raw diff, near-zero aligned diff)
    ox = [-28, -8, 12, 30][i]
    oy = [0, -14, 0, -14][i]
    d.rectangle([80 + ox, 70 + oy, 176 + ox, 220 + oy], fill=(40, 50, 70, 255))
    atlas.alpha_composite(fr, (i * fw, 0))
    if i == 0: seed = fr.copy()
atlas.save(os.path.join(out_dir, "rock-cat-cel12.png"))
seed.save(os.path.join(out_dir, "seed.png"))
`;
    execFileSync("python3", ["-c", script, tmp]);
    const mp = path.join(tmp, "rock-cat-cel12.json");
    fs.writeFileSync(mp, JSON.stringify({
      id: "rock-cat", label: "Rock Cat", family: "quadruped", sourceType: "",
      image: "rock-cat-cel12.png", frameW: 256, frameH: 256, frameCount: 4, cols: 4, rows: 1,
      clips: { walk: { frames: [0, 1, 2, 3], fps: 8, loop: true } },
    }));
    const out = JSON.parse(execFileSync("python3", [GRADER, mp, "--json"], { encoding: "utf8" }));
    assert.ok(out.defects.includes("rigid-rock-gait"), `Expected rigid-rock-gait: ${out.defects}`);
    assert.ok(out.overallScore <= 55, `Expected capped score <= 55, got ${out.overallScore}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
