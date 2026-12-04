#!/usr/bin/env node
"use strict";

import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { EventEmitter } = require("events");
const fs = require("fs");
const http = require("http");
const os = require("os");
const { execFileSync } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(REPO_ROOT, ".cache", "tour-assets");
const FRAMES_DIR = path.join(OUT_DIR, "frames");

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pc-tour-home-"));
const REAL_HOME = os.homedir();
const MS_PW_DIR = path.join(REAL_HOME, ".cache", "ms-playwright");
const CAD_PY_BIN = path.join(REAL_HOME, ".cluster", "cad-venv", "bin", "python");
if (fs.existsSync(MS_PW_DIR)) process.env.PLAYWRIGHT_BROWSERS_PATH = MS_PW_DIR;
if (fs.existsSync(CAD_PY_BIN)) process.env.CAD_PYTHON_BIN = CAD_PY_BIN;
process.env.HOME = TMP_HOME;
process.env.NODE_ID = "workstation-1";
process.env.POCKET_CLOUD_SITE_CONFIG = "none";
process.env.DISABLE_MQTT = "1";
process.env.NODE_ENV = "test";

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    path.resolve(REPO_ROOT, "..", "Waymark", "node_modules", "playwright"),
    path.resolve(REPO_ROOT, "..", "Waymark", "node_modules", "@playwright", "test"),
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {}
  }
  throw new Error("Playwright not found (set PLAYWRIGHT_MODULE or install playwright)");
}

function findFfmpeg() {
  const candidates = [
    process.env.FFMPEG_BIN,
    path.join("/usr/bin/ffmpeg"),
    path.join("/usr/local/bin/ffmpeg"),
  ].filter(Boolean);
  if (fs.existsSync(MS_PW_DIR)) {
    for (const ent of fs.readdirSync(MS_PW_DIR)) {
      if (ent.startsWith("ffmpeg-")) {
        candidates.push(path.join(MS_PW_DIR, ent, "ffmpeg-linux"));
      }
    }
  }
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function findBrowserExecutable() {
  const candidates = [process.env.PLAYWRIGHT_EXECUTABLE_PATH].filter(Boolean);
  if (fs.existsSync(MS_PW_DIR)) {
    for (const ent of fs.readdirSync(MS_PW_DIR).sort().reverse()) {
      if (ent.startsWith("chromium_headless_shell-")) {
        candidates.push(path.join(MS_PW_DIR, ent, "chrome-linux", "headless_shell"));
      } else if (ent.startsWith("chromium-")) {
        candidates.push(path.join(MS_PW_DIR, ent, "chrome-linux", "chrome"));
      }
    }
  }
  candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium-browser", "/usr/bin/chromium");
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function buildTitleCardHtml(stepNum, totalSteps, title, subtitle, detail) {
  const esc = (s) =>
    String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    width: 1280px;
    height: 720px;
    background: radial-gradient(circle at 25% 20%, #162a4b 0%, #060a14 70%);
    color: #eaf2ff;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 64px;
  }
  .frame {
    width: 100%;
    max-width: 980px;
    border: 1px solid #2a3e60;
    border-radius: 24px;
    background: rgba(13, 21, 36, 0.92);
    padding: 56px 64px;
    box-shadow: 0 32px 90px rgba(0, 0, 0, 0.55);
  }
  .pill {
    display: inline-block;
    padding: 6px 16px;
    border-radius: 999px;
    background: rgba(52, 211, 153, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.4);
    color: #5eead4;
    font-size: 18px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    margin-bottom: 22px;
  }
  h1 {
    margin: 0 0 18px;
    font-size: 54px;
    line-height: 1.1;
    letter-spacing: -0.03em;
  }
  .sub {
    margin: 0 0 22px;
    font-size: 26px;
    color: #a9bedc;
    line-height: 1.4;
  }
  .detail {
    font-size: 19px;
    color: #79b8ff;
    font-weight: 600;
  }
</style>
</head>
<body>
  <div class="frame">
    <div class="pill">Pocket Cloud Walkthrough · Chapter ${stepNum} of ${totalSteps}</div>
    <h1>${esc(title)}</h1>
    <p class="sub">${esc(subtitle)}</p>
    <div class="detail">${esc(detail)}</div>
  </div>
</body>
</html>`;
}

function createSyntheticNodes() {
  const mkAndroid = (id, ip, cores, ramTotal, ramAvail, bat, temp, role) => ({
    nodeId: id,
    platform: "android",
    lanIp: ip,
    tailscaleIp: `100.64.0.${ip.split(".").pop()}`,
    port: 8080,
    online: true,
    version: "1.3.0",
    roles: role,
    model: "Android Compute Node",
    cpu: { cores, loadAvg1: 0.35, loadPct: 18 },
    mem: { totalMB: ramTotal, availableMB: ramAvail, usedPct: Math.round(((ramTotal - ramAvail) / ramTotal) * 100) },
    disk: { totalMB: 64000, availMB: 41200 },
    battery: { percentage: bat, temperature: temp, status: bat > 75 ? "DISCHARGING" : "CHARGING" },
    services: [
      { name: "cluster-agent", state: "run" },
      { name: "cluster-watchdog", state: "run" },
      { name: "mdns-responder", state: "run" },
    ],
    bridge: { healthy: true, version: "1.1.6", bleEnabled: true },
    btPeerCount: 2,
    ha: { isLeader: false, priority: 60 },
  });

  return [
    {
      nodeId: "workstation-1",
      platform: "linux",
      lanIp: "192.0.2.10",
      tailscaleIp: "100.64.0.10",
      port: 8080,
      online: true,
      version: "1.3.0",
      roles: ["controller", "ha-leader", "cad", "agy"],
      model: "Repurposed Linux Desktop",
      cpu: { cores: 12, loadAvg1: 0.62, loadPct: 14 },
      mem: { totalMB: 16384, availableMB: 11800, usedPct: 28 },
      disk: { totalMB: 256000, availMB: 174000 },
      services: [
        { name: "pocket-cloud-agent", state: "run" },
        { name: "pocket-cloud-remote", state: "run" },
        { name: "pocket-cloud-tunnel", state: "run" },
      ],
      ha: { isLeader: true, priority: 100 },
    },
    mkAndroid("node-android-1", "192.0.2.21", 8, 6144, 4120, 86, 29.4, ["worker", "web", "mqtt"]),
    mkAndroid("node-android-2", "192.0.2.22", 8, 8192, 5400, 91, 28.8, ["worker", "web", "vision"]),
    mkAndroid("node-android-3", "192.0.2.23", 8, 4096, 2680, 64, 30.1, ["worker", "z2m"]),
    {
      nodeId: "media-box-1",
      platform: "linux",
      lanIp: "192.0.2.30",
      tailscaleIp: "100.64.0.30",
      port: 8080,
      online: true,
      version: "1.3.0",
      roles: ["media", "sound"],
      model: "Raspberry Pi 3B",
      cpu: { cores: 4, loadAvg1: 0.21, loadPct: 11 },
      mem: { totalMB: 1024, availableMB: 620, usedPct: 39 },
      disk: { totalMB: 32000, availMB: 22100 },
      services: [{ name: "pocket-cloud-agent", state: "run" }],
      ha: { isLeader: false, priority: 40 },
    },
  ];
}

async function startSyntheticControlPlane(appUrls) {
  const agentPub = path.join(REPO_ROOT, "agent", "public");
  const appKit = require(path.join(REPO_ROOT, "shared", "app-kit"));
  const nodes = createSyntheticNodes();
  const apps = [
    { name: "home-hub", displayName: "Home Hub", port: 3100, basePath: "/home-hub", url: appUrls.homeHub, healthyInstances: 3, totalInstances: 3, runtime: "runit", description: "Unified Zigbee, locks & 3D BIM smart-home mesh" },
    { name: "cad-studio", displayName: "CAD Studio", port: 3500, basePath: "/cad-studio", url: appUrls.cadStudio, healthyInstances: 1, totalInstances: 1, runtime: "systemd", description: "Parametric 3D CAD workspace powered by build123d" },
    { name: "vision-lab", displayName: "Vision Lab", port: 3700, basePath: "/vision-lab", url: appUrls.visionLab, healthyInstances: 2, totalInstances: 2, runtime: "runit", description: "Distributed Android YOLO, SAM & VLM inference" },
    { name: "knowledge-graph", displayName: "Knowledge Graph", port: 3300, basePath: "/knowledge-graph", url: appUrls.knowledgeGraph, healthyInstances: 2, totalInstances: 2, runtime: "runit", description: "Cluster dependency topology & impact explorer" },
    { name: "paper-caster", displayName: "Paper Caster", port: 3850, basePath: "/paper-caster", url: appUrls.paperCaster, healthyInstances: 1, totalInstances: 1, runtime: "runit", description: "Live ESP32 e-paper dashboard composer" },
    { name: "esp-flasher", displayName: "ESP Flasher", port: 3800, basePath: "/esp-flasher", url: appUrls.espFlasher, healthyInstances: 1, totalInstances: 1, runtime: "systemd", description: "Cluster & browser Web Serial ESP32 flasher" },
  ];

  const overviewPayload = {
    ok: true,
    servedBy: "workstation-1",
    haHostname: "pocket-cloud.local",
    ha: { leaderNodeId: "workstation-1", enabled: true },
    energy: { current: null, stats: {} },
    summary: {
      onlineNodes: nodes.length,
      totalNodes: nodes.length,
      offlineNodes: 0,
      totalCores: 40,
      totalRamMB: 35840,
      availRamMB: 24620,
      totalDiskMB: 480000,
      availDiskMB: 319700,
      lowestBatteryPct: 64,
      maxTempC: 30.1,
      totalRunningServices: 11,
      totalActiveJobs: 2,
      btMeshPeers: 6,
      alertCount: 0,
      totalApps: apps.length,
      runningApps: apps.length,
      dockerContainers: 0,
      runningDockerContainers: 0,
    },
    nodes,
    apps,
    guardian: {
      mode: "auto",
      lastMood: "healthy",
      latestSweep: { at: new Date().toISOString(), status: "healthy", healedCount: 0 },
    },
  };

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const p = u.pathname;
    if (p === "/__card") {
      const html = buildTitleCardHtml(
        u.searchParams.get("n") || "1",
        u.searchParams.get("total") || "6",
        u.searchParams.get("title") || "Pocket Cloud",
        u.searchParams.get("sub") || "",
        u.searchParams.get("detail") || ""
      );
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    if (p === "/api/cluster/overview") {
      return appKit.sendJson(res, 200, overviewPayload);
    }
    if (p === "/api/status") {
      return appKit.sendJson(res, 200, { ok: true, nodeId: "workstation-1", version: "1.3.0", online: true, haHostname: "pocket-cloud.local" });
    }
    if (p === "/api/auth/status") {
      return appKit.sendJson(res, 200, { ok: true, authenticated: true, via: "header", nodeId: "workstation-1" });
    }
    if (p === "/api/cluster/apps") {
      return appKit.sendJson(res, 200, { ok: true, apps });
    }
    if (p === "/api/guardian/status") {
      return appKit.sendJson(res, 200, { ok: true, config: { mode: "auto", graceMin: 15 }, state: { lastMood: "healthy", cogs: {} }, latestSnapshot: overviewPayload });
    }
    if (p === "/api/ideas") {
      return appKit.sendJson(res, 200, { ok: true, ideas: [] });
    }
    if (p === "/api/cluster/travel") {
      return appKit.sendJson(res, 200, { ok: true, recommendedNode: "node-android-1", roamingNodes: [] });
    }
    if (p === "/api/agy/info") {
      return appKit.sendJson(res, 200, { ok: true, available: false, activeHost: "workstation-1" });
    }
    if (p.startsWith("/api/")) {
      return appKit.sendJson(res, 200, { ok: true });
    }
    if (p.startsWith("/shared-ui/")) {
      return appKit.serveSharedUiAsset(path.join(REPO_ROOT, "agent"), p.slice("/shared-ui/".length), res, req);
    }
    const rel = p.startsWith("/agent-ui/") ? p.slice("/agent-ui/".length) : p === "/" ? "index.html" : p;
    return appKit.serveStaticFile(agentPub, rel, res, { req, cacheControl: "no-store" });
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stop: () => new Promise((r) => srv.close(() => r())),
  };
}

async function bootTourEnvironment() {
  const { createHomeHubApp } = require(path.join(REPO_ROOT, "apps", "home-hub", "server"));
  const { createCadStudioApp } = require(path.join(REPO_ROOT, "apps", "cad-studio", "server"));
  const { createVisionLabApp } = require(path.join(REPO_ROOT, "apps", "vision-lab", "server"));
  const { createKnowledgeGraphApp } = require(path.join(REPO_ROOT, "apps", "knowledge-graph", "server"));
  const { createPaperCasterApp } = require(path.join(REPO_ROOT, "apps", "paper-caster", "server"));
  const { createEspFlasherApp } = require(path.join(REPO_ROOT, "apps", "esp-flasher", "server"));
  const { createRemoteGateway } = require(path.join(REPO_ROOT, "agent", "remote-gateway"));

  const mkDir = (name) => {
    const d = path.join(TMP_HOME, "app-data", name);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };

  // Home Hub with synthetic rooms & Zigbee devices
  const hhDir = mkDir("home-hub");
  const mockMqtt = Object.assign(new EventEmitter(), {
    start() {},
    stop() {},
    updateHost() {},
    getSnapshot() {
      return {
        connected: true,
        activeHost: "192.0.2.21",
        port: 1883,
        bridgeState: "online",
        devices: [
          { friendlyName: "Living Room Lamp", ieee: "0x0201", type: "Router", networkAddress: 101, state: { state: "ON", brightness: 200, linkquality: 210 }, availability: "online" },
          { friendlyName: "Office Desk Light", ieee: "0x0202", type: "Router", networkAddress: 102, state: { state: "ON", brightness: 180, linkquality: 195 }, availability: "online" },
          { friendlyName: "workstation-power", ieee: "0x0203", type: "Router", networkAddress: 103, state: { state: "ON", power: 42.1, linkquality: 220 }, availability: "online" },
          { friendlyName: "Front Door Lock", ieee: "0x0204", type: "EndDevice", networkAddress: 104, state: { state: "LOCK", battery: 88, linkquality: 175 }, availability: "online" },
        ],
        groups: [],
        activity: [],
      };
    },
  });
  const mockHa = {
    start() {},
    stop() {},
    updateConfig() {},
    getSnapshot() {
      return { reachable: false, authenticated: false, entityCount: 0, entities: [], cameras: [], summary: {}, nodes: [] };
    },
  };
  const homeHub = createHomeHubApp({
    port: 0,
    nodeId: "workstation-1",
    basePath: "/home-hub",
    dataDir: hhDir,
    configPath: path.join(hhDir, "config.json"),
    floorplanPath: path.join(hhDir, "fp.json"),
    toursDir: path.join(hhDir, "tours"),
    localTourStorageDir: path.join(hhDir, "storage"),
    rfMapPath: path.join(hhDir, "rf.json"),
    bimPath: path.join(hhDir, "bim.json"),
    keyframesDir: path.join(hhDir, "kf"),
    mapsDir: path.join(hhDir, "maps"),
    disableWifiPolling: true,
    skipReplication: true,
    mqttClient: mockMqtt,
    haClient: mockHa,
    frigateClient: mockHa,
    clusterClient: mockHa,
  });

  const cadDir = mkDir("cad-studio");
  const cadStudio = createCadStudioApp({
    port: 0,
    nodeId: "workstation-1",
    basePath: "/cad-studio",
    dataDir: cadDir,
    disablePrinterPoller: true,
  });

  const vlDir = mkDir("vision-lab");
  const visionLab = createVisionLabApp({
    port: 0,
    nodeId: "workstation-1",
    basePath: "/vision-lab",
    dataDir: vlDir,
    disableMqtt: true,
    initialWorkers: [
      { nodeId: "node-android-1", lanIp: "192.0.2.21", agentPort: 8080, workerPort: 3710, model: "Android Worker A", infraCritical: false },
      { nodeId: "node-android-2", lanIp: "192.0.2.22", agentPort: 8080, workerPort: 3710, model: "Android Worker B", infraCritical: false },
    ],
  });

  const kgDir = mkDir("knowledge-graph");
  const knowledgeGraph = createKnowledgeGraphApp({
    port: 0,
    nodeId: "workstation-1",
    basePath: "/knowledge-graph",
    dataDir: kgDir,
    disableMqtt: true,
  });

  const pcDir = mkDir("paper-caster");
  const paperCaster = createPaperCasterApp({
    port: 0,
    nodeId: "workstation-1",
    basePath: "/paper-caster",
    dataDir: pcDir,
    disableScheduler: true,
    disableMqtt: true,
  });

  const efDir = mkDir("esp-flasher");
  const espFlasher = createEspFlasherApp({
    port: 0,
    nodeId: "workstation-1",
    httpsPort: 0,
    basePath: "/esp-flasher",
    dataDir: efDir,
    disableMqtt: true,
  });

  const gwDir = mkDir("remote-gw");
  const gateway = createRemoteGateway({
    port: 0,
    upstreamPort: 1,
    clusterDir: gwDir,
  });
  const demoPassphrase = "tour-demo-passphrase-12345";
  await gateway.auth.setPassphrase(demoPassphrase);
  gateway.auth.setHandle("demo");

  const [hhAddr, cadAddr, vlAddr, kgAddr, pcAddr, efAddr, gwAddr] = await Promise.all([
    homeHub.start(),
    cadStudio.start(),
    visionLab.start(),
    knowledgeGraph.start(),
    paperCaster.start(),
    espFlasher.start(),
    gateway.start(),
  ]);

  const appUrls = {
    homeHub: `http://127.0.0.1:${hhAddr.port}/home-hub/`,
    cadStudio: `http://127.0.0.1:${cadAddr.port}/cad-studio/`,
    visionLab: `http://127.0.0.1:${vlAddr.port}/vision-lab/`,
    knowledgeGraph: `http://127.0.0.1:${kgAddr.port}/knowledge-graph/`,
    paperCaster: `http://127.0.0.1:${pcAddr.port}/paper-caster/`,
    espFlasher: `http://127.0.0.1:${efAddr.port}/esp-flasher/`,
    gatewayBase: `http://127.0.0.1:${gwAddr.port}`,
  };

  const controlPlane = await startSyntheticControlPlane(appUrls);

  return {
    appUrls,
    demoPassphrase,
    controlPlane,
    async stopAll() {
      await Promise.allSettled([
        controlPlane.stop(),
        homeHub.stop(),
        cadStudio.stop(),
        visionLab.stop(),
        knowledgeGraph.stop(),
        paperCaster.stop(),
        espFlasher.stop(),
        gateway.stop(),
      ]);
    },
  };
}

async function smoothScroll(page, deltaY, steps = 8) {
  const step = Math.round(deltaY / steps);
  for (let i = 0; i < steps; i += 1) {
    await page.mouse.wheel(0, step);
    await page.waitForTimeout(90);
  }
}

async function main() {
  fs.mkdirSync(FRAMES_DIR, { recursive: true });
  const pw = loadPlaywright();
  const ffmpegBin = findFfmpeg();
  if (!ffmpegBin) throw new Error("ffmpeg not found (expected Playwright ffmpeg or system ffmpeg)");

  const env = await bootTourEnvironment();
  const rawVideoDir = path.join(TMP_HOME, "raw-video");
  fs.mkdirSync(rawVideoDir, { recursive: true });

  let browser;
  let recordedVideoPath = null;
  const chapters = [];
  let recordStartMs = Date.now();
  const markChapter = (title, badge) => {
    const startSec = Math.max(0, Number(((Date.now() - recordStartMs) / 1000 - 0.15).toFixed(2)));
    chapters.push({ title, badge, startSec });
  };

  try {
    const exe = findBrowserExecutable();
    browser = await pw.chromium.launch({
      headless: true,
      ...(exe ? { executablePath: exe } : {}),
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 1,
      recordVideo: { dir: rawVideoDir, size: { width: 1280, height: 720 } },
    });
    const page = await context.newPage();
    recordStartMs = Date.now();

    const showCard = async (n, total, title, sub, detail, ms = 1600) => {
      const q = new URLSearchParams({ n: String(n), total: String(total), title, sub, detail });
      await page.goto(`${env.controlPlane.baseUrl}/__card?${q.toString()}`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(ms);
    };

    // Chapter 1: Control Plane Fleet Mesh
    markChapter("Heterogeneous Cluster Control", "Chapter 1/6");
    await showCard(
      1, 6,
      "Unrooted Phones + Hosts, One Mesh",
      "Retired Android devices, spare Raspberry Pis, Linux workstations, and microcontrollers managed from one local UI.",
      "Zero cloud lock-in · mDNS HA VIP failover · runit & systemd supervision"
    );
    await page.goto(`${env.controlPlane.baseUrl}/`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(OUT_DIR, "tour-poster.png") });
    await page.screenshot({ path: path.join(FRAMES_DIR, "ch1-control-plane.png") });
    await smoothScroll(page, 420);
    await page.waitForTimeout(900);
    await page.click("#tabApps", { timeout: 2000 }).catch(() => {});
    await page.waitForTimeout(1600);

    // Chapter 2: Smart Home Hub
    markChapter("Home Hub Smart-Home Overlay", "Chapter 2/6");
    await showCard(
      2, 6,
      "Local-First Smart Home Hub",
      "Real-time Zigbee2MQTT lights, door locks, room state, and critical power-plug protection running across cluster nodes.",
      "Zero third-party cloud polling · Explicit confirmation on critical power plugs"
    );
    await page.goto(env.appUrls.homeHub, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1600);
    await page.screenshot({ path: path.join(FRAMES_DIR, "ch2-home-hub.png") });
    await smoothScroll(page, 380);
    await page.waitForTimeout(1200);

    // Chapter 3: Parametric 3D CAD Studio
    markChapter("Parametric 3D CAD Studio", "Chapter 3/6");
    await showCard(
      3, 6,
      "Parametric 3D CAD Studio",
      "Interactive Python build123d models and Three.js assembly viewer running locally on your workstation.",
      "Live parameter sliders · Multi-part STL & STEP export"
    );
    await page.goto(env.appUrls.cadStudio, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(2400);
    await page.screenshot({ path: path.join(FRAMES_DIR, "ch3-cad-studio.png") });
    await page.waitForTimeout(1400);

    // Chapter 4: Distributed Android Vision Lab
    markChapter("Distributed Android Vision", "Chapter 4/6");
    await showCard(
      4, 6,
      "Distributed Android Vision Lab",
      "Dispatches object detection, segmentation, depth estimation, and vision-language models across Android nodes.",
      "Node health scoring · Automatic non-infrastructure worker preference"
    );
    await page.goto(env.appUrls.visionLab, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(FRAMES_DIR, "ch4-vision-lab.png") });
    await smoothScroll(page, 320);
    await page.waitForTimeout(1100);

    // Chapter 5: Knowledge Graph, Paper Caster & ESP Flasher
    markChapter("Knowledge Graph & Hardware Tools", "Chapter 5/6");
    await showCard(
      5, 6,
      "Knowledge Graph & ESP32 Hardware Tools",
      "Inspect cross-app dependency impact, compose live e-paper dashboards, and flash ESP32 firmware straight from the cluster.",
      "Zero npm runtime dependencies · @pocket-cloud/sdk"
    );
    await page.goto(env.appUrls.knowledgeGraph, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(FRAMES_DIR, "ch5-knowledge-graph.png") });
    await page.goto(env.appUrls.paperCaster, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(FRAMES_DIR, "ch5-paper-caster.png") });
    await page.goto(env.appUrls.espFlasher, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1400);
    await page.screenshot({ path: path.join(FRAMES_DIR, "ch5-esp-flasher.png") });

    // Chapter 6: Isolated Remote Lockdown Gateway & QR 2FA
    markChapter("Isolated Remote Access & QR 2FA", "Chapter 6/6");
    await showCard(
      6, 6,
      "Remote Gateway — Streams Never Cross",
      "Each handle connects over a separate outbound tunnel to a fail-closed 127.0.0.1:8089 gateway with scrypt + TOTP QR 2FA.",
      "Host-only __Host- cookies · Host pinning (421) · Zero central passwords"
    );
    await page.goto(`${env.appUrls.gatewayBase}/_remote/login?next=${encodeURIComponent("/_remote/security")}`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(900);
    await page.fill("#passphrase", env.demoPassphrase);
    await page.waitForTimeout(450);
    await page.click("#submit-btn");
    await page.waitForURL("**/_remote/security", { timeout: 10000 });
    await page.waitForTimeout(900);
    await page.click("#gen-qr-btn");
    await page.waitForSelector("#qr-stage.show", { timeout: 5000 });
    await page.waitForTimeout(1800);
    await page.screenshot({ path: path.join(FRAMES_DIR, "ch6-remote-qr.png") });

    const videoObj = page.video();
    await context.close();
    recordedVideoPath = await videoObj.path();
  } finally {
    if (browser) await browser.close();
    await env.stopAll();
  }

  if (!recordedVideoPath || !fs.existsSync(recordedVideoPath)) {
    throw new Error("Playwright did not produce a video file");
  }

  const webmOut = path.join(OUT_DIR, "pocket-cloud-tour.webm");
  const mp4Out = path.join(OUT_DIR, "pocket-cloud-tour.mp4");

  // Re-encode clean trimmed WebM (VP8) via Playwright's bundled ffmpeg
  execFileSync(
    ffmpegBin,
    ["-y", "-ss", "0.15", "-i", recordedVideoPath, "-c:v", "libvpx", "-crf", "24", "-b:v", "1400k", "-deadline", "good", "-cpu-used", "2", "-an", webmOut],
    { stdio: "inherit" }
  );

  // Produce universal H.264 MP4 (+faststart) for Safari / iOS / mobile compatibility
  let mp4Ready = false;
  try {
    const encList = execFileSync(ffmpegBin, ["-hide_banner", "-encoders"], { encoding: "utf8" });
    if (encList.includes("libx264")) {
      execFileSync(
        ffmpegBin,
        ["-y", "-i", webmOut, "-c:v", "libx264", "-profile:v", "main", "-level:v", "4.0", "-pix_fmt", "yuv420p", "-crf", "23", "-movflags", "+faststart", "-an", mp4Out],
        { stdio: "inherit" }
      );
      mp4Ready = true;
    }
  } catch {}
  if (!mp4Ready) {
    try {
      execFileSync(
        "docker",
        [
          "run", "--rm", "-v", `${OUT_DIR}:/work`, "alpine:latest",
          "sh", "-c",
          "apk add --no-cache ffmpeg >/dev/null && ffmpeg -y -i /work/pocket-cloud-tour.webm -c:v libx264 -profile:v main -level:v 4.0 -pix_fmt yuv420p -crf 23 -movflags +faststart -an /work/pocket-cloud-tour.mp4",
        ],
        { stdio: "inherit" }
      );
      mp4Ready = true;
    } catch (err) {
      console.warn("[record-tour] Warning: could not encode MP4 fallback:", err.message);
    }
  }

  fs.writeFileSync(path.join(OUT_DIR, "chapters.json"), JSON.stringify({ chapters }, null, 2) + "\n");
  fs.rmSync(TMP_HOME, { recursive: true, force: true });

  console.log("=== Tour Recording Complete ===");
  console.log("WebM:", webmOut, fs.statSync(webmOut).size, "bytes");
  if (mp4Ready && fs.existsSync(mp4Out)) {
    console.log("MP4:", mp4Out, fs.statSync(mp4Out).size, "bytes");
  }
  console.log("Poster:", path.join(OUT_DIR, "tour-poster.png"));
  console.log("Chapters:", JSON.stringify(chapters));
}

main().catch((err) => {
  try { fs.rmSync(TMP_HOME, { recursive: true, force: true }); } catch {}
  console.error(err);
  process.exit(1);
});
