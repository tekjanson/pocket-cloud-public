"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const {
  REPO_ROOT,
  getClusterConfig,
  loadInventory,
  upsertNode,
  filterNodes,
  buildPeersPayload,
  isUserEndpoint,
  nodeRequest,
  resolveSshTarget,
  runSshCommand,
} = require("./cluster");
const { updateCluster } = require("./updater");

function readRepoVersion(relPath, fallback = "1.0.0") {
  try {
    return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8").trim() || fallback;
  } catch {
    return fallback;
  }
}

async function syncCluster({ logger = () => {} } = {}) {
  const inv = loadInventory();
  const syncedNodes = [];
  const offlineNodes = [];
  const asleepEndpoints = [];

  await Promise.all(
    (inv.nodes || []).map(async (node) => {
      const endpoint = isUserEndpoint(node);
      try {
        const res = await nodeRequest(node, "GET", "/api/status?refresh=1", null, { timeoutMs: 4500 });
        if (!res.ok || !res.data) throw new Error(`HTTP ${res.status}`);
        const st = res.data;
        const br = st.bridge || {};
        const platform = st.platform || node.platform || "android";
        const lanIp = st.lanIp && st.lanIp !== "unknown" ? st.lanIp : node.lanIp;
        const tailscaleIp = st.tailscaleIp || br.tailscaleIp || node.tailscaleIp || null;

        upsertNode({
          id: node.id,
          platform,
          osName: st.osModel || br.model || node.osName || node.model || null,
          serviceManager:
            st.serviceManager ||
            node.serviceManager ||
            (platform === "android" ? "runit" : platform === "macos" ? "launchd-user" : "systemd-user"),
          lanIp,
          tailscaleIp,
          agentVersion: st.version || node.agentVersion,
          bridgeVersion: platform === "android" ? br.version || node.bridgeVersion || null : null,
          model: st.osModel || br.model || node.model,
          androidVersion: platform === "android" ? br.androidRelease || node.androidVersion : null,
          sdk: platform === "android" ? br.sdk || node.sdk : null,
          deviceOwner: platform === "android" ? Boolean(br.isDeviceOwner) : false,
          capabilities: Array.isArray(st.capabilities) ? st.capabilities : node.capabilities || [],
          agyVersion: st.agyVersion || node.agyVersion || null,
        });

        // Ensure Android Termux SSH aliases exist (adds -ts if Tailscale IP newly appeared)
        if (platform === "android" && node.termuxUser) {
          try {
            const args = [node.alias || node.id, node.mdnsHost || node.lanIp || `${node.id}.local`, node.termuxUser, "--with-usb"];
            if (tailscaleIp) args.push("--tailscale-ip", tailscaleIp);
            execFileSync(path.join(REPO_ROOT, "scripts", "add-ssh-host.sh"), args, { stdio: "pipe" });
          } catch {
            // non-fatal
          }
        }

        syncedNodes.push({ nodeId: node.id, lanIp, tailscaleIp, via: res.via, isEndpoint: endpoint });
      } catch (err) {
        if (endpoint) {
          asleepEndpoints.push({ nodeId: node.id, presence: "asleep" });
        } else {
          offlineNodes.push({ nodeId: node.id, error: err.message });
        }
      }
    })
  );

  const updatedInv = loadInventory();
  const peersJson = buildPeersPayload(updatedInv.nodes);
  const onlineIds = new Set(syncedNodes.map((n) => n.nodeId));

  try {
    const localPeersDir = path.join(os.homedir(), ".cluster");
    fs.mkdirSync(localPeersDir, { recursive: true });
    fs.writeFileSync(path.join(localPeersDir, "peers.json"), peersJson, { mode: 0o600 });
  } catch {
    // non-fatal
  }

  await Promise.allSettled(
    (updatedInv.nodes || [])
      .filter((n) => onlineIds.has(n.id))
      .map((n) =>
        nodeRequest(
          n,
          "PUT",
          "/api/files?path=.cluster/peers.json",
          { content: peersJson, mode: "600" },
          { timeoutMs: 4500 }
        )
      )
  );

  logger(`[sync] Synced ${syncedNodes.length} online node(s); offline: ${offlineNodes.length}; asleep endpoints: ${asleepEndpoints.length}`);
  return {
    ok: offlineNodes.length === 0,
    syncedNodes,
    offlineNodes,
    asleepEndpoints,
    peersCount: (updatedInv.nodes || []).length,
  };
}

function resolveHaVipIp() {
  try {
    const out = execFileSync("getent", ["hosts", "pocket-cloud.local"], { encoding: "utf8", timeout: 3000 });
    return out.trim().split(/\s+/)[0] || null;
  } catch {
    return null;
  }
}

async function inspectClusterState(targetNodes, repoAgentVer, repoBridgeVer, opts = {}) {
  const requestFn = opts.requestFn || nodeRequest;
  const checkHa = opts.checkHa !== false;
  const issues = [];
  const remainingManualActions = [];
  const nodeReports = [];
  const onlineEntries = [];

  for (const node of targetNodes) {
    let status = null;
    let via = null;
    let reachable = false;
    let errMsg = null;

    try {
      const r = await requestFn(node, "GET", "/api/status?refresh=1", null, { timeoutMs: 4500 });
      if (r.ok && r.data) {
        reachable = true;
        via = r.via;
        status = r.data;
      } else {
        errMsg = `HTTP ${r.status}`;
      }
    } catch (err) {
      errMsg = err.message;
    }

    const endpoint = isUserEndpoint(node);
    if (!reachable) {
      if (endpoint) {
        nodeReports.push({
          nodeId: node.id,
          platform: node.platform || "android",
          nodeClass: "endpoint",
          isEndpoint: true,
          online: false,
          presence: "asleep",
          note: "User endpoint asleep (expected)",
        });
        continue;
      }
      issues.push({ severity: "error", nodeId: node.id, code: "node_unreachable", detail: errMsg });
      nodeReports.push({ nodeId: node.id, online: false, error: errMsg });
      continue;
    }

    onlineEntries.push({ node, status, via });
    const platform = status.platform || node.platform || "android";
    const isAndroid = platform === "android";
    const br = status.bridge || {};
    const svcs = Array.isArray(status.services) ? status.services : [];
    const svcMap = Object.fromEntries(svcs.map((s) => [s.name, s]));

    if (status.version !== repoAgentVer) {
      issues.push({
        severity: endpoint ? "info" : "warn",
        nodeId: node.id,
        code: "agent_version_drift",
        detail: `running v${status.version}, repo is v${repoAgentVer}`,
      });
    }

    if (isAndroid && !endpoint) {
      if (!br.available) {
        issues.push({ severity: "error", nodeId: node.id, code: "bridge_unavailable", detail: "ClusterBridge :8765 not responding" });
      } else {
        if (br.version && br.version !== repoBridgeVer) {
          issues.push({
            severity: "warn",
            nodeId: node.id,
            code: "bridge_version_drift",
            silentReady: Boolean(br.silentSelfUpdateReady || br.isDeviceOwner),
            detail: `running v${br.version}, repo is v${repoBridgeVer}`,
          });
          if (!br.silentSelfUpdateReady && !br.isDeviceOwner) {
            remainingManualActions.push(
              `Trigger zero-USB ClusterBridge upgrade on ${node.id}: ./scripts/cluster-update.sh --node ${node.id} --components bridge`
            );
          }
        }
        if (!br.bluetooth || !br.bluetooth.running) {
          issues.push({
            severity: "warn",
            nodeId: node.id,
            code: "bluetooth_mesh_not_running",
            detail: (br.bluetooth && br.bluetooth.lastError) || "Bluetooth mesh stopped or BT adapter off",
          });
        } else if ((br.bluetooth.l2capPsm || 0) === 0) {
          issues.push({
            severity: "warn",
            nodeId: node.id,
            code: "bt_l2cap_not_listening",
            detail: br.bluetooth.lastError || "L2CAP PSM is 0 (missing BLUETOOTH_CONNECT permission or server stopped)",
          });
        }
      }

      for (const coreSvc of ["sshd", "mdns-responder", "cluster-agent", "cluster-watchdog"]) {
        const s = svcMap[coreSvc];
        if (!s) {
          issues.push({ severity: "warn", nodeId: node.id, code: "service_missing", service: coreSvc, detail: `${coreSvc} not registered` });
        } else if (s.state !== "run") {
          issues.push({ severity: "error", nodeId: node.id, code: "service_not_running", service: coreSvc, detail: `${coreSvc} state=${s.state}` });
        }
      }
    } else if (!endpoint && ((status.serviceManager || node.serviceManager) === "systemd-user" || (status.serviceManager || node.serviceManager) === "launchd-user")) {
      const svcMgr = status.serviceManager || node.serviceManager;
      const s = svcMap["pocket-cloud-agent"];
      if (!s) {
        issues.push({ severity: "warn", nodeId: node.id, code: "service_missing", service: "pocket-cloud-agent", detail: "pocket-cloud-agent not registered" });
      } else if (s.state !== "run") {
        issues.push({ severity: "error", nodeId: node.id, code: "service_not_running", service: "pocket-cloud-agent", detail: `pocket-cloud-agent state=${s.state}` });
      }
      if (platform === "linux" && svcMgr === "systemd-user") {
        const wd = svcMap["watchdog"];
        if (!wd) {
          issues.push({
            severity: "warn",
            nodeId: node.id,
            code: "service_missing",
            service: "watchdog",
            detail: "pocket-cloud-watchdog not registered",
          });
        } else if (wd.state !== "run") {
          issues.push({
            severity: "error",
            nodeId: node.id,
            code: "service_not_running",
            service: "watchdog",
            detail: `pocket-cloud-watchdog state=${wd.state}`,
          });
        }
        if (status.watchdog && !status.watchdog.tier2Installed && !status.watchdog.isContainer) {
          const installTarget =
            node.transport === "local"
              ? "./scripts/install-linux-watchdog-root.sh --local"
              : `./scripts/install-linux-watchdog-root.sh --ssh ${node.sshUser || "user"}@${node.lanIp || node.mdnsHost || node.id}${node.sshPort && Number(node.sshPort) !== 22 ? ` --ssh-port ${node.sshPort}` : ""}`;
          issues.push({
            severity: "info",
            nodeId: node.id,
            code: "linux_net_watchdog_uninstalled",
            detail: "Tier 2 root network watchdog not installed",
          });
          remainingManualActions.push(`Install Tier 2 root network watchdog on ${node.id}: ${installTarget}`);
        }
      }
    }

    if (status.lanIp && status.lanIp !== "unknown" && node.lanIp && status.lanIp !== node.lanIp) {
      issues.push({ severity: endpoint ? "info" : "warn", nodeId: node.id, code: "inventory_ip_drift", detail: `LAN ${node.lanIp} -> ${status.lanIp}` });
    }
    if (!endpoint && node.tailscaleIp && !status.tailscaleIp) {
      issues.push({ severity: "warn", nodeId: node.id, code: "tailscale_disconnected", detail: `Expected ${node.tailscaleIp}, currently disconnected` });
    } else if (status.tailscaleIp && status.tailscaleIp !== node.tailscaleIp) {
      issues.push({ severity: endpoint ? "info" : "warn", nodeId: node.id, code: "inventory_ip_drift", detail: `Tailscale ${node.tailscaleIp || "none"} -> ${status.tailscaleIp}` });
    }

    if (status.battery && !endpoint) {
      if (typeof status.battery.temperature === "number" && status.battery.temperature >= 42) {
        issues.push({ severity: "warn", nodeId: node.id, code: "high_temperature", detail: `${status.battery.temperature}C` });
      }
      if (status.battery.plugged === "UNPLUGGED" && typeof status.battery.percentage === "number" && status.battery.percentage < 20) {
        issues.push({ severity: "warn", nodeId: node.id, code: "low_battery", detail: `${status.battery.percentage}% unplugged` });
      }
    }

    nodeReports.push({
      nodeId: node.id,
      platform,
      nodeClass: endpoint ? "endpoint" : "worker",
      isEndpoint: endpoint,
      presence: endpoint ? "active" : "online",
      online: true,
      via,
      agentVersion: status.version,
      bridgeVersion: isAndroid ? br.version || null : null,
      bridgeAvailable: isAndroid ? Boolean(br.available) : false,
      silentSelfUpdateReady: isAndroid ? Boolean(br.silentSelfUpdateReady) : false,
      btRunning: isAndroid ? Boolean(br.bluetooth && br.bluetooth.running) : false,
      btPeerCount: isAndroid ? status.btPeerCount || 0 : 0,
      lanIp: status.lanIp,
      tailscaleIp: status.tailscaleIp,
      watchdog: status.watchdog || null,
      services: svcs.map((s) => `${s.name}:${s.state}`),
    });
  }

  const androidOnlineEntries = onlineEntries.filter(
    (e) => !isUserEndpoint(e.node) && (e.status.platform || e.node.platform || "android") === "android"
  );
  if (androidOnlineEntries.length >= 2) {
    for (const e of androidOnlineEntries) {
      if ((e.status.btPeerCount || 0) === 0) {
        issues.push({
          severity: "warn",
          nodeId: e.node.id,
          code: "bt_peers_zero",
          detail: "0 Bluetooth peers discovered despite >=2 online Android nodes",
        });
      }
    }
  }

  const haIp = checkHa ? resolveHaVipIp() : null;
  let haOverviewOk = !checkHa;
  if (checkHa && haIp) {
    try {
      const r = await fetch("http://pocket-cloud.local:8080/api/cluster/overview", {
        signal: AbortSignal.timeout(4000),
      });
      haOverviewOk = r.ok;
    } catch {
      haOverviewOk = false;
    }
  }
  if (checkHa && (!haIp || !haOverviewOk)) {
    issues.push({
      severity: "error",
      nodeId: "cluster",
      code: "ha_vip_unhealthy",
      detail: `pocket-cloud.local ip=${haIp || "unresolved"} overviewOk=${haOverviewOk}`,
    });
  }

  return {
    repoAgentVersion: repoAgentVer,
    repoBridgeVersion: repoBridgeVer,
    haVipIp: haIp,
    haOverviewOk,
    nodeReports,
    issues,
    remainingManualActions: Array.from(new Set(remainingManualActions)),
  };
}

async function runDoctor({ fix = false, nodeId = null, logger = () => {} } = {}) {
  getClusterConfig();
  const repoAgentVer = readRepoVersion("agent/VERSION", "1.1.0");
  const repoBridgeVer = readRepoVersion("android-bridge/VERSION", "1.0.1");
  const targetNodes = filterNodes({ nodeId: nodeId || "all" });

  let report = await inspectClusterState(targetNodes, repoAgentVer, repoBridgeVer);
  const actionsTaken = [];

  if (fix && report.issues.length > 0) {
    logger(`[doctor] Found ${report.issues.length} issue(s); attempting self-healing...`);

    // 1. Recover unreachable nodes via SSH (or USB ADB fallback on Android) if possible
    for (const iss of report.issues.filter((i) => i.code === "node_unreachable")) {
      const node = targetNodes.find((n) => n.id === iss.nodeId);
      if (!node) continue;
      const isAndroid = !node.platform || node.platform === "android";
      let sshRecovered = false;
      try {
        const ssh = await resolveSshTarget(node);
        const isMacos = node.platform === "macos" || node.serviceManager === "launchd-user";
        const recoverCmd = isAndroid
          ? 'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv up "$SVDIR/sshd" "$SVDIR/mdns-responder" "$SVDIR/cluster-agent" "$SVDIR/cluster-watchdog" >/dev/null 2>&1 || true'
          : isMacos
            ? "launchctl unload ~/Library/LaunchAgents/com.pocketcloud.agent.plist >/dev/null 2>&1 || true; launchctl load -w ~/Library/LaunchAgents/com.pocketcloud.agent.plist"
            : "systemctl --user restart pocket-cloud-agent.service";
        const r = await runSshCommand(ssh, recoverCmd, null, 10000);
        if (r.ok) {
          sshRecovered = true;
          actionsTaken.push(
            isAndroid
              ? `Started runit services over SSH on ${node.id}`
              : isMacos
                ? `Reloaded launchd agent over SSH on ${node.id}`
                : `Restarted systemd-user agent over SSH on ${node.id}`
          );
        }
      } catch {
        // SSH also unreachable
      }

      if (!sshRecovered && isAndroid) {
        const usbScript = path.join(REPO_ROOT, "scripts", "usb-adb-revive.sh");
        if (fs.existsSync(usbScript)) {
          try {
            const raw = execFileSync("bash", [usbScript, "--node", node.id, "--json"], {
              cwd: REPO_ROOT,
              encoding: "utf8",
              timeout: 25000,
            });
            const parsed = JSON.parse(raw);
            const hit = Array.isArray(parsed.results) && parsed.results.find((r) => r.nodeId === node.id);
            if (hit && hit.recovered) {
              actionsTaken.push(`Revived Termux via USB ADB on ${node.id}`);
            }
          } catch {
            // USB ADB unavailable or node not attached locally
          }
        }
      }
    }

    // Re-inspect after SSH recovery before HTTP-based fixes
    report = await inspectClusterState(targetNodes, repoAgentVer, repoBridgeVer);

    // 2. Roll out code updates where agent version drifted or watchdog is missing
    const nodesNeedingRollout = new Set();
    for (const iss of report.issues) {
      if (
        iss.code === "agent_version_drift" ||
        (iss.code === "service_missing" &&
          (iss.service === "cluster-watchdog" || iss.service === "mdns-responder" || iss.service === "watchdog"))
      ) {
        nodesNeedingRollout.add(iss.nodeId);
      }
    }
    for (const nid of nodesNeedingRollout) {
      const targetNode = targetNodes.find((n) => n.id === nid);
      const isAndroid = !targetNode || (targetNode.platform || "android") === "android";
      const isLinuxSystemd =
        targetNode && targetNode.platform === "linux" && (targetNode.serviceManager || "systemd-user") === "systemd-user";
      const rolloutComponents = isAndroid
        ? ["agent", "mdns", "boot", "watchdog"]
        : isLinuxSystemd
          ? ["agent", "watchdog"]
          : ["agent"];
      try {
        await updateCluster({
          nodeId: nid,
          components: rolloutComponents,
          logger,
        });
        actionsTaken.push(`Updated ${rolloutComponents.join(",")} on ${nid}`);
      } catch (err) {
        actionsTaken.push(`Failed update on ${nid}: ${err.message}`);
      }
    }

    for (const iss of report.issues.filter((i) => i.code === "bridge_version_drift" && i.silentReady)) {
      try {
        const brUp = await updateCluster({ nodeId: iss.nodeId, components: ["bridge"], logger });
        const detail = brUp.results && brUp.results[0] && brUp.results[0].components && brUp.results[0].components.bridge;
        actionsTaken.push(`OTA updated ClusterBridge on ${iss.nodeId}: ${JSON.stringify(detail || brUp.ok)}`);
      } catch (err) {
        actionsTaken.push(`Failed ClusterBridge OTA on ${iss.nodeId}: ${err.message}`);
      }
    }

    // 3. Heal stopped services, bridge, Tailscale, BT scan, HA VIP
    for (const iss of report.issues) {
      const node = targetNodes.find((n) => n.id === iss.nodeId);
      if (!node) continue;
      if (iss.code === "service_not_running" && iss.service) {
        try {
          await nodeRequest(node, "POST", `/api/services/${encodeURIComponent(iss.service)}/enable`, {});
          actionsTaken.push(`Enabled/started ${iss.service} on ${node.id}`);
        } catch {}
      } else if (iss.code === "bridge_unavailable") {
        try {
          await nodeRequest(node, "POST", "/api/exec", {
            command: "am start-foreground-service -n com.cluster.bridge/.ClusterBridgeService || true",
          });
          actionsTaken.push(`Started ClusterBridgeService on ${node.id}`);
        } catch {}
      } else if (iss.code === "bt_l2cap_not_listening") {
        try {
          await nodeRequest(node, "POST", "/api/bt/scan", {});
          actionsTaken.push(`Kicked BT server/scan on ${node.id}`);
        } catch {}
      } else if (iss.code === "tailscale_disconnected") {
        try {
          await nodeRequest(node, "POST", "/api/hardware/tailscale", { action: "connect" });
          actionsTaken.push(`Triggered Tailscale CONNECT_VPN on ${node.id}`);
        } catch {}
      }
    }

    if (report.issues.some((i) => i.code === "bt_peers_zero")) {
      for (const nr of report.nodeReports.filter((n) => n.online && (n.platform || "android") === "android")) {
        try {
          await nodeRequest(nr.nodeId, "POST", "/api/bt/scan", {});
          actionsTaken.push(`Kicked BLE scan on ${nr.nodeId}`);
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 4000));
    }

    if (report.issues.some((i) => i.code === "ha_vip_unhealthy")) {
      for (const nr of report.nodeReports.filter((n) => n.online && (n.platform || "android") === "android")) {
        try {
          await nodeRequest(nr.nodeId, "POST", "/api/services/mdns-responder/restart", {});
          actionsTaken.push(`Restarted mdns-responder on ${nr.nodeId}`);
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 5000));
    }

    // 4. Always sync inventory, SSH aliases, and peers.json after healing
    await syncCluster({ logger });
    actionsTaken.push("Synced inventory/nodes.json, ~/.ssh/config, and peers.json");

    // Final re-inspection
    report = await inspectClusterState(targetNodes, repoAgentVer, repoBridgeVer);
  }

  const errorsCount = report.issues.filter((i) => i.severity === "error").length;
  return {
    ok: errorsCount === 0,
    healthy: report.issues.length === 0,
    ...report,
    actionsTaken,
  };
}

module.exports = { syncCluster, runDoctor, inspectClusterState, buildPeersPayload };
