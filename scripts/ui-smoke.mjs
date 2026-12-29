#!/usr/bin/env node
"use strict";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    "@playwright/test",
    path.join(REPO_ROOT, "..", "Waymark", "node_modules", "playwright"),
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {}
  }
  throw new Error("Playwright not found (set PLAYWRIGHT_MODULE or install playwright)");
}

const APP_FACTORIES = [
  { name: "home-hub", exportName: "createHomeHubApp", basePath: "/home-hub" },
  { name: "mqtt-profiler", exportName: "createMqttProfilerApp", basePath: "/mqtt-profiler" },
  { name: "disc-caster", exportName: "createAppServer", basePath: "/disc-caster", isRawServer: true },
  { name: "knowledge-graph", exportName: "createKnowledgeGraphApp", basePath: "/knowledge-graph" },
  { name: "game-caster", exportName: "createGameCasterApp", basePath: "/game-caster" },
  { name: "cad-studio", exportName: "createCadStudioApp", basePath: "/cad-studio" },
  { name: "sound-caster", exportName: "createSoundCasterApp", basePath: "/sound-caster", extraOpts: { httpsPort: 0 } },
  { name: "vision-lab", exportName: "createVisionLabApp", basePath: "/vision-lab" },
  { name: "esp-flasher", exportName: "createEspFlasherApp", basePath: "/esp-flasher", extraOpts: { httpsPort: 0 } },
  { name: "media-caster", exportName: "createMediaCasterApp", basePath: "/media-caster" },
  { name: "paper-caster", exportName: "createPaperCasterApp", basePath: "/paper-caster", extraOpts: { disableScheduler: true } },
  { name: "even-caster", exportName: "createEvenCasterApp", basePath: "/even-caster" },
  { name: "site-pulse", exportName: "createSitePulseApp", basePath: "/site-pulse" },
  { name: "riddles-diary", exportName: "createRiddlesDiaryApp", basePath: "/riddles-diary" },
  { name: "pocket-call", exportName: "createPocketCallApp", basePath: "/pocket-call" },
  { name: "work-timeline", exportName: "createWorkTimelineApp", basePath: "/work-timeline" },
  { name: "video-studio", exportName: "createVideoStudioApp", basePath: "/video-studio" },
  { name: "christmas-caster", exportName: "createChristmasCasterApp", basePath: "/christmas-caster", extraOpts: { disableIntegrations: true } },
  { name: "remote-caster", exportName: "createRemoteCasterApp", basePath: "/remote-caster", extraOpts: { disableMqtt: true, disableNetwork: true } },
  { name: "agent-studio", exportName: "createAgentStudioApp", basePath: "/agent-studio", extraOpts: { disableScheduler: true, disableNetwork: true } },
  { name: "game-studio", exportName: "createGameStudioApp", basePath: "/game-studio" },
  { name: "blink-breaker", exportName: "createBlinkBreakerApp", basePath: "/blink-breaker" },
  { name: "chrono-spark", exportName: "createChronoSparkApp", basePath: "/chrono-spark" },
  { name: "qa-recon", exportName: "createQaReconApp", basePath: "/qa-recon" },
];

async function bootApp(spec, tmpDir) {
  const mod = require(path.join(REPO_ROOT, "apps", spec.name, "server.js"));
  const factory = mod[spec.exportName];
  if (typeof factory !== "function") {
    throw new Error(`Missing factory ${spec.exportName} in apps/${spec.name}/server.js`);
  }
  if (spec.isRawServer) {
    const server = factory({ port: 0, disableMqtt: true, dataDir: tmpDir });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;
    return {
      url: `http://127.0.0.1:${port}${spec.basePath}/`,
      stop: () => new Promise((r) => server.close(r)),
    };
  }
  const app = factory({
    port: 0,
    disableMqtt: true,
    dataDir: tmpDir,
    configPath: path.join(tmpDir, "config.json"),
    ...(spec.extraOpts || {}),
  });
  const info = await app.start();
  const bp = info.basePath || spec.basePath;
  return {
    url: `http://127.0.0.1:${info.port}${bp}/`,
    stop: () => app.stop(),
  };
}

async function smokeOneApp(browser, spec) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `pc-smoke-${spec.name}-`));
  const booted = await bootApp(spec, tmpDir);
  const viewports = [
    { name: "desktop", width: 1280, height: 800 },
    { name: "mobile", width: 390, height: 844 },
  ];
  try {
    for (const vp of viewports) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await context.newPage();
      const pageErrors = [];
      const badAssets = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("response", (res) => {
        const u = res.url();
        const st = res.status();
        if (!u.includes("/api/") && st >= 400) {
          badAssets.push(`${st} ${u}`);
        }
      });

      await page.goto(booted.url, { waitUntil: "domcontentloaded", timeout: 15000 });
      await page.waitForTimeout(350);

      const check = await page.evaluate(() => {
        const rootStyle = getComputedStyle(document.documentElement);
        const h1 = document.querySelector("h1");
        const hasMotionLink = Boolean(document.querySelector('link[href*="shared-ui/motion.css"]'));
        return {
          title: document.title,
          pcBg: rootStyle.getPropertyValue("--pc-bg").trim().toLowerCase(),
          pcEaseEnter: rootStyle.getPropertyValue("--pc-ease-enter").trim(),
          hasMotionLink,
          hasH1: Boolean(h1),
          bodyLen: (document.body && document.body.innerText || "").trim().length,
        };
      });

      await page.emulateMedia({ reducedMotion: "reduce" });
      const reducedCheck = await page.evaluate(() => {
        const rootStyle = getComputedStyle(document.documentElement);
        return {
          motionScale: rootStyle.getPropertyValue("--pc-motion-scale").trim(),
          durBase: rootStyle.getPropertyValue("--pc-dur-base").trim(),
        };
      });

      await context.close();

      if (pageErrors.length) {
        throw new Error(`${spec.name} (${vp.name}) uncaught pageerror: ${pageErrors.join("; ")}`);
      }
      if (badAssets.length) {
        throw new Error(`${spec.name} (${vp.name}) failed static assets: ${badAssets.join("; ")}`);
      }
      if (check.pcBg !== "#050811") {
        throw new Error(`${spec.name} (${vp.name}) expected --pc-bg=#050811, got '${check.pcBg}'`);
      }
      if (!check.hasMotionLink || !check.pcEaseEnter) {
        throw new Error(`${spec.name} (${vp.name}) missing shared-ui/motion.css link or --pc-ease-enter token`);
      }
      if (reducedCheck.motionScale !== "0" || reducedCheck.durBase !== "1ms") {
        throw new Error(`${spec.name} (${vp.name}) reduced-motion failed: scale=${reducedCheck.motionScale}, dur=${reducedCheck.durBase}`);
      }
      if (!check.hasH1) {
        throw new Error(`${spec.name} (${vp.name}) missing <h1>`);
      }
    }
    return { name: spec.name, ok: true };
  } finally {
    await booted.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function findBrowserExecutable() {
  const candidates = [process.env.PLAYWRIGHT_EXECUTABLE_PATH].filter(Boolean);
  const cacheDir = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(cacheDir)) {
    const entries = fs.readdirSync(cacheDir).sort().reverse();
    for (const d of entries) {
      if (d.startsWith("chromium_headless_shell-")) {
        candidates.push(path.join(cacheDir, d, "chrome-linux", "headless_shell"));
        candidates.push(path.join(cacheDir, d, "chrome-headless-shell-linux64", "chrome-headless-shell"));
      } else if (d.startsWith("chromium-")) {
        candidates.push(path.join(cacheDir, d, "chrome-linux", "chrome"));
        candidates.push(path.join(cacheDir, d, "chrome-linux64", "chrome"));
      }
    }
  }
  candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium-browser", "/usr/bin/chromium");
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

async function launchChromium(pw) {
  const exe = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  if (exe) return pw.chromium.launch({ headless: true, executablePath: exe });
  try {
    return await pw.chromium.launch({ headless: true });
  } catch (err) {
    const fallback = findBrowserExecutable();
    if (!fallback) throw err;
    return pw.chromium.launch({ headless: true, executablePath: fallback });
  }
}

async function main() {
  const filterIdx = process.argv.indexOf("--filter");
  const filter = filterIdx >= 0 && process.argv[filterIdx + 1] ? process.argv[filterIdx + 1].toLowerCase() : "";
  const installed = APP_FACTORIES.filter((a) => fs.existsSync(path.join(REPO_ROOT, "apps", a.name, "server.js")));
  const targets = filter ? installed.filter((a) => a.name.includes(filter)) : installed;
  if (targets.length === 0) {
    console.log("No local companion apps installed under apps/*/server.js; skipping Playwright UI smoke.");
    return;
  }

  const pw = loadPlaywright();
  const browser = await launchChromium(pw);
  let failed = 0;
  try {
    for (const spec of targets) {
      const t0 = Date.now();
      try {
        await smokeOneApp(browser, spec);
        console.log(`  [PASS] ${String(Date.now() - t0).padStart(5)}ms  ${spec.name} (desktop + mobile)`);
      } catch (err) {
        failed += 1;
        console.error(`  [FAIL] ${String(Date.now() - t0).padStart(5)}ms  ${spec.name}: ${err.message}`);
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\nPlaywright UI Smoke Summary: ${targets.length - failed}/${targets.length} apps passed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
