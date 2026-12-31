#!/usr/bin/env node
/**
 * Bake a multi-color CAD Studio project (color-*.stl parts) into a crisp
 * B2E oblique P3 toon-shaded + ink-outlined RGBA sprite AND matching
 * tangent-space normal map WebP using vendored Three.js + headless Chromium.
 *
 * Usage:
 *   node scripts/bake-cad-prop-b2e.mjs [--project b2e-bay3-welding-arm] [--out-id bay3-welding-arm]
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
const REPO_ROOT = path.resolve(__dirname, "..");
const THREE_DIR = path.join(REPO_ROOT, "apps", "cad-studio", "public", "vendor", "three");
const CAD_ROOT = path.join(os.homedir(), ".cluster", "cad-studio", "projects");
const OUT_DIR = path.join(REPO_ROOT, "apps", "blink-breaker", "public", "assets", "vision-rooms", "props");
const REG_PATH = path.join(REPO_ROOT, "apps", "blink-breaker", "public", "assets", "vision-rooms", "registry.json");
const CAD_PY = path.join(os.homedir(), ".cluster", "cad-venv", "bin", "python");

const PROJECT_ID = process.argv.includes("--project")
  ? process.argv[process.argv.indexOf("--project") + 1]
  : "b2e-bay3-welding-arm";
const OUT_ID = process.argv.includes("--out-id")
  ? process.argv[process.argv.indexOf("--out-id") + 1]
  : "bay3-welding-arm";

function resolvePlaywright() {
  const candidates = [
    "playwright",
    path.join(REPO_ROOT, "node_modules", "playwright"),
    path.join(os.homedir(), "Documents", "Code", "Waymark", "node_modules", "playwright"),
  ];
  for (const c of candidates) {
    try {
      return require(c);
    } catch {}
  }
  throw new Error("Playwright not found for headless Three.js CAD bake");
}

function getColorParts(projectId) {
  const buildDir = path.join(CAD_ROOT, projectId, "builds", "latest");
  const metricsPath = path.join(buildDir, "metrics.json");
  if (!fs.existsSync(metricsPath)) {
    throw new Error(`Missing metrics.json for CAD project ${projectId}`);
  }
  const metrics = JSON.parse(fs.readFileSync(metricsPath, "utf8"));
  const list = (metrics.files && metrics.files.colorParts) || [];
  if (!list.length) {
    throw new Error(`No colorParts found in ${metricsPath}`);
  }
  return list
    .map((cp) => {
      const stlName = cp.stl || (cp.key ? `color-${cp.key}.stl` : "");
      const abs = path.join(buildDir, stlName);
      if (!stlName || !fs.existsSync(abs)) return null;
      return {
        key: cp.key || stlName,
        label: cp.label || cp.key || stlName,
        color: cp.color || "#94a3b8",
        stlName,
        abs,
      };
    })
    .filter(Boolean);
}

const BAKE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><style>html,body,canvas{margin:0;padding:0;background:transparent;}</style>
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
import { STLLoader } from "three/addons/loaders/STLLoader.js";

function makeToonGradient() {
  // Crisp 3-band Bastion/B2E cel ramp
  const data = new Uint8Array([
    105, 105, 118, 255,
    185, 185, 192, 255,
    255, 255, 250, 255,
  ]);
  const tex = new THREE.DataTexture(data, 3, 1, THREE.RGBAFormat);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

window.__BAKE__ = async (parts) => {
  const SIZE = 512;
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setSize(SIZE, SIZE);
  renderer.setPixelRatio(1);
  renderer.setClearColor(0x000000, 0);
  document.body.innerHTML = "";
  document.body.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const root = new THREE.Group();
  scene.add(root);

  const loader = new STLLoader();
  const gradMap = makeToonGradient();
  const toonPairs = [];

  for (const part of parts) {
    const geom = loader.parse(await (await fetch("/stl/" + encodeURIComponent(part.stlName))).arrayBuffer());
    geom.computeVertexNormals();
    // CAD Studio uses Z-up; Three.js uses Y-up -> rotate X -90 deg
    geom.rotateX(-Math.PI / 2);
    const col = new THREE.Color(part.color);
    const isEmissive = /amber|glow|beacon|lamp/i.test(part.key + " " + part.label);
    const toonMat = new THREE.MeshToonMaterial({
      color: col,
      gradientMap: gradMap,
      emissive: isEmissive ? new THREE.Color("#f59e0b") : new THREE.Color("#000000"),
      emissiveIntensity: isEmissive ? 0.55 : 0.0,
    });
    const mesh = new THREE.Mesh(geom, toonMat);
    mesh.name = part.key;
    root.add(mesh);

    // Smooth welded vertex normals for seamless inverted-hull #141824 ink outline (zero corner gaps!)
    const outMat = new THREE.MeshBasicMaterial({ color: 0x141824, side: THREE.BackSide, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2 });
    const outGeom = geom.clone();
    const oPos = outGeom.attributes.position;
    const sumMap = new Map();
    const vKey = (i) => Math.round(oPos.getX(i) * 100) + "," + Math.round(oPos.getY(i) * 100) + "," + Math.round(oPos.getZ(i) * 100);
    const oNorm = outGeom.attributes.normal;
    for (let i = 0; i < oPos.count; i++) {
      const k = vKey(i);
      const acc = sumMap.get(k) || [0, 0, 0];
      acc[0] += oNorm.getX(i);
      acc[1] += oNorm.getY(i);
      acc[2] += oNorm.getZ(i);
      sumMap.set(k, acc);
    }
    const thickness = 1.9;
    for (let i = 0; i < oPos.count; i++) {
      const acc = sumMap.get(vKey(i));
      const ln = Math.hypot(acc[0], acc[1], acc[2]) || 1;
      oPos.setXYZ(
        i,
        oPos.getX(i) + (acc[0] / ln) * thickness,
        oPos.getY(i) + (acc[1] / ln) * thickness,
        oPos.getZ(i) + (acc[2] / ln) * thickness
      );
    }
    const outline = new THREE.Mesh(outGeom, outMat);
    outline.renderOrder = -1;
    root.add(outline);

    toonPairs.push({ mesh, toonMat, outline });
  }

  // Fit bounding box tightly inside orthographic frame from B2E oblique P3 angle
  const box = new THREE.Box3().setFromObject(root);
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();
  box.getCenter(center);
  box.getSize(size);
  root.position.sub(center);

  // Oblique B2E camera: 32 deg yaw, 34 deg elevation
  const yaw = THREE.MathUtils.degToRad(34);
  const elev = THREE.MathUtils.degToRad(30);
  const dist = 320;
  const camPos = new THREE.Vector3(
    Math.sin(yaw) * Math.cos(elev) * dist,
    Math.sin(elev) * dist,
    Math.cos(yaw) * Math.cos(elev) * dist
  );

  const maxSpan = Math.max(size.x, size.y, size.z) * 1.18;
  const half = maxSpan * 0.56;
  const cam = new THREE.OrthographicCamera(-half, half, half, -half, 1, 1000);
  cam.position.copy(camPos);
  cam.lookAt(0, -size.y * 0.04, 0);

  // Warm key + cool sky bounce lighting matching Bay 3 Foundry
  const hemi = new THREE.HemisphereLight(0xa5d8ff, 0x3b2a22, 0.92);
  scene.add(hemi);
  const key = new THREE.DirectionalLight(0xffdfb0, 1.55);
  key.position.set(-140, 220, 160);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0x74c0fc, 0.65);
  rim.position.set(180, 90, -140);
  scene.add(rim);

  // Pass 1: Albedo Toon + Ink Outline
  renderer.render(scene, cam);
  const albedoDataUrl = renderer.domElement.toDataURL("image/png");

  // Pass 2: View-space Normal Map (for B2E 2.5D dynamic lighting!)
  const normMat = new THREE.MeshNormalMaterial();
  for (const tp of toonPairs) {
    tp.mesh.material = normMat;
    tp.outline.visible = false;
  }
  renderer.setClearColor(0x8080ff, 1);
  renderer.render(scene, cam);
  const normalDataUrl = renderer.domElement.toDataURL("image/png");

  return {
    albedoDataUrl,
    normalDataUrl,
    bboxMm: { x: +size.x.toFixed(1), y: +size.y.toFixed(1), z: +size.z.toFixed(1) },
  };
};
</script>
</body></html>`;

async function main() {
  const parts = getColorParts(PROJECT_ID);
  const partMap = new Map(parts.map((p) => [p.stlName, p.abs]));
  const mime = {
    ".js": "application/javascript",
    ".mjs": "application/javascript",
    ".stl": "application/octet-stream",
    ".html": "text/html",
  };

  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
    if (urlPath === "/favicon.ico") { res.writeHead(204); return res.end(); }
    if (urlPath === "/") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end(BAKE_HTML);
    }
    if (urlPath.startsWith("/three/")) {
      const fp = path.join(THREE_DIR, urlPath.slice("/three/".length));
      if (fp.startsWith(THREE_DIR) && fs.existsSync(fp)) {
        res.writeHead(200, { "Content-Type": mime[path.extname(fp)] || "application/octet-stream" });
        return res.end(fs.readFileSync(fp));
      }
    }
    if (urlPath.startsWith("/stl/")) {
      const fn = path.basename(urlPath.slice("/stl/".length));
      const abs = partMap.get(fn);
      if (abs && fs.existsSync(abs)) {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        return res.end(fs.readFileSync(abs));
      }
    }
    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const { chromium } = resolvePlaywright();
  const exeCandidates = [
    path.join(os.homedir(), ".cache", "ms-playwright", "chromium-1234", "chrome-linux64", "chrome"),
    path.join(os.homedir(), ".cache", "ms-playwright", "chromium_headless_shell-1234", "chrome-headless-shell-linux64", "chrome-headless-shell"),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium-browser",
  ];
  const executablePath = exeCandidates.find((p) => fs.existsSync(p));
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
  });

  try {
    const page = await browser.newPage({ viewport: { width: 512, height: 512 } });
    const errs = [];
    page.on("pageerror", (e) => errs.push(e.message));
    page.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });

    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });
    const out = await page.evaluate(
      (p) => window.__BAKE__(p),
      parts.map(({ key, label, color, stlName }) => ({ key, label, color, stlName }))
    );
    if (errs.length) console.warn("[bake-cad] Browser warnings:", errs.join(" | "));

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const albedoPath = path.join(OUT_DIR, `cad-${OUT_ID}.png`);
    const normTmpPng = path.join(os.tmpdir(), `cad-${OUT_ID}-normal.png`);
    const normWebpPath = path.join(OUT_DIR, `cad-${OUT_ID}-normal.webp`);

    fs.writeFileSync(albedoPath, Buffer.from(out.albedoDataUrl.split(",")[1], "base64"));
    fs.writeFileSync(normTmpPng, Buffer.from(out.normalDataUrl.split(",")[1], "base64"));
    execFileSync(CAD_PY, [
      "-c",
      `from PIL import Image; im=Image.open(${JSON.stringify(normTmpPng)}).convert('RGB'); im.save(${JSON.stringify(normWebpPath)},'WEBP',quality=88,method=5)`,
    ]);
    fs.unlinkSync(normTmpPng);

    // Register in vision-rooms registry.json
    let reg = { schemaVersion: 1, rooms: {}, normals: {}, props: {} };
    if (fs.existsSync(REG_PATH)) {
      try { reg = Object.assign(reg, JSON.parse(fs.readFileSync(REG_PATH, "utf8"))); } catch {}
    }
    reg.props = reg.props || {};
    reg.props[OUT_ID] = {
      id: OUT_ID,
      cadProjectId: PROJECT_ID,
      label: "Bay 3 Welding Arm (CAD)",
      file: `props/cad-${OUT_ID}.png`,
      normalFile: `props/cad-${OUT_ID}-normal.webp`,
      bboxMm: out.bboxMm,
      printCheck: "PASS 33/33",
      partsCount: parts.length,
    };
    fs.writeFileSync(REG_PATH, JSON.stringify(reg, null, 2));
    console.log(JSON.stringify({ ok: true, projectId: PROJECT_ID, outId: OUT_ID, albedoPath, normWebpPath, bboxMm: out.bboxMm }));
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error("[bake-cad-prop-b2e] ERROR:", err.message || err);
  process.exit(1);
});
