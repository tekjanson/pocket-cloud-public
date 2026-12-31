#!/usr/bin/env node
/**
 * 3D Rigged GLB -> Toon-Cel Multi-Clip Sprite Atlas Baker (shared/cel-sheet/bake-glb-cel.mjs).
 *
 * Loads any rigged/animated .glb (Quaternius, Khronos glTF-Sample-Assets, Mixamo, etc.)
 * inside headless Chromium using Pocket Cloud's vendored Three.js (zero new npm deps),
 * shades it with a stepped 3-band MeshToonMaterial + inverted-hull ink outline, locks an
 * orthographic side-view camera (consistent scale + footline across all clips), bakes
 * transparent RGBA frames, projects real 3D skeleton bones into normalized [u, v]
 * landmarks, and compiles a canonical schemaVersion:2 cel-sheet pack.
 *
 * Usage:
 *   node shared/cel-sheet/bake-glb-cel.mjs \
 *     --id glb-fox --glb /path/to/Fox.glb --out ~/.cluster/data/cel-sheets/glb-fox \
 *     [--hd] [--fps 12] [--frames-per-clip 6] [--yaw-deg 90] [--pitch-deg 0] \
 *     [--outline 0.022] [--family quadruped] [--license CC0] [--source-url URL]
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const THREE_DIR = path.join(REPO_ROOT, "apps", "video-studio", "public", "vendor", "three");
const COMPILER_PY = path.join(__dirname, "compile-cel-sheet.py");

const CLIP_ALIAS_RULES = [
  { name: "idle", loop: true, fps: 6, re: /\b(idle|survey|stand|breath|wait|rest|alert)\b/i },
  { name: "walk", loop: true, fps: 10, re: /\b(walk|trot|march|stalk|creep|crawl|strut)\b/i },
  { name: "run", loop: true, fps: 14, re: /\b(run|gallop|sprint|dash|charge|rush)\b/i },
  { name: "attack", loop: false, fps: 14, re: /\b(attack|bite|headbutt|kick|punch|slash|strike|claws|horn|chomp)\b/i },
  { name: "jump", loop: false, fps: 12, re: /\b(jump|leap|hop|pounce|vault)\b/i },
  { name: "hurt", loop: false, fps: 10, re: /\b(hit|hurt|damage|recoil|stagger|flinch)\b/i },
  { name: "death", loop: false, fps: 10, re: /\b(death|die|dead|fall|collapse)\b/i },
  { name: "eat", loop: true, fps: 8, re: /\b(eat|eating|feed|bite_loop|graze)\b/i },
  { name: "swim", loop: true, fps: 10, re: /\b(swim|swimming|glide_water)\b/i },
  { name: "fly", loop: true, fps: 12, re: /\b(fly|flying|flap|wing|glide|hover)\b/i },
];

function normalizeGlbClipName(rawName) {
  const raw = String(rawName || "").trim();
  const base = raw.includes("|") ? raw.split("|").pop() : raw;
  for (const rule of CLIP_ALIAS_RULES) {
    if (rule.re.test(base) || rule.re.test(raw)) {
      return { clipName: rule.name, loop: rule.loop, fps: rule.fps, rawName: raw };
    }
  }
  const clean = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "anim";
  return { clipName: clean, loop: true, fps: 10, rawName: raw };
}

function mapGlbClips(rawClipNames = [], requestedFilter = null, maxClips = 6) {
  const filterSet = requestedFilter && requestedFilter.length
    ? new Set(requestedFilter.map((s) => s.toLowerCase().trim()).filter(Boolean))
    : null;
  const chosen = [];
  const usedNames = new Set();
  const priority = ["idle", "walk", "run", "attack", "jump", "fly", "swim", "eat", "hurt", "death"];

  const mapped = rawClipNames.map((raw, index) => ({
    index,
    ...normalizeGlbClipName(raw),
  }));

  mapped.sort((a, b) => {
    const ia = priority.indexOf(a.clipName);
    const ib = priority.indexOf(b.clipName);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.index - b.index;
  });

  for (const item of mapped) {
    if (filterSet && !filterSet.has(item.clipName) && !filterSet.has(item.rawName.toLowerCase())) continue;
    if (usedNames.has(item.clipName)) continue;
    usedNames.add(item.clipName);
    chosen.push(item);
    if (chosen.length >= maxClips) break;
  }
  return chosen;
}

function projectBoneLandmarks(boneScreenPoints = {}) {
  const out = {};
  for (const [role, pt] of Object.entries(boneScreenPoints || {})) {
    if (!pt || !Number.isFinite(pt.u) || !Number.isFinite(pt.v)) continue;
    if (pt.u < -0.1 || pt.u > 1.1 || pt.v < -0.1 || pt.v > 1.1) continue;
    out[role] = [Number(pt.u.toFixed(4)), Number(pt.v.toFixed(4))];
  }
  return out;
}

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE || "",
    "playwright",
    path.resolve(REPO_ROOT, "..", "Waymark", "node_modules", "playwright"),
    path.resolve(REPO_ROOT, "..", "Waymark", "node_modules", "@playwright", "test"),
    path.join(os.homedir(), "Documents", "Code", "Waymark", "node_modules", "playwright"),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      return require(c);
    } catch {}
  }
  throw new Error("Playwright not found (set PLAYWRIGHT_MODULE or ensure ../Waymark/node_modules/playwright exists)");
}

function findChromeExecutable() {
  const msPw = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(msPw)) {
    const dirs = fs.readdirSync(msPw).sort().reverse();
    for (const d of dirs) {
      if (d.startsWith("chromium_headless_shell-")) {
        const p = path.join(msPw, d, "chrome-linux", "headless_shell");
        if (fs.existsSync(p)) return p;
      }
      if (d.startsWith("chromium-")) {
        const p = path.join(msPw, d, "chrome-linux", "chrome");
        if (fs.existsSync(p)) return p;
      }
    }
  }
  for (const sys of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
    if (fs.existsSync(sys)) return sys;
  }
  return undefined;
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".png": "image/png",
  ".wasm": "application/wasm",
};

function buildBakerHtml() {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <style>html,body{margin:0;padding:0;background:transparent;overflow:hidden;}canvas{display:block;}</style>
  <script type="importmap">
  {
    "imports": {
      "three": "/three/three.module.js",
      "three/addons/": "/three/addons/"
    }
  }
  </script>
</head>
<body>
<script type="module">
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

function makeToonGradient(bands = 3) {
  const data = new Uint8Array(bands * 4);
  const vals = bands === 3 ? [115, 195, 255] : [95, 155, 210, 255];
  for (let i = 0; i < bands; i++) {
    const v = vals[i];
    data[i * 4 + 0] = v;
    data[i * 4 + 1] = v;
    data[i * 4 + 2] = v;
    data[i * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, bands, 1, THREE.RGBAFormat);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function convertToToonAndOutline(root) {
  const targets = [];
  root.traverse((obj) => {
    if (obj.isMesh) targets.push(obj);
  });
  for (const mesh of targets) {
    const orig = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const baseColor = orig && orig.color ? orig.color.clone() : new THREE.Color(0xcbd5e1);
    const hasMap = Boolean(orig && orig.map);
    const hasVtx = Boolean(orig && orig.vertexColors && mesh.geometry && mesh.geometry.attributes && mesh.geometry.attributes.color);
    const mat = new THREE.MeshLambertMaterial({
      color: hasMap ? 0xffffff : baseColor,
      map: hasMap ? orig.map : null,
      vertexColors: hasVtx,
      flatShading: true,
      side: THREE.DoubleSide,
    });
    if (mat.map) {
      mat.map.colorSpace = THREE.SRGBColorSpace;
    }
    mesh.material = mat;
    if (mesh.geometry && !mesh.geometry.attributes.normal) {
      mesh.geometry.computeVertexNormals();
    }
  }
}

function collectBoneRoles(root) {
  const roles = {};
  const patterns = {
    headCenter: /(head|cranium|skull)/i,
    mouth: /(jaw|snout|muzzle|mouth|beak|nose)/i,
    neck: /neck/i,
    tailTip: /(tail.*(end|tip|0?[3-9]|last)|tail$)/i,
    footFront: /(front|fore|l_?hand|r_?hand|hand|wrist|paw_?f).*(foot|paw|hoof|toe|tip|hand)?/i,
    footBack: /(back|hind|rear|foot|ankle|hoof|paw_?b)/i,
    hips: /(hip|pelvis|root|spine_?0?1)/i,
    weaponTip: /(weapon|sword|blade|spear|claw)/i,
  };
  root.traverse((obj) => {
    if (!obj.isBone) return;
    const n = String(obj.name || "");
    for (const [role, re] of Object.entries(patterns)) {
      if (!roles[role] && re.test(n)) {
        roles[role] = obj;
      }
    }
  });
  return roles;
}

window.__bakeGlb = async function (cfg) {
  const size = cfg.frameSize || 512;
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setSize(size, size, false);
  renderer.setPixelRatio(1);
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  document.body.innerHTML = "";
  document.body.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const key = new THREE.DirectionalLight(0xffffff, 2.4);
  key.position.set(4, 7, 6);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0xdbeafe, 1.1);
  rim.position.set(-5, 3, 4);
  scene.add(rim);
  const hemi = new THREE.HemisphereLight(0xffffff, 0x64748b, 1.25);
  scene.add(hemi);

  const loader = new GLTFLoader();
  const gltf = await loader.loadAsync("/model.glb");
  const model = gltf.scene;

  // Rotate model so it faces RIGHT (+X in side-view camera looking from +Z)
  const yawRad = ((Number(cfg.yawDeg ?? 90)) * Math.PI) / 180;
  const pitchRad = ((Number(cfg.pitchDeg ?? 0)) * Math.PI) / 180;
  const pivot = new THREE.Group();
  model.rotation.set(pitchRad, yawRad, 0);
  pivot.add(model);
  scene.add(pivot);

  convertToToonAndOutline(model, cfg.outlineScale ?? 0.018, 0x14121d);

  const mixer = new THREE.AnimationMixer(model);
  const rawClips = gltf.animations || [];
  const rawNames = rawClips.map((c) => c.name || "");

  // Measure consistent bounding box across rest pose and selected clips
  const box = new THREE.Box3();
  const expandBox = () => {
    pivot.updateMatrixWorld(true);
    const b = new THREE.Box3().setFromObject(pivot);
    if (!b.isEmpty()) box.union(b);
  };
  expandBox();

  if (cfg.probeOnly) {
    return { rawNames, clipCount: rawClips.length };
  }

  // Static prop turntable mode (4 clean angles: 0, 45, 90, 315)
  if (cfg.propMode || rawClips.length === 0) {
    const angles = [0, 45, 90, 315];
    const baseYaw = Number(cfg.yawDeg ?? 0);
    const propBox = new THREE.Box3();
    for (const ang of angles) {
      model.rotation.set(pitchRad, ((baseYaw + ang) * Math.PI) / 180, 0);
      pivot.updateMatrixWorld(true);
      const b = new THREE.Box3().setFromObject(pivot);
      if (!b.isEmpty()) propBox.union(b);
    }
    const pCenter = new THREE.Vector3();
    const pSz = new THREE.Vector3();
    propBox.getCenter(pCenter);
    propBox.getSize(pSz);
    const pMax = Math.max(pSz.x, pSz.y, pSz.z, 0.01);
    const pHalf = (pMax * Number(cfg.pad ?? 1.38)) / 2;
    const pCam = new THREE.OrthographicCamera(-pHalf, pHalf, pHalf, -pHalf, 0.01, Math.max(50, pMax * 20));
    pCam.position.set(pCenter.x, pCenter.y, pCenter.z + Math.max(pSz.z * 3, pMax * 4, 5));
    pCam.lookAt(pCenter.x, pCenter.y, pCenter.z);
    pCam.updateProjectionMatrix();
    const viewFrames = [];
    for (const ang of angles) {
      model.rotation.set(pitchRad, ((baseYaw + ang) * Math.PI) / 180, 0);
      pivot.updateMatrixWorld(true);
      renderer.render(scene, pCam);
      viewFrames.push({ t: ang, dataUrl: renderer.domElement.toDataURL("image/png"), bones: {} });
    }
    return {
      rawNames,
      propMode: true,
      boneRoles: [],
      results: [{ clipName: "views", rawName: "turntable-4", fps: 2, loop: true, frames: viewFrames }],
    };
  }

  const chosen = cfg.chosenClips || [];
  for (const ch of chosen) {
    const clip = rawClips[ch.index];
    if (!clip) continue;
    const act = mixer.clipAction(clip);
    act.reset().play();
    const steps = Math.max(2, ch.frames || 6);
    for (let i = 0; i < steps; i++) {
      mixer.setTime((i / steps) * Math.max(0.05, clip.duration));
      expandBox();
    }
    act.stop();
  }

  const center = new THREE.Vector3();
  const sz = new THREE.Vector3();
  box.getCenter(center);
  box.getSize(sz);
  const maxDim = Math.max(sz.x, sz.y, 0.01);
  const pad = Number(cfg.pad ?? 1.24);
  const half = (maxDim * pad) / 2;

  const cam = new THREE.OrthographicCamera(-half, half, half, -half, 0.01, Math.max(50, maxDim * 20));
  cam.position.set(center.x, center.y, center.z + Math.max(sz.z * 3, maxDim * 4, 5));
  cam.lookAt(center.x, center.y, center.z);
  cam.updateProjectionMatrix();

  const boneRoles = collectBoneRoles(model);
  const v = new THREE.Vector3();
  const results = [];

  for (const ch of chosen) {
    const clip = rawClips[ch.index];
    if (!clip) continue;
    mixer.stopAllAction();
    const act = mixer.clipAction(clip);
    act.reset().setLoop(THREE.LoopRepeat, Infinity).play();
    const nFrames = Math.max(2, ch.frames || 6);
    const clipFrames = [];
    for (let i = 0; i < nFrames; i++) {
      const t = nFrames > 1 ? (i / nFrames) * clip.duration : 0;
      mixer.setTime(t);
      pivot.updateMatrixWorld(true);
      renderer.render(scene, cam);
      const dataUrl = renderer.domElement.toDataURL("image/png");
      const bones = {};
      for (const [role, boneObj] of Object.entries(boneRoles)) {
        boneObj.getWorldPosition(v);
        v.project(cam);
        bones[role] = { u: (v.x + 1) / 2, v: (1 - v.y) / 2 };
      }
      clipFrames.push({ t: Number(t.toFixed(3)), dataUrl, bones });
    }
    results.push({ clipName: ch.clipName, rawName: ch.rawName, fps: ch.fps, loop: ch.loop, frames: clipFrames });
    act.stop();
  }

  return { rawNames, boneRoles: Object.keys(boneRoles), results };
};
</script>
</body>
</html>`;
}

async function bakeGlbToCelPack({
  id,
  glbPath,
  outDir,
  label = "",
  hd = true,
  frameSize = 0,
  framesPerClip = 6,
  maxClips = 5,
  clips = null,
  yawDeg = 90,
  pitchDeg = 0,
  outlineScale = 0.018,
  pad = 1.48,
  family = "quadruped",
  biome = "",
  prop = false,
  license = "CC0",
  sourceUrl = "",
  stylePack = "arcade-cel-bold",
  template = "quadruped-12",
} = {}) {
  const absGlb = path.resolve(glbPath);
  if (!fs.existsSync(absGlb)) throw new Error(`GLB not found: ${absGlb}`);
  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true });
  const fSize = frameSize || (hd ? 512 : 256);

  const server = http.createServer((req, res) => {
    const reqUrl = String(req.url || "/").split("?")[0];
    if (reqUrl === "/" || reqUrl === "/index.html") {
      res.writeHead(200, { "Content-Type": MIME_TYPES[".html"] });
      res.end(buildBakerHtml());
      return;
    }
    if (reqUrl === "/model.glb") {
      res.writeHead(200, { "Content-Type": MIME_TYPES[".glb"] });
      fs.createReadStream(absGlb).pipe(res);
      return;
    }
    if (reqUrl.startsWith("/three/")) {
      const rel = path.normalize(reqUrl.slice("/three/".length)).replace(/^(\.\.(\/|\\|$))+/, "");
      const filePath = path.join(THREE_DIR, rel);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
    }
    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;

  const pw = loadPlaywright();
  const chromium = pw.chromium || (pw.default && pw.default.chromium);
  const browser = await chromium.launch({
    headless: true,
    executablePath: findChromeExecutable(),
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-webgl",
      "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist",
    ],
  });

  const tmpFrames = fs.mkdtempSync(path.join(os.tmpdir(), "glb-cel-bake-"));
  try {
    const page = await browser.newPage({ viewport: { width: fSize, height: fSize } });
    page.setDefaultTimeout(60000);
    page.on("pageerror", (e) => console.error("[glb-bake pageerror]", e.message));
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => typeof window.__bakeGlb === "function", { timeout: 20000 });

    const probe = await page.evaluate(
      (cfg) => window.__bakeGlb(cfg),
      { probeOnly: true, frameSize: fSize, yawDeg, pitchDeg, outlineScale, pad }
    );
    const isProp = Boolean(prop || probe.clipCount === 0);
    const chosenClips = isProp
      ? []
      : mapGlbClips(probe.rawNames, clips, maxClips).map((c) => ({ ...c, frames: framesPerClip }));
    if (!isProp && !chosenClips.length) {
      throw new Error(`No usable animations found in ${absGlb} (raw: ${JSON.stringify(probe.rawNames)})`);
    }

    const baked = await page.evaluate(
      (cfg) => window.__bakeGlb(cfg),
      { probeOnly: false, propMode: isProp, frameSize: fSize, yawDeg, pitchDeg, outlineScale, pad, chosenClips }
    );

    // Save raw PNGs & compile via Python PIL for exact Pocket Cloud atlas/landmarks/QA/webp format
    const effectiveSourceType = isProp ? "glb-prop-bake" : "glb-toon-bake";
    const effectiveFamily = isProp ? "prop" : family;
    const packMeta = {
      id,
      label: label || id,
      template: isProp ? "vfx-burst-12" : template,
      stylePack,
      sourceType: effectiveSourceType,
      frameSize: fSize,
      hd,
      family: effectiveFamily,
      biome: biome || "",
      license,
      sourceUrl,
      sourceGlb: path.basename(absGlb),
      clips: [],
    };
    let seedSaved = false;
    for (const cr of baked.results) {
      const cdir = path.join(tmpFrames, cr.clipName);
      fs.mkdirSync(cdir, { recursive: true });
      const frameFiles = [];
      for (let i = 0; i < cr.frames.length; i++) {
        const f = cr.frames[i];
        const b64 = String(f.dataUrl).replace(/^data:image\/png;base64,/, "");
        const buf = Buffer.from(b64, "base64");
        const fp = path.join(cdir, `f_${String(i).padStart(2, "0")}.png`);
        fs.writeFileSync(fp, buf);
        if (!seedSaved) {
          fs.writeFileSync(path.join(absOut, "seed.png"), buf);
          seedSaved = true;
        }
        frameFiles.push({
          file: fp,
          boneLandmarks: projectBoneLandmarks(f.bones),
        });
      }
      packMeta.clips.push({
        clipName: cr.clipName,
        rawName: cr.rawName,
        fps: cr.fps,
        loop: cr.loop,
        frames: frameFiles,
      });
    }

    const pyMetaPath = path.join(tmpFrames, "bake-meta.json");
    fs.writeFileSync(pyMetaPath, JSON.stringify(packMeta, null, 2), "utf8");

    const pyScript = `
import json, math, os, sys
from PIL import Image, ImageDraw, ImageFilter
import importlib.util

cfg = json.loads(open(sys.argv[1], "r", encoding="utf-8").read())
out_dir = sys.argv[2]
compiler_py = sys.argv[3]
spec = importlib.util.spec_from_file_location("compile_cel_sheet", compiler_py)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

def cel_posterize(rgba, bands=4):
    """Apply crisp stepped cel-shading luminance bands on opaque pixels while preserving hue."""
    r, g, b, a = rgba.split()
    step = max(1, 256 // bands)
    def q(v):
        return min(255, int(((v + step // 2) // step) * step))
    lut = [q(i) for i in range(256)]
    r2 = r.point(lut)
    g2 = g.point(lut)
    b2 = b.point(lut)
    return Image.merge("RGBA", (r2, g2, b2, a))

def add_ink_outline(rgba, px_width=3, color=(20, 18, 29, 255)):
    rgba = cel_posterize(rgba, bands=5)
    if px_width <= 0:
        return rgba
    alpha = rgba.split()[3]
    expanded = alpha.filter(ImageFilter.MaxFilter(px_width * 2 + 1))
    out = Image.new("RGBA", rgba.size, (0, 0, 0, 0))
    out.paste(Image.new("RGBA", rgba.size, color), (0, 0), mask=expanded)
    out.alpha_composite(rgba)
    return out

fw = fh = int(cfg["frameSize"])
outline_px = 3 if fw >= 400 else 2
placed_frames = []
per_frame = []
frame_labels = []
clips_out = {}
raw_items = []
idx = 0
for c in cfg["clips"]:
    for fi, fobj in enumerate(c["frames"]):
        im = Image.open(fobj["file"]).convert("RGBA")
        if im.size != (fw, fh):
            im = im.resize((fw, fh), Image.Resampling.LANCZOS)
        raw_items.append((c, fi, fobj, im))

# Measure global bottom baseline so feet sit right on anchorY (0.92 * fh) without ever clipping top/bottom
target_foot_y = int(round(fh * 0.92))
bottoms = []
tops = []
for _, _, _, im in raw_items:
    bb = im.split()[3].getbbox()
    if bb:
        tops.append(bb[1])
        bottoms.append(bb[3])
raw_shift = (target_foot_y - max(bottoms)) if bottoms else 0
min_top = min(tops) if tops else 0
max_bot = max(bottoms) if bottoms else fh
margin = outline_px + 6
# Clamp shift so no frame touches top or bottom border after outline expansion
if min_top + raw_shift < margin:
    raw_shift = margin - min_top
if max_bot + raw_shift > fh - margin:
    raw_shift = (fh - margin) - max_bot
shift_y = int(raw_shift)

for c, fi, fobj, im in raw_items:
    cname = c["clipName"]
    if cname not in clips_out:
        clips_out[cname] = {"frames": [], "fps": c["fps"], "loop": bool(c["loop"])}
    shifted = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    shifted.alpha_composite(im, (0, shift_y))
    outlined = add_ink_outline(shifted, px_width=outline_px)
    lm = mod.extract_frame_landmarks(outlined, fw, fh)
    blm = fobj.get("boneLandmarks") or {}
    if blm:
        du_shift = shift_y / float(fh)
        lm["boneLandmarks"] = {k: [round(v[0], 4), round(max(-0.1, min(1.1, v[1] + du_shift)), 4)] for k, v in blm.items()}
    placed_frames.append(outlined)
    st = mod.frame_stats(outlined)
    st["index"] = idx
    st["clip"] = cname
    st["landmarks"] = lm
    per_frame.append(st)
    frame_labels.append(f"{cname}[{fi}]")
    clips_out[cname]["frames"].append(idx)
    idx += 1

# Also refresh seed.png from outlined frame 0
if placed_frames:
    placed_frames[0].save(os.path.join(out_dir, "seed.png"), format="PNG")

total = len(placed_frames)
cols = min(8, total) if total > 12 else total
rows = max(1, math.ceil(total / float(cols)))
atlas = Image.new("RGBA", (fw * cols, fh * rows), (0, 0, 0, 0))
for i, fr in enumerate(placed_frames):
    atlas.alpha_composite(fr, ((i % cols) * fw, (i // cols) * fh))

strip_name = f"{cfg['id']}-cel12.png"
meta_name = f"{cfg['id']}-cel12.json"
qa_name = f"{cfg['id']}-cel12-qa.png"
webp_name = f"{cfg['id']}-cel12-preview.webp"
tpl = mod.load_template_and_schema(cfg["template"])["template"]
mod._save_atlas_png(atlas, os.path.join(out_dir, strip_name), quantize=not cfg["hd"])
mod.build_qa_sheet(placed_frames, tpl, fw, fh, os.path.join(out_dir, qa_name), clips_override=clips_out, frame_labels=frame_labels)
main_clip = clips_out.get("run") or clips_out.get("walk") or clips_out.get("idle")
mod.build_webp_preview(placed_frames, tpl, os.path.join(out_dir, webp_name), clip_def=main_clip)

manifest = {
    "schemaVersion": 2,
    "id": cfg["id"],
    "label": cfg["label"],
    "template": cfg["template"],
    "stylePack": cfg["stylePack"],
    "sourceType": cfg.get("sourceType", "glb-toon-bake"),
    "sourceGlb": cfg["sourceGlb"],
    "sourceUrl": cfg["sourceUrl"],
    "license": cfg["license"],
    "family": cfg["family"],
    **({"biome": cfg["biome"]} if cfg.get("biome") else {}),
    "image": strip_name,
    "qaImage": qa_name,
    "previewWebp": webp_name,
    "frameCount": total,
    "cols": cols,
    "rows": rows,
    "frameW": fw,
    "frameH": fh,
    "anchorMode": "bottom-center",
    "anchor": {"x": 0.5, "y": 0.92},
    "baseScale": 1.0,
    "clips": clips_out,
    "frames": per_frame,
}
with open(os.path.join(out_dir, meta_name), "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)
print(json.dumps({"ok": True, "id": cfg["id"], "frameCount": total, "clips": list(clips_out.keys()), "atlas": strip_name}))
`;
    const pyOut = execFileSync("python3", ["-c", pyScript, pyMetaPath, absOut, COMPILER_PY], { encoding: "utf8" });

    // Write spec.json so cel-factory list/qa/export recognize it seamlessly
    const spec = {
      id,
      label: label || id,
      template: effectiveSourceType === "glb-prop-bake" ? "vfx-burst-12" : template,
      stylePack,
      sourceType: effectiveSourceType,
      family: effectiveFamily,
      ...(biome ? { biome } : {}),
      license,
      sourceUrl,
      sourceGlb: absGlb,
      seedFile: "seed.png",
      hd,
      frameW: fSize,
      frameH: fSize,
      bakedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(absOut, "spec.json"), JSON.stringify(spec, null, 2) + "\n", "utf8");
    return {
      ...JSON.parse(pyOut.trim()),
      outDir: absOut,
      boneRoles: baked.boneRoles,
      rawClips: probe.rawNames,
    };
  } finally {
    await browser.close().catch(() => {});
    server.close();
    fs.rmSync(tmpFrames, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq !== -1) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[k] = next;
        i += 1;
      } else {
        out[k] = true;
      }
    }
  }
  return out;
}

export { normalizeGlbClipName, mapGlbClips, projectBoneLandmarks, bakeGlbToCelPack };

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseCliArgs(process.argv);
  if (!args.id || !args.glb || !args.out) {
    console.error("Usage: bake-glb-cel.mjs --id <id> --glb <file.glb> --out <dir> [--hd] [--frames-per-clip 6] [--clips idle,walk,run] [--family quadruped] [--license CC0]");
    process.exit(1);
  }
  bakeGlbToCelPack({
    id: String(args.id),
    glbPath: String(args.glb),
    outDir: String(args.out),
    label: args.label ? String(args.label) : String(args.id),
    hd: Boolean(args.hd),
    frameSize: Number(args["frame-size"]) || 0,
    framesPerClip: Number(args["frames-per-clip"]) || 6,
    maxClips: Number(args["max-clips"]) || 5,
    clips: args.clips ? String(args.clips).split(",") : null,
    yawDeg: args["yaw-deg"] !== undefined ? Number(args["yaw-deg"]) : 90,
    pitchDeg: args["pitch-deg"] !== undefined ? Number(args["pitch-deg"]) : 0,
    outlineScale: args.outline !== undefined ? Number(args.outline) : 0.018,
    pad: args.pad !== undefined ? Number(args.pad) : 1.48,
    family: args.family ? String(args.family) : "quadruped",
    biome: args.biome ? String(args.biome) : "",
    prop: Boolean(args.prop),
    license: args.license ? String(args.license) : "CC0",
    sourceUrl: args["source-url"] ? String(args["source-url"]) : "",
    stylePack: args.style ? String(args.style) : "arcade-cel-bold",
    template: args.template ? String(args.template) : "quadruped-12",
  })
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
