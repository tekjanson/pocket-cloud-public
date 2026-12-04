"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dgram = require("dgram");
let multicastDns = null;
try {
  multicastDns = require("multicast-dns");
} catch {
  // Pure helpers remain importable for tests when node_modules is only installed on device
}

const HOME = process.env.HOME || "/data/data/com.termux/files/home";
const CLUSTER_DIR = path.join(HOME, ".cluster");
const PEERS_FILE = path.join(CLUSTER_DIR, "peers.json");
const HA_STATE_FILE = path.join(CLUSTER_DIR, "ha-state.json");
const CLUSTER_APPS_FILE = path.join(CLUSTER_DIR, "cluster-apps.json");
const LOCAL_APPS_FILE = path.join(CLUSTER_DIR, "apps.json");

const RAW_HOST = (process.env.MDNS_HOSTNAME || "node-android-1.local").trim();
const HOSTNAME = RAW_HOST.endsWith(".local") ? RAW_HOST : `${RAW_HOST}.local`;
const HOSTNAME_LC = HOSTNAME.toLowerCase();
const LABEL = HOSTNAME.replace(/\.local$/i, "");
const NODE_ID = (process.env.NODE_ID || LABEL).trim();

const RAW_HA_HOST = (process.env.HA_HOSTNAME || "pocket-cloud.local").trim();
const HA_HOSTNAME = RAW_HA_HOST.endsWith(".local") ? RAW_HA_HOST : `${RAW_HA_HOST}.local`;
const HA_HOSTNAME_LC = HA_HOSTNAME.toLowerCase();
const HA_LABEL = HA_HOSTNAME.replace(/\.local$/i, "");
const HA_PRIORITY = parseInt(process.env.HA_PRIORITY || "100", 10) || 100;
const HA_ONLY = process.env.HA_ONLY === "1" || process.env.MDNS_HA_ONLY === "1";

const HTTP_PORT = parseInt(process.env.HTTP_PORT || process.env.AGENT_PORT || "8080", 10) || 8080;
const SSH_PORT = parseInt(process.env.SSH_PORT || "8022", 10) || 8022;

const HTTP_INSTANCE = `${LABEL}._http._tcp.local`;
const SSH_INSTANCE = `${LABEL}._ssh._tcp.local`;
const HA_HTTP_INSTANCE = `${HA_LABEL}._http._tcp.local`;
const CLUSTER_SVC = "_pocket-cloud._tcp.local";
const CLUSTER_INSTANCE = `${NODE_ID}.${CLUSTER_SVC}`;

const peers = new Map(); // key: nodeId (or temporary host key)
let appHostnames = [];
let localAgentHealthy = false;
let isLeader = false;
let currentLeaderId = null;
let currentLeaderIp = null;
let mdnsInstance = null;
let mdns6Instance = null;
let currentLanIp = null;
let currentSubnet = null;
let currentTethers = [];
let localSubnetPeers = [];
let remoteSubnetPeers = [];
const secondaryResponders = new Map();

const VIRTUAL_IFACE_RE =
  /^(?:lo|tun\d*|tap\d*|tailscale|rmnet|ccmni|dummy|docker\d*|br-|veth|virbr|cni|flannel|kube|podman|lxdbr|incusbr|clat)/i;

function subnet24(ip) {
  const m = String(ip || "").trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  for (let i = 1; i <= 4; i += 1) {
    if (Number(m[i]) > 255) return null;
  }
  return `${m[1]}.${m[2]}.${m[3]}`;
}

function sameIpv4Subnet(ipA, ipB) {
  const sA = subnet24(ipA);
  const sB = subnet24(ipB);
  return Boolean(sA && sB && sA === sB);
}

function ipv4ToInt(ip) {
  const m = String(ip || "").trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  let val = 0;
  for (let i = 1; i <= 4; i += 1) {
    const oct = Number(m[i]);
    if (oct < 0 || oct > 255) return null;
    val = ((val << 8) | oct) >>> 0;
  }
  return val;
}

function inIpv4Subnet(ipA, ipB, netmask = "255.255.255.0") {
  const a = ipv4ToInt(ipA);
  const b = ipv4ToInt(ipB);
  const m = ipv4ToInt(netmask);
  return Boolean(a !== null && b !== null && m !== null && ((a & m) >>> 0) === ((b & m) >>> 0));
}

function classifyLocalInterfaces(ifacesObj) {
  const list = [];
  for (const [name, addrs] of Object.entries(ifacesObj || {})) {
    if (VIRTUAL_IFACE_RE.test(name)) continue;
    let kind = "lan";
    let prio = 1;
    if (/^(?:eth|eno|enp|ens)/i.test(name)) {
      kind = "ethernet";
      prio = 4;
    } else if (/^(?:wlan|wlp)/i.test(name)) {
      kind = "wifi";
      prio = 3;
    } else if (/^(?:rndis|usb|ncm)/i.test(name)) {
      kind = "usb";
      prio = 2;
    } else if (/^(?:ap|swlan)/i.test(name)) {
      kind = "hotspot";
      prio = 2;
    } else if (/^(?:bt-pan|bnep)/i.test(name)) {
      kind = "bluetooth";
      prio = 2;
    } else if (!/^(?:en)/i.test(name)) {
      prio = 0;
    }
    for (const addr of addrs || []) {
      if (!addr || addr.internal || addr.family !== "IPv4") continue;
      if (isTailscaleIp(addr.address)) continue;
      list.push({
        name,
        ip: addr.address,
        kind,
        prio,
        subnet: subnet24(addr.address),
        netmask: addr.netmask || "255.255.255.0",
      });
    }
  }
  list.sort((a, b) => {
    if (b.prio !== a.prio) return b.prio - a.prio;
    return a.name.localeCompare(b.name);
  });
  return list.map(({ name, ip, kind, subnet, netmask }) => ({ name, ip, kind, subnet, netmask }));
}

function orderTargetsForSubnet(selfLanIp, peer) {
  if (!peer) return [];
  if (sameIpv4Subnet(selfLanIp, peer.lanIp)) {
    return [peer.lanIp, peer.tailscaleIp].filter(Boolean);
  }
  return [peer.tailscaleIp, peer.lanIp].filter(Boolean);
}

function electSubnetLeader({
  selfNodeId,
  selfLanIp,
  selfPrio = 100,
  selfHealthy = true,
  peersList = [],
  nowMs = Date.now(),
}) {
  const candidates = [];
  const localPeers = [];
  const remotePeers = [];

  if (selfHealthy && selfLanIp) {
    candidates.push({
      nodeId: selfNodeId,
      prio: selfPrio,
      ip: selfLanIp,
    });
  }

  for (const peer of peersList || []) {
    if (!peer || !peer.alive || nowMs - (peer.lastSeenMs || 0) >= 14000) continue;
    if (peer.haEligible === false) continue;
    if (peer.port && Number(peer.port) !== HTTP_PORT) continue;
    const onSameSubnet = Boolean(selfLanIp && peer.lanIp && sameIpv4Subnet(selfLanIp, peer.lanIp));
    const heardMdns = Boolean(peer.lastMdnsMs && nowMs - peer.lastMdnsMs < 15000);
    if (onSameSubnet || heardMdns) {
      localPeers.push(peer.nodeId);
      candidates.push({
        nodeId: peer.nodeId,
        prio: peer.prio || 100,
        ip: peer.lanIp || peer.tailscaleIp || null,
      });
    } else {
      remotePeers.push(peer.nodeId);
    }
  }

  candidates.sort((a, b) => {
    if (b.prio !== a.prio) return b.prio - a.prio;
    return String(a.nodeId).toLowerCase().localeCompare(String(b.nodeId).toLowerCase());
  });

  const winner = candidates[0] || null;
  return {
    isLeader: Boolean(winner && winner.nodeId === selfNodeId),
    leaderNodeId: winner ? winner.nodeId : null,
    leaderIp: winner ? winner.ip : null,
    localSubnetPeers: localPeers,
    remoteSubnetPeers: remotePeers,
  };
}

let lastAppHostnamesSig = "";

function loadAppHostnames() {
  let sigParts = [];
  for (const filePath of [CLUSTER_APPS_FILE, LOCAL_APPS_FILE]) {
    try {
      const st = fs.statSync(filePath);
      sigParts.push(`${filePath}:${st.mtimeMs}:${st.size}`);
    } catch {
      sigParts.push(`${filePath}:missing`);
    }
  }
  const sig = sigParts.join("|");
  if (sig === lastAppHostnamesSig) return;
  lastAppHostnamesSig = sig;

  const hosts = new Set();
  const addHost = (raw) => {
    const h = String(raw || "").trim().toLowerCase();
    if (!h || h === HOSTNAME_LC || h === HA_HOSTNAME_LC) return;
    if (/^[a-z0-9][a-z0-9.-]*\.local$/.test(h)) {
      hosts.add(h);
    }
  };
  for (const filePath of [CLUSTER_APPS_FILE, LOCAL_APPS_FILE]) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const apps = Array.isArray(raw && raw.apps)
        ? raw.apps
        : raw && raw.apps && typeof raw.apps === "object"
          ? Object.values(raw.apps)
          : [];
      for (const a of apps) {
        if (a && a.hostname) addHost(a.hostname);
      }
    } catch {
      // ignore malformed apps json
    }
  }
  appHostnames = Array.from(hosts);
}

function isTailscaleIp(ip) {
  const parts = String(ip || "").split(".").map((n) => parseInt(n, 10));
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isChromeOsArcIp(ip) {
  return /^100\.115\.92\./.test(String(ip || ""));
}

function getLanInterface() {
  const ifaces = classifyLocalInterfaces(os.networkInterfaces());
  return ifaces.length ? ifaces[0] : null;
}

function getLanIp() {
  const iface = getLanInterface();
  return iface ? iface.ip : null;
}

function getTailscaleIp() {
  const ifaces = os.networkInterfaces();
  let fallback = null;
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if ((name.startsWith("tun") || name.startsWith("tailscale")) && isTailscaleIp(addr.address)) {
        return addr.address;
      }
      if (!fallback && isTailscaleIp(addr.address) && !isChromeOsArcIp(addr.address)) {
        fallback = addr.address;
      }
    }
  }
  return fallback;
}

function buildSrv(name, port, target) {
  return {
    name,
    type: "SRV",
    ttl: 120,
    flush: true,
    data: { priority: 0, weight: 0, port, target },
  };
}

function buildA(name, ip, ttl = 120, flush = true) {
  return { name, type: "A", ttl, flush, data: ip };
}

function isQuQuestion(q) {
  if (!q) return false;
  if (typeof q.class === "number") {
    return (q.class & 0x8000) !== 0;
  }
  const m = String(q.class || "").match(/^UNKNOWN_(\d+)$/i);
  if (m) {
    return (parseInt(m[1], 10) & 0x8000) !== 0;
  }
  return false;
}

function normalizeQuestionForEcho(q) {
  return {
    name: q.name,
    type: q.type,
    class: "IN",
  };
}

function adjustRecordForLegacyUnicast(rec) {
  return {
    ...rec,
    flush: false,
    ttl: Math.min(typeof rec.ttl === "number" ? rec.ttl : 10, 10),
  };
}

function buildNsecAOnly(name, ttl = 120) {
  return {
    name,
    type: "NSEC",
    ttl,
    flush: true,
    data: { nextDomain: name, rrtypes: ["A"] },
  };
}

function decodeTxtData(data) {
  const arr = Array.isArray(data) ? data : [data];
  const out = {};
  for (const item of arr) {
    const s = Buffer.isBuffer(item) ? item.toString("utf8") : String(item || "");
    const eq = s.indexOf("=");
    if (eq > 0) out[s.slice(0, eq)] = s.slice(eq + 1);
  }
  return out;
}

function upsertPeer(data) {
  const id = String(data.nodeId || "").trim();
  if (!id || id === NODE_ID) return;
  const isNew = !peers.has(id);
  const existing = peers.get(id) || {
    nodeId: id,
    hostname: data.hostname === null ? null : `${id}.local`,
    platform: "android",
    haEligible: true,
    lanIp: null,
    tailscaleIp: null,
    port: HTTP_PORT,
    prio: 100,
    alive: false,
    lastSeenMs: 0,
    lastMdnsMs: 0,
    failCount: 0,
    source: "seed",
  };
  const isSeedOrGossip = data.source === "peers.json" || data.source === "gossip";
  const preserveLiveMeta =
    !isNew && existing.alive && isSeedOrGossip && (existing.source === "beacon" || existing.source === "mdns");
  if (data.hostname === null) existing.hostname = null;
  else if (data.hostname) existing.hostname = data.hostname;
  if (data.platform) existing.platform = data.platform;
  if (data.lanIp) existing.lanIp = data.lanIp;
  if (data.tailscaleIp) existing.tailscaleIp = data.tailscaleIp;
  if (data.port) existing.port = parseInt(data.port, 10) || HTTP_PORT;
  if (!preserveLiveMeta) {
    if (data.haEligible !== undefined && data.haEligible !== null) {
      existing.haEligible = Boolean(data.haEligible);
    } else if (existing.platform !== "android" || existing.port !== HTTP_PORT) {
      existing.haEligible = false;
    }
    if (data.prio !== undefined && data.prio !== null && !Number.isNaN(Number(data.prio))) {
      existing.prio = Number(data.prio);
    }
  }
  if (data.alive !== undefined) existing.alive = Boolean(data.alive);
  if (data.lastSeenMs) existing.lastSeenMs = Math.max(existing.lastSeenMs, data.lastSeenMs);
  if (data.lastMdnsMs) existing.lastMdnsMs = Math.max(existing.lastMdnsMs || 0, data.lastMdnsMs);
  if (data.failCount !== undefined) existing.failCount = data.failCount;
  if (data.source && !preserveLiveMeta) existing.source = data.source;
  peers.set(id, existing);

  if (existing.alive && (existing.lanIp || existing.tailscaleIp)) {
    for (const [otherId, other] of peers.entries()) {
      if (
        otherId !== id &&
        !other.alive &&
        ((existing.lanIp && other.lanIp === existing.lanIp) ||
          (existing.tailscaleIp && other.tailscaleIp === existing.tailscaleIp))
      ) {
        peers.delete(otherId);
      }
    }
  }
}

let lastSeedPeersSig = "";
let cachedSeedIds = new Set();
let lastSeedPruneMs = 0;

function loadSeedPeers() {
  try {
    let st;
    try {
      st = fs.statSync(PEERS_FILE);
    } catch {
      return;
    }
    const sig = `${st.mtimeMs}:${st.size}`;
    const now = Date.now();
    if (sig === lastSeedPeersSig) {
      if (now - lastSeedPruneMs >= 30000) {
        lastSeedPruneMs = now;
        for (const [id, p] of peers.entries()) {
          if (!p.alive && !cachedSeedIds.has(id) && (p.lastSeenMs === 0 || now - p.lastSeenMs > 300000)) {
            peers.delete(id);
          }
        }
      }
      return;
    }
    const raw = JSON.parse(fs.readFileSync(PEERS_FILE, "utf8"));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw.nodes) ? raw.nodes : [];
    const seedIds = new Set();
    for (const p of list) {
      const sid = String(p.id || p.nodeId || "").trim();
      if (sid) seedIds.add(sid);
      const plat = p.platform || "android";
      const port = p.agentPort || p.port || HTTP_PORT;
      upsertPeer({
        nodeId: sid,
        hostname: p.mdnsHost === null ? null : (p.mdnsHost || p.hostname),
        platform: plat,
        haEligible: p.haEligible !== undefined ? Boolean(p.haEligible) : (plat === "android" && Number(port) === HTTP_PORT),
        lanIp: p.lanIp,
        tailscaleIp: p.tailscaleIp,
        port,
        prio: p.haPriority !== undefined ? p.haPriority : 100,
        source: "peers.json",
      });
    }
    cachedSeedIds = seedIds;
    lastSeedPeersSig = sig;
    lastSeedPruneMs = now;
    for (const [id, p] of peers.entries()) {
      if (!p.alive && !seedIds.has(id) && (p.lastSeenMs === 0 || now - p.lastSeenMs > 300000)) {
        peers.delete(id);
      }
    }
  } catch {
    // ignore malformed peers file
  }
}

function writeHaState() {
  try {
    fs.mkdirSync(CLUSTER_DIR, { recursive: true });
    const payload = {
      haHostname: HA_HOSTNAME,
      selfNodeId: NODE_ID,
      selfHostname: HOSTNAME,
      selfLanIp: currentLanIp,
      subnet: currentSubnet || subnet24(currentLanIp),
      tetherInterfaces: currentTethers,
      selfTailscaleIp: getTailscaleIp(),
      selfPriority: HA_PRIORITY,
      localAgentHealthy,
      isLeader,
      leaderNodeId: currentLeaderId,
      leaderIp: currentLeaderIp,
      localSubnetPeers,
      remoteSubnetPeers,
      peers: Array.from(peers.values()).map((p) => ({
        nodeId: p.nodeId,
        hostname: p.hostname,
        lanIp: p.lanIp,
        tailscaleIp: p.tailscaleIp,
        port: p.port,
        prio: p.prio,
        alive: p.alive,
        lastSeenMs: p.lastSeenMs,
        lastMdnsMs: p.lastMdnsMs || 0,
      })),
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${HA_STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, HA_STATE_FILE);
  } catch (err) {
    console.error("[mdns] failed writing ha-state.json:", err.message);
  }
}

function announceNode(mdns, ip) {
  if (!mdns || !ip) return;
  try {
    const tsIp = getTailscaleIp();
    const eligVal = process.env.HA_ELIGIBLE === "0" ? "0" : "1";
    const txtEntries = [
      `nodeId=${NODE_ID}`,
      `lan=${ip}`,
      `ts=${tsIp || ""}`,
      `prio=${HA_PRIORITY}`,
      `ha=${HA_HOSTNAME}`,
      `elig=${eligVal}`,
    ];
    const answers = [
      { name: CLUSTER_SVC, type: "PTR", ttl: 25, data: CLUSTER_INSTANCE },
      buildSrv(CLUSTER_INSTANCE, HTTP_PORT, HOSTNAME),
      { name: CLUSTER_INSTANCE, type: "TXT", ttl: 25, flush: true, data: txtEntries },
    ];
    if (!HA_ONLY) {
      answers.unshift(
        buildA(HOSTNAME, ip, 120, true),
        { name: "_http._tcp.local", type: "PTR", ttl: 120, data: HTTP_INSTANCE },
        buildSrv(HTTP_INSTANCE, HTTP_PORT, HOSTNAME),
        { name: HTTP_INSTANCE, type: "TXT", ttl: 120, flush: true, data: ["path=/"] },
        { name: "_ssh._tcp.local", type: "PTR", ttl: 120, data: SSH_INSTANCE },
        buildSrv(SSH_INSTANCE, SSH_PORT, HOSTNAME)
      );
    }
    mdns.respond({ answers });
  } catch (err) {
    console.error("[mdns] announce error:", err.message);
  }
}

function announceHaLeader(mdns, ip, force = false) {
  if (!mdns || (!isLeader && !force) || !ip) return;
  try {
    const answers = [
      buildA(HA_HOSTNAME, ip, 15, true),
      { name: "_http._tcp.local", type: "PTR", ttl: 15, data: HA_HTTP_INSTANCE },
      buildSrv(HA_HTTP_INSTANCE, HTTP_PORT, HA_HOSTNAME),
      { name: HA_HTTP_INSTANCE, type: "TXT", ttl: 15, flush: true, data: ["path=/", `leader=${NODE_ID}`] },
    ];
    for (const appHost of appHostnames) {
      const appLabel = appHost.replace(/\.local$/i, "");
      const inst = `${appLabel}._http._tcp.local`;
      answers.push(
        buildA(appHost, ip, 15, true),
        { name: "_http._tcp.local", type: "PTR", ttl: 15, data: inst },
        buildSrv(inst, HTTP_PORT, appHost),
        { name: inst, type: "TXT", ttl: 15, flush: true, data: ["path=/", `leader=${NODE_ID}`] }
      );
    }
    mdns.respond({ answers });
  } catch (err) {
    console.error("[mdns] HA announce error:", err.message);
  }
}

function announceHaGoodbye(mdns, ip) {
  if (!mdns || !ip) return;
  try {
    const answers = [buildA(HA_HOSTNAME, ip, 0, true)];
    for (const appHost of appHostnames) {
      answers.push(buildA(appHost, ip, 0, true));
    }
    mdns.respond({ answers });
  } catch {
    // ignore
  }
}

async function checkLocalHealth() {
  try {
    const res = await fetch(`http://127.0.0.1:${HTTP_PORT}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    localAgentHealthy = res.ok;
  } catch {
    localAgentHealthy = false;
  }
}

let heartbeatPollInFlight = false;

async function pollPeerHeartbeats() {
  if (heartbeatPollInFlight) return;
  heartbeatPollInFlight = true;
  try {
    const now = Date.now();
    const list = Array.from(peers.values());
    await Promise.allSettled(
      list.map(async (peer) => {
        if (peer.alive === false && (peer.failCount || 0) >= 3 && peer.lastProbeMs && now - peer.lastProbeMs < 20000) {
          return;
        }
        peer.lastProbeMs = now;
        const targets = orderTargetsForSubnet(currentLanIp, peer);
        if (!targets.length && peer.hostname && peer.hostname !== HOSTNAME) {
          targets.push(peer.hostname);
        }
        let reached = false;
        for (const host of targets) {
          try {
            const res = await fetch(`http://${host}:${peer.port || HTTP_PORT}/api/ha/beacon`, {
              signal: AbortSignal.timeout(2000),
            });
            if (!res.ok) continue;
            const b = await res.json();
            if (b && b.nodeId) {
              if (b.nodeId === NODE_ID) {
                peers.delete(peer.nodeId);
                reached = true;
                break;
              }
              if (b.nodeId !== peer.nodeId) {
                peers.delete(peer.nodeId);
              }
              upsertPeer({
                nodeId: b.nodeId,
                hostname: b.hostname === null ? null : (b.hostname || peer.hostname),
                platform: b.platform || peer.platform,
                haEligible: b.haEligible !== undefined ? b.haEligible : peer.haEligible,
                lanIp: b.lanIp && b.lanIp !== "unknown" ? b.lanIp : peer.lanIp,
                tailscaleIp: b.tailscaleIp || peer.tailscaleIp,
                port: b.port || peer.port,
                prio: b.prio !== undefined ? b.prio : peer.prio,
                alive: true,
                lastSeenMs: Date.now(),
                failCount: 0,
                source: "beacon",
              });
              if (Array.isArray(b.knownPeers)) {
                for (const gp of b.knownPeers) {
                  if (gp && gp.nodeId && gp.nodeId !== NODE_ID) {
                    upsertPeer({
                      nodeId: gp.nodeId,
                      hostname: gp.hostname,
                      lanIp: gp.lanIp,
                      tailscaleIp: gp.tailscaleIp,
                      port: gp.port,
                      prio: gp.prio,
                      source: "gossip",
                    });
                  }
                }
              }
              reached = true;
              break;
            }
          } catch {
            // try next target
          }
        }
        if (!reached) {
          peer.failCount = (peer.failCount || 0) + 1;
          if (peer.failCount >= 2 || now - peer.lastSeenMs > 10000) {
            peer.alive = false;
          }
        }
      })
    );
  } finally {
    heartbeatPollInFlight = false;
  }
}

function runLeaderElection() {
  const election = electSubnetLeader({
    selfNodeId: NODE_ID,
    selfLanIp: currentLanIp,
    selfPrio: HA_PRIORITY,
    selfHealthy: localAgentHealthy,
    peersList: Array.from(peers.values()),
    nowMs: Date.now(),
  });

  const wasLeader = isLeader;
  currentLeaderId = election.leaderNodeId;
  currentLeaderIp = election.leaderIp;
  localSubnetPeers = election.localSubnetPeers;
  remoteSubnetPeers = election.remoteSubnetPeers;
  isLeader = election.isLeader;

  if (!wasLeader && isLeader) {
    console.log(`[mdns] HA PROMOTED (${currentSubnet || "lan"}): ${NODE_ID} is now leader for ${HA_HOSTNAME} -> ${currentLanIp}`);
    if (mdnsInstance && currentLanIp) {
      announceHaLeader(mdnsInstance, currentLanIp);
      setTimeout(() => announceHaLeader(mdnsInstance, currentLanIp), 500);
      setTimeout(() => announceHaLeader(mdnsInstance, currentLanIp), 1500);
    }
    if (mdns6Instance && currentLanIp) {
      announceHaLeader(mdns6Instance, currentLanIp);
      setTimeout(() => announceHaLeader(mdns6Instance, currentLanIp), 500);
      setTimeout(() => announceHaLeader(mdns6Instance, currentLanIp), 1500);
    }
  } else if (wasLeader && !isLeader) {
    console.log(`[mdns] HA STEP-DOWN (${currentSubnet || "lan"}): new leader is ${currentLeaderId || "none"} (${currentLeaderIp || "-"})`);
    if (mdnsInstance && currentLanIp) {
      announceHaGoodbye(mdnsInstance, currentLanIp);
    }
    if (mdns6Instance && currentLanIp) {
      announceHaGoodbye(mdns6Instance, currentLanIp);
    }
  }

  writeHaState();
}

function handleMdnsResponse(response) {
  const all = [...(response.answers || []), ...(response.additionals || [])];
  const srvTargetByInstance = new Map();
  const aByHost = new Map();

  for (const rec of all) {
    if (rec.type === "A" && rec.name && rec.data) {
      aByHost.set(String(rec.name).toLowerCase(), rec.data);
    } else if (rec.type === "SRV" && rec.name && rec.data && rec.data.target) {
      srvTargetByInstance.set(String(rec.name).toLowerCase(), {
        target: String(rec.data.target),
        port: rec.data.port || HTTP_PORT,
      });
    }
  }

  for (const rec of all) {
    if (rec.type === "TXT" && rec.name && String(rec.name).toLowerCase().endsWith(`.${CLUSTER_SVC}`)) {
      const kv = decodeTxtData(rec.data);
      const id = kv.nodeId;
      if (!id || id === NODE_ID) continue;
      const srv = srvTargetByInstance.get(String(rec.name).toLowerCase());
      const host = (srv && srv.target) || `${id}.local`;
      const lanFromA = aByHost.get(host.toLowerCase());
      upsertPeer({
        nodeId: id,
        hostname: host,
        haEligible: kv.elig !== undefined ? kv.elig === "1" : true,
        lanIp: kv.lan || lanFromA || null,
        tailscaleIp: kv.ts || null,
        port: (srv && srv.port) || HTTP_PORT,
        prio: kv.prio !== undefined ? parseInt(kv.prio, 10) : 100,
        alive: true,
        lastSeenMs: Date.now(),
        lastMdnsMs: Date.now(),
        failCount: 0,
        source: "mdns",
      });
    }
  }
}

function normalizeIpv6Target(address, ifaceName) {
  const raw = String(address || "");
  if (ifaceName && /^fe80:/i.test(raw) && !raw.includes("%")) {
    return `${raw}%${ifaceName}`;
  }
  return raw;
}

function createIpv6Responder(ifaceName, bindIp, forceHa = false) {
  if (!multicastDns || !ifaceName || !bindIp) return null;
  try {
    const socket = dgram.createSocket({ type: "udp6", reuseAddr: true, ipv6Only: true });
    const mdns6 = multicastDns({
      type: "udp6",
      ip: "ff02::fb",
      interface: `::%${ifaceName}`,
      socket,
      bind: "::",
      port: 5353,
      reuseAddr: true,
      loopback: true,
    });
    mdns6.on("error", (err) => {
      console.warn(`[mdns] IPv6 (${ifaceName}) warning: ${err.message}`);
    });
    mdns6.on("warning", () => {});
    attachMdnsQueryHandler(mdns6, bindIp, forceHa, "255.255.255.0", { isIpv6: true, ifaceName });
    return mdns6;
  } catch (err) {
    console.warn(`[mdns] IPv6 (${ifaceName}) init warning: ${err.message}`);
    return null;
  }
}

function attachMdnsQueryHandler(mdns, bindIp, forceHa = false, bindNetmask = "255.255.255.0", opts = {}) {
  const isIpv6 = Boolean(opts && opts.isIpv6);
  const ifaceName = (opts && opts.ifaceName) || null;
  mdns.on("query", (query, rinfo) => {
    if (!isIpv6 && rinfo && rinfo.address && rinfo.address !== "127.0.0.1") {
      if (forceHa) {
        if (!inIpv4Subnet(rinfo.address, bindIp, bindNetmask)) return;
      } else if (secondaryResponders.size > 0 && !inIpv4Subnet(rinfo.address, bindIp, bindNetmask)) {
        for (const entry of secondaryResponders.values()) {
          if (inIpv4Subnet(rinfo.address, entry.iface.ip, entry.iface.netmask)) {
            return;
          }
        }
      }
    }

    const hasRinfo = Boolean(rinfo && rinfo.address && typeof rinfo.port === "number" && rinfo.port > 0);
    const isLegacyUnicast = Boolean(hasRinfo && rinfo.port !== 5353);
    const unicastTarget = hasRinfo
      ? { address: isIpv6 ? normalizeIpv6Target(rinfo.address, ifaceName) : rinfo.address, port: rinfo.port }
      : null;

    const answers = [];
    const additionals = [];
    const seen = new Set();
    const serveHa = forceHa || isLeader;
    let matchedQu = false;
    let hasAuthoritativeNegative = false;

    const addAnswer = (rec) => {
      const key = `${rec.type}:${rec.name}:${JSON.stringify(rec.data)}`;
      if (!seen.has(key)) {
        seen.add(key);
        answers.push(rec);
      }
    };

    for (const q of query.questions || []) {
      const qname = (q.name || "").toLowerCase();
      const qtype = q.type;
      const qIsQu = isQuQuestion(q);
      const answersBefore = answers.length;
      const negBefore = hasAuthoritativeNegative;

      if (!HA_ONLY && qname === HOSTNAME_LC) {
        if (qtype === "A" || qtype === "ANY") {
          addAnswer(buildA(q.name, bindIp, 120, true));
        } else if (qtype === "AAAA") {
          if (isLegacyUnicast) {
            hasAuthoritativeNegative = true;
          } else {
            addAnswer(buildNsecAOnly(q.name, 120));
          }
        }
      } else if (serveHa && (qname === HA_HOSTNAME_LC || appHostnames.includes(qname))) {
        if (qtype === "A" || qtype === "ANY") {
          addAnswer(buildA(q.name, bindIp, 15, true));
        } else if (qtype === "AAAA") {
          if (isLegacyUnicast) {
            hasAuthoritativeNegative = true;
          } else {
            addAnswer(buildNsecAOnly(q.name, 15));
          }
        }
      } else if (
        qname === "_services._dns-sd._udp.local" &&
        (qtype === "PTR" || qtype === "ANY")
      ) {
        if (!HA_ONLY || serveHa) {
          addAnswer({ name: "_services._dns-sd._udp.local", type: "PTR", ttl: 120, data: "_http._tcp.local" });
        }
        if (!HA_ONLY) {
          addAnswer({ name: "_services._dns-sd._udp.local", type: "PTR", ttl: 120, data: "_ssh._tcp.local" });
        }
        addAnswer({ name: "_services._dns-sd._udp.local", type: "PTR", ttl: 25, data: CLUSTER_SVC });
      } else if (qname === "_http._tcp.local" && (qtype === "PTR" || qtype === "ANY")) {
        if (!HA_ONLY) {
          addAnswer({ name: "_http._tcp.local", type: "PTR", ttl: 120, data: HTTP_INSTANCE });
          additionals.push(
            buildSrv(HTTP_INSTANCE, HTTP_PORT, HOSTNAME),
            { name: HTTP_INSTANCE, type: "TXT", ttl: 120, flush: true, data: ["path=/"] },
            buildA(HOSTNAME, bindIp, 120, true)
          );
        }
        if (serveHa) {
          addAnswer({ name: "_http._tcp.local", type: "PTR", ttl: 15, data: HA_HTTP_INSTANCE });
          additionals.push(
            buildSrv(HA_HTTP_INSTANCE, HTTP_PORT, HA_HOSTNAME),
            { name: HA_HTTP_INSTANCE, type: "TXT", ttl: 15, flush: true, data: ["path=/", `leader=${NODE_ID}`] },
            buildA(HA_HOSTNAME, bindIp, 15, true)
          );
        }
      } else if (!HA_ONLY && qname === "_ssh._tcp.local" && (qtype === "PTR" || qtype === "ANY")) {
        addAnswer({ name: "_ssh._tcp.local", type: "PTR", ttl: 120, data: SSH_INSTANCE });
        additionals.push(buildSrv(SSH_INSTANCE, SSH_PORT, HOSTNAME), buildA(HOSTNAME, bindIp, 120, true));
      } else if (qname === CLUSTER_SVC && (qtype === "PTR" || qtype === "ANY")) {
        const tsIp = getTailscaleIp();
        const eligVal = process.env.HA_ELIGIBLE === "0" ? "0" : "1";
        addAnswer({ name: CLUSTER_SVC, type: "PTR", ttl: 25, data: CLUSTER_INSTANCE });
        additionals.push(
          buildSrv(CLUSTER_INSTANCE, HTTP_PORT, HOSTNAME),
          {
            name: CLUSTER_INSTANCE,
            type: "TXT",
            ttl: 25,
            flush: true,
            data: [`nodeId=${NODE_ID}`, `lan=${bindIp}`, `ts=${tsIp || ""}`, `prio=${HA_PRIORITY}`, `ha=${HA_HOSTNAME}`, `elig=${eligVal}`],
          },
          buildA(HOSTNAME, bindIp, 120, true)
        );
      } else if (!HA_ONLY && qname === HTTP_INSTANCE.toLowerCase()) {
        if (qtype === "SRV" || qtype === "ANY") addAnswer(buildSrv(HTTP_INSTANCE, HTTP_PORT, HOSTNAME));
        if (qtype === "TXT" || qtype === "ANY") {
          addAnswer({ name: HTTP_INSTANCE, type: "TXT", ttl: 120, flush: true, data: ["path=/"] });
        }
        additionals.push(buildA(HOSTNAME, bindIp, 120, true));
      } else if (serveHa && qname === HA_HTTP_INSTANCE.toLowerCase()) {
        if (qtype === "SRV" || qtype === "ANY") addAnswer(buildSrv(HA_HTTP_INSTANCE, HTTP_PORT, HA_HOSTNAME));
        if (qtype === "TXT" || qtype === "ANY") {
          addAnswer({ name: HA_HTTP_INSTANCE, type: "TXT", ttl: 15, flush: true, data: ["path=/", `leader=${NODE_ID}`] });
        }
        additionals.push(buildA(HA_HOSTNAME, bindIp, 15, true));
      } else if (!HA_ONLY && qname === SSH_INSTANCE.toLowerCase()) {
        if (qtype === "SRV" || qtype === "ANY") addAnswer(buildSrv(SSH_INSTANCE, SSH_PORT, HOSTNAME));
        additionals.push(buildA(HOSTNAME, bindIp, 120, true));
      }

      if (qIsQu && (answers.length > answersBefore || hasAuthoritativeNegative !== negBefore)) {
        matchedQu = true;
      }
    }

    if (isLegacyUnicast) {
      if (answers.length > 0 || hasAuthoritativeNegative) {
        const legacyAnswers = answers.map(adjustRecordForLegacyUnicast);
        const legacyAdditionals = additionals.map(adjustRecordForLegacyUnicast);
        const echoQuestions = (query.questions || []).map(normalizeQuestionForEcho);
        mdns.respond(
          {
            id: query.id || 0,
            flags: (query.flags || 0) & 0x0100,
            questions: echoQuestions,
            answers: legacyAnswers,
            additionals: legacyAdditionals,
          },
          unicastTarget
        );
      }
    } else if (answers.length > 0) {
      if (matchedQu && unicastTarget) {
        mdns.respond({ answers, additionals }, unicastTarget);
      } else {
        mdns.respond({ answers, additionals });
      }
    }
  });
}

function syncSecondaryInterfaces(primaryIp) {
  const activeIfaces = classifyLocalInterfaces(os.networkInterfaces());
  currentTethers = activeIfaces.filter((i) => i.kind === "usb" || i.kind === "hotspot" || i.kind === "bluetooth");
  const secondary = activeIfaces.filter(
    (i) => i.ip !== primaryIp && (!currentSubnet || !i.subnet || i.subnet !== currentSubnet)
  );
  const desired = new Map(secondary.map((i) => [`${i.name}:${i.ip}`, i]));

  for (const [key, entry] of secondaryResponders.entries()) {
    if (!desired.has(key)) {
      console.log(`[mdns] Closing secondary interface responder ${key}`);
      try {
        entry.mdns.destroy();
      } catch {}
      try {
        if (entry.mdns6) entry.mdns6.destroy();
      } catch {}
      secondaryResponders.delete(key);
    }
  }

  for (const [key, iface] of desired.entries()) {
    if (secondaryResponders.has(key)) continue;
    try {
      const secMdns = multicastDns({ interface: iface.ip, bind: "0.0.0.0", reuseAddr: true, loopback: true });
      secMdns.on("error", (err) => {
        console.error(`[mdns] Secondary responder ${key} error: ${err.message}`);
        try {
          secMdns.destroy();
        } catch {}
        secondaryResponders.delete(key);
      });
      attachMdnsQueryHandler(secMdns, iface.ip, true, iface.netmask);
      const secMdns6 = createIpv6Responder(iface.name, iface.ip, true);
      announceNode(secMdns, iface.ip);
      announceHaLeader(secMdns, iface.ip, true);
      if (secMdns6) {
        announceNode(secMdns6, iface.ip);
        announceHaLeader(secMdns6, iface.ip, true);
      }
      secondaryResponders.set(key, { mdns: secMdns, mdns6: secMdns6, iface });
      console.log(`[mdns] Listening on secondary ${iface.kind} interface ${iface.name} (${iface.ip})`);
    } catch (err) {
      console.error(`[mdns] Failed binding secondary ${key}: ${err.message}`);
    }
  }
}

function start(ip, netmask = "255.255.255.0", ifaceName = null) {
  currentLanIp = ip;
  currentSubnet = subnet24(ip);
  console.log(
    `[mdns] Starting responder for ${HOSTNAME} (HA VIP: ${HA_HOSTNAME}, node=${NODE_ID}, haOnly=${HA_ONLY}) -> ${ip}${ifaceName ? ` (${ifaceName})` : ""}`
  );
  const mdns = multicastDns({ interface: ip, bind: "0.0.0.0", reuseAddr: true, loopback: true });
  mdnsInstance = mdns;

  mdns.on("error", (err) => {
    console.error("[mdns] socket error:", err);
    process.exit(1);
  });

  mdns.on("response", handleMdnsResponse);
  attachMdnsQueryHandler(mdns, ip, false, netmask);

  mdns6Instance = createIpv6Responder(ifaceName, ip, false);

  loadSeedPeers();
  loadAppHostnames();
  syncSecondaryInterfaces(ip);
  announceNode(mdns, ip);
  if (mdns6Instance) announceNode(mdns6Instance, ip);
  setTimeout(() => {
    announceNode(mdns, ip);
    if (mdns6Instance) announceNode(mdns6Instance, ip);
  }, 1000);
  setTimeout(() => {
    announceNode(mdns, ip);
    if (mdns6Instance) announceNode(mdns6Instance, ip);
  }, 3000);

  // Periodic node + cluster service announcement
  setInterval(() => {
    announceNode(mdns, ip);
    if (mdns6Instance) announceNode(mdns6Instance, ip);
    for (const entry of secondaryResponders.values()) {
      announceNode(entry.mdns, entry.iface.ip);
      if (entry.mdns6) announceNode(entry.mdns6, entry.iface.ip);
    }
  }, 5000);

  // Periodic HA VIP leader broadcast when leader (or on active secondary USB/hotspot/Bluetooth tethers)
  setInterval(() => {
    loadAppHostnames();
    if (isLeader) {
      announceHaLeader(mdns, ip);
      if (mdns6Instance) announceHaLeader(mdns6Instance, ip);
    }
    for (const entry of secondaryResponders.values()) {
      announceHaLeader(entry.mdns, entry.iface.ip, true);
      if (entry.mdns6) announceHaLeader(entry.mdns6, entry.iface.ip, true);
    }
  }, 5000);

  // Local health + election loop
  const runElectionTick = async () => {
    await checkLocalHealth();
    runLeaderElection();
  };
  runElectionTick();
  setInterval(runElectionTick, 3000);

  // Peer HTTP heartbeat + gossip loop
  setTimeout(pollPeerHeartbeats, 1000);
  setInterval(pollPeerHeartbeats, 4000);

  // Reload peers.json, sync secondary tether responders & watch for LAN IP change every 5s
  setInterval(() => {
    loadSeedPeers();
    loadAppHostnames();
    syncSecondaryInterfaces(ip);
    const current = getLanIp();
    if (current && current !== ip) {
      console.log(`[mdns] Primary LAN IP changed (${ip} -> ${current}), restarting`);
      process.exit(0);
    }
  }, 5000);
}

function waitForIp() {
  const iface = getLanInterface();
  if (iface && iface.ip) {
    start(iface.ip, iface.netmask, iface.name);
  } else {
    console.log("[mdns] Waiting for LAN IP...");
    setTimeout(waitForIp, 2000);
  }
}

if (require.main === module) {
  waitForIp();
}

module.exports = {
  subnet24,
  sameIpv4Subnet,
  ipv4ToInt,
  inIpv4Subnet,
  isQuQuestion,
  normalizeQuestionForEcho,
  adjustRecordForLegacyUnicast,
  buildNsecAOnly,
  normalizeIpv6Target,
  createIpv6Responder,
  attachMdnsQueryHandler,
  classifyLocalInterfaces,
  orderTargetsForSubnet,
  electSubnetLeader,
  upsertPeer,
  getPeer: (id) => peers.get(id),
  clearPeers: () => peers.clear(),
};
