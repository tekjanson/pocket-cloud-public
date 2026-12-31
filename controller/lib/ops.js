"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const {
  filterNodes,
  nodeRequest,
  getNode,
  loadInventory,
  getNodeClass,
  isUserEndpoint,
  getPowerMode,
  getNodePresence,
} = require("./cluster");

async function getFleetStatus({ nodeId, role } = {}) {
  const nodes = nodeId || role ? filterNodes({ nodeId, role }) : loadInventory().nodes;
  const checks = await Promise.all(
    nodes.map(async (node) => {
      const nodeClass = getNodeClass(node);
      const powerMode = getPowerMode(node);
      const isEndpoint = isUserEndpoint(node);
      try {
        const res = await nodeRequest(node, "GET", "/api/status", null, { timeoutMs: 4000 });
        const presence = getNodePresence({ online: res.ok, nodeClass, roles: node.roles }).state;
        return {
          nodeId: node.id,
          online: res.ok,
          nodeClass,
          powerMode,
          isEndpoint,
          presence,
          via: res.via,
          relayNode: res.relayNode || null,
          inventory: node,
          status: res.data,
        };
      } catch (err) {
        const presence = getNodePresence({ online: false, nodeClass, roles: node.roles }).state;
        return {
          nodeId: node.id,
          online: false,
          nodeClass,
          powerMode,
          isEndpoint,
          presence,
          inventory: node,
          error: err.message,
        };
      }
    })
  );

  let totalCores = 0;
  let totalRamMB = 0;
  let availRamMB = 0;
  let onlineCount = 0;
  let workerNodes = 0;
  let onlineWorkerNodes = 0;
  let offlineWorkerNodes = 0;
  let endpointNodes = 0;
  let activeEndpoints = 0;
  let asleepEndpoints = 0;
  let lowestBattery = null;
  let maxTemp = null;

  for (const item of checks) {
    if (item.isEndpoint) {
      endpointNodes += 1;
      if (item.online) activeEndpoints += 1;
      else asleepEndpoints += 1;
    } else {
      workerNodes += 1;
      if (item.online) onlineWorkerNodes += 1;
      else offlineWorkerNodes += 1;
    }
    if (!item.online || !item.status) continue;
    onlineCount += 1;
    const s = item.status;
    totalCores += s.cpu && s.cpu.cores ? s.cpu.cores : 0;
    totalRamMB += s.mem && s.mem.totalMB ? s.mem.totalMB : 0;
    availRamMB += s.mem && s.mem.availableMB ? s.mem.availableMB : 0;
    if (s.battery && typeof s.battery.percentage === "number") {
      lowestBattery = lowestBattery === null ? s.battery.percentage : Math.min(lowestBattery, s.battery.percentage);
    }
    if (s.battery && typeof s.battery.temperature === "number") {
      maxTemp = maxTemp === null ? s.battery.temperature : Math.max(maxTemp, s.battery.temperature);
    }
  }

  return {
    totalNodes: checks.length,
    onlineNodes: onlineCount,
    workerNodes,
    onlineWorkerNodes,
    offlineWorkerNodes,
    offlineNodes: offlineWorkerNodes,
    endpointNodes,
    activeEndpoints,
    asleepEndpoints,
    totalCores,
    totalRamMB,
    availRamMB,
    lowestBatteryPct: lowestBattery,
    maxTempC: maxTemp,
    nodes: checks,
  };
}

function scoreNodeForCompute(entry) {
  if (!entry.online || !entry.status) return -Infinity;
  if (isUserEndpoint(entry.inventory || entry.status || entry)) return -Infinity;
  const s = entry.status;
  const availMB = (s.mem && s.mem.availableMB) || 0;
  const load1 = (s.cpu && s.cpu.loadAvg && s.cpu.loadAvg[0]) || 0;
  const cores = (s.cpu && s.cpu.cores) || 1;
  const cpuFrac = s.cpu && typeof s.cpu.workloadPct === "number" ? s.cpu.workloadPct / 100 : load1 / cores;
  const swapUsedMB = (s.mem && s.mem.swapUsedMB) || 0;
  const orphans = s.orphanTermuxApiCount || 0;
  const temp = s.battery && typeof s.battery.temperature === "number" ? s.battery.temperature : 30;
  const battPct = s.battery && typeof s.battery.percentage === "number" ? s.battery.percentage : 100;
  const plugged = s.battery && s.battery.plugged && s.battery.plugged !== "UNPLUGGED";

  let score = availMB / 100;
  score -= cpuFrac * 20;
  score -= swapUsedMB / 256;
  score -= Math.min(30, orphans * 0.5);
  if (temp >= 45) score -= 100;
  else if (temp >= 40) score -= 35;
  else score += (40 - temp);
  if (battPct <= 25) score -= 80;
  else if (battPct <= 45) score -= 40;
  else if (battPct <= 65) score -= 15;
  if (plugged && battPct >= 75) score += 10;
  else if (!plugged && battPct < 75) score -= 15;
  if (entry.via === "bluetooth") score -= 15;
  return score;
}

async function dispatchWorkload(command, { role, cwd, env, timeoutMs = 60000, async: isAsync = false } = {}) {
  const fleet = await getFleetStatus({ role });
  const ranked = fleet.nodes
    .filter((n) => role === "endpoint" || !isUserEndpoint(n.inventory || n.status || n))
    .map((n) => ({ entry: n, score: scoreNodeForCompute(n) }))
    .filter((x) => Number.isFinite(x.score))
    .sort((a, b) => b.score - a.score);

  if (!ranked.length) {
    throw new Error(`No online nodes available${role ? ` for role '${role}'` : ""}`);
  }

  const chosen = ranked[0].entry;
  const execRes = await nodeRequest(
    chosen.inventory,
    "POST",
    "/api/exec",
    { command, cwd, env, timeoutMs, async: isAsync },
    { timeoutMs: timeoutMs + 5000 }
  );

  return {
    selectedNode: chosen.nodeId,
    score: Number(ranked[0].score.toFixed(2)),
    via: execRes.via,
    result: execRes.data,
  };
}

async function broadcastCommand(command, { role, includeEndpoints = false, cwd, env, timeoutMs = 60000 } = {}) {
  const allMatching = filterNodes({ role });
  const shouldFilterEndpoints = role !== "endpoint" && !includeEndpoints;
  const targets = shouldFilterEndpoints ? filterNodes({ role, workersOnly: true }) : allMatching;
  const targetIds = new Set(targets.map((n) => n.id));
  const skippedEndpoints = shouldFilterEndpoints
    ? allMatching.filter((n) => !targetIds.has(n.id)).map((n) => n.id)
    : [];
  const results = await Promise.all(
    targets.map(async (node) => {
      try {
        const r = await nodeRequest(
          node,
          "POST",
          "/api/exec",
          { command, cwd, env, timeoutMs },
          { timeoutMs: timeoutMs + 5000 }
        );
        return { nodeId: node.id, ok: r.ok, via: r.via, ...r.data };
      } catch (err) {
        return { nodeId: node.id, ok: false, error: err.message };
      }
    })
  );
  return { total: results.length, skippedEndpoints, results };
}

async function deployDirectoryToNodes({
  target = "all",
  role = null,
  localDir,
  includePaths = ["."],
  excludePatterns = ["node_modules", ".git", ".venv", ".env"],
  appName,
  command,
  port = null,
  env = null,
  mergeEnv = false,
  npmInstall = false,
  pipInstall = false,
  registerService = true,
  displayName = null,
  description = null,
  hostname = null,
  routePrefix = null,
  basePath = null,
  stripPrefix = undefined,
  healthPath = null,
  icon = null,
  color = null,
  version = null,
  sharedLibs = [],
}) {
  const absDir = path.resolve(localDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`Local directory not found: ${absDir}`);
  }
  const existingPaths = (Array.isArray(includePaths) ? includePaths : ["."]).filter((rel) =>
    fs.existsSync(path.join(absDir, rel))
  );
  if (!existingPaths.length) {
    throw new Error(`No matching files found in ${absDir}`);
  }
  const excludeArgs = (Array.isArray(excludePatterns) ? excludePatterns : []).map((pat) => `--exclude=${pat}`);
  let tarBuf;
  const cleanSharedLibs = Array.isArray(sharedLibs) ? sharedLibs.filter(Boolean) : [];
  if (cleanSharedLibs.length > 0) {
    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "cluster-deploy-"));
    try {
      const rawAppTar = execFileSync(
        "tar",
        [...excludeArgs, "-cf", "-", "-C", absDir, ...existingPaths],
        { maxBuffer: 64 * 1024 * 1024 }
      );
      execFileSync("tar", ["-xf", "-", "-C", stageDir], { input: rawAppTar, maxBuffer: 64 * 1024 * 1024 });

      const sharedOutRoot = path.join(stageDir, "lib", "_shared");
      fs.mkdirSync(sharedOutRoot, { recursive: true });
      const repoSharedRoot = path.resolve(__dirname, "..", "..", "shared");
      for (const libName of cleanSharedLibs) {
        const srcLib = path.join(repoSharedRoot, libName);
        if (!fs.existsSync(srcLib) || !fs.statSync(srcLib).isDirectory()) {
          throw new Error(`Shared library '${libName}' not found at ${srcLib}`);
        }
        const dstLib = path.join(sharedOutRoot, libName);
        fs.mkdirSync(dstLib, { recursive: true });
        const libTar = execFileSync(
          "tar",
          ["--exclude=test", "--exclude=node_modules", "--exclude=.git", "-cf", "-", "-C", srcLib, "."],
          { maxBuffer: 20 * 1024 * 1024 }
        );
        execFileSync("tar", ["-xf", "-", "-C", dstLib], { input: libTar, maxBuffer: 20 * 1024 * 1024 });
      }
      tarBuf = execFileSync("tar", ["-czf", "-", "-C", stageDir, "."], { maxBuffer: 64 * 1024 * 1024 });
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  } else {
    tarBuf = execFileSync(
      "tar",
      [...excludeArgs, "-czf", "-", "-C", absDir, ...existingPaths],
      { maxBuffer: 64 * 1024 * 1024 }
    );
  }
  const archiveBase64 = tarBuf.toString("base64");
  const nodes = target === "all" ? filterNodes({ role, workersOnly: role !== "endpoint" }) : [getNode(target)];

  const results = [];
  for (const node of nodes) {
    try {
      const payload = {
        name: appName,
        archiveBase64,
        command,
        port,
        env,
        mergeEnv,
        npmInstall,
        pipInstall,
        registerService,
      };
      if (displayName) payload.displayName = displayName;
      if (description) payload.description = description;
      if (hostname) payload.hostname = hostname;
      if (routePrefix) payload.routePrefix = routePrefix;
      if (basePath !== null && basePath !== undefined) payload.basePath = basePath;
      if (stripPrefix !== undefined) payload.stripPrefix = stripPrefix;
      if (healthPath) payload.healthPath = healthPath;
      if (icon) payload.icon = icon;
      if (color) payload.color = color;
      if (version) payload.version = version;

      const r = await nodeRequest(
        node,
        "POST",
        "/api/deploy",
        payload,
        { timeoutMs: 240000, btFallback: archiveBase64.length <= 512 * 1024 }
      );
      results.push({ nodeId: node.id, ok: r.ok, via: r.via, data: r.data });
    } catch (err) {
      results.push({ nodeId: node.id, ok: false, error: err.message });
    }
  }
  return { appName, total: results.length, results };
}

async function cleanupCluster({ nodeId = "all", role = null, includePrevBackups = false } = {}) {
  const nodes =
    nodeId && nodeId !== "all"
      ? filterNodes({ nodeId, role })
      : filterNodes({ role, workersOnly: role !== "endpoint" });
  const results = await Promise.all(
    nodes.map(async (node) => {
      try {
        const r = await nodeRequest(
          node,
          "POST",
          "/api/system/cleanup",
          { includePrevBackups: Boolean(includePrevBackups) },
          { timeoutMs: 25000 }
        );
        return { ...(r.data || {}), nodeId: node.id, ok: r.ok && Boolean(r.data && r.data.ok), via: r.via };
      } catch (err) {
        return { nodeId: node.id, ok: false, error: err.message };
      }
    })
  );
  const totalKilledOrphans = results.reduce((a, r) => a + (r.killedOrphans || 0), 0);
  const totalFreedBytesMB = Number(results.reduce((a, r) => a + (r.freedBytesMB || 0), 0).toFixed(2));
  const totalFreedDiskMB = results.reduce((a, r) => a + (r.freedDiskMB || 0), 0);
  return {
    ok: results.some((r) => r.ok),
    totalKilledOrphans,
    totalFreedBytesMB,
    totalFreedDiskMB,
    results,
  };
}

module.exports = {
  getFleetStatus,
  scoreNodeForCompute,
  dispatchWorkload,
  broadcastCommand,
  deployDirectoryToNodes,
  cleanupCluster,
};
