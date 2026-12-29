"use strict";

const { execFileSync, spawn } = require("child_process");
const {
  REPO_ROOT,
  getClusterConfig,
  loadInventory,
  isUserEndpoint,
  nodeRequest,
  resolveSshTarget,
  runSshCommand,
} = require("./cluster");
const { broadcastCommand, dispatchWorkload } = require("./ops");

async function runCheck(name, fn) {
  const start = Date.now();
  try {
    const detail = await fn();
    return { name, ok: true, skipped: false, ms: Date.now() - start, detail };
  } catch (err) {
    return { name, ok: false, skipped: false, ms: Date.now() - start, error: err.message };
  }
}

function resolveHaIp() {
  const out = execFileSync("getent", ["hosts", "pocket-cloud.local"], { encoding: "utf8", timeout: 4000 });
  return out.trim().split(/\s+/)[0];
}

function testMcpServer() {
  return new Promise((resolve, reject) => {
    const child = spawn("node", ["controller/mcp-server.js"], {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));

    const reqs = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify", version: "1.0" } },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "cluster_status", arguments: {} } },
    ];
    for (const r of reqs) child.stdin.write(JSON.stringify(r) + "\n");
    child.stdin.end();

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error("MCP verification timed out"));
    }, 15000);

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`MCP exited ${code}: ${stderr}`));
      try {
        const msgs = stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
        const byId = Object.fromEntries(msgs.map((m) => [m.id, m]));
        const tools = byId[2] && byId[2].result && byId[2].result.tools;
        const stCall = byId[3];
        if (!Array.isArray(tools) || tools.length < 27) {
          return reject(new Error(`Expected >=27 MCP tools, got ${tools ? tools.length : 0}`));
        }
        if (!stCall || stCall.error || (stCall.result && stCall.result.isError)) {
          return reject(new Error(`MCP cluster_status failed: ${JSON.stringify(stCall)}`));
        }
        const parsed = JSON.parse(stCall.result.content[0].text);
        resolve({ toolCount: tools.length, onlineNodes: parsed.onlineNodes });
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function verifyCluster({ bt = false, failover = false, checkGit = true, logger = () => {} } = {}) {
  getClusterConfig();
  const checks = [];
  const inv = loadInventory();
  const nodes = inv.nodes || [];
  const workerNodes = nodes.filter((n) => !isUserEndpoint(n));
  const endpointNodes = nodes.filter((n) => isUserEndpoint(n));

  checks.push(
    await runCheck("inventory_loaded", async () => {
      if (!nodes.length) throw new Error("inventory/nodes.json has 0 nodes");
      return {
        count: nodes.length,
        workerCount: workerNodes.length,
        endpointCount: endpointNodes.length,
        ids: nodes.map((n) => n.id),
      };
    })
  );

  const onlineStatuses = [];
  const asleepEndpoints = [];
  checks.push(
    await runCheck("all_nodes_online", async () => {
      for (const n of workerNodes) {
        const r = await nodeRequest(n, "GET", "/api/status?refresh=1", null, { timeoutMs: 5000 });
        if (!r.ok || !r.data) throw new Error(`Node ${n.id} HTTP ${r.status}`);
        onlineStatuses.push({ node: n, via: r.via, status: r.data });
      }
      for (const n of endpointNodes) {
        try {
          const r = await nodeRequest(n, "GET", "/api/status?refresh=1", null, { timeoutMs: 2500, btFallback: false });
          if (r.ok && r.data) onlineStatuses.push({ node: n, via: r.via, status: r.data });
          else asleepEndpoints.push(n.id);
        } catch {
          asleepEndpoints.push(n.id);
        }
      }
      return { onlineWorkers: workerNodes.length, onlineTotal: onlineStatuses.length, asleepEndpoints };
    })
  );

  checks.push(
    await runCheck("agent_auth_401", async () => {
      const first = onlineStatuses[0];
      if (!first) throw new Error("No online node to test auth");
      const r1 = await fetch(`http://${first.via}:${first.node.agentPort || 8080}/api/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: "echo should-fail" }),
        signal: AbortSignal.timeout(4000),
      });
      if (r1.status !== 401) throw new Error(`Expected 401 on /api/exec, got ${r1.status}`);
      const r2 = await fetch("http://pocket-cloud.local:8080/api/cluster/broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: "echo should-fail" }),
        signal: AbortSignal.timeout(4000),
      });
      if (r2.status !== 401) throw new Error(`Expected 401 on /api/cluster/broadcast, got ${r2.status}`);
      return { execCode: r1.status, broadcastCode: r2.status };
    })
  );

  let haIp = null;
  checks.push(
    await runCheck("ha_vip_resolves", async () => {
      haIp = resolveHaIp();
      const onlineIps = new Set(onlineStatuses.map((s) => s.status.lanIp).filter(Boolean));
      if (!haIp || (onlineIps.size > 0 && !onlineIps.has(haIp))) {
        throw new Error(`pocket-cloud.local resolved to '${haIp}', expected one of [${Array.from(onlineIps).join(", ")}]`);
      }
      return { haIp };
    })
  );

  checks.push(
    await runCheck("pocket_cloud_ui", async () => {
      const r = await fetch("http://pocket-cloud.local:8080/", { signal: AbortSignal.timeout(4000) });
      const html = await r.text();
      if (!r.ok || !html.includes("Pocket Cloud")) {
        throw new Error(`Unexpected UI response status=${r.status}`);
      }
      return { status: r.status, bytes: html.length };
    })
  );

  let initialLeaderId = null;
  checks.push(
    await runCheck("federated_overview", async () => {
      const r = await fetch("http://pocket-cloud.local:8080/api/cluster/overview", {
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const ov = await r.json();
      const onlineWorkers = ov.summary.onlineWorkerNodes ?? ov.summary.onlineNodes;
      const offlineWorkers = ov.summary.offlineNodes ?? 0;
      if (onlineWorkers < workerNodes.length || offlineWorkers > 0 || ov.summary.totalCores <= 0) {
        throw new Error(`Expected ${workerNodes.length} online worker nodes, got ${JSON.stringify(ov.summary)}`);
      }
      initialLeaderId = (ov.ha && ov.ha.leaderNodeId) || ov.servedBy;
      return {
        servedBy: ov.servedBy,
        leader: initialLeaderId,
        onlineWorkers,
        asleepEndpoints: ov.summary.asleepNodes || 0,
        onlineNodes: ov.summary.onlineNodes,
        totalCores: ov.summary.totalCores,
      };
    })
  );

  checks.push(
    await runCheck("cross_node_details", async () => {
      const out = [];
      for (const n of workerNodes) {
        const r = await fetch(`http://pocket-cloud.local:8080/api/cluster/nodes/${encodeURIComponent(n.id)}/details`, {
          signal: AbortSignal.timeout(5000),
        });
        if (!r.ok) throw new Error(`Details HTTP ${r.status} for ${n.id}`);
        const d = await r.json();
        if (!d.ok || !d.online) throw new Error(`Details not online for ${n.id}`);
        out.push(n.id);
      }
      return { verifiedNodes: out, asleepEndpoints };
    })
  );

  checks.push(
    await runCheck("energy_telemetry", async () => {
      const r = await fetch("http://pocket-cloud.local:8080/api/energy", {
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const e = await r.json();
      if (!e.ok || !e.connected) {
        throw new Error(`MQTT energy disconnected (broker=${e.broker}, err=${e.lastError || "none"})`);
      }
      if (!e.current || typeof e.current.power !== "number") {
        throw new Error(`No live cluster power reading received yet (${e.topic})`);
      }
      return {
        broker: e.broker,
        topic: e.topic,
        powerW: e.current.power,
        voltageV: e.current.voltage,
        currentA: e.current.current,
        energyKwh: e.current.energy,
      };
    })
  );

  checks.push(
    await runCheck("multi_app_hosting", async () => {
      const r = await fetch("http://pocket-cloud.local:8080/api/cluster/apps", {
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) throw new Error(`cluster/apps HTTP ${r.status}`);
      const payload = await r.json();
      const wm = (payload.apps || []).find((a) => a.name === "waymark");
      if (!wm || wm.healthyInstances < 1) {
        throw new Error(`Waymark not healthy on cluster: ${JSON.stringify(wm || null)}`);
      }
      const wmPrefix = wm.routePrefix && wm.routePrefix !== "/" ? wm.routePrefix : "/apps/waymark";
      const subRes = await fetch(`http://pocket-cloud.local:8080${wmPrefix}/`, {
        signal: AbortSignal.timeout(5000),
      });
      const subHtml = await subRes.text();
      if (!subRes.ok || !/Waymark/i.test(subHtml)) {
        throw new Error(`Subpath ${wmPrefix}/ failed (HTTP ${subRes.status})`);
      }

      const isLocalMode = subHtml.includes("window.__WAYMARK_LOCAL=true");
      let authMode = isLocalMode ? "local" : "oauth";
      if (isLocalMode) {
        const loginRes = await fetch(`http://pocket-cloud.local:8080${wmPrefix}/auth/login`, {
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        });
        if (loginRes.status !== 302) {
          throw new Error(`Waymark local /auth/login expected 302, got ${loginRes.status}`);
        }
        const rawCookie = loginRes.headers.get("set-cookie") || "";
        const cookiePair = rawCookie.split(";")[0];
        if (!cookiePair) {
          throw new Error("Waymark local /auth/login did not set waymark_refresh cookie");
        }
        const refRes = await fetch(`http://pocket-cloud.local:8080${wmPrefix}/auth/refresh`, {
          method: "POST",
          headers: { Cookie: cookiePair },
          signal: AbortSignal.timeout(5000),
        });
        const refJson = refRes.ok ? await refRes.json().catch(() => null) : null;
        if (!refRes.ok || !refJson || !refJson.access_token) {
          throw new Error(`Waymark local /auth/refresh failed (HTTP ${refRes.status})`);
        }
        for (const fx of ["folders.json", "users.json"]) {
          const fxRes = await fetch(`http://pocket-cloud.local:8080${wmPrefix}/__fixtures/${fx}`, {
            signal: AbortSignal.timeout(5000),
          });
          if (!fxRes.ok) throw new Error(`Waymark fixture /__fixtures/${fx} returned HTTP ${fxRes.status}`);
          await fxRes.json();
        }
      } else {
        const loginRes = await fetch(`http://pocket-cloud.local:8080${wmPrefix}/auth/login`, {
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        });
        const loc = loginRes.headers.get("location") || "";
        if (loginRes.status !== 302 || !loc.includes("accounts.google.com") || !loc.includes("redirect_uri=")) {
          throw new Error(`Waymark OAuth /auth/login expected 302 to Google, got ${loginRes.status} (${loc})`);
        }
      }

      let vhostIp = null;
      const onlineIps = new Set(onlineStatuses.map((s) => s.status.lanIp).filter(Boolean));
      for (let i = 0; i < 3; i += 1) {
        try {
          vhostIp = execFileSync("getent", ["hosts", "waymark.local"], { encoding: "utf8", timeout: 4000 })
            .trim()
            .split(/\s+/)[0];
          if (vhostIp) break;
        } catch {}
        await new Promise((res) => setTimeout(res, 1000));
      }
      if (!vhostIp || (onlineIps.size > 0 && !onlineIps.has(vhostIp))) {
        throw new Error(`waymark.local resolved to '${vhostIp}', expected one of [${Array.from(onlineIps).join(", ")}]`);
      }
      const vRes = await fetch("http://waymark.local:8080/", {
        signal: AbortSignal.timeout(5000),
      });
      const vHtml = await vRes.text();
      if (!vRes.ok || !/Waymark/i.test(vHtml)) {
        throw new Error(`Vhost http://waymark.local:8080/ failed (HTTP ${vRes.status})`);
      }
      return {
        apps: (payload.apps || []).map((a) => `${a.name}:${a.healthyInstances}/${a.totalInstances}`),
        authMode,
        subpathStatus: subRes.status,
        vhostIp,
        vhostStatus: vRes.status,
      };
    })
  );

  checks.push(
    await runCheck("bridge_and_watchdog", async () => {
      const summary = [];
      const androidStatuses = onlineStatuses.filter(
        ({ node, status: st }) => (st.platform || node.platform || "android") === "android"
      );
      for (const entry of androidStatuses) {
        const st = entry.status;
        if (!st.bridge || !st.bridge.available) {
          throw new Error(`ClusterBridge unavailable on ${entry.node.id}`);
        }
        if (!st.bridge.bluetooth || !st.bridge.bluetooth.running) {
          throw new Error(`Bluetooth mesh not running on ${entry.node.id}`);
        }
        const wd = (st.services || []).find((s) => s.name === "cluster-watchdog");
        if (!wd || wd.state !== "run") {
          throw new Error(`cluster-watchdog not running on ${entry.node.id} (${wd ? wd.state : "missing"})`);
        }
        summary.push({
          nodeId: entry.node.id,
          platform: "android",
          bridge: st.bridge.version,
          l2capPsm: st.bridge.bluetooth.l2capPsm,
          watchdog: wd.state,
        });
      }
      const linuxStatuses = onlineStatuses.filter(
        ({ node, status: st }) =>
          (st.platform || node.platform) === "linux" &&
          (st.serviceManager || node.serviceManager || "systemd-user") === "systemd-user"
      );
      for (const entry of linuxStatuses) {
        const st = entry.status;
        const wd = (st.services || []).find((s) => s.name === "watchdog");
        if (!wd || wd.state !== "run") {
          throw new Error(`pocket-cloud-watchdog not running on ${entry.node.id} (${wd ? wd.state : "missing"})`);
        }
        summary.push({
          nodeId: entry.node.id,
          platform: "linux",
          watchdog: wd.state,
          tier2Installed: Boolean(st.watchdog && st.watchdog.tier2Installed),
        });
      }
      return summary;
    })
  );

  checks.push(
    await runCheck("broadcast_and_dispatch", async () => {
      const b = await broadcastCommand("uname -m && node -v");
      if (!b.results || b.results.some((r) => !r.ok)) {
        throw new Error(`Broadcast failed: ${JSON.stringify(b)}`);
      }
      const d = await dispatchWorkload("echo verify-dispatch-ok");
      if (!d.result || d.result.exitCode !== 0) {
        throw new Error(`Dispatch failed: ${JSON.stringify(d)}`);
      }
      return { broadcastNodes: b.results.length, dispatchedTo: d.selectedNode };
    })
  );

  checks.push(await runCheck("mcp_stdio_rpc", testMcpServer));

  if (bt) {
    const btStatuses = onlineStatuses.filter(
      ({ node, status: st }) =>
        (st.platform || node.platform || "android") === "android" && st.bridge && st.bridge.available
    );
    if (btStatuses.length < 2) {
      checks.push({ name: "bluetooth_mesh", ok: true, skipped: true, ms: 0, detail: "Requires >=2 Android nodes with ClusterBridge" });
    } else {
      checks.push(
        await runCheck("bluetooth_mesh", async () => {
          await Promise.allSettled(btStatuses.map((e) => nodeRequest(e.node, "POST", "/api/bt/scan", {})));
          await new Promise((r) => setTimeout(r, 4000));
          for (const src of btStatuses) {
            const pr = await nodeRequest(src.node, "GET", "/api/bt/peers", null, { timeoutMs: 5000 });
            const rawPeers = (pr.data && pr.data.peers) || [];
            const seenIds = new Set();
            const peers = rawPeers
              .filter((p) => (p.ageSec ?? 9999) < 180)
              .sort((a, b) => (a.ageSec ?? 9999) - (b.ageSec ?? 9999))
              .filter((p) => {
                const key = (p.nodeId || p.address || "").toLowerCase();
                if (!key || seenIds.has(key)) return false;
                seenIds.add(key);
                return true;
              });
            for (const p of peers) {
              const target = p.address || p.nodeId;
              const pingRes = await nodeRequest(src.node, "POST", "/api/bt/ping", { target }, { timeoutMs: 25000 }).catch(() => null);
              if (pingRes && pingRes.ok && pingRes.data && pingRes.data.ok) {
                const relayRes = await nodeRequest(
                  src.node,
                  "POST",
                  "/api/bt/relay",
                  { target, method: "POST", path: "/api/exec", body: { command: "echo verify-bt-ok" } },
                  { timeoutMs: 25000 }
                );
                if (relayRes.ok && relayRes.data && relayRes.data.statusCode === 200) {
                  return { from: src.node.id, to: p.nodeId || target, address: target, via: "BLE L2CAP/RFCOMM" };
                }
              }
            }
          }
          throw new Error("No working encrypted Bluetooth peer exchange succeeded");
        })
      );
    }
  }

  if (failover) {
    if (onlineStatuses.length < 2) {
      checks.push({ name: "ha_failover", ok: true, skipped: true, ms: 0, detail: "Requires >=2 online nodes" });
    } else {
      checks.push(
        await runCheck("ha_failover", async () => {
          const leaderNode = nodes.find((n) => n.id === initialLeaderId) || onlineStatuses[0].node;
          const ssh = await resolveSshTarget(leaderNode);
          logger(`[verify] Stopping cluster-agent via SSH on leader '${leaderNode.id}'...`);
          const stopRes = await runSshCommand(
            ssh,
            'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv down "$SVDIR/cluster-agent"'
          );
          if (!stopRes.ok) throw new Error(`SSH stop failed on ${leaderNode.id}: ${stopRes.stderr}`);

          let standbyIp = null;
          let standbyId = null;
          try {
            const failoverDeadline = Date.now() + 45000;
            while (Date.now() < failoverDeadline) {
              await new Promise((r) => setTimeout(r, 1000));
              try {
                const ip = resolveHaIp();
                if (ip && ip !== leaderNode.lanIp) {
                  const r = await fetch("http://pocket-cloud.local:8080/api/cluster/overview", {
                    signal: AbortSignal.timeout(15000),
                  });
                  if (r.ok) {
                    const ov = await r.json();
                    if (ov.servedBy && ov.servedBy !== leaderNode.id && ov.summary.onlineNodes === nodes.length - 1) {
                      standbyIp = ip;
                      standbyId = ov.servedBy;
                      break;
                    }
                  }
                }
              } catch {
                // wait for election
              }
            }
            if (!standbyId) throw new Error(`pocket-cloud.local did not fail over from ${leaderNode.id} within 45s`);
          } finally {
            logger(`[verify] Restoring cluster-agent via SSH on '${leaderNode.id}'...`);
            await runSshCommand(
              ssh,
              'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv up "$SVDIR/cluster-agent"'
            );
          }

          let recovered = false;
          const recoverDeadline = Date.now() + 45000;
          while (Date.now() < recoverDeadline) {
            await new Promise((r) => setTimeout(r, 1000));
            try {
              const r = await fetch("http://pocket-cloud.local:8080/api/cluster/overview", {
                signal: AbortSignal.timeout(8000),
              });
              if (r.ok) {
                const ov = await r.json();
                if (ov.summary.onlineNodes === nodes.length && ov.summary.offlineNodes === 0) {
                  recovered = true;
                  break;
                }
              }
            } catch {}
          }
          if (!recovered) throw new Error(`Cluster did not recover to ${nodes.length} online nodes within 45s`);
          return { failedOverFrom: leaderNode.id, failedOverTo: standbyId, standbyIp, recoveredAll: true };
        })
      );
    }
  }

  if (checkGit) {
    checks.push(
      await runCheck("git_secrets_clean", async () => {
        const out = execFileSync("git", ["status", "--short"], { cwd: REPO_ROOT, encoding: "utf8" });
        const bad = out
          .split(/\r?\n/)
          .filter((l) => /(\.cluster\/|\.cache\/|inventory\/nodes\.json|\.apk$|\.jks$|\.keystore$)/.test(l));
        if (bad.length) throw new Error(`Sensitive/ignored files visible in git status: ${bad.join(", ")}`);
        return { clean: true };
      })
    );
  }

  const passed = checks.filter((c) => c.ok && !c.skipped).length;
  const skipped = checks.filter((c) => c.skipped).length;
  const failed = checks.filter((c) => !c.ok).length;
  return { ok: failed === 0, passed, failed, skipped, checks };
}

module.exports = { verifyCluster };
