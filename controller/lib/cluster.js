"use strict";

const fs = require("fs");
const os = require("os");
const net = require("net");
const path = require("path");
const { execFile } = require("child_process");
const {
  NODE_CLASSES,
  getNodeClass,
  isUserEndpoint,
  isComputeWorker,
  getPowerMode,
  getNodePresence,
  applyNodeClassDefaults,
} = require("../../shared/app-kit");

const REPO_ROOT = path.resolve(__dirname, "../..");
const ENV_PATH = path.join(REPO_ROOT, ".cluster", "cluster.env");
const INVENTORY_PATH = path.join(REPO_ROOT, "inventory", "nodes.json");

function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function getClusterConfig() {
  const fileEnv = parseEnvFile(ENV_PATH);
  return {
    repoRoot: REPO_ROOT,
    clusterName: process.env.CLUSTER_NAME || fileEnv.CLUSTER_NAME || "android-cluster",
    clusterToken: process.env.CLUSTER_TOKEN || fileEnv.CLUSTER_TOKEN || "",
  };
}

function loadInventory() {
  if (!fs.existsSync(INVENTORY_PATH)) {
    return { clusterName: getClusterConfig().clusterName, updatedAt: null, nodes: [] };
  }
  const data = JSON.parse(fs.readFileSync(INVENTORY_PATH, "utf8"));
  if (!Array.isArray(data.nodes)) data.nodes = [];
  return data;
}

function saveInventory(inv) {
  fs.mkdirSync(path.dirname(INVENTORY_PATH), { recursive: true });
  inv.updatedAt = new Date().toISOString();
  fs.writeFileSync(INVENTORY_PATH, JSON.stringify(inv, null, 2) + "\n");
}

function upsertNode(nodeData) {
  const inv = loadInventory();
  const now = new Date().toISOString();
  const idx = inv.nodes.findIndex((n) => n.id === nodeData.id);
  if (idx >= 0) {
    inv.nodes[idx] = {
      ...inv.nodes[idx],
      ...nodeData,
      addedAt: inv.nodes[idx].addedAt || now,
      lastUpdatedAt: now,
    };
  } else {
    inv.nodes.push({
      ...nodeData,
      addedAt: now,
      lastUpdatedAt: now,
    });
  }
  saveInventory(inv);
  return inv;
}

function getNode(nodeId) {
  const inv = loadInventory();
  const node = inv.nodes.find((n) => n.id === nodeId || n.alias === nodeId || (n.mdnsHost && n.mdnsHost === nodeId));
  if (!node) {
    throw new Error(`Node '${nodeId}' not found in ${INVENTORY_PATH}`);
  }
  return node;
}

function filterNodes({ nodeId, role, workersOnly = false } = {}) {
  const inv = loadInventory();
  let nodes = inv.nodes;
  if (nodeId && nodeId !== "all") {
    const match = nodes.filter((n) => n.id === nodeId || n.alias === nodeId || (n.mdnsHost && n.mdnsHost === nodeId));
    if (!match.length) throw new Error(`Node '${nodeId}' not found in inventory`);
    return match;
  }
  if (role) {
    nodes = nodes.filter((n) => Array.isArray(n.roles) && n.roles.includes(role));
  }
  if (workersOnly && role !== "endpoint") {
    nodes = nodes.filter((n) => !isUserEndpoint(n));
  }
  return nodes;
}

function buildPeersPayload(nodes) {
  return (
    JSON.stringify(
      (nodes || []).map((n) => {
        const nodeClass = getNodeClass(n);
        const powerMode = getPowerMode(n);
        const endpoint = nodeClass === NODE_CLASSES.ENDPOINT;
        return {
          id: n.id,
          platform: n.platform || "android",
          osName: n.osName || n.model || null,
          mdnsHost: n.mdnsHost === undefined ? null : n.mdnsHost,
          lanIp: n.lanIp || null,
          tailscaleIp: n.tailscaleIp || null,
          agentPort: n.agentPort || 8080,
          nodeClass,
          powerMode,
          haEligible:
            n.haEligible !== undefined
              ? Boolean(n.haEligible)
              : endpoint
                ? false
                : (!n.platform || n.platform === "android") && Number(n.agentPort || 8080) === 8080,
          haPriority: n.haPriority !== undefined ? Number(n.haPriority) : 100,
          roles: Array.isArray(n.roles) ? n.roles : [],
          capabilities: Array.isArray(n.capabilities) ? n.capabilities : [],
          agyVersion: n.agyVersion || null,
          model: n.model || null,
          androidVersion: n.androidVersion || null,
        };
      }),
      null,
      2
    ) + "\n"
  );
}

function isTailscaleIp(ip) {
  if (!ip) return false;
  const parts = String(ip).split(".").map((n) => parseInt(n, 10));
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function localHasTailscale() {
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.internal || addr.family !== "IPv4") continue;
      if (isTailscaleIp(addr.address) || name.startsWith("tailscale") || name.startsWith("ts")) {
        return true;
      }
    }
  }
  return false;
}

function resolveNodeEndpoints(node) {
  const port = node.agentPort || 8080;
  const onTailnet = localHasTailscale();
  const rawHosts = onTailnet
    ? [node.tailscaleIp, node.mdnsHost, node.lanIp]
    : [node.mdnsHost, node.lanIp, node.tailscaleIp];

  const seen = new Set();
  const endpoints = [];
  for (const host of rawHosts) {
    if (!host || seen.has(host)) continue;
    seen.add(host);
    endpoints.push({
      host,
      isTailscale: isTailscaleIp(host),
      url: `http://${host}:${port}`,
    });
  }
  return { onTailnet, endpoints };
}

async function rawHttpCall(baseUrl, method, apiPath, body, token, timeoutMs) {
  const headers = {};
  if (token) headers["X-Cluster-Token"] = token;
  let payload;
  if (body !== undefined && body !== null && method !== "GET" && method !== "HEAD") {
    headers["Content-Type"] = "application/json";
    payload = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    // keep plain text
  }
  return { ok: res.ok, status: res.status, data };
}

async function tryBluetoothRelay(targetNode, method, apiPath, body, token, timeoutMs) {
  const inv = loadInventory();
  const others = inv.nodes.filter((n) => n.id !== targetNode.id);
  for (const neighbor of others) {
    const { onTailnet, endpoints } = resolveNodeEndpoints(neighbor);
    for (const ep of endpoints) {
      if (ep.isTailscale && !onTailnet) continue;
      try {
        const peersRes = await rawHttpCall(ep.url, "GET", "/api/bt/peers", null, token, 2500);
        if (!peersRes.ok || !peersRes.data || !Array.isArray(peersRes.data.peers)) continue;
        const match = peersRes.data.peers.find(
          (p) =>
            (p.nodeId && p.nodeId.toLowerCase() === targetNode.id.toLowerCase()) ||
            (targetNode.tailscaleIp && p.tailscaleIp === targetNode.tailscaleIp) ||
            (targetNode.lanIp && p.lanIp === targetNode.lanIp)
        );
        if (!match) continue;
        const relayRes = await rawHttpCall(
          ep.url,
          "POST",
          "/api/bt/relay",
          {
            target: match.nodeId || match.address,
            method,
            path: apiPath,
            body,
          },
          token,
          Math.max(timeoutMs, 15000)
        );
        if (relayRes.ok && relayRes.data && typeof relayRes.data === "object") {
          let innerData = relayRes.data.body;
          try {
            innerData = JSON.parse(relayRes.data.body);
          } catch {}
          const statusCode = relayRes.data.statusCode || 200;
          return {
            ok: statusCode >= 200 && statusCode < 400,
            status: statusCode,
            data: innerData,
            via: "bluetooth",
            relayNode: neighbor.id,
          };
        }
      } catch {
        // try next neighbor
      }
    }
  }
  return null;
}

async function nodeRequest(nodeOrId, method, apiPath, body = null, opts = {}) {
  const node = typeof nodeOrId === "string" ? getNode(nodeOrId) : nodeOrId;
  const { clusterToken } = getClusterConfig();
  const token = opts.token || clusterToken;
  const { onTailnet, endpoints } = resolveNodeEndpoints(node);
  const errors = [];

  for (const ep of endpoints) {
    // When local host is not on Tailscale, keep Tailscale probe timeout tight so it won't stall
    const epTimeout = ep.isTailscale && !onTailnet
      ? Math.min(opts.timeoutMs || 1500, 1500)
      : opts.timeoutMs || 15000;
    try {
      const res = await rawHttpCall(ep.url, method, apiPath, body, token, epTimeout);
      return {
        ...res,
        nodeId: node.id,
        via: ep.host,
      };
    } catch (err) {
      errors.push(`${ep.host}: ${err.message}`);
    }
  }

  if (opts.btFallback !== false) {
    const bt = await tryBluetoothRelay(node, method, apiPath, body, token, opts.timeoutMs || 15000);
    if (bt) {
      return {
        ...bt,
        nodeId: node.id,
      };
    }
  }

  throw new Error(`Node '${node.id}' unreachable (${errors.join("; ")})`);
}

function probeTcp(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(false);
    }, timeoutMs);
    sock.on("connect", () => {
      clearTimeout(timer);
      sock.end();
      resolve(true);
    });
    sock.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function resolveSshTarget(nodeOrId) {
  const node = typeof nodeOrId === "string" ? getNode(nodeOrId) : nodeOrId;
  const isAndroid = !node.platform || node.platform === "android";
  const port = node.sshPort || (isAndroid ? 8022 : 22);
  const sshUser = node.sshUser || node.termuxUser || process.env.USER || "root";
  const onTailnet = localHasTailscale();
  const candidates = onTailnet
    ? [node.tailscaleIp, node.mdnsHost, node.lanIp]
    : [node.mdnsHost, node.lanIp, node.tailscaleIp];

  for (const host of candidates) {
    if (!host) continue;
    if (isTailscaleIp(host) && !onTailnet) continue;
    if (await probeTcp(host, port, 1500)) {
      return {
        host,
        port,
        user: sshUser,
        target: `${sshUser}@${host}`,
      };
    }
  }
  const fallback = candidates.find(Boolean);
  if (!fallback) throw new Error(`No SSH host available for node '${node.id}'`);
  return {
    host: fallback,
    port,
    user: sshUser,
    target: `${sshUser}@${fallback}`,
  };
}

function runSshCommand(sshInfo, remoteScript, stdinBuffer = null, timeoutMs = 60000) {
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
    const child = execFile("ssh", args, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, encoding: "buffer" }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        exitCode: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
        stdout: stdout ? stdout.toString("utf8") : "",
        stderr: stderr ? stderr.toString("utf8") : "",
      });
    });
    if (stdinBuffer && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.write(stdinBuffer);
      child.stdin.end();
    }
  });
}

module.exports = {
  REPO_ROOT,
  ENV_PATH,
  INVENTORY_PATH,
  getClusterConfig,
  loadInventory,
  saveInventory,
  upsertNode,
  getNode,
  filterNodes,
  buildPeersPayload,
  NODE_CLASSES,
  getNodeClass,
  isUserEndpoint,
  isComputeWorker,
  getPowerMode,
  getNodePresence,
  applyNodeClassDefaults,
  isTailscaleIp,
  localHasTailscale,
  resolveNodeEndpoints,
  nodeRequest,
  resolveSshTarget,
  runSshCommand,
};
