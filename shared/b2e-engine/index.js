"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const meta = require("./meta.json");

const ENGINE_NAME = meta.name;
const ENGINE_VERSION = meta.version;
const API_VERSION = meta.apiVersion;
const API_MAJOR = meta.apiMajor;
const RUNTIME_DIR = path.join(__dirname, "runtime");
const HARNESS_DIR = path.join(__dirname, "harness");
const ATTRIBUTION_PATH = path.join(__dirname, "ATTRIBUTION.md");
const API_DOC_PATH = path.join(__dirname, "API.md");
const README_PATH = path.join(__dirname, "README.md");

const CAPABILITIES = Object.freeze(meta.capabilities.slice());

// Canonical dependency-safe browser load order
const RUNTIME_FILES = Object.freeze(meta.runtimeFiles.slice());

const heightScale = require("./runtime/height-scale");
const simClock = require("./runtime/sim-clock");
const waymarkAuth = require("./runtime/waymark-auth");
const driveWorldStore = require("./runtime/drive-world-store");
const celPlayer = require("./runtime/cel-player");
const p2pNet = require("./runtime/p2p-net");

let _celSheet = null;
function getCelSheet() {
  if (!_celSheet) _celSheet = require("../cel-sheet");
  return _celSheet;
}

let _paperMotion = null;
function getPaperMotion() {
  if (!_paperMotion) _paperMotion = require("../paper-motion");
  return _paperMotion;
}

let _harness = null;
function getHarness() {
  if (!_harness) _harness = require("./harness/headless-harness");
  return _harness;
}

const ATTRIBUTION = Object.freeze([
  {
    name: "Kenney Explosion Pack & Smoke Particles",
    author: "Kenney (kenney.nl)",
    license: "CC0 1.0 Universal (Public Domain)",
    usage: "VFX flipbook strips (fx-explosion, fx-smoke) normalized into cel-sheet atlases",
    url: "https://kenney.nl/assets/explosion-pack",
  },
  {
    name: "Quaternius 3D Animal & Character Packs",
    author: "Quaternius (quaternius.com)",
    license: "CC0 1.0 Universal (Public Domain)",
    usage: "Source rigged .glb models baked into multi-view 12-frame cel sheets via bake-glb-cel.mjs",
    url: "https://quaternius.com/",
  },
  {
    name: "Khronos glTF-Sample-Assets (Fox)",
    author: "Khronos Group contributors",
    license: "CC0 1.0 Universal (Public Domain)",
    usage: "Reference quadruped glTF model used in cel-sheet baking and motion benchmarks",
    url: "https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/Fox",
  },
  {
    name: "Three.js (build-time baker only)",
    author: "Mr.doob & Three.js contributors",
    license: "MIT License",
    usage: "Headless GLB-to-cel frame baking in build tooling (not bundled at game runtime)",
    url: "https://threejs.org/",
  },
  {
    name: "Pocket Cloud Cel Sheet & Paper Motion SDK",
    author: "SwiftIrons / Pocket Cloud",
    license: "MIT License",
    usage: "Canonical cel-sheet schema, ontology, ecology graph, and paper-motion math",
    url: "https://github.com/pocket-cloud/android-server-cluster-setup",
  },
]);

function resolveCelSheetsRoot(customRoot = "") {
  if (customRoot && fs.existsSync(customRoot)) return path.resolve(customRoot);
  if (process.env.CEL_STORE_ROOT && fs.existsSync(process.env.CEL_STORE_ROOT)) {
    return path.resolve(process.env.CEL_STORE_ROOT);
  }
  return path.join(os.homedir(), ".cluster", "data", "cel-sheets");
}

function listRuntimeModules() {
  return RUNTIME_FILES.map((file) => {
    const absPath = path.join(RUNTIME_DIR, file);
    const exists = fs.existsSync(absPath);
    let sizeBytes = 0;
    if (exists) {
      try { sizeBytes = fs.statSync(absPath).size; } catch {}
    }
    return { file, path: absPath, urlPath: `/b2e-engine/${file}`, exists, sizeBytes };
  });
}

function getScriptTags(basePath = "./b2e-engine") {
  const cleanBase = String(basePath || "./b2e-engine").replace(/\/+$/, "");
  return RUNTIME_FILES.map((file) => `<script src="${cleanBase}/${file}"></script>`);
}

function parseSemver(ver) {
  const m = String(ver || "").trim().match(/^(\^|~|>=|=)?\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  return {
    op: m[1] || "=",
    major: parseInt(m[2], 10),
    minor: m[3] !== undefined ? parseInt(m[3], 10) : 0,
    patch: m[4] !== undefined ? parseInt(m[4], 10) : 0,
  };
}

function checkCompatibility(requiredVersion) {
  const req = parseSemver(requiredVersion);
  const cur = parseSemver(ENGINE_VERSION);
  if (!req || !cur) {
    return { ok: false, required: String(requiredVersion || ""), actual: ENGINE_VERSION, reason: "invalid-semver" };
  }
  let ok = false;
  if (req.op === "^") {
    ok = cur.major === req.major && (cur.minor > req.minor || (cur.minor === req.minor && cur.patch >= req.patch));
  } else if (req.op === "~") {
    ok = cur.major === req.major && cur.minor === req.minor && cur.patch >= req.patch;
  } else if (req.op === ">=") {
    ok = cur.major > req.major ||
      (cur.major === req.major && cur.minor > req.minor) ||
      (cur.major === req.major && cur.minor === req.minor && cur.patch >= req.patch);
  } else {
    ok = cur.major === req.major && cur.minor >= req.minor;
  }
  return {
    ok,
    required: String(requiredVersion || ""),
    actual: ENGINE_VERSION,
    reason: ok ? "compatible" : "version-mismatch",
  };
}

function getApiSurface() {
  return {
    name: ENGINE_NAME,
    version: ENGINE_VERSION,
    apiVersion: API_VERSION,
    apiMajor: API_MAJOR,
    capabilities: CAPABILITIES.slice(),
    excludes: ["drive-skinning-packs"],
    runtimeModules: listRuntimeModules().map((m) => ({
      file: m.file,
      urlPath: m.urlPath,
      exists: m.exists,
      sizeBytes: m.sizeBytes,
    })),
    docs: {
      readme: "shared/b2e-engine/README.md",
      api: "shared/b2e-engine/API.md",
      skill: ".agents/skills/pocket-cloud-b2e-engine/SKILL.md",
    },
  };
}

function resolveRuntimeFilePath(relPath) {
  const clean = String(relPath || "").replace(/^\/+/, "");
  if (!clean || clean.includes("\0") || !/^[a-z0-9._-]+$/i.test(clean)) return null;
  if (!RUNTIME_FILES.includes(clean)) return null;
  const resolved = path.resolve(RUNTIME_DIR, clean);
  const rel = path.relative(RUNTIME_DIR, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return fs.existsSync(resolved) ? resolved : null;
}

function serveRuntimeFile(req, res, relPath, { cacheControl = "public, max-age=300" } = {}) {
  if (!req || !res) return false;
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const filePath = resolveRuntimeFilePath(relPath);
  if (!filePath) {
    res.writeHead(404, {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify({ ok: false, error: "B2E Engine module not found" }));
    return true;
  }
  try {
    const body = fs.readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      "X-B2E-Engine": ENGINE_VERSION,
      "X-B2E-API": API_VERSION,
    });
    if (req.method === "HEAD") res.end();
    else res.end(body);
    return true;
  } catch {
    res.writeHead(500, {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify({ ok: false, error: "Failed to read B2E Engine module" }));
    return true;
  }
}

module.exports = {
  ENGINE_NAME,
  ENGINE_VERSION,
  API_VERSION,
  API_MAJOR,
  CAPABILITIES,
  RUNTIME_DIR,
  HARNESS_DIR,
  RUNTIME_FILES,
  ATTRIBUTION_PATH,
  API_DOC_PATH,
  README_PATH,
  ATTRIBUTION,
  heightScale,
  simClock,
  waymarkAuth,
  driveWorldStore,
  celPlayer,
  p2pNet,
  get celSheet() { return getCelSheet(); },
  get paperMotion() { return getPaperMotion(); },
  get harness() { return getHarness(); },
  resolveCelSheetsRoot,
  listRuntimeModules,
  getScriptTags,
  checkCompatibility,
  getApiSurface,
  resolveRuntimeFilePath,
  serveRuntimeFile,
};
