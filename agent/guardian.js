"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const MAX_HISTORY = 72;
const MAX_RUNS = 30;
const SINGLETON_APPS = new Set(["node-red", "mosquitto", "zigbee2mqtt"]);
const CORE_SERVICES = new Set([
  "sshd",
  "cluster-agent",
  "mdns-responder",
  "cluster-watchdog",
  "pocket-cloud-agent",
]);
const SAFE_RESTART_SERVICES = new Set([
  "waymark",
  "mdns-responder",
  "cluster-watchdog",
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

const DEFAULT_CONFIG = {
  enabled: true,
  mode: "auto", // "auto" | "dry-run" | "off"
  model: process.env.GUARDIAN_MODEL || "gemini-3.8-flash-low",
  sampleIntervalSec: 120,
  minAiIntervalSec: 300,
  periodicCheckMinutes: 360,
  absenceGraceMinutes: 15,
  singletonFailoverOfflineMinutes: 4,
  actionCooldownSec: 1800,
  maxActionsPerSweep: 3,
};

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

    return {
      nodeId: n.nodeId,
      online: Boolean(n.online),
      platform: plat,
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
      offlineNodes: s.offlineNodes || nodes.filter((x) => !x.online).length,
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

      const warnOrCrit = (n.alerts || []).filter((a) => a.level === "warn" || a.level === "crit");
      const bridgeDown = n.platform === "android" && n.bridgeAvailable === false;
      const severeSwap = (n.swapUsedPct || 0) >= 75;
      const severeDisk = (n.diskUsedPct || 0) >= 90;
      const severeTemp = n.batteryTempC != null && n.batteryTempC >= 43;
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
  if (type === "post_brainstorm_note") return `${type}:${String(action.title || "").toLowerCase().slice(0, 60)}`;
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
  const effectiveCooldownMs = type === "post_brainstorm_note" ? Math.max(cooldownMs, 24 * 3600 * 1000) : cooldownMs;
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
    if (!target || !target.online || target.platform !== "android") {
      return { allowed: false, reason: `Invalid or offline failover target '${targetNodeId}'` };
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

  if (type === "post_brainstorm_note") {
    const title = String(action.title || "").trim().slice(0, 100);
    const body = String(action.body || "").trim().slice(0, 1500);
    if (!title || !body) {
      return { allowed: false, reason: "post_brainstorm_note requires title and body" };
    }
    return {
      allowed: true,
      key,
      normalized: {
        type,
        title,
        body,
        reason: String(action.reason || "Notify user of recurring issue"),
      },
    };
  }

  return { allowed: false, reason: `Unsupported Guardian action type '${type}'` };
}

function summarizeTrends(history, current) {
  const recent = history.slice(-6);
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
    current,
  };
}

function createGuardian({
  clusterDir,
  nodeId,
  agyCore,
  getOverview,
  getPeers,
  fetchPeer,
  runLocalCleanup,
  ideasStore,
  replicateIdeas,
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
  let history = (() => {
    const raw = readJsonSafe(historyFile, []);
    return Array.isArray(raw) ? raw.slice(-MAX_HISTORY) : [];
  })();
  let state = (() => {
    const raw = readJsonSafe(stateFile, null);
    return {
      cogs: (raw && raw.cogs) || {},
      actionCooldowns: (raw && raw.actionCooldowns) || {},
      lastAiRunAt: (raw && raw.lastAiRunAt) || null,
      lastPeriodicAiAt: (raw && raw.lastPeriodicAiAt) || null,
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

  function buildPrompt({ snapshot, events, anomalies }) {
    const trends = summarizeTrends(history, snapshot);
    const recentRuns = runs.slice(-3).map((r) => ({
      ts: r.finishedAt || r.startedAt,
      trigger: r.trigger,
      mood: r.mood,
      headline: r.headline,
      actions: (r.actionsExecuted || []).map((a) => ({ type: a.type, target: a.nodeId || a.app || "cluster", status: a.status })),
    }));

    const schemaHint = {
      clusterMood: "healthy | recovering | adapted | degraded | critical",
      headline: "One concise calm sentence (< 110 chars) summarizing fleet health",
      narrative: "2-4 sentences explaining current vs historical metrics and why you chose these actions (or noop)",
      cogAssessments: [{ nodeId: "...", assessment: "healthy|roaming|transient_blip|absent_accepted|needs_heal", note: "..." }],
      actions: [
        { type: "cleanup_node", nodeId: "...", includePrevBackups: false, reason: "..." },
        { type: "restart_service", nodeId: "...", service: "waymark|mdns-responder|cluster-watchdog", reason: "..." },
        { type: "reconnect_tailscale", nodeId: "...", reason: "..." },
        { type: "failover_singleton", app: "node-red|mosquitto|zigbee2mqtt", targetNodeId: "android-...", reason: "..." },
        { type: "accept_absent_cog", nodeId: "...", reason: "..." },
        { type: "post_brainstorm_note", title: "...", body: "...", reason: "..." },
        { type: "noop", reason: "..." },
      ],
    };

    return [
      "CRITICAL: Do NOT call any tools, read any files, or run any commands. Analyze ONLY the JSON telemetry embedded in this prompt and reply immediately with a single JSON object.",
      "You are Pocket Cloud Guardian, the calm autonomous self-healing steward for this home compute cluster (rooted/unrooted Android phones + Linux servers).",
      "PHILOSOPHY ('Society of Cogs'):",
      "- The cluster is like a society — nodes are just cogs in the machine.",
      "- Sometimes a phone gets unplugged, runs out of battery, travels on iPhone Personal Hotspot (roaming), or dies permanently, and society moves on.",
      "- NEVER panic or thrash over an offline/missing cog. If a node is offline without holding a stranded singleton, either leave it briefly as missing_transient or calmly run accept_absent_cog so the cluster moves on without nagging.",
      "- Only propose surgical, high-confidence actions on ONLINE nodes when metrics or history show real issues (e.g., orphan termux-api leaks >= 3, swap >= 75%, >= 300MB cache bloat, crashed app/watchdog service, missing Tailscale on an online phone) OR failover_singleton if an offline cog stranded node-red/mosquitto/zigbee2mqtt.",
      "- NEVER restart cluster-agent or sshd.",
      "- When all live cogs are healthy and absent ones are already adapted to, return a single noop action.",
      "",
      "OUTPUT CONTRACT: Reply with ONLY a single valid JSON object matching this shape (no markdown outside JSON):",
      JSON.stringify(schemaHint),
      "",
      "ANOMALIES & EVENTS THIS CYCLE:",
      JSON.stringify({ events, anomalies }),
      "",
      "COG LIFECYCLE STATE:",
      JSON.stringify(state.cogs),
      "",
      "RECENT GUARDIAN SWEEPS (for memory):",
      JSON.stringify(recentRuns),
      "",
      "HEALTH METRIC HISTORY (6 recent snapshots + CURRENT):",
      JSON.stringify(trends),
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
    if (type === "post_brainstorm_note" && ideasStore) {
      try {
        const snap = ideasStore.getSnapshot();
        const notesTitle = "Guardian Diagnostic Notes & Hardware Alerts";
        let targetIdea = (snap.ideas || []).find(
          (i) => i.title === notesTitle || (Array.isArray(i.tags) && i.tags.includes("guardian-log"))
        );
        const noteText = `**${act.title}**\n${act.body}`;
        if (!targetIdea) {
          targetIdea = ideasStore.createIdea({
            title: notesTitle,
            summary: "Automated observations logged by Pocket Cloud Guardian when an issue needs physical inspection.",
            category: "infra",
            priority: "medium",
            status: "discussing",
            author: "agent",
            authorName: "Pocket Cloud Guardian",
            tags: ["guardian", "guardian-log", "self-healing"],
          });
        }
        ideasStore.addComment(targetIdea.id, {
          author: "agent",
          authorName: "Pocket Cloud Guardian",
          text: noteText,
        });
        if (typeof replicateIdeas === "function") {
          await replicateIdeas(ideasStore.getSnapshot()).catch(() => {});
        }
        return { ...act, status: "executed", detail: `Posted note to Brainstorm card '${targetIdea.id}'` };
      } catch (err) {
        return { ...act, status: "failed", error: err.message };
      }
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
        const offlineAccepted = Object.values(nextCogs).filter((c) => c.state === "absent_accepted").length;
        state.lastMood = anomalies.length ? "degraded" : offlineAccepted > 0 ? "adapted" : "healthy";
        state.lastHeadline = anomalies.length
          ? `${anomalies.length} anomaly detected across ${snapshot.summary.onlineNodes}/${snapshot.summary.totalNodes} cogs`
          : `${snapshot.summary.onlineNodes}/${snapshot.summary.totalNodes} cogs online${offlineAccepted ? ` (${offlineAccepted} accepted absent)` : ""}`;
      }
      persistState();
      return { snapshot, prevSnapshot, events, anomalies };
    } finally {
      sampleInFlight = false;
    }
  }

  async function runSweep({ trigger = "manual", dryRun = false, model = null, preEvaluated = null } = {}) {
    if (sweepInFlight) {
      return { ok: false, busy: true, error: "A Guardian sweep is already in progress" };
    }
    if (!agyCore || !agyCore.isAvailable()) {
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
      const prompt = buildPrompt({ snapshot, events, anomalies });

      const aiRes = await agyCore.runOneShotPrompt({
        prompt,
        workspace: guardianWorkspace,
        model: effectiveModel,
        mode: "safe",
        disableSlashCommands: true,
        timeoutMs: 60000,
      });

      const parsed = aiRes.ok ? extractJsonObject(aiRes.text) : null;
      if (!aiRes.ok || !parsed) {
        const errMsg = aiRes.error || "AGY returned unparseable non-JSON output";
        const errRun = {
          id: `grd-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationSec: aiRes.durationSec ?? Number(((Date.now() - startMs) / 1000).toFixed(2)),
          trigger,
          dryRun: effectiveDryRun,
          model: effectiveModel,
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
        durationSec: aiRes.durationSec ?? Number(((Date.now() - startMs) / 1000).toFixed(2)),
        trigger,
        dryRun: effectiveDryRun,
        model: effectiveModel,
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
      if (trigger === "periodic" || trigger === "manual") {
        state.lastPeriodicAiAt = finishedAt;
      }
      runs.push(runRec);
      persistState();
      persistRuns();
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
      if (!agyCore || !agyCore.isAvailable() || sweepInFlight) return;

      const nowMs = Date.now();
      const lastAiMs = state.lastAiRunAt ? Date.parse(state.lastAiRunAt) : 0;
      const lastPeriodicMs = state.lastPeriodicAiAt ? Date.parse(state.lastPeriodicAiAt) : 0;
      const minAiMs = Math.max(60, Number(config.minAiIntervalSec || 300)) * 1000;
      const periodicMs = Math.max(0, Number(config.periodicCheckMinutes || 360)) * 60000;

      if (evalRes.anomalies.length > 0 && nowMs - lastAiMs >= minAiMs) {
        await runSweep({ trigger: "anomaly", dryRun: config.mode === "dry-run", preEvaluated: evalRes });
      } else if (periodicMs > 0 && nowMs - lastPeriodicMs >= periodicMs && nowMs - lastAiMs >= minAiMs) {
        await runSweep({ trigger: "periodic", dryRun: config.mode === "dry-run", preEvaluated: evalRes });
      }
    } catch (err) {
      log(`[guardian] tick error: ${err.message}`);
    }
  }

  function start() {
    if (!agyCore || !agyCore.isAvailable()) return;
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
    log(`[guardian] Started on '${nodeId}' (mode=${config.mode}, sample=${config.sampleIntervalSec}s, grace=${config.absenceGraceMinutes}m)`);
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
    if (["auto", "dry-run", "off"].includes(patch.mode)) next.mode = patch.mode;
    if (typeof patch.model === "string" && patch.model.trim()) next.model = patch.model.trim();
    for (const [k, min, max] of [
      ["sampleIntervalSec", 30, 3600],
      ["minAiIntervalSec", 60, 86400],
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
    return {
      ok: true,
      available: Boolean(agyCore && agyCore.isAvailable()),
      hostNodeId: nodeId,
      config,
      sweepInFlight,
      state: {
        lastMood: state.lastMood,
        lastHeadline: state.lastHeadline,
        lastNarrative: state.lastNarrative,
        lastAiRunAt: state.lastAiRunAt,
        lastPeriodicAiAt: state.lastPeriodicAiAt,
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

module.exports = {
  createGuardian,
  extractCompactSnapshot,
  updateCogLifecycle,
  extractJsonObject,
  validateGuardianAction,
  SINGLETON_APPS,
  FORBIDDEN_RESTART_SERVICES,
};
