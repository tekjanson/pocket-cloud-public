"use strict";

const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { execFile, execFileSync, spawn } = require("child_process");
const { REPO_ROOT, resolveSshTarget, runSshCommand, nodeRequest, isUserEndpoint } = require("./cluster");
const { getFleetStatus } = require("./ops");

const DEFAULT_WAYMARK_REPO = process.env.WAYMARK_REPO || path.resolve(REPO_ROOT, "..", "Waymark");
const REMOTE_WORK_DIR = "~/waymark-e2e-worker";
const ANDROID_PORT = 3099;
const DEFAULT_CHROMIUM_BIN = "/data/data/com.termux/files/usr/bin/chromium-browser";
const SINGLETON_SERVICES = ["node-red", "mosquitto", "zigbee2mqtt"];
const DURATION_CACHE_PATH = path.join(REPO_ROOT, ".cache", "e2e-durations.json");

function detectSingletonServices(nodeStatus) {
  if (!nodeStatus || !Array.isArray(nodeStatus.services)) return [];
  const active = [];
  for (const svc of nodeStatus.services) {
    if (svc && svc.state === "run" && SINGLETON_SERVICES.includes(svc.name)) {
      active.push(svc.name);
    }
  }
  return active;
}

function computeSafeNodeConcurrency(entry, opts = {}) {
  const maxTempC = opts.maxTempC ?? 43;
  const minRamSingletonMB = opts.minRamSingletonMB ?? 1200;
  const minRamNonSingletonMB = opts.minRamNonSingletonMB ?? 900;
  const maxAndroidWorkers = opts.maxAndroidWorkers ?? 2;

  if (!entry || !entry.online || !entry.status) {
    return {
      eligible: false,
      workers: 0,
      singletons: [],
      availMB: 0,
      tempC: null,
      skipReason: "offline",
    };
  }

  const s = entry.status;
  const singletons = detectSingletonServices(s);
  const availMB = Number((s.mem && s.mem.availableMB) || 0);
  const tempC = s.battery && typeof s.battery.temperature === "number" ? s.battery.temperature : null;

  if (maxAndroidWorkers <= 0) {
    return {
      eligible: false,
      workers: 0,
      singletons,
      availMB,
      tempC,
      skipReason: "workers_disabled",
    };
  }

  if (tempC !== null && tempC >= maxTempC) {
    return {
      eligible: false,
      workers: 0,
      singletons,
      availMB,
      tempC,
      skipReason: `thermal (${tempC}C >= ${maxTempC}C)`,
    };
  }

  const minRam = singletons.length ? minRamSingletonMB : minRamNonSingletonMB;
  if (availMB < minRam) {
    return {
      eligible: false,
      workers: 0,
      singletons,
      availMB,
      tempC,
      skipReason: `low_ram (${availMB}MB < ${minRam}MB)`,
    };
  }

  const workers = singletons.length
    ? (availMB >= 2400 ? Math.min(2, maxAndroidWorkers) : 1)
    : (availMB >= 2000 ? Math.min(2, maxAndroidWorkers) : 1);

  return {
    eligible: workers > 0,
    workers,
    singletons,
    availMB,
    tempC,
    skipReason: null,
  };
}

function toPosix(filePath) {
  return String(filePath).split(path.sep).join("/");
}

function classifySpecs(repoPath, specList = null, durationCache = {}, { e2eOnly = false } = {}) {
  const e2eDir = path.join(repoPath, "tests", "e2e");
  let relPaths;

  if (Array.isArray(specList) && specList.length > 0) {
    relPaths = specList.map((p) => {
      const abs = path.isAbsolute(p) ? p : path.resolve(repoPath, p);
      return toPosix(path.relative(repoPath, abs));
    });
  } else {
    relPaths = fs.readdirSync(e2eDir)
      .filter((name) => name.endsWith(".spec.js") && name !== "design-audit.spec.js")
      .map((name) => `tests/e2e/${name}`);
  }

  if (e2eOnly) {
    relPaths = relPaths.filter((rel) => !path.posix.basename(rel).startsWith("unit-"));
  }

  const seen = new Set();
  const classified = [];

  for (const rel of relPaths) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    const abs = path.join(repoPath, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Spec file not found: ${rel}`);
    }
    const src = fs.readFileSync(abs, "utf8");
    const testCount = (src.match(/\btest\s*\(/g) || []).length;
    const requiresPort3000 = /page\.goto\s*\(\s*['"`]http:\/\/localhost:3000/.test(src);
    const cachedSec = durationCache && Number(durationCache[rel]);
    const weight = Number.isFinite(cachedSec) && cachedSec > 0 ? cachedSec : Math.max(1, testCount);

    classified.push({
      path: rel,
      testCount,
      requiresPort3000,
      weight,
    });
  }

  classified.sort((a, b) => {
    if (b.weight !== a.weight) return b.weight - a.weight;
    return a.path.localeCompare(b.path);
  });

  return classified;
}

function createWorkQueue(classifiedSpecs, { hasPort3000Node = true } = {}) {
  const port3000Queue = [];
  const generalQueue = [];
  const skippedSpecs = [];
  const attempts = new Map();
  const maxAttempts = 2;

  for (const spec of classifiedSpecs) {
    if (spec.requiresPort3000) {
      if (hasPort3000Node) port3000Queue.push(spec);
      else skippedSpecs.push(spec);
    } else {
      generalQueue.push(spec);
    }
  }

  return {
    remainingCount() {
      return port3000Queue.length + generalQueue.length;
    },
    getSkippedSpecs() {
      return skippedSpecs.slice();
    },
    pullBatch({ canServePort3000 = false, batchSize = 2, activeWorkers = 1, preferLightest = false } = {}) {
      if (canServePort3000 && port3000Queue.length > 0) {
        return port3000Queue.splice(0, Math.min(batchSize, port3000Queue.length));
      }
      if (generalQueue.length === 0) return [];
      const tailThreshold = Math.max(4, activeWorkers * 2);
      const count = generalQueue.length <= tailThreshold
        ? 1
        : Math.min(batchSize, generalQueue.length);
      if (preferLightest) {
        return generalQueue.splice(generalQueue.length - count, count);
      }
      return generalQueue.splice(0, count);
    },
    requeue(specs) {
      const requeued = [];
      const exhausted = [];
      for (let i = specs.length - 1; i >= 0; i--) {
        const spec = specs[i];
        const nextAttempt = (attempts.get(spec.path) || 1) + 1;
        attempts.set(spec.path, nextAttempt);
        if (nextAttempt <= maxAttempts) {
          if (spec.requiresPort3000) port3000Queue.unshift(spec);
          else generalQueue.unshift(spec);
          requeued.unshift(spec);
        } else {
          exhausted.unshift(spec);
        }
      }
      return { requeued, exhausted };
    },
  };
}

function renderAndroidPlaywrightConfig({ port = ANDROID_PORT, executablePath = DEFAULT_CHROMIUM_BIN } = {}) {
  const safePort = parseInt(port, 10) || ANDROID_PORT;
  const safeExec = JSON.stringify(executablePath || DEFAULT_CHROMIUM_BIN);
  return `const base = require("./playwright.config.js");

const port = parseInt(process.env.PORT || "${safePort}", 10);

module.exports = {
  ...base,
  workers: parseInt(process.env.PW_WORKERS || "2", 10),
  use: {
    ...base.use,
    channel: undefined,
    headless: true,
    baseURL: \`http://localhost:\${port}\`,
    launchOptions: {
      executablePath: process.env.PW_EXECUTABLE_PATH || ${safeExec},
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-software-rasterizer",
      ],
    },
  },
  webServer: {
    ...base.webServer,
    port,
    reuseExistingServer: false,
    env: {
      ...process.env,
      PORT: String(port),
      WAYMARK_LOCAL: "true",
    },
  },
};
`;
}

function probePortFree(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, host);
  });
}

function runSshBuffer(sshInfo, remoteScript, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const args = [
      "-p",
      String(sshInfo.port),
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      "-o",
      "StrictHostKeyChecking=accept-new",
      sshInfo.target,
      remoteScript,
    ];
    execFile(
      "ssh",
      args,
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: "buffer" },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          exitCode: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
          stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || ""),
          stderr: stderr ? stderr.toString("utf8") : "",
        });
      }
    );
  });
}

function execAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 20 * 1024 * 1024, encoding: "utf8", ...opts }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        exitCode: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
        stdout: stdout || "",
        stderr: stderr || "",
      });
    });
  });
}

function loadDurationCache() {
  try {
    if (!fs.existsSync(DURATION_CACHE_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(DURATION_CACHE_PATH, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveDurationCache(cache) {
  try {
    fs.mkdirSync(path.dirname(DURATION_CACHE_PATH), { recursive: true });
    fs.writeFileSync(DURATION_CACHE_PATH, JSON.stringify(cache, null, 2) + "\n");
  } catch {
    // Non-fatal cache write failure
  }
}

function parseChangedSpecs(repoPath) {
  const out = execFileSync(process.execPath, ["scripts/run-fast-tests.js", "--list"], {
    cwd: repoPath,
    env: { ...process.env, WAYMARK_LOCAL: "true" },
    encoding: "utf8",
  });
  const specs = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^\s*-\s+(tests\/e2e\/[^\s]+\.spec\.js)$/);
    if (m) specs.push(m[1]);
  }
  return specs;
}

async function checkAndroidChromium(node) {
  try {
    const ssh = await resolveSshTarget(node);
    const res = await runSshCommand(
      ssh,
      'BIN=$(command -v chromium-browser || command -v chromium || true); VER=""; if [ -n "$BIN" ]; then VER=$("$BIN" --version 2>/dev/null | head -n 1); fi; OK=0; [ -f ~/.waymark-e2e-chromium-ok ] && OK=1; echo "BIN=$BIN"; echo "OK=$OK"; echo "VER=$VER"',
      null,
      15000
    );
    if (!res.ok) return { ready: false, executablePath: null, version: null, error: res.stderr || "ssh_failed" };
    const binMatch = res.stdout.match(/^BIN=(.*)$/m);
    const okMatch = res.stdout.match(/^OK=(.*)$/m);
    const verMatch = res.stdout.match(/^VER=(.*)$/m);
    const executablePath = binMatch ? binMatch[1].trim() : "";
    const markerOk = okMatch && okMatch[1].trim() === "1";
    const version = verMatch ? verMatch[1].trim() : "";
    return {
      ready: Boolean(executablePath && markerOk),
      hasBinary: Boolean(executablePath),
      markerOk,
      executablePath: executablePath || null,
      version: version || null,
      ssh,
    };
  } catch (err) {
    return { ready: false, executablePath: null, version: null, error: err.message };
  }
}

async function provisionSingleAndroidNode(node, { force = false } = {}) {
  const ssh = await resolveSshTarget(node);
  const script = [
    "set -e",
    "rm -rf ~/waymark-e2e-pilot",
    `FORCE=${force ? "1" : "0"}`,
    'BIN=$(command -v chromium-browser || command -v chromium || true)',
    'SKIP_INSTALL=0',
    'if [ "$FORCE" = "0" ] && [ -n "$BIN" ]; then',
    '  if timeout 25 "$BIN" --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --dump-dom about:blank 2>/dev/null | grep -q "<html>"; then',
    '    SKIP_INSTALL=1',
    "  fi",
    "fi",
    'if [ "$SKIP_INSTALL" = "0" ]; then',
    '  DEBIAN_FRONTEND=noninteractive apt-get update -y >/dev/null',
    '  DEBIAN_FRONTEND=noninteractive apt-get install -y -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold" x11-repo tur-repo >/dev/null',
    '  DEBIAN_FRONTEND=noninteractive apt-get update -y >/dev/null',
    '  DEBIAN_FRONTEND=noninteractive apt-get install -y -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold" chromium >/dev/null',
    '  BIN=$(command -v chromium-browser || command -v chromium)',
    '  timeout 25 "$BIN" --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --dump-dom about:blank 2>/dev/null | grep -q "<html>"',
    "fi",
    'date -Iseconds > ~/.waymark-e2e-chromium-ok',
    'VER=$("$BIN" --version 2>/dev/null | head -n 1)',
    'echo "RESULT_BIN=$BIN"',
    'echo "RESULT_SKIP=$SKIP_INSTALL"',
    'echo "RESULT_VER=$VER"',
  ].join("\n");

  const res = await runSshCommand(ssh, script, null, 300000);
  if (!res.ok) {
    return {
      nodeId: node.id,
      ok: false,
      skippedInstall: false,
      executablePath: null,
      version: null,
      error: (res.stderr || res.stdout || "Provision failed").trim().slice(-500),
    };
  }
  const binMatch = res.stdout.match(/^RESULT_BIN=(.*)$/m);
  const skipMatch = res.stdout.match(/^RESULT_SKIP=(.*)$/m);
  const verMatch = res.stdout.match(/^RESULT_VER=(.*)$/m);
  return {
    nodeId: node.id,
    ok: true,
    skippedInstall: Boolean(skipMatch && skipMatch[1].trim() === "1"),
    executablePath: binMatch ? binMatch[1].trim() : DEFAULT_CHROMIUM_BIN,
    version: verMatch ? verMatch[1].trim() : "",
  };
}

async function provisionAndroidE2eNodes({ nodes = null, force = false } = {}) {
  const fleet = await getFleetStatus();
  const filterSet = Array.isArray(nodes) && nodes.length ? new Set(nodes) : null;
  const targets = fleet.nodes.filter((n) => {
    const plat = (n.status && n.status.platform) || n.inventory.platform || "android";
    if (plat !== "android") return false;
    if (filterSet && !filterSet.has(n.nodeId)) return false;
    return true;
  });

  const results = await Promise.all(
    targets.map(async (entry) => {
      if (!entry.online) {
        return { nodeId: entry.nodeId, ok: false, skippedInstall: false, error: "offline" };
      }
      return provisionSingleAndroidNode(entry.inventory, { force });
    })
  );

  const ready = results.filter((r) => r.ok).length;
  return {
    ok: ready > 0 && ready === results.length,
    total: results.length,
    ready,
    failed: results.length - ready,
    results,
  };
}

async function getE2ePoolStatus(opts = {}) {
  const fleet = await getFleetStatus();
  const filterSet = Array.isArray(opts.nodes) && opts.nodes.length ? new Set(opts.nodes) : null;
  const cpuCores = os.cpus().length;
  const defaultLocalWorkers = Math.min(7, Math.max(2, Math.floor(cpuCores / 2)));
  const requestedLocalWorkers = opts.localWorkers != null ? opts.localWorkers : defaultLocalWorkers;
  const port3000Free = await probePortFree(3000);
  const includeLocal = !opts.phonesOnly;

  const local = {
    nodeId: os.hostname() || "workstation-1",
    enabled: includeLocal && requestedLocalWorkers > 0,
    cores: cpuCores,
    workers: includeLocal ? requestedLocalWorkers : 0,
    port3000Free,
    port: port3000Free ? 3000 : 3098,
  };

  const androidEntries = fleet.nodes.filter((n) => {
    const plat = (n.status && n.status.platform) || n.inventory.platform || "android";
    if (plat !== "android") return false;
    if (filterSet) return filterSet.has(n.nodeId);
    if (isUserEndpoint(n.inventory || n.status || n)) return false;
    return true;
  });

  const androidNodes = await Promise.all(
    androidEntries.map(async (entry) => {
      const safety = computeSafeNodeConcurrency(entry, {
        maxTempC: opts.maxTempC,
        minRamSingletonMB: opts.minRamMB != null ? opts.minRamMB : undefined,
        minRamNonSingletonMB: opts.minRamMB != null ? opts.minRamMB : undefined,
        maxAndroidWorkers: opts.workers,
      });
      const chrom = entry.online ? await checkAndroidChromium(entry.inventory) : { ready: false };
      const ready = Boolean(safety.eligible && chrom.ready);
      const skipReason = safety.skipReason || (!chrom.ready ? "chromium_not_provisioned" : null);
      return {
        nodeId: entry.nodeId,
        online: entry.online,
        ready,
        workers: ready ? safety.workers : 0,
        singletons: safety.singletons,
        availMB: safety.availMB,
        tempC: safety.tempC,
        executablePath: chrom.executablePath || null,
        chromiumVersion: chrom.version || null,
        skipReason,
        inventory: entry.inventory,
        ssh: chrom.ssh || null,
      };
    })
  );

  const readyNodes = androidNodes.filter((n) => n.ready);
  const totalWorkers = (local.enabled ? local.workers : 0) + readyNodes.reduce((sum, n) => sum + n.workers, 0);

  return {
    local,
    androidNodes,
    readyNodes,
    totalWorkers,
  };
}

function streamRepoTarToPhone(repoPath, sshInfo) {
  return new Promise((resolve) => {
    const tarArgs = [
      "-C",
      repoPath,
      "--exclude=.git",
      "--exclude=node_modules",
      "--exclude=build",
      "--exclude=android",
      "--exclude=playwright-report",
      "--exclude=agent-logs",
      "--exclude=generated",
      "--exclude=*.apk",
      "--exclude=.server.pid",
      "-czf",
      "-",
      ".",
    ];
    const sshArgs = [
      "-p",
      String(sshInfo.port),
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      "-o",
      "StrictHostKeyChecking=accept-new",
      sshInfo.target,
      `mkdir -p ${REMOTE_WORK_DIR} && tar -C ${REMOTE_WORK_DIR} -xzf -`,
    ];

    const tarProc = spawn("tar", tarArgs, { stdio: ["ignore", "pipe", "pipe"] });
    const sshProc = spawn("ssh", sshArgs, { stdio: ["pipe", "pipe", "pipe"] });
    let errText = "";

    tarProc.stdout.pipe(sshProc.stdin);
    tarProc.stderr.on("data", (d) => { errText += d.toString("utf8"); });
    sshProc.stderr.on("data", (d) => { errText += d.toString("utf8"); });

    let sshDone = false;
    sshProc.on("close", (code) => {
      sshDone = true;
      resolve({ ok: code === 0, error: errText.trim() });
    });
    tarProc.on("error", (err) => {
      if (!sshDone) sshProc.kill();
      resolve({ ok: false, error: err.message });
    });
    sshProc.on("error", (err) => {
      resolve({ ok: false, error: err.message });
    });
  });
}

async function syncWaymarkToPhone(repoPath, phone, lockHash) {
  const ssh = phone.ssh || await resolveSshTarget(phone.inventory);
  const tarRes = await streamRepoTarToPhone(repoPath, ssh);
  if (!tarRes.ok) {
    return { ok: false, error: `tar sync failed: ${tarRes.error}` };
  }

  const configContent = renderAndroidPlaywrightConfig({
    port: ANDROID_PORT,
    executablePath: phone.executablePath || DEFAULT_CHROMIUM_BIN,
  });

  const setupScript = [
    "set -e",
    `cd ${REMOTE_WORK_DIR}`,
    "mkdir -p build",
    "cat > tests/playwright.android.config.js << '__PW_ANDROID_CFG__'",
    configContent.trimEnd(),
    "__PW_ANDROID_CFG__",
    `LOCK_HASH="${lockHash}"`,
    'CUR_HASH=""',
    '[ -f .lockhash ] && CUR_HASH=$(cat .lockhash 2>/dev/null || true)',
    'if [ ! -d node_modules/@playwright/test ] || [ "$CUR_HASH" != "$LOCK_HASH" ]; then',
    "  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 PLAYWRIGHT_BROWSERS_PATH=0 npm ci --no-audit --no-fund >/dev/null",
    '  printf "%s" "$LOCK_HASH" > .lockhash',
    "fi",
  ].join("\n");

  const setupRes = await runSshCommand(ssh, setupScript, null, 180000);
  if (!setupRes.ok) {
    return { ok: false, error: (setupRes.stderr || setupRes.stdout || "remote npm ci failed").trim().slice(-400) };
  }
  return { ok: true, ssh };
}

function shellEscape(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

function formatDuration(sec) {
  return sec >= 60 ? `${(sec / 60).toFixed(1)}m` : `${sec.toFixed(1)}s`;
}

async function runDistributedE2e(opts = {}) {
  const repoPath = path.resolve(opts.repoPath || DEFAULT_WAYMARK_REPO);
  if (!fs.existsSync(path.join(repoPath, "package.json"))) {
    throw new Error(`Waymark repo not found at ${repoPath}`);
  }

  const log = opts.json ? () => {} : (msg) => console.log(msg);
  const durationCache = loadDurationCache();

  let requestedSpecs = Array.isArray(opts.specs) && opts.specs.length ? opts.specs : null;
  if (!requestedSpecs && opts.changed) {
    requestedSpecs = parseChangedSpecs(repoPath);
    if (!requestedSpecs.length) {
      return {
        ok: true,
        exitCode: 0,
        wallSec: 0,
        totalSpecs: 0,
        skippedSpecs: [],
        nodes: [],
        reportDir: null,
        message: "No impacted Playwright specs inferred for changed files.",
      };
    }
  }

  const classified = classifySpecs(repoPath, requestedSpecs, durationCache, { e2eOnly: Boolean(opts.e2eOnly) });
  const pool = await getE2ePoolStatus(opts);
  const canServePort3000 = Boolean(pool.local.enabled && pool.local.port3000Free);
  const queue = createWorkQueue(classified, { hasPort3000Node: canServePort3000 });
  const skippedSpecs = queue.getSkippedSpecs().map((s) => s.path);

  if (skippedSpecs.length > 0) {
    log(`Warning: skipping ${skippedSpecs.length} localhost:3000-pinned spec(s) because local port 3000 is not available: ${skippedSpecs.join(", ")}`);
  }

  if (queue.remainingCount() === 0) {
    return {
      ok: skippedSpecs.length === 0,
      exitCode: skippedSpecs.length === 0 ? 0 : 1,
      wallSec: 0,
      totalSpecs: 0,
      skippedSpecs,
      nodes: [],
      reportDir: null,
      message: "No runnable specs selected.",
    };
  }

  if (pool.totalWorkers === 0) {
    throw new Error("No eligible E2E workers available. Run `clusterctl e2e setup` or check node status.");
  }

  const tStart = Date.now();
  const lockPath = path.join(repoPath, "package-lock.json");
  const lockHash = fs.existsSync(lockPath)
    ? crypto.createHash("sha256").update(fs.readFileSync(lockPath)).digest("hex")
    : "no-lock";

  const generalCount = classified.filter((s) => !s.requiresPort3000).length;
  const maxPhonesNeeded = pool.local.enabled ? Math.max(0, generalCount - 1) : generalCount;
  const targetPhones = pool.readyNodes.slice(0, maxPhonesNeeded);

  const syncedPhones = [];
  if (targetPhones.length > 0) {
    log(`Syncing Waymark tree to ${targetPhones.length} Android phone(s)...`);
    await Promise.all(
      targetPhones.map(async (phone) => {
        const res = await syncWaymarkToPhone(repoPath, phone, lockHash);
        if (res.ok) {
          syncedPhones.push({ ...phone, ssh: res.ssh });
        } else {
          log(`Warning: dropping ${phone.nodeId} after sync failure: ${res.error}`);
        }
      })
    );
  }

  const activeWorkerTotal = (pool.local.enabled ? pool.local.workers : 0)
    + syncedPhones.reduce((sum, p) => sum + p.workers, 0);

  if (activeWorkerTotal === 0) {
    throw new Error("All workers failed preflight/sync; cannot run tests.");
  }

  log(`Running ${queue.remainingCount()} spec(s) across ${(pool.local.enabled ? 1 : 0) + syncedPhones.length} node(s) (${activeWorkerTotal} parallel workers)...`);

  const tmpRunDir = fs.mkdtempSync(path.join(os.tmpdir(), "waymark-e2e-"));
  const blobsDir = path.join(tmpRunDir, "blobs");
  fs.mkdirSync(blobsDir, { recursive: true });

  const nodeStats = [];
  let hadTestFailure = false;
  let hadInfraFailure = false;

  try {
    const runners = [];

    if (pool.local.enabled) {
      const localStat = {
        nodeId: pool.local.nodeId,
        platform: "linux",
        workers: pool.local.workers,
        batches: 0,
        specsRun: 0,
        failedBatches: 0,
        elapsedMs: 0,
        peakTempC: null,
        status: "completed",
      };
      nodeStats.push(localStat);

      runners.push((async () => {
        let seq = 0;
        while (true) {
          const batch = queue.pullBatch({
            canServePort3000: pool.local.port3000Free,
            batchSize: 4,
            activeWorkers: activeWorkerTotal,
          });
          if (!batch.length) break;

          seq += 1;
          const blobFile = path.join(blobsDir, `local-b${seq}.zip`);
          const outDir = path.join(tmpRunDir, `results-local-b${seq}`);
          const pwArgs = [
            "playwright",
            "test",
            "--config",
            "tests/playwright.config.js",
            "--reporter=blob",
            `--workers=${pool.local.workers}`,
            `--output=${outDir}`,
          ];
          if (opts.grep) pwArgs.push("--grep", opts.grep);
          for (const s of batch) pwArgs.push(s.path);

          const bt0 = Date.now();
          const res = await execAsync("npx", pwArgs, {
            cwd: repoPath,
            env: {
              ...process.env,
              WAYMARK_LOCAL: "true",
              PORT: String(pool.local.port),
              PLAYWRIGHT_BLOB_OUTPUT_FILE: blobFile,
            },
            timeout: 600000,
          });
          const elapsedMs = Date.now() - bt0;

          const validBlob = fs.existsSync(blobFile) && fs.statSync(blobFile).size > 100;
          if (!validBlob) {
            const rq = queue.requeue(batch);
            log(`[${localStat.nodeId}] b${seq} infra failure (no blob); requeued=${rq.requeued.length}, exhausted=${rq.exhausted.length}`);
            if (rq.exhausted.length) hadInfraFailure = true;
            localStat.status = "retired_infra";
            break;
          }

          localStat.batches += 1;
          localStat.specsRun += batch.length;
          localStat.elapsedMs += elapsedMs;
          if (!res.ok) {
            localStat.failedBatches += 1;
            hadTestFailure = true;
          }
          const perSpecSec = elapsedMs / 1000 / batch.length;
          for (const s of batch) durationCache[s.path] = Number(perSpecSec.toFixed(2));

          log(`[${localStat.nodeId}] b${seq} ${res.ok ? "PASS" : "FAIL"} (${batch.length} spec(s), ${formatDuration(elapsedMs / 1000)}, rem=${queue.remainingCount()})`);
        }
      })());
    }

    for (const phone of syncedPhones) {
      const phoneStat = {
        nodeId: phone.nodeId,
        platform: "android",
        workers: phone.workers,
        batches: 0,
        specsRun: 0,
        failedBatches: 0,
        elapsedMs: 0,
        peakTempC: phone.tempC,
        status: "completed",
      };
      nodeStats.push(phoneStat);

      runners.push((async () => {
        let seq = 0;
        while (true) {
          // Pre-batch live thermal & RAM safety guard
          try {
            const st = await nodeRequest(phone.inventory, "GET", "/api/status", null, { timeoutMs: 4000 });
            const guard = computeSafeNodeConcurrency(
              { online: st.ok, status: st.data },
              {
                maxTempC: opts.maxTempC,
                minRamSingletonMB: opts.minRamMB != null ? opts.minRamMB : undefined,
                minRamNonSingletonMB: opts.minRamMB != null ? opts.minRamMB : undefined,
                maxAndroidWorkers: opts.workers,
              }
            );
            if (guard.tempC !== null) {
              phoneStat.peakTempC = phoneStat.peakTempC === null ? guard.tempC : Math.max(phoneStat.peakTempC, guard.tempC);
            }
            if (!guard.eligible) {
              log(`[${phone.nodeId}] health guard triggered (${guard.skipReason}); cooling 15s...`);
              await new Promise((r) => setTimeout(r, 15000));
              const st2 = await nodeRequest(phone.inventory, "GET", "/api/status", null, { timeoutMs: 4000 });
              const guard2 = computeSafeNodeConcurrency(
                { online: st2.ok, status: st2.data },
                {
                  maxTempC: opts.maxTempC,
                  minRamSingletonMB: opts.minRamMB != null ? opts.minRamMB : undefined,
                  minRamNonSingletonMB: opts.minRamMB != null ? opts.minRamMB : undefined,
                  maxAndroidWorkers: opts.workers,
                }
              );
              if (!guard2.eligible) {
                log(`[${phone.nodeId}] retiring early (${guard2.skipReason})`);
                phoneStat.status = `retired_${guard2.skipReason.split(" ")[0]}`;
                break;
              }
            }
          } catch {
            // If status poll briefly fails, continue and let SSH decide
          }

          const batch = queue.pullBatch({
            canServePort3000: false,
            batchSize: 2,
            activeWorkers: activeWorkerTotal,
            preferLightest: phone.workers === 1,
          });
          if (!batch.length) break;

          seq += 1;
          const remoteBlobRel = `build/blob-b${seq}.zip`;
          const localBlobFile = path.join(blobsDir, `${phone.nodeId}-b${seq}.zip`);
          const specArgs = batch.map((s) => shellEscape(s.path)).join(" ");
          const grepArg = opts.grep ? `--grep ${shellEscape(opts.grep)} ` : "";

          const remoteCmd = [
            `cd ${REMOTE_WORK_DIR}`,
            `rm -f ${remoteBlobRel}`,
            `PLAYWRIGHT_BROWSERS_PATH=0 WAYMARK_LOCAL=true PORT=${ANDROID_PORT} PW_WORKERS=${phone.workers} PW_EXECUTABLE_PATH=${shellEscape(phone.executablePath || DEFAULT_CHROMIUM_BIN)} PLAYWRIGHT_BLOB_OUTPUT_FILE=${remoteBlobRel} npx playwright test --config tests/playwright.android.config.js --reporter=blob ${grepArg}${specArgs}`,
          ].join(" && ");

          const bt0 = Date.now();
          const res = await runSshCommand(phone.ssh, remoteCmd, null, 600000);
          const elapsedMs = Date.now() - bt0;

          const pullRes = await runSshBuffer(phone.ssh, `cat ${REMOTE_WORK_DIR}/${remoteBlobRel} 2>/dev/null`, 60000);
          if (pullRes.ok && pullRes.stdout.length > 100) {
            fs.writeFileSync(localBlobFile, pullRes.stdout);
          }

          const validBlob = fs.existsSync(localBlobFile) && fs.statSync(localBlobFile).size > 100;
          if (!validBlob) {
            const rq = queue.requeue(batch);
            log(`[${phone.nodeId}] b${seq} infra failure (no blob); requeued=${rq.requeued.length}, exhausted=${rq.exhausted.length}`);
            if (rq.exhausted.length) hadInfraFailure = true;
            phoneStat.status = "retired_infra";
            break;
          }

          phoneStat.batches += 1;
          phoneStat.specsRun += batch.length;
          phoneStat.elapsedMs += elapsedMs;
          if (!res.ok) {
            phoneStat.failedBatches += 1;
            hadTestFailure = true;
          }
          const perSpecSec = elapsedMs / 1000 / batch.length;
          for (const s of batch) durationCache[s.path] = Number(perSpecSec.toFixed(2));

          log(`[${phone.nodeId}] b${seq} ${res.ok ? "PASS" : "FAIL"} (${batch.length} spec(s), ${formatDuration(elapsedMs / 1000)}, rem=${queue.remainingCount()})`);
        }
      })());
    }

    await Promise.all(runners);
    saveDurationCache(durationCache);

    if (queue.remainingCount() > 0) {
      hadInfraFailure = true;
    }

    const reportDir = path.join(repoPath, "build", "playwright-report");
    const blobFiles = fs.readdirSync(blobsDir).filter((f) => f.endsWith(".zip"));
    let mergeOk = true;

    if (!opts.noMerge && blobFiles.length > 0) {
      log(`\nMerging ${blobFiles.length} blob report(s)...`);
      const mergeRes = await execAsync(
        "npx",
        ["playwright", "merge-reports", "-c", "tests/playwright.config.js", "--reporter=list,html", blobsDir],
        {
          cwd: repoPath,
          env: {
            ...process.env,
            PLAYWRIGHT_HTML_OPEN: "never",
            PLAYWRIGHT_HTML_REPORT: reportDir,
          },
          timeout: 120000,
        }
      );
      mergeOk = mergeRes.ok;
      if (!opts.json) {
        if (mergeRes.stdout) process.stdout.write(mergeRes.stdout);
        if (mergeRes.stderr) process.stderr.write(mergeRes.stderr);
      }
    }

    const wallSec = Number(((Date.now() - tStart) / 1000).toFixed(1));
    const totalSpecs = nodeStats.reduce((sum, n) => sum + n.specsRun, 0);
    const ok = !hadTestFailure && !hadInfraFailure && mergeOk && skippedSpecs.length === 0;

    if (!opts.json) {
      log("\n=== Pocket Cloud E2E Summary ===");
      for (const n of nodeStats) {
        const tempStr = n.peakTempC != null ? ` peak=${n.peakTempC}C` : "";
        log(`  ${n.nodeId.padEnd(22)} ${n.platform.padEnd(8)} w=${n.workers} batches=${n.batches} specs=${n.specsRun} failBatches=${n.failedBatches} time=${formatDuration(n.elapsedMs / 1000)}${tempStr} status=${n.status}`);
      }
      log(`Wall time: ${formatDuration(wallSec)} (${wallSec}s) | Specs run: ${totalSpecs} | Skipped: ${skippedSpecs.length} | Status: ${ok ? "PASS" : "FAIL"}`);
      if (!opts.noMerge && blobFiles.length > 0) {
        log(`HTML report: ${reportDir}`);
      }
    }

    return {
      ok,
      exitCode: ok ? 0 : 1,
      wallSec,
      totalSpecs,
      skippedSpecs,
      nodes: nodeStats,
      reportDir: opts.noMerge ? null : reportDir,
    };
  } finally {
    fs.rmSync(tmpRunDir, { recursive: true, force: true });
  }
}

module.exports = {
  DEFAULT_WAYMARK_REPO,
  REMOTE_WORK_DIR,
  ANDROID_PORT,
  SINGLETON_SERVICES,
  DURATION_CACHE_PATH,
  detectSingletonServices,
  computeSafeNodeConcurrency,
  classifySpecs,
  createWorkQueue,
  renderAndroidPlaywrightConfig,
  provisionAndroidE2eNodes,
  getE2ePoolStatus,
  runDistributedE2e,
};
