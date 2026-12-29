"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { loadShared } = require("./shared-loader");
const { getModelTiers, isLegacyFastModel } = loadShared("agent-harness");
let appKitNodeClass = null;
try {
  appKitNodeClass = loadShared("app-kit");
} catch {}
const getNodeClass = (node) =>
  appKitNodeClass && appKitNodeClass.getNodeClass
    ? appKitNodeClass.getNodeClass(node)
    : Array.isArray(node && node.roles) && node.roles.includes("endpoint")
      ? "endpoint"
      : "worker";
const isUserEndpoint = (node) =>
  appKitNodeClass && appKitNodeClass.isUserEndpoint
    ? appKitNodeClass.isUserEndpoint(node)
    : getNodeClass(node) === "endpoint";
const getPowerMode = (node) =>
  appKitNodeClass && appKitNodeClass.getPowerMode
    ? appKitNodeClass.getPowerMode(node)
    : isUserEndpoint(node)
      ? "battery-mobile"
      : "always-on";

function shouldRunGuardianHost({
  agyAvailable = false,
  isTermux = false,
  isEndpoint = false,
  allowAndroid = false,
  allowEndpoint = false,
} = {}) {
  if (!agyAvailable) return false;
  if (isTermux && !allowAndroid) return false;
  if (isEndpoint && !allowEndpoint) return false;
  return true;
}

function isEligibleGuardianPeer(peer) {
  if (!peer || typeof peer !== "object") return false;
  if (String(peer.platform || "").toLowerCase() === "android") return false;
  if (isUserEndpoint(peer)) return false;
  return true;
}

const MAX_HISTORY = 72;
const MAX_RUNS = 30;
const SINGLETON_APPS = new Set(["node-red", "mosquitto", "zigbee2mqtt"]);
const CORE_SERVICES = new Set([
  "sshd",
  "cluster-agent",
  "mdns-responder",
  "cluster-watchdog",
  "watchdog",
  "pocket-cloud-agent",
]);
const SAFE_RESTART_SERVICES = new Set([
  "waymark",
  "mdns-responder",
  "cluster-watchdog",
  "watchdog",
  "node-red",
  "zigbee2mqtt",
  "mosquitto",
]);
const FORBIDDEN_RESTART_SERVICES = new Set(["cluster-agent", "sshd", "pocket-cloud-agent"]);
const SINGLETON_SCRIPTS = {
  "node-red": "node-red-ctl.sh",
  zigbee2mqtt: "zigbee2mqtt-ctl.sh",
  mosquitto: "mqtt-ctl.sh",
};

const GUARDIAN_MQTT_TOPICS = Object.freeze({
  state: "guardian/state",
  domain: "guardian",
  sweep: "pocketcloud/v1/events/guardian/+/sweep",
  escalation: "pocketcloud/v1/events/guardian/+/escalation",
  cogState: "pocketcloud/v1/events/guardian/+/cog_state",
});

function evaluateEscalation({ mood = "healthy", anomalies = [], actionsExecuted = [], error = null } = {}) {
  if (error) {
    return { needsEscalation: true, reason: "guardian_sweep_error" };
  }
  const executed = Array.isArray(actionsExecuted) ? actionsExecuted : [];
  if (executed.some((a) => a && a.status === "failed")) {
    return { needsEscalation: true, reason: "remediation_failed" };
  }
  const normMood = String(mood || "").toLowerCase();
  const anomList = Array.isArray(anomalies) ? anomalies : [];
  const mutatingSucceeded = executed.some(
    (a) => a && a.status === "executed" && a.type !== "accept_absent_cog"
  );
  const nonNoop = executed.filter((a) => a && a.type !== "noop");
  const allCooldownRejected =
    nonNoop.length > 0 &&
    nonNoop.every((a) => a.status === "rejected" && /cooldown/i.test(String(a.error || "")));
  if (allCooldownRejected && normMood !== "critical") {
    return { needsEscalation: false, reason: null };
  }
  if ((normMood === "degraded" || normMood === "critical") && anomList.length > 0 && !mutatingSucceeded) {
    return { needsEscalation: true, reason: "unhealed_degradation" };
  }
  return { needsEscalation: false, reason: null };
}

const DEFAULT_CONFIG = {
  enabled: true,
  mode: "auto", // "auto" | "dry-run" | "off"
  model: process.env.GUARDIAN_MODEL || getModelTiers().balanced,
  preferLocalAi: process.env.GUARDIAN_PREFER_LOCAL_AI !== "0",
  localModel: process.env.GUARDIAN_LOCAL_MODEL || "qwen2.5:3b",
  sampleIntervalSec: 120,
  minAiIntervalSec: 900,
  cloudAiCooldownSec: 3600,
  allowCloudFallbackForMedium: false,
  steadyStateReevalMinutes: 180,
  highSeveritySteadyStateReevalMinutes: 60,
  escalationCooldownMinutes: 360,
  periodicCheckMinutes: 360,
  absenceGraceMinutes: 15,
  singletonFailoverOfflineMinutes: 4,
  actionCooldownSec: 1800,
  maxActionsPerSweep: 3,
};

function parseLinuxBatteryReading({ acOnline = false, capacityRaw = "", statusRaw = "UNKNOWN", tempRaw = null } = {}) {
  const percentage = parseInt(String(capacityRaw ?? "").trim(), 10);
  let tempC = null;
  if (tempRaw !== null && tempRaw !== undefined && String(tempRaw).trim() !== "") {
    const tRaw = parseInt(String(tempRaw).trim(), 10);
    if (!Number.isNaN(tRaw)) tempC = Number((tRaw / 10).toFixed(1));
  }
  const upper = String(statusRaw || "UNKNOWN").trim().toUpperCase();
  if (acOnline && (upper === "NOT CHARGING" || upper === "UNKNOWN") && (Number.isNaN(percentage) || percentage <= 5)) {
    return { percentage: null, level: null, temperature: tempC, plugged: "PLUGGED", status: "AC_POWER", source: "sysfs-ac" };
  }
  const plugged = acOnline || upper === "CHARGING" || upper === "FULL" || upper === "NOT CHARGING";
  return {
    percentage: Number.isNaN(percentage) ? null : percentage,
    level: Number.isNaN(percentage) ? null : percentage,
    temperature: tempC,
    plugged: plugged ? "PLUGGED" : "UNPLUGGED",
    status: upper === "NOT CHARGING" ? "CHARGING" : upper,
    source: "sysfs",
  };
}

function isSwapUnderPressure({ swapUsedPct = 0, swapUsedMB = 0, availableMB = null, totalMB = 0, platform = null } = {}) {
  const highSwap = swapUsedPct >= 80 || (swapUsedMB >= 3072 && swapUsedPct >= 65);
  if (!highSwap) return false;
  const hasGenerousRam =
    typeof availableMB === "number" &&
    totalMB > 0 &&
    availableMB / totalMB > 0.3 &&
    availableMB >= 1536;
  if (platform === "android" && hasGenerousRam) return false;
  if (swapUsedPct >= 95) return true;
  if (hasGenerousRam) return false;
  return true;
}

function normalizeAnomalyDetail(detail) {
  return String(detail || "")
    .replace(/\b\d+(?:\.\d+)?\s*(?:%|MB|GB|KB|°?C|ms|s|m)\b/gi, "#")
    .replace(/\b\d+(?:\.\d+)?\b/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

function computeAnomalyKey(a) {
  if (!a || typeof a !== "object") return "";
  return `${a.type || ""}:${a.nodeId || ""}:${a.severity || ""}:${normalizeAnomalyDetail(a.detail)}`;
}

function computeAnomalyFingerprint(anomalies) {
  if (!Array.isArray(anomalies) || anomalies.length === 0) return "";
  return anomalies
    .map((a) => computeAnomalyKey(a))
    .sort()
    .join("|");
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data, compact = false) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const json = compact ? JSON.stringify(data) : JSON.stringify(data, null, 2) + "\n";
  fs.writeFileSync(tmp, json, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: "utf8", timeout: opts.timeout || 90000, cwd: opts.cwd }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        exitCode: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
        stdout: String(stdout || ""),
        stderr: String(stderr || (err && !stderr ? err.message : "")),
      });
    });
  });
}

function extractCompactSnapshot(overview) {
  const ov = overview || {};
  const s = ov.summary || {};
  const ha = ov.ha || {};
  const nodes = (ov.nodes || []).map((n) => {
    const plat = n.platform || ((n.nodeId || "").startsWith("android-") ? "android" : "linux");
    const svcs = Array.isArray(n.services) ? n.services : [];
    const appsList = Array.isArray(n.apps) ? n.apps : [];
    const hostedApps = appsList.filter((a) => a && a.runtime !== "docker");
    const appNames = hostedApps.map((a) => a.name).filter(Boolean);
    const appNameSet = new Set(appNames);
    const dockerRunning = appsList
      .filter((a) => a && a.runtime === "docker" && a.state === "run")
      .map((a) => a.containerName || a.name)
      .filter(Boolean);

    const singletonServices = svcs
      .filter((sv) => sv && SINGLETON_APPS.has(sv.name) && sv.state === "run")
      .map((sv) => sv.name);

    const downServices = [];
    if (n.online) {
      for (const sv of svcs) {
        if (!sv || sv.state === "run") continue;
        if (SINGLETON_APPS.has(sv.name)) continue;
        if (CORE_SERVICES.has(sv.name) || (appNameSet.has(sv.name) && sv.enabled)) {
          downServices.push(sv.name);
        }
      }
    }

    const memTotal = (n.mem && n.mem.totalMB) || 0;
    const memAvail = (n.mem && (n.mem.availableMB ?? n.mem.freeMB)) || 0;
    const memUsedPct = memTotal > 0 ? Math.round(((memTotal - memAvail) / memTotal) * 100) : 0;
    const rawCpuPct =
      n.cpu && typeof n.cpu.workloadPct === "number"
        ? n.cpu.workloadPct
        : n.cpu && typeof n.cpu.loadPct === "number"
          ? n.cpu.loadPct
          : null;
    const alerts = (Array.isArray(n.healthAlerts) ? n.healthAlerts : [])
      .filter((a) => a && a.code)
      .map((a) => ({ level: a.level || "info", code: a.code, message: a.message || a.code }));

    const nodeRoles = Array.isArray(n.roles) ? n.roles : [];
    const nodeClass = n.nodeClass || getNodeClass({ roles: nodeRoles });
    const powerMode = n.powerMode || getPowerMode({ nodeClass, roles: nodeRoles });
    const isEndpoint = Boolean(n.isEndpoint || isUserEndpoint({ nodeClass, roles: nodeRoles }));
    return {
      nodeId: n.nodeId,
      online: Boolean(n.online),
      platform: plat,
      nodeClass,
      powerMode,
      isEndpoint,
      roles: nodeRoles,
      via: n.via || null,
      lanIp: n.lanIp && n.lanIp !== "unknown" ? n.lanIp : null,
      tailscaleIp: n.tailscaleIp || null,
      isRoaming: Boolean(n.isRoaming),
      usbTetherActive: Boolean(n.usbTetherActive),
      btTetherActive: Boolean(n.btTetherActive),
      cpuPct: rawCpuPct,
      load1: n.cpu && Array.isArray(n.cpu.loadAvg) ? Number((n.cpu.loadAvg[0] || 0).toFixed(2)) : null,
      memUsedPct,
      availRamMB: memAvail,
      totalRamMB: memTotal,
      swapUsedPct: (n.mem && n.mem.swapUsedPct) || 0,
      diskUsedPct: (n.disk && n.disk.usePct) || 0,
      diskAvailMB: (n.disk && n.disk.availMB) || 0,
      batteryPct: n.battery && typeof n.battery.percentage === "number" ? n.battery.percentage : null,
      batteryTempC: n.battery && typeof n.battery.temperature === "number" ? n.battery.temperature : null,
      batteryPlugged: n.battery && n.battery.plugged ? n.battery.plugged : null,
      orphanCount: n.orphanTermuxApiCount || 0,
      reclaimableMB: (n.reclaimable && n.reclaimable.totalReclaimableMB) || 0,
      bridgeAvailable: plat === "android" ? Boolean(n.bridge && n.bridge.available) : null,
      btRunning: plat === "android" ? Boolean(n.bridge && n.bridge.bluetooth && n.bridge.bluetooth.running) : null,
      btPeerCount: plat === "android" ? n.btPeerCount || 0 : 0,
      alerts,
      singletonServices,
      downServices,
      appNames,
      dockerRunning,
    };
  });

  return {
    ts: ov.now || new Date().toISOString(),
    haLeader: ha.leaderNodeId || ov.servedBy || null,
    summary: {
      totalNodes: s.totalNodes || nodes.length,
      onlineNodes: s.onlineNodes || nodes.filter((x) => x.online).length,
      offlineNodes:
        s.offlineNodes !== undefined
          ? s.offlineNodes
          : nodes.filter((x) => !x.online && !x.isEndpoint).length,
      asleepNodes:
        s.asleepNodes !== undefined
          ? s.asleepNodes
          : nodes.filter((x) => !x.online && x.isEndpoint).length,
      workerNodes:
        s.workerNodes !== undefined
          ? s.workerNodes
          : nodes.filter((x) => !x.isEndpoint).length,
      onlineWorkerNodes:
        s.onlineWorkerNodes !== undefined
          ? s.onlineWorkerNodes
          : nodes.filter((x) => x.online && !x.isEndpoint).length,
      endpointNodes:
        s.endpointNodes !== undefined
          ? s.endpointNodes
          : nodes.filter((x) => x.isEndpoint).length,
      activeEndpoints:
        s.activeEndpoints !== undefined
          ? s.activeEndpoints
          : nodes.filter((x) => x.online && x.isEndpoint).length,
      availRamMB: s.availRamMB || 0,
      totalRamMB: s.totalRamMB || 0,
      availDiskMB: s.availDiskMB || 0,
      totalDiskMB: s.totalDiskMB || 0,
      powerWatts: typeof s.powerWatts === "number" ? s.powerWatts : null,
      alertCount: s.alertCount || 0,
      totalOrphans: s.totalOrphans || 0,
    },
    nodes,
  };
}

function updateCogLifecycle(cogsState, snapshot, prevSnapshot, config = DEFAULT_CONFIG, nowMs = Date.now()) {
  const prevCogs = cogsState && typeof cogsState === "object" ? cogsState : {};
  const nextCogs = {};
  const events = [];
  const anomalies = [];
  const prevNodeMap = new Map(((prevSnapshot && prevSnapshot.nodes) || []).map((n) => [n.nodeId, n]));
  const graceMs = Math.max(1, Number(config.absenceGraceMinutes || 15)) * 60000;
  const singletonGraceMs = Math.max(1, Number(config.singletonFailoverOfflineMinutes || 4)) * 60000;

  for (const n of snapshot.nodes || []) {
    const id = n.nodeId;
    if (!id) continue;
    const prev = prevCogs[id] || {
      nodeId: id,
      state: n.online ? "healthy" : "missing_transient",
      firstSeenAt: new Date(nowMs).toISOString(),
      lastOnlineAt: n.online ? new Date(nowMs).toISOString() : null,
      offlineSince: n.online ? null : new Date(nowMs).toISOString(),
      consecutiveOfflineSamples: 0,
      acceptedAbsentAt: null,
      acceptedReason: null,
      lastSingletons: [],
      lastNote: null,
    };
    const prevOnlineNode = prevNodeMap.get(id);
    const endpoint = Boolean(n.isEndpoint || isUserEndpoint(n));

    // Check endpoint class FIRST so stale absent_accepted / missing_transient states immediately migrate
    if (endpoint) {
      if (n.online) {
        if (prev.state === "endpoint_asleep") {
          events.push({
            type: "endpoint_awake",
            nodeId: id,
            fromState: prev.state,
            message: `User endpoint '${id}' is active`,
          });
        }
        nextCogs[id] = {
          ...prev,
          nodeId: id,
          isEndpoint: true,
          nodeClass: "endpoint",
          state: "endpoint_active",
          lastOnlineAt: new Date(nowMs).toISOString(),
          offlineSince: null,
          consecutiveOfflineSamples: 0,
          acceptedAbsentAt: null,
          acceptedReason: null,
          lastSingletons: [],
          offlineMinutes: 0,
        };
      } else {
        const offlineSince = prev.offlineSince || new Date(nowMs).toISOString();
        const offlineMs = Math.max(0, nowMs - Date.parse(offlineSince));
        const offlineMinutes = Math.round(offlineMs / 60000);
        if (prev.state === "endpoint_active" || prev.state === "healthy") {
          events.push({
            type: "endpoint_asleep",
            nodeId: id,
            fromState: prev.state,
            message: `User endpoint '${id}' went to sleep`,
          });
        }
        nextCogs[id] = {
          ...prev,
          nodeId: id,
          isEndpoint: true,
          nodeClass: "endpoint",
          state: "endpoint_asleep",
          offlineSince,
          consecutiveOfflineSamples: (prev.consecutiveOfflineSamples || 0) + 1,
          acceptedAbsentAt: null,
          acceptedReason: null,
          lastSingletons: [],
          offlineMinutes,
        };
      }
      continue;
    }

    if (n.online) {
      const wasOfflineState = prev.state === "missing_transient" || prev.state === "absent_accepted";
      if (wasOfflineState) {
        events.push({
          type: "cog_returned",
          nodeId: id,
          fromState: prev.state,
          message: `Cog '${id}' returned online (was ${prev.state})`,
        });
      }

      const swapPressured = isSwapUnderPressure({
        swapUsedPct: n.swapUsedPct || 0,
        availableMB: n.availRamMB,
        totalMB: n.totalRamMB,
        platform: n.platform,
      });
      const warnOrCrit = (n.alerts || []).filter(
        (a) => (a.level === "warn" || a.level === "crit") && !(a.code === "HIGH_SWAP" && !swapPressured)
      );
      const bridgeDown = n.platform === "android" && n.bridgeAvailable === false;
      const severeSwap = swapPressured && (n.swapUsedPct || 0) >= 80;
      const severeDisk = (n.diskUsedPct || 0) >= 90;
      const severeTemp = n.batteryTempC != null && n.batteryTempC >= 46;
      const orphansBad = (n.orphanCount || 0) >= 3;
      const svcDown = (n.downServices || []).length > 0;
      const bloatBad = (n.reclaimableMB || 0) >= 300;
      const hasDegradation =
        warnOrCrit.length > 0 || bridgeDown || severeSwap || severeDisk || severeTemp || orphansBad || svcDown || bloatBad;

      let state = "healthy";
      if (hasDegradation) state = "degraded";
      else if (n.isRoaming) state = "roaming";

      if (state === "roaming" && prev.state !== "roaming") {
        events.push({ type: "cog_roaming", nodeId: id, message: `Cog '${id}' is roaming on another subnet` });
      }

      if (hasDegradation) {
        const reasons = [];
        if (orphansBad) reasons.push(`${n.orphanCount} orphan termux-api procs`);
        if (severeSwap) reasons.push(`swap ${n.swapUsedPct}%`);
        if (severeDisk) reasons.push(`disk ${n.diskUsedPct}%`);
        if (severeTemp) reasons.push(`battery ${n.batteryTempC}C`);
        if (bridgeDown) reasons.push("ClusterBridge unavailable");
        if (svcDown) reasons.push(`down service(s): ${n.downServices.join(",")}`);
        if (bloatBad) reasons.push(`${n.reclaimableMB} MB reclaimable cache`);
        for (const a of warnOrCrit) {
          if (!reasons.some((r) => r.includes(a.code))) reasons.push(a.message || a.code);
        }
        anomalies.push({
          type: "cog_degraded",
          nodeId: id,
          severity: warnOrCrit.some((a) => a.level === "crit") || bridgeDown || svcDown ? "high" : "medium",
          detail: reasons.join("; "),
        });
      }

      if (prevOnlineNode && prevOnlineNode.online) {
        if (
          prevOnlineNode.availRamMB > 600 &&
          n.availRamMB < 450 &&
          n.availRamMB < prevOnlineNode.availRamMB * 0.6
        ) {
          anomalies.push({
            type: "ram_drop_spike",
            nodeId: id,
            severity: "medium",
            detail: `Available RAM dropped from ${prevOnlineNode.availRamMB} MB to ${n.availRamMB} MB`,
          });
        }
        if (
          n.batteryTempC != null &&
          prevOnlineNode.batteryTempC != null &&
          n.batteryTempC >= 40 &&
          n.batteryTempC - prevOnlineNode.batteryTempC >= 5
        ) {
          anomalies.push({
            type: "thermal_spike",
            nodeId: id,
            severity: "medium",
            detail: `Battery temp spiked ${prevOnlineNode.batteryTempC}C -> ${n.batteryTempC}C`,
          });
        }
      }

      nextCogs[id] = {
        ...prev,
        nodeId: id,
        state,
        lastOnlineAt: new Date(nowMs).toISOString(),
        offlineSince: null,
        consecutiveOfflineSamples: 0,
        acceptedAbsentAt: null,
        acceptedReason: null,
        lastSingletons: Array.isArray(n.singletonServices) ? n.singletonServices : [],
        offlineMinutes: 0,
      };
    } else {
      const offlineSince = prev.offlineSince || new Date(nowMs).toISOString();
      const offlineMs = Math.max(0, nowMs - Date.parse(offlineSince));
      const offlineMinutes = Math.round(offlineMs / 60000);
      const consecutive = (prev.consecutiveOfflineSamples || 0) + 1;
      const lastSingletons =
        Array.isArray(prev.lastSingletons) && prev.lastSingletons.length
          ? prev.lastSingletons
          : (prevOnlineNode && prevOnlineNode.singletonServices) || [];

      if (prev.state === "absent_accepted") {
        // Society already accepted this cog's absence: stay quiet unless a singleton was somehow still tied to it
        nextCogs[id] = {
          ...prev,
          nodeId: id,
          state: "absent_accepted",
          offlineSince,
          consecutiveOfflineSamples: consecutive,
          lastSingletons,
          offlineMinutes,
        };
        continue;
      }

      if (offlineMs >= graceMs) {
        const reason = `Offline ${offlineMinutes}m (>= ${config.absenceGraceMinutes}m grace); society moved on`;
        events.push({ type: "cog_accepted_absent", nodeId: id, message: reason });
        if (lastSingletons.length > 0) {
          anomalies.push({
            type: "singleton_owner_offline",
            nodeId: id,
            severity: "high",
            singletons: lastSingletons,
            detail: `Offline cog '${id}' last held singleton(s): ${lastSingletons.join(", ")}`,
          });
        }
        nextCogs[id] = {
          ...prev,
          nodeId: id,
          state: "absent_accepted",
          offlineSince,
          consecutiveOfflineSamples: consecutive,
          acceptedAbsentAt: new Date(nowMs).toISOString(),
          acceptedReason: reason,
          lastSingletons,
          offlineMinutes,
        };
      } else {
        const justWentOffline = prev.state !== "missing_transient";
        if (justWentOffline) {
          events.push({ type: "cog_went_offline", nodeId: id, message: `Cog '${id}' went offline` });
          anomalies.push({
            type: "cog_went_offline",
            nodeId: id,
            severity: lastSingletons.length ? "high" : "low",
            detail: lastSingletons.length
              ? `Cog '${id}' went offline while hosting ${lastSingletons.join(", ")}`
              : `Cog '${id}' went offline (unplugged, sleeping, or powered off)`,
          });
        } else if (lastSingletons.length > 0 && offlineMs >= singletonGraceMs) {
          anomalies.push({
            type: "singleton_owner_offline",
            nodeId: id,
            severity: "high",
            singletons: lastSingletons,
            detail: `Cog '${id}' offline ${offlineMinutes}m with active singleton(s): ${lastSingletons.join(", ")}`,
          });
        }
        nextCogs[id] = {
          ...prev,
          nodeId: id,
          state: "missing_transient",
          offlineSince,
          consecutiveOfflineSamples: consecutive,
          lastSingletons,
          offlineMinutes,
        };
      }
    }
  }

  for (const [id, prev] of Object.entries(prevCogs)) {
    if (!nextCogs[id]) nextCogs[id] = prev;
  }

  return { nextCogs, events, anomalies };
}

function extractJsonObject(rawText) {
  const txt = String(rawText || "").trim();
  if (!txt) return null;

  try {
    const direct = JSON.parse(txt);
    if (direct && typeof direct === "object") return direct;
  } catch {}

  const fenceMatch = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    try {
      const fenced = JSON.parse(fenceMatch[1].trim());
      if (fenced && typeof fenced === "object") return fenced;
    } catch {}
  }

  // Balanced brace scan for first valid JSON object
  for (let start = txt.indexOf("{"); start !== -1; start = txt.indexOf("{", start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < txt.length; i += 1) {
      const ch = txt[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const slice = txt.slice(start, i + 1);
          try {
            const parsed = JSON.parse(slice);
            if (parsed && typeof parsed === "object") return parsed;
          } catch {}
          break;
        }
      }
    }
  }
  return null;
}

function actionCooldownKey(action) {
  const type = String(action.type || "").trim();
  if (type === "restart_service") return `${type}:${action.nodeId}:${action.service}`;
  if (type === "failover_singleton") return `${type}:${action.app}`;
  if (type === "noop") return "noop";
  return `${type}:${action.nodeId || "cluster"}`;
}

function validateGuardianAction(action, { snapshot, cogs = {}, actionCooldowns = {}, config = DEFAULT_CONFIG, nowMs = Date.now() } = {}) {
  if (!action || typeof action !== "object") {
    return { allowed: false, reason: "Invalid action object" };
  }
  const type = String(action.type || "").trim();
  const nodeMap = new Map(((snapshot && snapshot.nodes) || []).map((n) => [n.nodeId, n]));
  const cooldownMs = Math.max(0, Number(config.actionCooldownSec ?? 1800)) * 1000;
  const key = actionCooldownKey(action);

  if (type === "noop") {
    return { allowed: true, key, normalized: { type: "noop", reason: String(action.reason || "Cluster looks healthy") } };
  }

  const lastExecMs = Number(actionCooldowns[key] || 0);
  const effectiveCooldownMs = cooldownMs;
  if (lastExecMs > 0 && nowMs - lastExecMs < effectiveCooldownMs) {
    const waitSec = Math.ceil((effectiveCooldownMs - (nowMs - lastExecMs)) / 1000);
    return { allowed: false, reason: `Action '${key}' is in cooldown (${waitSec}s left)` };
  }

  if (type === "cleanup_node") {
    const node = nodeMap.get(action.nodeId);
    if (!node) return { allowed: false, reason: `Unknown node '${action.nodeId}'` };
    if (!node.online) return { allowed: false, reason: `Cannot clean offline node '${action.nodeId}'` };
    return {
      allowed: true,
      key,
      normalized: {
        type,
        nodeId: node.nodeId,
        includePrevBackups: Boolean(action.includePrevBackups),
        reason: String(action.reason || "Reap leaked helpers and caches"),
      },
    };
  }

  if (type === "restart_service") {
    const node = nodeMap.get(action.nodeId);
    const service = String(action.service || "").trim();
    if (!node) return { allowed: false, reason: `Unknown node '${action.nodeId}'` };
    if (!node.online) return { allowed: false, reason: `Cannot restart service on offline node '${action.nodeId}'` };
    if (!service || FORBIDDEN_RESTART_SERVICES.has(service)) {
      return { allowed: false, reason: `Service '${service}' is protected from autonomous restart` };
    }
    const isKnownApp = (node.appNames || []).includes(service) || (node.downServices || []).includes(service);
    if (!SAFE_RESTART_SERVICES.has(service) && !isKnownApp) {
      return { allowed: false, reason: `Service '${service}' is not in the Guardian safe restart allowlist` };
    }
    return {
      allowed: true,
      key,
      normalized: {
        type,
        nodeId: node.nodeId,
        service,
        reason: String(action.reason || `Restart unhealthy service ${service}`),
      },
    };
  }

  if (type === "reconnect_tailscale") {
    const node = nodeMap.get(action.nodeId);
    if (!node) return { allowed: false, reason: `Unknown node '${action.nodeId}'` };
    if (!node.online) return { allowed: false, reason: `Cannot reconnect Tailscale on offline node '${action.nodeId}'` };
    if (node.platform !== "android") {
      return { allowed: false, reason: `Autonomous Tailscale CONNECT_VPN is Android-only ('${action.nodeId}' is ${node.platform})` };
    }
    if (node.tailscaleIp) {
      return { allowed: false, reason: `Node '${action.nodeId}' already has Tailscale IP ${node.tailscaleIp}` };
    }
    return {
      allowed: true,
      key,
      normalized: {
        type,
        nodeId: node.nodeId,
        reason: String(action.reason || "Reconnect missing Tailscale VPN"),
      },
    };
  }

  if (type === "failover_singleton") {
    const app = String(action.app || "").trim();
    const targetNodeId = String(action.targetNodeId || "").trim();
    if (!SINGLETON_APPS.has(app)) {
      return { allowed: false, reason: `Invalid singleton app '${app}'` };
    }
    const target = nodeMap.get(targetNodeId);
    if (!target || !target.online || target.platform !== "android" || target.isEndpoint) {
      return { allowed: false, reason: `Invalid, endpoint, or offline failover target '${targetNodeId}'` };
    }
    // Check if app already has an online owner
    const onlineOwner = Array.from(nodeMap.values()).find(
      (n) => n.online && (n.singletonServices || []).includes(app)
    );
    if (onlineOwner) {
      return { allowed: false, reason: `Singleton '${app}' is already running on online node '${onlineOwner.nodeId}'` };
    }
    // Check if an offline cog previously owned it
    const offlineOwner = Array.from(nodeMap.values()).find((n) => {
      if (n.online) return false;
      const cog = cogs[n.nodeId];
      return cog && Array.isArray(cog.lastSingletons) && cog.lastSingletons.includes(app);
    });
    if (!offlineOwner) {
      return { allowed: false, reason: `No offline cog was hosting '${app}'; refusing unprompted singleton failover` };
    }
    return {
      allowed: true,
      key,
      normalized: {
        type,
        app,
        targetNodeId,
        previousOwner: offlineOwner.nodeId,
        reason: String(action.reason || `Failover stranded singleton ${app} from offline ${offlineOwner.nodeId} to ${targetNodeId}`),
      },
    };
  }

  if (type === "accept_absent_cog") {
    const node = nodeMap.get(action.nodeId);
    if (!node) return { allowed: false, reason: `Unknown node '${action.nodeId}'` };
    if (node.isEndpoint) {
      return { allowed: false, reason: `User endpoints sleep normally; do not retire '${action.nodeId}' as an absent cog` };
    }
    if (node.online) return { allowed: false, reason: `Node '${action.nodeId}' is online; cannot mark absent` };
    return {
      allowed: true,
      key,
      normalized: {
        type,
        nodeId: node.nodeId,
        reason: String(action.reason || "Device appears unplugged or retired; moving on cleanly"),
      },
    };
  }

  return { allowed: false, reason: `Unsupported Guardian action type '${type}'` };
}

function summarizeTrends(history, current) {
  const recent = history.slice(-4);
  return {
    sampleCount: history.length,
    recentSnapshots: recent.map((snap) => ({
      ts: snap.ts,
      online: `${snap.summary.onlineNodes}/${snap.summary.totalNodes}`,
      availRamMB: snap.summary.availRamMB,
      powerWatts: snap.summary.powerWatts,
      totalOrphans: snap.summary.totalOrphans,
      offline: snap.nodes.filter((n) => !n.online).map((n) => n.nodeId),
    })),
    currentSummary: current && current.summary,
  };
}

function normalizeLocalAiActions(rawActions) {
  if (!Array.isArray(rawActions)) return [];
  const out = [];
  for (const item of rawActions) {
    if (item && typeof item === "object" && typeof item.type === "string" && item.type.trim()) {
      out.push(item);
    } else if (typeof item === "string") {
      const trimmed = item.trim();
      if (/^noop\b/i.test(trimmed)) {
        out.push({ type: "noop", reason: trimmed || "Local AI noop" });
      }
    }
  }
  return out;
}

function planDeterministicSweep({ snapshot, cogs = {}, events = [], anomalies = [], actionCooldowns = {}, config = DEFAULT_CONFIG, nowMs = Date.now() } = {}) {
  const s = (snapshot && snapshot.summary) || { onlineNodes: 0, totalNodes: 0, availRamMB: 0 };
  const anomList = Array.isArray(anomalies) ? anomalies : [];
  const absentCount = Object.values(cogs || {}).filter((c) => c && c.state === "absent_accepted" && !c.isEndpoint).length;
  const asleepCount = Object.values(cogs || {}).filter((c) => c && c.state === "endpoint_asleep").length;

  // Case A: All clear — no anomalies
  if (anomList.length === 0) {
    const mood = absentCount > 0 ? "adapted" : "healthy";
    const gbFree = ((Number(s.availRamMB) || 0) / 1024).toFixed(1);
    const absentSuffix = absentCount > 0 ? ` (${absentCount} absent accepted)` : "";
    const asleepSuffix = asleepCount > 0 ? ` (${asleepCount} user endpoint${asleepCount === 1 ? "" : "s"} asleep)` : "";
    return {
      handled: true,
      parsed: {
        clusterMood: mood,
        headline: `${s.onlineNodes}/${s.totalNodes} cogs online (${gbFree} GB free); all live cogs healthy.`,
        narrative: `Routine check passed with zero anomalies across ${s.onlineNodes}/${s.totalNodes} online cogs${absentSuffix}${asleepSuffix}. No action needed.`,
        cogAssessments: [],
        actions: [{ type: "noop", reason: "All online cogs healthy" }],
      },
    };
  }

  // Case B: Routine mechanical anomalies only
  const nodeMap = new Map(((snapshot && snapshot.nodes) || []).map((n) => [n.nodeId, n]));
  const proposedRaw = [];
  const observations = [];
  const seenActionKeys = new Set();

  const pushProposal = (act) => {
    const k = actionCooldownKey(act);
    if (seenActionKeys.has(k)) return;
    seenActionKeys.add(k);
    proposedRaw.push(act);
  };

  for (const a of anomList) {
    if (!a || typeof a !== "object") return { handled: false, parsed: null };
    if (a.type === "cog_went_offline" && a.severity === "low") {
      observations.push(`${a.nodeId} offline (in grace period)`);
      continue;
    }
    if (a.type !== "cog_degraded") {
      return { handled: false, parsed: null };
    }

    const node = nodeMap.get(a.nodeId);
    if (!node || !node.online) return { handled: false, parsed: null };

    const bridgeDown = node.platform === "android" && node.bridgeAvailable === false;
    if (bridgeDown) return { handled: false, parsed: null };

    const swapPressured = isSwapUnderPressure({
      swapUsedPct: node.swapUsedPct || 0,
      availableMB: node.availRamMB,
      totalMB: node.totalRamMB,
      platform: node.platform,
    });
    const severeSwap = swapPressured && (node.swapUsedPct || 0) >= 80;
    const severeDisk = (node.diskUsedPct || 0) >= 90;
    const severeTemp = node.batteryTempC != null && node.batteryTempC >= 46;
    const orphansBad = (node.orphanCount || 0) >= 3;
    const bloatBad = (node.reclaimableMB || 0) >= 300;
    const downSvcs = Array.isArray(node.downServices) ? node.downServices : [];
    const warnOrCritAlerts = (Array.isArray(node.alerts) ? node.alerts : []).filter(
      (al) => (al.level === "warn" || al.level === "crit") && !(al.code === "HIGH_SWAP" && !swapPressured)
    );
    const hasCritAlert = warnOrCritAlerts.some((al) => al.level === "crit");

    let nodeHandled = false;

    if (downSvcs.length > 0) {
      for (const svc of downSvcs) {
        if (FORBIDDEN_RESTART_SERVICES.has(svc)) return { handled: false, parsed: null };
        const isKnownApp = (node.appNames || []).includes(svc) || downSvcs.includes(svc);
        if (!SAFE_RESTART_SERVICES.has(svc) && !isKnownApp) return { handled: false, parsed: null };
        pushProposal({
          type: "restart_service",
          nodeId: node.nodeId,
          service: svc,
          reason: `Deterministic restart for down service ${svc}`,
        });
      }
      nodeHandled = true;
    }

    if (orphansBad || bloatBad) {
      const reasons = [];
      if (orphansBad) reasons.push(`${node.orphanCount} orphan procs`);
      if (bloatBad) reasons.push(`${node.reclaimableMB} MB cache`);
      pushProposal({
        type: "cleanup_node",
        nodeId: node.nodeId,
        includePrevBackups: false,
        reason: `Deterministic cleanup for ${reasons.join(", ")}`,
      });
      nodeHandled = true;
    }

    if (severeSwap && !orphansBad && !bloatBad) {
      return { handled: false, parsed: null };
    }
    if ((severeDisk || severeTemp || hasCritAlert) && !nodeHandled) {
      return { handled: false, parsed: null };
    }

    if (!nodeHandled) {
      const hasOnlyPassiveWarns =
        warnOrCritAlerts.length > 0 &&
        warnOrCritAlerts.every((al) => {
          if (al.level !== "warn") return false;
          if (al.code === "LOW_RAM") return (node.reclaimableMB || 0) < 50 && (node.orphanCount || 0) === 0;
          return al.code === "HIGH_TEMP" || al.code === "LOW_BATTERY";
        });
      if (a.severity !== "high" && !severeSwap && !severeDisk && !severeTemp && hasOnlyPassiveWarns) {
        observations.push(`${node.nodeId}: ${warnOrCritAlerts.map((al) => al.message || al.code).join(", ")}`);
        continue;
      }
      return { handled: false, parsed: null };
    }
  }

  // Validate any proposed mechanical actions
  const readyActions = [];
  const cooldownActions = [];
  for (const act of proposedRaw) {
    const check = validateGuardianAction(act, { snapshot, cogs, actionCooldowns, config, nowMs });
    if (check.allowed) {
      readyActions.push(check.normalized);
    } else if (/cooldown/i.test(String(check.reason || ""))) {
      cooldownActions.push({ act, reason: check.reason });
    } else {
      return { handled: false, parsed: null };
    }
  }

  if (readyActions.length === 0 && cooldownActions.length > 0) {
    const targets = cooldownActions.map((c) => c.act.nodeId || c.act.service || c.act.type).join(", ");
    return {
      handled: true,
      parsed: {
        clusterMood: "degraded",
        headline: `${s.onlineNodes}/${s.totalNodes} cogs online; remediation on ${targets} is in cooldown.`,
        narrative: `Action already in cooldown; skipping redundant AI sweep. ${cooldownActions.map((c) => c.reason).join("; ")}.`,
        cogAssessments: [],
        actions: [{ type: "noop", reason: "Remediation in cooldown" }],
      },
    };
  }

  if (readyActions.length > 0) {
    const desc = readyActions.map((a) => `${a.type}(${a.nodeId}${a.service ? ":" + a.service : ""})`).join(", ");
    return {
      handled: true,
      parsed: {
        clusterMood: "recovering",
        headline: `${s.onlineNodes}/${s.totalNodes} cogs online; running deterministic ${desc}.`,
        narrative: `Handled routine maintenance deterministically without invoking an AI model: ${desc}.`,
        cogAssessments: [],
        actions: readyActions,
      },
    };
  }

  // Purely passive/transient observations
  const obsSummary = observations.join("; ") || "Monitoring transient condition";
  const allLowOffline = anomList.every((a) => a.type === "cog_went_offline" && a.severity === "low");
  return {
    handled: true,
    parsed: {
      clusterMood: allLowOffline ? (absentCount > 0 ? "adapted" : "healthy") : "degraded",
      headline: `${s.onlineNodes}/${s.totalNodes} cogs online; observing (${obsSummary.slice(0, 68)}).`,
      narrative: `No safe automated action needed right now: ${obsSummary}.`,
      cogAssessments: [],
      actions: [{ type: "noop", reason: obsSummary.slice(0, 120) }],
    },
  };
}

function createGuardian({
  clusterDir,
  nodeId,
  agyCore,
  localAi = null,
  bus = null,
  getOverview,
  getPeers,
  fetchPeer,
  runLocalCleanup,
  repoRoot = null,
  log = console.log,
} = {}) {
  const configFile = path.join(clusterDir, "guardian-config.json");
  const historyFile = path.join(clusterDir, "guardian-history.json");
  const stateFile = path.join(clusterDir, "guardian-state.json");
  const runsFile = path.join(clusterDir, "guardian-runs.json");
  const guardianWorkspace = path.join(clusterDir, "guardian-ws");
  try {
    fs.mkdirSync(guardianWorkspace, { recursive: true });
  } catch {}

  let config = { ...DEFAULT_CONFIG, ...(readJsonSafe(configFile, {}) || {}) };
  if (isLegacyFastModel(config.model)) {
    config.model = DEFAULT_CONFIG.model;
    try {
      writeJsonAtomic(configFile, config);
    } catch {}
  }
  let history = (() => {
    const raw = readJsonSafe(historyFile, []);
    return Array.isArray(raw) ? raw.slice(-MAX_HISTORY) : [];
  })();
  let state = (() => {
    const raw = readJsonSafe(stateFile, null);
    return {
      cogs: (raw && raw.cogs) || {},
      actionCooldowns: (raw && raw.actionCooldowns) || {},
      anomalyCooldowns: (raw && raw.anomalyCooldowns && typeof raw.anomalyCooldowns === "object") ? raw.anomalyCooldowns : {},
      lastAiRunAt: (raw && raw.lastAiRunAt) || null,
      lastCloudAiRunAt: (raw && raw.lastCloudAiRunAt) || null,
      lastPeriodicAiAt: (raw && raw.lastPeriodicAiAt) || null,
      lastAnomalyFingerprint: (raw && raw.lastAnomalyFingerprint) || "",
      lastEscalationFingerprint: (raw && raw.lastEscalationFingerprint) || "",
      lastEscalationAt: (raw && raw.lastEscalationAt) || null,
      lastSampleAt: (raw && raw.lastSampleAt) || null,
      lastMood: (raw && raw.lastMood) || "initializing",
      lastHeadline: (raw && raw.lastHeadline) || "Waiting for first health sample",
      lastNarrative: (raw && raw.lastNarrative) || "",
      lastError: (raw && raw.lastError) || null,
    };
  })();
  let runs = (() => {
    const raw = readJsonSafe(runsFile, []);
    return Array.isArray(raw) ? raw.slice(-MAX_RUNS) : [];
  })();

  let timer = null;
  let startupTimer = null;
  let sweepInFlight = false;
  let sampleInFlight = false;

  function persistConfig() {
    try {
      writeJsonAtomic(configFile, config);
    } catch (err) {
      log(`[guardian] config save failed: ${err.message}`);
    }
  }
  function persistHistory() {
    if (history.length > MAX_HISTORY) history = history.slice(-MAX_HISTORY);
    try {
      writeJsonAtomic(historyFile, history, true);
    } catch (err) {
      log(`[guardian] history save failed: ${err.message}`);
    }
  }
  function persistState() {
    try {
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      if (state.anomalyCooldowns && typeof state.anomalyCooldowns === "object") {
        for (const [k, ts] of Object.entries(state.anomalyCooldowns)) {
          if (!ts || Number(ts) < cutoff) delete state.anomalyCooldowns[k];
        }
      }
      writeJsonAtomic(stateFile, state);
    } catch (err) {
      log(`[guardian] state save failed: ${err.message}`);
    }
  }
  function persistRuns() {
    if (runs.length > MAX_RUNS) runs = runs.slice(-MAX_RUNS);
    try {
      writeJsonAtomic(runsFile, runs);
    } catch (err) {
      log(`[guardian] runs save failed: ${err.message}`);
    }
  }

  function publishBusEvent(type, { summary = "", data = {} } = {}) {
    if (!bus || typeof bus.emitEvent !== "function") return;
    try {
      bus.emitEvent(GUARDIAN_MQTT_TOPICS.domain, type, {
        actor: "guardian",
        summary,
        data,
      });
    } catch {}
  }

  function publishRetainedState(extra = {}) {
    if (!bus || typeof bus.setState !== "function") return;
    try {
      bus.setState(GUARDIAN_MQTT_TOPICS.state, {
        hostNodeId: nodeId,
        mode: config.mode,
        mood: state.lastMood,
        headline: state.lastHeadline,
        lastAiRunAt: state.lastAiRunAt,
        lastSampleAt: state.lastSampleAt,
        lastError: state.lastError,
        updatedAt: new Date().toISOString(),
        ...extra,
      });
    } catch {}
  }

  function buildCompactTelemetry({ snapshot, events, anomalies }) {
    const anomNodeIds = new Set();
    for (const a of anomalies || []) if (a && a.nodeId) anomNodeIds.add(a.nodeId);
    for (const e of events || []) if (e && e.nodeId) anomNodeIds.add(e.nodeId);

    const anomalousNodes = [];
    const healthyNodes = [];
    const absentAccepted = [];
    const sleepingEndpoints = [];
    const activeEndpoints = [];
    for (const n of (snapshot && snapshot.nodes) || []) {
      const cog = state.cogs[n.nodeId];
      const endpoint = Boolean(n.isEndpoint || isUserEndpoint(n));
      if (endpoint) {
        if (n.online) activeEndpoints.push(n.nodeId);
        else sleepingEndpoints.push(n.nodeId);
        continue;
      }
      const isAbsent = !n.online && cog && cog.state === "absent_accepted";
      const isInteresting =
        anomNodeIds.has(n.nodeId) ||
        (Array.isArray(n.alerts) && n.alerts.length > 0) ||
        (Array.isArray(n.downServices) && n.downServices.length > 0) ||
        (!n.online && !isAbsent);
      if (isInteresting) {
        anomalousNodes.push({
          nodeId: n.nodeId,
          platform: n.platform,
          online: n.online,
          availRamMB: n.availRamMB,
          totalRamMB: n.totalRamMB,
          swapUsedPct: n.swapUsedPct,
          diskUsedPct: n.diskUsedPct,
          batteryTempC: n.batteryTempC,
          orphanCount: n.orphanCount,
          reclaimableMB: n.reclaimableMB,
          bridgeAvailable: n.bridgeAvailable,
          downServices: n.downServices,
          singletonServices: n.singletonServices,
          alerts: (n.alerts || []).map((al) => `${al.level}:${al.code}:${al.message}`),
        });
      } else if (isAbsent) {
        absentAccepted.push(n.nodeId);
      } else if (n.online) {
        healthyNodes.push(n.nodeId);
      }
    }

    const nowMs = Date.now();
    const cooldownMs = Math.max(0, Number(config.actionCooldownSec ?? 1800)) * 1000;
    const activeCooldowns = [];
    for (const [k, ts] of Object.entries(state.actionCooldowns || {})) {
      const remMs = cooldownMs - (nowMs - Number(ts || 0));
      if (remMs > 0) activeCooldowns.push({ key: k, waitSec: Math.ceil(remMs / 1000) });
    }

    const recentRuns = runs.slice(-2).map((r) => ({
      ts: r.finishedAt || r.startedAt,
      trigger: r.trigger,
      provider: r.provider,
      mood: r.mood,
      actions: (r.actionsExecuted || []).map((a) => `${a.type}:${a.nodeId || a.app || "cluster"}:${a.status}`),
    }));

    const s = (snapshot && snapshot.summary) || {};
    return {
      summary: {
        ts: snapshot && snapshot.ts,
        online: `${s.onlineNodes || 0}/${s.totalNodes || 0}`,
        availRamMB: s.availRamMB || 0,
        powerWatts: s.powerWatts,
        totalOrphans: s.totalOrphans || 0,
      },
      anomalousNodes,
      healthyNodes,
      absentAccepted,
      sleepingEndpoints,
      activeEndpoints,
      activeCooldowns,
      anomalies: anomalies || [],
      events: events || [],
      recentRuns,
    };
  }

  function buildCompactPrompt({ snapshot, events, anomalies }) {
    const data = buildCompactTelemetry({ snapshot, events, anomalies });
    return [
      "Return ONLY valid JSON: {\"clusterMood\":\"healthy|recovering|adapted|degraded|critical\",\"headline\":\"<110ch\",\"narrative\":\"1-3 concise sentences\",\"cogAssessments\":[{\"nodeId\":\"...\",\"assessment\":\"healthy|roaming|transient_blip|absent_accepted|needs_heal\",\"note\":\"...\"}],\"actions\":[{\"type\":\"cleanup_node|restart_service|reconnect_tailscale|failover_singleton|accept_absent_cog|noop\",\"nodeId\":\"...\",\"service\":\"...\",\"app\":\"...\",\"targetNodeId\":\"...\",\"reason\":\"...\"}]}",
      "Rules: Never restart cluster-agent/sshd. Never panic over absentAccepted, sleepingEndpoints, or activeEndpoints (mobile VIP user endpoints). Do NOT propose actions in activeCooldowns. Propose noop if no safe action helps.",
      JSON.stringify(data),
    ].join("\n");
  }

  function buildPrompt({ snapshot, events, anomalies }) {
    const trends = summarizeTrends(history, snapshot);
    const compact = buildCompactTelemetry({ snapshot, events, anomalies });
    return [
      "CRITICAL: Do NOT call any tools, read any files, or run any commands. Analyze ONLY the JSON telemetry embedded in this prompt and reply immediately with a single JSON object.",
      "You are Pocket Cloud Guardian, the calm autonomous self-healing steward for this home compute cluster (Android phones + Linux servers).",
      "PHILOSOPHY ('Society of Cogs'): Never panic over absentAccepted nodes or sleepingEndpoints/activeEndpoints (battery-powered mobile VIP user endpoints that sleep normally). Only propose surgical actions on ONLINE worker nodes when metrics show real issues (orphans >= 3, swap >= 80% under pressure, >= 300MB cache bloat, crashed app/service, missing Tailscale) or failover_singleton if an offline cog stranded node-red/mosquitto/zigbee2mqtt. NEVER restart cluster-agent/sshd. Do NOT propose actions listed in activeCooldowns. When all live cogs are healthy or observed, return noop.",
      "OUTPUT CONTRACT: {\"clusterMood\":\"healthy|recovering|adapted|degraded|critical\",\"headline\":\"<110ch\",\"narrative\":\"2-4 concise plain-English sentences\",\"cogAssessments\":[{\"nodeId\":\"...\",\"assessment\":\"healthy|roaming|transient_blip|absent_accepted|needs_heal\",\"note\":\"...\"}],\"actions\":[{\"type\":\"cleanup_node|restart_service|reconnect_tailscale|failover_singleton|accept_absent_cog|noop\",\"nodeId\":\"...\",\"service\":\"...\",\"app\":\"...\",\"targetNodeId\":\"...\",\"reason\":\"...\"}]}",
      "TELEMETRY:",
      JSON.stringify({ ...compact, trends: trends.recentSnapshots }),
    ].join("\n");
  }

  async function executeSingleAction(act, peersById) {
    const type = act.type;
    if (type === "noop") {
      return { ...act, status: "noop" };
    }
    if (type === "accept_absent_cog") {
      const prev = state.cogs[act.nodeId] || { nodeId: act.nodeId };
      state.cogs[act.nodeId] = {
        ...prev,
        state: "absent_accepted",
        acceptedAbsentAt: new Date().toISOString(),
        acceptedReason: act.reason || "Accepted by Guardian AI",
      };
      persistState();
      return { ...act, status: "executed", detail: `Marked '${act.nodeId}' absent_accepted` };
    }
    if (type === "cleanup_node") {
      if (act.nodeId === nodeId && typeof runLocalCleanup === "function") {
        const res = await runLocalCleanup({ includePrevBackups: Boolean(act.includePrevBackups) });
        return { ...act, status: res && res.ok ? "executed" : "failed", result: res };
      }
      const peer = peersById.get(act.nodeId);
      if (!peer) return { ...act, status: "failed", error: `Peer '${act.nodeId}' not found` };
      const r = await fetchPeer(peer, "POST", "/api/system/cleanup", { includePrevBackups: Boolean(act.includePrevBackups) }, { auth: true, timeoutMs: 25000 });
      return { ...act, status: r.ok ? "executed" : "failed", result: r.data, error: r.ok ? null : r.error || `HTTP ${r.status}` };
    }
    if (type === "restart_service") {
      const peer = peersById.get(act.nodeId);
      if (!peer) return { ...act, status: "failed", error: `Peer '${act.nodeId}' not found` };
      const r = await fetchPeer(peer, "POST", `/api/services/${encodeURIComponent(act.service)}/restart`, {}, { auth: true, timeoutMs: 15000 });
      return { ...act, status: r.ok ? "executed" : "failed", result: r.data, error: r.ok ? null : r.error || `HTTP ${r.status}` };
    }
    if (type === "reconnect_tailscale") {
      const peer = peersById.get(act.nodeId);
      if (!peer) return { ...act, status: "failed", error: `Peer '${act.nodeId}' not found` };
      const r = await fetchPeer(peer, "POST", "/api/hardware/tailscale", { action: "connect" }, { auth: true, timeoutMs: 12000 });
      return { ...act, status: r.ok ? "executed" : "failed", result: r.data, error: r.ok ? null : r.error || `HTTP ${r.status}` };
    }
    if (type === "failover_singleton") {
      const scriptName = SINGLETON_SCRIPTS[act.app];
      if (!repoRoot || !scriptName) {
        return { ...act, status: "failed", error: "Cluster controller repo scripts unavailable on this node" };
      }
      const scriptPath = path.join(repoRoot, "scripts", scriptName);
      if (!fs.existsSync(scriptPath)) {
        return { ...act, status: "failed", error: `Script not found: ${scriptPath}` };
      }
      const res = await execFileAsync("bash", [scriptPath, "failover", act.targetNodeId], {
        cwd: repoRoot,
        timeout: 90000,
      });
      return {
        ...act,
        status: res.ok ? "executed" : "failed",
        detail: res.stdout.trim().slice(-400),
        error: res.ok ? null : res.stderr.trim().slice(-400) || `exit ${res.exitCode}`,
      };
    }
    return { ...act, status: "rejected", error: `Unhandled action '${type}'` };
  }

  async function collectSampleAndEvaluate() {
    if (sampleInFlight) return null;
    sampleInFlight = true;
    try {
      const ov = await getOverview();
      const snapshot = extractCompactSnapshot(ov);
      const prevSnapshot = history.length ? history[history.length - 1] : null;
      const nowMs = Date.now();
      const { nextCogs, events, anomalies } = updateCogLifecycle(state.cogs, snapshot, prevSnapshot, config, nowMs);

      state.cogs = nextCogs;
      state.lastSampleAt = snapshot.ts;
      history.push(snapshot);
      persistHistory();

      if (state.lastMood === "initializing") {
        const offlineAccepted = Object.values(nextCogs).filter((c) => c.state === "absent_accepted" && !c.isEndpoint).length;
        const asleepCnt = Object.values(nextCogs).filter((c) => c.state === "endpoint_asleep").length;
        const onlineW = snapshot.summary.onlineWorkerNodes ?? snapshot.summary.onlineNodes;
        const totalW = snapshot.summary.workerNodes ?? snapshot.summary.totalNodes;
        state.lastMood = anomalies.length ? "degraded" : offlineAccepted > 0 ? "adapted" : "healthy";
        state.lastHeadline = anomalies.length
          ? `${anomalies.length} anomaly detected across ${onlineW}/${totalW} cloud cogs`
          : `${onlineW}/${totalW} cloud cogs online${asleepCnt ? ` · ${asleepCnt} endpoint${asleepCnt === 1 ? "" : "s"} asleep` : ""}${offlineAccepted ? ` (${offlineAccepted} accepted absent)` : ""}`;
      }
      persistState();
      if (Array.isArray(events) && events.length > 0) {
        for (const ev of events) {
          publishBusEvent("cog_state", {
            summary: ev.message,
            data: {
              eventType: ev.type,
              nodeId: ev.nodeId,
              fromState: ev.fromState || null,
              message: ev.message,
              cog: nextCogs[ev.nodeId] || null,
              summary: snapshot.summary,
              priority: ev.type === "cog_went_offline" ? "normal" : "low",
            },
          });
        }
      }
      return { snapshot, prevSnapshot, events, anomalies };
    } finally {
      sampleInFlight = false;
    }
  }

  async function runSweep({ trigger = "manual", dryRun = false, model = null, preEvaluated = null } = {}) {
    if (sweepInFlight) {
      return { ok: false, busy: true, error: "A Guardian sweep is already in progress" };
    }
    const agyAvailable = Boolean(agyCore && agyCore.isAvailable());
    const canTryLocalInit = Boolean(config.preferLocalAi && localAi && typeof localAi.extractJson === "function" && !model);
    if (!agyAvailable && !canTryLocalInit) {
      return { ok: false, error: `'agy' CLI not available on host '${nodeId}'` };
    }

    sweepInFlight = true;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const effectiveDryRun = Boolean(dryRun || config.mode === "dry-run");
    const effectiveModel = String(model || config.model || DEFAULT_CONFIG.model).trim();

    try {
      const evalRes = preEvaluated || (await collectSampleAndEvaluate());
      if (!evalRes) {
        return { ok: false, error: "Could not sample cluster state" };
      }
      const { snapshot, events, anomalies } = evalRes;
      const hasHighSeverity = Array.isArray(anomalies) && anomalies.some((a) => a && a.severity === "high");
      const isManualOrForced = trigger === "manual" || trigger === "manual-cli" || Boolean(model);

      let parsed = null;
      let usedModel = effectiveModel;
      let usedProvider = "agy";
      let aiRes = null;

      // Tier 0: Deterministic rules (0 tokens) for autonomous/periodic sweeps
      if (!isManualOrForced) {
        const det = planDeterministicSweep({
          snapshot,
          cogs: state.cogs,
          events,
          anomalies,
          actionCooldowns: state.actionCooldowns,
          config,
          nowMs: Date.now(),
        });
        if (det && det.handled && det.parsed) {
          parsed = det.parsed;
          usedModel = "deterministic-rules";
          usedProvider = "deterministic";
          aiRes = { ok: true, durationSec: 0 };
        }
      }

      // Tier 1: Local Ollama triage with compact prompt (0 cloud tokens)
      if (!parsed && canTryLocalInit) {
        const localModelName = String(config.localModel || DEFAULT_CONFIG.localModel || "qwen2.5:3b").trim();
        const compactPrompt = buildCompactPrompt({ snapshot, events, anomalies });
        try {
          const localRes = await localAi.extractJson({
            system: "You are Pocket Cloud Guardian. Output ONLY a single valid JSON object matching the requested schema.",
            prompt: compactPrompt,
            model: localModelName,
            timeoutMs: 25000,
            options: { temperature: 0.1, num_ctx: 4096, num_predict: 512 },
          });
          if (localRes && localRes.ok && localRes.data && typeof localRes.data === "object" && (localRes.data.headline || localRes.data.clusterMood || Array.isArray(localRes.data.actions))) {
            parsed = {
              ...localRes.data,
              actions: normalizeLocalAiActions(localRes.data.actions),
            };
            usedModel = `ollama/${localRes.model || localModelName}`;
            usedProvider = "local-ollama";
            aiRes = {
              ok: true,
              durationSec: Number(((localRes.latencyMs || (Date.now() - startMs)) / 1000).toFixed(2)),
            };
          } else {
            log(`[guardian] local-ollama fallback: ${(localRes && localRes.error) || "invalid JSON"}`);
          }
        } catch (localErr) {
          log(`[guardian] local-ollama fallback: ${localErr && localErr.message ? localErr.message : String(localErr)}`);
        }
      }

      // Tier 2: Strict cloud AGY gate
      if (!parsed) {
        if (!isManualOrForced) {
          if (!hasHighSeverity && !config.allowCloudFallbackForMedium) {
            const s = snapshot.summary || {};
            parsed = {
              clusterMood: "degraded",
              headline: `${s.onlineNodes || 0}/${s.totalNodes || 0} cogs online; local AI unavailable, skipped cloud fallback.`,
              narrative: "Local Ollama triage was unavailable for a non-critical anomaly; cloud AGY fallback is gated off to conserve quota.",
              cogAssessments: [],
              actions: [{ type: "noop", reason: "Local AI unavailable; cloud fallback skipped for non-critical anomaly" }],
            };
            usedModel = "deterministic-fallback";
            usedProvider = "deterministic-fallback";
            aiRes = { ok: true, durationSec: Number(((Date.now() - startMs) / 1000).toFixed(2)) };
          } else if (hasHighSeverity) {
            const cloudCooldownMs = Math.max(60, Number(config.cloudAiCooldownSec || 3600)) * 1000;
            const lastCloudMs = state.lastCloudAiRunAt ? Date.parse(state.lastCloudAiRunAt) : 0;
            if (lastCloudMs > 0 && Date.now() - lastCloudMs < cloudCooldownMs) {
              const s = snapshot.summary || {};
              parsed = {
                clusterMood: "degraded",
                headline: `${s.onlineNodes || 0}/${s.totalNodes || 0} cogs online; cloud AI fallback in cooldown.`,
                narrative: "High-severity anomaly seen while cloud AI fallback cooldown is active; skipping redundant cloud call.",
                cogAssessments: [],
                actions: [{ type: "noop", reason: "Cloud AI cooldown active" }],
              };
              usedModel = "deterministic-fallback";
              usedProvider = "deterministic-fallback";
              aiRes = { ok: true, durationSec: Number(((Date.now() - startMs) / 1000).toFixed(2)) };
            }
          }
        }
      }

      if (!parsed) {
        if (!agyAvailable) {
          const errMsg = `Local AI failed and 'agy' CLI not available on host '${nodeId}'`;
          state.lastError = errMsg;
          state.lastAiRunAt = new Date().toISOString();
          persistState();
          return { ok: false, error: errMsg };
        }
        const prompt = buildPrompt({ snapshot, events, anomalies });
        state.lastCloudAiRunAt = new Date().toISOString();
        persistState();
        aiRes = await agyCore.runOneShotPrompt({
          prompt,
          workspace: guardianWorkspace,
          model: effectiveModel,
          mode: "safe",
          disableSlashCommands: true,
          timeoutMs: 60000,
        });
        parsed = aiRes.ok ? extractJsonObject(aiRes.text) : null;
      }

      if (!parsed || (aiRes && !aiRes.ok)) {
        const errMsg = (aiRes && aiRes.error) || "AGY returned unparseable non-JSON output";
        const errRun = {
          id: `grd-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationSec: (aiRes && aiRes.durationSec) ?? Number(((Date.now() - startMs) / 1000).toFixed(2)),
          trigger,
          dryRun: effectiveDryRun,
          model: usedModel,
          provider: usedProvider,
          anomalies,
          mood: state.lastMood,
          headline: `AI sweep failed (${errMsg.slice(0, 70)})`,
          narrative: "",
          cogAssessments: [],
          actionsProposed: [],
          actionsExecuted: [],
          verification: null,
          error: errMsg,
        };
        state.lastError = errMsg;
        state.lastAiRunAt = errRun.finishedAt;
        runs.push(errRun);
        persistState();
        persistRuns();
        const errFingerprint = computeAnomalyFingerprint(anomalies);
        const errEscalation = evaluateEscalation({
          mood: state.lastMood,
          anomalies,
          actionsExecuted: [],
          error: errMsg,
        });
        const escCooldownMs = Math.max(5, Number(config.escalationCooldownMinutes || 360)) * 60000;
        const lastEscMs = state.lastEscalationAt ? Date.parse(state.lastEscalationAt) : 0;
        const isDuplicateErrEscalation = Boolean(
          errFingerprint &&
            errFingerprint === state.lastEscalationFingerprint &&
            lastEscMs > 0 &&
            Date.now() - lastEscMs < escCooldownMs
        );
        if (!isDuplicateErrEscalation) {
          state.lastEscalationFingerprint = errFingerprint;
          state.lastEscalationAt = errRun.finishedAt;
          persistState();
        }
        const errEventData = {
          runId: errRun.id,
          hostNodeId: nodeId,
          trigger,
          dryRun: effectiveDryRun,
          provider: usedProvider,
          model: usedModel,
          durationSec: errRun.durationSec,
          status: "error",
          error: errMsg,
          mood: state.lastMood,
          headline: errRun.headline,
          fingerprint: errFingerprint,
          needsEscalation: errEscalation.needsEscalation,
          escalationSuppressed: isDuplicateErrEscalation,
          escalationReason: errEscalation.reason,
          anomalyCount: Array.isArray(anomalies) ? anomalies.length : 0,
          anomalies: Array.isArray(anomalies) ? anomalies.slice(0, 12) : [],
          mutatingActionsExecuted: 0,
          actionsFailedCount: 0,
          actionsRejectedCount: 0,
          summary: snapshot.summary,
          priority: "high",
        };
        publishBusEvent("sweep", { summary: errRun.headline, data: errEventData });
        if (!isDuplicateErrEscalation) {
          publishBusEvent("escalation", { summary: errRun.headline, data: errEventData });
        }
        publishRetainedState({ needsEscalation: true, summary: snapshot.summary });
        return { ok: false, error: errMsg, run: errRun };
      }

      const rawActions = Array.isArray(parsed.actions) ? parsed.actions : [];
      const peersList = typeof getPeers === "function" ? getPeers() : [];
      const peersById = new Map(peersList.map((p) => [p.nodeId, p]));
      const nowMs = Date.now();
      const maxMutating = Math.max(1, Number(config.maxActionsPerSweep || 3));

      const actionsProposed = [];
      const actionsExecuted = [];
      let mutatingCount = 0;

      for (const rawAct of rawActions) {
        const check = validateGuardianAction(rawAct, {
          snapshot,
          cogs: state.cogs,
          actionCooldowns: state.actionCooldowns,
          config,
          nowMs,
        });
        if (!check.allowed) {
          actionsProposed.push({ ...(rawAct || {}), rejected: true, rejectReason: check.reason });
          actionsExecuted.push({ ...(rawAct || {}), status: "rejected", error: check.reason });
          continue;
        }
        const norm = check.normalized;
        actionsProposed.push(norm);
        if (norm.type === "noop") {
          actionsExecuted.push({ ...norm, status: "noop" });
          continue;
        }
        if (mutatingCount >= maxMutating) {
          actionsExecuted.push({ ...norm, status: "skipped", error: `Exceeded maxActionsPerSweep (${maxMutating})` });
          continue;
        }
        mutatingCount += 1;
        if (effectiveDryRun) {
          actionsExecuted.push({ ...norm, status: "dry_run" });
          continue;
        }
        const execOut = await executeSingleAction(norm, peersById);
        if (execOut.status === "executed") {
          state.actionCooldowns[check.key] = Date.now();
        }
        actionsExecuted.push(execOut);
      }

      let verification = null;
      const didMutate = actionsExecuted.some((a) => a.status === "executed" && a.type !== "accept_absent_cog");
      if (didMutate) {
        await new Promise((r) => setTimeout(r, 2500));
        try {
          const postOv = await getOverview();
          const postSnap = extractCompactSnapshot(postOv);
          verification = {
            ts: postSnap.ts,
            beforeOnline: snapshot.summary.onlineNodes,
            afterOnline: postSnap.summary.onlineNodes,
            beforeAvailRamMB: snapshot.summary.availRamMB,
            afterAvailRamMB: postSnap.summary.availRamMB,
            beforeOrphans: snapshot.summary.totalOrphans,
            afterOrphans: postSnap.summary.totalOrphans,
            beforeAlerts: snapshot.summary.alertCount,
            afterAlerts: postSnap.summary.alertCount,
          };
        } catch (vErr) {
          verification = { error: vErr.message };
        }
      }

      const finishedAt = new Date().toISOString();
      const mood = String(parsed.clusterMood || "healthy").toLowerCase();
      const headline = String(parsed.headline || "Cluster health checked").slice(0, 180);
      const narrative = String(parsed.narrative || "").slice(0, 1500);
      const cogAssessments = Array.isArray(parsed.cogAssessments) ? parsed.cogAssessments.slice(0, 20) : [];

      const runRec = {
        id: `grd-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
        startedAt,
        finishedAt,
        durationSec: (aiRes && aiRes.durationSec) ?? Number(((Date.now() - startMs) / 1000).toFixed(2)),
        trigger,
        dryRun: effectiveDryRun,
        model: usedModel,
        provider: usedProvider,
        anomalies,
        mood,
        headline,
        narrative,
        cogAssessments,
        actionsProposed,
        actionsExecuted,
        verification,
        error: null,
      };

      state.lastMood = mood;
      state.lastHeadline = headline;
      state.lastNarrative = narrative;
      state.lastError = null;
      state.lastAiRunAt = finishedAt;
      state.lastAnomalyFingerprint = computeAnomalyFingerprint(anomalies);
      if (!state.anomalyCooldowns || typeof state.anomalyCooldowns !== "object") {
        state.anomalyCooldowns = {};
      }
      const finishedMs = Date.parse(finishedAt) || Date.now();
      for (const a of anomalies || []) {
        const ak = computeAnomalyKey(a);
        if (ak) state.anomalyCooldowns[ak] = finishedMs;
      }
      if (trigger === "periodic" || trigger === "manual") {
        state.lastPeriodicAiAt = finishedAt;
      }
      runs.push(runRec);
      persistState();
      persistRuns();
      const mutatingActionsExecuted = actionsExecuted.filter(
        (a) => a && a.status === "executed" && a.type !== "accept_absent_cog"
      ).length;
      const actionsFailedCount = actionsExecuted.filter((a) => a && a.status === "failed").length;
      const actionsRejectedCount = actionsExecuted.filter((a) => a && a.status === "rejected").length;
      const highSeverityCount = Array.isArray(anomalies)
        ? anomalies.filter((a) => a && a.severity === "high").length
        : 0;
      const escalation = evaluateEscalation({
        mood,
        anomalies,
        actionsExecuted,
        error: null,
      });
      const escCooldownMs = Math.max(5, Number(config.escalationCooldownMinutes || 360)) * 60000;
      const lastEscMs = state.lastEscalationAt ? Date.parse(state.lastEscalationAt) : 0;
      const fp = state.lastAnomalyFingerprint;
      let isDuplicateEscalation = false;
      if (escalation.needsEscalation) {
        isDuplicateEscalation = Boolean(
          fp &&
            fp === state.lastEscalationFingerprint &&
            escalation.reason !== "remediation_failed" &&
            lastEscMs > 0 &&
            Date.now() - lastEscMs < escCooldownMs
        );
        if (!isDuplicateEscalation) {
          state.lastEscalationFingerprint = fp;
          state.lastEscalationAt = finishedAt;
          persistState();
        }
      } else if (state.lastEscalationFingerprint || state.lastEscalationAt) {
        state.lastEscalationFingerprint = "";
        state.lastEscalationAt = null;
        persistState();
      }
      const sweepPayload = {
        runId: runRec.id,
        hostNodeId: nodeId,
        trigger,
        dryRun: effectiveDryRun,
        provider: usedProvider,
        model: usedModel,
        durationSec: runRec.durationSec,
        mood,
        headline,
        narrative,
        fingerprint: state.lastAnomalyFingerprint,
        needsEscalation: escalation.needsEscalation,
        escalationSuppressed: isDuplicateEscalation,
        escalationReason: escalation.reason,
        anomalyCount: Array.isArray(anomalies) ? anomalies.length : 0,
        highSeverityCount,
        anomalies: Array.isArray(anomalies) ? anomalies.slice(0, 12) : [],
        actionsExecutedCount: actionsExecuted.length,
        mutatingActionsExecuted,
        actionsFailedCount,
        actionsRejectedCount,
        actionsExecuted: actionsExecuted.slice(0, 10),
        verification,
        summary: snapshot.summary,
        priority: mood === "critical" ? "high" : "normal",
      };
      publishBusEvent("sweep", { summary: headline, data: sweepPayload });
      if (escalation.needsEscalation && !isDuplicateEscalation) {
        publishBusEvent("escalation", {
          summary: headline,
          data: { ...sweepPayload, priority: "high" },
        });
      }
      publishRetainedState({ needsEscalation: escalation.needsEscalation, summary: snapshot.summary });
      return { ok: true, run: runRec };
    } finally {
      sweepInFlight = false;
    }
  }

  async function schedulerTick() {
    try {
      const evalRes = await collectSampleAndEvaluate();
      if (!evalRes) return;
      if (!config.enabled || config.mode === "off") return;
      const canRunAi = Boolean((agyCore && agyCore.isAvailable()) || (config.preferLocalAi && localAi && typeof localAi.extractJson === "function"));
      if (!canRunAi || sweepInFlight) return;

      const nowMs = Date.now();
      const lastAiMs = state.lastAiRunAt ? Date.parse(state.lastAiRunAt) : 0;
      const lastPeriodicMs = state.lastPeriodicAiAt ? Date.parse(state.lastPeriodicAiAt) : 0;
      const minAiMs = Math.max(60, Number(config.minAiIntervalSec || 300)) * 1000;
      const periodicMs = Math.max(0, Number(config.periodicCheckMinutes || 360)) * 60000;
      const steadyStateMs = Math.max(15, Number(config.steadyStateReevalMinutes || 180)) * 60000;

      if (state.lastError && /invalid model selection|not recognized as a known model/i.test(state.lastError) && nowMs - lastAiMs < Math.max(minAiMs, 30 * 60000)) {
        return;
      }

      if (evalRes.anomalies.length > 0) {
        const highSteadyStateMs = Math.max(5, Number(config.highSeveritySteadyStateReevalMinutes || 60)) * 60000;
        const dueAnomalies = evalRes.anomalies.filter((a) => {
          const k = computeAnomalyKey(a);
          if (!k) return true;
          const lastSeen = Number((state.anomalyCooldowns && state.anomalyCooldowns[k]) || 0);
          const winMs = a && a.severity === "high" ? highSteadyStateMs : steadyStateMs;
          return !lastSeen || nowMs - lastSeen >= winMs;
        });
        if (dueAnomalies.length > 0 && nowMs - lastAiMs >= minAiMs) {
          await runSweep({ trigger: "anomaly", dryRun: config.mode === "dry-run", preEvaluated: evalRes });
        }
      } else if (periodicMs > 0 && nowMs - lastPeriodicMs >= periodicMs && nowMs - lastAiMs >= minAiMs) {
        await runSweep({ trigger: "periodic", dryRun: config.mode === "dry-run", preEvaluated: evalRes });
      }
    } catch (err) {
      log(`[guardian] tick error: ${err.message}`);
    }
  }

  function start() {
    const canRunAi = Boolean((agyCore && agyCore.isAvailable()) || (config.preferLocalAi && localAi));
    if (!canRunAi) return;
    stop();
    const intervalMs = Math.max(30, Number(config.sampleIntervalSec || 120)) * 1000;
    startupTimer = setTimeout(() => {
      schedulerTick().catch(() => {});
    }, 15000);
    if (startupTimer.unref) startupTimer.unref();
    timer = setInterval(() => {
      schedulerTick().catch(() => {});
    }, intervalMs);
    if (timer.unref) timer.unref();
    log(`[guardian] Started on '${nodeId}' (mode=${config.mode}, sample=${config.sampleIntervalSec}s, grace=${config.absenceGraceMinutes}m, preferLocalAi=${Boolean(config.preferLocalAi)})`);
  }

  function stop() {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function updateConfig(patch = {}) {
    const next = { ...config };
    if (typeof patch.enabled === "boolean") next.enabled = patch.enabled;
    if (typeof patch.preferLocalAi === "boolean") next.preferLocalAi = patch.preferLocalAi;
    if (typeof patch.allowCloudFallbackForMedium === "boolean") next.allowCloudFallbackForMedium = patch.allowCloudFallbackForMedium;
    if (typeof patch.localModel === "string" && patch.localModel.trim()) next.localModel = patch.localModel.trim();
    if (["auto", "dry-run", "off"].includes(patch.mode)) next.mode = patch.mode;
    if (typeof patch.model === "string" && patch.model.trim()) next.model = patch.model.trim();
    for (const [k, min, max] of [
      ["sampleIntervalSec", 30, 3600],
      ["minAiIntervalSec", 60, 86400],
      ["cloudAiCooldownSec", 60, 86400],
      ["steadyStateReevalMinutes", 15, 1440],
      ["highSeveritySteadyStateReevalMinutes", 5, 1440],
      ["escalationCooldownMinutes", 5, 10080],
      ["periodicCheckMinutes", 0, 10080],
      ["absenceGraceMinutes", 1, 1440],
      ["singletonFailoverOfflineMinutes", 1, 120],
      ["actionCooldownSec", 60, 86400],
      ["maxActionsPerSweep", 1, 10],
    ]) {
      if (patch[k] !== undefined && !Number.isNaN(Number(patch[k]))) {
        next[k] = Math.min(max, Math.max(min, Math.round(Number(patch[k]))));
      }
    }
    const intervalChanged = next.sampleIntervalSec !== config.sampleIntervalSec;
    config = next;
    persistConfig();
    if (intervalChanged && timer) start();
    publishRetainedState();
    return { ok: true, config };
  }

  function acceptAbsentCog(targetNodeId, reason = "Accepted by operator (unplugged / moved on)") {
    const prev = state.cogs[targetNodeId] || { nodeId: targetNodeId, offlineSince: new Date().toISOString() };
    state.cogs[targetNodeId] = {
      ...prev,
      nodeId: targetNodeId,
      state: "absent_accepted",
      acceptedAbsentAt: new Date().toISOString(),
      acceptedReason: String(reason || "Accepted absent"),
    };
    persistState();
    publishRetainedState();
    return { ok: true, cog: state.cogs[targetNodeId] };
  }

  function resetCog(targetNodeId) {
    if (state.cogs[targetNodeId]) {
      delete state.cogs[targetNodeId];
      persistState();
    }
    return { ok: true, nodeId: targetNodeId };
  }

  function getStatus() {
    const latestSnap = history.length ? history[history.length - 1] : null;
    const latestRun = runs.length ? runs[runs.length - 1] : null;
    let mqttMeta = { connected: false, activeHost: null, txCount: 0 };
    if (bus && typeof bus.getSnapshot === "function") {
      try {
        const snap = bus.getSnapshot() || {};
        mqttMeta = {
          connected: Boolean(snap.connected),
          activeHost: snap.activeHost || null,
          txCount: Number(snap.txCount) || 0,
        };
      } catch {}
    }
    return {
      ok: true,
      available: Boolean(agyCore && agyCore.isAvailable()),
      hostNodeId: nodeId,
      mqtt: mqttMeta,
      config,
      sweepInFlight,
      state: {
        lastMood: state.lastMood,
        lastHeadline: state.lastHeadline,
        lastNarrative: state.lastNarrative,
        lastAiRunAt: state.lastAiRunAt,
        lastCloudAiRunAt: state.lastCloudAiRunAt,
        lastPeriodicAiAt: state.lastPeriodicAiAt,
        lastEscalationFingerprint: state.lastEscalationFingerprint,
        lastEscalationAt: state.lastEscalationAt,
        lastSampleAt: state.lastSampleAt,
        lastError: state.lastError,
        cogs: state.cogs,
      },
      latestSnapshot: latestSnap,
      latestRun,
      historyCount: history.length,
      runsCount: runs.length,
    };
  }

  function getHistory(limit = 48) {
    const n = Math.min(MAX_HISTORY, Math.max(1, parseInt(limit || "48", 10) || 48));
    return { ok: true, hostNodeId: nodeId, total: history.length, snapshots: history.slice(-n) };
  }

  function getRuns(limit = 20) {
    const n = Math.min(MAX_RUNS, Math.max(1, parseInt(limit || "20", 10) || 20));
    return { ok: true, hostNodeId: nodeId, total: runs.length, runs: runs.slice(-n).reverse() };
  }

  return {
    start,
    stop,
    sampleNow: collectSampleAndEvaluate,
    runSweep,
    getStatus,
    getHistory,
    getRuns,
    updateConfig,
    acceptAbsentCog,
    resetCog,
  };
}

function parseProcStatPpid(statStr) {
  if (!statStr || typeof statStr !== "string") return 0;
  const rp = statStr.lastIndexOf(")");
  if (rp === -1) return 0;
  const fields = statStr.slice(rp + 2).trim().split(/\s+/);
  return parseInt(fields[1], 10) || 0;
}

function isLeakedTermuxApiProcess(cmd, ppid) {
  if (!cmd) return false;
  if (cmd.includes("libexec/termux-api")) return true;
  if (cmd.includes("com.termux.api/.TermuxApiReceiver") && ppid === 1) return true;
  return false;
}

function isLeakedTermuxDbusProcess(cmd, ppid) {
  if (!cmd || ppid !== 1) return false;
  return /\bdbus-daemon\b/.test(cmd) && cmd.includes("--session") && cmd.includes("--fork");
}

function computeHealthAlerts({ mem, disk, battery, orphanTermuxApiCount, reclaimable, platform = null }) {
  const alerts = [];
  if ((orphanTermuxApiCount || 0) >= 3) {
    alerts.push({
      level: orphanTermuxApiCount >= 20 ? "crit" : "warn",
      code: "ORPHAN_PROCESSES",
      message: `${orphanTermuxApiCount} leaked termux-api processes`,
      action: "cleanup",
    });
  }
  if (
    mem &&
    isSwapUnderPressure({
      swapUsedPct: mem.swapUsedPct || 0,
      swapUsedMB: mem.swapUsedMB || 0,
      availableMB: mem.availableMB,
      totalMB: mem.totalMB || 0,
      platform,
    })
  ) {
    alerts.push({
      level: "warn",
      code: "HIGH_SWAP",
      message: `High swap usage (${(mem.swapUsedMB / 1024).toFixed(1)} GB / ${mem.swapUsedPct}%)`,
      action: "cleanup",
    });
  }
  if (mem && typeof mem.availableMB === "number") {
    const totalMB = typeof mem.totalMB === "number" && mem.totalMB > 0 ? mem.totalMB : 0;
    const warnMB = totalMB > 0 ? Math.min(768, Math.round(totalMB * 0.15)) : 768;
    const critMB = totalMB > 0 ? Math.min(384, Math.round(totalMB * 0.08)) : 384;
    if (mem.availableMB < warnMB) {
      alerts.push({
        level: mem.availableMB < critMB ? "crit" : "warn",
        code: "LOW_RAM",
        message: `Low free RAM (${mem.availableMB} MB free)`,
        action: "cleanup",
      });
    }
  }
  if (disk && typeof disk.usePct === "number" && disk.usePct >= 85) {
    alerts.push({
      level: disk.usePct >= 93 ? "crit" : "warn",
      code: "LOW_DISK",
      message: `Storage ${disk.usePct}% full (${disk.availMB} MB free)`,
      action: "cleanup",
    });
  }
  if (battery && typeof battery.temperature === "number" && battery.temperature >= 45) {
    alerts.push({
      level: battery.temperature >= 49 ? "crit" : "warn",
      code: "HIGH_TEMP",
      message: `Warm battery (${battery.temperature}°C)`,
      action: "inspect",
    });
  }
  if (battery && typeof battery.percentage === "number" && battery.percentage <= 25) {
    const plugged = battery.plugged && battery.plugged !== "UNPLUGGED";
    alerts.push({
      level: battery.percentage <= 15 ? "crit" : "warn",
      code: "LOW_BATTERY",
      message: `Battery ${battery.percentage}%${plugged ? " (check charger/cable)" : ""}`,
      action: "inspect",
    });
  }
  if (reclaimable && (reclaimable.totalReclaimableMB || 0) >= 50) {
    alerts.push({
      level: "info",
      code: "CACHE_BLOAT",
      message: `${reclaimable.totalReclaimableMB} MB reclaimable caches`,
      action: "cleanup",
    });
  }
  return alerts;
}

module.exports = {
  createGuardian,
  shouldRunGuardianHost,
  isEligibleGuardianPeer,
  extractCompactSnapshot,
  updateCogLifecycle,
  extractJsonObject,
  validateGuardianAction,
  computeAnomalyKey,
  computeAnomalyFingerprint,
  planDeterministicSweep,
  isSwapUnderPressure,
  evaluateEscalation,
  parseProcStatPpid,
  isLeakedTermuxApiProcess,
  isLeakedTermuxDbusProcess,
  parseLinuxBatteryReading,
  computeHealthAlerts,
  GUARDIAN_MQTT_TOPICS,
  SINGLETON_APPS,
  FORBIDDEN_RESTART_SERVICES,
};
