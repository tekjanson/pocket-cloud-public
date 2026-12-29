"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

function isRemoteAgyShim(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(256);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.slice(0, n).toString("utf8").includes("POCKET_CLOUD_AGY_REMOTE_SHIM");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function resolveExecutable({
  envVar = "",
  binaryNames = [],
  homeDir = os.homedir(),
  env = process.env,
  skipRemoteAgyShim = false,
  extraWinDirs = [],
} = {}) {
  const resolvedHome = homeDir || os.homedir() || "/tmp";
  const effectiveEnv = env || process.env;
  const names = Array.isArray(binaryNames) ? binaryNames.filter(Boolean) : [binaryNames].filter(Boolean);

  if (envVar && effectiveEnv[envVar] && fs.existsSync(effectiveEnv[envVar])) {
    const overridePath = effectiveEnv[envVar];
    return {
      bin: overridePath,
      useShell: process.platform === "win32" && /\.(cmd|bat)$/i.test(overridePath),
      envOverride: overridePath,
    };
  }

  const pathDirs = String(effectiveEnv.PATH || effectiveEnv.Path || "")
    .split(path.delimiter)
    .filter(Boolean);

  if (process.platform === "win32") {
    const winDirs = [
      ...pathDirs,
      path.win32.join(resolvedHome, ".local", "bin"),
      ...extraWinDirs,
    ].filter(Boolean);
    for (const dir of winDirs) {
      for (const name of names) {
        const exe = path.win32.join(dir, `${name}.exe`);
        if (fs.existsSync(exe)) {
          return { bin: exe, useShell: false, envOverride: null };
        }
      }
    }
    for (const dir of winDirs) {
      for (const name of names) {
        for (const ext of [".cmd", ".bat"]) {
          const cmd = path.win32.join(dir, `${name}${ext}`);
          if (fs.existsSync(cmd)) {
            return { bin: cmd, useShell: true, envOverride: null };
          }
        }
      }
    }
    return null;
  }

  const candidates = [
    path.join(resolvedHome, ".local", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
    ...pathDirs,
  ];
  const seenDirs = new Set();
  for (const dir of candidates) {
    if (!dir || seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        if (skipRemoteAgyShim && isRemoteAgyShim(full)) continue;
        return { bin: full, useShell: false, envOverride: null };
      } catch {}
    }
  }
  return null;
}

function buildHarnessChildEnv({
  homeDir = os.homedir(),
  harnessId = "agy",
  baseEnv = process.env,
  clusterRepoRoot = null,
} = {}) {
  const resolvedHome = homeDir || os.homedir() || "/tmp";
  const env = { ...(baseEnv || process.env) };
  delete env.NODE_CHANNEL_FD;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.PORT;
  env.HOME = resolvedHome;
  env.POCKET_CLOUD_AGY = "1";
  env.POCKET_CLOUD_HARNESS = String(harnessId || "agy").trim() || "agy";

  const isTermuxEnv =
    process.platform === "android" ||
    Boolean(env.TERMUX_VERSION) ||
    String(env.PREFIX || "").includes("com.termux");
  if (isTermuxEnv && !env.DBUS_SESSION_BUS_ADDRESS) {
    env.DBUS_SESSION_BUS_ADDRESS = "disabled:";
  }

  if (clusterRepoRoot && fs.existsSync(path.join(clusterRepoRoot, "scripts", "clusterctl"))) {
    env.POCKET_CLOUD_CLUSTER_REPO = clusterRepoRoot;
  } else if (!env.POCKET_CLOUD_CLUSTER_REPO) {
    const defaultRepo = [
      path.resolve(__dirname, "..", ".."),
      path.join(resolvedHome, "Documents", "Code", "pocket-cloud"),
      path.join(resolvedHome, "Documents", "Code", "pocket-cloud-public"),
    ].find((p) => fs.existsSync(path.join(p, "scripts", "clusterctl")));
    const envRepo = env.CLUSTER_REPO_ROOT && fs.existsSync(path.join(env.CLUSTER_REPO_ROOT, "scripts", "clusterctl"))
      ? env.CLUSTER_REPO_ROOT
      : "";
    const chosen = envRepo || defaultRepo;
    if (chosen) env.POCKET_CLOUD_CLUSTER_REPO = chosen;
  }

  if (process.platform === "win32") {
    env.USERPROFILE = resolvedHome;
    return env;
  }

  const localBin = path.join(resolvedHome, ".local", "bin");
  const parts = String(env.PATH || "/usr/local/bin:/usr/bin:/bin")
    .split(path.delimiter)
    .filter(Boolean);
  for (const p of ["/usr/local/bin", localBin]) {
    if (!parts.includes(p)) parts.unshift(p);
  }
  env.PATH = parts.join(path.delimiter);
  return env;
}

const VERSION_CACHE_TTL_MS = 5 * 60 * 1000;
const VERSION_CACHE_MAX = 64;
const versionProbeCache = new Map();

function clearBinaryVersionCache() {
  versionProbeCache.clear();
}

function getBinaryStatSig(binPath) {
  try {
    const st = fs.statSync(binPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}

function probeBinaryVersion(resolved, { args = ["--version"], env = process.env, timeoutMs = 2500, force = false } = {}) {
  if (!resolved || !resolved.bin) return null;
  const argList = Array.isArray(args) ? args : ["--version"];
  const cacheKey = `${resolved.bin}\0${argList.join("\0")}\0${getBinaryStatSig(resolved.bin)}`;
  const now = Date.now();
  if (!force) {
    const cached = versionProbeCache.get(cacheKey);
    if (cached && now - cached.ts < VERSION_CACHE_TTL_MS) {
      return cached.version;
    }
  }
  let version = null;
  try {
    const out = execFileSync(resolved.bin, argList, {
      timeout: timeoutMs,
      encoding: "utf8",
      env,
      shell: Boolean(resolved.useShell),
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const text = String(out || "").trim();
    if (text) {
      const m = text.match(/(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/);
      version = m ? m[1] : text.split(/\r?\n/)[0].trim() || null;
    }
  } catch {
    version = null;
  }
  versionProbeCache.set(cacheKey, { version, ts: Date.now() });
  if (versionProbeCache.size > VERSION_CACHE_MAX) {
    versionProbeCache.delete(versionProbeCache.keys().next().value);
  }
  return version;
}

function parseJsonLoose(raw) {
  if (raw && typeof raw === "object") return raw;
  const s = String(raw || "").trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {}
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {}
  }
  const first = s.indexOf("{");
  const last = s.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(s.slice(first, last + 1));
    } catch {}
  }
  return null;
}

function summarizeToolParams(params) {
  if (!params || typeof params !== "object") return "";
  try {
    const str = JSON.stringify(params);
    return str.length > 160 ? str.slice(0, 157) + "..." : str;
  } catch {
    return "";
  }
}

const PROGRESS_TOOL_NAMES = new Set([
  "update_steps",
  "todowrite",
  "todo_write",
  "update_plan",
  "report_progress",
  "set_progress",
]);

function normalizeProgressStepStatus(rawStatus) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (s === "completed" || s === "done" || s === "complete") return "done";
  if (s === "active" || s === "running" || s === "in_progress" || s === "in-progress") return "in_progress";
  if (s === "skipped" || s === "skip") return "skipped";
  if (s === "failed" || s === "error") return "failed";
  if (s === "pending" || s === "todo" || s === "queued") return "pending";
  return "pending";
}

/**
 * Extract structured step progress from step-reporting tool calls (e.g. update_steps, TodoWrite).
 * Returns null if the tool is not a progress tool or contains no valid progress fields.
 */
function extractStepProgressFromTool(toolName, rawParams) {
  const cleanName = String(toolName || "")
    .trim()
    .replace(/^.*[:/.]/, "")
    .toLowerCase();
  if (!cleanName || !PROGRESS_TOOL_NAMES.has(cleanName)) return null;

  let params = rawParams;
  if (typeof params === "string") {
    params = parseJsonLoose(params);
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;

  const rawList = Array.isArray(params.steps)
    ? params.steps
    : Array.isArray(params.todos)
      ? params.todos
      : Array.isArray(params.plan)
        ? params.plan
        : null;

  if (rawList) {
    const steps = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const title = String(item.title || item.content || item.step || item.label || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 140);
      if (!title) continue;
      steps.push({
        title,
        status: normalizeProgressStepStatus(item.status),
      });
      if (steps.length >= 20) break;
    }
    if (!steps.length) return null;
    const totalSteps = steps.length;
    const completedSteps = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
    const active = steps.find((s) => s.status === "in_progress");
    const nextPending = steps.find((s) => s.status === "pending");
    const currentStep = active
      ? active.title
      : nextPending
        ? nextPending.title
        : steps[steps.length - 1].title;
    return {
      completedSteps,
      totalSteps,
      currentStep,
      steps,
    };
  }

  const rawTotal = params.totalSteps ?? params.total_steps;
  const rawCompleted = params.completedSteps ?? params.completed_steps ?? params.step;
  const rawCurrent = params.currentStep ?? params.current_step ?? params.label ?? params.note;
  const hasTotal = rawTotal !== undefined && rawTotal !== null && Number.isFinite(Number(rawTotal));
  const hasCompleted = rawCompleted !== undefined && rawCompleted !== null && Number.isFinite(Number(rawCompleted));
  const currentStep = typeof rawCurrent === "string" ? rawCurrent.replace(/\s+/g, " ").trim().slice(0, 240) : "";

  if (!hasTotal && !hasCompleted && !currentStep) return null;
  const totalSteps = hasTotal ? Math.max(0, Math.round(Number(rawTotal))) : 0;
  let completedSteps = hasCompleted ? Math.max(0, Math.round(Number(rawCompleted))) : 0;
  if (totalSteps > 0) {
    completedSteps = Math.min(totalSteps, completedSteps);
  }
  return {
    completedSteps,
    totalSteps,
    currentStep,
    steps: [],
  };
}

module.exports = {
  isRemoteAgyShim,
  resolveExecutable,
  buildHarnessChildEnv,
  probeBinaryVersion,
  clearBinaryVersionCache,
  parseJsonLoose,
  summarizeToolParams,
  extractStepProgressFromTool,
};
