"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { REPO_ROOT, nodeRequest, isUserEndpoint } = require("./cluster");
const { getFleetStatus } = require("./ops");

const SHEDDABLE_APPS = [
  "home-hub",
  "mqtt-profiler",
  "vision-worker",
  "vision-lab",
  "game-caster",
  "knowledge-graph",
  "waymark",
];

const CORE_PROTECTED_SERVICES = new Set([
  "sshd",
  "cluster-agent",
  "mdns-responder",
  "cluster-watchdog",
  "pocket-cloud-agent",
]);

const SINGLETON_SERVICES = new Set(["mosquitto", "zigbee2mqtt", "node-red"]);

const SINGLETON_FAILOVER_SCRIPTS = {
  mosquitto: "./scripts/mqtt-ctl.sh failover",
  zigbee2mqtt: "./scripts/zigbee2mqtt-ctl.sh failover",
  "node-red": "./scripts/node-red-ctl.sh failover",
};

const DEFAULT_POLICY = {
  criticalShedPct: 35,
  lowShedPct: 65,
  dischargingShedPct: 80,
  rejoinPct: 82,
  criticalTempC: 42,
  coolTempC: 38,
  lowRamShedMB: 1100,
  rejoinRamMB: 1400,
  highSwapShedPct: 75,
  rejoinSwapPct: 68,
  minActiveCarriers: 2,
  maxActiveCarriers: 3,
  rotationIntervalHours: 4,
};

const DEFAULT_STATE_PATH = path.join(REPO_ROOT, ".cluster", "battery-balancer-state.json");

function readStateSafe(statePath = DEFAULT_STATE_PATH) {
  try {
    if (!fs.existsSync(statePath)) return { nodes: {}, lastRunAt: null };
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object"
      ? { nodes: parsed.nodes || {}, lastRunAt: parsed.lastRunAt || null }
      : { nodes: {}, lastRunAt: null };
  } catch {
    return { nodes: {}, lastRunAt: null };
  }
}

function writeStateAtomic(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, statePath);
}

function getBatteryInfo(entry) {
  const b = entry && entry.status && entry.status.battery;
  const pct = b && typeof b.percentage === "number" ? b.percentage : null;
  const tempC = b && typeof b.temperature === "number" ? b.temperature : null;
  const status = b && b.status ? String(b.status).toUpperCase() : "UNKNOWN";
  const plugged = b && b.plugged ? String(b.plugged).toUpperCase() : "UNKNOWN";
  return { pct, tempC, status, plugged };
}

function getMemoryInfo(entry) {
  const mem = (entry && entry.status && entry.status.mem) || null;
  if (!mem || typeof mem !== "object") {
    return { totalMB: 0, availableMB: null, swapUsedPct: null };
  }
  const totalMB = typeof mem.totalMB === "number" && Number.isFinite(mem.totalMB) && mem.totalMB > 0 ? mem.totalMB : 0;
  const rawAvail = mem.availableMB ?? mem.freeMB;
  const availableMB = typeof rawAvail === "number" && Number.isFinite(rawAvail) ? rawAvail : null;
  let swapUsedPct = null;
  if (typeof mem.swapUsedPct === "number" && Number.isFinite(mem.swapUsedPct)) {
    swapUsedPct = mem.swapUsedPct;
  } else if (
    typeof mem.swapTotalMB === "number" &&
    Number.isFinite(mem.swapTotalMB) &&
    mem.swapTotalMB > 0 &&
    typeof mem.swapUsedMB === "number" &&
    Number.isFinite(mem.swapUsedMB)
  ) {
    swapUsedPct = Math.round((mem.swapUsedMB / mem.swapTotalMB) * 100);
  } else if (mem.swapUsedMB === 0) {
    swapUsedPct = 0;
  }
  return { totalMB, availableMB, swapUsedPct };
}

function getRamThresholds(totalMB, policy = DEFAULT_POLICY) {
  const lowRamLimit = totalMB > 0 ? Math.min(policy.lowRamShedMB, Math.round(totalMB * 0.22)) : policy.lowRamShedMB;
  const rejoinRamLimit = totalMB > 0 ? Math.min(policy.rejoinRamMB, Math.round(totalMB * 0.28)) : policy.rejoinRamMB;
  return { lowRamLimit, rejoinRamLimit };
}

function isAndroidWebPhone(entry) {
  if (!entry) return false;
  if (isUserEndpoint(entry.inventory || entry.status || entry)) return false;
  const inv = entry.inventory || {};
  const st = entry.status || {};
  const platform = st.platform || inv.platform || ((entry.nodeId || "").startsWith("android-") ? "android" : "linux");
  if (platform !== "android") return false;
  const roles = Array.isArray(st.roles) ? st.roles : Array.isArray(inv.roles) ? inv.roles : [];
  if (roles.includes("web")) return true;
  const svcs = Array.isArray(st.services) ? st.services : [];
  return svcs.some((s) => s && SHEDDABLE_APPS.includes(s.name));
}

function classifyPhone(entry, prevNodeState, policy, hasRestedPeer) {
  const { pct, tempC, status } = getBatteryInfo(entry);
  const { totalMB, availableMB, swapUsedPct } = getMemoryInfo(entry);
  const { lowRamLimit, rejoinRamLimit } = getRamThresholds(totalMB, policy);
  const effectivePct = pct === null ? 80 : pct;
  const effectiveTemp = tempC === null ? 30 : tempC;
  const wasResting = Boolean(prevNodeState && prevNodeState.mode && prevNodeState.mode !== "active");

  if (effectivePct <= policy.criticalShedPct || effectiveTemp >= policy.criticalTempC) {
    return {
      eligibility: "critical_shed",
      reason:
        effectiveTemp >= policy.criticalTempC
          ? `thermal ${effectiveTemp}C >= ${policy.criticalTempC}C`
          : `battery ${effectivePct}% <= ${policy.criticalShedPct}%`,
    };
  }

  const isLowRam = availableMB !== null && availableMB < lowRamLimit;
  const isSwapPressured =
    swapUsedPct !== null &&
    swapUsedPct >= policy.highSwapShedPct &&
    (availableMB === null || availableMB < Math.max(rejoinRamLimit, 1536));
  if (isLowRam || isSwapPressured) {
    const reasons = [];
    if (isLowRam) reasons.push(`low RAM ${availableMB}MB (< ${lowRamLimit}MB)`);
    if (isSwapPressured) reasons.push(`swap ${swapUsedPct}%`);
    return {
      eligibility: "low_ram_shed",
      reason: reasons.join(", "),
    };
  }

  const ramHysteresis = availableMB !== null && availableMB < rejoinRamLimit;
  const swapHysteresis =
    swapUsedPct !== null &&
    swapUsedPct >= policy.rejoinSwapPct &&
    (availableMB === null || availableMB < 1536);
  if (
    wasResting &&
    (effectivePct < policy.rejoinPct || effectiveTemp >= policy.coolTempC || ramHysteresis || swapHysteresis)
  ) {
    const reasons = [];
    if (effectiveTemp >= policy.coolTempC) reasons.push(`cooling ${effectiveTemp}C (rejoin < ${policy.coolTempC}C)`);
    else if (effectivePct < policy.rejoinPct) reasons.push(`charging ${effectivePct}% (rejoin >= ${policy.rejoinPct}%)`);
    if (ramHysteresis) reasons.push(`RAM recovering ${availableMB}MB (rejoin >= ${rejoinRamLimit}MB)`);
    if (swapHysteresis) reasons.push(`swap recovering ${swapUsedPct}% (rejoin < ${policy.rejoinSwapPct}%)`);
    return {
      eligibility: "resting_hysteresis",
      reason: reasons.join(", "),
    };
  }

  if (effectivePct < policy.lowShedPct) {
    return {
      eligibility: "low_shed",
      reason: `battery ${effectivePct}% < ${policy.lowShedPct}%`,
    };
  }

  if (status === "DISCHARGING" && effectivePct < policy.dischargingShedPct && hasRestedPeer) {
    return {
      eligibility: "discharging_shed",
      reason: `discharging at ${effectivePct}% < ${policy.dischargingShedPct}%`,
    };
  }

  return { eligibility: "eligible", reason: `healthy (${effectivePct}%, ${effectiveTemp}C)` };
}

/**
 * Score an online Android phone for hosting replicated cluster apps.
 */
function scorePhoneForCarrier(nodeEntry, prevNodeState = {}, policy = DEFAULT_POLICY, nowMs = Date.now(), opts = {}) {
  const { pct, tempC, status } = getBatteryInfo(nodeEntry);
  const battPct = pct === null ? 80 : pct;
  const temp = tempC === null ? 30 : tempC;
  const { totalMB, availableMB, swapUsedPct } = getMemoryInfo(nodeEntry);
  const { rejoinRamLimit } = getRamThresholds(totalMB, policy);
  const st = nodeEntry.status || {};
  const availMB = availableMB ?? 0;
  const cpuPct =
    st.cpu && typeof st.cpu.workloadPct === "number"
      ? st.cpu.workloadPct
      : st.cpu && typeof st.cpu.loadPct === "number"
        ? st.cpu.loadPct
        : 0;

  let score = battPct * 1.5;
  if (temp >= 40) score -= 60;
  else if (temp >= 36) score -= 15;
  score += Math.min(25, availMB / 250);
  if (availableMB !== null && availableMB < rejoinRamLimit) score -= 40;
  if (swapUsedPct !== null && swapUsedPct >= 70) score -= 25;
  score -= Math.min(30, cpuPct * 0.25);
  if (status === "DISCHARGING") score -= 20;

  const isCurrentlyActive = Boolean(prevNodeState && prevNodeState.mode === "active");
  if (isCurrentlyActive) {
    const activeSinceMs = prevNodeState.activeSince ? Date.parse(prevNodeState.activeSince) : 0;
    const elapsedHours = activeSinceMs > 0 ? Math.max(0, (nowMs - activeSinceMs) / 3600000) : 0;
    const rotationDue = elapsedHours >= policy.rotationIntervalHours;

    if (opts.forceRotate && opts.hasRestedCandidate && battPct < 98) {
      score -= 35;
    } else if (rotationDue && opts.hasRestedCandidate) {
      score -= 25;
    } else if (battPct >= policy.lowShedPct && temp < policy.criticalTempC) {
      score += 12;
    }
  }

  return Number(score.toFixed(2));
}

function findInstalledSheddableServices(entry) {
  const st = (entry && entry.status) || {};
  const svcs = Array.isArray(st.services) ? st.services : [];
  const svcMap = new Map();
  for (const s of svcs) {
    if (s && s.name) svcMap.set(s.name, s);
  }
  const installed = [];
  for (const name of SHEDDABLE_APPS) {
    if (CORE_PROTECTED_SERVICES.has(name) || SINGLETON_SERVICES.has(name)) continue;
    const svc = svcMap.get(name);
    if (svc) installed.push(svc);
  }
  return installed;
}

/**
 * Pure deterministic planner for battery-aware app rotation across Android phones.
 */
function planBatteryRotation(fleet, prevState = {}, policyOverrides = {}, nowMs = Date.now(), { forceRotate = false } = {}) {
  const policy = { ...DEFAULT_POLICY, ...(policyOverrides || {}) };
  const prevNodes = (prevState && prevState.nodes) || {};
  const allNodes = Array.isArray(fleet && fleet.nodes) ? fleet.nodes : [];
  const onlinePhones = allNodes.filter((n) => n && n.online && isAndroidWebPhone(n));
  const offlinePhones = allNodes.filter((n) => n && !n.online && isAndroidWebPhone(n));

  if (!onlinePhones.length) {
    return {
      activeCarriers: [],
      restingNodes: [],
      criticalNodes: [],
      offlinePhones: offlinePhones.map((n) => n.nodeId),
      actions: [],
      warnings: [],
      nextState: { nodes: { ...prevNodes }, lastRunAt: new Date(nowMs).toISOString() },
      summary: { onlinePhones: 0, activeCarriers: 0, restingNodes: 0, criticalNodes: 0, enableCount: 0, disableCount: 0 },
    };
  }

  const hasRestedCandidate = onlinePhones.some((n) => {
    const prev = prevNodes[n.nodeId];
    const { pct, tempC } = getBatteryInfo(n);
    const { totalMB, availableMB } = getMemoryInfo(n);
    const { rejoinRamLimit } = getRamThresholds(totalMB, policy);
    const effectivePct = pct === null ? 80 : pct;
    const effectiveTemp = tempC === null ? 30 : tempC;
    return (
      (!prev || prev.mode !== "active") &&
      effectivePct >= Math.max(policy.rejoinPct, 85) &&
      effectiveTemp < policy.coolTempC &&
      (availableMB === null || availableMB >= rejoinRamLimit)
    );
  });

  const evaluated = onlinePhones.map((entry) => {
    const prev = prevNodes[entry.nodeId] || null;
    const cls = classifyPhone(entry, prev, policy, hasRestedCandidate);
    const score = scorePhoneForCarrier(entry, prev, policy, nowMs, { forceRotate, hasRestedCandidate });
    const batt = getBatteryInfo(entry);
    return {
      entry,
      nodeId: entry.nodeId,
      batteryPct: batt.pct,
      batteryTempC: batt.tempC,
      batteryStatus: batt.status,
      eligibility: cls.eligibility,
      reason: cls.reason,
      score,
    };
  });

  const eligible = evaluated.filter((x) => x.eligibility === "eligible").sort((a, b) => b.score - a.score);
  const nonCriticalFallback = evaluated
    .filter((x) => x.eligibility !== "eligible" && x.eligibility !== "critical_shed")
    .sort(
      (a, b) =>
        (a.eligibility === "low_ram_shed" ? 1 : 0) - (b.eligibility === "low_ram_shed" ? 1 : 0) ||
        (b.batteryPct ?? 80) - (a.batteryPct ?? 80) ||
        b.score - a.score
    );
  const criticalFallback = evaluated
    .filter((x) => x.eligibility === "critical_shed")
    .sort((a, b) => (b.batteryPct ?? 0) - (a.batteryPct ?? 0) || b.score - a.score);

  const minCarriers = Math.min(onlinePhones.length, Math.max(1, Number(policy.minActiveCarriers || 2)));
  const maxCarriers = Math.min(onlinePhones.length, Math.max(minCarriers, Number(policy.maxActiveCarriers || 3)));
  const targetCarrierCount =
    eligible.length >= minCarriers ? Math.min(maxCarriers, eligible.length) : minCarriers;

  const chosen = [];
  const chosenSet = new Set();
  for (const pool of [eligible, nonCriticalFallback, criticalFallback]) {
    for (const item of pool) {
      if (chosen.length >= targetCarrierCount) break;
      if (chosenSet.has(item.nodeId)) continue;
      chosen.push(item);
      chosenSet.add(item.nodeId);
    }
  }

  const activeCarriers = [];
  const restingNodes = [];
  const criticalNodes = [];
  const enableActions = [];
  const disableActions = [];
  const warnings = [];
  const nextNodes = { ...prevNodes };
  const nowIso = new Date(nowMs).toISOString();

  for (const item of evaluated) {
    const isCarrier = chosenSet.has(item.nodeId);
    const prev = prevNodes[item.nodeId] || {};
    const svcs = findInstalledSheddableServices(item.entry);

    if (isCarrier) {
      const modeReason = item.eligibility === "eligible" ? item.reason : `backfill (${item.reason})`;
      activeCarriers.push({
        nodeId: item.nodeId,
        batteryPct: item.batteryPct,
        batteryTempC: item.batteryTempC,
        batteryStatus: item.batteryStatus,
        score: item.score,
        reason: modeReason,
      });
      nextNodes[item.nodeId] = {
        mode: "active",
        activeSince: prev.mode === "active" && prev.activeSince ? prev.activeSince : nowIso,
        lastChangedAt: prev.mode === "active" ? prev.lastChangedAt || nowIso : nowIso,
        batteryPct: item.batteryPct,
        reason: modeReason,
      };
      for (const svc of svcs) {
        if (svc.state !== "run" || !svc.enabled) {
          enableActions.push({
            phase: "enable",
            nodeId: item.nodeId,
            service: svc.name,
            action: "enable",
            reason: `Carrier ${item.nodeId} (${modeReason})`,
          });
        }
      }
    } else {
      const isCrit = item.eligibility === "critical_shed";
      const info = {
        nodeId: item.nodeId,
        batteryPct: item.batteryPct,
        batteryTempC: item.batteryTempC,
        batteryStatus: item.batteryStatus,
        score: item.score,
        reason: item.reason,
      };
      if (isCrit) criticalNodes.push(info);
      else restingNodes.push(info);

      const nextMode = isCrit ? "critical_shed" : "resting";
      nextNodes[item.nodeId] = {
        mode: nextMode,
        activeSince: null,
        lastChangedAt: prev.mode === nextMode ? prev.lastChangedAt || nowIso : nowIso,
        batteryPct: item.batteryPct,
        reason: item.reason,
      };
      for (const svc of svcs) {
        if (svc.state === "run" || svc.enabled) {
          disableActions.push({
            phase: "disable",
            nodeId: item.nodeId,
            service: svc.name,
            action: "disable",
            reason: `${nextMode}: ${item.reason}`,
          });
        }
      }
    }

    const allNodeSvcs = Array.isArray(item.entry.status && item.entry.status.services) ? item.entry.status.services : [];
    for (const s of allNodeSvcs) {
      if (s && SINGLETON_SERVICES.has(s.name) && s.state === "run" && item.batteryPct !== null && item.batteryPct <= 30) {
        warnings.push({
          nodeId: item.nodeId,
          service: s.name,
          batteryPct: item.batteryPct,
          message: `Singleton '${s.name}' on ${item.nodeId} at ${item.batteryPct}% battery; failover recommended (${SINGLETON_FAILOVER_SCRIPTS[s.name]})`,
        });
      }
    }
  }

  return {
    activeCarriers,
    restingNodes,
    criticalNodes,
    offlinePhones: offlinePhones.map((n) => n.nodeId),
    actions: [...enableActions, ...disableActions],
    warnings,
    nextState: {
      nodes: nextNodes,
      lastRunAt: nowIso,
    },
    summary: {
      onlinePhones: onlinePhones.length,
      activeCarriers: activeCarriers.length,
      restingNodes: restingNodes.length,
      criticalNodes: criticalNodes.length,
      enableCount: enableActions.length,
      disableCount: disableActions.length,
    },
  };
}

/**
 * Inspect fleet battery state and optionally apply migrate-before-shed rotation.
 */
async function runBatteryBalance({
  apply = false,
  forceRotate = false,
  policy = {},
  statePath = DEFAULT_STATE_PATH,
  logger = () => {},
} = {}) {
  const fleet = await getFleetStatus();
  const prevState = readStateSafe(statePath);
  const plan = planBatteryRotation(fleet, prevState, policy, Date.now(), { forceRotate });

  if (!apply) {
    return {
      ok: true,
      applied: false,
      ...plan,
      executed: [],
      skipped: [],
    };
  }

  const nodeMap = new Map((fleet.nodes || []).map((n) => [n.nodeId, n]));
  const executed = [];
  const skipped = [];
  const failedEnableServices = new Set();
  const minRequired = Math.max(1, Number((policy && policy.minActiveCarriers) || DEFAULT_POLICY.minActiveCarriers));

  // Count how many online phones currently run each sheddable service before changes
  const runningCountByService = new Map();
  for (const n of fleet.nodes || []) {
    if (!n.online || !isAndroidWebPhone(n)) continue;
    for (const s of (n.status && n.status.services) || []) {
      if (s && SHEDDABLE_APPS.includes(s.name) && s.state === "run") {
        runningCountByService.set(s.name, (runningCountByService.get(s.name) || 0) + 1);
      }
    }
  }

  // Phase 1: Enable on active carriers first
  for (const act of plan.actions.filter((a) => a.phase === "enable")) {
    const entry = nodeMap.get(act.nodeId);
    if (!entry) continue;
    try {
      const res = await nodeRequest(
        entry.inventory,
        "POST",
        `/api/services/${encodeURIComponent(act.service)}/enable`,
        {},
        { timeoutMs: 15000 }
      );
      if (res.ok && res.data && res.data.ok !== false) {
        runningCountByService.set(act.service, (runningCountByService.get(act.service) || 0) + 1);
        executed.push({ ...act, ok: true });
        logger(`[balance] enabled ${act.service} on ${act.nodeId}`);
      } else {
        failedEnableServices.add(act.service);
        executed.push({ ...act, ok: false, error: (res.data && res.data.error) || `HTTP ${res.status}` });
      }
    } catch (err) {
      failedEnableServices.add(act.service);
      executed.push({ ...act, ok: false, error: err.message });
    }
  }

  // Phase 2: Disable on resting/critical phones, never dropping below minimum healthy instances
  for (const act of plan.actions.filter((a) => a.phase === "disable")) {
    const currentRunning = runningCountByService.get(act.service) || 0;
    if (failedEnableServices.has(act.service) && currentRunning <= minRequired) {
      const reason = `Skipped disabling ${act.service} on ${act.nodeId} because carrier enable failed and only ${currentRunning} running`;
      skipped.push({ ...act, reason });
      logger(`[balance] ${reason}`);
      continue;
    }
    if (currentRunning <= 1) {
      const reason = `Refused disabling last running instance of ${act.service} on ${act.nodeId}`;
      skipped.push({ ...act, reason });
      logger(`[balance] ${reason}`);
      continue;
    }
    const entry = nodeMap.get(act.nodeId);
    if (!entry) continue;
    try {
      const res = await nodeRequest(
        entry.inventory,
        "POST",
        `/api/services/${encodeURIComponent(act.service)}/disable`,
        {},
        { timeoutMs: 15000 }
      );
      if (res.ok && res.data && res.data.ok !== false) {
        runningCountByService.set(act.service, Math.max(0, currentRunning - 1));
        executed.push({ ...act, ok: true });
        logger(`[balance] disabled ${act.service} on ${act.nodeId} (${act.reason})`);
      } else {
        executed.push({ ...act, ok: false, error: (res.data && res.data.error) || `HTTP ${res.status}` });
      }
    } catch (err) {
      executed.push({ ...act, ok: false, error: err.message });
    }
  }

  writeStateAtomic(statePath, plan.nextState);

  return {
    ok: executed.every((e) => e.ok !== false),
    applied: true,
    ...plan,
    executed,
    skipped,
  };
}

module.exports = {
  SHEDDABLE_APPS,
  CORE_PROTECTED_SERVICES,
  SINGLETON_SERVICES,
  DEFAULT_POLICY,
  isAndroidWebPhone,
  scorePhoneForCarrier,
  planBatteryRotation,
  runBatteryBalance,
};
