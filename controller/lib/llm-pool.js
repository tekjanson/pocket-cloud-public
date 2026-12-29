"use strict";

const net = require("net");
const os = require("os");
const { execFile } = require("child_process");
const { loadInventory, getNode, resolveSshTarget, runSshCommand, isUserEndpoint } = require("./cluster");
const { getFleetStatus } = require("./ops");

const LLAMA_CPP_TAG = "v1.2.0";
const DEFAULT_RPC_PORT = 50052;
const DEFAULT_SERVER_PORT = 5201;

const EXCLUDED_NODES = new Set(
  String(process.env.LLM_EXCLUDED_NODES || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

const MODEL_CATALOG = Object.freeze([
  {
    id: "gemma-3-12b-q4",
    name: "Gemma 3 12B IT (Q4_K_M)",
    repo: "unsloth/gemma-3-12b-it-GGUF",
    filename: "gemma-3-12b-it-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/gemma-3-12b-it-GGUF/resolve/main/gemma-3-12b-it-Q4_K_M.gguf",
    sizeMB: 7301,
    minContextMB: 1200,
    recommendedProfile: "android-only",
    architecture: "dense",
    notes: "Fits across the 4 currently online Android phones (~9 GB safe budget).",
  },
  {
    id: "qwen3-30b-a3b-q4",
    name: "Qwen3 30B-A3B MoE (Q4_K_M)",
    repo: "unsloth/Qwen3-30B-A3B-GGUF",
    filename: "Qwen3-30B-A3B-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3-30B-A3B-GGUF/resolve/main/Qwen3-30B-A3B-Q4_K_M.gguf",
    sizeMB: 18557,
    minContextMB: 2048,
    recommendedProfile: "hybrid",
    architecture: "moe-3b-active",
    notes: "Flagship Hybrid model: 30B total params, 3B active/token — fast over heterogeneous RPC.",
  },
  {
    id: "qwen3-32b-q4",
    name: "Qwen3 32B (Q4_K_M)",
    repo: "unsloth/Qwen3-32B-GGUF",
    filename: "Qwen3-32B-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3-32B-GGUF/resolve/main/Qwen3-32B-Q4_K_M.gguf",
    sizeMB: 19762,
    minContextMB: 2048,
    recommendedProfile: "hybrid",
    architecture: "dense",
    notes: "Strong dense 32B option for Hybrid cluster (or all 6 Android phones when online).",
  },
  {
    id: "llama-3.3-70b-q4",
    name: "Llama 3.3 70B Instruct (Q4_K_M)",
    repo: "unsloth/Llama-3.3-70B-Instruct-GGUF",
    filename: "Llama-3.3-70B-Instruct-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Llama-3.3-70B-Instruct-GGUF/resolve/main/Llama-3.3-70B-Instruct-Q4_K_M.gguf",
    sizeMB: 42520,
    minContextMB: 3072,
    recommendedProfile: "hybrid",
    architecture: "dense",
    notes: "Ceiling Hybrid model when GPU host + workstation + Android phones are pooled.",
  },
]);

function isAndroidNode(node) {
  if (!node) return false;
  if (node.platform === "android") return true;
  if (Array.isArray(node.capabilities) && node.capabilities.includes("termux")) return true;
  return /^android-|^boox$/i.test(String(node.id || node.nodeId || ""));
}

function getModelPreset(nameOrId) {
  if (!nameOrId) return null;
  const q = String(nameOrId).trim().toLowerCase();
  return (
    MODEL_CATALOG.find(
      (m) => m.id.toLowerCase() === q || m.filename.toLowerCase() === q || m.name.toLowerCase() === q
    ) || null
  );
}

/**
 * Pure function that calculates safe per-node memory budgets, RPC peer list,
 * and proportional tensor-split weights.
 */
function computePoolBudget(fleetNodes, opts = {}) {
  const profile = String(opts.profile || "hybrid").toLowerCase();
  const rpcPort = Number(opts.rpcPort) || DEFAULT_RPC_PORT;
  const includeIds = Array.isArray(opts.includeIds) && opts.includeIds.length ? new Set(opts.includeIds) : null;
  const excludeIds = new Set([...EXCLUDED_NODES, ...(Array.isArray(opts.excludeIds) ? opts.excludeIds : [])]);
  const gpuFreeVramMB = Number.isFinite(opts.gpuFreeVramMB) ? Number(opts.gpuFreeVramMB) : null;
  const rpcReachableMap = opts.rpcReachableMap || null;

  const entries = [];
  const skipped = [];

  for (const raw of fleetNodes || []) {
    const status = raw && raw.status ? raw.status : raw;
    if (!status) continue;
    const id = String(status.nodeId || status.id || "");
    if (!id) continue;
    if (excludeIds.has(id)) {
      skipped.push({ id, reason: "excluded" });
      continue;
    }
    if (includeIds && !includeIds.has(id)) {
      skipped.push({ id, reason: "not-included" });
      continue;
    }
    if (!includeIds && isUserEndpoint(raw.inventory || status || raw)) {
      skipped.push({ id, reason: "user-endpoint" });
      continue;
    }
    const online = status.status === "online" || status.online === true;
    if (!online) {
      skipped.push({ id, reason: "offline" });
      continue;
    }

    const android = isAndroidNode(status);
    const gpuNodeId = resolveGpuNodeId(fleetNodes);
    if ((profile === "gpu-moe") && id !== gpuNodeId) {
      skipped.push({ id, reason: "gpu-moe-local" });
      continue;
    }
    if (profile === "android-only" && !android) {
      skipped.push({ id, reason: "non-android" });
      continue;
    }
    if (profile === "linux-only" && android) {
      skipped.push({ id, reason: "android" });
      continue;
    }

    const ip = status.lanIp || status.ip || status.tailscaleIp || "";
    if (!ip) {
      skipped.push({ id, reason: "no-ip" });
      continue;
    }

    if (rpcReachableMap && rpcReachableMap[id] === false && !(profile === "hybrid" && id === resolveGpuNodeId(fleetNodes) && gpuFreeVramMB !== null)) {
      skipped.push({ id, reason: "rpc-unreachable" });
      continue;
    }

    const availMB = Number((status.mem && status.mem.availableMB) || status.availRamMB || 0);
    const totalMB = Number((status.mem && status.mem.totalMB) || status.ramMB || 0);

    // Reserve headroom to protect OS + cluster-agent + Android lmkd.
    let reserveMB = 2048;
    let minUsableMB = 1024;
    if (android) {
      reserveMB = 950;
      minUsableMB = 450;
    } else if ((status.roles || []).includes("gaming")) {
      reserveMB = 1200;
      minUsableMB = 800;
    }

    const usableCpuMB = Math.max(0, Math.floor(availMB - reserveMB));
    const hasGpu = id === resolveGpuNodeId(fleetNodes) && profile !== "android-only" && !opts.noGpu && gpuFreeVramMB !== null && gpuFreeVramMB >= 2500;
    const usableVramMB = hasGpu ? Math.max(0, Math.floor(gpuFreeVramMB - 512)) : 0;

    if (hasGpu && usableVramMB >= 512) {
      entries.push({
        id,
        kind: "cuda",
        deviceHint: "CUDA0",
        ip,
        rpcEndpoint: null,
        totalMB: totalMB || null,
        availableMB: gpuFreeVramMB,
        reserveMB: 512,
        usableMB: usableVramMB,
        android: false,
      });
    }

    if (usableCpuMB >= minUsableMB && profile !== "gpu-moe") {
      if (!rpcReachableMap || rpcReachableMap[id] !== false) {
        entries.push({
          id,
          kind: android ? "android-cpu" : "linux-cpu",
          deviceHint: `RPC:${ip}:${rpcPort}`,
          ip,
          rpcEndpoint: `${ip}:${rpcPort}`,
          totalMB: totalMB || null,
          availableMB: availMB,
          reserveMB,
          usableMB: usableCpuMB,
          android,
        });
      }
    } else if ((profile === "gpu-moe") && id === resolveGpuNodeId(fleetNodes) && usableCpuMB >= minUsableMB) {
      entries.push({
        id,
        kind: "linux-cpu-local",
        deviceHint: "CPU-MoE-offload",
        ip,
        rpcEndpoint: null,
        totalMB: totalMB || null,
        availableMB: availMB,
        reserveMB,
        usableMB: usableCpuMB,
        android: false,
      });
    } else if (!hasGpu || usableVramMB < 512) {
      skipped.push({ id, reason: `low-ram (${availMB}MB avail, need >=${reserveMB + minUsableMB}MB)` });
    }
  }

  // Deterministic ordering in computePoolBudget matches llama.cpp v1.2.0 src/llama.cpp:
  // RPC servers are placed FIRST (in --rpc order), local GPUs (CUDA0) LAST.
  const rank = (e) => (e.kind === "linux-cpu" ? 0 : e.kind === "android-cpu" ? 1 : 2);
  entries.sort((a, b) => rank(a) - rank(b) || b.usableMB - a.usableMB || a.id.localeCompare(b.id));

  const totalUsableMB = entries.reduce((acc, e) => acc + e.usableMB, 0);
  const rpcDevices = entries.filter((e) => e.rpcEndpoint);
  const localCudaDevices = entries.filter((e) => e.kind === "cuda");
  const rpcPeers = rpcDevices.map((e) => e.rpcEndpoint);
  const tensorSplit = [...rpcDevices, ...localCudaDevices].map((e) => e.usableMB).join(",");

  let coordinator = null;
  if (profile === "android-only") {
    const preferred =
      entries.find((e) => e.android) ||
      entries[0];
    coordinator = preferred ? preferred.id : null;
  } else {
    const gpuId = resolveGpuNodeId(fleetNodes);
    const gpuEntry = gpuId ? entries.find((e) => e.id === gpuId) : null;
    coordinator = gpuEntry ? gpuEntry.id : entries[0] ? entries[0].id : null;
  }

  return {
    profile,
    coordinator,
    rpcPort,
    devices: entries,
    skipped,
    totalUsableMB,
    totalUsableGB: Number((totalUsableMB / 1024).toFixed(2)),
    rpcArg: rpcPeers.join(","),
    tensorSplitArg: tensorSplit,
  };
}

/**
 * Aligns tensor-split weights to the exact device order emitted by
 * `llama-server --list-devices --rpc ...`.
 */
function alignTensorSplit(listDevicesOutput, budgetDevices, opts = {}) {
  const lines = String(listDevicesOutput || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^available devices:?$/i.test(l));

  const parsed = [];
  for (const line of lines) {
    const m = line.match(/^(RPC\[[^\]]+\]|[^\s:]+):\s*(.+)$/);
    if (m) parsed.push({ name: m[1], desc: m[2] });
  }

  const weights = [];
  const mapped = [];
  const cudaEntry = budgetDevices.find((d) => d.kind === "cuda");
  const rpcByEndpoint = new Map(budgetDevices.filter((d) => d.rpcEndpoint).map((d) => [d.rpcEndpoint, d]));

  for (const dev of parsed) {
    if (/^CUDA/i.test(dev.name) && cudaEntry) {
      weights.push(cudaEntry.usableMB);
      mapped.push({ ...dev, nodeId: cudaEntry.id, usableMB: cudaEntry.usableMB });
      continue;
    }
    const rpcMatch = dev.name.match(/^RPC\[([^\]]+)\]/i);
    if (rpcMatch && rpcByEndpoint.has(rpcMatch[1])) {
      const entry = rpcByEndpoint.get(rpcMatch[1]);
      weights.push(entry.usableMB);
      mapped.push({ ...dev, nodeId: entry.id, usableMB: entry.usableMB });
      continue;
    }
    if (opts.fallbackWeightMB) {
      weights.push(Number(opts.fallbackWeightMB));
      mapped.push({ ...dev, nodeId: "unknown", usableMB: Number(opts.fallbackWeightMB) });
    }
  }

  // Filter strictly to matched entries; if caller only cares about RPC+CUDA devices,
  // llama-server only splits across listed offload devices when -ngl 99 is passed.
  return {
    devices: mapped,
    tensorSplitArg: weights.join(","),
    rawCount: parsed.length,
  };
}

function tcpProbe(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, host);
  });
}

function parseFlags(args) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function isLocalNode(nodeId) {
  const h = os.hostname().replace(/\.local$/i, "");
  return nodeId === h;
}

async function execOnNode(nodeId, cmd, opts = {}) {
  const timeoutMs = opts.timeoutMs || 60000;
  if (isLocalNode(nodeId)) {
    return new Promise((resolve) => {
      execFile("bash", ["-lc", cmd], { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          exitCode: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      });
    });
  }
  const node = getNode(nodeId);
  if (!node) return { ok: false, exitCode: 1, stdout: "", stderr: `Unknown node: ${nodeId}` };
  const sshInfo = await resolveSshTarget(node);
  return runSshCommand(sshInfo, cmd, null, timeoutMs);
}

async function getGpuFreeVramMB() {
  const gpuId = resolveGpuNodeId();
  if (!gpuId) return null;
  const res = await execOnNode(gpuId, "nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits 2>/dev/null | head -n1", { timeoutMs: 5000 });
  if (!res.ok) return null;
  const val = Number(res.stdout.trim());
  return Number.isFinite(val) && val > 0 ? val : null;
}

async function getFleetEntries() {
  const inv = loadInventory();
  const invNodes = (inv.nodes || []).filter((n) => n && n.id && !EXCLUDED_NODES.has(n.id));
  const fleet = await getFleetStatus();
  const list = Array.isArray(fleet) ? fleet : fleet && Array.isArray(fleet.nodes) ? fleet.nodes : [];
  if (list.length) return list;
  return invNodes.map((n) => ({ status: { ...n, nodeId: n.id, status: "unknown" } }));
}

async function probeRpcNodes(fleetNodes, rpcPort = DEFAULT_RPC_PORT) {
  const reach = {};
  await Promise.all(
    fleetNodes.map(async (raw) => {
      const s = raw && raw.status ? raw.status : raw;
      if (!s) return;
      const id = s.nodeId || s.id;
      if (!id || EXCLUDED_NODES.has(id)) return;
      const online = s.status === "online" || s.online === true;
      const ip = s.lanIp || s.ip || s.tailscaleIp || "";
      if (!online || !ip) {
        reach[id] = false;
        return;
      }
      reach[id] = await tcpProbe(ip, rpcPort, 1500);
    })
  );
  return reach;
}

function resolveGpuNodeId(nodes) {
  if (process.env.LLM_GPU_NODE) return process.env.LLM_GPU_NODE.trim();
  const list = Array.isArray(nodes) ? nodes : (loadInventory().nodes || []);
  const gpu = list.find((raw) => {
    const n = raw && raw.status ? raw.status : raw;
    return n && ((Array.isArray(n.capabilities) && n.capabilities.includes("gpu")) || (Array.isArray(n.roles) && n.roles.includes("gpu")));
  });
  if (!gpu) return null;
  const g = gpu.status ? gpu.status : gpu;
  return g.id || g.nodeId || null;
}

async function probeCoordinator(port = DEFAULT_SERVER_PORT) {
  const invNodes = loadInventory().nodes || [];
  const candidates = invNodes
    .filter((n) => n && (n.lanIp || n.tailscaleIp))
    .map((n) => ({ nodeId: n.id || n.nodeId, ip: n.lanIp || n.tailscaleIp }));
  for (const c of candidates) {
    try {
      const res = await fetch(`http://${c.ip}:${port}/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const health = await res.json().catch(() => ({}));
        let models = [];
        try {
          const mr = await fetch(`http://${c.ip}:${port}/v1/models`, { signal: AbortSignal.timeout(1500) });
          if (mr.ok) {
            const md = await mr.json();
            models = (md.data || []).map((m) => m.id);
          }
        } catch {}
        return { online: true, nodeId: c.nodeId, url: `http://${c.ip}:${port}`, health, models };
      }
    } catch {}
  }
  return { online: false, nodeId: null, url: null, models: [] };
}

function printLlmHelp() {
  console.log(`clusterctl llm — Distributed llama.cpp (${LLAMA_CPP_TAG}) ggml-rpc pool

Usage:
  clusterctl llm status [--port 5201] [--rpc-port 50052] [--json]
  clusterctl llm budget [--profile hybrid|gpu-moe|android-only|linux-only] [--json]
  clusterctl llm models [--profile hybrid|gpu-moe|android-only|linux-only] [--json]
  clusterctl llm pull <preset-or-url> [--coordinator <node-id>] [--filename name.gguf]
  clusterctl llm start <preset-or-file> [--profile hybrid|gpu-moe|android-only|linux-only] [--ctx 8192] [--port 5201] [--coordinator ID] [--no-gpu] [--force]
  clusterctl llm stop [--coordinator ID|all]
  clusterctl llm bench [--url http://host:5201] [--prompt "..."] [--max-tokens 128] [--json]
`);
}

async function handleLlmCommand(args) {
  const sub = (args[0] || "status").toLowerCase();
  const { positionals, flags } = parseFlags(args.slice(1));
  const rpcPort = Number(flags["rpc-port"]) || DEFAULT_RPC_PORT;
  const serverPort = Number(flags.port) || DEFAULT_SERVER_PORT;

  if (sub === "help" || sub === "-h" || sub === "--help") {
    printLlmHelp();
    return;
  }

  if (sub === "models") {
    const profile = flags.profile ? String(flags.profile).toLowerCase() : null;
    const list = profile ? MODEL_CATALOG.filter((m) => m.recommendedProfile === profile) : MODEL_CATALOG;
    if (flags.json) return console.log(JSON.stringify({ models: list }, null, 2));
    console.log("Curated llama.cpp RPC Model Catalog:\n");
    for (const m of list) {
      console.log(`  ${m.id.padEnd(20)} ${(m.sizeMB / 1024).toFixed(1).padStart(5)} GB  [${m.recommendedProfile}]  ${m.name}`);
      console.log(`    ${m.notes}`);
    }
    return;
  }

  if (sub === "status") {
    const fleet = await getFleetEntries();
    const reach = await probeRpcNodes(fleet, rpcPort);
    const coord = await probeCoordinator(serverPort);
    const vram = await getGpuFreeVramMB();
    const rows = fleet
      .map((r) => (r && r.status ? r.status : r))
      .filter((s) => s && !EXCLUDED_NODES.has(s.nodeId || s.id))
      .map((s) => {
        const id = s.nodeId || s.id;
        return {
          id,
          platform: isAndroidNode(s) ? "android" : "linux",
          online: s.status === "online" || s.online === true,
          ip: s.lanIp || s.ip || "",
          rpcOk: Boolean(reach[id]),
          availRamMB: s.mem ? s.mem.availableMB : null,
          totalRamMB: s.mem ? s.mem.totalMB : null,
          freeVramMB: id === resolveGpuNodeId() ? vram : null,
        };
      });
    const out = { tag: LLAMA_CPP_TAG, rpcPort, serverPort, coordinator: coord, nodes: rows };
    if (flags.json) return console.log(JSON.stringify(out, null, 2));

    console.log(`=== Pocket Cloud LLM Pool (llama.cpp ${LLAMA_CPP_TAG}) ===`);
    console.log(`Coordinator: ${coord.online ? `${coord.nodeId} (${coord.url}) models=${coord.models.join(",") || "none"}` : "offline"}`);
    console.log("\nWorkers (RPC :" + rpcPort + "):");
    for (const r of rows) {
      const state = !r.online ? "OFFLINE" : r.rpcOk ? "RPC_OK " : "NO_RPC ";
      const mem = r.availRamMB != null ? `${r.availRamMB}/${r.totalRamMB}MB` : "n/a";
      const gpu = r.freeVramMB != null ? ` | VRAM free=${r.freeVramMB}MB` : "";
      console.log(`  ${r.id.padEnd(22)} ${state} ${r.platform.padEnd(8)} ${(r.ip || "-").padEnd(15)} RAM=${mem}${gpu}`);
    }
    return;
  }

  if (sub === "budget") {
    const profile = String(flags.profile || "hybrid").toLowerCase();
    const fleet = await getFleetEntries();
    const reach = await probeRpcNodes(fleet, rpcPort);
    const vram = profile === "android-only" || flags["no-gpu"] ? null : await getGpuFreeVramMB();
    const budget = computePoolBudget(fleet, {
      profile,
      rpcPort,
      noGpu: Boolean(flags["no-gpu"]),
      gpuFreeVramMB: vram,
      rpcReachableMap: flags["ignore-rpc"] ? null : reach,
      excludeIds: flags.exclude ? String(flags.exclude).split(",").map((s) => s.trim()) : [],
      includeIds: flags.include ? String(flags.include).split(",").map((s) => s.trim()) : null,
    });
    if (flags.json) return console.log(JSON.stringify(budget, null, 2));

    console.log(`=== LLM Pool Budget (${budget.profile}) ===`);
    console.log(`Coordinator: ${budget.coordinator || "none"} | Total Usable: ${budget.totalUsableGB} GB (${budget.totalUsableMB} MB)`);
    console.log(`RPC Peers:   ${budget.rpcArg || "(none)"}`);
    console.log("\nDevices:");
    for (const d of budget.devices) {
      console.log(`  ${d.id.padEnd(22)} ${d.kind.padEnd(12)} usable=${String(d.usableMB).padStart(5)}MB (avail=${d.availableMB}MB, reserve=${d.reserveMB}MB) ${d.rpcEndpoint || "local"}`);
    }
    if (budget.skipped.length) {
      console.log("\nSkipped:");
      for (const s of budget.skipped) {
        console.log(`  ${s.id.padEnd(22)} ${s.reason}`);
      }
    }
    return;
  }

  if (sub === "pull") {
    const target = positionals[0];
    if (!target) throw new Error("Usage: clusterctl llm pull <preset-or-url> [--coordinator ID]");
    const preset = getModelPreset(target);
    const url = preset ? preset.url : target;
    const filename = String(flags.filename || (preset ? preset.filename : url.split("/").pop().split("?")[0]));
    const coordinator = String(flags.coordinator || (preset && preset.recommendedProfile === "android-only" ? "android-1" : resolveGpuNodeId() || "workstation-1"));
    const isAndroid = isAndroidNode(getNode(coordinator) || { id: coordinator });
    const dir = isAndroid ? "$HOME/models/llm" : "$HOME/llama-rpc/models";
    console.log(`[llm pull] Downloading ${filename} to ${coordinator}:${dir}/ ...`);
    const cmd = `set -e; mkdir -p ${dir}; if [ -s ${dir}/${filename} ]; then ls -lh ${dir}/${filename}; echo 'Already present.'; else curl -fL --progress-bar -o ${dir}/${filename}.part '${url}' && mv -f ${dir}/${filename}.part ${dir}/${filename} && ls -lh ${dir}/${filename}; fi`;
    const res = await execOnNode(coordinator, cmd, { timeoutMs: 45 * 60 * 1000 });
    if (!res.ok) throw new Error(`Pull failed on ${coordinator}: ${res.stderr || res.stdout}`);
    console.log(res.stdout.trim());
    return;
  }

  if (sub === "start") {
    const modelArg = positionals[0];
    if (!modelArg) throw new Error("Usage: clusterctl llm start <preset-or-file> [--profile hybrid|android-only|linux-only] [--ctx 8192] [--force]");
    const preset = getModelPreset(modelArg);
    const profile = String(flags.profile || (preset ? preset.recommendedProfile : "hybrid")).toLowerCase();
    const ctx = Number(flags.ctx) || (profile === "android-only" ? 4096 : 8192);
    const force = Boolean(flags.force);

    const fleet = await getFleetEntries();
    const reach = await probeRpcNodes(fleet, rpcPort);
    const vram = profile === "android-only" || flags["no-gpu"] ? null : await getGpuFreeVramMB();
    const budget = computePoolBudget(fleet, {
      profile,
      rpcPort,
      noGpu: Boolean(flags["no-gpu"]),
      gpuFreeVramMB: vram,
      rpcReachableMap: reach,
      excludeIds: flags.exclude ? String(flags.exclude).split(",").map((s) => s.trim()) : [],
      includeIds: flags.include ? String(flags.include).split(",").map((s) => s.trim()) : null,
    });

    const coordinator = String(flags.coordinator || budget.coordinator || "");
    if (!coordinator) throw new Error(`No eligible coordinator found for profile '${profile}'`);
    if (budget.devices.length === 0) throw new Error(`No RPC workers reachable for profile '${profile}'`);

    const coordNode = getNode(coordinator);
    const coordAndroid = isAndroidNode(coordNode || { id: coordinator });
    const coordIp = (coordNode && (coordNode.lanIp || coordNode.tailscaleIp)) || "127.0.0.1";
    const filename = preset ? preset.filename : modelArg;

    const reqMB = preset ? preset.sizeMB + Math.max(800, Math.round((ctx / 4096) * 900)) : 0;
    if (reqMB && reqMB > budget.totalUsableMB && !force) {
      throw new Error(
        `Model ${preset.id} needs ~${(reqMB / 1024).toFixed(1)} GB (weights + ${ctx} ctx), ` +
          `but profile '${profile}' has only ${budget.totalUsableGB} GB safe budget. Pass --force to override.`
      );
    }

    // Include all reachable RPC endpoints (including Android coordinator's own RPC server
    // so -ngl 99 --tensor-split shards weights across the coordinator's RAM too).
    const rpcDevices = budget.devices.filter((d) => d.rpcEndpoint);
    const localCudaDevices = budget.devices.filter((d) => d.kind === "cuda" && d.id === coordinator);
    const rpcArg = rpcDevices.map((d) => d.rpcEndpoint).join(",");
    const isGpuMoe = profile === "gpu-moe";

    // llama.cpp v1.2.0 orders offload devices as [...RPC peers in --rpc order, ...local GPUs (CUDA0)].
    // --list-devices exits before connecting to RPC peers, so derive --tensor-split directly from budget.
    const splitDevices = [...rpcDevices, ...localCudaDevices];
    const useTensorSplit = !isGpuMoe && splitDevices.length >= 2 ? splitDevices.map((d) => d.usableMB).join(",") : "";
    const noMmapFlag = isGpuMoe ? "--load-mode mmap -ot '.ffn_.*_exps.=CPU' -t 6" : rpcArg ? "--load-mode none --fit off" : "";

    console.log(`[llm start] Profile=${profile} coordinator=${coordinator} (${coordIp}:${serverPort}) ctx=${ctx}`);
    console.log(`[llm start] Total safe budget=${budget.totalUsableGB} GB | RPC=${rpcArg || "(local only)"}`);
    if (useTensorSplit) {
      console.log(`[llm start] Tensor-split (RPC-first, CUDA-last)=${useTensorSplit} (${splitDevices.map((d) => `${d.id}:${d.kind}`).join(", ")})`);
    }

    if (coordAndroid) {
      const modelPath = filename.startsWith("/") ? filename : `$HOME/models/llm/${filename}`;
      const rpcFlag = rpcArg ? `--rpc '${rpcArg}'` : "";
      const tsFlag = useTensorSplit ? `--tensor-split '${useTensorSplit}'` : "";
      const cmd = `
set -e
mkdir -p "$HOME/.cache/llama.cpp/server"
PIDFILE="$HOME/.cache/llama.cpp/server/llama-server.pid"
if [ -f "$PIDFILE" ]; then
  OLD_PID="$(cat "$PIDFILE" 2>/dev/null || true)"
  [ -n "$OLD_PID" ] && kill "$OLD_PID" >/dev/null 2>&1 || true
  sleep 1
fi
nohup "$HOME/apps/llama-rpc/bin/llama-server" \\
  -m ${modelPath} \\
  --alias '${preset ? preset.id : filename}' \\
  --host ${coordIp} --port ${serverPort} \\
  -c ${ctx} -ngl 99 -t 4 ${noMmapFlag} \\
  ${rpcFlag} ${tsFlag} \\
  > "$HOME/.cache/llama.cpp/server/llama-server.log" 2>&1 </dev/null &
echo "$!" > "$PIDFILE"
echo "PID=$!"
`;
      const res = await execOnNode(coordinator, cmd, { timeoutMs: 20000 });
      if (!res.ok) throw new Error(`Failed to launch on ${coordinator}: ${res.stderr || res.stdout}`);
    } else {
      const modelPath = filename.startsWith("/") ? filename : `/models/${filename}`;
      const rpcFlag = rpcArg ? `--rpc ${rpcArg}` : "";
      const tsFlag = useTensorSplit ? `--tensor-split ${useTensorSplit}` : "";
      const cudaEnvFlag = localCudaDevices.length === 0 ? `-e CUDA_VISIBLE_DEVICES=""` : "";
      const stopRpcGuard = isGpuMoe ? "docker stop pocketcloud-llama-rpc >/dev/null 2>&1 || true" : "";
      const cmd = `
set -e
${stopRpcGuard}
docker rm -f pocketcloud-llama-coordinator >/dev/null 2>&1 || true
docker run -d \\
  --name pocketcloud-llama-coordinator \\
  --restart unless-stopped \\
  --network host \\
  --gpus all \\
  ${cudaEnvFlag} \\
  -v "$HOME/llama-rpc/models:/models:ro" \\
  -v "$HOME/llama-rpc/cache:/root/.cache/llama.cpp" \\
  --entrypoint /usr/local/bin/llama-server \\
  pocketcloud-llama-rpc:${LLAMA_CPP_TAG}-cuda \\
  -m "${modelPath}" \\
  --alias "${preset ? preset.id : filename}" \\
  --host 0.0.0.0 --port ${serverPort} \\
  -c ${ctx} -ngl 99 ${noMmapFlag} \\
  ${rpcFlag} ${tsFlag} >/dev/null
echo "started pocketcloud-llama-coordinator"
`;
      const res = await execOnNode(coordinator, cmd, { timeoutMs: 30000 });
      if (!res.ok) throw new Error(`Failed to launch coordinator on ${coordinator}: ${res.stderr || res.stdout}`);
    }

    console.log(`[llm start] Waiting for http://${coordIp}:${serverPort}/health ...`);
    let ready = false;
    for (let i = 0; i < 180; i++) {
      try {
        const r = await fetch(`http://${coordIp}:${serverPort}/health`, { signal: AbortSignal.timeout(2000) });
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (!ready) {
      const logTail = coordAndroid
        ? (await execOnNode(coordinator, "tail -n 30 $HOME/.cache/llama.cpp/server/llama-server.log 2>&1 || true")).stdout
        : (await execOnNode(coordinator, "docker logs --tail 30 pocketcloud-llama-coordinator 2>&1 || true")).stdout;
      throw new Error(`Coordinator did not become healthy in time:\n${logTail}`);
    }
    console.log(`[llm start] READY at http://${coordIp}:${serverPort}/v1`);
    return;
  }

  if (sub === "stop") {
    const target = String(flags.coordinator || "all");
    const targets = target === "all" ? (loadInventory().nodes || []).map((n) => n.id).filter(Boolean) : [target];
    for (const id of targets) {
      const node = getNode(id);
      if (!node) continue;
      if (isAndroidNode(node)) {
        await execOnNode(id, `PIDFILE="$HOME/.cache/llama.cpp/server/llama-server.pid"; if [ -f "$PIDFILE" ]; then kill "$(cat "$PIDFILE")" >/dev/null 2>&1 || true; rm -f "$PIDFILE"; fi`, { timeoutMs: 8000 }).catch(() => {});
      } else {
        await execOnNode(id, "docker rm -f pocketcloud-llama-coordinator >/dev/null 2>&1 || true", { timeoutMs: 8000 }).catch(() => {});
      }
    }
    console.log("[llm stop] Coordinator stopped (RPC workers remain online).");
    return;
  }

  if (sub === "bench") {
    let baseUrl = flags.url ? String(flags.url).replace(/\/+$/, "") : "";
    if (!baseUrl) {
      const coord = await probeCoordinator(serverPort);
      if (!coord.online) throw new Error("No active llama-server coordinator found. Run `clusterctl llm start ...` first.");
      baseUrl = coord.url;
    }
    const prompt = String(flags.prompt || "Write a punchy 3-sentence pitch explaining how distributed Android phones can run a local LLM over Wi-Fi.");
    const maxTokens = Number(flags["max-tokens"]) || 128;

    const t0 = Date.now();
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: prompt }],
        max_tokens: maxTokens,
        temperature: 0.4,
      }),
      signal: AbortSignal.timeout(300000),
    });
    const wallMs = Date.now() - t0;
    if (!res.ok) throw new Error(`Bench HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    const timings = data.timings || {};
    const text = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
    const out = {
      url: baseUrl,
      model: data.model || null,
      wallMs,
      promptTokens: timings.prompt_n || (data.usage && data.usage.prompt_tokens) || null,
      promptTokPerSec: timings.prompt_per_second ? Number(timings.prompt_per_second.toFixed(2)) : null,
      predictedTokens: timings.predicted_n || (data.usage && data.usage.completion_tokens) || null,
      genTokPerSec: timings.predicted_per_second ? Number(timings.predicted_per_second.toFixed(2)) : null,
      sample: text.slice(0, 400),
    };
    if (flags.json) return console.log(JSON.stringify(out, null, 2));
    console.log(`=== LLM Pool Benchmark (${baseUrl}) ===`);
    console.log(`Model:      ${out.model || "unknown"}`);
    console.log(`Wall time:  ${(wallMs / 1000).toFixed(2)}s`);
    console.log(`Prompt:     ${out.promptTokens} tok (${out.promptTokPerSec || "?"} tok/s)`);
    console.log(`Generation: ${out.predictedTokens} tok (${out.genTokPerSec || "?"} tok/s)`);
    console.log(`\nSample:\n${out.sample}`);
    return;
  }

  throw new Error(`Unknown llm subcommand '${sub}'. Run 'clusterctl llm help'.`);
}

module.exports = {
  LLAMA_CPP_TAG,
  DEFAULT_RPC_PORT,
  DEFAULT_SERVER_PORT,
  EXCLUDED_NODES,
  MODEL_CATALOG,
  isAndroidNode,
  getModelPreset,
  computePoolBudget,
  alignTensorSplit,
  parseFlags,
  handleLlmCommand,
};
